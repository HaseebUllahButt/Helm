# Where the AI tools differ

A feature that touches chats needs a decision for each tool, even "not
supported here". This page says where the tools differ and what breaks.
Read from the code on 2026-11-04; check the driver before you trust a row.

Eleven tools have a headless driver, plus web chats (below): Helm runs the CLI itself and reads its
event stream (`DRIVERS` in `session-wire.js`). Gemini, Kimi and Muse work
only as native chats: the owner starts them in a terminal and Helm reads
their history. `shell` is a plain terminal. ACP is the Agent Client
Protocol: JSON over stdin and stdout (`drivers/acp.js`).

| Tool | How Helm runs it | Approvals | Pictures | Models, effort | Stop, resume | Rewind | Usage |
|---|---|---|---|---|---|---|---|
| claude | `claude -p` stream-json | 4 modes; Helm answers `can_use_tool` | yes | changed while live | interrupt; `--resume` | yes | rate-limit events, limits page |
| codex | `app-server`, one per account | 5 modes; command, file and permission requests | yes | applies next turn | `turn/interrupt`; `thread/resume` | yes | rate limits, limits page |
| opencode | ACP `acp`; the folder comes from the process (2.x refuses `--cwd`) | build/plan; Helm starts it with rules that ask, and answers the rest itself | if the agent says so | changed while live | `session/cancel`; `session/load` | no | context only |
| opencode2 | ACP `acp`, no `--cwd` | as opencode | if the agent says so | as opencode | `session/resume` | no | context only |
| devin | ACP | its own edit/read/bypass | if the agent says so | effort is `thought_level` | `session/load` replays | no | Helm answers `/usage` |
| grok | ACP `agent --no-leader … stdio` | `yoloMode` and `autoMode` on `session/resume` | if the agent says so | effort is a start flag, then the `reasoning_effort` option | `session/load` | no | context only |
| cursor | ACP `acp` | ask (read only)/agent; Helm answers auto | yes | `cursor-agent models` | load; no history reader | no | context only |
| vibe | ACP `vibe-acp`, next to `vibe` | ask/accept-edits/smart-approve/auto-approve | yes | `model` and `thinking` options | `session/load`; no native chat | no | context only |
| antigravity | ACP, a binary Helm installs | default/auto_edit/yolo | if the agent says so | no effort | `session/resume`; no native chat | no | context only |
| agy | stream-json NDJSON | none: Helm cannot answer requests | saved as files | each change restarts it | no cancel, stop kills it | no | per-turn difference |
| pi, omp | `--mode rpc` (`pi.js`) | no modes; extension dialogs become cards | yes | `set_model`, `set_thinking_level` | `abort`; `--session` | no | from messages |
| gemini, kimi, muse | no driver | – | – | – | native chat only | no | no |
| webchat | `helm webchat worker` types into a site in the owner's browser | none: answers only, no tools | no | the account's model, chosen in the site's picker | stop presses the site's Stop; the site address continues the chat | no | no |

Questions to the owner: Claude; Codex (`requestUserInput`, and forms that a
connected tool server sends, `mcpServer/elicitation/request`); Pi and OMP
through extension dialogs. Todo cards: Codex (`turn/plan`) and the ACP
tools. Not checked: Claude and Pi todos, ACP questions beyond approvals,
Cursor effort, the Antigravity model list.

Suggested prompts come from Claude in chats Helm runs. Claude can send one
after a reply. Press Tab or tap the suggestion in the empty message box
to fill the draft. Edit or send it when ready.
Other drivers and terminal histories supply no prompt suggestions.

Compact and send (a big history whose cache ran out, `idle-history.js`):
Claude only. Codex: not supported; OpenAI's cache has no write premium,
so a cold re-read costs normal input price, Codex compacts by itself, and
its cache time is not reported. Helm starts Codex chats with a 258K compact
limit, the same as Codex's own usable window (95% of 272K).
Terminal Codex chats keep the account's own limit. The ACP tools, Pi and OMP
report no cache time either. Native terminal Claude chats: not offered.

