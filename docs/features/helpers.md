# Helpers and subagents

A helper (subagent) is a second chat started by a chat, on any account. It
shows as a card inside its parent, never as its own row in Working.
Every helper has a parent chat: `helm delegate` from a plain shell or through
`helm exec` is refused. Such a helper had no card, no reader for its result,
and a project copy nobody kept. A helper can run on another machine
(below); a separate chat there is `helm spawn`.

## Start a subagent from the app
- **Reach:** **Agents** in the chat header, or Ctrl/⌘+Shift+A.
- **Prove (driven 2026-10-15):** in a fake-ask chat:
  ```sh
  $V click Agents; sleep 3                  # wait past "Finding accounts…"
  $V click "New task"; $V click "Describe one task"; $V type "my child task"; $V click "Start helper"
  $V wait "Needs approval"; $V click Allow; $V wait "FINISHED"
  ```
- **Proof:** "NEEDS APPROVAL 1" with "my child task · fake-ask · CLI default",
  then "FINISHED 1" and "working on it done.".
- **Order (owner, 2026-11-11):** Needs approval, Working, Waiting for its
  helpers, Finished, Failed. Live ones oldest first, ended ones newest
  first. Finished and Failed show 5, then "Show N more"; over 8 helpers a
  "Find a helper" box and a count line with links to each group show.
- **A failed helper:** "Why it failed" comes first, then **Ask the chat to
  fix it** (sends the reason and `helm delegate-result <id>` to the chat;
  the owner presses it, Helm never sends it alone), **Retry task** and
  **Open chat**. Output shows the helper's last message, not the notes
  before it ("Let me look…"): those made a 200-helper lead a wall of text.
  **Show all output** has the rest. A long task folds to 4 lines.
- **Sidebar:** a "Needs you" row has the same ⋯ as every row, with **See
  why the helper failed**, **Answer the helper** and **Dismiss failure**
  first. The ⋯ takes the machine name's place, never the title's.
- **Prove the order (driven 2026-11-11):** `rpc session.delegate` 18 `fake`,
  4 `fake-slow` and 1 `fake-ask` helpers on one fake chat, then stop 3
  `fake-slow` processes of the copy (by `HELM_DIR` and `HELM_SESSION_ID`
  in `/proc/<pid>/environ`). Agents shows the groups in order; open a
  failed one. The copy tells the chat at once, so "helper failed" never
  reaches Needs you there: use `fake-ask` for the sidebar ⋯.
- **Task box:** Enter starts the helper, Shift+Enter makes a new line (on a
  phone Return makes a new line). Paste, drop or the paperclip adds pictures
  and files; they go with the first message. A machine without
  `helperAttachments` gets no paperclip. The helper card has no message box:
  **Open chat** is the way to talk to a helper.
- **Prove pictures (driven 2026-11-06):** pick "Fake agent (sees pictures)",
  paste a picture into the task box, press Enter, then **Open chat**: the
  first message shows the picture. `fake-slow` cannot see pictures and shows
  "this agent cannot see images" instead.
- **Traps:** the child's result starts a new parent turn, so fake-ask asks
  again. Close the sheet with "Close thread details"; Back may not.
- **Tests:** `test/browser/subagents`, `sidebar`, `child-requests`; `test/delegation`, `task-return`,
  `subagent-usage`.

## `helm delegate`
- **Prove:** run against the private copy:
  `env HELM_SESSION_ID=<chat-id> HELM_DIR=/tmp/helm-verify-<you>/helm node
  packages/connect/bin/helm.js delegate fake --wait --json -- "hi"`: JSON
  with `"status": "done"` and the reply in `"output"`.
- **Traps:** never unset `HELM_SESSION_ID` for real helpers (they would show
  as separate chats). The `opencode` command can be OpenCode 2: the finder
  lists such a helper as `opencode2`, so matching uses `conversationKey`
  (engines.js), never the tool name. Helpers sharing a folder can clash; use `--worktree` (its copy ends as
  in git-and-schedules.md, "A worktree per chat").
  A finished helper releases its process after 30 s idle (the wait starts again
  when a background job ends, because the agent then wakes) and resumes on a
  follow-up. A Codex helper that shares its parent's context keeps the
  native connection open instead. The "no nested CLI" rule is a request,
  not a lock.
