import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { HELM_DIR } from './paths.js';
import { processArgv } from './procinfo.js';
import { startDurableWork, WORK_TIMEOUT_MS } from './work-command.js';
import { readExecution, writeExecution } from './execution-store.js';

const PAGE_BYTES = 64 * 1024;
// A command often ends just after its last output. A short pause sends both in
// one answer, which saves the caller a full trip to read only the exit code.
const SETTLE_MS = 20;
const MAX_STDIN = 1024 * 1024;
const RETAIN_MS = 60 * 60_000;
const ID = /^[a-f0-9]{32}$/;
const MISSING = 'command not found; it may have expired. Do not automatically rerun it.';

const supervisors = new Set();
/** How long a new supervisor may take to show its own command line. */
const STARTING_MS = 10_000;
function alive(pid, directory, createdAt) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    // A reused process id or a zombie is not our supervisor. A Mac must start
    // a program to read this, so an id that was right once stays right there.
    const known = `${pid} ${directory}`;
    if (supervisors.has(known)) return true;
    const argv = processArgv(pid);
    // Linux shows no arguments for a moment while a program starts. A read
    // sent right behind the start met that, and called 3 of 40 commands
    // "unknown" on a busy laptop while they ran as they should.
    if (argv && !argv.length && Date.now() - createdAt < STARTING_MS) return true;
    const cmd = argv?.join(' ') ?? '';
    const ours = cmd.includes(directory) && /\/helm-work\.js( |$)/.test(cmd);
    if (ours && process.platform === 'darwin') supervisors.add(known);
    return ours;
  } catch (error) { return error.code === 'EPERM'; }
}

