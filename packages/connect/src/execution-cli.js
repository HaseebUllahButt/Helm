import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { M } from '@helm/protocol';
import { connectHub } from './hub-client.js';
import { isReadOnly } from './modes.js';
import { startWork, WORK_TIMEOUT_MS } from './work-command.js';

export function parseWorkArgs(args, { remote = false } = {}) {
  const separator = args.indexOf('--');
  if (separator < 0 || separator === args.length - 1) throw new Error('put the command and its arguments after --');
  const options = { heavy: false, timeout: WORK_TIMEOUT_MS, env: {} };
  const flags = args.slice(0, separator);
  if (remote) {
    options.machine = flags.shift();
    if (!options.machine || options.machine.startsWith('-')) throw new Error('helm exec <machine> [--wake] [--cwd <path>] -- <command> [args]');
  }
  while (flags.length) {
    const flag = flags.shift();
    if (flag === '--id' && remote) {
      const id = flags.shift();
      if (options.id || !COMMAND_ID.test(id)) throw new Error('Give one command ID with 32 lowercase hexadecimal digits.');
      options.id = id;
      continue;
    }
    if (flag === '--heavy') { options.heavy = true; continue; }
    if (flag === '--wake' && remote) { options.wake = true; continue; }
    if (!['--cwd', '--timeout', '--env', '--key'].includes(flag) || !flags.length) throw new Error(`invalid command option: ${flag}`);
    const value = flags.shift();
    if (flag === '--key') (options.keys ??= []).push(value);
    else if (flag === '--cwd') options.cwd = value;
    else if (flag === '--timeout') options.timeout = Number(value);
    else {
      const index = value.indexOf('=');
      if (index < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value.slice(0, index))) throw new Error('--env expects NAME=value');
      options.env[value.slice(0, index)] = value.slice(index + 1);
    }
  }
  if (!Number.isInteger(options.timeout) || options.timeout < 1 || options.timeout > 24 * 60 * 60_000) throw new Error('--timeout must be milliseconds between 1 and 86400000');
  options.argv = args.slice(separator + 1);
  return options;
}

/** A timed-out command reads as 124, the way `timeout` reports it; otherwise the remote exit code. */
const exitStatus = result => /timed out|timeout/i.test(result.error ?? '') ? 124 : result.exitCode ?? 1;

const COMMAND_ID = /^[a-f0-9]{32}$/;

/** `<machine> <command-id>` plus the switches a verb allows, in any order. */
export function parseCommandRef(args, verb, switches = []) {
  const usage = `helm ${verb} <machine> <command-id>${switches.map(s => ` [${s}]`).join('')}`;
  const words = [], flags = new Set();
  for (const arg of args) {
    if (!arg.startsWith('--')) words.push(arg);
    else if (switches.includes(arg)) flags.add(arg.slice(2));
    else throw new Error(`unknown option ${arg}\n${usage}`);
  }
  if (words.length !== 2 || !COMMAND_ID.test(words[1])) throw new Error(usage);
  return { machine: words[0], id: words[1], wait: flags.has('wait'), json: flags.has('json') };
}

/** Local execution preserves the calling shell's environment, including test DB choices. */
export async function runLocalWork(args, { stdout = process.stdout, stderr = process.stderr, stdin = process.stdin } = {}) {
  const options = parseWorkArgs(args);
  if (options.keys) throw new Error('Run a shared key command through the Helm service.');
  const child = startWork({ ...options, cwd: resolve(options.cwd ?? process.cwd()) });
  child.stdout.pipe(stdout, { end: false }); child.stderr.pipe(stderr, { end: false });
  stdin.pipe(child.stdin); child.stdin.on('error', () => {});
  let error, timeout = false;
  child.on('message', message => {
    if (message.error) { error = message.error; timeout = /timed out|timeout/i.test(error); }
  });
  child.on('error', failure => { error = failure.message; });
  const cancel = () => { if (child.connected) child.send({ cancel: true }); };
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    const code = await new Promise(resolve => child.on('close', code => resolve(code ?? 1)));
    if (error) stderr.write(`helm: ${error}\n`);
    return timeout ? 124 : code;
  } finally {
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    stdin.unpipe(child.stdin); child.stdin.end();
  }
}

