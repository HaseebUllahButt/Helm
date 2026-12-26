import { discoverProcesses } from './discovery-native.js';
import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * What a running program is: its command line, folder, start time, parent
 * and open files. Linux answers from /proc; macOS from ps and lsof, which
 * see the same things for the owner's own processes. Everything returns
 * null or empty rather than throwing, so an OS that hides something only
 * costs that one detail.
 */
// Tests run the macOS paths on Linux against stand-in ps and lsof.
const LINUX = (process.env.HELM_TEST_PLATFORM || process.platform) === 'linux';
const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }); }
  catch (err) { return typeof err?.stdout === 'string' ? err.stdout : ''; }
};

/** Every process this user can see, with its arguments. A root can be supplied for private fixtures. */
export function processList(procRoot = '/proc', { containing } = {}) {
  if (LINUX) {
    const native = discoverProcesses(procRoot);
    if (native !== null) return native;
    const list = [];
    let pids = [];
    try { pids = readdirSync(procRoot).filter((x) => /^\d+$/.test(x)); } catch { return list; }
    for (const pid of pids) {
      let argv = null;
      try {
        argv = readFileSync(join(procRoot, String(Number(pid)), 'cmdline'), 'utf8').split('\0').filter(Boolean);
      } catch { /* gone or hidden */ }
      if (argv?.length) list.push({ pid: Number(pid), argv });
    }
    return list;
  }
  // ps cannot keep arguments apart; spaces split them, which is enough to
  // recognise a CLI by name and flags.
  return run('ps', ['-axww', '-o', 'pid=,command=']).split('\n').map((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m && (!containing || m[2].includes(containing)) ? { pid: Number(m[1]), argv: m[2].trim().split(/\s+/) } : null;
  }).filter(Boolean);
}

/** `await turn()` inside a long loop: gives other work a turn once 4 ms are used. */
function sharing() {
  let started = performance.now();
  return async () => {
    if (performance.now() - started < 4) return;
    await new Promise(setImmediate);
    started = performance.now();
  };
}

/**
 * Every program, or those whose command line holds `text`. To read each one
 * takes 15 to 30 ms on a busy computer, so other work gets a turn in between.
 */
export async function processesWith(text = '', procRoot = '/proc') {
  if (!LINUX) return processList(procRoot, text ? { containing: text } : {});
  const list = [];
  let pids = [];
  try { pids = readdirSync(procRoot).filter((x) => /^\d+$/.test(x)); } catch { return list; }
  const turn = sharing();
  for (const pid of pids) {
    try {
      const line = readFileSync(join(procRoot, pid, 'cmdline'), 'utf8');
      const argv = line.includes(text) ? line.split('\0').filter(Boolean) : [];
      if (argv.length) list.push({ pid: Number(pid), argv });
    } catch { /* gone or hidden */ }
    await turn();
  }
  return list;
}

export function processArgv(pid) {
  if (LINUX) {
    try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { return null; }
  }
  const line = run('ps', ['-ww', '-o', 'command=', '-p', String(pid)]).trim();
  return line ? line.split(/\s+/) : null;
}

// KERN_PROCARGS2: the number of arguments, the program, then each argument and
// each environment value, all ending in a zero byte.
const MAC_ARGS = `ObjC.bindFunction('sysctl', ['int', ['void *', 'unsigned int', 'void *', 'void *', 'void *', 'unsigned long']]);
function run(argv) {
  const data = (text) => $.NSMutableData.alloc.initWithBase64EncodedStringOptions(text, 0);
  const out = $.NSMutableData.dataWithLength(1048576);
  if ($.sysctl(data(argv[0]).mutableBytes, 3, out.mutableBytes, data(argv[1]).mutableBytes, null, 0)) throw new Error('hidden');
  return out.base64EncodedStringWithOptions(0).js;
}`;

/**
 * The exact arguments and environment of a program on a Mac, or null. ps joins
 * them with spaces, so a message or a folder with a space falls apart there.
 * This takes a moment: use it to start the same command again, not to look around.
 */
export function macProcess(pid) {
  if (process.platform !== 'darwin') return null;
  const mib = Buffer.alloc(12), size = Buffer.alloc(8);
  [1, 49, Number(pid)].forEach((value, at) => mib.writeInt32LE(value, at * 4));
  size.writeBigUInt64LE(1048576n);
  let raw;
  try {
    raw = Buffer.from(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_ARGS, mib.toString('base64'), size.toString('base64')],
      { encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }), 'base64');
  } catch { return null; }
  const count = raw.readInt32LE(0);
  let at = raw.indexOf(0, 4);
  while (raw[at] === 0) at++;
  const next = () => { const end = raw.indexOf(0, at), text = raw.toString('utf8', at, end); at = end + 1; return text; };
  const argv = Array.from({ length: count }, next);
  const env = {};
  for (let text; (text = next());) if (text.indexOf('=') > 0) env[text.slice(0, text.indexOf('='))] = text.slice(text.indexOf('=') + 1);
  return argv.length ? { argv, env } : null;
}

