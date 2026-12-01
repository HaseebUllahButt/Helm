# Managed chat message delivery

The machine that runs the chat owns each send. It stores the message number,
content, state and driver turn number in one record. The browser and CLI ask
that machine for the state. Chat history shows the result without deciding it.

Open a machine from Home and open its Settings. **New message delivery
(test)** starts off. New app and CLI sends then use the previous queue
receipt. A helper message sent through its parent uses the direct send when
the receiver reports OFF or has no setting. Codex sends directly to its
helper and keeps the saved receipt that main uses. Restart and process exit
use main's queue rules for chats with no numbered tickets. Saved sends keep
their path after a switch. Open chats update their controls when the setting changes.

## Changes active with the setting off

These fixes also apply to the previous queue. The named cases fail on main.

| Files | Fix | Case |
| --- | --- | --- |
| `session-attachments.js` | Refuse a bad picture before it reaches the agent. | `test/session-attachments.test.mjs`, unsupported file type and wrong picture header |
| `chat-worktree.js`, `session-worktrees.js` | Find an old worktree's repo from its `.git` file. | `test/chat-worktree.test.mjs`, an old worktree finds its project through its .git file |
| `owner-keeper.js`, `agent.js`, `delegation.js`, `models.js` | Refresh the keeper's model choices after a rejection. | `test/owner-preferences.test.mjs`, the keeper refreshes a rejected model and uses a working small model |
| `sessions.js`, `session-limits.js` | Ignore an old Check connection click. Do not send a continuation for an unconfirmed prompt. Resume the refused request before the next queued request. | `test/usage-recovery.test.mjs`, stale Check connection, continuing after an unconfirmed send, and manual resume sends the refused request before waiting messages |
| `events.js` | Keep one copy of the opening words when a saved reply replaces partial text. | `test/events.test.mjs`, compacting a recovered reply keeps its replacement text once |
| `usage-recovery.js` | Recognize a timed limit reported as “You've hit your 5-hour limit”. | `test/usage-recovery.test.mjs`, reset inference |
| `client.ts`, `DeliveryStatus.tsx` | A manual check reads the receipt when the receiver has no saved copy. Only Send can write the message. | `test/client-connectivity.test.mjs`, Send after a missing check reuses the number of a delayed request |
| `client.ts`, `DrivenSession.tsx` | Keep a failed send when an optimistic transcript entry appears. | `test/browser/failed-send.test.mjs`, even a matching history receipt cannot clear a failed send |
| `webchat/turn.js`, `session-resume.js` | Name a disconnected browser profile. Keep its failure when Helm restarts. | `test/webchat.test.mjs`, `test/session-delivery.test.mjs` |
| `DrivenSession.tsx`, `draftStore.ts`, `useDraftStorage.ts` | Keep the draft's send number across reload after a refusal before the write. | `test/browser/failed-send.test.mjs`, draft retry keeps the message number even after a refusal before any write |
| `legacy-input-delivery.js`, `events.js`, `machine-input-delivery.js` | Report a refusal after the queue acknowledgement. Retry the edited prompt under its original number. | `test/delivery-off-parity.test.mjs`, Retry keeps edits to a refused queued Codex send with delivery OFF |
| `machine-input-delivery.js`, `cli-input.js`, `reliable-input.js` | Tell the CLI user when a lost folder makes the chat use an empty folder. | `test/chat-folder.test.mjs`, a shared Codex process does not keep a closed chat tied to a deleted folder |
| `session-resume.js` | Keep a helper result that reached disk before Helm restarted. | `test/delegation.test.mjs`, restart keeps a finished helper result with delivery off |
| `drivers/pi.js`, `session-driver-events.js` | Mark a Pi or Oh My Pi reply as failed when the provider refuses it. | `test/driver-pi.test.mjs`, retry-exhausted and omp-provider-error with delivery off |
| `session-driver-events.js`, `session-delivery.js` | Hold waiting messages when an account needs a new key or sign-in. | `test/usage-recovery.test.mjs`, an expired account key holds waiting messages across restart with delivery off |
| `session-resume.js` | Hold waiting messages if Helm cannot check a helper whose process still runs. | `test/delegation.test.mjs`, a live helper survives a failed check with delivery off |
| `session-resume.js` | Keep proof of a read when a chat restarts with delivery off. | `test/session-delivery.test.mjs`, delivery off keeps an earlier read receipt when the process is gone |

