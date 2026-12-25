import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWork, startDurableWork } from '../packages/connect/src/work-command.js';
import { ExecutionJobs } from '../packages/connect/src/execution.js';
import { readExecution, writeExecution } from '../packages/connect/src/execution-store.js';
import { parseWorkArgs, runRemoteWork, runLocalWork, readRemoteWork, cancelRemoteWork, parseCommandRef } from '../packages/connect/src/execution-cli.js';
import { M } from '@helm/protocol';

const root = mkdtempSync(join(tmpdir(), 'helm-execution-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
const spec = (code, extra = {}) => ({ argv: [process.execPath, '-e', code], cwd: root, timeout: 5000, ...extra });
const launch = args => startWork(args, { env: { ...process.env, HELM_DIR: root } });
const id = n => n.toString(16).padStart(32, '0');
let jobDirectory = 0;
const makeJobs = options => new ExecutionJobs({ directory: join(root, `jobs-${++jobDirectory}`), ...options });

async function result(jobs, key, owner = 'owner') {
  let cursor = 0, output = '', errors = '', read;
  do {
    read = await jobs.read({ id: key, since: cursor, wait: 1000 }, owner);
    for (const chunk of read.chunks) {
      const text = Buffer.from(chunk.data, 'base64').toString();
      if (chunk.stream === 'stdout') output += text; else errors += text;
    }
    cursor = read.last;
  } while (read.status !== 'exited' || read.more);
  return { ...read, output, errors };
}

test('a managed command preserves argv, explicit environment, cwd and exit code without shell expansion', async t => {
  const jobs = makeJobs(); t.after(() => jobs.stop());
  const literal = '$(touch never-created) `echo unsafe` "quoted"';
  jobs.start({ ...spec('console.log(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),env:process.env.WORK_TEST}));console.error("err");process.exitCode=7'), id: id(1), argv: [process.execPath, '-e', 'console.log(JSON.stringify({args:process.argv.slice(1),cwd:process.cwd(),env:process.env.WORK_TEST}));console.error("err");process.exitCode=7', literal], env: { WORK_TEST: 'explicit value' } }, 'owner');
  const r = await result(jobs, id(1));
  assert.equal(r.exitCode, 7);
  assert.deepEqual(JSON.parse(r.output), { args: [literal], cwd: root, env: 'explicit value' });
  assert.equal(r.errors.trim(), 'err');
});

test('a command request is idempotent, its output is owner-bound and invalid input never executes', async t => {
  const jobs = makeJobs(); t.after(() => jobs.stop());
  const request = { id: id(2), ...spec('console.log("once")') };
  assert.equal(jobs.start(request, 'owner').id, id(2));
  assert.equal(jobs.start(request, 'owner').id, id(2));
  assert.throws(() => jobs.start({ ...request, argv: ['other'] }, 'owner'), /another request/);
  await assert.rejects(() => jobs.read({ id: id(2) }, 'intruder'), /not found/);
  assert.throws(() => jobs.start({ id: id(3), argv: ['echo', 'bad\0arg'] }, 'owner'), /arguments/);
  assert.throws(() => jobs.start({ id: id(3), argv: ['echo'], cwd: 'relative' }, 'owner'), /absolute/);
  assert.throws(() => jobs.start({ id: id(3), argv: ['echo'], env: { NAME: 42 } }, 'owner'), /environment/);
  assert.equal((await result(jobs, id(2))).output.trim(), 'once');
});

test('a running command and its result survive a daemon restart without a second start', async t => {
  const directory = join(root, 'restart-jobs');
  const gate = join(root, 'restart-gate');
  const count = join(root, 'restart-count');
  const code = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(count)},'start\\n');const w=fs.watch(${JSON.stringify(root)},()=>{if(fs.existsSync(${JSON.stringify(gate)})){w.close();console.log('after restart');}});console.log('before restart')`;
  const request = { id: id(30), ...spec(code, { timeout: 20000 }) };
  const before = new ExecutionJobs({ directory });
  const after = new ExecutionJobs({ directory });
  t.after(async () => {
    try { after.cancel({ id: request.id }, 'owner'); await result(after, request.id); } catch {}
    await before.stop(); await after.stop();
  });
  before.start(request, 'owner');
  let cursor = 0, seen = '';
  while (!seen.includes('before restart')) {
    const read = await before.read({ id: request.id, since: cursor, wait: 1000 }, 'owner');
    for (const chunk of read.chunks) seen += Buffer.from(chunk.data, 'base64').toString();
    cursor = read.last;
  }
  await before.stop();
  assert.notEqual((await after.read({ id: request.id }, 'owner')).status, 'exited');
  await assert.rejects(() => after.read({ id: request.id }, 'intruder'), /not found/);
  assert.throws(() => after.start({ ...request, argv: ['different'] }, 'owner'), /another request/);
  assert.equal(after.start(request, 'owner').id, request.id);
  writeFileSync(gate, 'release');
  const done = await result(after, request.id);
  assert.equal(done.exitCode, 0);
  assert.match(done.output, /before restart/);
  assert.match(done.output, /after restart/);
  assert.equal(readFileSync(count, 'utf8'), 'start\n');
  await after.stop();
  const later = new ExecutionJobs({ directory });
  try { assert.equal((await result(later, request.id)).output, done.output); }
  finally { await later.stop(); }
});

test('a running command can be cancelled after the daemon restarts', async t => {
  const directory = join(root, 'restart-cancel-jobs');
  const request = { id: id(33), ...spec('console.log("ready");setInterval(()=>{},1000)', { timeout: 12000 }) };
  const before = new ExecutionJobs({ directory });
  const after = new ExecutionJobs({ directory });
  t.after(async () => {
    try { after.cancel({ id: request.id }, 'owner'); await result(after, request.id); } catch {}
    await before.stop(); await after.stop();
  });
  before.start(request, 'owner');
  let cursor = 0, seen = '';
  while (!seen.includes('ready')) {
    const read = await before.read({ id: request.id, since: cursor, wait: 1000 }, 'owner');
    for (const chunk of read.chunks) seen += Buffer.from(chunk.data, 'base64').toString();
    cursor = read.last;
  }
  await before.stop();
  assert.equal(after.cancel({ id: request.id }, 'owner').status, 'running');
  assert.equal((await result(after, request.id)).exitCode, 130);
});

test('an unknown supervisor never causes the same command to start again', async t => {
  let launches = 0;
  const fake = () => { launches++; return Object.assign(new EventEmitter(), { pid: process.pid }); };
  const directory = join(root, 'unknown-job');
  const request = { id: id(31), ...spec('console.log("once")') };
  const first = new ExecutionJobs({ launch: fake, directory });
  const after = new ExecutionJobs({ launch: fake, directory });
  t.after(async () => { await first.stop(); await after.stop(); });
  first.start(request, 'owner');
  await first.stop();
  const unknown = await after.read({ id: request.id }, 'owner');
  assert.equal(unknown.status, 'exited');
  assert.match(unknown.error, /unknown.*Do not rerun/);
  assert.equal(after.start(request, 'owner').status, 'exited');
  assert.equal(launches, 1);
});

test('a supervisor that shows no command line yet is still starting, not unknown', { skip: process.platform !== 'linux' }, async t => {
  // A program that just ended shows the same empty line until Node collects it.
  const fake = () => {
    const child = spawn('true');
    while (readFileSync(`/proc/${child.pid}/cmdline`, 'utf8')) { /* it runs for a moment */ }
    return child;
  };
  const jobs = new ExecutionJobs({ launch: fake, directory: join(root, 'starting-job') });
  t.after(() => jobs.stop());
  jobs.start({ id: id(35), ...spec('') }, 'owner');
  assert.equal((await jobs.read({ id: id(35) }, 'owner')).status, 'starting');
});

test('a failed initial record leaves no temporary file and never starts work', async t => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const directory = join(root, 'full-initial');
  const jobDir = join(directory, id(34));
  let launches = 0;
  const jobs = new ExecutionJobs({ directory, launch: () => { launches++; return new EventEmitter(); } });
  t.after(() => jobs.stop());
  const request = { id: id(34), ...spec('console.log("never")') };
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === join(jobDir, 'state.json')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => jobs.start(request, 'owner'), /disk full/);
  } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(jobDir), []);
  assert.throws(() => jobs.start(request, 'owner'), /incomplete.*do not rerun/);
  assert.equal(launches, 0);
});

test('a failed command file write removes partial arguments and does not start work', async t => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const directory = join(root, 'full-spec');
  const jobDir = join(directory, id(36));
  let launches = 0;
  const jobs = new ExecutionJobs({ directory, launch: () => { launches++; return new EventEmitter(); } });
  t.after(() => jobs.stop());
  const request = { id: id(36), ...spec('console.log("never")') };
  const write = fs.writeFileSync;
  try {
    fs.writeFileSync = (file, ...args) => {
      if (file === join(jobDir, 'spec.json')) {
        write(file, 'partial');
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return write(file, ...args);
    };
    syncBuiltinESMExports();
    assert.throws(() => jobs.start(request, 'owner'), /disk full/);
  } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  assert.deepEqual(readdirSync(jobDir), ['state.json']);
  jobs.start(request, 'owner');
  assert.equal(launches, 0);
});

test('a failed parent pid write does not discard a launched command', async t => {
  const fs = (await import('node:fs')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  const directory = join(root, 'full-pid');
  const pidFile = join(directory, id(37), 'supervisor.pid');
  const count = join(root, 'full-pid-count');
  const request = { id: id(37), ...spec(`require('node:fs').appendFileSync(${JSON.stringify(count)},'once\\n')`) };
  const jobs = new ExecutionJobs({ directory });
  t.after(async () => {
    try { jobs.cancel({ id: request.id }, 'owner'); await result(jobs, request.id); } catch {}
    await jobs.stop();
  });
  const write = fs.writeFileSync;
  try {
    fs.writeFileSync = (file, ...args) => {
      if (file === pidFile) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return write(file, ...args);
    };
    syncBuiltinESMExports();
    jobs.start(request, 'owner');
  } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  assert.equal((await result(jobs, request.id)).exitCode, 0);
  assert.equal(jobs.start(request, 'owner').status, 'exited');
  assert.equal(readFileSync(count, 'utf8'), 'once\n');
});

test('a failed final record reports an unknown outcome without replay', async t => {
  const directory = join(root, 'full-final');
  const jobDir = join(directory, id(35));
  const gate = join(root, 'full-final-gate');
  const count = join(root, 'full-final-count');
  const code = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(count)},'once\\n');const w=fs.watch(${JSON.stringify(root)},()=>{if(fs.existsSync(${JSON.stringify(gate)}))w.close()});console.log('ready')`;
  const request = { id: id(35), ...spec(code, { timeout: 12000 }) };
  let supervisor;
  const jobs = new ExecutionJobs({ directory, launch: (s, o) => (supervisor = startDurableWork(s, o)) });
  t.after(async () => { chmodSync(jobDir, 0o700); await jobs.stop(); });
  jobs.start(request, 'owner');
  let cursor = 0, seen = '';
  while (!seen.includes('ready')) {
    const read = await jobs.read({ id: request.id, since: cursor, wait: 1000 }, 'owner');
    for (const chunk of read.chunks) seen += Buffer.from(chunk.data, 'base64').toString();
    cursor = read.last;
  }
  // Production detaches this child. Keep the test alive for its exit event.
  supervisor.ref();
  const exited = once(supervisor, 'exit');
  chmodSync(jobDir, 0o500);
  writeFileSync(gate, 'release');
  await exited;
  const unknown = await jobs.read({ id: request.id }, 'owner');
  assert.equal(unknown.status, 'exited');
  assert.match(unknown.error, /unknown.*Do not rerun/);
  assert.equal(jobs.start(request, 'owner').status, 'exited');
  assert.equal(readFileSync(count, 'utf8'), 'once\n');
});

