// Wire protocol shared by relay, daemon and web client.
//
// Every frame is JSON: { t: <type>, ... }.  The relay is a dumb pipe: it
// authenticates both ends, tracks which environments are online, and forwards
// `rpc` / `rpcResult` / `event` frames between a client and one environment.
// It only interprets the two payloads it owns: durable digests and push
// notifications for subscriptions stored on that hub.

export const PROTOCOL_VERSION = 1;

// ---------------------------------------------------------------- frame types

export const T = {
  // connection lifecycle
  HELLO: 'hello',           // both -> relay, first frame after connect
  WELCOME: 'welcome',       // relay -> both, auth accepted
  ERROR: 'error',
  PING: 'ping',
  PONG: 'pong',

  // client -> relay -> daemon
  RPC: 'rpc',               // { id, env, method, params }
  RPC_RESULT: 'rpcResult',  // { id, ok, result | error }
  HUB_WATCH: 'hubWatch',
  HUB_STATE: 'hubState',
  HUB_RPC: 'hubRpc',
  HUB_EVENT: 'hubEvent',
  HUB_SIGNAL: 'hubSignal',
  HUB_SIGNAL_CLOSE: 'hubSignalClose',

  // daemon -> relay -> subscribed clients
  EVENT: 'event',           // { env, kind, payload }

  // daemon -> every connected hub. Each hub fans out only to browser
  // subscriptions stored there, so phones and sessions may live on
  // different machines without putting push endpoints in the roster.
  // hub -> daemon that asked (`watched=1`): whether any browser or other
  // hub here wants its live events. Off means it may skip sending them.
  WATCHED: 'watched',       // { on }

  NOTIFY: 'notify',         // { payload: { title, body, tag, envId, sessionId } }
                            //   or { payload: { tag, envId, sessionId, resolve: true } }  close the stale one

  // relay -> client, environment presence changed
  PRESENCE: 'presence',     // { env, online, info }

  // client -> relay
  SUBSCRIBE: 'subscribe',   // { env }
  UNSUBSCRIBE: 'unsubscribe',

  // --- SSH-over-relay tunnelling ---------------------------------------
  // A tunnel carries a raw TCP stream (in practice ssh(1)) from any peer to
  // 127.0.0.1:<port> on a target environment, riding the WebSocket that the
  // target daemon already holds open. Works through NAT because neither end
  // ever accepts an inbound connection.
  TUNNEL_OPEN: 'tunnel.open',     // initiator -> relay -> target { sid, env, port }
  TUNNEL_READY: 'tunnel.ready',   // target -> relay -> initiator { sid }
  TUNNEL_ACK: 'tunnel.ack',       // { sid, bytes } cumulative bytes written; negotiated flow=1
  TUNNEL_DATA: 'tunnel.data',     // both ways { sid, data:<base64> }
  TUNNEL_CLOSE: 'tunnel.close',   // both ways { sid, reason? }

  // --- WebRTC signalling --------------------------------------------------
  // The relay forwards these verbatim and never inspects them. Once a peer
  // connection is established the terminal stream leaves the relay entirely,
  // which is the difference between ~5ms and ~416ms on a bad route.
  SIGNAL: 'signal',               // client <-> relay <-> daemon { env, peer, payload }
  SIGNAL_READY: 'signal.ready',   // daemon -> relay -> client, P2P is up

  // --- SSH key distribution ---------------------------------------------
  PEERS: 'peers',                 // hub -> daemon { peers: [{ id, name, pubkey, sshUser }], roster }
  SSH_INFO_REPORT: 'ssh.report',  // daemon -> hub { pubkey, sshUser, sshPort, endpoints }

  // --- membership gossip --------------------------------------------------
  // Who is in the network, and what has been revoked. Every machine keeps a
  // full copy; this is how a change made on one of them reaches the rest.
  // Carried on its own frame rather than piggybacked on presence, because a
  // revocation has to propagate even when nothing else about the network has
  // changed.
  ROSTER: 'roster',               // daemon <-> hub { roster }
  WAKE_STATE: 'wakeState',        // daemon <-> hub { hash } or { records[], hash? }
  // The owner's preferences (owner.js): one owner-wide record, reconciled the
  // same way - a fingerprint, and the record itself only when they differ.
  OWNER: 'owner',                 // daemon <-> hub { hash } | { record }
  SIDEBAR: 'sidebar',             // daemon <-> hub { version } | { record }

  // daemon -> every connected hub, like NOTIFY: the machine's whole usage
  // rollup, so a hub can keep answering for it after it goes to sleep. Small
  // by design - day-by-model rows, never transcript bytes.
  USAGE_SYNC: 'usage.sync',       // { buckets: {key: bucket}, accounts, scan, at }

  // --- durable handoff dispatch ----------------------------------------
  // A handoff stored on a hub is delivered to the target daemon the next
  // time it connects, and answered with the result of the idempotent
  // accept. The same job can arrive from several hubs; the target's
  // handoff record is what makes duplicates harmless.
  HANDOFF_JOB: 'handoff.job',     // hub -> target daemon { handoffId, sourceMachineId, params }
  HANDOFF_RESULT: 'handoff.result', // target daemon -> hub { handoffId, ok, receipt? | error? }
  HANDOFF_COMPLETE: 'handoff.complete', // hub -> source daemon { handoffId, targetMachineId, parentSessionId, receipt, title }
};

