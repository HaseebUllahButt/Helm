import { accessSync, constants, fstatSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { M } from '@helm/protocol';
import { commandIndex, unknownCommand } from './help.js';
import { Tools, checkTool } from './tools.js';
import { runLocalWork, runRemoteCommand } from './execution-cli.js';
import { WORK_TIMEOUT_MS } from './work-command.js';

/**
 * `helm tools`: named local commands that every agent on every machine can
 * find and run. Each machine keeps its own tools; list asks every machine,
 * the way `helm schedule list` does.
 */
export const TOOLS_USAGE = 'Run helm tools --help for find, list, show, run, add and remove.';

const MAX_INPUT = 1024 * 1024;

/** One word for a shell: quoted only when it needs it. */
export const shellWord = (w) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
const when = (at) => new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** Pull `--flag value` pairs out of the words before the first plain word that ends them. */
function takeFlags(words, names, { stopAtWord = false, allowWake = false } = {}) {
  const flags = {}, rest = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (stopAtWord && rest.length) { rest.push(...words.slice(i)); break; }
    if (names.includes(w)) {
      const value = words[++i];
      if (value == null || value.startsWith('--')) throw new Error(`Give a value after ${w}.`);
      flags[w.slice(2)] = value;
    } else if (allowWake && w === '--wake') flags.wake = true;
    else if (w === '--json') flags.json = true;
    else if (w.startsWith('--')) throw new Error(`Unknown option ${w}.\n${TOOLS_USAGE}`);
    else rest.push(w);
  }
  return { flags, rest };
}

function onPath(cmd) {
  if (cmd.includes('/')) { try { accessSync(cmd, constants.X_OK); return true; } catch { return false; } }
  return String(process.env.PATH ?? '').split(delimiter).some((dir) => {
    try { accessSync(join(dir, cmd), constants.X_OK); return true; } catch { return false; }
  });
}

/**
 * All input that a pipe or file gives, for a tool on another machine. A
 * terminal or /dev/null gives none. A pipe that sends nothing at all in the
 * first second counts as no input, so an agent shell that keeps an empty
 * pipe open does not hang the run.
 */
export async function readInput(stdin = process.stdin, { firstByteMs = 1000, limit = MAX_INPUT } = {}) {
  if (stdin.isTTY) return null;
  try { if (fstatSync(stdin.fd ?? 0).isCharacterDevice()) return null; } catch { return null; }
  return new Promise((done, fail) => {
    const parts = []; let size = 0, finished = false;
    const finish = (value, error) => {
      if (finished) return; finished = true;
      clearTimeout(timer);
      stdin.off('data', onData); stdin.off('end', onEnd); stdin.off('error', onEnd);
      stdin.pause(); if (typeof stdin.unref === 'function') stdin.unref();
      if (error) fail(error); else done(value);
    };
    const onData = (chunk) => {
      clearTimeout(timer);
      size += chunk.length; parts.push(chunk);
      if (size > limit) finish(null, new Error('The input is larger than 1 MB. Save it to a file on that machine and give the path instead.'));
    };
    const onEnd = () => finish(size ? Buffer.concat(parts) : null);
    const timer = setTimeout(() => { if (!size) finish(null); }, firstByteMs);
    stdin.on('data', onData); stdin.once('end', onEnd); stdin.once('error', onEnd);
    stdin.resume();
  });
}

const terms = text => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const filler = new Set('a an the on for my to from in with of and how do i can helm take get'.split(' '));

/** Search public descriptions only. A saved command can contain private arguments. */
function searchTools(query, saved, builtins) {
  const all = [...new Set(terms(query))];
  const specific = all.filter(w => !filler.has(w));
  const words = specific.length ? specific : all;
  const matches = [];
  const has = (list, word) => list.some(t => t === word || (word.length >= 3 && t.startsWith(word)));
  const add = (entry, forms = []) => {
    const names = terms(entry.name);
    const summary = terms(entry.description);
    // Match words within one use of the command. Return that syntax so
    // agents can often skip a second call to read the full help.
    let usage, other = [], best = -1;
    for (const form of forms) {
      const text = terms(form.text);
      const count = words.filter(word => has(text, word)).length;
      if (count > best) { best = count; usage = form.syntax; other = text; }
    }
    let score = 0, hits = 0;
    for (const word of words) {
      const points = has(names, word) ? 4 : has(summary, word) ? 2 : has(other, word) ? 1 : 0;
      if (points) { hits++; score += points; }
    }
    if (hits) matches.push({ entry: usage ? { ...entry, usage } : entry, score, hits });
  };
  for (const tool of saved) add(tool);
  if (builtins) for (const { forms, ...cmd } of commandIndex()) add({ kind: 'helm', ...cmd }, forms);
  matches.sort((a, b) => b.hits - a.hits || b.score - a.score);
  return matches.filter(m => m.hits === matches[0].hits).map(m => m.entry);
}

