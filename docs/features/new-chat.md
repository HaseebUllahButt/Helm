# New chat, accounts and models

## New chat on a phone
- **Sees:** + opens one screen with the cursor in the box. Chips show the
  last machine, folder and agent; tap one to change it. "Other folder…"
  opens the folder step of the New chat box and comes back. One tap, then type.
- **Prove (driven 2026-12-30):** `$V click "New chat"`, then `$V eval
  "document.activeElement.tagName"` says TEXTAREA.

## New chat box
- **Reach:** "New chat", or Ctrl/⌘+N (Ctrl/⌘+Shift+O in a normal browser
  tab, which keeps Ctrl+N), on a computer. CLI: `helm spawn`, `helm chat <account> --quick`.
- **Prove (driven 2026-10-15):**
  ```sh
  $V key Control+n
  $V click "verify-<you>"; $V click "Chat now"; $V click "fake"
  $V text | tail -8         # "Name a project or describe the work.", last line "fake"
  ```
- **Folders open at once** from the list the device keeps; the machine's
  answer replaces it. Prove it slow (driven 2026-10-16): `$V eval` a wrapper
  on `WebSocket.prototype.send` that holds `fs.list` for 3 s, then open two
  levels with "open <name>"; both show in under 3 s.
- **Traps:** with `up --real` the folder list is the owner's home: make no
  folders there. Only bind Ctrl/⌘+N, never a bare letter. The box once hung
  on "looking for agents" with the VM off; it must show the saved list.
- **Going back to an unused chat (owner, 2026-10-26):** leaving
  an empty chat still deletes it. The app keeps a chat that holds something
  you wrote on this device: a message on its way or failed, or unsent words
  or pictures. The machine has not seen these, so it calls the chat empty.
  That lost four first messages to the laptop on 2026-11-18, and the unsent
  words of anyone who pressed Back on a phone. Back or forward to a deleted
  chat starts the same chat again (same folder, agent and settings), so it is
  never an empty page. Prove (driven 2026-12-24): new fake chat, type
  "keep me" without sending, go Back: `rpc session.list` still holds the
  "Sketch", it is under Settled, and it opens with "keep me" in the box.
  Clear the box and go Back: the chat is gone.
- **First message:** open the chat as soon as it exists. Do not wait for
  the first message receipt. Keep an uncertain send under its saved message
  number. Only a clear refusal returns the text to the box.
- **Start recovery:** save the caller's start number before setup. Retry and
  reload reuse that number. Save queued words and their message number before
  clearing the box. Restore them only for the same signed-in device.
  A crash after chat creation recovers the reserved chat. A crash during
  folder, clone, or terminal setup can leave no saved chat. Keep the queued
  words and stop with a recovery error; do not repeat uncertain setup.
  A refusal before setup can retry under the same start number after its
  cause is fixed. A fresh driver failure can also retry after full cleanup,
  with no clone, worktree or resumed chat setup. Never repeat partial setup.
  Before setup, validate the folder. Choosing a replacement folder or
  account moves the unsent text into its draft after the owner picks it.
  A refusal for a folder, sign-in or limit waits for an owner action.
  If Helm knows an account cannot start, use a visible signed-in account
  of the same tool. A limit switch needs a known
  available limit. A pinned chat keeps its account and returns the reason.
  The machine reads the account default at launch. A cached picker sends
  only a manual model choice. A partial list cannot replace a saved model.
  A signed-out provider can force a switch. Only a confirmed refusal can
  clear a saved model. A timeout or a different name for it keeps the default.
  The chat shows which account or model Helm used.
  Codex chat setup gets 90 seconds, in its native daemon and in Helm's own;
  discovery reads keep their shorter wait. The old five-second start timeout
  can retry.
- **After a restart (owner, 2026-11-05):** new chats and sends wait only
  until the saved chats are read back, never for old agents to reconnect.
  One stuck reconnect after a reboot held every new chat for 13 minutes.
