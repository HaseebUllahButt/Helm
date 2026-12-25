import { openSync, writeSync, closeSync, readFileSync, readSync, fstatSync, watch } from 'node:fs';
import { macProcess, processArgv, processCwd, processTty, processStart } from './procinfo.js';
import { execFileSync } from 'node:child_process';
import { ENGINES } from './engines.js';

/**
 * Moving a CLI that was started before Helm into a terminal both sides share.
 *
 * Nothing can be typed into another program's terminal after the fact, so
 * the conversation moves instead: the same command, account, settings and
 * folder, reopened on the saved conversation inside a terminal the laptop and
 * the app both reach. The rule the whole thing is built around is that the
 * owner's work is never cut off - it switches at the prompt, or right after
 * the step it is on, and picks up with "continue".
 */

/** Exactly how a running CLI was started: what it ran, with which settings, where, on which terminal. */
export function readProcess(pid) {
  const exact = macProcess(pid);
  const argv = exact?.argv ?? processArgv(pid);
  if (!argv) throw new Error('that CLI is no longer running');
  return { argv, env: exact ? { ...process.env, ...exact.env } : processEnv(pid), cwd: processCwd(pid), tty: processTty(pid) };
}

function processEnv(pid) {
  if (process.platform === 'linux') {
    return Object.fromEntries(readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(Boolean)
      .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
  }
  // macOS: ps -E appends the environment to the command for the owner's own processes.
  const command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const withEnv = execFileSync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const env = {};
  for (const m of withEnv.slice(command.length).matchAll(/(?:^|\s)([A-Za-z_][A-Za-z0-9_]*)=(\S*)/g)) env[m[1]] = m[2];
  // Whatever ps could not show comes from Helm's own environment, so the
  // CLI still finds its tools.
  return { ...process.env, ...env };
}

const VALUE_FLAGS = new Set(['--resume', '-r', '--session', '--session-id', '--restore', '--conversation']);

/**
 * The same command, pointed at this conversation. Settings stay; whatever
 * said which conversation to open goes, and so does the opening prompt -
 * reopening must not ask the same thing again. `prompts` is what the owner
 * said in the conversation, first message first: a CLI that opened a saved
 * chat with a prompt has it later than the first message.
 */
export function resumeCommand(engine, argv, conversation, prompts = []) {
  const [cmd, ...rest] = argv;
  const args = [];
  const bareFlags = new Set(engine === 'codex' ? ['--last', '--fork'] : ['--continue', '-c', '--fork-session']);
  const plain = (text) => text.replace(/\s+/g, ' ').trim();
  const said = [prompts].flat().map(plain).filter(Boolean);
  // A long message comes back cut, with "…" at the end.
  const wasSaid = (a) => { const text = plain(a); return said.findIndex((s) => s === text || s.length > 5000 && s.endsWith(' …') && text.startsWith(s.slice(0, -2))); };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    // Without a value, --resume and -r open the CLI's own list of chats.
    if (VALUE_FLAGS.has(a)) { if (rest[i + 1] && !rest[i + 1].startsWith('-')) i++; continue; }
    if (bareFlags.has(a) || VALUE_FLAGS.has(a.split('=')[0])) continue;
    if (engine === 'codex' && a === 'resume') { if (rest[i + 1] && !rest[i + 1].startsWith('-')) i++; continue; }
    // One word after a flag can be its value (`--model opus`), so only the
    // first message counts there.
    const at = a.startsWith('-') ? -1 : wasSaid(a);
    if (at === 0 || at > 0 && (/[\s/]/.test(a) || !rest[i - 1]?.startsWith('-'))) continue;
    args.push(a);
  }
  const resume = ENGINES[engine].resumeArgs(conversation);
  return { cmd, args: resume[0].startsWith('-') ? [...args, ...resume] : [...resume, ...args] };
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

/**
 * When it is safe to move: at once if the CLI is at its prompt or asking
 * something, otherwise just after its current step lands in the
 * conversation file - a finished command or edit - so the step it was on
 * is never thrown away. `status()` is the CLI's own word where it has one.
 */
export function safePoint({ status, transcript, signal, pid }) {
  return new Promise((resolve, reject) => {
    let watcher = null, timer = null, done = false;
    const finish = (value, err) => {
      if (done) return;
      done = true;
      watcher?.close(); clearInterval(timer);
      signal?.removeEventListener('abort', aborted);
      err ? reject(err) : resolve(value);
    };
    const aborted = () => finish(null, new Error('cancelled'));
    if (signal?.aborted) return aborted();
    signal?.addEventListener('abort', aborted);
    const now = status();
    if (now !== 'working') return finish({ wasWorking: false });
    if (!alive(pid)) return finish({ wasWorking: false });
    // Only records written after this wait began can end the current step.
    let baseline = 0, inode = null, partial = false;
    const stepLanded = (initial = false) => {
      let fd;
      try {
        fd = openSync(transcript, 'r');
        const { ino, size } = fstatSync(fd);
        if (initial || (inode !== null && ino !== inode) || size < baseline) {
          const last = Buffer.alloc(1);
          partial = size > 0 && (readSync(fd, last, 0, 1, size - 1) !== 1 || last[0] !== 10);
          inode = ino;
          baseline = size;
          return false;
        }
        inode = ino;
        if (size === baseline) return false;
        // Never mistake a fragment at the start of the window for a new record.
        const start = Math.max(baseline, size - 65536);
        const bytes = Buffer.alloc(size - start);
        if (readSync(fd, bytes, 0, bytes.length, start) !== bytes.length) return false;
        let added = bytes.toString('utf8');
        if (partial || start > baseline) {
          const end = added.indexOf('\n');
          if (end < 0) return false;
          added = added.slice(end + 1);
        }
        const tail = added.trimEnd().split('\n').at(-1);
        const rec = JSON.parse(tail);
        const content = rec.message?.content ?? rec.payload?.content;
        // A finished command or edit, however the CLI records one: Claude and
        // Codex nest a tool_result in a user turn, Codex marks a `*_output`
        // payload, and Pi (and opencode) write a whole `toolResult` message.
        return (rec.type === 'user' && Array.isArray(content) && content.some((b) => b?.type === 'tool_result'))
          || /_output$/.test(rec.payload?.type ?? '')
          || rec.message?.role === 'toolResult';
      } catch { return false; }
      finally { if (fd != null) closeSync(fd); }
    };
    stepLanded(true);
    const check = () => {
      if (!alive(pid)) return finish({ wasWorking: false });
      const s = status();
      if (s !== 'working') return finish({ wasWorking: false });
      if (stepLanded()) finish({ wasWorking: true });
    };
    try { watcher = watch(transcript, { persistent: false }, check); } catch { /* polled below */ }
    timer = setInterval(check, 500);
    timer.unref?.();
  });
}

// A slow exit is not permission to kill a CLI or start a second writer.
export async function stopProcess(pid, { start, graceMs = 8000 } = {}) {
  if (!start || processStart(pid) !== start) throw new Error('The original program changed. Open the chat again.');
  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (alive(pid) && processStart(pid) === start) {
    if (Date.now() >= deadline) throw new Error('The original program is still open. Close it before you resume this chat.');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** A line in the window the CLI was running in, so nobody wonders where it went. */
export function tellTerminal(tty, text) {
  if (!tty) return false;
  try {
    const fd = openSync(tty, 'w');
    try { writeSync(fd, `\r\n\x1b[2m${text}\x1b[0m\r\n`); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}