/** One connection serves start, output and cancellation; reconnect only reads the same job. */
export async function runRemoteWork(args, deps = {}) {
  return runRemoteCommand(parseWorkArgs(args, { remote: !deps.local }), deps);
}

/**
 * Run parsed work on a machine and stream its output (helm exec, helm run
 * --key, helm tools run). `options.stdin` is a Buffer the caller already
 * read: it goes with the start, because the command keeps running if this
 * link drops. `local` runs it on this machine through the Helm service.
 */
export async function runRemoteCommand(options, { net, machineId, connect = connectHub, wake,
  stdout = process.stdout, stderr = process.stderr, parentId = process.env.HELM_SESSION_ID,
  authorize, local = false } = {}) {
  const target = local ? net.self : machineId(options.machine);
  if (local) {
    options.machine = net.machines[net.self]?.name ?? net.self;
    options.cwd = resolve(options.cwd ?? process.cwd());
  }
  const id = options.id ?? randomBytes(16).toString('hex');
  let connection, cursor = 0, cancelRequested = false;
  const waking = options.wake ? new AbortController() : null;
  // Connect while the chat's own mode is checked. Nothing is sent to start the
  // command until that check passes. A wake or a key grant can take long, so
  // those connect afterwards.
  const connecting = parentId && !waking && !options.keys ? connect(net, target) : null;
  connecting?.catch(() => {});
  const cancel = () => {
    cancelRequested = true;
    waking?.abort();
    connection?.rpc(M.EXEC_CANCEL, { id }).catch(() => {});
  };
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    // Preserve the caller's restrictive permission choice when asking another
    // machine to execute. Full command execution is not a read-only operation.
    if (parentId) {
      const local = await connect(net, net.self);
      try {
        const state = await local.rpc(M.SESSION_EVENTS, { id: parentId, tail: 1, limit: 1 });
        if (isReadOnly(state.session?.engine, state.session?.mode)) throw new Error('a read-only session cannot start managed commands');
      } finally { local.close(); }
    }
    const keyPermit = options.keys && await authorize(options.keys, { target, id, kind: 'command' });
    if (waking && !cancelRequested) {
      try { net = (await wake(target, { signal: waking.signal })) ?? net; }
      catch (error) { if (!waking.signal.aborted) throw error; }
    }
    if (cancelRequested) return 130;
    connection = await (connecting ?? connect(net, target));
    if (cancelRequested) return 130;
    let firstRead;
    try {
      const starting = connection.rpc(keyPermit ? 'keys.exec' : M.EXEC_START, { id, ...(keyPermit ? { keyPermit } : {}), argv: options.argv, ...(options.cwd ? { cwd: options.cwd } : {}),
        heavy: options.heavy, timeout: options.timeout, env: options.env,
        ...(options.stdin?.length ? { stdin: options.stdin.toString('base64') } : {}),
        ...(target === net.self && parentId ? { sessionId: parentId } : {}) });
      // Ask for output right behind the start, so a short command answers in
      // one trip. A read never starts work: one that came too early is sent
      // again, and a lost link takes the usual reconnect below. A key grant is
      // claimed first, so there the read would always come too early.
      if (!keyPermit) {
        firstRead = connection.rpc(M.EXEC_READ, { id, since: 0, wait: 10_000 })
          .catch(error => { if (/not found/i.test(error.message)) return null; throw error; });
        firstRead.catch(() => {});
      }
      const started = await starting;
      // An older Helm drops the input without a word. Say so here.
      if (options.stdin?.length && !started?.stdin) stderr.write(`helm: ${options.machine} runs an older Helm. The command did not get your input. Update Helm there.\n`);
    } catch (error) {
      throw new Error(`${error.message}\nCommand ${id} may have started; it was not retried. Inspect it with helm exec-status ${options.machine} ${id} --wait, or stop it with helm exec-cancel ${options.machine} ${id}.`);
    }
    if (cancelRequested) await connection.rpc(M.EXEC_CANCEL, { id });
    while (true) {
      let result;
      try {
        result = await firstRead ?? await connection.rpc(M.EXEC_READ, { id, since: cursor, wait: 10_000 });
      } catch (error) {
        connection.close(); connection = await connect(net, target);
        if (cancelRequested) await connection.rpc(M.EXEC_CANCEL, { id });
        result = await connection.rpc(M.EXEC_READ, { id, since: cursor });
      }
      firstRead = null;
      if (result.truncated) stderr.write('helm: earlier command output expired while disconnected.\n');
      for (const chunk of result.chunks) (chunk.stream === 'stderr' ? stderr : stdout).write(Buffer.from(chunk.data, 'base64'));
      cursor = result.last;
      if (result.status === 'exited' && !result.more) {
        if (result.error) stderr.write(`helm: ${result.error}\n`);
        return exitStatus(result);
      }
    }
  } finally {
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel);
    connection?.close();
    connecting?.then(unused => { if (unused !== connection) unused.close(); }, () => {});
  }
}

