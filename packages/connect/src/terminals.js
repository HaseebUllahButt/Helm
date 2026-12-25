import { createReplayBuffer } from './replay-buffer.js';
import { EventEmitter } from 'node:events';
import { LineBuffer } from './line-buffer.js';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, unlinkSync, mkdirSync, openSync, lstatSync, chmodSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HELM_DIR } from './paths.js';
import { ownNode } from './own-node.js';
import { scopeCommand, scopeEnv, scopePrefix, stoppedForMemory, CODEX_SCOPE_PREFIX } from './cgroup-scope.js';

/**
 * Where the host listens.
 *
 * Not inside HELM_DIR, because a unix socket path is capped at about 107
 * bytes by the kernel and a helm directory nested a few levels deep blows
 * through that - `listen` then fails with EINVAL and terminals cannot start. The runtime directory is short and per-user; the
 * name carries a hash of HELM_DIR so a sandboxed daemon never reaches the
 * real one's terminals.
 */
const socketDir = process.env.XDG_RUNTIME_DIR || privateTmp();

/**
 * Without a runtime directory the sockets used to sit loose in /tmp under a
 * predictable name - and the daemon dials whatever is listening there, so
 * another user who bound it first would be handed every agent's command
 * line, environment and keystrokes. A 0700 directory of our own instead,
 * refused if it is someone else's or a symlink.
 */
function privateTmp() {
  const uid = process.getuid?.();
  if (uid === undefined) return tmpdir();
  const dir = join(tmpdir(), `helm-${uid}`);
  try { mkdirSync(dir, { mode: 0o700 }); } catch { /* already there */ }
  try {
    const st = lstatSync(dir);
    if (st.isDirectory() && !st.isSymbolicLink() && st.uid === uid) {
      if (st.mode & 0o077) chmodSync(dir, 0o700);
      return dir;
    }
  } catch { /* fall through */ }
  mkdirSync(join(HELM_DIR, 'run'), { recursive: true, mode: 0o700 });
  return join(HELM_DIR, 'run');
}
const helmTag = createHash('sha256').update(HELM_DIR).digest('hex').slice(0, 10);
export const SOCKET_PATH =
  process.env.HELM_TERMINALS_SOCKET || join(socketDir, `helm-terminals-${helmTag}.sock`);
/**
 * Agent processes get a host of their own, on their own socket: ptys and
 * procs then upgrade on independent schedules, and a machine mid-migration -
 * an old terminal host still holding shells - gains proc persistence without
 * a single terminal being killed for it.
 */
export const PROC_SOCKET_PATH =
  process.env.HELM_PROCS_SOCKET || join(socketDir, `helm-procs-${helmTag}.sock`);
/**
 * The CLI terminals' host is versioned by its own code. An update that
 * changes it starts a new host for new terminals and leaves the old one
 * holding the CLIs already running in it - an update never closes a CLI
 * somebody is using. The old one leaves once its last terminal ends.
 */
const hostCode = createHash('sha256');
for (const file of ['./pty.js', '../bin/helm-terminals.js', './terminals.js', './replay-buffer.js', './line-buffer.js']) {
  try { hostCode.update(readFileSync(fileURLToPath(new URL(file, import.meta.url)))); } catch { /* packaged differently */ }
}
export const NATIVE_HOST_VERSION = hostCode.digest('hex').slice(0, 8);
export const NATIVE_SOCKET_PATH =
  process.env.HELM_NATIVE_SOCKET || join(socketDir, `helm-native-${helmTag}-${NATIVE_HOST_VERSION}.sock`);
export const NATIVE_UNIT = `helm-native-${NATIVE_HOST_VERSION}`;

/** Earlier versions' CLI hosts that may still hold running terminals. */
export function olderNativeSockets() {
  if (process.env.HELM_NATIVE_SOCKET) return [];
  try {
    return readdirSync(socketDir)
      .filter((name) => name.startsWith(`helm-native-${helmTag}`) && name.endsWith('.sock'))
      .map((name) => join(socketDir, name))
      .filter((path) => path !== NATIVE_SOCKET_PATH);
  } catch { return []; }
}

