# Approvals, questions and alerts

Pick **fake-ask** in New chat: every message asks to run `echo hi` first.

## Tool approval card
- **Prove (driven 2026-10-15):**
  ```sh
  $V click "Ask anything"; $V type "please ask"; $V click send
  $V wait "Command approval"; $V click Approve; $V wait "done."
  ```
  Decline: send again, `$V wait "Command approval"; $V click Decline`.
- **Proof:** Approve: the card goes and the reply shows. Decline: the turn
  says "stopped".
- **Traps:** "Always allow" is remembered by the agent, not by Helm, and the
  fake agent asks every time, so it cannot prove it.
- **Notes:** Approve can run the step before the agent reads the note.
  Decline to request a change. Helm sends the note as the next owner message
  when the agent cannot take text with its answer. Claude decline already takes the note.
- **Tests:** `test/browser/composer-card`, `child-requests`;
  `test/local-answer`, `driver-acp`, `driver-claude`, `driver-codex`.

## Admin commands (`helm sudo`)
- **Rule (owner, 2026-11-15):** an agent runs `helm sudo -- <command>`; it
  never runs sudo itself and never sees the password. The owner saves the
  admin password once per machine (Settings → the machine → Admin
  password, or `helm sudo password` there). Each request still shows a
  card: Allow once, Allow for 15 min, Deny. "Allow for 15 min" lets that
  one chat run more admin commands with no card; a small "as admin" step
  shows each one. `helm sudo status | stop` and Settings show and end it.
  A deny note goes back in `helm sudo`'s output, not as a chat message.
  Only this machine's own `helm` and the owner's devices may call
  `sudo.*` or answer the card; another machine is refused. v1 runs on the
  chat's own machine.
- **Rule (owner, 2026-11-16):** with no password saved, the card asks for
  it ("agent should ask if not there"). The card saves it with
  `sudo.setup` (sudo checks it first), then answers. The answer never
  carries the password: answers are kept on disk (browser storage and
  `~/.helm/action-delivery`) until they arrive. Allow with no saved
  password is refused and keeps the card open; Deny still works. The
  waiting box shows the password field only after you open it.
- **Trap (2026-11-16):** the first version kept "Add a note" on this card.
  The owner typed the password there and pressed Deny, and the note went to
  the agent in plain text. Now the card has no note box, the app sends no
  note, and the server drops a note on a card that asks for the password.
  Test: `test/browser/composer-card` ("a helm sudo card").