Read limits (`read-limits.js`): Helm lowers how much one file read or one
command may add to a chat. Claude: chats Helm runs and terminal chats.
Codex: chats Helm runs; terminal chats keep the account's own limit. A
number in the account's `settings.json` or `config.toml` wins. The other
tools have no limit from Helm: they get only the rule in `usageNote`.

Shared local model accounts use OpenCode 1, OpenCode 2 or Pi with an
OpenAI-compatible provider. Helm gives each account its own CLI config.
The other engines and CLI chats started outside Helm have no automatic
local account. See [Shared local models](features/new-chat.md#shared-local-models).

## Places that list tools by name

A new tool, or a feature for "every tool", must look at each of these:

- Headless drivers: `DRIVERS` in `session-wire.js`.
- History readers: `transcript.js`.
- Helper tracking and messages to a helper: `cli-subagents.js`.
- Moving a chat to another machine: `MOVABLE` in `chat-move.js` (Claude,
  Codex).
- A chat's folder moved or missing (`session-folders.js`): every driver
  starts in the found folder or an empty one. History: Claude gets a hard
  link of its conversation under the new folder; Codex resumes by id and
  records the new folder itself. The ACP tools load by id with the new
  folder; one that cannot find it starts a new session and says so. Pi and
  OMP: not checked.
- Native chat controls: `native-controls.js`. Mode lists: `modes.js`.
- Rewind: `session-rewind.js`; checkpoints only for tools that rewind
  (`session-delivery.js`).
- Web app: Branch is Claude only (`DrivenSession.tsx`), the context limit
  is Claude only (`ContextLimit.tsx`), model tiers are Devin only
  (`Controls.tsx`).

## Traps

- **Pictures:** never give the base driver a default
  `sendWithAttachments`. The app reads its presence as "takes pictures".
  For ACP, null means "not known before `initialize`", not "no".
- **agy:** an image block or a CLI slash command such as `/model` ends its
  session. Helm saves pictures as files and passes
  `--disable-slash-commands`. Its usage counters add up over the chat, so
  take the difference per turn.
- **Claude:** plan mode is blocked twice, on the command line and in the
  approval answer. In auto mode an approval is denied with no phone notice;
  only questions reach the owner. A turn Claude starts by itself (a
  background task ended) can arrive with no stream events. Each step then
  opens from its full message; without that start, waiting messages sat
  until the whole wake-up ended. A background helper's steps also arrive
  between turns, with `parent_tool_use_id` set. They never start a turn.
  Claude names its abilities only when a reply starts, so Helm saves them
  for the restart.
- **Commands left running after a reply:** only Claude and Codex report
  them, so only their chats show as working for one, with "Stop command"
  (Claude `stop_task`; Codex `thread/backgroundTerminals/terminate`, which an
  older Codex lacks: the app says to update it). The other tools do not
  report such a command; their chats show as done. Chats in a terminal and
  Claude's own subagents have no such button.
- **Codex helpers:** a helper that shares its lead's context is a temporary
  copy, and Codex saves no file for it. Helm saves its token counts in
  `codex-helper-usage/` for the Usage screen.
- **Codex:** one app-server serves every chat on an account. Never put a
  chat's variables (`HELM_SESSION_ID` and others) in its environment; each
  thread sets them through Codex's shell policy. A thread rejoined on the
  account's own Codex server does not get that policy, so its commands lack
  `HELM_SESSION_ID`. `helm` then finds the chat by `CODEX_THREAD_ID`
  (codex-caller.js); without it, `helm delegate` failed and agents started
  full chats with `helm spawn`. At the unchanged idle
  deadline, check native children and background terminals before releasing
  a chat. Unsubscribe that chat; leave other chats on the account running.
  Helm-owned servers use zero extra unload delay, so Codex does not add
  another 30 minutes. Terminal-owned servers keep their settings. Unknown
  background state keeps the chat alive and writes the reason to the log.
  A restart suspends the connection and does not unsubscribe.
  Codex's shared daemon keeps its own copy of Codex and can fall behind the
  installed CLI without a word; OpenAI then refuses newer models. Helm reads
  its version once a minute and runs `update --from-cli` when it is older,
  only while no chat on it is busy (`codex-daemon.js`).
  Codex has no slash command list
  of its own, so Helm keeps a fixed one.
- **ACP:** do not copy the tool's mode or model notices back before Helm's
  own choices are applied, or the chat's saved choices are lost. On stop,
  answer every open approval with `cancelled`, or the tool hangs.
- **opencode2:** no messages during a reply and no `--cwd`; it uses the
  process folder. On the Laptop and why the `opencode` name runs 2.x too
  (2026-11-11). The opencode driver asks `--version` and then uses the 2.x
  rules. Past messages of an opencode chat come from the 2.x tables when the
  1.x tables have none; both versions share one `opencode.db`.
- **opencode, opencode2 approvals:** OpenCode allows every tool by default,
  so "Ask before acting" adds `ask` rules through `OPENCODE_CONFIG_CONTENT`.
  The last rule wins: they also replace the owner's own `deny`. Never add
  them in a mode where Helm answers the question itself. A new mode needs a
  new start, which comes before the next message.
- **opencode, opencode2 free models:** each free model has its own limit.
  A chat on a free model that hits it moves to the next free model with
  limit left and goes on in the same turn. A paid model never moves.
- **Grok approvals:** Grok refuses the ACP mode picker. Helm resumes the open
  session with new mode fields, also after a restart. Send them one at a
  time: Grok handles two at once in any order.
- **Grok:** flags go between `agent` and `stdio`, and `--no-leader` must
  stay. Without it Helm steers a shared Grok backend.
- **Pi:** when the version sends `agent_settled`, `agent_end` is not the
  end: compaction runs after it. Use the final provider error when retries
  end. A retry that succeeds or an owner stop clears the earlier error.
- **Pi, OMP cancelled questions:** OMP sends `cancel` with the question's
  `targetId`. Pi sends nothing, so Helm's Pi extension reports the end of
  each question that has an abort signal. Do not close cards when a reply
  ends: a background extension can still have a real question open.
- **Pi, OMP mid-reply messages:** a `prompt` with `streamingBehavior:
  'steer'`, read after every tool call of the current step; the user
  `message_start` echo is the read. Pi keeps an unread steer through an
  abort and puts it before the next prompt, so a stop sends `clear_queue`
  first (pi 0.84.4+). OMP has no `clear_queue` and runs it after the
  abort. In OMP a steer also moves a running `bash` to the background.
- **Vibe:** the profile names `vibe`, but the driver runs `vibe-acp` from
  the same folder. With no Mistral sign-in, `session/new` says "Missing API
  key"; Helm shows `vibe --setup` instead. Its chat store
  (`logs/session/unified`) has no reader yet, so terminal Vibe chats do not
  show in Helm.
- **Antigravity:** never run `--version` (about 1 GB unpack) and never
  clean its shared temp folder (it kills a live agent).
- **Web chats (`webchat`):** Gemini, ChatGPT and Claude.ai in a signed-in
  browser profile (`helm webchat add`). One site file per site in
  `webchat/sites/`; only `webchat/page.js` reads its selectors. Use the chosen
  profile in the owner's browser or copy its logins into Helm's window.
  Helm's window can keep one copied profile. Connect another profile to
  Helm to use it in the owner's browser. The worker
  runs on the process host, so an answer on its way survives a restart.
  The next question uses a worker that runs the current code.
  The engine session id is the conversation address, or `temporary`: a
  temporary chat has no address, so Helm marks the page. When the tab is
  lost or reloaded, or the page no longer shows that the chat is temporary,
  the next question starts a new one with the earlier answers in front. Helm's agent brief is never sent to the site
  (`takesInstructions`), and an agent message reaches it without Helm's
  header. A temporary chat that does not turn on sends nothing. Only
  Gemini was driven live (2026-11-19); ChatGPT and Claude.ai are tested
  against saved pages in `test/fixtures/webchat`, never the owner's browser.
- **Rewind:** off for native, shared and outside chats, even on Claude and
  Codex. A Codex rewind step that timed out must not run again.
