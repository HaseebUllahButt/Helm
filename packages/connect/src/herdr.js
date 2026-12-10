import { connect } from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { HOME } from './paths.js';

const exec = promisify(execFile);

export const SOCKET_PATH =
  process.env.HERDR_SOCKET_PATH ||
  (process.env.HERDR_SESSION
    ? join(HOME, '.config/herdr/sessions', process.env.HERDR_SESSION, 'herdr.sock')
    : join(HOME, '.config/herdr/herdr.sock'));

/**
 * Events helm watches for every pane, without naming one. Per-pane
 * subscriptions are added to this stream as sessions appear;
 * `pane.updated` carries agent_status too and needs no pane_id, so it is the
 * safety net for panes we did not start ourselves.
 */
const GLOBAL_SUBSCRIPTIONS = [
  { type: 'pane.created' },
  { type: 'pane.updated' },
  { type: 'pane.closed' },
  { type: 'pane.exited' },
  { type: 'pane.agent_detected' },
  { type: 'workspace.created' },
  { type: 'workspace.closed' },
  { type: 'workspace.updated' },
];

/**
 * Client for herdr's newline-delimited JSON socket.
 *
 * herdr answers one request per connection and then hangs up, so every call
 * gets its own short-lived socket. Only event subscriptions are long-lived,
 * and those get a dedicated connection that reconnects on its own.
 */
export class Herdr extends EventEmitter {
  #seq = 0;
  #events = null;
  #replacement = null;
  #eventsTimer = null;
  #closed = false;
  #panes = new Set();

  constructor({ socketPath = SOCKET_PATH, bin = process.env.HELM_HERDR_BIN || 'herdr' } = {}) {
    super();
    this.socketPath = socketPath;
    this.bin = bin;
  }

  // ------------------------------------------------------------------ server

  async isRunning() {
    try {
      const { stdout } = await exec(this.bin, ['status'], { timeout: 5000 });
      return /status:\s*running/.test(stdout);
    } catch {
      return false;
    }
  }