let memoryWatch = false;
/** The daemon asks the journal whether a terminal that ended was stopped for memory. */
export function watchTerminalMemory() { memoryWatch = true; }

/** One line in agent-stops.jsonl for a stop by the memory guard. */
function recordMemoryStop({ id, at = Date.now(), pid, code = null, signal = 'SIGKILL', cmd = null }) {
  void import('./agent-stops.js').then(({ recordStop }) => recordStop({
    at, id, pid, cmd, code, signal, memory: true, askedByHelm: false, daemonConnected: true,
  })).catch(() => {});
}

/** Where a host that fails to start says why. */
export const HOST_LOG = join(HELM_DIR, 'terminals.log');

/** A surviving host finishes a numbered paste and drops repeated submissions. */
export async function writeTerminalInput(host, id, data, { submit = false, delivery, prepare } = {}) {
  const retained = delivery && host.confirmsInputWrites?.(id);
  if (retained && (await host.inputStatus(id, delivery.number)).written) {
    delivery.beforeWrite(true)();
    return;
  }
  await prepare?.();
  const written = delivery?.beforeWrite(!!retained);
  if (retained) await host.writeInput(id, data, delivery.number, submit);
  else {
    await host.write(id, data);
    if (submit) {
      await new Promise(resolve => setTimeout(resolve, 60));
      await host.write(id, '\r');
    }
  }
  written?.();
}

const HOST_BIN = fileURLToPath(new URL('../bin/helm-terminals.js', import.meta.url));

/**
 * A host that cannot start says why here rather than into `/dev/null`, which
 * is how a socket path too long for the kernel went unnoticed.
 */
function hostLog() {
  try {
    mkdirSync(HELM_DIR, { recursive: true, mode: 0o700 });
    return openSync(HOST_LOG, 'a');
  } catch {
    return 'ignore';
  }
}

/** How long to wait for a freshly spawned host to start listening. */
const START_TIMEOUT_MS = 8000;

/** Output of one agent kept until its driver binds. Matches the host's own limit. */
const PROC_BACKLOG_MAX = 32 * 1024 * 1024;

/**
 * The daemon's handle on the terminal host.
 *
 * Same surface as `Terminals` in `pty.js` - which is what the host itself
 * runs - but every call crosses a unix socket, so the shells survive this
 * process being restarted for an upgrade.
 *
 * Which terminals exist is mirrored locally, because `Sessions.list()` needs
 * that answer synchronously: the host reports its ids on connect, and after
 * that they only change when we open one or it exits.
 */
export class TerminalHost extends EventEmitter {
  #sock = null;
  #buffer = null;
  #rid = 0;
  #waiting = new Map();
  #ids = new Set();
  /**
   * Agent processes the host holds - same lifecycle, same reason. A proc's
   * session id is its id here, so `hasProc(s.id)` is the whole check.
   */
  #procs = new Set();
  #nativeSessions = new Map();
  /** proc id -> the driver's listeners, once one has bound the stream */
  #procListeners = new Map();
  /** proc id -> output nobody is holding yet, kept for whichever driver asks */
  #procBacklog = new Map();
  /** proc id -> the start of a line whose end has not come yet */
  #procPartial = new Map();
  #leaving = false;
  #connecting = null;
  #pty = null;
  #inputWrites = false;
  /** Ids Helm itself asked to end: their stop is no mystery. */
  #ending = new Set();

  /** Which socket to talk to and which systemd unit to spawn it as - the
   *  pty host by default; a proc-only instance when asked. */
  #socketPath;
  #unit;

  constructor({ socketPath = SOCKET_PATH, unit = 'helm-terminals' } = {}) {
    super();
    this.#socketPath = socketPath;
    this.#unit = unit;
  }

