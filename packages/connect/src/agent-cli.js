import { M } from '@helm/protocol';
import { parseAgentArgs, chooseAgent, balanceAgent } from './delegation.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "5h 40% · 7d 85%": percent left per window; a window past its reset is full again. */
export function limitLine(windows, now = Date.now()) {
  return windows.map((w) => `${w.label} ${w.resetsAt && w.resetsAt * 1000 <= now ? 100 : Math.max(0, Math.round(100 - w.used))}%`).join(' · ');
}

/** Injected RPC keeps argument and result behavior testable without a live hub. */
export async function runAgentCommand(command, args, { rpc, self, wake, machine: findMachine = (name) => name,
  parentId = process.env.HELM_SESSION_ID, callerThreadId = process.env.CODEX_THREAD_ID,
  authorize, ownAccount = process.env.HELM_PROFILE_ID, write = console.log, warn = console.error, sleep = pause } = {}) {
  const { options, words } = parseAgentArgs(args, {
    values: command === 'delegate' ? ['model', 'mode', 'effort', 'parent', 'cwd', 'timeout', 'machine'] : command === 'delegate-result' ? ['timeout'] : ['machine', 'model'],
    repeat: command === 'delegate' ? ['key'] : [],
    switches: command === 'agents' ? ['json', 'refresh', 'wake'] : command === 'delegate' ? ['wait', 'json', 'worktree', 'heavy', 'wake'] : ['wait', 'json'],
  });
  // `--machine`: the accounts, and the helper, of another machine.
  const target = options.machine ? findMachine(options.machine) : self;
  const away = target !== self;
  if (command === 'agents') {
    if (words.length) throw new Error('helm agents [--machine <name>] [--wake] [--model <words>] [--json] [--refresh]');
    if (options.wake && !options.machine) throw new Error('Use --wake with --machine <name>.');
    if (options.wake && away) await wake(target);
    const result = await rpc(target, M.AGENT_LIST, { refresh: !!options.refresh }, 60_000);
    if (options.model) {
      const terms = options.model.toLowerCase().split(/\s+/).filter(Boolean);
      if (!terms.length) throw new Error('Give a model name. Try helm agents --model opus.');
      const agents = result.agents.flatMap(a => {
        if (!a.available) return [];
        const models = (a.models ?? []).filter(id => {
          const text = `${id} ${a.labels?.[id] ?? ''}`.toLowerCase();
          return terms.every(word => text.includes(word));
        });
        return models.length ? [{ id: a.id, engine: a.engine, models, limits: a.limits ?? [] }] : [];
      });
      if (options.json) write(JSON.stringify({ agents }));
      else if (!agents.length) write('No available account lists this model. Add --refresh to check again.');
      else for (const a of agents) {
        write(`${a.id}${a.limits.length ? `  ${limitLine(a.limits)} left` : ''}  ${a.models.join(', ')}`);
      }
      return 0;
    }
    if (options.json) write(JSON.stringify(result));
    else {
      const { formatCredential } = await import('./credentials.js');
      for (const a of result.agents) {
        write(`${a.id}  ${a.engine}  ${a.auth}${a.defaultModel ? `  default: ${a.defaultModel}` : ''}${a.cheapModel ? `  cheap: ${a.cheapModel}` : ''}`);
        if (a.limits?.length) write(`  limit left: ${limitLine(a.limits)}`);
        if (a.models?.length) write(`  models: ${a.models.join(', ')}`);
        if (a.credentials?.length) write(`  credentials: ${a.credentials.map(formatCredential).join(', ')}`);
      }
    }
    return 0;
  }
  // `--wait` waits for the end of the task unless told how long. A default
  // limit returned helpers still at work, and parents took their progress
  // lines for the result and then got the real one again as a notice.
  const timeout = options.timeout === undefined ? Infinity : Number(options.timeout);
  if (timeout !== Infinity && (!Number.isInteger(timeout) || timeout < 1 || timeout > 3_600_000)) {
    throw new Error('--timeout must be milliseconds between 1 and 3600000');
  }
  let id;
  if (command === 'delegate') {
    if (options.wake && !options.machine) throw new Error('Use --wake with --machine <name>.');
    const [named, ...task] = words;
    if (!named || !task.join(' ').trim()) throw new Error('helm delegate <account|same> [--model <id>] [--wait] [--json] -- "<task>"');
    // A helper belongs to the chat that asked for it. One started from a
    // plain shell or through helm exec had no chat: no card, no result for
    // anyone, and a project copy nobody kept, so it broke once it was removed.
    if (!(options.parent ?? parentId)) throw new Error('helm delegate works inside a Helm chat only. To start a chat on another machine, use helm spawn.');
    // `same` is the account this chat runs as, so a helper needs no lookup.
    if (named === 'same' && !ownAccount) throw new Error('"same" works inside a Helm chat; name an account from helm agents');
    if (named === 'same' && away) throw new Error(`Account names differ between machines. Run helm agents --machine ${options.machine} and name one.`);
    const account = named === 'same' ? ownAccount : named;
    // `cheap` names the account's small model (helm agents shows it), so a
    // helper never has to guess which id is the inexpensive one.
    const cheap = options.model === 'cheap';
    if (options.wake) await wake(target);
    const localModels = account.startsWith('local-');
    let { agents } = await rpc(target, M.AGENT_LIST, { models: cheap, localModels }, cheap ? 60_000 : undefined);
    let agent = chooseAgent(agents, account);
    if (!agent.available) {
      const other = agents.filter(a => a.engine === agent.engine && a.shown && a.available);
      const next = other.length ? `Use an available account such as ${other.map(a => a.id).join(' or ')}.`
        : 'Run helm agents to check the other accounts.';
      throw new Error(`${agent.id} is signed out. ${next}`);
    }
    // `same` is not a hand pick: when this chat's account is out of limit,
    // the helper goes to another account of the same tool with limit left.
    if (named === 'same') {
      const moved = balanceAgent(agents, agent);
      if (moved.from) {
        agent = moved.agent;
        warn(`${moved.from.id} is out of limit${moved.until ? ` until ${new Date(moved.until * 1000).toLocaleTimeString()}` : ''}. The helper uses ${agent.id}, which has limit left. Name an account to override.`);
      }
    }
    // A list still being refreshed from the public catalog may name last
    // season's small model; give the refresh a few seconds to land.
    for (let tries = 0; cheap && agent.refreshing && tries < 8; tries++) {
      await sleep(1000);
      ({ agents } = await rpc(target, M.AGENT_LIST, { models: true, localModels }, 60_000));
      agent = agents.find((a) => a.id === agent.id) ?? chooseAgent(agents, account);
    }
    if (cheap) {
      if (!agent.cheapModel) throw new Error(`${agent.id} has no small model; choose one from: ${(agent.models ?? []).join(', ') || 'helm agents'}`);
      options.model = agent.cheapModel;
    }
    // A selected destination, folder or key grant stays on its original machine.
    const heavy = options.heavy && options.model && !options.machine && !options.cwd && !options.key && named !== 'same' && !localModels;
    const keyPermit = options.key && await authorize(options.key, { target, kind: 'chat' });
    const { session } = await rpc(self, keyPermit ? 'keys.delegate' : M.SESSION_DELEGATE, {
      ...(keyPermit ? { keyPermit } : {}),
      // The child works in its parent's folder unless `--cwd` says otherwise.
      id: options.parent ?? parentId, cwd: options.cwd, profileId: agent.id,
      model: options.model, mode: options.mode, effort: options.effort, task: task.join(' '),
      ...(options.worktree ? { worktree: true } : {}),
      // This chat's machine starts it there and keeps its card here.
      ...(away ? { machine: target } : {}),
      ...(heavy ? { heavy: agent.engine } : {}),
      // Background/native Codex threads can inherit another thread's Helm
      // environment. Verify the actual caller before using that parent.
      ...(!options.parent && parentId && callerThreadId ? { callerThreadId } : {}),
    }, away || heavy ? 120_000 : 70_000);
    id = session.id;
    const destination = away ? options.machine : session.machineName;
    if (!options.wait) {
      const where = session.delegation?.worktree;
      write(options.json ? JSON.stringify({ session, status: session.status })
        : `${session.launchNotice ? `${session.launchNotice}\n` : ''}Started ${id} (${session.engine}${session.model ? ` / ${session.model}` : ''})${destination ? ` on ${destination}` : ''}${where ? ` in ${where.path} on branch ${where.branch}` : ''}. Helm messages this chat when it ends: end your turn or do other work, and do not check it. If you cannot go on without it, run helm delegate-result ${id} --wait once.`);
      return 0;
    }
    if (!options.json && session.launchNotice) write(session.launchNotice);
  } else {
    if (words.length !== 1) throw new Error('helm delegate-result <id> [--wait] [--json]');
    id = words[0];
  }
  const deadline = Date.now() + timeout;
  let result;
  do {
    const owner = options.parent ?? parentId;
    try {
      result = await rpc(self, M.SESSION_DELEGATION_RESULT, { id,
        ...(owner ? { consume: true, parentId: owner,
          ...(!options.parent && callerThreadId ? { callerThreadId } : {}) } : {}),
      });
    } catch (error) {
      if (/^unknown session:/i.test(error.message)) throw new Error(`No helper chat matches "${id}". Run helm messages to check the ID.`);
      throw error;
    }
    // Approval is a result, not an unbounded tool wait. The parent can tell
    // the owner to open the child's card, then fetch the result again.
    if (!options.wait || result.complete || result.status === 'blocked') break;
    if (Date.now() >= deadline) {
      // Progress is not the result: say so where a reader looks for it.
      result = { ...result, timedOut: true, progress: result.output ?? '',
        output: `Not finished: ${id} is still working; the text so far is under "progress". Helm messages this chat when it ends: end your turn and do not check it again.` };
      break;
    }
    await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
  } while (true);
  // Lead chats checked a working helper every 30 s, and each check re-read
  // a 220k chat: on 2026-11-11 a quarter to a third of their steps did only
  // that. Helm already messages the parent when a helper ends.
  if (!options.wait && !result.complete && ['working', 'starting'].includes(result.status)) {
    result = { ...result, note: `${id} is still working. Helm messages this chat when it ends; do not check again. Do other work or end your turn.` };
  }
  if (options.json) write(JSON.stringify(result));
  else {
    write(`${id}: ${result.status}${result.timedOut ? ' (wait timed out; task continues; this is not its result)' : ''}`);
    const where = result.session?.delegation?.worktree;
    if (where) write(`worked in ${where.path} on branch ${where.branch} (from ${where.base})`);
    if (result.timedOut && result.progress) write(`Progress so far:\n${result.progress}`);
    if (result.output) write(result.output);
    for (const message of result.messages ?? []) write(`Message from ${message.from.title}:\n${message.text}`);
    if (result.error) write(result.error);
    if (result.pending) write(`Needs approval in Helm: ${result.pending.title ?? result.pending.kind}`);
    if (result.note) write(result.note);
  }
  return result.timedOut ? 3 : result.status === 'blocked' ? 2
    : ['error', 'interrupted'].includes(result.status) ? 1 : 0;
}