- **Tests:** `test/start-receipts`, `test/startingChats`, `test/reattach`; `test/browser/new-chat`, `onboarding`;
  `test/quick-chat`, `onboarding`.

## First chat setup

- **Reach:** New chat, then pick “Chat now” or, on a phone, “No folder”.
  Open “First chat help”. Follow the short question and reply check.
- **Saved accounts:** discovery keeps saved accounts when a tool or shell alias is missing.
  An installer can briefly remove a binary. Removing an account needs an explicit user action.
  Test: `test/profiles-refresh.test.mjs`.
- **Missing account:** install an agent on the chosen machine, open it in a
  terminal, and sign in. Press “Check agents again” without closing the picker.
  A failed machine check has a separate message and retry button. A search
  without a match does not mean the machine needs an agent installed.
- **Proof:** use a private Helm with a fake agent. Open the help, choose fake,
  send “hello”, and wait for “done.”. Inspect a private screenshot and errors.
  Missing-account recovery also has a named browser test.
- **Packages and platform evidence:** see [ready packages](../ready-packages.md).
- **Tests:** `test/browser/new-chat.test.mjs`, `test/ready-package.test.mjs`.

## Copy from GitHub
- **Rules:** Helm never signs in to GitHub and no GitHub key reaches the
  app; it uses the machine's `gh` login. The repo list is kept in
  `~/.helm/github-repos.json` and fetched again after 10 minutes. The chat
  starts at once; messages wait until the repo is in.
- **Unused clone chat (owner, 2026-10-29):** leaving it keeps it only while
  the clone runs or failed. Once the repo is in, leaving an unused one
  removes it and keeps the folder; going back starts a chat in that folder,
  without a second clone.
