#!/usr/bin/env node
import { createReplayBuffer } from '../src/replay-buffer.js';
import { nativeLaunchSettings } from '../src/native-settings.js';
/**
 * The terminal host.
 *
 * helm's daemon restarts whenever it is upgraded, and a pty is a child of
 * whoever opened it - so terminals used to die with it, taking a running
 * build or a tailed log with them. This process owns them instead. It does
 * almost nothing: hold ptys, keep their scrollback, and pass bytes over a
 * unix socket. The daemon connects, drops away on restart, and reconnects to
 * find everything still running.
 *
 * It must live outside the daemon's cgroup, or systemd kills it along with
 * the service it was started from; `terminals.js` handles that when spawning.
 */
import { createServer } from 'node:net';
import { LineBuffer } from '../src/line-buffer.js';
import { spawn } from 'node:child_process';
import { existsSync, unlinkSync, mkdirSync, chmodSync } from 'node:fs';
import { HELM_DIR } from '../src/paths.js';
import { Terminals, loadPty, ptyUnavailable } from '../src/pty.js';
import { SOCKET_PATH } from '../src/terminals.js';
import { recordStop, recentPrograms } from '../src/agent-stops.js';

// Socket selectors belong to this host, not its shells or agents. Leaking
// them makes nested Helm commands (including tests) reach the parent host.
delete process.env.HELM_TERMINALS_SOCKET;
delete process.env.HELM_PROCS_SOCKET;

/** With nothing left to hold, there is no reason to stay resident. */
const IDLE_EXIT_MS = 60_000;
/**
 * A CLI started from a terminal outlives that window, so the app can carry
 * it on. One nobody is watching that has drawn nothing for this long is
 * sitting at its prompt: end it. A working TUI redraws its spinner, and the
 * conversation stays in the CLI's history to resume.
 */
const NATIVE_ABANDONED_MS = Number(process.env.HELM_NATIVE_ABANDONED_MS) || 30 * 60_000;
/**
 * Per-proc output kept while nobody is attached - a restart's worth, not a
 * history. One picture an agent reads is over 1 MB on its own line; at 256 KB
 * a restart lost it and every reply before it (2026-12-25).
 */
const PROC_BACKLOG_MAX = 32 * 1024 * 1024;

const terminals = new Terminals();
const clients = new Set();
let idleTimer = null;

/**
 * Headless agent processes - the ACP sessions - held here for the same
 * reason the ptys are: the daemon is restartable, a conversation is not.
 * `procs` maps a session id to { child, errTail, backlog }, where backlog
 * is stdout produced while no client was connected, flushed on the next
 * attach so a turn that finished mid-restart still reports its end.
 */
const procs = new Map();
// Launch metadata contains no environment or credentials. It lets a new
// daemon discover native CLIs even when the laptop terminal has detached.
const nativeSessions = new Map();
const terminalInputs = new Map();

const send = (sock, msg) => {
  if (!sock.writable) return;
  const accepted = sock.write(JSON.stringify(msg) + '\n');
  if (!accepted && msg.t === 'data') terminals.waitForDrain(msg.id, sock);
};
const broadcast = (msg) => { for (const c of clients) send(c, msg); };

terminals.on('data', ({ id, text, position }) => broadcast({ t: 'data', id, text, position }));
terminals.on('exit', ({ id, code }) => {
  nativeSessions.delete(id);
  terminalInputs.delete(id);
  broadcast({ t: 'exit', id, code });
  armIdleExit();
});
setInterval(() => {
  for (const id of nativeSessions.keys()) {
    if (terminals.unwatchedQuiet(id) >= NATIVE_ABANDONED_MS) {
      nativeSessions.delete(id);
      terminals.close(id);
    }
  }
}, Math.min(60_000, NATIVE_ABANDONED_MS)).unref?.();