/**
 * Read a command by id after the caller lost it: what output is still kept
 * and how it ended. `wait` follows it to the end, reconnecting if the link
 * drops - reading never starts it again. Exit status is the command's own
 * (124 for a timeout), or 3 while it is still running.
 */
export async function readRemoteWork(machine, id, { wait = false, json = false, net, machineId, connect = connectHub,
  stdout = process.stdout, stderr = process.stderr, retries = 3 } = {}) {
  const target = machineId(machine);
  let connection = await connect(net, target);
  const kept = { stdout: [], stderr: [] };
  let cursor = 0, result, truncated = false, failures = 0;
  try {
    for (;;) {
      try {
        result = await connection.rpc(M.EXEC_READ, { id, since: cursor, ...(wait ? { wait: 10_000 } : {}) });
        failures = 0;
      } catch (error) {
        // A missing command is an answer, not a dropped link.
        if (!wait || /not found/i.test(error.message) || ++failures > retries) throw error;
        connection.close();
        connection = await connect(net, target);
        continue;
      }
      if (result.truncated && !truncated) {
        truncated = true;
        if (!json) stderr.write('helm: earlier command output has expired.\n');
      }
      for (const chunk of result.chunks) {
        const data = Buffer.from(chunk.data, 'base64');
        if (json) kept[chunk.stream === 'stderr' ? 'stderr' : 'stdout'].push(data);
        else (chunk.stream === 'stderr' ? stderr : stdout).write(data);
      }
      cursor = result.last;
      if (result.more) continue;
      if (!wait || result.status === 'exited') break;
    }
    const done = result.status === 'exited';
    const code = done ? exitStatus(result) : 3;
    if (json) {
      stdout.write(`${JSON.stringify({
        id, machine, status: result.status, done, exitCode: done ? code : null,
        ...(result.signal ? { signal: result.signal } : {}), ...(result.error ? { error: result.error } : {}),
        stdout: Buffer.concat(kept.stdout).toString('utf8'), stderr: Buffer.concat(kept.stderr).toString('utf8'), truncated,
      })}\n`);
    } else {
      stderr.write(`${id}: ${result.status}${done ? ` (exit ${code})` : ''}\n`);
      if (result.error) stderr.write(`helm: ${result.error}\n`);
    }
    return code;
  } finally { connection.close(); }
}

/** Ask the machine to stop a command by id: its process group on POSIX, exit 130. */
export async function cancelRemoteWork(machine, id, { json = false, net, machineId, connect = connectHub,
  stdout = process.stdout, stderr = process.stderr } = {}) {
  const connection = await connect(net, machineId(machine));
  try {
    const result = await connection.rpc(M.EXEC_CANCEL, { id });
    if (json) stdout.write(`${JSON.stringify({ id, machine, status: result.status })}\n`);
    else stderr.write(result.status === 'exited'
      ? `${id} had already finished on ${machine}.\n`
      : `Asked ${machine} to stop ${id}. Check it with helm exec-status ${machine} ${id} --wait.\n`);
    return 0;
  } finally { connection.close(); }
}