  /** True once a host has answered and it has a working pty. */
  get usable() { return this.#pty === true; }

  async pid(id) {
    if (!this.has(id) && !this.hasProc(id)) return null;
    try { return (await this.#call({ t: 'process.pid', id })).pid; } catch { return null; }
  }

  has(id) { return this.#ids.has(id); }
  list() { return [...this.#ids]; }
  nativeSessions() { return [...this.#nativeSessions.values()]; }

  /**
   * Connect, starting a host if there is not one already.
   *
   * `spawn: false` connects only to a host that is already running. That is
   * what a daemon wants at boot: if there is no host there are no surviving
   * terminals to reconcile, and starting one just to be told so would leave a
   * process behind on every restart.
   *
   * Returns false when the terminal host is unavailable.
   */
  async ensure({ spawn = true } = {}) {
    if (this.#sock && !this.#sock.destroyed) return this.usable;
    if (this.#connecting) return this.#connecting;
    this.#connecting = this.#open(spawn).finally(() => { this.#connecting = null; });
    return this.#connecting;
  }

  async #open(maySpawn) {
    try {
      await this.#dial();
      return this.usable;
    } catch {
      if (!maySpawn) return false;
      // Nothing listening, or something stale is. A socket file whose host is
      // gone refuses every connection until it is removed.
      if (existsSync(this.#socketPath)) {
        try { unlinkSync(this.#socketPath); } catch { /* not ours */ }
      }
      try {
        await this.#spawnHost();
        await this.#dial();
        return this.usable;
      } catch {
        return false;
      }
    }
  }

  #dial() {
    return new Promise((resolve, reject) => {
      const sock = connect(this.#socketPath);
      sock.setNoDelay?.(true);
      const fail = (err) => { sock.destroy(); reject(err); };
      sock.once('error', fail);
      sock.once('connect', () => {
        sock.off('error', fail);
        this.#attach(sock);
        // The host greets us with what it is holding; until that arrives we
        // do not know which terminals survived.
        //
        // The deadline is deliberately *not* unref'd. It was, and that made
        // a connected-but-silent host hang the caller forever: with nothing
        // else holding the loop open, the timer never fired, the promise
        // never settled, and `helm status` exited on node's unsettled
        // top-level await warning without ever printing its terminals line.
        // Clearing it on both paths is what keeps a ref'd timer honest.
        const done = (fn, arg) => { clearTimeout(timer); this.off('hello', greeted); fn(arg); };
        const greeted = (msg) => { if (msg.t === 'hello') done(resolve); };
        const timer = setTimeout(
          () => done(reject, new Error('the terminal host did not say hello')),
          4000,
        );
        this.on('hello', greeted);
      });
    });
  }

  #attach(sock) {
    this.#sock = sock;
    this.#buffer = new LineBuffer();
    sock.on('data', (chunk) => {
      this.#buffer.write(chunk);
      let line;
      while ((line = this.#buffer.read()) !== null) {
        if (!line.trim()) continue;
        try { this.#dispatch(JSON.parse(line)); } catch { /* not a frame */ }
      }
    });
    const lost = () => {
      if (this.#sock !== sock) return;
      this.#sock = null;
      // Every call in flight is now unanswerable.
      for (const p of this.#waiting.values()) p.reject(new Error('the terminal host went away'));
      this.#waiting.clear();
      for (const id of this.#procs) this.emit('proc.lost', { id });
    };
    sock.on('close', lost);
    sock.on('error', lost);
  }

  #dispatch(msg) {
    if (msg.t === 'hello') {
      this.#pty = !!msg.pty;
      this.#inputWrites = msg.inputWrites === true;
      this.#ids = new Set(msg.ids ?? []);
      this.#procs = new Set(msg.procs ?? []);
      this.#nativeSessions = new Map((msg.nativeSessions ?? []).map((s) => [s.id, s]));
      this.#takeCarried();
      this.emit('hello', msg);
      return;
    }
    if (msg.t === 'ok' || msg.t === 'err') {
      const p = this.#waiting.get(msg.rid);
      if (!p) return;
      this.#waiting.delete(msg.rid);
      msg.t === 'ok' ? p.resolve(msg.result) : p.reject(new Error(msg.error));
      return;
    }
    // A proc's bytes belong to the driver holding it - or to a small buffer
    // when none has bound yet, because the agent does not stop mid-answer
    // just because the daemon has not reopened the session.
    if (msg.t === 'proc.data') {
      const l = this.#procListeners.get(msg.id);
      if (l?.onData) {
        const end = msg.data.lastIndexOf('\n');
        this.#procPartial.set(msg.id, end < 0 ? (this.#procPartial.get(msg.id) ?? '') + msg.data : msg.data.slice(end + 1));
        l.onData(msg.data);
      } else {
        let backlog = this.#procBacklog.get(msg.id);
        if (!backlog) this.#procBacklog.set(msg.id, backlog = createReplayBuffer(PROC_BACKLOG_MAX, { trimLine: false }));
        backlog.append(msg.data);
      }
      return;
    }
    if (msg.t === 'proc.exit') {
      this.#procPartial.delete(msg.id);
      if (this.#leaving) return; // the next daemon finds it gone
      this.#procs.delete(msg.id);
      const l = this.#procListeners.get(msg.id);
      this.#procListeners.delete(msg.id);
      this.#procBacklog.get(msg.id)?.clear();
      this.#procBacklog.delete(msg.id);
      const asked = this.#ending.delete(msg.id);
      const deliver = (memory) => {
        if (l?.onExit) l.onExit({ code: msg.code, signal: msg.signal, stderr: msg.stderr, memory });
        // With no driver attached, the session itself has to close the turn
        // the dead process left open - it cannot wait for somebody to look.
        else this.emit('proc.exit', { id: msg.id, code: msg.code, signal: msg.signal, memory });
      };
      // A wrapper can report a killed child as 137 or terminate with 143.
      // Only the journal can confirm that the group ran out of memory.
      const codex = String(msg.id).startsWith('codex-');
      const wrapped = process.platform === 'linux' && (msg.code === 137 || msg.code === 143);
      if (asked || (msg.signal !== 'SIGKILL' && !wrapped && !codex)) return deliver(false);
      void stoppedForMemory([msg.unit || scopePrefix('proc', msg.id), codex && CODEX_SCOPE_PREFIX], { since: Date.now() - 30_000 })
        .then((memory) => {
          if (memory) recordMemoryStop(msg);
          deliver(memory);
        });
      return;
    }
    if (msg.t === 'native.open') {
      this.#ids.add(msg.session.id);
      this.#nativeSessions.set(msg.session.id, msg.session);
      this.emit('native.open', msg.session);
    }
    if (msg.t === 'data') this.emit('data', { id: msg.id, text: msg.text, position: msg.position });
    if (msg.t === 'exit') {
      this.#ids.delete(msg.id);
      this.#nativeSessions.delete(msg.id);
      const asked = this.#ending.delete(msg.id);
      this.emit('exit', { id: msg.id, code: msg.code });
      // Said at once; whether the memory guard did it is said after, once
      // the journal is read. Only the daemon asks (watchTerminalMemory).
      if (!asked && memoryWatch) {
        void stoppedForMemory([scopePrefix('term', msg.id)], { since: Date.now() - 30_000, waits: [1500] }).then((memory) => {
          if (!memory) return;
          recordMemoryStop({ id: msg.id, code: msg.code, cmd: 'terminal' });
          this.emit('memory.stop', { id: msg.id });
        });
      }
    }
  }

  /**
   * Start the host outside our own cgroup.
   *
   * `systemd-run --user` is what makes this work under systemd: the daemon is
   * a user unit whose default KillMode is `control-group`, so restarting it
   * kills every process it started - a plain detached child included, which
   * is exactly the problem this host exists to solve. Without systemd, being
   * its own session leader is enough.
   */
  async #spawnHost() {
    const ready = new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (existsSync(this.#socketPath)) { clearInterval(poll); clearTimeout(timer); resolve(); }
      }, 100);
      const timer = setTimeout(() => {
        clearInterval(poll);
        reject(new Error('the terminal host did not start'));
      }, START_TIMEOUT_MS);
    });

    const env = {
      HELM_DIR: process.env.HELM_DIR ?? '',
      // `systemd-run --user` does not inherit the service's environment. In
      // particular, its default PATH omits user-installed agent CLIs such as
      // Devin, so the host would accept a proc.open request for a command it
      // could never spawn.
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      // Always this instance's own path: a proc host spawned while the env
      // points at the pty socket must still bind the proc one.
      HELM_TERMINALS_SOCKET: this.#socketPath,
    };
    const passed = Object.entries(env).filter(([, v]) => v);

    const useSystemd = !process.env.HELM_NO_SYSTEMD_RUN && process.env.XDG_RUNTIME_DIR;
    if (useSystemd) {
      const args = [
        '--user', '--quiet', '--collect',
        `--unit=${this.#unit}-${process.getuid?.() ?? 0}`,
        ...passed.map(([k, v]) => `--setenv=${k}=${v}`),
        ownNode(), HOST_BIN,
      ];
      const child = spawn('systemd-run', args, { stdio: ['ignore', hostLog(), hostLog()], detached: true });
      child.unref();
      const failed = new Promise((_, reject) =>
        child.once('error', reject).once('exit', (code) => {
          if (code !== 0) reject(new Error(`systemd-run exited ${code}`));
        }));
      try {
        await Promise.race([ready, failed]);
        return;
      } catch {
        // systemd-run is not always available or permitted; fall through.
      }
    }

    const child = spawn(ownNode(), [HOST_BIN], {
      stdio: ['ignore', hostLog(), hostLog()],
      detached: true,
      env: { ...process.env, ...Object.fromEntries(passed) },
    });
    child.unref();
    await ready;
  }

  #call(msg) {
    return new Promise((resolve, reject) => {
      if (!this.#sock || this.#sock.destroyed) return reject(new Error('no terminal host'));
      const rid = ++this.#rid;
      this.#waiting.set(rid, { resolve, reject });
      // Plain ASCII: a process host from an older Helm lives on after an
      // update, and it breaks a letter whose bytes arrive in two pieces.
      this.#sock.write(JSON.stringify({ ...msg, rid }).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n');
      setTimeout(() => {
        if (this.#waiting.delete(rid)) reject(new Error(`${msg.t} timed out`));
      }, 15_000).unref?.();
    });
  }

  async open(id, opts = {}) {
    await this.ensure();
    this.#ending.delete(id);
    // A memory group of its own (cgroup-scope.js). Asked here, not in the
    // host: a host keeps running its old code across updates. A CLI
    // terminal's host is versioned and reads its arguments, so it makes the
    // group itself (pty.js).
    if (!opts.native && !opts.scoped) {
      const file = opts.cmd || opts.shell || process.env.SHELL || '/bin/bash';
      const scoped = await scopeCommand('term', id, file, opts.cmd ? (opts.args ?? []) : ['-l'], opts.exactEnv ? opts.env : process.env);
      if (scoped) opts = { ...opts, cmd: scoped.cmd, args: scoped.args, scoped: true, env: opts.exactEnv ? scopeEnv(opts.env ?? {}) : opts.env };
    }
    const r = await this.#call({ t: 'open', id, ...opts });
    this.#ids.add(id);
    return { id, pid: r?.pid ?? null };
  }

  async snapshot(id, { cols, rows, persistent = false } = {}) {
    await this.ensure();
    return this.#call({ t: 'view', id, cols, rows, persistent });
  }

  async view(id, options) { return (await this.snapshot(id, options)).text; }

  renew(id)              { return this.#call({ t: 'renew', id }); }
  unview(id)             { return this.#call({ t: 'unview', id }).catch(() => {}); }
  write(id, data)        { return this.#call({ t: 'write', id, data }); }
  confirmsInputWrites() { return this.#inputWrites; }
  inputStatus(id, number) { return this.#call({ t: 'input.status', id, number }); }
  writeInput(id, data, number, submit) { return this.#call({ t: 'input.write', id, data, number, submit }); }
  resize(id, cols, rows) { return this.#call({ t: 'resize', id, cols, rows }).catch(() => {}); }

  // ------------------------------------------------- agent processes (procs)

  hasProc(id) { return this.#procs.has(id); }

  /** Start a pipe-stdio process on the host, or attach to the one it kept. */
  async openProc(id, spec) {
    await this.ensure();
    // The host may have been started by an older daemon (or by systemd with
    // a sparse environment). Carry the daemon's lookup path with each open
    // so a restart can still find user-installed CLIs without restarting a
    // host that may be holding another live agent.
    let env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...(spec.env ?? {}) };
    // A memory group of its own, so the memory guard stops this agent
    // alone (cgroup-scope.js). Same pid and pipes; an adopted one keeps its.
    if (!this.#procs.has(id)) {
      this.#ending.delete(id);
      const scoped = await scopeCommand('proc', id, spec.cmd, spec.args ?? [], env);
      if (scoped) { spec = { ...spec, cmd: scoped.cmd, args: scoped.args, unit: scoped.unit }; env = scopeEnv(env); }
    }
    const r = await this.#call({ t: 'proc.open', id, ...spec, env });
    this.#procs.add(id);
    return r;
  }

  /**
   * A live proc's stdio as the pipe-shaped object a driver drives. Output
   * the agent produced before anyone bound is replayed first, in order.
   * `detach` hands the stream back without touching the process - what the
   * daemon calls when it is the one going away.
   */
  procPipe(id) {
    if (!this.#procs.has(id)) return null;
    const l = {};
    this.#procListeners.set(id, l);
    return {
      write: (data, receiptId, confirm = false) => {
        const write = this.#call({ t: 'proc.write', id, data, receiptId, ...(confirm ? { confirm: true } : {}) });
        return confirm ? write : write.catch(() => {});
      },
      receipt: (receiptId, seen = false, withdrawn = false) => this.#call({ t: 'proc.receipt', id, receiptId, seen, withdrawn }).catch(() => null),
      end: () => { this.#ending.add(id); return this.#call({ t: 'proc.end', id }).catch(() => {}); },
      kill: (signal) => { this.#ending.add(id); return this.#call({ t: 'proc.kill', id, signal }).catch(() => {}); },
      onData: (cb) => {
        l.onData = cb;
        const buffer = this.#procBacklog.get(id);
        const backlog = buffer?.text() ?? '';
        buffer?.clear();
        this.#procBacklog.delete(id);
        if (backlog) queueMicrotask(() => { if (l.onData === cb) cb(backlog); });
      },
      onExit: (cb) => { l.onExit = cb; },
      detach: () => { if (this.#procListeners.get(id) === l) this.#procListeners.delete(id); },
    };
  }

  async close(id) {
    this.#ending.add(id);
    this.#ids.delete(id);
    await this.#call({ t: 'close', id }).catch(() => {});
  }

  /** Ask the host to close everything and exit. */
  async shutdown() {
    await this.#call({ t: 'shutdown' }).catch(() => {});
    this.detach();
  }

  /**
   * The daemon is going away: leave its agents' unread output for the next
   * one. Reads what the host already sent, then saves it with the half line
   * each driver was still waiting on. Without this, a restart in the middle
   * of a line lost that reply.
   */
  async handOff() {
    const sock = this.#sock;
    if (!sock || sock.destroyed) return;
    this.#leaving = true;
    this.#sock = null;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      sock.once('close', () => { clearTimeout(timer); resolve(); });
      sock.end();
    });
    sock.destroy();
    const carried = {};
    for (const id of this.#procs) {
      const text = (this.#procPartial.get(id) ?? '') + (this.#procBacklog.get(id)?.text() ?? '');
      if (text) carried[id] = text;
    }
    if (Object.keys(carried).length) writeFileSync(this.#carriedPath, JSON.stringify(carried), { mode: 0o600 });
  }

  get #carriedPath() { return `${this.#socketPath}.carried`; }

  /** What the last daemon had not read goes in front of what the host kept. */
  #takeCarried() {
    let carried;
    try { carried = JSON.parse(readFileSync(this.#carriedPath, 'utf8')); } catch { carried = {}; }
    rmSync(this.#carriedPath, { force: true });
    for (const [id, text] of Object.entries(carried)) if (this.#procs.has(id)) this.#dispatch({ t: 'proc.data', id, data: text });
  }

  /** Drop the connection without touching the terminals it holds. */
  detach() {
    this.#sock?.destroy();
    this.#sock = null;
  }
}

/**
 * Every CLI terminal host on this machine, as one: new terminals open in the
 * current version's host, and each running one is reached in whichever host
 * holds it. An older host is let go as soon as it holds nothing, so it can
 * exit on its own.
 */
export class NativeHosts extends EventEmitter {
  #current;
  #older = new Map();
  #olderPaths;
  #make;

  constructor({ current, olderPaths = olderNativeSockets, make = (socketPath) => new TerminalHost({ socketPath, unit: 'helm-native-old' }) } = {}) {
    super();
    this.#current = current ?? new TerminalHost({ socketPath: NATIVE_SOCKET_PATH, unit: NATIVE_UNIT });
    this.#olderPaths = olderPaths;
    this.#make = make;
    this.#forward(this.#current);
  }

  #forward(host, older = false) {
    for (const event of ['data', 'native.open', 'hello', 'memory.stop']) host.on(event, (payload) => this.emit(event, payload));
    host.on('exit', (payload) => {
      this.emit('exit', payload);
      if (older && !host.list().length) this.#release(host);
    });
  }

  #release(host) {
    for (const [path, h] of this.#older) if (h === host) this.#older.delete(path);
    host.detach();
  }

  async #adoptOlder() {
    for (const path of this.#olderPaths()) {
      if (this.#older.has(path)) continue;
      const host = this.#make(path);
      if (!(await host.ensure({ spawn: false }).catch(() => false)) || !host.list().length) { host.detach(); continue; }
      this.#older.set(path, host);
      this.#forward(host, true);
      this.emit('hello', {});
    }
  }

  get usable() { return this.#current.usable; }
  #all() { return [this.#current, ...this.#older.values()]; }
  #owner(id) { return this.#all().find((h) => h.has(id)) ?? this.#current; }

  async ensure(opts = {}) {
    const ok = await this.#current.ensure(opts);
    await this.#adoptOlder();
    return ok;
  }
  pid(id) { return this.#owner(id).pid(id); }
  has(id) { return this.#all().some((h) => h.has(id)); }
  list() { return this.#all().flatMap((h) => h.list()); }
  nativeSessions() { return this.#all().flatMap((h) => h.nativeSessions()); }
  open(id, opts) { return this.#current.open(id, opts); }
  view(id, opts) { return this.#owner(id).view(id, opts); }
  snapshot(id, opts) { return this.#owner(id).snapshot(id, opts); }
  renew(id) { return this.#owner(id).renew(id); }
  unview(id) { return this.#owner(id).unview(id); }
  write(id, data) { return this.#owner(id).write(id, data); }
  confirmsInputWrites(id) { return this.#owner(id).confirmsInputWrites(); }
  inputStatus(id, number) { return this.#owner(id).inputStatus(id, number); }
  writeInput(id, data, number, submit) { return this.#owner(id).writeInput(id, data, number, submit); }
  resize(id, cols, rows) { return this.#owner(id).resize(id, cols, rows); }
  close(id) { return this.#owner(id).close(id); }
  async shutdown() { for (const h of this.#all()) await h.shutdown(); this.#older.clear(); }
  detach() { for (const h of this.#all()) h.detach(); this.#older.clear(); }
}
