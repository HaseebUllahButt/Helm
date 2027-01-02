# Chats and the composer

Start with a sketch on the Fake agent (see [README](README.md)).

## Start a sketch and choose the project
- Open **New chat**, pick a machine and select **Chat now**. Home and the
  palette also start this kind of chat. Name a project
  or describe the work. General questions can stay in the sketch.
- Agents that can run commands use `helm chat-folder --find "words"`.
  It checks projects, local folders and Git account folders on this machine.
  The agent checks the match and runs `helm chat-folder --use "path"` or
  `helm chat-folder --new "account folder" "name"`. A new folder stays local.
  Web chats cannot run commands. Use ⋯ → **Move…** → **Another folder** to pick a folder by hand.
- Only that sketch moves. Its agent uses the printed path for the current
  step. The next message opens the same conversation there. Helm keeps files
  in place. The agent carries over relevant work. A project can give the chat
  its own worktree as usual.
- **Prove** with the private Fake agent. Open Chat now, send a message and
  use the private Helm command with the chat ID in `HELM_SESSION_ID`.
  Check the folder notice and send again after a restart.
- **Tests** include `test/chat-folder.test.mjs` and `test/quick-chat.test.mjs`.

## Send and reply
- **Prove (driven 2026-10-15):**
  `$V click "Ask anything"; $V type "hello from me"; $V click send; $V wait "done."`
- **Proof:** `text` shows "hello from me", a time, and "working on it done.";
  the header title changes from "Sketch".