- **Proof (driven 2026-11-15):** put a fake `sudo` first on PATH, then
  `PATH=<fake>:$PATH $V up`. Never run real sudo with a real password.
  Save the password in Settings (a wrong one says "This password is
  wrong"). Start a fake-slow chat, then run
  `HELM_SESSION_ID=<chat> $H sudo --reason "Install" -- 'echo hi'`: the
  card and the waiting box show "Run as admin"; Allow once prints `hi`.
  Restart the copy while the card waits: the card comes back with the same
  id and `helm sudo` keeps waiting. Ctrl+C closes the card (exit 130).
  Kill `helm sudo` and allow the card: Helm runs nothing and says so in the chat.
- **Traps:** an agent runs as the same user as Helm. The AES-256-GCM seal
  (`~/.helm/sudo/`, 0600, left out of backups) and the rule keep the
  password out of sight, but they are not a wall against a hostile agent:
  it can read the key file, or call `helm sudo stop`. 15-minute allows live
  in memory, so a restart ends them. A command that ran when Helm restarted
  is never run again: `helm sudo` says its output is lost. sudo passes a
  signal only to the shell it started, and that shell then runs its next
  step; so a stop goes to the whole process group, through sudo. The fake sudo
  runs the command as you, not as root.
- **Tests:** `test/sudo`, `sudo-cli`.

## Codex reviews
- **Rule:** Select **Codex reviews** for one chat. Keep the existing defaults
  for new chats and helpers. Use the same project limits as **Ask before acting**.
- **Proof:** In a private copy, use a fake Codex account that emits
  `item/autoApprovalReview/started` and `item/autoApprovalReview/completed`.
  Select the mode, send a message, and open the steps. Check **Codex approved**.
  A denied step shows its reason and **Allow anyway**. Press it and check that
  `thread/approveGuardianDeniedAction` receives the same action and chat ID.
- **Trap:** **Allow anyway** permits one retry. It does not mean the action ran.
  A denial is already final for that attempt, so its card must not stop a live turn.
- **Tests:** `test/driver-codex`, `native-codex`, `modes`, `session-settings`,
  `events`.

## Questions
- **Keys:** Ctrl/⌘+Alt+1 through 9 choose an answer. Ordinary digits remain
  text, including in an empty composer. AltGraph remains a typing key.
- **Taps:** ignore a tap for 0.4 s after new answers appear, here and in
  the waiting box. It was meant for what was there before. Keys pass.
- **Answers:** keep the selected answers as a list for Codex. Keep the
  joined text for older agents. A comma inside one answer never creates
  another answer in updated Codex copies.
- To check the card alone, run `test/browser/composer-card`
  with `HELM_TEST_SCREENSHOT_DIR` set. Several questions are sent only when
  all are answered.
- **Traps:** Codex deny and question paths were built from its docs and are
  not yet seen live.
- **Tests:** `test/driver-claude`, `driver-codex`, `native-claude-chat`.

## "Needs you" on Home
- Keep the actual question or failure in a compact row on Home, in the
  sidebar, in Pinned and on each machine. Use the same waiting box for
  all actions. Opening a chat stays optional.
- A helper can run on another machine. Use its machine, chat and request
  together. If only a team count is available, show the helper review.
- Retry repeats a refused request. Resume continues a saved task. Check
  status only reads the receipt. An older machine must never interpret
  a check as a request to send again.
- **Helper failures (owner, 2026-11-11):** a failed helper asks for the owner
  only while no agent has its result. Once Helm told the parent agent, or
  the agent read it, the agent handles it; the card in the chat still shows it.
- **Signed-out account:** the card has **Sign in**, in the chat and in the
  waiting box. It opens the agent's own sign-in in a terminal chat. When it
  ends well, every chat that stopped for this account goes on by itself,
  also after a restart (`Sessions.signIn`).
- **Machine away:** the open box says "Connecting to <machine>…" for 15 s, then
  "<machine> is offline." Its content stays, but cannot be used until then.
- **Dismiss error:** Use the chat's ⋯ menu, the waiting box or the × on
  the error in the chat. This clears that error on all devices. It leaves
  waiting messages and automatic retries alone. Use **Show error** in the
  chat to see the details or retry. New errors, questions and approvals
  still appear.
- **Prove (driven 2026-10-28):** start two fake-ask chats with
  `$V rpc session.start` and `session.input`, then
  `$V click "<title>"` in the sidebar: the box opens with "2 of 2".
- **Tests:** `test/browser/sidebar`, `sidebar-shelves`.

## The waiting box
- **Rules (owner, 2026-10-28):** every waiting chat except the open one is
  in one black box at the top centre (`WaitingIsland.tsx`). It has a row of
  its own above the page, so it never covers a chat's name or buttons. Closed it is a
  pill: the first chat and "+n". A chat that starts waiting opens it for
  12 s without a dimmed screen and without keys. Opened by a click, it dims
  the screen and takes keys: Ctrl+Enter says yes, Ctrl+1..9 or
  Ctrl+Alt+1..9 answers, Esc closes. A command, plan or tool is answered
  there. Text, choices, grouped questions, changes and phone requests
  use the same cards as the chat. A new alert cannot replace an open
  question. Check the exact request again before sending. After an answer the next chat comes in.
  Titles lead (a press opens the chat), scrubbed of links and paths. A system notice may carry a
  question or the first line of a finished reply, never a command, address
  or path.
- **Prove (driven 2026-10-28):** with two fake-ask chats waiting, click a
  sidebar row, `$V key Control+Enter`, `$V wait Allowed`: the other chat
  slides in; `$V click "Allow once"` and the box goes.
- The fake Claude CLI can play `test/fixtures/claude/question.ndjson`.
  The hidden browser blocks system notices.
- **Traps:** a tap can be lost while the app shows its sign-in screen.
- **Tests:** `test/notify`, `desktop-notify`, `notification-route`, `push`;
  `test/browser/waiting-island`, `git-notifications`.
