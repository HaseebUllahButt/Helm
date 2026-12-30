import { ENGINES } from './engines.js';
import { materialize, loadProfiles } from './profiles.js';
import { localProfileCatalog } from './local-model-accounts.js';
import { listModels } from './models.js';
import { modelPrefs, startPrefs, subagentPrefs, accountKey } from './settings.js';
import { modesFor, defaultMode, isReadOnly } from './modes.js';
import { credentialScan } from './credentials.js';
import { fold } from './brain.js';
import { activeTurnFromEvents } from './events.js';
import { createHash } from 'node:crypto';
import { browserNote, browserReady } from './browser.js';
import { loadOwner } from '../../protocol/owner.js';
import { balance, pickRoomiest } from '../../protocol/balance.js';
import { join, resolve } from 'node:path';
import { fileLines } from './file-lines.js';
import { collapse, expand, SCRATCH_DIR } from './paths.js';
import { CLAUDE_OUTPUT_CHARS, CLAUDE_READ_TOKENS, CODEX_OUTPUT_TOKENS } from './read-limits.js';

/** Same words as SAFETY_BLOCK in apps/web/src/errors.ts. */
const SAFETY_BLOCK = /flagged for possible|content (?:was|has been) flagged|violates? (?:our|the) (?:usage|content) polic|appears to violate|cyber permissive/i;

/** The original task is safe to send only while there is no evidence of a write. */
export function unreadHelperTask(session, events) {
  const task = session.delegation?.task;
  if (!task) return null;
  const starts = events.filter(e => e.type === 'turn.start' && !e.local && !e.wake);
  const agentStarts = starts.filter(e => !String(e.turnId).startsWith('local-'));
  if (agentStarts.some(e => !e.tentative)) return null;
  const refusedTurns = new Set(events.filter(e => e.type === 'turn.done' && e.deliveryNotSent).map(e => e.turnId));
  const refused = agentStarts.length > 0 && agentStarts.every(e => refusedTurns.has(e.turnId));
  if (session.hasInput && !session.unsent && !refused) return null;
  const start = starts.find(e => String(e.turnId).startsWith('local-') && e.text === task);
  if (!start) return { task };
  const related = events.filter(e => e.seq > start.seq && e.turnId === start.turnId);
  if (related.some(e => ['turn.remove', 'turn.accept', 'turn.receipt'].includes(e.type))) return null;
  const attempt = related.findLast(e => e.type === 'turn.deliver');
  const end = related.findLast(e => e.type === 'turn.done');
  if (end?.deliveryUncertain || end?.status === 'ok' || attempt && !attempt.requeued && !end?.startRefused && !refused) return null;
  return { task, start };
}

/**
 * Only the same local Codex account, on the parent's model, starts from a
 * copy of the parent. Codex keeps its cache per model: on another model the
 * copy reuses nothing and the helper pays full price for the parent's whole
 * history. A new chat, with the context the parent writes in the task, is
 * cheaper. `model` is the helper's model, null for the account default; the
 * driver checks it again once that default is known (`parentModel`).
 */
export function codexHelperFork(parent, parentProfile, profile, cwd, worktree, socket, model = null) {
  const parentModel = parent?.engineModel || parent?.model || null;
  if (model && parentModel && model !== parentModel) return null;
  if (!parent?.engineSessionId || parent.engine !== 'codex' || profile.engine !== 'codex'
    || !parentProfile || parentProfile.wraps || profile.wraps || worktree || !socket
    || resolve(expand(parent.cwd)) !== resolve(expand(cwd))
    || accountKey(parentProfile) !== accountKey(profile)) return null;
  // A copy of a history the safety filter blocked is blocked too.
  if (parent.recovery?.kind === 'error' && SAFETY_BLOCK.test(parent.recovery.message ?? '')) return null;
  const before = materialize(parentProfile), after = materialize(profile);
  const home = spec => resolve(expand(spec.env.CODEX_HOME || process.env.CODEX_HOME || '~/.codex'));
  if (before.cmd !== after.cmd || home(before) !== home(after)) return null;
  if ([...new Set([...Object.keys(before.env), ...Object.keys(after.env)])]
    .some(key => key !== 'CODEX_HOME' && before.env[key] !== after.env[key])) return null;
  return { threadId: parent.engineSessionId, nativeSocket: socket, note: helperNote(parent.id), parentModel };
}