// ------------------------------------------------------------- daemon methods
// Methods a client may invoke on an environment's daemon.

// Words that mean "a controller" - a phone or browser driving the machines.
// A controller is not a fourth machine kind and can never become one, or be
// redesignated: it holds a device token rather than the network key, runs no
// daemon, and a machine without a daemon is unreachable by design. The
// refusal is worded as a guarantee, not an error code, because the person
// asking should be sure of it.
export const CONTROLLER_WORDS = ['controller', 'mobile', 'phone', 'browser', 'device'];
export const CONTROLLER_REFUSAL =
  'A control device cannot become a machine. It runs no agents. ' +
  'Remove it, then add a machine.';

export const M = {
  ENV_INFO: 'env.info',            // {} -> { host, os, arch, uptime, engines }
  MACHINE_STATS: 'machine.stats',  // {} -> { at, cpu{cores,model,used%}, load[], memory{total,used}, disk{total,free}, gpus[], uptime }
  MACHINE_WAKE: 'machine.wake',    // on an online sender: { target } -> { sent }
  // Renaming goes to the machine being renamed, never to the hub the phone
  // happened to reach: a machine's roster record has exactly one author.
  ENV_CLOSE_NOTICE: 'env.close-notice', // { id } -> { ok }  the owner read info.chatListNotice
  ENV_RENAME: 'env.rename',        // { name } -> { id, name }
  // Pull this machine to the newest helm and restart it. Asked of the machine
  // itself: an update is a git reset and a restart, and only it can do either.
  ENV_UPDATE: 'env.update',        // { replace? } -> { updated, reason?, backup?, restarting?, version }  from GitHub, only when asked
  // The coding tools (claude, codex, ...) installed on this machine: their
  // versions, and keeping them current. Asked of the machine itself, because
  // only it knows how each one was installed.
  CLI_VERSIONS: 'cli.versions',    // { refresh? } -> { auto, running, tools[{ engine, label, version, latest?, method, canUpdate, reason?, lastChecked, lastResult? }] }
  CLI_UPDATE: 'cli.update',        // { engine? } -> { started, busy?, results[] }  now, one tool or all
  CLI_AUTO_UPDATE: 'cli.autoUpdate', // { on } -> { auto }  this machine's setting, on by default
  MESSAGE_DELIVERY_SETTING: 'session.delivery-setting', // { on? } -> { on } for new sends to this machine
  ENV_BUNDLE: 'env.bundle',        // { have, after? } -> { head, bundle, differs? }  this machine's saved version, for another to take
  // A machine runs a newer version: the one told checks at once, not on its
  // next two-minute round. Older machines refuse the method, which is fine.
  ENV_NEWER: 'env.newer',          // { full, time } -> { checking }
  // What a machine is for ('pc' | 'vm'), asked of the machine itself
  // for the same reason as a rename: `kind` lives on its own roster record.
  MACHINE_SET_KIND: 'machine.set_kind', // { kind, address? } -> { id, kind, from, changed, notes[] }
  // What a session did to its folder, as git sees it.
  GIT_TOUR: 'git.tour',            // { sessionId, cwd, scope: edits|branch|commit, hash?, action: get|start|stop }
  GIT_STATUS: 'git.status',        // { cwd } -> { repo, branch?, ahead?, behind?, files[], worktree?, head? }
  GIT_STEPS: 'git.steps',          // { cwd } -> { repo, branch, remote, github, base, published, unpushed, behind, commits[], unfinished }  for the next Git step
  GIT_GRAPH: 'git.graph',          // { cwd } -> bounded commit ancestry and live agents by checkout
  GIT_DIFF: 'git.diff',            // { cwd, path } -> { path, diff, truncated } | { path, hidden: true }
  GIT_FILES: 'git.files',          // { cwd } -> { root, start, files[], secret[], truncated }  for the read-only file viewer
  GIT_FILE: 'git.file',            // { cwd, path, since? } -> { path, size, text?, hash?, truncated?, binary?, hidden? } | { same }
  GIT_DOWNLOAD: 'git.download',    // { cwd, path, offset } -> { data, offset, size, name }  one piece of a project file, for Download
  GIT_WRITE: 'git.write',          // { cwd, path, text, base: hash | null } -> { path, hash, size } | { conflict, gone? } | { exists }  the canvas saving a file
  GIT_COMMIT: 'git.commit',        // { cwd, hash, path? } -> { hash, subject, body, author, date, parents[], files[], diff?, truncated?, hidden? }
  GIT_WORKTREE: 'git.worktree',    // { cwd, name? } -> { path, branch, base }  a sibling checkout on a new branch
  GIT_PRS: 'git.prs',              // { cwd, state?, page? } -> bounded PR list
  GIT_PR_DETAIL: 'git.pr-detail',  // { cwd, number } -> PR, activity, files, head checks
  GIT_PR_ACTION: 'git.pr-action',  // { cwd, number, action, body?, event?, headSha?, comments?, mergeMethod? }
  GIT_PUBLISH: 'git.publish',      // { cwd, action: commit|push|create|publish, branch?, paths?, message?, title?, body?, base?, draft? }  branch: refuse when another one is checked out
  GIT_PR: 'git.pr',                // { cwd } -> the branch's pull request, or null
  GIT_MONITOR: 'git.monitor',      // { cwd, force?, sessionId? } -> GitHub checks, PR, workflows, deployments
  GIT_JOBS: 'git.jobs',            // { cwd, runId } -> jobs and failed steps (read-only)
  GIT_WATCH: 'git.watch',          // { sessionId, on } -> { watching } persists background notifications
  GIT_ACCOUNTS: 'git.accounts',    // { cwd } -> safe gh account names, never tokens
  GIT_ACCOUNT: 'git.account',      // { cwd, login } -> select gh login for this repository, without gh auth switch
  // "From GitHub" in the new chat box, through the machine's own gh login.
  GITHUB_REPOS: 'github.repos',    // { login?, refresh? } -> { installed, accounts[], login, repos[], at, stale, parent }; the list kept on disk unless refresh; a repo's `org` marks an organization's
  GITHUB_CLONE: 'github.clone',    // { repo, parent, login? } | { job } -> { job?, state, percent, path, error? }
  GITHUB_CHECK: 'github.check',    // { repo, target } -> { state: 'new' | 'there' | 'other', path, reason? }: may the repo be cloned to target
  GITHUB_FIND: 'github.find',      // { login?, query } -> { login, repos[], at, found[] }: a search the list missed - the list fetched again, and GitHub's own search
  FS_LIST: 'fs.list',              // { path } -> { path, parent, entries[] }
  FS_ROOTS: 'fs.roots',            // {} -> { roots[] }  (home, recent project dirs)
  FS_MKDIR: 'fs.mkdir',            // { path, name } -> { path }
  FS_SEARCH: 'fs.search',          // { query } -> { results[], indexed }  every dir under ~, indexed
  FS_INDEX: 'fs.index',            // { since?, refresh? } -> { stamp, at, count, building, unchanged? | names[], parents[], repos[] }
  PROJECT_LIST: 'project.list',
  PROJECT_SAVE: 'project.save',
  PROJECT_REMOVE: 'project.remove',
  // Account configuration stays on the selected machine; secret values never leave it.
  INTEGRATIONS_LIST: 'integrations.list', // { profileId?, cwd? } -> { accounts[], catalog[] }
  INTEGRATIONS_MCP_ADD: 'integrations.mcp.add', // { profileId, name, transport, scope, cwd?, url?, command?, args?, env?, headers? } -> { row }
  INTEGRATIONS_MCP_REMOVE: 'integrations.mcp.remove', // { profileId, name, scope, cwd? } -> { ok }
  INTEGRATIONS_MCP_CONNECT: 'integrations.mcp.connect', // { profileId, name, scope?, cwd? } -> { session, sessionId }
  INTEGRATIONS_SKILLS_ADD: 'integrations.skills.add', // { source } -> { names[] }; shared across accounts
  INTEGRATIONS_SKILLS_REMOVE: 'integrations.skills.remove', // { name, profileId?, folder? } -> { ok }; shared by default
  INTEGRATIONS_PLUGINS_ADD: 'integrations.plugins.add', // { profileId, name, scope?, cwd? } -> { ok }
  INTEGRATIONS_PLUGINS_REMOVE: 'integrations.plugins.remove', // { profileId, name, scope?, cwd? } -> { ok }
  CODEX_LOGIN: 'codex.login',      // { profileId, action: start | status | cancel, id? }
  PROFILE_LIST: 'profile.list',    // {} -> { profiles[], codexSignIns[] }
  AGENT_LIST: 'agent.list',        // { refresh?, models? } -> { agents[] } credential-free CLI capabilities
  PROFILE_DEFAULTS: 'profile.defaults', // { profileId, effort?, mode?, speed?, base? } -> { defaults }  base: the values the screen showed; one left as shown is not saved
  MODEL_LIST: 'model.list',        // { profileId, id?, all? } -> { default, models[], more?[], prefs?, effort?, efforts? }
  MODEL_PREFS: 'model.prefs',      // { profileId, default, approved[], auto?, keepApproved?, base? } -> { prefs, auto, news }  per-account picker filter; keepApproved: leave the saved list as it is; base: { default, approved } as the screen showed them, so only the owner's own changes are saved
  MODEL_NEWS: 'model.news',        // { profileId } -> { ok }  the owner has seen the notes about auto-added models
  CONTEXT_LIMIT: 'account.contextLimit', // { profileId | account, model, window: number|null } -> { matched, window, limits }  Claude's "compact at" size; omit window to only read
  PICKER_PREFS: 'picker.prefs',    // { hidden?, last?, favs?, base? } -> { picker }  what the new-session picker shows, shared by every device; base: { hidden?, favs? } as the screen showed them, so another device's change stays
  SESSION_LIST: 'session.list',    // { projects?: true } -> { sessions[], projects?: { [folder]: keys[] } }  keys: project-key.js
  SESSION_START: 'session.start',  // { cwd | quick: true, profileId, model?, effort?, mode?, speed?, title?, parent?, clone?: { repo, login? }, attach?: { cols, rows, watcher } } -> { session, attach?: { text, pty } }  attach: a new terminal's first screen in the same reply, its watcher already viewing. quick: no folder; runs in an empty ~/.helm/quick/<id> removed on delete. clone: the repo is cloned into cwd first; the chat is there at once with session.clone { repo, state, percent, error? }
  SESSION_START_REPLACE: 'session.start-replace', // { startId, replacementId } -> { ok }  only a safely refused start can be claimed
  SESSION_CLONE_RETRY: 'session.cloneRetry', // { id } -> { ok }: clone again (or start the agent again) after session.clone failed
  SESSION_LINK:  'session.link',   // { id, child } -> { session }  durable parent/child handoff link
  SESSION_COWORKERS: 'session.coworkers', // { id?, cwd?, files?, callerThreadId? } -> { folder, files, agents }
  SESSION_AGENT_MESSAGES: 'session.agent-messages', // { id, before?, limit? } -> { messages, next }
  SESSION_AGENT_ADDRESS: 'session.agent-address', // { id, callerThreadId? } -> { address }
  SESSION_AGENT_SEND: 'session.agent-send', // { id, to?, replyTo?, text, messageId, asUser? } -> { message }
  SESSION_AGENT_RECEIVE: 'session.agent-receive', // paired-machine delivery; { message } -> { ok }
  SESSION_DELEGATE: 'session.delegate', // { id?, cwd?, profileId, model?, mode?, effort?, task, attachments?, worktree?, machine? } -> { session }; cwd beats the parent's folder; worktree: own checkout on a helm/ branch; attachments as session.input; machine: run the helper there (its chat's machine forwards it with parentId, parentMachine, parent)
  SESSION_DELEGATION_RESULT: 'session.delegation-result', // { id, consume?, parentId?, callerThreadId?, parentMachine? } -> { session, status, complete, output, pending, messages?, consumedSeq?, machine? }; unread helper replies replace their waiting prompt copies; a helper on another machine is read there
  SESSION_HELPER_STATE: 'session.helper-state', // paired machine -> the chat's machine; { parentId, helper: { id, title, status, team?, finishedAt?, archived? } } -> { ok }
  SESSION_HELPER_RESULT: 'session.helper-result', // paired machine -> the chat's machine; { parentId, generation, helper, seq, status, text } -> { ok, skipped? }; starts a parent turn once per seq
  SESSION_DELEGATION_MESSAGE: 'session.delegation-message', // { parentId, id, data } -> { ok }
  SESSION_NATIVE_AGENT: 'session.native-agent', // { id, agentId, full? } -> { agent, events? }  one of a CLI's own subagents
  SESSION_NATIVE_MESSAGE: 'session.native-message', // { id, agentId, data } -> { ok }  passed on to it by its parent
  SESSION_ATTACH: 'session.attach',// { id, cols, rows } -> { session, scrollback }
  SESSION_CONNECT: 'session.connect', // { id } -> { session }  share one managed provider with CLI and app
  SESSION_DETACH: 'session.detach',// { id }
  SESSION_INPUT: 'session.input',  // { id, data }
  SESSION_DELIVER: 'session.deliver', // { id, messageId, data, attachments?, references?, delivery?, machine? } durable, retryable; machine: id of the machine that serves the app window
  SESSION_RESIZE: 'session.resize',// { id, cols, rows }
  SESSION_KILL: 'session.kill',    // { id }
  SESSION_DISCARD_EMPTY: 'session.discard-empty', // { id } -> { discarded }  safe navigation cleanup
  SESSION_TITLE:   'session.title',  // { id, title } -> { session }  the name the owner typed
  SESSION_ARCHIVE: 'session.archive', // { id, archived? } -> { session }
  // sketch: choose a project while the agent works. With name, create it under cwd.
  SESSION_FOLDER: 'session.folder', // { id, cwd, all?, sketch?, name? } -> { session, moved[] }  the chat works in this folder from its next step; all (default): the other chats of its old folder move too
  SESSION_PIN:     'session.pin',     // { id, pinned? } -> { session }  kept above every other chat in the sidebar
  SESSION_DISMISS_CHILD_FAILURES: 'session.dismiss-child-failures', // { id } -> { session }; acknowledge current failures, keep history
  SESSION_SEEN:    'session.seen',    // { id } -> { seenAt }  the owner looked at it, on some device
  SESSION_FORK: 'session.fork',       // { id, turnId } -> { session }  a new thread, as this one was before that message
  SESSION_REWIND: 'session.rewind',   // { id, turnId, restoreFiles?: boolean } -> { session, draft, recoveryId }
  SESSION_REWIND_CHECK: 'session.rewind-check', // { id, turnId } -> { restoreFiles, reason? }
  DIGEST_LIST: 'digest.list',      // { limit? } -> { digests[] }
  SESSION_KEYS: 'session.keys',    // { id, keys[] }  e.g. ["Enter"], ["C-c"]
  SESSION_MESSAGES: 'session.messages', // { id, limit? } -> { messages[], source }
  // Headless agent sessions: the conversation as helm's own event stream.
  SESSION_EVENTS: 'session.events',   // { id, since?, tail?, before?, limit?, deferOutput? } -> { events[], pending[], last, session, hasMore, earlier, firstSeq }
  SESSION_CANVAS: 'session.canvas', // { id, path, requestId } -> { canvas } select a project file beside chat
  SESSION_CANVAS_CLOSED: 'session.canvas-closed', // { id, requestId } -> { canvas }  the owner closed it; no device opens that ask again
  SESSION_RENDER: 'session.render',   // { id, html, title?, height?, renderId, placement?: 'canvas', url? } -> { visual } saved, never provider work
  SESSION_RENDER_FILE: 'session.visual-file', // { id, renderId, offset, data } -> { size }  one piece of the original file, before session.render with upload: true
  SESSION_PHOTO_PUT: 'session.photo-put', // { id, filename, mime, data } -> { ref }  a photo sent before its message, which then only names it
  SESSION_PHOTO: 'session.photo',     // { id, ref } -> { data } a picture in a message; null when it is gone
  SESSION_VISUAL: 'session.visual',   // { id, ref, page?, file?, offset? } -> { html } | PDF { total, pages, download? } | { image } | { file, offset, size, name?, mime } lazy authenticated snapshot read
  SESSION_WATCH: 'session.watch',     // { id } -> { ok, last }   start/renew E.SESSION_EVENT pushes
  SESSION_UNWATCH: 'session.unwatch', // { id }
  SESSION_SEARCH: 'session.search',   // { query, limit? } -> { results[] }  chats here whose words (yours or the agent's) hold every word typed
  SESSION_FIND: 'session.find',       // { id, query } -> { hits: [[seq, count]] }  every message of one chat that holds these words, oldest first; seq is a turn.start or an item.done
  SESSION_ANSWER: 'session.answer',   // { id, requestId, decision: { option, message?, answers? } }
  SESSION_INTERRUPT: 'session.interrupt', // { id }
  SESSION_STOP_COMMAND: 'session.stop-command', // { id, commandId } -> { ok }  one row of session.backgroundCommands; the chat goes on
  SESSION_DEQUEUE: 'session.dequeue',   // { id, turnId } -> { found, text? }  pull a queued message back
  SESSION_SEND_NOW: 'session.send-now', // { id, turnId } -> { found, sent }  steer a queued message into the live turn
  SESSION_QUEUE_EDIT: 'session.queue-edit',
  SESSION_QUEUE_REORDER: 'session.queue-reorder',
  SESSION_RECOVER: 'session.recover',
  SESSION_RECOVERY_ACTION: 'session.recovery-action', // { id, recovery, action } requires the same failure
  SESSION_SIGN_IN: 'session.sign-in',
  SESSION_AUTO_RESUME: 'session.auto-resume', // { id, on } -> persisted usage-reset continuation choice
  SCHEDULE_LIST: 'schedule.list',
  SCHEDULE_SAVE: 'schedule.save',
  SCHEDULE_DELETE: 'schedule.delete',
  SCHEDULE_RUN: 'schedule.run',
  DOT_CHAT: 'dot.chat',          // { action: send | read, id, tag, text? }
  DOT_INBOX: 'dot.inbox',        // { action: history | send, limit?, before?, id?, text? }
  TOOL_LIST: 'tool.list',         // { seen? } -> { tools[], seen?, at }
  TOOL_SAVE: 'tool.save',         // { name, argv[], description?, cwd? } -> { tool, replaced }
  TOOL_REMOVE: 'tool.remove',     // { name } -> { removed }
  SESSION_NOTIFY: 'session.notify',       // { id, on } -> { ok }  ping me when this thread finishes
  SESSION_MODE: 'session.mode',       // { id, mode } -> { session }
  SESSION_MODEL: 'session.model',
  SESSION_EFFORT: 'session.effort',    // { id, effort } -> { session }
  SESSION_CONTROL: 'session.control', // { id, kind } -> opens the running native CLI's picker
  SESSION_SPEED: 'session.speed',      // { id, speed } -> { session }  codex service tier
  SESSION_INVENTORY: 'session.inventory', // {} -> { live[], recent[] }
  EXEC_START: 'exec.start',       // { id, argv[], cwd?, heavy?, timeout?, env? } -> { id, status }
  EXEC_READ: 'exec.read',         // { id, since?, wait? } -> { status, chunks[], last, more, exitCode }
  EXEC_CANCEL: 'exec.cancel',     // { id } -> { id, status }
  // The brain: one agent for the whole network rather than one per folder.
  // The owner's preferences, the same list on every machine (owner.js), and
  // the keeper that updates it from chats on one machine (owner-keeper.js).
  OWNER_GET: 'owner.get',          // {} -> { record, keeper, merges }
  SIDEBAR_GET: 'sidebar.get',      // device -> hub { version? } -> { record? }, subscribe to sidebar changes
  SIDEBAR_SET: 'sidebar.set',      // device -> hub { look, base?, seen?, legacy? } -> { version } or conflicting { record }
  OWNER_SET: 'owner.set',          // { lines?, base?, keeper? } -> { record, keeper, merges, merged? }  base: the lines the edit started from; a change saved since then stays, and merged says so
  OWNER_KEEP: 'owner.keep',        // {} -> { record, keeper }  run the keeper now, on its machine
  OWNER_WORDS: 'owner.words',      // { since, read } -> { chats[] }  what the owner wrote here since
  BRAIN_DIGEST: 'brain.digest',    // {} -> { name, sessions[] }  this machine's line in the digest
  BRAIN_OPEN: 'brain.open',        // { profileId?, model?, mode? } -> { session }  start or resume it
  BRAIN_SNAPSHOT: 'brain.snapshot',// { cached? } -> { text, snapshot }  the whole network as the brain reads it; cached: the stored snapshot only, no text
  // Speech to text, on a machine that holds the key rather than on the device.
  VOICE_TRANSCRIBE: 'voice.transcribe', // { audio(base64), mime? } -> { text }
  VOICE_DIRECT: 'voice.direct',         // {} -> { key, model, prompt, endpoint }  so a device calls Groq itself
  VOICE_KEY: 'voice.key',               // { key } -> { voice }  checked with Groq, then kept in ~/.helm/groq-api-key
  SESSION_COMMANDS: 'session.commands',   // { id } -> { commands: [{name, description, source}] }
  SESSION_RESUME: 'session.resume',// { engine, account, id, cwd } -> { session }
  SESSION_TAKEOVER: 'session.takeover', // { id, cancel? } -> { waiting }  move a CLI open before Helm into a shared terminal
  SESSION_ADOPT: 'session.adopt',  // { paneId } -> { session }  take over a pane
  // What this machine's agents have spent, read from what each CLI already
  // wrote. Pre-aggregated here: a phone over the hub gets day-by-model
  // buckets, never the gigabytes of transcript behind them.
  USAGE_LIMITS: 'usage.limits',    // latest provider-reported windows per account
  USAGE_REPORT: 'usage.report',    // { model?, since?, until?, by?[], rebuild?, prices? } -> { totals, daily[], groups[], accounts[], scan }
  // The same scan as a raw bucket map - what a hub stores so it can still
  // answer usage.report for this machine after it disconnects.
  USAGE_WORK: 'usage.work',        // { since?, until?, tz? } -> { days: [{ date, tools, failed, first }], tools: [{ tool, calls }] }
  USAGE_BUCKETS: 'usage.buckets',  // { rebuild? } -> { buckets, accounts, scan, at }

  // Code-only handoff. The envelope is end-to-end encrypted to the target's
  // machine key; no provider profile or environment is part of it. The key
  // is only ever *proved*, never sent: code.key is a challenge the target
  // answers with an HMAC over the caller's nonce, which takes holding the
  // private half. Acceptance is one idempotent operation, so a retry after
  // any failure picks the handoff up where it left off rather than
  // materializing the folder or starting the session a second time.
  CODE_KEY: 'code.key',            // { epk, nonce } -> { codePubkey, proof }
  HANDOFF_ACCEPT: 'handoff.accept',// { handoffId, sourceMachineId, targetMachineId, folder?, envelope, snapshotDigest, profileId, model?, mode?, title?, parent?, prompt, requestDigest, sourceSignature } -> receipt
  HANDOFF_STATUS: 'handoff.status',// { handoffId } -> receipt
  TASK_SEND: 'task.send',
  TASK_COLLECT: 'task.collect',
  TASK_RETURNED: 'task.returned',
  TASK_STATUS: 'task.status',
  TASK_RETRY_RETURN: 'task.retry-return',
  // Move a chat with its whole conversation (chat-move.js). The app asks the
  // source to move; the source asks the target to prepare, then to open.
  CHAT_MOVE: 'chat.move',          // { moveId, sessionId, targetMachineId, profileId, targetFolder?, includeEnv?, retry? } -> move
  CHAT_MOVE_STATUS: 'chat.move-status', // { moveId } -> move
  CHAT_ADOPT: 'chat.adopt',        // machine only: { moveId, step: 'prepare' } -> { stage } | { moveId, step: 'open', ... } -> { sessionId }

  SEND_PLAN: 'send.plan',
  SEND_START: 'send.start',
  SEND_STATUS: 'send.status',
  SEND_LIST: 'send.list',
  SEND_CANCEL: 'send.cancel',
  SEND_RETRY: 'send.retry', // { jobId, overwrite?, newFolder? } -> { job }; newFolder starts another job
  SEND_RECEIPT: 'send.receipt', // machine-only recovery of a lost commit receipt
  SEND_CHANGES: 'send.changes', // machine-only: { destination, kind, git } -> what changed there since the last send
  TRANSFER_RECEIVE: 'transfer.receive',
  // The controller-driven path: preview on the source, invite on the target,
  // then one signed send from source to target. The device sees choices and
  // receipts - never the snapshot or the grant's private key.
  TRANSFER_PREVIEW: 'transfer.preview',  // { folder, includeEnv? } -> { rootName, digest, preflight }
  TRANSFER_INVITE: 'transfer.invite',    // { sourceMachineId, ttlMs? } -> { grant, expiresAt }
  TRANSFER_SEND: 'transfer.send',        // { folder, targetMachineId, targetFolder?, includeEnv?, grant, allowSkipped? } -> { preflight, receipt }
  TRANSFER_VERIFY: 'transfer.verify',    // { folder } -> readiness
  TRANSFER_ACCEPT: 'transfer.accept',

  // Hub-owned queue operations: a hub intercepts these and answers from its
  // own durable store, so they are never dispatched to an environment. The
  // params the target will eventually run travel whole, unchanged - the hub
  // stores the opaque handoff.accept payload but does not perform it.
  DISPATCH_SUBMIT: 'dispatch.submit', // { targetMachineId, params } -> queue receipt
  DISPATCH_STATUS: 'dispatch.status', // { handoffId } -> queue receipt

  GUEST_MANAGE: 'guest.manage',
  GUEST_OPTIONS: 'guest.options',
  GUEST_RUN: 'guest.run',
  GUEST_CANCEL: 'guest.cancel',

  // Public links: a name, a local port, maybe a password (protocol/share.js).
  // The hub asks every machine for its list when a link is opened.
  SHARE_LIST: 'share.list',        // { forHub?, members? } -> { shares[], features? }  hashes and private links only for a hub that asks
  SHARE_ADD: 'share.add',          // { name?, port, password?, private? } -> { share }
  SHARE_REMOVE: 'share.remove',    // { name } -> { removed }
  FORWARD_LIST: 'forward.list',    // {} -> { forwards[], ownerSeenAt, ownerDevice }  ownerSeenAt: when the owner last used Helm in a browser on this machine; ownerDevice: the device that last drove a chat here (owner-seen.js)
  FORWARD_ADD: 'forward.add',      // { id, side: 'in'|'out', peer, port, localPort?, expiresAt? } -> { forward }  in: listen here; out: let the peer reach port here
  FORWARD_REMOVE: 'forward.remove', // { id, notify? } -> { removed }  notify: tell the other machine to remove its side too
  LOCAL_MODELS_CATALOG: 'models.catalog',
  LOCAL_MODELS_LIST: 'models.list',
  LOCAL_MODELS_WORK: 'models.work',
  LOCAL_MODELS_JOB: 'models.job',
  LOCAL_MODELS_OPEN: 'models.open',
  LOCAL_MODELS_ENDPOINT: 'models.endpoint',
  SCREEN_STATUS: 'screen.status',  // { quick? } -> { supported, backend?, built?, running?, needsSetup?, packages?, error?, reason? }  owner only
  SCREEN_SETUP: 'screen.setup',    // {} -> status  installs the build packages as admin, then builds the engine; owner only
  SCREEN_START: 'screen.start',    // {} -> { port, token } | { needs: 'setup', packages } | { error }  this machine's real screen; owner only
  SCREEN_STOP: 'screen.stop',      // {} -> { stopped }
  SCREEN_WINDOW: 'screen.window',  // { url } -> { opened }  on the owner's computer: a screen link in its own app window

  // A round trip that does nothing, for measuring what one costs. The
  // terminal needs to know: how it draws depends on how far away you are.
  PING: 'ping',                    // {} -> { t }
  // How this machine reaches the others: per machine the hub used, whether
  // it is that machine's own, and the measured round trip. An older daemon
  // answers unknown_method.
  NET_ROUTES: 'net.routes',        // {} -> { machines[], lan }

  SSH_INFO: 'ssh.info',            // {} -> { pubkey, sshUser, sshPort }
};

// -------------------------------------------------------------- event kinds

export const E = {
  SEND_UPDATE: 'send.update', // { job } source-owned durable send progress
  GIT_MONITOR: 'git.monitor',      // { id, snapshot, watching } background GitHub watch update
  // The host pushes terminal bytes while a viewer is attached.
  SESSION_DATA: 'session.data',     // { id, text, reset? }
  SESSION_EXIT: 'session.exit',     // { id, code }
  SESSION_UPDATE: 'session.update', // { session }
  // The agent wrote to its transcript; a chat view should re-read it.
  SESSION_TRANSCRIPT: 'session.transcript', // { id }
  DIGEST: 'digest',                 // { digest }   pushed as sessions progress
  // A headless session did something; `events` are in sequence order and
  // only flow to clients that called session.watch recently.
  SESSION_EVENT: 'session.event',   // { id, events[] }
  SESSION_DELIVERY: 'session.delivery', // { id, delivery }  state from the machine that owns the send
};

export const frame = (t, extra = {}) => JSON.stringify({ t, ...extra });