- **Result notice:** the parent's notice holds only the helper's final
  message (the text after its last tool), cut at a line break near 1,500
  characters, and the line `Full output: helm delegate-result <id>`. The
  interim notes ("Let me look...") filled the parent's context.
  `delegate-result` still gives the full `output` and the `final` message.
- **Results join one turn:** a result that ends while an earlier result
  still waits for the parent joins that waiting turn, local or remote. Each
  parent turn reads the parent's whole history again, so four results were
  four full reads. The ticket keeps its first result's id; its last
  `turn.edit` lists each result's ticket id and length (`parts`). Reading one
  result with `delegate-result` cuts only its block; reading all removes the
  turn. Results never steer into a running turn. The chat shows one card per
  result (`helperMessages`, agentMessage.ts).
- **Lost processes:** a helper that exits or loses its local process host shows a failure.
  Helm keeps its history and tells its parent once. Startup checks also close
  helpers marked working when their process is gone. Exit codes and signals
  stay on the helper record when the process host reports them. A remote
  network change does not stop local helpers. When a startup check cannot
  read a surviving helper, its task stays open and Helm holds new messages.
  Check connection tries again without sending a prompt. A result already
  saved before the restart takes priority over the helper's older status.
  A computer reboot ends the process. Continue starts the saved chat again
  and asks the helper to check its work before it takes further action.
- **One result per task:** once the parent has the result, a helper that
  wakes by itself later (a background watcher timing out) never gives the
  parent another turn. Those relays were nearly all "stale watcher, nothing
  changed". Real news goes by `helm say`; the helper's brief says so.
- **Codex context:** a local helper on the same account, in the same
  folder and on the parent's model can start from its parent's cached
  context. Codex caches per model, so a copy on another model reuses
  nothing and pays full price for the parent's history; that helper starts
  a new chat, and the parent writes the context it needs in the task. A
  model left unset keeps the parent's current model on the same CLI.
  Explicit model choices and saved helper models take priority. Another
  CLI uses its own account default. The driver checks the model before it
  copies. This needs a running
  native Codex daemon. Helm keeps the parent's instructions and puts the
  helper note beside its first task. The helper view shows only its own
  turns. Other accounts, engines, folders and worktrees use a new chat.
  A failed fork also uses a new chat.
- **Restart trap:** an ephemeral fork has no saved Codex history. Helm
  holds one native connection per account on its process host. A Helm
  restart keeps that connection. When Codex loses the fork, Helm starts a
  saved Codex chat from that helper's own tasks, replies and tool results.
  The Helm chat and its visible history stay the same. This recovery can
  need fresh input tokens. After a reboot only a fork with work in flight
  reconnects; a finished one starts at its next message.
- **Proof (driven 2026-10-27):** a private real helper reused cached input,
  kept its Codex chat through a Helm restart and a process-host restart,
  then recovered in the same Helm chat after a private Codex daemon restart.
  Its phone view showed its own three tasks and replies.
- **Tests:** `test/delegation`, `codex-helper-fork`, `driver-codex`,
  `session-driver`, `native-codex`, `spawn-cli`, `cli-subagents`.

## A helper on another machine
- **Why:** an account is often on one machine only (Opus on the laptop, not
  the VM). `helm delegate <account> --machine <name>` runs the helper there,
  on that machine's accounts. `helm agents --machine <name>` lists them.
  In the app: **New task** → the machine chip.
- **Heavy builds and tests:** `helm delegate <account> --model <id> --heavy`
  compares free CPU and memory on connected machines. The account name,
  tool and model must exist there. The machine must know a clean checkout
  with the same origin and commit. Remote work starts in a new worktree
  pinned to that commit. No files transfer. Use relative paths in the task.
  A missing offer keeps work local. Once Helm asks another machine to start,
  a connection loss cannot trigger a second launch.