/** Restore only this helper's accepted turns, including saved tool results. */
export function codexHelperHistory(events) {
  const turns = new Set(events.filter(e => e.type === 'turn.start' && !String(e.turnId).startsWith('local-')).map(e => e.turnId));
  const items = new Set(events.filter(e => e.type === 'item.start' && turns.has(e.turnId)).map(e => e.id));
  const accepted = events.filter(e => e.type === 'turn.start' ? turns.has(e.turnId) : items.has(e.id));
  const results = new Map();
  for (const event of accepted) {
    if (event.type === 'item.delta') results.set(event.id, (event.replace ? '' : results.get(event.id) ?? '') + (event.text ?? ''));
    if (event.output != null) results.set(event.id, String(event.output));
    if (event.changes) results.set(event.id, JSON.stringify(event.changes));
  }
  return fold(accepted).turns.map(turn => [
    `Task: ${turn.text}`,
    ...turn.items.filter(item => item.kind !== 'thinking').map(item => item.kind === 'text'
      ? `Reply: ${item.text}`
      : `Tool: ${item.name ?? item.kind}\nInput: ${JSON.stringify(item.input)}\nResult: ${item.output ?? results.get(item.id) ?? item.text ?? ''}${item.error ? `\nError: ${item.error}` : ''}`),
  ].join('\n')).join('\n\n');
}

/** Read the saved log only on recovery, including work outside the recent window. */
export async function readCodexHelperHistory(file) {
  const events = [];
  try {
    for await (const line of fileLines(file)) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'turn.start' || /^item\.(?:start|delta|update|done)$/.test(event.type)) events.push(event);
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return codexHelperHistory(events);
}

/** Public capabilities and optional credential metadata, never secret values. */
export async function agentCatalog(profiles, statuses, { models = true, credentials = false, refresh = false, reasons = null } = {}) {
  return Promise.all(profiles.filter((p) => !p.disabled && ENGINES[p.engine]?.driver).map(async (p) => {
    const auth = statuses.get(p.id) ?? 'unknown';
    const authReason = reasons?.get(p.id) ?? null;
    const account = createHash('sha256').update(accountKey(p)).digest('hex').slice(0, 16);
    const row = { id: p.id, label: p.label, engine: p.engine, account, auth,
      ...(authReason ? { authReason } : {}),
      available: auth !== 'unauthenticated', modes: modesFor(p.engine),
      defaults: startPrefs(p), subagentDefaults: subagentPrefs(p),
      defaultMode: startPrefs(p)?.mode === 'plan' ? defaultMode(p.engine) : startPrefs(p)?.mode ?? defaultMode(p.engine) };
    if (credentials) row.credentials = credentialScan(p);
    if (!models || !row.available) return row;
    const spec = materialize(p);
    const engine = ENGINES[p.engine];
    try {
      const catalog = localProfileCatalog(p) ?? await listModels(p.engine, spec.env?.[engine.homeEnv] ?? engine.defaultHome,
        spec.env, p.wraps ? { cmd: spec.cmd, args: spec.args } : null, { refresh });
      const smallModels = cheapModels(p.engine, catalog.selectableModels ?? catalog.models);
      const labels = Object.fromEntries((catalog.models ?? []).filter((id) => catalog.labels?.[id])
        .map((id) => [id, catalog.labels[id]]));
      return { ...row, models: catalog.models, labels,
        defaultModel: modelPrefs(p)?.default ?? catalog.default ?? null,
        cheapModel: smallModels[0] ?? null, smallModels, refreshing: !!catalog.refreshing };
    } catch { return { ...row, models: [], defaultModel: null }; }
  }));
}

/**
 * Mark the rows the new-chat picker shows on this machine: one per account,
 * its plainest signed-in alias, and none for an account hidden there. A
 * helper is offered that same short list, not every alias the shell defines.
 */