  /** Bring up a headless server if this machine has nobody sitting at it. */
  async ensureServer() {
    if (await this.isRunning()) return true;

    const child = spawn(this.bin, ['server'], { detached: true, stdio: 'ignore' });
    let launchError = null;
    child.once('exit', (code, signal) => {
      // A clean exit may mean the command daemonised successfully. The
      // status probe below is authoritative; only an actual launch failure
      // is useful to surface early.
      if (signal || code) {
        launchError = signal
          ? `herdr server exited from signal ${signal}`
          : `herdr server exited with code ${code}`;
      }
    });

    // spawn failures are emitted asynchronously. A try/catch around spawn()
    // cannot see ENOENT, so without this handler a missing herdr binary takes
    // the entire CLI down as an unhandled EventEmitter error.
    await new Promise((resolve, reject) => {
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
      child.once('error', (err) => {
        const message = err.code === 'ENOENT'
          ? `herdr executable "${this.bin}" was not found; install herdr or set HELM_HERDR_BIN`
          : `could not start herdr executable "${this.bin}": ${err.message}`;
        reject(Object.assign(new Error(message), { cause: err }));
      });
    });

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      if (await this.isRunning()) return true;
      if (launchError) throw new Error(launchError);
    }
    throw new Error('herdr server did not come up');
  }

  // ------------------------------------------------------------------- calls

  call(method, params = {}, { timeout = 30_000 } = {}) {
    const id = `helm_${++this.#seq}`;
    return new Promise((resolve, reject) => {
      const sock = connect(this.socketPath);
      let buf = '';
      let settled = false;

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        err ? reject(err) : resolve(value);
      };

      const timer = setTimeout(
        () => finish(new Error(`herdr ${method} timed out`)),
        timeout
      );
      timer.unref?.();

      sock.setNoDelay(true);
      sock.on('error', (err) => finish(err));
      sock.on('connect', () =>
        sock.write(JSON.stringify({ id, method, params }) + '\n')
      );
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        let msg;
        try {
          msg = JSON.parse(buf.slice(0, nl));
        } catch (err) {
          return finish(err);
        }
        if (msg.error) {
          const err = new Error(msg.error.message || 'herdr error');
          err.code = msg.error.code;
          return finish(err);
        }
        finish(null, msg.result);
      });
      sock.on('close', () =>
        finish(new Error(`herdr closed before answering ${method}`))
      );
    });
  }

  ping() { return this.call('ping'); }

  // ------------------------------------------------------------------ events

  watchPane(paneId) {
    if (!paneId || this.#panes.has(paneId)) return;
    this.#panes.add(paneId);
    this.startEvents();
  }

  unwatchPane(paneId) {
    if (this.#panes.delete(paneId)) this.startEvents();
  }

  startEvents() { this.#scheduleEvents(0); }

  #scheduleEvents(delay) {
    if (this.#closed || this.#eventsTimer || this.#replacement) return;
    const current = this.#events?.panes;
    if (current?.size === this.#panes.size && [...this.#panes].every(id => current.has(id))) return;
    this.#eventsTimer = setTimeout(() => {
      this.#eventsTimer = null;
      this.#openEvents();
    }, delay);
    this.#eventsTimer.unref?.();
  }

  #openEvents() {
    const sock = connect(this.socketPath);
    const panes = new Set(this.#panes);
    const next = { sock, panes, seen: new Map(), queued: [], timer: null, ready: false };
    this.#replacement = next;
    const subscriptions = [...GLOBAL_SUBSCRIPTIONS];
    for (const pane_id of panes) {
      subscriptions.push({ type: 'pane.agent_status_changed', pane_id }, { type: 'pane.scroll_changed', pane_id });
    }
    sock.setNoDelay(true);
    sock.setEncoding('utf8');
    let buf = '';
    const failed = () => {
      clearTimeout(next.timer);
      sock.destroy();
      if (this.#replacement === next) this.#replacement = null;
      else if (this.#events === next) this.#events = null;
      else return;
      this.#scheduleEvents(1500);
    };
    next.timer = setTimeout(failed, 5000);
    next.timer.unref?.();

    const promote = () => {
      if (this.#replacement !== next) return;
      const old = this.#events;
      this.#events = next;
      this.#replacement = null;
      old?.sock.destroy();
      for (const body of next.queued) {
        const key = JSON.stringify(body);
        const count = next.seen.get(key) ?? 0;
        if (count <= 1) next.seen.delete(key);
        else next.seen.set(key, count - 1);
        if (!count) this.emit('event', body);
      }
      next.queued = [];
      next.seen.clear();
      if (!old) this.emit('events:open');
      this.startEvents();
    };

    sock.on('connect', () => sock.write(JSON.stringify({
      id: `helm_events_${++this.#seq}`, method: 'events.subscribe', params: { subscriptions },
    }) + '\n'));
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.error) { this.emit('events:error', msg.error); failed(); return; }
        const body = msg.result ?? msg;
        if (body?.type === 'subscription_started' && this.#replacement === next && !next.ready) {
          next.ready = true;
          clearTimeout(next.timer);
          // Let events already sent on the old socket drain before it closes.
          // Match copies across sockets only, so repeated live events still pass.
          if (this.#events) {
            next.timer = setTimeout(promote, 100);
            next.timer.unref?.();
          } else promote();
        } else if (body?.event && this.#events === next) {
          if (this.#replacement) {
            const seen = this.#replacement.seen;
            const key = JSON.stringify(body);
            seen.set(key, (seen.get(key) ?? 0) + 1);
          }
          this.emit('event', body);
        } else if (body?.event && this.#replacement === next) next.queued.push(body);
      }
    });
    sock.on('error', failed);
    sock.on('close', failed);
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#eventsTimer);
    clearTimeout(this.#replacement?.timer);
    this.#events?.sock.destroy();
    this.#replacement?.sock.destroy();
    this.#events = this.#replacement = null;
    this.#panes.clear();
  }
}