/** The detached supervisor owns each command and its saved output. */
export class ExecutionJobs {
  #closed = false;
  #waiters = new Set();
  constructor({ launch = startDurableWork, directory = join(HELM_DIR, 'execution-jobs'), retainMs = RETAIN_MS, watchFiles = watch } = {}) {
    Object.assign(this, { launch, directory, retainMs, watchFiles });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.sweep = setInterval(() => void this.#sweep(), Math.max(1, Math.min(retainMs, 60_000)));
    this.sweep.unref?.();
    void this.#sweep();
  }

  #dir(id) { if (!ID.test(id ?? '')) throw new Error('invalid command id'); return join(this.directory, id); }
  #expire(dir, job) {
    if (job.finishedAt && Date.now() - job.finishedAt >= this.retainMs && !job.expired) {
      // Drop the output and keep the result and identity.
      job = { id: job.id, owner: job.owner, fingerprint: job.fingerprint, status: 'exited',
        finishedAt: job.finishedAt, expired: true,
        seq: job.seq, exitCode: job.exitCode, signal: job.signal, reason: job.reason, error: job.error,
        ...(job.keepResult ? { keepResult: true } : {}) };
      writeExecution(dir, job);
    }
    return job;
  }
  /** command id -> when a sweep must look at it again; never for one that has expired. */
  #due = new Map();
  #sweeping = false;
  /**
   * One file at a time, and each finished record once. A laptop kept 12,000
   * of them, and reading all at once every minute stopped Helm for 3 to 6 s.
   */
  async #sweep() {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      for (const id of await readdir(this.directory)) {
        if (this.#closed) return;
        if (!ID.test(id) || Date.now() < (this.#due.get(id) ?? 0)) continue;
        const dir = this.#dir(id);
        try {
          const job = this.#expire(dir, JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')));
          if (job.finishedAt) this.#due.set(id, job.expired ? Infinity : job.finishedAt + this.retainMs);
        } catch { /* Leave an incomplete record in place. */ }
      }
    } catch { /* The next read or sweep can try again. */ }
    finally { this.#sweeping = false; }
  }
  #load(id, owner) {
    const dir = this.#dir(id);
    let job;
    try { job = readExecution(dir); } catch { throw new Error(MISSING); }
    if (job.owner !== owner) throw new Error(MISSING);
    job = this.#expire(dir, job);
    // Older records may already have lost their exit details.
    if (job.expired && !('exitCode' in job)) throw new Error(MISSING);
    return job;
  }
  #status(id, job) {
    if (job.status === 'exited') return job;
    const dir = this.#dir(id);
    let pid;
    try { pid = Number(readFileSync(join(dir, 'supervisor.pid'), 'utf8')); } catch { /* Worker may still be starting. */ }
    if (pid && !alive(pid, dir, job.createdAt)) {
      // Re-read after the process exits, in case it saved its result meanwhile.
      try { const latest = readExecution(dir); if (latest.status === 'exited') return latest; } catch {}
      return { ...job, status: 'exited', exitCode: 1, error: 'Command status is unknown. Do not rerun it.' };
    }
    if (!pid && Date.now() - job.createdAt > STARTING_MS) {
      return { ...job, status: 'exited', exitCode: 1, error: 'Command status is unknown. Do not rerun it.' };
    }
    return job;
  }

  start(params, owner, { stdin, node, keepResult = false, keys } = {}) {
    if (this.#closed) throw new Error('Helm is stopping; no command was started.');
    const { id, argv, heavy = false, timeout = WORK_TIMEOUT_MS, env = {} } = params;
    const dir = this.#dir(id), cwd = params.cwd ?? homedir();
    if (!Array.isArray(argv) || !argv.length || argv.length > 256 || argv.some(a => typeof a !== 'string' || a.includes('\0')) || !argv[0] || argv.join('').length > 64 * 1024) throw new Error('invalid command arguments');
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0')) throw new Error('command cwd must be an absolute path');
    if (typeof heavy !== 'boolean' || !Number.isInteger(timeout) || timeout < 1 || timeout > 24 * 60 * 60_000) throw new Error('invalid command timeout or heavy flag');
    if (!env || typeof env !== 'object' || Array.isArray(env) || Object.entries(env).length > 128 || Object.entries(env).some(([k,v]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== 'string' || v.includes('\0')) || JSON.stringify(env).length > 64 * 1024) throw new Error('invalid command environment');
    // Input for the command: helm tools run sends it base64 in params, and a
    // trigger passes its event as a Buffer. A durable command has no live pipe
    // to the caller, so the whole input is saved beside the job first.
    if (params.stdin != null && (typeof params.stdin !== 'string' || params.stdin.length > Math.ceil(MAX_STDIN / 3) * 4)) throw new Error('command input is too large; the limit is 1 MB');
    const input = stdin != null ? Buffer.from(stdin) : params.stdin != null ? Buffer.from(params.stdin, 'base64') : null;
    const spec = { argv, cwd, heavy, timeout, env, ...(input ? { stdin: true } : {}) };
    const fingerprint = createHash('sha256').update(JSON.stringify(keys ? { ...spec, keyPermit: params.keyPermit } : spec))
      .update(input ? createHash('sha256').update(input).digest('hex') : '').digest('hex');
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let existing;
      try { existing = readExecution(dir); } catch { throw new Error('command record is incomplete; do not rerun it'); }
      if (existing.owner !== owner || existing.fingerprint !== fingerprint) throw new Error('command id already belongs to another request');
      if (!(keepResult && existing.keepResult) && (existing.expired || (existing.finishedAt && Date.now() - existing.finishedAt >= this.retainMs))) throw new Error(MISSING);
      return { id, status: this.#status(id, existing).status, ...(input ? { stdin: true } : {}) };
    }
    const job = { id, owner, fingerprint, status: 'starting', createdAt: Date.now(), seq: 0, chunks: [], bytes: 0, exitCode: null,
      ...(keepResult ? { keepResult: true } : {}) };
    writeExecution(dir, job);
    const specFile = join(dir, 'spec.json');
    const failed = error => {
      try { rmSync(specFile, { force: true }); rmSync(join(dir, 'stdin'), { force: true }); } catch {}
      try { writeExecution(dir, { ...job, status: 'exited', error: error.message, exitCode: 1, finishedAt: Date.now() }); } catch {}
    };
    try {
      if (input) writeFileSync(join(dir, 'stdin'), input, { mode: 0o600, flag: 'wx' });
      writeFileSync(specFile, JSON.stringify(spec), { mode: 0o600, flag: 'wx' });
    }
    catch (error) { failed(error); throw error; }
    let child;
    try {
      child = this.launch(spec, { directory: dir, ...(node ? { node } : {}), ...(keys ? { keys } : {}) });
      child.on('error', failed);
    } catch (error) { failed(error); }
    // The worker may already be running. A failed pid write must not remove
    // its command file or claim that it did not start; the worker writes it too.
    if (child?.pid) try { writeFileSync(join(dir, 'supervisor.pid'), String(child.pid), { mode: 0o600 }); } catch {}
    return { id, status: 'starting', ...(input ? { stdin: true } : {}) };
  }

  /** Resolve with the saved state once `ready` accepts it, or after `ms`. */
  async #until(id, owner, ms, ready) {
    const current = () => this.#status(id, this.#load(id, owner));
    await new Promise(resolve => {
      let watcher, timer;
      const done = () => { clearTimeout(timer); watcher?.close(); this.#waiters.delete(done); resolve(); };
      const check = () => { try { if (this.#closed || ready(current())) done(); } catch { done(); } };
      this.#waiters.add(done);
      try { watcher = this.watchFiles(this.#dir(id), (_event, file) => { if (!file || String(file) === 'state.json') check(); }); }
      catch { /* The timeout still returns the current state. */ }
      timer = setTimeout(done, ms);
      check();
    });
    return current();
  }

  async read({ id, since = 0, wait = 0 }, owner, { resultOnly = false } = {}) {
    if (!Number.isInteger(since) || since < 0 || !Number.isInteger(wait) || wait < 0 || wait > 10_000) throw new Error('invalid command cursor or wait');
    const deadline = Date.now() + wait;
    let job = this.#status(id, this.#load(id, owner));
    if (resultOnly) return { status: job.status, exitCode: job.exitCode, error: job.error };
    const ended = state => state.status === 'exited';
    const pageFull = state => (state.chunks ?? []).reduce((sum, chunk) => chunk.seq > since ? sum + chunk.bytes : sum, 0) >= PAGE_BYTES;
    // A change with no output, such as "running", tells the caller nothing.
    if (wait && !ended(job) && job.seq <= since) job = await this.#until(id, owner, wait, state => ended(state) || state.seq > since);
    // The pause is part of the caller's wait, never added to it.
    const settle = Math.min(SETTLE_MS, deadline - Date.now());
    if (settle > 0 && !ended(job) && job.seq > since) job = await this.#until(id, owner, settle, state => ended(state) || pageFull(state));
    const chunks = []; let bytes = 0;
    for (const chunk of job.chunks ?? []) {
      if (chunk.seq <= since) continue;
      if (bytes + chunk.bytes > PAGE_BYTES) break;
      bytes += chunk.bytes; chunks.push({ seq: chunk.seq, stream: chunk.stream, data: chunk.data });
    }
    const last = chunks.at(-1)?.seq ?? since;
    return { id, status: job.status, reason: job.reason, exitCode: job.exitCode, signal: job.signal, error: job.error,
      chunks, last, more: !job.expired && job.seq > last,
      truncated: job.expired ? since < (job.seq ?? 0) : since < (job.chunks?.[0]?.seq ?? 1) - 1 };
  }

  cancel({ id }, owner) {
    const job = this.#status(id, this.#load(id, owner));
    if (job.status !== 'exited') writeFileSync(join(this.#dir(id), 'cancel'), '', { mode: 0o600 });
    return { id, status: job.status };
  }

  async stop() {
    this.#closed = true;
    clearInterval(this.sweep);
    for (const done of [...this.#waiters]) done();
  }
}
