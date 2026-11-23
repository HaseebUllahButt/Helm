# Managed chat message delivery

The machine that runs the chat owns each send. It stores the message number,
content, state and driver turn number in one record. The browser and CLI ask
that machine for the state. Chat history shows the result without deciding it.

| State | What the machine knows |
| --- | --- |
| Queued | The machine saved the message. |
| Claimed | One driver holds the right to send it. |
| Sent | The machine recorded the send before it called the agent. |
| Uncertain | The agent has not confirmed the write. Helm can check it by number. |
| Accepted | The driver confirmed this message number or its assigned turn number. |
| Done | The agent ended the accepted turn, or Helm finished a local command. |
| Failed | The machine has a reason the message could not proceed or be confirmed. |

Record the send before writing to the agent. After 30 seconds or a restart,
release claims that never wrote. After 60 seconds without a receipt, show
**Check again**. A check keeps the same number and makes no new write. If
the agent still has not confirmed the send after another 60 seconds, show
why the send failed. A later receipt for the same number still counts. A
dead agent fails its open sends. A terminal write uses the same claim. A
live Claude terminal can answer without a numbered receipt. Helm keeps its
send unconfirmed until the terminal closes or Helm can confirm the number.
Send now gives Codex the message once. It can wait for the current step to
finish before Codex reads it.

If **Check again** finds no record and the owner chooses **Send**, keep the
same number. A delayed request can still reach the machine. Pi's process host
keeps numbered prompt results outside the output buffer during a restart.
**Retry** and **Send again** check the chat's record on the machine. An
unwritten draft uses the same number for its next attempt on any device.
For a helper message that goes through the main chat, check the helper's
own record. If the main chat has finished without passing it on, show why.

Check an unconfirmed CLI send with `helm say <chat> --check <number>` or
`/check <number>` in `helm chat`. Use `--send-new` or `/send-new` when you
want to send another message before the previous one is confirmed.

Match receipts by message or driver turn number. Identical words can belong to
different sends. A local command records its result without an agent receipt.
A free OpenCode model can refuse its own request before work starts. Helm
tries another free model with the same message number and original words.
A folder change can claim a refused start once. Account or
history recovery keeps the same message number and records the chosen account
or the new conversation separately from the owner's words.

`npm run test:delivery-model` runs 2,000 seeded schedules with two tabs, a
phone, the CLI, and a terminal helper. It checks that the app and server
agree on each send. The schedules simulate the agent and the network. The
same command also runs the driver and CLI tests with fake agent processes
and a private browser. To replay one schedule, use
`HELM_DELIVERY_SEED=<number> npm run test:smart -- test/delivery-model.test.mjs`.