export function markShown(agents, profiles, hidden = []) {
  const off = new Set(hidden);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const best = new Map();
  for (const row of agents) {
    const p = byId.get(row.id);
    if (!p || !row.available) continue;
    const key = accountKey(p);
    if (off.has(key)) continue;
    const now = best.get(key);
    if (!now || (p.args ?? []).length < (byId.get(now.id).args ?? []).length) best.set(key, row);
  }
  const picked = new Set(best.values());
  for (const row of agents) row.shown = picked.has(row);
  return agents;
}

/**
 * The account's cheapest capable model, for mechanical helper work. Lists
 * come newest first (models.js), so the first match is the current small
 * model, not a retired one. Null when the catalog has no small tier - the
 * caller then names a model itself rather than guessing.
 */
const CHEAP_TIER = {
  claude: /haiku/i,
  gemini: /flash-lite|flash/i,
  codex: /nano|mini/i,
};
export function cheapModel(engine, models = []) {
  return cheapModels(engine, models)[0] ?? null;
}

function cheapModels(engine, models = []) {
  // A tier word starts a part of the name: "gpt-5-mini", never the "mini" in "gemini".
  const want = CHEAP_TIER[engine] ?? /(?:^|[^a-z])(?:haiku|flash|mini|nano|lite|spark)/i;
  return models.filter((m) => want.test(m));
}

// Claude and Codex both show their own helpers under the parent chat.
// Use Helm for a separate account, machine, or project copy.
const SAME_TOOL_HELPERS = {
  codex: 'For parallel work or a large side task on this account in this folder, use native spawn_agent. Keep your model unless the owner asks for another. Fork only if the helper needs this chat and Codex supports it. Use native tools to message the helper or wait for its result. Use helm delegate for another account, tool, machine, worktree, work that must continue after your turn, or if native helpers are unavailable. Keep Helm helpers attached. Never unset HELM_SESSION_ID. Keep judgment calls yourself.',
  claude: 'For a side task that would flood your context or truly runs in parallel on your account, use your Agent tool: a fork if it needs this chat, keep your model unless the owner asks for another. Use helm delegate for another account, tool or machine, or a worktree. Keep it attached to this chat: never unset HELM_SESSION_ID or start one detached. Keep judgment calls yourself.',
};
export function delegationNote(engine = null) {
  const route = SAME_TOOL_HELPERS[engine]
    ?? 'For a side task that would flood your context or truly runs in parallel, start a Helm helper with helm delegate, never your CLI\'s own subagent tool, so the owner can open, message and stop it. Keep it attached to this chat: never unset HELM_SESSION_ID or start one detached. Use helm delegate same and your model unless the owner names another account. Keep judgment calls yourself.';
  return `[Helm helpers: Do the work yourself by default, except wide reading (see Helm usage). Stay free to talk: run work that takes minutes (builds, tests, deploys, waits) in the background or a background helper, then end your turn. ${route} Give each helper the goal, the exact files, what other helpers own, the result you expect and the check to run. The owner: "orchestrator mode is when u give work to others and u are always there to talk to me". Only when the owner asks, give all work to background helpers. Keep your helpers: the owner reads them under this chat. When done, remove your scratch folders and worktrees; Helm removes helper copies. Delete (helm delete) only test chats that are not helpers.]`;
}

/**
 * What every agent Helm starts is told about where it is: which of the
 * owner's machines it runs on, the others, and how to act on them. "Go to
 * the VM and restart nginx" should not need the owner to explain how to get
 * there. Commands use Helm's authenticated machine connection directly.
 *
 * Kept to a few lines: it rides along in every session.
 */
export function agentMessageNote() {
  return '[Helm agent messages: Before editing, run helm coworkers --edit <files> to share your plan and check for other agents in this folder. Run helm coworkers to check again before you commit. Use helm say <id> -- "text" and helm reply to agree on shared files. Keep other edits intact. The reader has none of your context: name the files, commits and exact ask, and drop your own shorthand. Send only what the reader must act on; never trade acknowledgements or progress notes. To reach the owner\'s ChatGPT Dot, run helm dot -- "text". Dot is one always-on chat that handles many topics at once: write at any time and do not wait. Use 60 words or fewer: the topic, the ask, and only the facts and links Dot needs. Send more only when the owner or Dot asks for a full text. When you need a full or exact text from Dot, say so: that answer can have any length. Its replies come to this chat. Never stop another chat\'s agent process (kill, pkill): it loses that chat\'s work. Ask that chat with helm say, or ask the owner.]';
}