- **Rules:** the helper lives on its machine with `delegation.parentMachine`;
  it is no sidebar row there. The chat's machine keeps `remoteHelpers`
  (id, machine, last state) for team counts, "Needs you", Stop and offline
  cards. The helper sends `session.helper-state` on each change and
  `session.helper-result` once per turn; the chat's machine checks the
  sender against `remoteHelpers`. The helper's machine keeps a result until
  the chat's machine takes it, however long that is offline. `delegate-result` on the
  chat's machine reads the helper there. Folder: `--cwd`, else the chat's
  folder at the same place under that home, else that home. A machine
  without `remoteHelpers` in its info gets "runs an older Helm".
- **Prove (driven 2026-11-09):** pair two private copies (machines.md, "Send
  a project": `describeSelf` an endpoint on A, `helm add pc`, then
  `serve.js` `join` on B and `restart` both). On A run
  `helm delegate fake-ask --machine <B> --parent <chat> --wait --json -- "x"`.
- **Proof:** A's home said "1 needs you". The chat showed the helper with
  "on verify-rh-b · Needs approval"; **Approve** on A finished it on B, and
  the parent got "Machine: verify-rh-b … done". **New task** on B, **Open
  chat** (opens on B) and **Back to main chat** (back on A) worked. B said
  "Nothing is running".
- **Not driven:** a parent machine offline while its helper finishes.
- Leads stay at the first level. Each lead shows its helper count. Click its row to open or close its children.
  A removed remote helper shows **Stopped**. Its saved result stays on the parent.
  A machine disconnect or failed read shows the helper's last known state.
  **Review request** loads the request from the helper's own machine.
  If the machine does not answer, use **Try again** when it comes back.
  A lead that ended its turn with children still running shows **Waiting for its helpers**.
  The list reads the same task result as the CLI. It refreshes after remote
  updates and checks again when an older machine misses an update.
- **Tests:** `test/remote-helpers`.

## The CLIs' own subagents
- **Open a helper** from its row in the chat or from Agents. It opens as
  a full chat, like any other chat. Owner decision (2026-12-13): no side
  panel for helpers.
- **Working or finished:** a Claude helper can end its turn while its own
  background job runs. It wakes when the job ends, so it shows as working.
  After 30 minutes with no new line it shows as finished (a server it left
  running never ends). Claude's "background job ended" notes are hidden
  from the chat; nobody typed them.
- **Which one an agent uses (`delegationNote`):** For parallel work or a
  large side task in the same folder on the same account, Claude uses
  Agent and Codex uses `spawn_agent`. Keep the lead's model unless the
  owner asks for another. Fork only when the helper needs the chat.
  Use `helm delegate` for another account, tool, machine or worktree,
  when the CLI lacks native helpers, or when work must continue after
  the Codex turn ends. Only give all work to helpers when the owner asks.
  The owner can message a native helper. Stopping it stops the parent too.
- **Claude proof (driven 2026-11-06, real Haiku chat in `verify-helm up
  --real`):** asked for "a helper", the chat used Agent on Haiku. Agents
  showed "Count .conf files in /etc · Finished". A message typed in its
  view was passed on by the parent, and the helper answered, also after
  `verify-helm restart`. Haiku sent `run_in_background` as the string
  "false", so Claude ran it in the background; the parent still waited
  and reported.
- **Messages:** A helper message keeps its delivery number across reconnects.
  The machine saves a receipt before it calls the CLI. A restart during that
  call can leave delivery uncertain. Check the helper, then use **Check the
  previous message** to clear that check. The message may already have arrived.
  Older machines must update before the app can send a helper message.
- **Codex:** Let Codex select its helper version. A fork can copy the
  chat without reusing cached input (measured on 2026-10-27). Match
  helpers by child ID. Older versions report it in the spawn result.
  Newer versions send activity for the same child across several turns.
  Keep the original card usable when Codex saves the child's own record.