Compatibility also needs the setting itself and readers for records written
with it on. These readers keep an earlier send on its original path, even
if the owner changes the setting while the send waits. The app still reads
old receipts in `client.ts`. Main can refuse a send
during a rewind before it makes a queue entry. Its receipt keeps the refusal.
The app keeps the draft number and derives one queue number for the retry.
`test/delivery-off-parity.test.mjs` covers both Retry and restored-draft Send
on the older receiver, plus direct helper messages, Codex Send now, and spawn.

OFF starts use the old retry route and keep a replacement already claimed
with the setting on. Recovery cards use the old actions and text. The chat
log uses the old display pairing for legacy prompts only. A numbered prompt
keeps its number in the log and cannot pair with an echo by text.

With OFF, a driver's old echo can still join its queue entry. Numbered
receipts continue to use the same send number after a setting change. The
helper inbox saves old replies in main's format and reads them from the
previous queue. The browser checks the sending device's old receipt first.
A different device can reuse the number after a confirmed refusal before
the write. An idle legacy send adds no queue event.
**Send again** for an old turn keeps its attachments and chat references.
It opens a confirmation only for a numbered turn or when the setting is on.

Helm saves and reports the extra read flag on an old queue receipt only
while the setting is on. When it is off, an ON sender can still check for
a read recorded in chat history or the helper inbox. An OFF queue receipt
uses the chat's saved picture for a retry before the agent reads the send.
The Pi account model check runs only with ON. CLI sends with a missing
receipt keep their message number and can still be checked after a switch.

## Numbered delivery

| State | What the machine knows |
| --- | --- |
| Queued | The machine saved the message. |
| Claimed | One driver holds the right to send it. |
| Sent | The machine recorded the send before it called the agent. |
| Uncertain | The agent has not confirmed the write. Helm can check it by number. |
| Accepted | The agent first confirmed this number or showed work on its assigned turn. |
| Done | The agent ended the accepted turn, or Helm finished a local command. |
| Failed | The machine has a reason the message could not proceed or be confirmed. |

Record the send before writing to the agent. Release an unused claim after
30 seconds or a restart. Agent output, tool work and heartbeats keep the
send waiting for a receipt. After 60 seconds of silence, show **Check again**.
After another 60 seconds of silence, show the failure. A live tool keeps
the send waiting. A dead agent fails its open sends. A check keeps the same
number and writes nothing. A later receipt for that number still counts.
Terminal Claude confirms its numbered send from the prompt hook or saved
prompt. Helm removes the number from the app transcript. **Send now** can
move a Codex command to the background before Helm writes the message.
If Stop makes Claude, Codex or OpenCode 1 discard an unread message, Helm
offers Retry under the same message number.

If **Check again** finds no record and the owner chooses **Send**, keep the
same number. A delayed request can still reach the machine. Pi's process host
keeps numbered prompt results outside the output buffer during a restart.
**Retry** and **Send again** check the chat's record on the machine. In both
modes, an unwritten draft uses the same number for its next attempt. The
machine saves refusals before a write separately from uncertain writes.
An older machine keeps a failed start receipt. The draft keeps its number
and the older machine gets one repeatable queue number for that retry.
For a helper message that goes through the main chat, check the helper's
own record. If the main chat has finished without passing it on, show why.

Check an unconfirmed CLI send with `helm say <chat> --check <number>` or
`/check <number>` in `helm chat`. Use `--send-new` or `/send-new` when you
want to send another message before the previous one is confirmed.

Match receipts by message or driver turn number. Identical words can belong to
different sends. A local command records its result without an agent receipt.
A free OpenCode model can refuse its request. Helm sends a continuation to
another free model under the same message number. Before work starts, the
continuation includes the original request. After tools run, it carries on
from the previous model's work.
A folder change can claim a refused start once. Account or
history recovery keeps the same message number and records the chosen account
or the new conversation separately from the owner's words.

`npm run test:delivery-model` runs 2,000 seeded schedules with two tabs, a
phone, the CLI, and a terminal helper. It checks that the app and server
agree on each send. The schedules simulate the agent and the network. The
same command also runs the driver and CLI tests with fake agent processes
and a private browser. To replay one schedule, use
`HELM_DELIVERY_SEED=<number> npm run test:smart -- test/delivery-model.test.mjs`.
The OFF checks run against either checkout. Set `HELM_PARITY_REPO` to the
main checkout when running `test/delivery-off-parity.test.mjs` by name.