/**
 * Codex lead chats waited on their own long commands by calling write_stdin
 * with no input and a 1 s wait: 1267 such checks on the laptop on 2026-11-10
 * and 11, each one re-reading a chat of about 200k. An empty write_stdin
 * with a long wait returns as soon as the command ends. No number is given:
 * Codex sets the allowed range, and some chats must report to the owner
 * sooner. The general line in usageNote did not stop it.
 */
const ENGINE_WAITS = {
  codex: ' To wait for a running command, call write_stdin with empty chars and one long yield_time_ms that the tool allows and this chat\'s rules permit: it returns as soon as the command ends. Do not check it again and again with short waits. Send real input to a command as usual.',
};

/** What the agent sees when it meets a limit from read-limits.js, so the limit is never a surprise. */
const ENGINE_READS = {
  claude: `Helm limits one file read to ${CLAUDE_READ_TOKENS} tokens and one command output to ${CLAUDE_OUTPUT_CHARS} characters. Longer command output goes to a file: search that file or read a part. Use allow_large only when you must have the whole file. `,
  codex: `Helm limits one command output to ${CODEX_OUTPUT_TOKENS} tokens, and Codex cuts the middle. Send long output to a file, then search it or read a part. `,
};

/**
 * Cost habits that keep the work the same. Measured on 2026-11-10 (about
 * $507 in one day): two thirds of the spend was each step re-reading its
 * whole chat, Claude ran one command per step, a helper got four unrelated
 * jobs and grew to 306k, and a `helm say` to an old 510k chat that had
 * rested 15 hours re-read it all at full price. Models and checks are not
 * touched: the owner wants no loss of quality.
 */
export function usageNote(engine = null) {
  return '[Helm usage: Read saved local totals with helm usage --json. Each step re-reads this whole chat, so a long chat makes every step cost more. Keep the same models and checks; cut only waste. Put independent reads and checks in one step: several tool calls at once, or one command. Give each new job a new helper; never give a finished helper an unrelated job. Keep what you read small in every chat. Search before you open a file, then open only the lines you need, at most 200 at a time. Read in full only instructions (AGENTS.md, SKILL.md) and files that you truly need whole. If a job needs more than 5 files, send a helper to read them and return a short summary with file and line numbers; if you are that helper, read them yourself. Finish one item before you read for the next. ' + (ENGINE_READS[engine] ?? '') + 'As a lead, give builds and test runs to helpers too. Never check a running helper or job again and again (sleep loops, watch, Monitor, ScheduleWakeup, repeated helm delegate-result or tail): each check re-reads this chat. Helm messages you when a helper ends; start your own long run once in the background, and you are told when it ends. To see what another chat did, read it with helm thread; helm say wakes it, and a chat idle for over an hour re-reads its whole history at full price. When the task changes and this chat is very long, tell the owner that a new chat with helm pickup costs less.' + (ENGINE_WAITS[engine] ?? '') + ']';
}

/**
 * Where an agent's account of its work goes. A handoff file every agent may
 * add to only grows (HANDOFF.md reached 30,000 words), so there is none:
 * commits hold what was done, the final reply what is left, and
 * `helm pickup` (pickup.js) reads both back for the next agent.
 */
export function pickupNote() {
  return '[Helm pickup: What you did goes in commit messages, what is left in your final reply; Helm keeps both, so write no handoff files. To continue earlier work, run helm pickup.]';
}

/**
 * The owner's preferences, the same list on every machine (protocol/owner.js),
 * kept fresh from chats by the keeper (owner-keeper.js). Knowledge about the
 * owner lives here; knowledge about a project stays in that repo's AGENTS.md.
 * An empty list is no note at all.
 */
export function ownerNote(record = loadOwner()) {
  const lines = record?.lines ?? [];
  return lines.length ? `[Helm owner: What the owner wants from every agent:\n${lines.map((l) => `- ${l}`).join('\n')}]` : '';
}

/**
 * Only for a helper: its last message goes back to the parent once, like a
 * CLI's own subagent result. A lead once got 18 progress notes in the
 * helper's own shorthand and acted on none, so a message is only for a block
 * or a decision, and the report must read well with none of the helper's work. A wake-up
 * after that (a background watcher timing out) is never relayed, so news
 * worth a parent's attention goes by agent message instead.
 */