export function processCwd(pid) {
  if (LINUX) { try { return readlinkSync(`/proc/${pid}/cwd`); } catch { return null; } }
  return run('lsof', ['-a', '-n', '-P', '-w', '-p', String(pid), '-d', 'cwd', '-Fn'])
    .split('\n').find((l) => l.startsWith('n'))?.slice(1) ?? null;
}

/** The same value Claude Code records as `procStart`, to tell a reused pid apart. */
export function processStart(pid) {
  if (LINUX) {
    try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; }
    catch { return null; }
  }
  return run('ps', ['-o', 'lstart=', '-p', String(pid)]).trim() || null;
}

export function parentOf(pid) {
  if (LINUX) {
    try { const stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); }
    catch { return null; }
  }
  return Number(run('ps', ['-o', 'ppid=', '-p', String(pid)]).trim()) || null;
}

/** Files a process has open, with whether each is open for writing. `want` skips the rest early. */
export function openFiles(pids, want = () => true) {
  const out = [];
  if (LINUX) {
    for (const pid of pids) {
      const dir = `/proc/${pid}/fd`;
      let fds = [];
      try { fds = readdirSync(dir); } catch { continue; }
      for (const fd of fds) {
        try {
          const path = readlinkSync(join(dir, fd));
          if (!path.startsWith('/') || !want(path)) continue;
          const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'));
          out.push({ pid, path, write: !!flags && (parseInt(flags[1], 8) & 3) !== 0 });
        } catch { /* closed meanwhile */ }
      }
    }
    return out;
  }
  if (!pids.length) return out;
  // -F pan: one p line per process, then an a (access) and n (name) per file.
  let pid = 0, access = '';
  for (const line of run('lsof', ['-n', '-P', '-w', '-F', 'pan', '-p', pids.join(',')]).split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('a')) access = line.slice(1);
    else if (line.startsWith('n') && line[1] === '/' && want(line.slice(1))) out.push({ pid, path: line.slice(1), write: access === 'w' || access === 'u' });
  }
  return out;
}

/** `openFiles`, with a turn for other work between the programs. */
export async function openFilesOf(pids, want) {
  if (!LINUX) return openFiles(pids, want);
  const out = [], turn = sharing();
  for (const pid of pids) { out.push(...openFiles([pid], want)); await turn(); }
  return out;
}

/** The terminal a process reads from, if it has one. */
export function processTty(pid) {
  if (LINUX) {
    try { const t = readlinkSync(`/proc/${pid}/fd/0`); return /^\/dev\/(pts\/\d+|tty\w*)$/.test(t) ? t : null; } catch { return null; }
  }
  const tty = run('ps', ['-o', 'tty=', '-p', String(pid)]).trim();
  return tty && tty !== '??' ? `/dev/${tty}` : null;
}

/**
 * Inodes of files that a program holds a lock on, or null where this OS
 * cannot say. Linux lists held locks in /proc/locks. The match is by inode
 * only: btrfs and overlay report a different device in stat than there.
 */
export function lockedInodes(procLocks = '/proc/locks') {
  if (!LINUX) return null;
  let text;
  try { text = readFileSync(procLocks, 'utf8'); } catch { return null; }
  const out = new Set();
  // "1: FLOCK  ADVISORY  WRITE 706294 08:01:1310734 0 EOF"; a "->" line waits.
  for (const line of text.split('\n')) {
    const m = /\s[0-9a-f]+:[0-9a-f]+:(\d+)\s/.exec(line);
    if (m && !line.includes('->')) out.add(Number(m[1]));
  }
  return out;
}

/**
 * Whether a program still holds a lock on this file. Codex keeps
 * thread-writer-locks/<id>.lock locked while a program writes a chat. A
 * program that crashes or is killed leaves the file behind, unlocked, so
 * the file alone does not prove a live writer. Where the OS cannot list
 * locks, the file's existence is the best answer.
 */
export function fileLocked(path, held = lockedInodes()) {
  let inode;
  try { inode = statSync(path).ino; } catch { return false; }
  return held ? held.has(inode) : true;
}