- **Prove (driven 2026-10-15):** without `--real` it shows the signed-out
  screen. With `up --real` (owner's list, read only), clone a public repo
  into the scratch folder:
  ```sh
  $V up --real; $V open --desktop; $V click "New chat"; $V key Enter
  $V click "Copy from GitHub"; $V click "Search repos"; $V type "expressjs/express"
  $V wait "ON GITHUB" 20000; $V key Enter
  $V click "Search folders, or type a path"; $V type "/tmp/helm-verify-<you>/work"; $V key Enter
  $V type fake; $V key Enter                     # the chat opens, "cloning n%"
  $V click "Ask anything"; $V type "what is in this repo?"; $V click send   # "1 waiting"
  $V wait "working on it done." 600000
  ```
  A failure: `$V rpc session.start '{"cwd":"/tmp/helm-verify-<you>/work/nope","profileId":"fake","clone":{"repo":"octocat/no-such-repo-xyz"}}'`
  shows "Could not clone …" and "Try again" under "Needs you".
- **Traps:** the clone uses gh's git setting (ssh on the laptop). A gh too
  old for `--json` (2.45 on Ubuntu 24.04) is read from plain `gh auth
  status` words. A restart mid-clone starts the clone again by itself, like a
  cut-off setup command, and first clears the half-made folder this chat
  started. Waiting messages still go. If it cannot start, "Try again" stays.
- **Tests:** `test/github-repos`, `test/clone-chat`.

## Accounts, models, defaults
- **Codex sign-in.** On a machine with Codex installed and signed out, select
  Log in to Codex on the agent step, Home, or in Settings. Select Sign in
  with a device code. Open the OpenAI page on a signed-in device. Approve
  access, return to Helm and select Done. Check that Codex appears without
  a reload. Cancel ends the attempt. Use `codex logout` on the machine to sign out.
  The login belongs to the machine account. Only the device that started
  the request can read its code. Older machines omit the sign-in choices.
- **Prove (driven):** `$V rpc profile.list` lists `fake` and `fake-ask`;
  `$V rpc agent.list` gives CLI details. `$V key Control+Shift+s; $V click
  "Agent defaults"` shows rows for "Devin · fake" and "Devin · fake-ask".
- **Traps:** "Set default" is separate from this chat's model; on a phone
  it shows only on the chosen row. The model list can be up to ten minutes
  old, with no refresh button yet. Without an approved list the picker
  shows only the newest of each line (`modelShelf.ts`); devin's
  "-high-fast" ids fold into one row plus thinking and speed chips.
- **Catalog refresh:** every provider returns the usable list while it
  refreshes, marks that work, and lets open menus receive the completed
  account list. Public fetches include the account rebuilds they start.
  One account never waits for another account's CLI. A failed refresh keeps
  the usable list until the next expiry; a lost follow-up retries. Chat,
  defaults, helpers, brain and task transfer menus use the same flow.
  Open menus check again after ten minutes, including after a failed request.
  Codex first serves its newest valid disk cache, then runs `debug models`
  to refresh the account list. `app-server model/list` is a fallback because
  it can return old bundled rows before online discovery finishes.
  Do not pin `model_catalog_json` in Codex settings: it stops online refresh.
  Claude reads Models.dev and Anthropic's own model page. Models.dev can be
  days late on a launch; the page is not. Each rebuild waits for both lists.
  Prove with a private CLI stub: open Agent defaults with an old list,
  release a held model reply with a new name, and check that the new name
  appears without leaving the page. Check phone and desktop sizes.
- **Tests:** `test/model-shelf`, `test/alias-accounts`, `native-account`, `profiles-refresh`,
  `engines`, `discover-wrapper`, `models`, `models-refresh`, `model-prefs`,
  `model-follow`, `project-settings`, `session-settings`.

## Shared local models

- Serve a model with `helm models serve <model> [--machine <name>|auto]`.
  Helm reads the same GPU figures as `helm machines --load`. Auto uses the
  most free memory on one GPU. If none reports free memory, Helm prefers a
  CPU machine and says so. Ollama reports the memory it uses after loading.
- The serving machine needs Linux, a systemd user manager and an installed
  Ollama binary. Get the owner's approval before you install Ollama. Run
  admin commands with `helm sudo` in a chat on that machine. Helm enables
  its own Ollama user service on loopback and keeps cloud models off.
- Run `helm models list` to see where each model runs, its memory use and
  the OpenAI-compatible address on this machine. Helm uses a private
  `helm forward` connection. The address serves completions and lists the
  shared models. Ollama's management commands stay on the host.
- Use `local-<model>` in the new chat picker, `helm spawn` or
  `helm delegate`. OpenCode takes that name when both clients are
  installed. Use `local-<model>@pi` for Pi in that case. A missing tag and
  `:latest` give the same account name. Client settings belong to Helm
  and stay separate from the owner's CLI logins.
- OpenCode uses manual compaction for small model windows. Its automatic
  compaction can otherwise try to summarize the first prompt.
- `helm models stop <model>` waits for active replies and unloads the
  model. Its download stays on the host. Use `--machine <name>` if more
  than one machine serves the same name. The host must answer to stop it.
- **Private check.** Pair two private Helm copies. Give one copy a fake Ollama
  HTTP service and register a tiny model there. From the other copy, run
  `helm models list` and check its loopback address with `GET /v1/models`.
  Start a chat or delegate through the shared account. Restart Helm and
  check the same address. Stop the model and check that the account leaves
  the picker. Run `test/local-models.test.mjs` for the service tests.

## Dot

Press Ctrl+N or Cmd+N. Select Dot in the machine list.
All machines open the same conversation. The machine with the signed
`dot-task` tool stores the messages. Sending uses `send --id ID -` with
text on standard input. Opening the conversation uses `history --limit N`.
Earlier messages uses `--before ID` to keep the reading position. Imported
messages have an author and timestamp. They never enter the task queue.
The Helm service (`dot-relay.js`) types each message into the real Dot chat
in a signed-in browser, on any machine that is on. It keeps a message until
Dot has it, also through a restart. A tag in the text ties each reply to its
message, so many topics run at once. `helm dot` uses the same service, and a
late reply arrives in the chat that asked. Run `test/dot.test.mjs`.