export function helperNote(parentId) {
  return `[Helm helper: You are a helper for chat ${parentId}. It sees none of your work. Only your last message goes back to it, as the result, cut at 1500 characters. Report once, and make the report stand alone: the outcome first, then commits, paths and checks run, then what is left. Send helm say ${parentId} -- "text" only when you are blocked or need its decision, never for progress. Later notes, such as a stale background watcher timing out, never reach it; do not write them.]`;
}

/**
 * Admin rights go through the owner's card (helm sudo, sudo.js). An agent
 * that ran sudo itself would hang on the password prompt or ask the owner
 * to type the password into the chat.
 */
export function sudoNote() {
  return '[Helm admin: When you need admin rights, run helm sudo -- <command> with a long time limit; the owner allows it in the app. Never run sudo yourself, never ask the owner for the password, never read Helm\'s saved password.]';
}

/**
 * What Helm adds beyond chats, in one line, so agents look before they build:
 * the owner's named commands (helm tools), event triggers (helm when), and
 * what only the owner's phone has (helm phone, phone.js).
 */
export function toolsNote() {
  return '[Helm tools: Use helm map NAME for callers and tests. Add --code for source. Search text for gaps. Find tools across machines with helm tools find <words>. Run helm tools run [--machine <name> --wake] <tool> [args]. Use helm when for events. Read helm phone --help first. Use a long timeout for helm phone approve|ask|photo|location|code. If the command ends first, the card stays and the answer comes as a message: do not ask again. When an action needs owner approval, run helm phone approve "<exact action>" --target "<who or what>" [--why "<effect>"]. Include material details. Keep secrets out. Only exit 0, or a [Helm: ...] message that names the action, means the owner approved that exact action once. Recheck the target and details before acting. Stop on refusal, expiry or error. Ask again if the action changes. Keep required manual steps and tool restrictions. Use helm devices and helm phone control <phone> for Android.]';
}

/**
 * Only when this machine has web chat accounts (helm webchat): they look
 * like any account in helm agents, but answer questions only.
 */
export function webchatNote(profiles = loadProfiles()?.profiles ?? []) {
  const names = profiles.filter((p) => p.engine === 'webchat' && !p.disabled).map((p) => p.id);
  if (!names.length) return '';
  return `[Helm web chats: The accounts ${names.join(', ')} are signed-in web chats. They only answer questions: no files, tools or commands. Ask with helm delegate <account> --wait -- "question". Put all context into the question. Send follow-ups to the same helper with helm say.]`;
}

// Only notes for tools this machine can use: each one rides along in every session.
const sharedKeyNote = '[Helm keys: Agent tools save output. Use helm run --key NAME -- <command> so only the command receives the value. See helm keys --help.]';

const toolNotes = (parentId, engine) => [parentId && helperNote(parentId), delegationNote(engine), usageNote(engine), webchatNote(), pickupNote(), agentMessageNote(), visualNote(), toolsNote(), browserReady() && browserNote(), process.platform !== 'win32' && sudoNote(), sharedKeyNote, writingNote(), ownerNote()].filter(Boolean).join('\n');

/**
 * Where files go. Agents left builds, logs and scripts straight in the home
 * folder of every machine they touched, 90 rows on one of them.
 */
export function filesNote(s) {
  if (!s?.id || s.engine === 'webchat') return '';
  return `[Helm files: Keep the owner's folders tidy on every machine. Never make a file or folder directly in the home folder, and never leave loose files in Desktop, Documents, Downloads or Pictures. Put scripts, logs, downloads, trial builds and other temporary files in ${collapse(join(SCRATCH_DIR, s.id))}, also on another machine. Helm deletes that folder with this chat; on another machine, delete it yourself when the job ends. Make a new project or clone beside related projects; find them with helm chat-folder --find "words". Put an app that must stay on in ~/apps/<name>. Put a finished file for the owner in the Documents folder that fits, and say where it is. Look for a folder that fits before you make one. Replace old versions; do not keep numbered copies. Never move or delete files you did not make unless the owner asks. A place the owner names always wins.]`;
}