function procOut(id, data) {
  const p = procs.get(id);
  // Keep the agent's numbered reply outside the scrollback. A long answer
  // can fill the scrollback while the daemon is away.
  if (p?.receipts?.size) {
    p.receiptLines.write(data);
    let line;
    while ((line = p.receiptLines.read()) !== null) {
      if (!line.includes('helm-input-')) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.type !== 'response' || m.command !== 'prompt' || typeof m.success !== 'boolean'
        || p.receipts.get(m.id) !== null) continue;
      p.receipts.set(m.id, { id: m.id, type: m.type, command: m.command, success: m.success,
        ...(typeof m.data?.disposition === 'string' ? { disposition: m.data.disposition } : {}),
        ...(typeof m.error === 'string' ? { error: m.error.slice(0, 2000) } : {}) });
    }
  }
  if (clients.size === 0) {
    if (p) p.backlog.append(data);
    return;
  }
  broadcast({ t: 'proc.data', id, data });
}

function procOpen(msg) {
  const existing = procs.get(msg.id);
  if (existing) return { ok: true, pid: existing.child.pid, existing: true };
  return new Promise((resolve, reject) => {
    const child = spawn(msg.cmd, msg.args ?? [], {
      cwd: msg.cwd || undefined,
      env: msg.env ? { ...process.env, ...msg.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const proc = { child, errTail: '', backlog: createReplayBuffer(PROC_BACKLOG_MAX, { trimLine: false }), startedAt: Date.now(), askedByHelm: false };
    let spawned = false;
    procs.set(msg.id, proc);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => procOut(msg.id, d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { proc.errTail = (proc.errTail + d).slice(-4000); });

    const remove = () => {
      proc.backlog.clear();
      procs.delete(msg.id);
      armIdleExit();
    };
    const reportExit = (code, stderr = null, signal = null) => {
      remove();
      const at = Date.now();
      // Keep a record of every stop that was not a clean exit (agent-stops.js):
      // the sender of a stray SIGTERM is otherwise never known.
      if (code !== 0 || signal) {
        const entry = {
          at, id: msg.id, pid: child.pid, cmd: String(msg.cmd || '').split('/').pop(),
          code, signal, askedByHelm: proc.askedByHelm, daemonConnected: clients.size > 0,
          ranMs: Date.now() - proc.startedAt,
          stderr: (stderr || proc.errTail.trim().split('\n').pop() || '').slice(0, 300) || null,
        };
        void recentPrograms().then((programs) => recordStop({ ...entry, programs }));
      }
      broadcast({
        t: 'proc.exit', id: msg.id, code, signal, at, pid: child.pid, unit: msg.unit,
        stderr: stderr || proc.errTail.trim().split('\n').pop() || null,
      });
    };
    const failBeforeSpawn = (err) => {
      remove();
      reject(new Error(`could not start ${msg.cmd}: ${String(err?.message || err)}`));
    };

    // Do not acknowledge proc.open until Node has emitted `spawn`. An
    // `error` such as ENOENT used to arrive after the success response,
    // leaving the daemon with a pipe for a process that never existed.
    child.once('spawn', () => {
      spawned = true;
      resolve({ ok: true, pid: child.pid });
    });
    child.on('exit', (code, signal) => {
      if (!spawned) return failBeforeSpawn(new Error(`exited before spawn (code ${code})`));
      reportExit(code, null, signal);
    });
    child.on('error', (err) => {
      if (!spawned) return failBeforeSpawn(err);
      reportExit(-1, String(err?.message || err));
    });
  });
}

/** A process Helm itself asked to end: its stop is not a mystery. */
function procEnding(id) {
  const p = procs.get(id);
  if (p) p.askedByHelm = true;
  return p;
}

function procDrop() {
  for (const p of procs.values()) {
    p.askedByHelm = true;
    p.backlog.clear();
    try { p.child.kill('SIGTERM'); } catch { /* already gone */ }
  }
  procs.clear();
}

/**
 * Leave once there is nothing to hold and nobody attached. A host that
 * outlived its terminals would just be a stray process on the machine.
 */
let idleSince = Date.now();
function armIdleExit() {
  idleSince = Date.now();
  if (idleTimer) return;
  // A repeating check rather than a one-shot timer: a host that missed its
  // arming - a client that vanished without a close, say - would otherwise
  // sit on the machine forever holding nothing.
  idleTimer = setInterval(() => {
    // Our socket is gone - removed with a temp directory, or cleared by
    // somebody starting a replacement. Nothing can ever connect to us again,
    // so holding terminals nobody can reach helps no one.
    if (!existsSync(SOCKET_PATH) && clients.size === 0) {
      terminals.closeAll();
      process.exit(0);
    }
    if (terminals.list().length || procs.size || clients.size) { idleSince = Date.now(); return; }
    if (Date.now() - idleSince < IDLE_EXIT_MS) return;
    try { unlinkSync(SOCKET_PATH); } catch { /* already gone */ }
    process.exit(0);
  }, 15_000);
  idleTimer.unref?.();
}

async function handle(msg, viewer) {
  switch (msg.t) {
    case 'open':
      {
        const terminal = await terminals.open(msg.id, msg);
        if (msg.native && !nativeSessions.has(msg.id)) {
          const session = { id: msg.id, engine: msg.native.engine, cwd: msg.cwd,
            configHome: msg.native.configHome, nativePid: terminal.pty.pid, settings: nativeLaunchSettings(msg.native.engine, msg.args),
            nativeChat: !!msg.native.nativeChat,
            conversation: msg.native.conversation ?? null, createdAt: Date.now() };
          nativeSessions.set(msg.id, session);
          broadcast({ t: 'native.open', session });
        }
        return { ok: true, pid: terminal.pty.pid };
      }
    case 'view':    return terminals.snapshot(msg.id, { ...msg, viewer });
    case 'renew':   return terminals.renew(msg.id, viewer);
    case 'unview':  terminals.unview(msg.id, viewer); return { ok: true };
    case 'write':   terminals.write(msg.id, msg.data, viewer); return { ok: true };
    case 'input.status': return terminalInputs.get(msg.id)?.get(msg.number) ?? { written: false };
    case 'input.write': {
      if (!/^[a-f0-9-]{36}$/.test(msg.number ?? '') || typeof msg.data !== 'string') {
        throw new Error('Choose a valid terminal message.');
      }
      if (!terminals.list().includes(msg.id)) throw new Error('that terminal has ended');
      let inputs = terminalInputs.get(msg.id);
      if (!inputs) terminalInputs.set(msg.id, inputs = new Map());
      if (inputs.has(msg.number)) return inputs.get(msg.number);
      const write = Promise.resolve().then(async () => {
        terminals.write(msg.id, msg.data, viewer);
        if (msg.submit) {
          await new Promise(resolve => setTimeout(resolve, 60));
          terminals.write(msg.id, '\r', viewer);
        }
        return { written: true };
      });
      inputs.set(msg.number, write);
      return write;
    }
    case 'resize':  terminals.resize(msg.id, msg.cols, msg.rows, viewer); return { ok: true };
    // The pty's own exit event reports the end, once.
    case 'close':   nativeSessions.delete(msg.id); terminals.close(msg.id); armIdleExit(); return { ok: true };
    case 'process.pid': return { pid: terminals.pid(msg.id) ?? procs.get(msg.id)?.child.pid ?? null };
    case 'list':    return { ids: terminals.list() };

    // Pipe-stdio processes, held on the same terms as the ptys.
    case 'proc.open':  return procOpen(msg);
    case 'proc.write': {
      const proc = procs.get(msg.id);
      if (msg.confirm && !proc?.child.stdin.writable) throw new Error('The agent process has ended.');
      if (proc && /^helm-input-[a-f0-9-]{36}$/.test(msg.receiptId ?? '')) {
        proc.numberedWrites ??= new Set();
        if (proc.numberedWrites.has(msg.receiptId)) return { ok: true, duplicate: true };
        proc.numberedWrites.add(msg.receiptId);
        if (!proc.receipts?.size) proc.receiptLines = new LineBuffer();
        proc.receipts ??= new Map();
        proc.receipts.set(msg.receiptId, null);
      }
      proc?.child.stdin.write(msg.data);
      return { ok: true };
    }
    case 'proc.receipt': {
      const proc = procs.get(msg.id);
      const response = proc?.receipts?.get(msg.receiptId);
      if (msg.seen && response) {
        proc.receipts.delete(msg.receiptId);
        if (response.success === false || msg.withdrawn === true && response.disposition === 'queued') proc.numberedWrites.delete(msg.receiptId);
      }
      return response ?? null;
    }
    case 'proc.end':   procEnding(msg.id)?.child.stdin.end(); return { ok: true };
    case 'proc.kill':  procEnding(msg.id)?.child.kill(msg.signal || 'SIGTERM'); return { ok: true };
    case 'proc.list':  return { ids: [...procs.keys()] };
    // Asked to go: close what we hold rather than orphan it. Used by tests
    // and by anything that wants the machine left tidy.
    case 'shutdown':
      setTimeout(() => {
        terminals.closeAll();
        procDrop();
        try { unlinkSync(SOCKET_PATH); } catch { /* already gone */ }
        process.exit(0);
      }, 20).unref?.();
      return { ok: true };
    default: throw new Error(`unknown request: ${msg.t}`);
  }
}

mkdirSync(HELM_DIR, { recursive: true, mode: 0o700 });
// A socket left behind by a host that was killed refuses connections; the
// client unlinks it before spawning us, and this is the second line of
// defence for the case where two hosts race to start.
if (existsSync(SOCKET_PATH)) {
  try { unlinkSync(SOCKET_PATH); } catch { /* not ours to remove */ }
}

const pty = await loadPty();

const server = createServer((sock) => {
  clients.add(sock);
  sock.setNoDelay?.(true);

  // Say what we are straight away, so a daemon that has just restarted knows
  // which terminals and agent processes survived without having to ask - then
  // hand it anything those processes said while nobody was listening.
  send(sock, { t: 'hello', pty: !!pty, reason: pty ? null : ptyUnavailable(), inputWrites: true,
    ids: terminals.list(), procs: [...procs.keys()], nativeSessions: [...nativeSessions.values()] });
  for (const [id, p] of procs) {
    const backlog = p.backlog.text();
    if (backlog) { send(sock, { t: 'proc.data', id, data: backlog }); p.backlog.clear(); }
  }

  const lines = new LineBuffer();
  sock.on('data', async (chunk) => {
    lines.write(chunk);
    let line;
    while ((line = lines.read()) !== null) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      try {
        send(sock, { t: 'ok', rid: msg.rid, result: await handle(msg, sock) });
      } catch (err) {
        send(sock, { t: 'err', rid: msg.rid, error: String(err?.message || err) });
      }
    }
  });

  const gone = () => { clients.delete(sock); for (const id of terminals.list()) terminals.unview(id, sock); armIdleExit(); };
  // A daemon that says goodbye reads up to here: later output waits for the next one.
  sock.on('end', gone);
  sock.on('close', gone);
  sock.on('error', gone);
});

// Saying why beats dying silently: a client only sees "no host appeared".
server.on('error', (err) => {
  console.error(`[helm-terminals] cannot listen on ${SOCKET_PATH}: ${err.message}`);
  process.exit(1);
});

server.listen(SOCKET_PATH, () => {
  chmodSync(SOCKET_PATH, 0o600);
  // The daemon waits for this line before connecting.
  console.log(JSON.stringify({ ready: true, socket: SOCKET_PATH, pty: !!pty }));
  armIdleExit();
});

// Terminals are the point of this process; going quietly on SIGTERM means
// closing them rather than orphaning ptys nobody can reach.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    terminals.closeAll();
    procDrop();
    try { unlinkSync(SOCKET_PATH); } catch { /* already gone */ }
    process.exit(0);
  });
}
