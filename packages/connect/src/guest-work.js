import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { loadProfiles, materialize } from './profiles.js';

// Only explicit OpenAI API profiles. No CLI sessions, tools, custom endpoints,
// inherited login or proxy. The key stays on the selected machine.
function apiAccounts() {
  const accounts = new Map();
  for (const profile of loadProfiles()?.profiles ?? []) {
    if (profile.disabled || profile.wraps || !profile.envFrom?.includes('OPENAI_API_KEY')) continue;
    const { env } = materialize(profile);
    if (env.OPENAI_API_KEY && !env.OPENAI_BASE_URL && !env.OPENAI_API_BASE) {
      accounts.set('openai:' + profile.id, env.OPENAI_API_KEY);
    }
  }
  return accounts;
}

// Install the kernel filter before reading any input. Only basic Python
// filesystem and computation calls survive. No sockets, keyrings, processes,
// new programs or namespace changes. A missing filter makes the probe fail.
const bootstrap = `
import ctypes as c, errno, sys
lib = c.CDLL("libseccomp.so.2")
lib.seccomp_init.restype = c.c_void_p
ctx = c.c_void_p(lib.seccomp_init(0x00050000 | errno.EPERM))
if not ctx:
    sys.exit(1)
for name in """
read write close lseek fstat newfstatat stat lstat statx access faccessat faccessat2
openat getdents64 fcntl ioctl pread64 pwrite64 readv writev dup dup2 dup3
mkdir mkdirat rmdir unlink unlinkat rename renameat renameat2 ftruncate
getcwd chdir readlink readlinkat fsync fdatasync umask
mmap munmap mprotect madvise mremap brk futex
rt_sigaction rt_sigprocmask rt_sigreturn sigaltstack
clock_gettime clock_nanosleep gettimeofday nanosleep times getrusage
getrandom getpid getppid getuid geteuid getgid getegid gettid
sched_getaffinity sched_yield sysinfo uname exit exit_group
""".split():
    number = lib.seccomp_syscall_resolve_name(name.encode())
    if number >= 0 and lib.seccomp_rule_add(ctx, 0x7fff0000, number, 0):
        sys.exit(1)
if lib.seccomp_load(ctx):
    sys.exit(1)
lib.seccomp_release(ctx)
exec(compile(sys.stdin.read(), "guest.py", "exec"), {"__name__": "__main__"})
`;

// No owner account, network, host home, terminal, or inherited environment.
// A new memory-backed folder for each run. Never fall back to a host process.
function python(source, signal) {
  const arch = { arm64: ['aarch64', '/lib/ld-linux-aarch64.so.1'], x64: ['x86_64', '/lib64/ld-linux-x86-64.so.2'] }[process.arch];
  if (process.platform !== 'linux' || !arch) throw new Error('Python is unavailable.');
  const [cpu, loader] = arch;
  const lib = cpu + '-linux-gnu';
  const args = ['--user', '--scope', '--quiet', '-p', 'TasksMax=16', '-p', 'MemoryMax=256M',
    '-p', 'MemorySwapMax=0', '-p', 'CPUQuota=100%', '/usr/bin/bwrap', '--unshare-all', '--unshare-user',
    '--disable-userns', '--new-session', '--die-with-parent', '--clearenv', '--cap-drop', 'ALL',
    '--ro-bind', '/usr/bin/python3', '/usr/bin/python3', '--ro-bind', loader, loader,
    '--ro-bind', '/usr/lib/' + lib, '/lib/' + lib];
  for (const dir of readdirSync('/usr/lib').filter(name => /^python3\.\d+$/.test(name))) {
    args.push('--ro-bind', '/usr/lib/' + dir, '/usr/lib/' + dir);
  }
  args.push('--size', '16777216', '--tmpfs', '/tmp', '--chdir', '/tmp', '--remount-ro', '/',
    '/usr/bin/python3', '-ISB', '-c', bootstrap);
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/systemd-run', args, {
      cwd: '/', signal, killSignal: 'SIGKILL', timeout: 30_000,
      env: { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS },
    });
    let bytes = 0;
    const chunks = [];
    const collect = chunk => {
      bytes += chunk.length;
      if (bytes <= 65536) chunks.push(chunk);
      else child.kill('SIGKILL');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {});
    child.once('error', reject);
    child.once('close', (code, stopped) => {
      if (bytes > 65536) return resolve('Output exceeded 64 KB.');
      if (stopped) return resolve('The run stopped.');
      const text = Buffer.concat(chunks).toString();
      if (code && /^(bwrap:|Failed to |Cannot )/.test(text)) return reject(new Error('Python is unavailable.'));
      resolve(text || (code ? 'The run failed.' : 'Done. No output.'));
    });
    child.stdin.end(source);
  });
}

export class GuestWork {
  #active = new Map();
  #python;

  async options(host) {
    this.#python ??= Promise.resolve().then(() => python('print(42)', AbortSignal.timeout(5000)))
      .then(text => text === '42\n').catch(() => false);
    const options = host.catalog().models.map(({ model }) => 'chat:' + model);
    options.push(...apiAccounts().keys());
    if (await this.#python) options.unshift('python');
    return options;
  }

  cancel(id) {
    this.#active.get(id)?.abort();
  }

  stop() {
    for (const job of this.#active.values()) job.abort();
  }

  async run({ id, tool, input, until }, host) {
    const left = until - Date.now();
    if (!(left > 0) || this.#active.has(id)) throw new Error('This run has ended.');
    const job = new AbortController();
    this.#active.set(id, job);
    const timer = setTimeout(() => job.abort(), Math.min(left, 120_000));
    try {
      if (tool === 'python') return { output: await python(input, job.signal) };
      const { gateway, models } = host.catalog();
      const key = tool.startsWith('openai:') && apiAccounts().get(tool);
      const model = key ? 'gpt-4.1-mini' : models.find(m => tool === 'chat:' + m.model)?.model;
      if (!model || (!key && !gateway)) throw new Error('Model unavailable.');
      const base = key ? 'https://api.openai.com' : 'http://127.0.0.1:' + gateway.port;
      const headers = { 'content-type': 'application/json' };
      if (key) headers.authorization = 'Bearer ' + key;
      const response = await fetch(base + '/v1/chat/completions', {
        method: 'POST', signal: job.signal, redirect: 'error', headers,
        body: JSON.stringify({ model, messages: input, stream: false }),
      });
      if (!response.ok) throw new Error('Model unavailable.');
      const text = (await response.json()).choices?.[0]?.message?.content;
      if (typeof text !== 'string') throw new Error('Model unavailable.');
      return { output: text };
    } finally {
      clearTimeout(timer);
      this.#active.delete(id);
    }
  }
}