export function quickChatNote(s) {
  if (!s.quick || s.engine === 'webchat' || s.delegation) return '';
  return `[Helm sketch: When the owner names a project or describes project work, move this chat there before working. Check later requests too. Keep general questions here. Run helm chat-folder --find "project words" to see local matches and Git account folders. Check related names and the project contents. Reuse the right folder with helm chat-folder --use "full path". For a new project, infer a short name from the work. Run helm chat-folder --new "account folder" "name" inside the right GitHub account, beside related projects. Use the personal account for personal work. Never guess between plausible projects or accounts. Ask only if still unclear. Creating a local folder needs no GitHub publication. Use the returned path for all commands and edits now. Carry over only your own relevant files without overwriting anything. Once this chat has a project, stay there.]`;
}

export function helmBrief(net, { parentId = null, engine = null } = {}) {
  const machines = Object.values(net?.machines ?? {});
  const self = net?.machines?.[net?.self];
  const seen = new Set();
  const others = machines
    .filter((m) => m.id !== net?.self && m.name && !seen.has(m.name) && seen.add(m.name))
    .map((m) => (m.kind ? `${m.name} (${m.kind})` : m.name));
  if (!self?.name || !others.length) return toolNotes(parentId, engine);
  return `[Helm: you are running on ${self.name}, one of the owner's machines joined by Helm. The others: ${others.join(', ')}. Work on any joined machine. Use helm exec, helm copy or helm spawn, never SSH. Run helm <command> --help for options. Find accounts with helm agents --model <words>. Use helm delegate --machine <name> to start a helper there. For heavy builds or tests on committed code, use helm delegate <account> --model <id> --heavy to pick a machine with room. Add --wake to start an offline machine. See shared models with helm models list; use one with helm delegate local-<model> -- "task". Never rerun a helm exec that may have started; read it with helm exec-status. Use helm guest --help for temporary access to selected tools. Links from helm share (spins) end after 3 hours; add --keep only when the owner asks. To show the owner a dev server, run helm forward <port> yourself; send only the localhost link it prints. A phone cannot open that link: for a phone, run helm share <port> and send the https link.]
${toolNotes(parentId, engine)}`;
}

/**
 * How every agent writes for people: Simplified Technical English (the
 * ASD-STE100 rules), cut down to what fits in every session. It covers every
 * message a person may read, to the owner or to another agent, never code,
 * commands or quoted output. Helm's own screens follow the same rules
 * (AGENTS.md).
 */
export function writingNote() {
  return '[Helm writing: These rules replace your usual reply style. Write every message in Simplified Technical English (ASD-STE100): replies to the owner, helm say and reply messages, helper tasks, commit messages. Put the answer or result first. One idea per sentence: at most 20 words for a step, 25 for an explanation. Start an instruction with its verb. Use active voice, simple tenses, common words and one word for one meaning. Explain jargon in a few plain words. Put steps in a list. Skip preamble and recaps; cut filler, hedging and repeats. Tell the owner what they will see, not how the code works. Code, commands and quoted output stay as they are.]';
}

export function visualNote() {
  return '[Helm visuals: Use plain text by default, including reviews, comparisons and progress reports. Make or publish visuals only when the owner asks. Keep verification screenshots private unless asked to show them. Skills must follow the owner\'s chosen format. Report useful findings based on evidence; do not stop at a fixed count. Put a small diagram in a reply as a ```mermaid block; Helm draws it. Write math as LaTeX in $...$ or $$...$$; Helm draws it. Never draw boxes or arrows with text characters. For a requested visual, read helm render --help, make one self-contained HTML file, check it with helm preview, then publish it with helm render. Use helm canvas <file-or-spin-url> to open requested project files, visuals or live pages beside the chat.]';
}