- A failed child puts the parent in "Needs you".
- **Tests:** `test/native-subagents`, `cli-subagents`;
  `driver-codex`; `test/browser/subagents`.

## Messages between agents
- **Reach:** Agents → **Messages between agents**. In a chat: `helm say
  <chat-id> -- "q"`, `helm reply <message-id> -- "a"`, `helm messages
  --json`. Outside a chat `helm say` is a plain owner message.
- **Shared folders:** Run `helm coworkers` to see other agents at work in
  this folder on this machine. Separate worktrees have separate lists.
  Before editing, run `helm coworkers --edit src/file.js` to share paths
  from the chat folder. The command lists overlaps. Agree on changes with
  `helm say`. File plans survive a restart and clear on idle or `--clear`.
  Terminal chats can appear in the list without support for messages.
- **Machine:** Each message names where it was sent from, as `machine: [name]`.
  The app names the machine that serves its window. A phone or a window opened
  through a link has only its device name. Terminal chats, commands that start
  with `/` and web chats get no name.
  To check, run two fake-slow chats in one folder. Announce the same file
  from each chat. Check the warning, restart Helm and check again.
- **Rules:**
  - Only the message travels, not history. It waits for the next turn and
    never interrupts. It does not also wake the parent with a result. No
    automatic replies.
  - Like a CLI's own subagent, a helper talks back once: its final report,
    written to stand alone. It sends `helm say` only when blocked or when it
    needs a decision, never for progress. A lead once got 18 progress notes
    in a helper's own shorthand and acted on none. Every message names its
    files, commits and exact ask (`agentMessageNote`, `helperNote`).
  - The lead briefs a helper like a new teammate: goal, exact files, what
    other helpers own, expected result, check to run. This follows
    Anthropic's multi-agent research lessons: vague briefs made helpers
    repeat work or leave gaps. Long work goes to the background and the
    lead ends its turn, so it can read messages.
  - Every agent gets cost habits (`usageNote`): one step for independent
    reads, a new helper for each new job, short lead chats, and
    `helm thread` instead of `helm say` to read another chat. A say to an
    old chat that rested 15 hours re-read 510k at full price ($8).
    Codex also learns to wait for its own command with one empty
    `write_stdin` and one long wait the tool allows: it checked with 1 s
    waits 1267 times in two days, each re-reading about 200k.
  - Agents never stop another chat's process with `kill`: on 2026-11-10 a
    chat did that twice to a neighbour (`agentMessageNote`). Every agent
    stop Helm did not ask for is saved in `~/.helm/agent-stops.jsonl` by the
    process host, with the programs started just before; `helm doctor`
    counts them, and a helper lost in a restart names its stop. The host
    only loads new code when it starts again (a reboot), so a change there
    reaches a machine late.
  - Retry an unconfirmed send with the same `--message-id`, recipient and
    text; the receipt stops a duplicate. "Delivered" means accepted, not
    read. Stopped or archived agents are not woken.
  - `helm messages` in the agent's own chat, or `helm delegate-result` for
    that helper's replies, marks them read and removes their waiting copies;
    looking at the panel does not. The same reply to the same question is
    reused even with a new message id.
  - Helm-managed chats on paired machines only; older daemons keep the old
    view.
- **Prove:** a fake parent and two fake helpers; `helm say` as one,
  `helm reply` as the other (private `HELM_DIR`, each helper's
  `HELM_SESSION_ID`). The parent's Agents panel shows both once, with the
  reply link, and no extra parent turn.
- **Read-once proof (driven 2026-10-18):** `fake-slow` parent, `fake`
  helper, five `session.agent-send` replies: the composer shows "5
  waiting". `session.delegation-result` with the owning `parentId` and
  `consume:true` returns all five and clears them; a second call returns
  none.
- **Tests:** `test/agent-messages`, `input-delivery`, `delegation`;
  `test/browser/subagents`.