const machineFlag = machine => ` --machine ${shellWord(machine.name)}`;
const runHint = (machine, name, online = true) =>
  `helm tools run${machineFlag(machine)}${online ? '' : ' --wake'} ${name}`;

/**
 * @param {string[]} args  the words after `helm tools`
 * @param {object} deps    net, rpc(env, method, params, timeout), machineId(name), write, store,
 *                         runLocal(args), runRemote(options), input()
 */
export async function runToolsCommand(args, {
  net, rpc, machineId, wake, write = console.log, store = new Tools(),
  runLocal = runLocalWork, runRemote = (options) => runRemoteCommand(options, { net, machineId: () => options.machineId }),
  input = readInput,
} = {}) {
  const verb = args[0] && !args[0].startsWith('--') ? args[0] : 'list';
  const words = args[0] === verb ? args.slice(1) : args;
  const machines = Object.values(net.machines ?? {}).filter((m) => !net.revoked?.[m.id]);
  const self = net.machines?.[net.self] ?? { id: net.self, name: 'this machine' };
  const byName = (name) => {
    const id = machineId(name);
    return net.machines?.[id] ?? { id, name };
  };

  const wakeSelected = async flags => {
    if (!flags.wake) return;
    if (!flags.machine) throw new Error('Use --wake with --machine <name>.');
    const target = machineId(flags.machine);
    if (target !== net.self) net = await wake(target) ?? net;
  };

  /** One machine's tools. This machine reads its own file, so it works with Helm stopped. */
  const ask = async (m) => {
    if (m.id === net.self) return { machine: m, online: true, tools: store.list(), at: Date.now() };
    try {
      const r = await rpc(m.id, M.TOOL_LIST, { seen: true }, 5000);
      return { machine: m, online: true, tools: r.tools ?? [], at: r.at ?? Date.now(), seen: r.seen };
    } catch (error) {
      // The machine answered, but does not know tool.list: an older Helm.
      if (error.rpc && /unknown method/i.test(error.message)) return { machine: m, online: true, older: true, tools: [] };
      return { machine: m, online: false, tools: [] };
    }
  };

  /**
   * Every machine's tools. An offline machine shows what was last heard
   * from it, here or on any machine that answered.
   */
  const gather = async (only) => {
    const rows = await Promise.all((only ? [only] : machines).map(ask));
    const heard = {};
    for (const r of rows) {
      if (r.online && !r.older) heard[r.machine.id] = { tools: r.tools, at: r.at };
      for (const [id, entry] of Object.entries(r.seen ?? {})) if ((heard[id]?.at ?? 0) < (entry?.at ?? 0) && !rows.find((x) => x.machine.id === id && x.online)) heard[id] = entry;
    }
    let seen = {};
    try { seen = store.remember(heard, net.self); } catch { seen = store.seen(); }
    for (const r of rows) {
      if (r.online || !seen[r.machine.id]) continue;
      r.tools = seen[r.machine.id].tools; r.seenAt = seen[r.machine.id].at;
    }
    return rows;
  };

  /** The one tool with this name, or a plain error. Prefers this machine. */
  const find = async (name, on) => {
    if (!name) throw new Error(`Give the tool name: helm tools ${verb} <name>. Run helm tools list to see them.`);
    if (!on || machineId(on) === net.self) {
      const own = store.get(name);
      if (own) return { machine: self, online: true, tool: own };
      if (on) throw new Error(`${self.name} has no tool "${name}". Run helm tools list.`);
    }
    const rows = await gather(on ? byName(on) : undefined);
    const hits = rows.flatMap((r) => r.tools.filter((t) => t.name === name).map((tool) => ({ ...r, tool })));
    if (!hits.length) {
      if (on && !rows[0].online && ['run', 'show'].includes(verb)) throw new Error(`${rows[0].machine.name} is offline. Add --wake after --machine ${shellWord(on)} to check its current tools.`);
      const older = rows.filter((r) => r.older).map((r) => r.machine.name);
      throw new Error(`No tool "${name}" found.${older.length ? ` These machines run an older Helm with no tools: ${older.join(', ')}.` : ''} Run helm tools list.`);
    }
    if (hits.length > 1) {
      throw new Error(`"${name}" is on ${hits.length} machines: ${hits.map((h) => h.machine.name).join(', ')}. Add --machine <name> to pick one.`);
    }
    return hits[0];
  };

  if (['find', 'list', 'ls'].includes(verb)) {
    const { flags, rest } = takeFlags(words, ['--machine'], { allowWake: true });
    const query = rest.join(' ').trim();
    if (verb === 'find' && !query) throw new Error('Give a task. Try helm tools find screenshot.');
    await wakeSelected(flags);
    const rows = await gather(flags.machine ? byName(flags.machine) : undefined);
    const saved = rows.flatMap(r => r.tools.map(t => ({
      kind: 'saved', name: t.name, machine: r.machine.name, machineId: r.machine.id, online: r.online,
      description: t.description ?? '', run: runHint(r.machine, t.name, r.online),
      ...(r.seenAt ? { lastSeen: r.seenAt } : {}),
      ...(verb === 'find' ? {} : { command: t.argv, ...(t.cwd ? { cwd: t.cwd } : {}) }),
    })));
    const tools = query ? searchTools(query, saved, verb === 'find') : saved;
    const offline = rows.filter(r => !r.online).map(r => r.machine.name);
    const olderHelm = rows.filter(r => r.older).map(r => r.machine.name);
    if (flags.json) {
      write(JSON.stringify({ tools, offline, olderHelm }));
      return 0;
    }
    if (!tools.length) write(query ? 'No matching tools. Try fewer words or run helm help.' : 'No saved tools found. Run helm tools add <name> -- <command>.');
    if (verb === 'find') {
      for (const t of tools) {
        const hint = t.kind === 'helm' ? t.usage ?? t.help : t.run;
        write(`  ${hint}${t.online === false ? ' (offline)' : ''}  ${t.description}`.trimEnd());
      }
    } else {
      // Group only identical descriptions. The same name can mean different things.
      const groups = new Map();
      for (const t of tools) {
        const label = t.description || shellWord(t.command[0]);
        const key = JSON.stringify([t.name, label]);
        if (!groups.has(key)) groups.set(key, { name: t.name, label, hosts: [] });
        groups.get(key).hosts.push(t.machine + (t.online ? '' : ` (offline, last seen ${when(t.lastSeen)})`));
      }
      for (const { name, label, hosts } of groups.values()) write(`  ${name}  ${label}\n    ${hosts.join(', ')}`);
      if (tools.length) write('  Run helm tools show <name> or helm tools run [--machine <name>] <name> [args].');
    }
    const missing = rows.filter(r => !r.online && !tools.some(t => t.machineId === r.machine.id));
    for (const r of missing) write(`  ${r.machine.name} is offline. ${r.seenAt ? `Last checked ${when(r.seenAt)}.` : 'No saved list.'}`);
    if (olderHelm.length) write(`  Update Helm to list tools on ${olderHelm.join(', ')}.`);
    return 0;
  }

  if (verb === 'show') {
    const { flags, rest } = takeFlags(words, ['--machine'], { allowWake: true });
    if (rest.length !== 1) throw new Error('Give one tool name: helm tools show <name> [--machine <name>].');
    await wakeSelected(flags);
    const hit = await find(rest[0], flags.machine);
    const t = hit.tool;
    const run = runHint(hit.machine, t.name, hit.online);
    if (flags.json) { write(JSON.stringify({ machine: hit.machine.name, machineId: hit.machine.id, online: hit.online, run, tool: t })); return 0; }
    write(`\n  ${t.name}  (on ${hit.machine.name}, ${hit.online ? 'online' : 'offline'})`);
    if (t.description) write(`  What:     ${t.description}`);
    write(`  Command:  ${t.argv.map(shellWord).join(' ')}`);
    write(`  Folder:   ${t.cwd ?? 'the folder you run it from (the home folder on another machine)'}`);
    if (t.createdAt) write(`  Added:    ${when(t.createdAt)}`);
    write(`  Run it:   ${run} [args]`);
    write(`  Remove:   helm tools remove ${t.name}${machineFlag(hit.machine)}\n`);
    return 0;
  }

  if (verb === 'add') {
    const end = words.indexOf('--');
    if (end < 0 || end === words.length - 1) throw new Error(`Give the command after --.\n${TOOLS_USAGE}`);
    const { flags, rest } = takeFlags(words.slice(0, end), ['--description', '--machine', '--cwd']);
    if (rest.length !== 1) throw new Error(`Give one tool name before --.\n${TOOLS_USAGE}`);
    const target = flags.machine ? byName(flags.machine) : self;
    const here = target.id === net.self;
    const argv = words.slice(end + 1);
    // ./script means the script in this folder, but only this machine has it.
    if (/^\.\.?\//.test(argv[0])) {
      if (!here) throw new Error(`Give the full path of the command on ${target.name}.`);
      argv[0] = resolve(argv[0]);
    }
    const cwd = flags.cwd && (isAbsolute(flags.cwd) || !here ? flags.cwd : resolve(flags.cwd));
    const tool = checkTool({ name: rest[0], argv, description: flags.description || undefined, cwd: cwd || undefined });
    let saved;
    if (here) saved = store.save(tool);
    else {
      try { saved = await rpc(target.id, M.TOOL_SAVE, tool, 15_000); }
      catch (error) {
        if (error.rpc && /unknown method/i.test(error.message)) throw new Error(`${target.name} runs an older Helm with no tools. Update Helm there first.`);
        throw new Error(`Could not reach ${target.name}: ${error.message}`);
      }
      await gather(target).catch(() => {});
    }
    write(`\n  ${saved.replaced ? 'Changed' : 'Added'} the tool "${tool.name}" on ${target.name}.`);
    if (here && !onPath(argv[0])) write(`  Note: ${argv[0]} is not a program here yet. The tool fails until it is.`);
    write(`  Run ${runHint(target, tool.name)} [args]`);
    write(`  Remove it with: helm tools remove ${tool.name}${machineFlag(target)}\n`);
    return 0;
  }

  if (['remove', 'rm', 'delete'].includes(verb)) {
    const { flags, rest } = takeFlags(words, ['--machine']);
    if (rest.length !== 1) throw new Error('Give one tool name: helm tools remove <name> [--machine <name>].');
    const hit = await find(rest[0], flags.machine);
    if (hit.machine.id === net.self) store.remove(hit.tool.name);
    else {
      if (!hit.online) throw new Error(`${hit.machine.name} is offline. Remove the tool when it is online again.`);
      await rpc(hit.machine.id, M.TOOL_REMOVE, { name: hit.tool.name }, 15_000);
      await gather(hit.machine).catch(() => {});
    }
    write(`\n  Removed the tool "${hit.tool.name}" from ${hit.machine.name}.`);
    write(`  Add it again with: helm tools add ${hit.tool.name}${machineFlag(hit.machine)}${hit.tool.cwd ? ` --cwd ${shellWord(hit.tool.cwd)}` : ''}${hit.tool.description ? ` --description ${shellWord(hit.tool.description)}` : ''} -- ${hit.tool.argv.map(shellWord).join(' ')}\n`);
    return 0;
  }

  if (verb === 'run') {
    // Options for helm come before the name. Every word after it goes to the tool.
    const { flags, rest } = takeFlags(words, ['--machine', '--timeout'], { stopAtWord: true, allowWake: true });
    const [name, ...extra] = rest;
    if (extra[0] === '--') extra.shift();
    const timeout = flags.timeout ? Number(flags.timeout) : WORK_TIMEOUT_MS;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 24 * 60 * 60_000) throw new Error('--timeout is milliseconds, from 1 to 86400000.');
    if (name) await wakeSelected(flags);
    // Always read the command from the machine after it wakes. Never run a cached copy.
    const hit = await find(name, flags.machine);
    if (!hit.online) throw new Error(`${hit.machine.name} is offline, so "${name}" cannot run now. Try ${runHint(hit.machine, name, false)}.`);
    const argv = [...hit.tool.argv, ...extra];
    // On this machine the tool runs like helm run: it keeps this shell's
    // settings and reads its input as it comes.
    if (hit.machine.id === net.self) {
      return runLocal([...(hit.tool.cwd ? ['--cwd', hit.tool.cwd] : []), '--timeout', String(timeout), '--', ...argv]);
    }
    const stdin = await input();
    return runRemote({ machine: hit.machine.name, machineId: hit.machine.id, argv, ...(hit.tool.cwd ? { cwd: hit.tool.cwd } : {}),
      heavy: false, timeout, env: {}, ...(stdin ? { stdin } : {}) });
  }

  throw new Error(unknownCommand(verb, ['list', 'find', 'show', 'run', 'add', 'remove'], 'helm tools'));
}