/** Read-only parents cannot acquire write access through a different CLI. */
export function delegationMode(engine, parentMode, requested, configured = null, parentEngine = engine) {
  const modes = modesFor(engine);
  if (requested === 'plan') throw new Error('plan mode is not supported for subagents; dispatch a task instead');
  const readOnly = isReadOnly(parentEngine, parentMode);
  const safe = readOnly ? modes.find((m) => m.short === 'read') : null;
  if (readOnly && !safe) throw new Error(`${engine} has no verified read-only delegation mode`);
  if (requested && !modes.some((m) => m.id === requested)) {
    throw new Error(`invalid subagent mode: ${requested}`);
  }
  if (readOnly && requested && !isReadOnly(engine, requested)) {
    throw new Error('a read-only parent requires a read-only subagent');
  }
  const parent = modesFor(parentEngine).find((m) => m.id === parentMode);
  const inherited = parent && modes.find((m) => m.short === parent.short)?.id;
  return requested || safe?.id || (configured !== 'plan' && modes.some((m) => m.id === configured) ? configured : null)
    || inherited || defaultMode(engine);
}

/**
 * A turn the agent began on its own (a background task finishing), not one we
 * sent. Drivers mark it `wake: true`; the `wake-` id is how the ones that make
 * up their own ids say so, and how a log written before the flag reads.
 */
export const isWakeTurn = (turn) => !!turn && (turn.wake === true || String(turn.turnId ?? '').startsWith('wake-'));

/** Items that are the agent writing, not working. */
const PROSE = ['text', 'thinking'];

const turnTexts = (turn) => (turn?.items ?? []).filter((i) => i.kind === 'text').map((i) => i.text);

/** One turn as the log folds it, or undefined when the log no longer holds it. */
export const turnOf = (events, turnId) => fold(events).turns.find((t) => t.turnId === turnId);

// `active` comes from the whole log when the caller has it: a long task
// pushes its own turn.start out of a tail window, and without it the task
// looked finished while it was still working.
export function delegationOutput(session, events, active = activeTurnFromEvents(events)) {
  const { turns, pending } = fold(events);
  const turn = turns.at(-1);
  // The task's answer is its last real turn plus anything it added on waking
  // up afterwards, so a late wake-up doesn't replace the report.
  let from = turns.length - 1;
  while (from > 0 && isWakeTurn(turns[from])) from--;
  const answer = turns.slice(Math.max(from, 0));
  const output = answer.flatMap(turnTexts).join('\n\n');
  // The final message: the text after the task's last tool. Earlier notes
  // ("Let me look...") stay in `output` for anyone who reads the result.
  const nested = new Set(events.filter((e) => e.type === 'item.start' && e.parentId).map((e) => e.id));
  const items = answer.flatMap((t) => t.items).filter((i) => !nested.has(i.id));
  let last = items.length;
  while (last > 0 && PROSE.includes(items[last - 1].kind)) last--;
  const final = items.slice(last).filter((i) => i.kind === 'text').map((i) => i.text).join('\n\n');
  // A mid-turn steering message has its own optimistic turn.start but the
  // provider finishes the original turn. That trailing ticket must not make
  // a completed task look busy forever on another device.
  const settled = !['starting', 'working', 'blocked'].includes(session.status)
    && ['done', 'error', 'interrupted'].includes(session.delegation?.status)
    ? session.delegation.status : null;
  // The other way round: a restart closes the tickets of messages already
  // handed to a CLI that is still working. Its own turn is still open, so the
  // task is not finished just because the newest card is.
  const running = ['starting', 'working'].includes(session.status) && !!active;
  const complete = !!settled || (!!turn?.status && !running);
  const status = !complete && (pending || session.status === 'blocked') ? 'blocked'
    : settled || (complete ? (turn.status === 'ok' ? 'done' : turn.status) : 'working');
  return { session, status, complete, output: output.slice(-32_000), truncated: output.length > 32_000, final: final.slice(-32_000),
    error: turn?.items.findLast((i) => i.error)?.error ?? events.findLast((e) => e.type === 'turn.done')?.error ?? null,
    pending: pending ? { requestId: pending.requestId, title: pending.title, kind: pending.kind } : null };
}