test('a supervisor keeps output after its daemon is killed', { timeout: 15000 }, async t => {
  const { spawn } = await import('node:child_process');
  const directory = join(root, 'killed-daemon-jobs');
  const gate = join(root, 'killed-daemon-gate');
  const count = join(root, 'killed-daemon-count');
  const code = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(count)},'once\\n');const w=fs.watch(${JSON.stringify(root)},()=>{if(fs.existsSync(${JSON.stringify(gate)})){w.close();console.log('finished');}});console.log('started')`;
  const request = { id: id(32), ...spec(code, { timeout: 12000 }) };
  const runner = `
    import { ExecutionJobs } from ${JSON.stringify(new URL('../packages/connect/src/execution.js', import.meta.url).href)};
    const jobs = new ExecutionJobs({ directory: ${JSON.stringify(directory)} });
    const request = ${JSON.stringify(request)};
    jobs.start(request, 'owner');
    let cursor = 0, text = '';
    while (!text.includes('started')) {
      const read = await jobs.read({ id: request.id, since: cursor, wait: 1000 }, 'owner');
      for (const chunk of read.chunks) text += Buffer.from(chunk.data, 'base64').toString();
      cursor = read.last;
    }
    process.send('started');
    setInterval(() => {}, 1000);
  `;
  const daemon = spawn(process.execPath, ['--input-type=module', '-e', runner], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const after = new ExecutionJobs({ directory });
  t.after(async () => {
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
    try { after.cancel({ id: request.id }, 'owner'); await result(after, request.id); } catch {}
    await after.stop();
  });
  assert.equal((await once(daemon, 'message'))[0], 'started');
  const gone = once(daemon, 'exit'); daemon.kill('SIGKILL'); await gone;
  assert.equal((await after.read({ id: request.id }, 'owner')).status, 'running');
  assert.equal(after.start(request, 'owner').id, request.id);
  writeFileSync(gate, 'release');
  const done = await result(after, request.id);
  assert.equal(done.exitCode, 0);
  assert.match(done.output, /started/);
  assert.match(done.output, /finished/);
  assert.equal(readFileSync(count, 'utf8'), 'once\n');
});

test('heavy work never waits: two heavy commands run at the same time', async () => {
  // Keep both commands alive until the test has heard from both of them.
  const commands = ['a', 'b'].map(name => launch(spec(
    `process.stdin.resume(); console.log(${JSON.stringify(name + ' start')})`, { heavy: true, timeout: 12000 },
  )));
  const messages = [];
  for (const child of commands) child.on('message', m => messages.push(m));
  const exits = commands.map(child => once(child, 'close'));
  let completed;
  try {
    const started = await Promise.all(commands.map((child, index) => Promise.race([
      once(child.stdout, 'data').then(([data]) => data.toString().trim()),
      exits[index].then(([code]) => { throw new Error(`Heavy command exited before it was ready (code ${code}).`); }),
    ])));
    assert.deepEqual(started, ['a start', 'b start']);
    assert.ok(commands.every(child => child.exitCode === null && child.signalCode === null));
  } finally {
    for (const child of commands) if (!child.stdin.destroyed) child.stdin.end();
    completed = await Promise.all(exits);
  }
  assert.deepEqual(completed.map(([code]) => code), [0, 0]);
  assert.ok(!messages.some(m => m.status === 'queued'));
});

test('no command is refused for being one too many', async t => {
  // A launcher whose commands never finish, so every one stays running.
  const fake = () => new EventEmitter();
  const jobs = makeJobs({ launch: fake }); t.after(() => jobs.stop());
  for (let n = 1; n <= 70; n++) assert.equal(jobs.start({ id: id(1000 + n), ...spec('') }, 'owner').status, 'starting');
});

test('output retention is bounded and paged with an explicit truncation marker', async t => {
  const jobs = makeJobs(); t.after(() => jobs.stop());
  jobs.start({ id: id(8), ...spec('process.stdout.write("x".repeat(600000))') }, 'owner');
  let status;
  do { ({ status } = await jobs.read({ id: id(8), since: Number.MAX_SAFE_INTEGER, wait: 1000 }, 'owner')); }
  while (status !== 'exited');
  const first = await jobs.read({ id: id(8) }, 'owner');
  assert.equal(first.truncated, true);
  assert.ok(first.chunks.reduce((n,c) => n + Buffer.from(c.data,'base64').length,0) <= 64 * 1024);
  assert.equal(first.more, true);
  const r = await result(jobs, id(8));
  assert.ok(r.output.length <= 256 * 1024);
});

test('one waiting read skips a change with no output, sends output with the exit, and keeps to its wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  // The test reports each file change itself, with no file name, as some systems do.
  let changed;
  const jobs = makeJobs({ launch: () => new EventEmitter(), watchFiles: (_dir, listener) => { changed = listener; return { close() {} }; } });
  t.after(() => jobs.stop());
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const chunk = { seq: 1, stream: 'stdout', data: Buffer.from('hi').toString('base64'), bytes: 2 };
  const output = { status: 'running', seq: 1, bytes: 2, chunks: [chunk] };
  const begin = async (key, wait) => {
    jobs.start({ ...spec('0'), id: key }, 'owner');
    const dir = join(jobs.directory, key), state = readExecution(dir), read = { answer: null };
    jobs.read({ id: key, wait }, 'owner').then(answer => { read.answer = answer; });
    read.save = async value => { writeExecution(dir, { ...state, ...value }); changed('rename', null); await turn(); };
    await read.save({ status: 'running' });
    assert.equal(read.answer, null, 'a change with no output does not answer');
    return read;
  };

  const ending = await begin(id(120), 10_000);
  await ending.save(output);
  assert.equal(ending.answer, null, 'output waits a moment for the exit');
  await ending.save({ ...output, status: 'exited', exitCode: 3, finishedAt: Date.now() });
  assert.deepEqual([ending.answer?.chunks.length, ending.answer?.status, ending.answer?.exitCode], [1, 'exited', 3]);

  const late = await begin(id(121), 100);
  t.mock.timers.tick(95);
  await late.save(output);
  t.mock.timers.tick(5); await turn();
  assert.deepEqual([late.answer?.chunks.length, late.answer?.status], [1, 'running'], 'the pause for the exit stays inside the wait');
});

test('completed output expires and the exit details survive a restart', async t => {
  const jobs = makeJobs({ launch(_spec, { directory }) {
    const output = Buffer.from('saved briefly\n');
    writeExecution(directory, { ...readExecution(directory), status: 'exited', exitCode: 7,
      finishedAt: Date.now(), seq: 1, bytes: output.length,
      chunks: [{ seq: 1, stream: 'stdout', data: output.toString('base64'), bytes: output.length }] });
    return new EventEmitter();
  } });
  t.after(() => jobs.stop());
  const request = { id: id(9), ...spec('console.log("saved briefly"); process.exitCode = 7') };
  jobs.start(request, 'owner');
  const { output, errors, ...completed } = await result(jobs, request.id);
  assert.equal(output.trim(), 'saved briefly');
  assert.equal(errors, '');
  assert.equal(completed.exitCode, 7);
  const dir = join(jobs.directory, request.id);
  await jobs.stop();
  const restarted = new ExecutionJobs({ directory: jobs.directory, retainMs: 0 });
  t.after(() => restarted.stop());
  let saved;
  do { await new Promise(setImmediate); saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')); } while (!saved.expired);
  assert.equal(saved.chunks, undefined);
  const read = await restarted.read({ id: request.id }, 'owner');
  assert.deepEqual(read, { ...completed, last: 0, chunks: [], more: false, truncated: true });
  await assert.rejects(() => restarted.read({ id: request.id }, 'other owner'), /not found/);
  assert.throws(() => restarted.start(request, 'owner'), /expired/);
});

test('orphaned descendants cannot keep a completed command alive', async () => {
  const child = launch(spec('require("node:child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"}).unref()'));
  child.stdin.end();
  assert.equal((await once(child, 'close'))[0], 0);
});

test('CLI options preserve command arguments and require explicit remote environment', () => {
  const r = parseWorkArgs(['Laptop','--env','A=one=two','--env','B=three','--heavy','--cwd','/tmp','--','sh','-lc','printf "$A"'],{remote:true});
  assert.deepEqual(r.env,{A:'one=two',B:'three'}); assert.equal(r.heavy,true);
  assert.deepEqual(r.argv,['sh','-lc','printf "$A"']);
  assert.throws(() => parseWorkArgs(['--heavy','npm','test']), /after --/);
  assert.throws(() => parseWorkArgs(['--timeout','bad','--','true']), /milliseconds/);
});

test('remote CLI reconnects for output without starting the command twice', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough(); let output = '', starts = 0, connections = 0;
  stdout.on('data',chunk => output += chunk);
  const connect = async () => {
    const generation = ++connections;
    return { close() {}, rpc: async (method, p) => {
      if (method === M.EXEC_START) { starts++; assert.equal(p.id, id(55)); return {id:p.id}; }
      if (generation === 1) throw new Error('lost connection');
      return { status:'exited',exitCode:9,last:1,more:false,chunks:[{seq:1,stream:'stdout',data:Buffer.from('finished').toString('base64')}] };
    } };
  };
  const code = await runRemoteWork(['Laptop','--id',id(55),'--','echo','test'],{net:{self:'self'},machineId:()=> 'laptop',connect,stdout,stderr,parentId:null});
  assert.equal(code,9);assert.equal(output,'finished');assert.equal(starts,1);assert.equal(connections,2);
});

test('remote CLI asks for output before the start reply, and reads again if that read came too early', async () => {
  for (const early of [true, false]) {
    const stdout = new PassThrough(), stderr = new PassThrough(); let output = '', starts = 0, reads = 0, readSent;
    stdout.on('data', chunk => output += chunk);
    const sent = new Promise(resolve => { readSent = resolve; });
    const connect = async () => ({ close() {}, rpc: async (method, p) => {
      if (method === M.EXEC_START) { starts++; await sent; return { id: p.id }; }
      reads++; readSent();
      if (!early && reads === 1) throw new Error('command not found');
      return { status: 'exited', exitCode: 0, last: 1, more: false, chunks: [{ seq: 1, stream: 'stdout', data: Buffer.from('once').toString('base64') }] };
    } });
    assert.equal(await runRemoteWork(['Laptop', '--', 'true'], { net: { self: 'self' }, machineId: () => 'laptop', connect, stdout, stderr, parentId: null }), 0);
    assert.deepEqual([output, starts, reads], ['once', 1, early ? 1 : 2]);
  }
});

test('an uncertain start is never replayed and read-only parents cannot bypass their mode remotely', async () => {
  let starts = 0;
  const connect = async () => ({close(){},rpc:async method=>{if(method===M.EXEC_START)starts++;throw new Error('reply lost');}});
  await assert.rejects(()=>runRemoteWork(['Laptop','--','true'],{net:{self:'self'},machineId:()=> 'laptop',connect,parentId:null}),/not retried.*Inspect it/s);
  assert.equal(starts,1);
  const readOnly=async()=>({close(){},rpc:async()=>({session:{mode:'readonly'}})});
  await assert.rejects(()=>runRemoteWork(['Laptop','--','true'],{net:{self:'self'},machineId:()=> 'laptop',connect:readOnly,parentId:'parent'}),/read-only/);
});

test('local work preserves ambient test settings and returns the child exit status', async () => {
  const previous=process.env.HELM_DIR;process.env.HELM_DIR=root;process.env.WORK_AMBIENT_TEST='isolated-db';
  const stdout=new PassThrough(),stderr=new PassThrough(),stdin=new PassThrough();let output='';stdout.on('data',chunk=>output+=chunk);stdin.end();
  try {
    const code=await runLocalWork(['--heavy','--',process.execPath,'-e','console.log(process.env.WORK_AMBIENT_TEST);process.exitCode=4'],{stdout,stderr,stdin});
    assert.equal(code,4);assert.equal(output.trim(),'isolated-db');
  } finally {if(previous===undefined)delete process.env.HELM_DIR;else process.env.HELM_DIR=previous;delete process.env.WORK_AMBIENT_TEST;}
});

test('reading a command by id follows it to the end across a dropped link and reports a timeout as 124', async () => {
  const stdout = new PassThrough(), stderr = new PassThrough(); let output = '', connections = 0, reads = 0;
  stdout.on('data', chunk => output += chunk);
  const chunk = (seq, text, stream = 'stdout') => ({ seq, stream, data: Buffer.from(text).toString('base64') });
  const connect = async () => {
    const generation = ++connections;
    return { close() {}, rpc: async (method, p) => {
      assert.equal(method, M.EXEC_READ, 'reading never starts or cancels it');
      reads++;
      if (generation === 1 && reads === 2) throw new Error('lost connection');
      if (p.since === 0) return { status: 'running', chunks: [chunk(1, 'part one\n')], last: 1, more: false };
      return { status: 'exited', exitCode: 130, error: 'Command timed out.', chunks: [chunk(2, 'part two\n'), chunk(3, 'warning\n', 'stderr')], last: 3, more: false };
    } };
  };
  const ref = parseCommandRef(['Laptop', id(20), '--json', '--wait'], 'exec-status', ['--wait', '--json']);
  assert.deepEqual(ref, { machine: 'Laptop', id: id(20), wait: true, json: true });
  const code = await readRemoteWork(ref.machine, ref.id, { ...ref, net: {}, machineId: () => 'laptop', connect, stdout, stderr });
  assert.equal(code, 124);
  assert.equal(connections, 2);
  assert.deepEqual(JSON.parse(output), { id: id(20), machine: 'Laptop', status: 'exited', done: true, exitCode: 124,
    error: 'Command timed out.', stdout: 'part one\npart two\n', stderr: 'warning\n', truncated: false });
});

test('reading without --wait reports a running command as 3, and a missing one is not retried', async () => {
  let connections = 0;
  const running = async () => ({ close() {}, rpc: async () => ({ status: 'running', chunks: [], last: 0, more: false }) });
  const sink = new PassThrough();
  assert.equal(await readRemoteWork('Laptop', id(21), { net: {}, machineId: () => 'laptop', connect: running, stdout: sink, stderr: sink }), 3);
  const missing = async () => { connections++; return { close() {}, rpc: async () => { throw new Error('command not found; it may have expired or Helm restarted. Do not automatically rerun it.'); } }; };
  await assert.rejects(() => readRemoteWork('Laptop', id(22), { wait: true, net: {}, machineId: () => 'laptop', connect: missing, stdout: sink, stderr: sink }), /not found/);
  assert.equal(connections, 1);
  assert.throws(() => parseCommandRef(['Laptop', 'short'], 'exec-cancel', ['--json']), /exec-cancel <machine> <command-id>/);
  assert.throws(() => parseCommandRef(['Laptop', id(23), '--wait'], 'exec-cancel', ['--json']), /unknown option --wait/);
});

test('exec-cancel asks once and says whether the command had already finished', async () => {
  const calls = [];
  const connect = status => async () => ({ close() {}, rpc: async (method, p) => { calls.push([method, p.id]); return { id: p.id, status }; } });
  const stdout = new PassThrough(), stderr = new PassThrough(); let said = '';
  stderr.on('data', chunk => said += chunk);
  assert.equal(await cancelRemoteWork('Laptop', id(24), { net: {}, machineId: () => 'laptop', connect: connect('running'), stdout, stderr }), 0);
  assert.equal(await cancelRemoteWork('Laptop', id(25), { net: {}, machineId: () => 'laptop', connect: connect('exited'), stdout, stderr }), 0);
  assert.deepEqual(calls, [[M.EXEC_CANCEL, id(24)], [M.EXEC_CANCEL, id(25)]]);
  assert.match(said, /Asked Laptop to stop/);
  assert.match(said, /already finished/);
});

test('command output is kept for an hour by default', t => {
  const jobs = makeJobs(); t.after(() => jobs.stop());
  assert.equal(jobs.retainMs, 60 * 60_000);
});

test('a durable command gets saved input once, and the input file is gone after', async t => {
  const jobs = makeJobs(); t.after(() => jobs.stop());
  const input = Buffer.from('line one\nline two\n').toString('base64');
  const started = jobs.start({ ...spec('let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(s.toUpperCase()))'), id: id(901), stdin: input }, 'owner');
  assert.equal(started.stdin, true, 'the start says the input was taken');
  const r = await result(jobs, id(901));
  assert.equal(r.exitCode, 0);
  assert.equal(r.output, 'LINE ONE\nLINE TWO\n\n');
  assert.ok(!readdirSync(join(jobs.directory, id(901))).includes('stdin'));
  assert.throws(() => jobs.start({ ...spec('0'), id: id(902), stdin: 'A'.repeat(2 * 1024 * 1024) }, 'owner'), /too large/);
  // Without input, stdin is empty as before.
  jobs.start({ ...spec('let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(s)))'), id: id(903) }, 'owner');
  assert.equal((await result(jobs, id(903))).output, '""\n');
});

test('remote CLI sends input with the start and warns when an older machine drops it', async () => {
  for (const takes of [true, false]) {
    const stdout = new PassThrough(), stderr = new PassThrough(); let warned = '', sent;
    stderr.on('data', chunk => warned += chunk);
    const connect = async () => ({ close() {}, rpc: async (method, p) => {
      if (method === M.EXEC_START) { sent = p.stdin; return { id: p.id, ...(takes ? { stdin: true } : {}) }; }
      return { status: 'exited', exitCode: 0, last: 0, more: false, chunks: [] };
    } });
    const { runRemoteCommand } = await import('../packages/connect/src/execution-cli.js');
    await runRemoteCommand({ machine: 'VM', argv: ['cat'], heavy: false, timeout: 5000, env: {}, stdin: Buffer.from('hi') },
      { net: { self: 'self' }, machineId: () => 'vm', connect, stdout, stderr, parentId: null });
    assert.equal(Buffer.from(sent, 'base64').toString(), 'hi');
    assert.equal(/older Helm/.test(warned), !takes);
  }
});