- **Traps:** the title is made from your words and may drop one ("hello from
  fmap" became "from fmap"). The model chip shows real Devin model names even
  for the fake agent. Streamed replies must not redraw the message editor;
  approval cards and settings still update while a draft stays in the box.
  A new chat swaps its "starting" box for the live box while the owner types;
  the live box takes over the focus and the caret, or keys land at the start.
- **Delivery:** the browser saves the action number and content before sending.
  If live links fail, ordinary web requests send chat messages and approvals.
  A lost reply triggers a result check. Opening the chat checks saved actions
  again. Returning to the app or restoring a connection checks again.
  The owner can also press "Check again" without closing the chat.
  Each check keeps the original action number. The app tries every
  unconfirmed send again every 15 s and on each reconnect, in all chats,
  until the machine confirms it. After 3 s the chat shows the waiting words
  with "Sending to <machine>…", or "<machine>'s link is slow. Your message
  waits to send." at 1.5 s round trips or more. A failed send keeps its words
  with Retry (a new number) and Dismiss. Prove (driven 2026-11-18): `$V eval`
  a wrapper on `WebSocket.prototype.send`, `RTCDataChannel.prototype.send`
  and `fetch('/api/action')` that holds `session.deliver` and
  `session.action-status`; send; the note shows; release it; the note goes.
  Only an agent receipt for the message number confirms delivery. The
  chat's machine saves each state in its [delivery record](message-delivery.md).
  Reconnect, restart and retry use that record. Live replies stay visible
  while a history read waits. A final failed receipt keeps the full request
  until the owner dismisses its visible failure. It cannot replay as pending.
  Receipt checks must work when browser storage is full. Storage cleanup must
  never block a live message. Initial receiver disk errors stay unknown until
  a receipt proves their result. `deliveryRetained` tells first-message recovery
  that the saved failure already holds its words.
  Approvals interrupted during delivery stay unknown after a restart. Never
  replay them: the agent can already have acted. A closed request refused before
  a driver writes its answer is a final failure. Older receipts with the exact
  `no pending request <id>` error become final failures when read. Preserve their
  request digest and never replay them. Other unknown errors stay held.
- **Tests:** `test/action-delivery`, `input-delivery`, `http-read`, `client-connectivity`;
  `test/browser/client-reconnect`, `delivery-recovery`.
- **Rule:** app errors use `apps/web/src/errors.ts`. Keep clear, short messages.
  Put technical text behind Details on failed tasks. Log each distinct error once.
  Retry an unconfirmed send with its original
  ID, text, images and chat references.
- **Recovery:** Check connection tries to read a surviving agent again. It
  holds waiting messages and sends no prompt. When the agent may have
  received a message, Continue releases waiting messages and leaves the
  uncertain message in the chat. After a limit or missing folder refuses
  a queued message before delivery, recovery sends that message first.
  A stale button cannot continue an older failure. When Claude or Codex
  cannot find its saved history, a fresh conversation uses recent messages
  from the same Helm chat, including messages the agent read during a reply.
  The owner sees a note. A surviving conversation continues in its process.
- **Tests:** `test/browser/chat-cycle`, `send-v2`, `send-entry-points`,
  `failed-send`, `composer-card`, `composer-handoff`; `test/message-delivery`, `user-message`,
  `stream`, `session-driver`.

## Queue a message while the agent works
- **Prove (driven 2026-10-23):** fake-ask keeps the turn open.
  ```sh
  $V click "Ask anything"; $V type "first"; $V click send; $V wait "TOOL APPROVAL"
  $V click "Message Devin"; $V type "second"; $V click send; $V wait "1 waiting"
  $V restart                            # the first approval and second message stay
  $V click Approve; $V wait "TOOL APPROVAL"   # "second" was delivered and asks again
  ```
- **Rule (owner, 2026-11-20):** the owner's message must reach the agent
  at once. A CLI that reads input mid-reply gets it at its next read
  point. Claude gets it at once, also while it only writes, through its
  Send now (`interrupt` with `send_now`). Where Claude can move the running
  command to the background it does; 2.1.329 in `-p` mode cannot, so the
  step stops (owner: "it should interrupt chat and then send message") and
  the message carries `MADE_WAY_NOTE`. Driven 2026-11-20 with the real CLI
  and a fake API: read 0.1 s after the send, turn ended ok. Codex reads a steer only when its tool
  call returns (a command wait holds it up to 5 min). After 1 s Helm stops
  the turn and starts the next one with the message and a note naming each
  command that still runs; thinking and writing are cut, only a file edit
  in progress is waited out. Codex commands outlive `turn/interrupt`
  (0.171.0), so commands keep running. Pi and OpenCode read a message
  only after the step (`stopsForNow`): the step stops, as below. OMP's
  steer moves a running bash to the background and is read at once, so
  it keeps the steer. Every other CLI has its reply stopped
  and the message sent, with a hidden note to go back to the stopped work
  (`MADE_WAY_NOTE`). Agents' messages, helpers, approvals and held
  messages still wait for the reply to end.
- **Traps:** each CLI reads a mid-reply message at a different moment
  (Codex after its next step, Claude after its current tools). Save the send
  boundary before calling a CLI. A lost reply does not prove delivery or
  refusal, so do not send that message again. Hold later messages until a
  receipt or the owner resolves the uncertainty. A confirmed Stop can put
  back only messages the CLI says it drops; save that return before retrying.
- **Tests:** `test/dispatch-queue`, `input-delivery`, `peer-input`,
  `upgrade-input`; `test/browser/composer-card`.

## Stop a reply
- **Rule:** with a message of yours waiting (queued, or handed to the CLI
  mid-reply), Stop ends only the reply and that message goes next; with
  nothing waiting it is a full stop. Codex reads a handed message within
  seconds, so its handed case keeps the full stop (no
  `dropsHandedOnInterrupt`) rather than risk sending it twice. While an
  approval waits there is no stop button; Decline ends the turn.
- **Rule:** a full stop also ends the background commands, watches and
  helpers the CLI left running (Claude `stop_task`, Codex
  `thread/backgroundTerminals/clean`). Each one left running woke the agent
  when it ended, and the chat worked again by itself. A stop for the next
  message leaves them running.
- **Rule:** when the reply is over and only a command still runs, the chat
  says so above the message box: which chat or helper started it, how long
  it has run, and "Stop command" (`session.stop-command`). That stops the one
  command, not the chat. Helm never stops such a command by itself and sets
  no time limit: a build or test left running is real work.
- **Rule:** the button turns to a ring at once. It clears when the work
  ends, or 5 s after the machine took the stop, so it can be pressed again.
- **Prove background work (driven 2026-10-24, real Claude and Codex):** ask
  for `sleep 90` in the background, then a 60 s count in the foreground.
  Stop. `ps` shows no `sleep 90`, and no wake-up turn follows.
- **Prove the waiting case (driven 2026-10-18, real Claude):** ask for
  `python3 -c 'import time; time.sleep(45)'` in the foreground, send "Reply
  with only the word LEMON." while it runs, click "stop the agent". The log
  shows LEMON `turn.deliver`, the long turn `interrupted`, then LEMON as its
  own turn, answered once.
- **Prove the button (half driven):** the fake reply is too fast for two
  commands, so click inside one `eval`:
  ```sh
  $V click "Ask anything"; $V type "stop me"
  $V eval "(async()=>{document.querySelector('button.send').click();for(let i=0;i<80;i++){const s=document.querySelector('button.stop');if(s){s.click();return 'clicked'}await new Promise(r=>setTimeout(r,25))}return 'none'})()"
  ```
  Proof: "stopped" under the reply. Decline on fake-ask shows "You stopped
  this task." (driven).
- **Traps:** the fake agent ignores the stop signal, so a stop on fake-ask
  proves nothing.
- **Tests:** `test/browser/chat-cycle`; `test/kick`,
  `restart-delivery`.

## Permission mode, model and thinking
- **Reach:** the chips under the box; Shift+Tab next mode (bypass included)
  in the message box, or with no box or button selected. Elsewhere it moves
  back one place, so it cannot turn on bypass from the canvas or a button.
  Ctrl/⌘+Shift+M next model, Ctrl/⌘+Shift+Y next thinking level, Ctrl/⌘+/
  lists every key.
- **Rules:** a chip shows the new value at once with "saving…"; a failed
  save restores the accepted value. A model switch warns about cache cost
  only when the CLI says the cache is warm (Claude 2.1.300+ prices it in its
  PreModelSwitch hook; others get Helm's estimate). Helm answers Claude's
  own "Switch model?" question so it never hides behind the chat. A
  thinking change warns only when the CLI says it rewrites the cache.
- **Prove (Shift+Tab driven 2026-10-17):** fake chat at 1280 wide,
  `$V key Shift+Tab` three times: the chip reads edit, read, then yolo
  (`$V eval` the `.slab` buttons' aria-labels).
- **Prove the warning (driven 2026-10-17):** a private profile with engine
  `claude`, the real `claude` command and `ANTHROPIC_BASE_URL` at a local
  stand-in API that reports a big `cache_creation_input_tokens`. Say hello,
  pick another model: "Claude says this conversation's prompt cache is still
  warm" with Claude's price.
- **Tests:** `test/browser/settings-latency` (held save), `chat-shortcuts`,
  `global-keys`; `test/chat-keys`,
  `modes`, `session-settings`, `driver-claude`,
  `native-claude-chat`.

## Compact and send (big, idle Claude chats)
- **What the owner sees:** a Claude chat over 200k tokens whose prompt cache
  ran out (an hour on a subscription, five minutes on an API key) shows a
  "Compact 510k" chip beside send. Send then means "Compact and send":
  Claude shortens the history to a summary, then reads the message. A tap
  turns the chip to "Full 510k" ("Send with full history") for one send.
  The chat shows the `/compact` step, then the message.
- **Rules:** one rule for app and machine (`packages/usage/src/idle-history.js`).
  Claude's own `resume_return` question is behind Anthropic's flags, so
  Helm does not rely on it. Not offered while the chat works, waits on a
  prompt, or has helpers at work, nor for a slash command. An app with no
  choice keeps the full history; so does a machine without `compactFirst`.
  `helm say` compacts a cold big chat unless its helpers work or the sender
  adds `--full-history`, and says so in its output.
- **Prove (driven 2026-11-11):** `up`, add a profile with engine `claude`
  whose command is a stand-in that reports 510k tokens and a 5-minute cache
  (`cache_creation.ephemeral_5m_input_tokens`). Send once, wait 5 minutes:
  the chip reads "Compact 512k"; send: a `/compact` turn, then the message.
- **Tests:** `test/idle-history`, `driver-claude`, `agent-messages`.

## A chat's folder moves or goes
- **What the owner sees:** a chat never fails because its folder moved. Found
  again (renamed, moved, a symlink removed, a fresh clone): one quiet line,
  "The folder ~/a is missing. Helm found it at ~/b, so this chat works there
  now." If Helm cannot find the folder, it starts the agent in a private
  empty folder. The "Folder missing" card offers "Pick folder" and any repo
  that looks like it. ⋯ → "Move…" → "Another folder" is in the chat
  and on the sidebar row; agents use `helm chat-folder <id> <folder>`.
- **Rules:** the record keeps the real path (symlinks resolved), the folder's
  inode and its git identity (`project-key.js`). Search order: the folder the
  AI recorded, the same inode, then exactly one repo with the same identity;
  several repos become choices, never a guess. A change moves every chat in
  the old folder and below it, and a saved project, as one T3 Code project
  moves its threads; `--only` moves one. A chat that works keeps its folder
  until its step ends. A chat that never ran keeps the plain "folder does not
  exist" error. Helm writes nothing into the owner's folder. There is no
  separate project record: chats are grouped by folder path, and moving all
  chats of a path gives the same result without a new kind of record.
- **Traps:** Claude's `--resume` looks only under the folder's own place in
  `projects/`, so Helm hard-links the conversation there before the start
  (`chat-folder.js`); a copy would split the history in two. Old empty folders
  under `~/.helm/folder-missing/` never count as matches for a moved folder.
- **Tests:** `test/chat-folder`, `chat-worktree`, `chat-move`.

## @ chats and / commands
- **Trap:** a new Claude sends `init` only with the first message. The `/`
  list comes from its answer to Helm's `initialize`, which also gives what
  each command does. Waiting for `init` left the list empty in every chat
  that was not running, which the owner saw first on the phone.
- **Prove `/` (driven 2026-11-04):** `up --real`, a new Claude sketch with no
  message, `$V type "/"`: the list shows with descriptions. `$V restart`,
  reload, type `/` again: it still shows.
- **Prove `@` (driven 2026-11-10):** two fake chats, open one,
  `$V type "@Be"`: "@Beta plan" shows above the box.
- **Tests:** `test/commands`, `slash-title`,
  `hidden-context`, `driver-claude`.

## Long chats: folds, copy, selection
- **Latest first:** opening a chat reads its newest window. Saved text can
  appear immediately, even offline. Older replies load as the reader scrolls up,
  or with the earlier-history control. Loaded pages stay on the device.
- **Messages first (borrowed from T3 Code, 2026-11-10):** a chat's first
  page goes on the link alone. Its helper list, models, commands, limits
  and changed files wait for it, four seconds at most. A new read that a
  chat screen sends on open must join that list in `client.ts`. The `@` list
  uses the chat list the device holds. It sends no request.
- **Read ahead (`readAhead.ts`):** while nobody waits, the app saves the last
  page of the 80 chats most likely to be opened: running, waiting, unread and
  pinned first, then the newest. One read at a time from a machine, none
  beside a request from the screen, none on a hidden page or a metered link.
  A finished chat is brought up to date at once, a working one each minute.
  Never read an external chat ahead: a history read can import it. The
  machine imports nothing for a read marked `ahead`.
- **A saved chat asks only for the rest:** a last-page read names the end of
  the saved copy and one late event (`have`). The machine sends only newer
  events when it finds that same event, else the whole page. An older machine
  ignores `have` and sends the page. The saved copy shows at once, with
  "Syncing chat…" until the machine answers.
- **The chat list after a start:** the app saves each machine's list with its
  digest (`listStore.ts`) and asks only for changes. A saved list is not shown.
- The app asks for `deferOutput` on first pages. Large successful command
  and tool results stay on the machine until the reader opens the step.
  Read one event after `seq - 1`. Check its number, time, type and item ID
  before saving it for offline use. Keep errors and plans inline. Older
  machines, live updates and the CLI still send the result directly.
- **Usage readings:** a page holds one usage reading, the newest. A run of
  readings is one row that says in `from` where the run began, in pages and
  in compacted files. An idle Codex chat ended in 462 readings and opened
  with no message.
- **Long views:** draw only nearby turns. Keep measured space for the rest.
  Size decides as well as count: a first page can hold a dozen turns, each
  several screens tall.
  Keep selected words, open tools and focused controls alive off screen.
  Native chat polls read the latest window and keep older pages already
  loaded; a live refresh must not replace them or move the reader.
- **Live reading:** a hidden chat releases its live view. Only devices with
  an open view receive its text. Text redraws before repeated tool updates;
  events keep their original order. Repeated tool output sends its newest
  value within each short batch. Full history stays on the machine.
  Save the offline copy after two quiet seconds or every 30 seconds
  during a continuous reply. Save again when leaving or hiding the chat.
- **Prove latest first (driven 2026-10-23 with the Rust reader):** close a private chat, add many replies to its private
  history, restart the private daemon, and reopen the chat. Check that the
  latest answer appears. Load earlier replies and check that they appear.
  Send another message and check that the live answer arrives once.
- **Storage rule:** append new events to history files. Replace old history
  with a rename. Readers keep byte positions between pages and search updates.
  Rust scans saved record positions when built; JavaScript remains available.
  See [the reader boundary and checks](../rust-log-reader.md).
- **Prove selection copy (driven 2026-10-17):** fake chat at 390×844 with
  clipboard permission granted; blur the composer, select `.chat .md p`
  with a Range (no pointer events). After 450 ms
  `navigator.clipboard.readText()` holds "working on it done.", the
  selection stays, and "Copied" shows. At 1280×800 a real double-click on a
  word copies it.
- **Speed:** `node scripts/bench-stream/run.mjs` streams PandaCode's 50 KB
  reply (W1) through a private Helm and reports the page's main-thread work.
  The machine is shared with other chats, so compare two builds in turns,
  not with numbers from another day. On 2026-10-30 (i7-11390H, Brave),
  Helm used 5.3 s for the 32 s reply and PandaCode's own preview 10.7 s.
- **Traps:** iPhone handles and Safari permissions still need a device.
- **Tests:** `test/reply-record`; `test/browser/chat-fold`,
  `history-pagination`, `windowed-row`, `native-history-window`,
  `transcript-performance`, `copy-selection`,
  `markdown-loading`, `latest-first`, `chat-sync`;
  `test/events` (usage readings), `test/client-connectivity` (first page);
  `test/event-stream`, `stream-routing`.