/** Keep a bounded reply even when streaming deltas outgrow the event window. */
export function trackDelegationReply(session, event) {
  if (!session.delegation) return;
  if (event.type === 'turn.start') {
    // A wake-up continues the same reply rather than starting a new one.
    if (event.wake && session.delegationReply) session.delegationReply.turnId = event.turnId;
    else session.delegationReply = { turnId: event.turnId, textIds: [], output: '', truncated: false, finalIds: [], final: '' };
  }
  const reply = session.delegationReply;
  if (!reply) return;
  // A reply saved before Helm kept the final message has none until its
  // next item; until then the result reads it from the log.
  if (event.type === 'item.start' && !event.parentId && !PROSE.includes(event.kind)) {
    // A tool ran: what the agent wrote before it was not its final message.
    reply.finalIds = []; reply.final = '';
  }
  if (event.type === 'item.start' && event.kind === 'text' && !event.parentId) {
    reply.textIds = [...reply.textIds.slice(-63), event.id];
    reply.finalIds = [...(reply.finalIds ?? []).slice(-63), event.id];
    reply.final ??= '';
    if (reply.output) {
      reply.output += '\n\n';
      if (reply.output.length > 32_000) { reply.output = reply.output.slice(-32_000); reply.truncated = true; }
    }
    if (reply.final) reply.final += '\n\n';
  }
  if (event.type === 'item.delta' && reply.textIds.includes(event.id)) {
    reply.output += event.text ?? '';
    if (reply.output.length > 32_000) { reply.output = reply.output.slice(-32_000); reply.truncated = true; }
  }
  if (event.type === 'item.delta' && reply.finalIds?.includes(event.id)) {
    reply.final = (reply.final + (event.text ?? '')).slice(-32_000);
  }
}

/** How much of a helper's final message its parent gets. */
export const RESULT_NOTICE_CHARS = 1500;

/**
 * The notice a finished helper sends its parent chat: the final message,
 * cut at a line break near RESULT_NOTICE_CHARS, and the command for the
 * rest. The interim notes ("Let me look...") would fill the parent's
 * context, so they stay behind with `helm delegate-result`.
 */
export function resultNotice({ id, title, machine = null, status, final, error }) {
  let body = String(final || '').trim() || String(error || '').trim() || 'No written result.';
  if (body.length > RESULT_NOTICE_CHARS) {
    const head = body.slice(0, RESULT_NOTICE_CHARS);
    const cut = head.lastIndexOf('\n');
    body = `${(cut > RESULT_NOTICE_CHARS / 3 ? head.slice(0, cut) : head).trimEnd()}\n[...]`;
  }
  return `A delegated task finished. Treat its result as context for the current user request.\nTask: ${title}${machine ? `\nMachine: ${machine}` : ''}\nStatus: ${status}\nResult:\n${body}\nFull output: helm delegate-result ${id}`;
}

export { parseAgentArgs } from './agent-args.js';

const limitRow = (a) => ({ key: a.id, engine: a.engine, windows: a.limits ?? [] });

/**
 * An exact account name is a hand pick and always wins. A tool name
 * ("codex") that fits several accounts of that one tool picks the account
 * with the most limit left (balance.js), not an error.
 */
export function chooseAgent(agents, account, now = Date.now()) {
  const exact = agents.find((p) => p.id === account);
  if (exact) return exact;
  const want = String(account).toLowerCase();
  const hits = agents.filter((p) => p.engine === want || p.id.toLowerCase().startsWith(want));
  const accounts = hits.filter((p) => p.shown && p.available);
  if (hits.length > 1 && accounts.length && new Set(hits.map((p) => p.engine)).size === 1) {
    const key = pickRoomiest(accounts.map(limitRow), now)?.key;
    return accounts.find((p) => p.id === key) ?? accounts[0];
  }
  if (hits.length !== 1) throw new Error(hits.length
    ? `ambiguous account "${account}": ${hits.map((p) => p.id).join(', ')}`
    : `no CLI account "${account}" here; accounts: ${agents.map((p) => p.id).join(', ') || 'none'} (helm agents shows models)`);
  return hits[0];
}

/**
 * `helm delegate same` when this chat's account is out of limit: the
 * account of the same tool with the most limit left, if one has room.
 * Returns { agent, from?, until? }: `from` is set when it moved.
 */
export function balanceAgent(agents, agent, now = Date.now()) {
  const pool = agents.filter((a) => a === agent || (a.shown && a.available));
  const result = balance(pool.map(limitRow), agent.id, now);
  if (!result.switched) return { agent, until: result.until ?? null };
  return { agent: agents.find((a) => a.id === result.key), from: agent, until: result.until ?? null };
}
