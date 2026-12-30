# Sidebar, shelves, search and the brain

On a phone the sidebar is the Home screen. To get there, press `click Back`
until `text` starts with "helm / Search anything".

## Sidebar header
- Open Settings, then Appearance, and select **Sidebar picture**.
  Pick a scene and its lighting. Art keeps the original colours.
  Auto uses the device clock.
  Motion respects the device setting for reduced motion. Plain hides the art.
- **Save on all devices** shares the header, including the selected photo.
  **Reset** restores the original view. Save it to reset all devices.
  Settings shows **Waiting to sync** until Helm confirms the save.
  An offline save applies on reconnect unless another device saved a newer choice.
  A setting imported from an older app never takes priority over a save.
  A photo from before this change stays on its device until you save it.
- **Check:** Choose Alpine, Aurora and Tall. Save and reload. Check the
  picture at phone and desktop widths. Collapse and reopen the sidebar.
  Check that Home, search, Settings and New chat still work.

## Home (computer)
- **Rules (owner, 2026-10-27):** the helm logo top left is the way home. A
  wide screen opens on the first machine once; after that no machine is
  picked by itself. Home has a sketch box, one plain row per machine
  (no cards: chats stay in the sidebar), then the Helm brain row once the brain is set up. The box starts on the machine open
  before Home and has the message box's chips: machine, agent, model,
  thinking, permissions. Enter starts the sketch at once and sends the
  text when the agent is up (`sendWhenReady`). A chip's list drops under the
  box, so the box never moves.
- **Prove (driven 2026-10-27):** `open --desktop`, `$V click Home`, open the
  agent chip, pick `fake-ask`, set permissions to Read only, type, Enter:
  the chat opens with the text and its chip says "read". With `up --real`
  the model and thinking chips list the account's models; start nothing.

## Folded sidebar (computer only)
- **Rules:** the folded rail keeps the inbox: needs you (amber), finished
  (green), working (blue).
- **Prove (driven 2026-10-17):** `open --desktop`, start a fake-ask chat and
  a fake-slow chat, `click "collapse sidebar"`, then
  `eval '[...document.querySelectorAll(".side-rail button")].map(b=>b.ariaLabel)'`.
- **Proof:** "…, needs you" and "…, working" tiles; clicking the amber one
  shows TOOL APPROVAL.

## Home shelves
- **Rules (owner, 2026-10-30): the sidebar is an inbox.** Top to bottom (owner, 2026-10-31: Finished above Running):
  Search, Terminal (phone only), +, Pinned, Needs you, Finished, Running. Settled is
  pinned to the foot of the sidebar, folded at first. No machines and no brain: machines are on Home and in
  search; the brain is on Home once it is set up, and always in Settings and search ("Helm brain").
- **Finished:** a chat that stopped since you last looked (`isUnread`,
  synced through the machine's `seenAt`). The chat you open stays in
  Finished while you read it or prompt it again, and moves to Settled when
  you open something else or go back. A chat that runs and finishes while
  open also lands in Finished until you leave it.
- **Prove Finished (driven 2026-10-30):** two fake chats; go Home; `$V rpc
  session.input '{"id":"<id>","data":"more\r"}'`: the chat shows under
  Finished with a green dot. Click it: it stays there. Click another
  chat: it is under Settled.
- **Pinned (owner, 2026-10-31):** "Pin chat" in any row's ⋯, the chat's own
  ⋯ or the palette, or Ctrl/⌘+Shift+P in the open chat, puts it in Pinned, above every shelf, newest pin on top. A pinned chat
  leaves the other shelves but keeps its status; the waiting box sees it, and
  the folded rail and Ctrl+Tab always show it first. The machine keeps the pin (`pinnedAt`,
  `session.pin`), so it shows on every device. A found CLI chat or a
  terminal pane has no Helm record and cannot be pinned. Pin a helper from
  its chat's menu to show it in the sidebar. It stays linked to its parent.
  Unpin it to return it to the parent's helper list only.
- **Shelf keys (owner, 2026-10-31):** Alt+1, Alt+2, Alt+3 open the top chat
  of Finished, Running, Settled (sidebar order). The folded rail shows the
  pinned chats, then the picked group, in one even column: Needs you and
  Finished (the default and Alt+1), Running alone (Alt+2, owner 2026-11-01),
  or Settled (Alt+3). The open sidebar keeps every shelf. Ctrl+Tab
  and Ctrl+Shift+Tab walk exactly those rows, top to bottom, pins included
  as ordinary rows. The shelf of the open chat decides which rows; a pinned
  chat keeps the last pick. In Finished each chat you leave goes to Settled,
  so going back skips it. These keys open the chat itself, also one that
  needs you, and close the answer box if it is open (owner, 2026-12-25).
  Alt with a digit has no Ctrl/Cmd: the owner asked
  for it by name. Test: `test/browser/chat-cycle`.
- **Instant switch (owner, 2026-11-01):** a chat screen is new on every
  switch. The last 10 chats stay in memory as shown (`useSessionLog` kept
  views, `keptMessages` in SessionView), formatted messages are cached
  (Markdown), and a chat draws its newest 12 turns first, the rest in steps
  after the paint. Measure a switch with real Helm chats, not `up --real`:
  there each visit takes over a found chat under a new ID, which hides all of
  this. Test: `test/browser/offline-cache` (kept view).
- **Rules:** the sidebar shows live and Helm-known chats only, on purpose.
- **Rules (owner, 2026-10-28, idea A):** a Finished or Settled chat is one
  line: the agent logo, the title, and one status (its age, a green dot
  when not opened yet, "Needs you" or "Failed"). A Running chat has the
  title alone on the first line; the second line has the agent logo, folder
  and machine, with the status dot at its right end. The top
  bar shows only the dot while connected. Shelf headers
  have no divider lines.
- **Rules (owner, 2026-10-24):** a CLI opened in a terminal with nothing
  said in it is in neither Running nor Settled. It joins at its first
  message. The machine marks it `blank` until then.
- **Prove (driven 2026-10-24):** launch `helm-native-cli.js claude <fake
  program>` with the copy's `HELM_DIR` and `XDG_RUNTIME_DIR` (no
  `HELM_NATIVE_BYPASS`): no row. Send its `UserPromptSubmit` hook with
  `sendHook`: it shows under Running. Send `Stop`: it moves to Settled.
- **Prove (driven 2026-10-15):** finish one fake chat, then
  `$V click Back; $V text | head -14`: your chat under "Settled" (click
  "Settled" to unfold it) with its age.
- **Traps:** with `up --real`, Settled also holds the owner's real Claude
  chats (they arrive through Claude hooks), including the one running this
  check.
- **Rules:** a machine sends a chat update only when it changes what the
  app holds. Status goes at once; counter-only changes share one update
  per chat per 0.5 s (`session-updates.js`). A field that the machine deletes
  from a chat goes out as null (`CAN_END`), or devices keep its old value.
- **Tests:** `test/browser/sidebar`, `sidebar-shelves`, `offline-cache`; `test/inventory`, `inventory-active`,
  `session-updates`.

## Rename, archive, delete
- **Sees:** each row has a ⋯ button ("actions for <title>") with **Rename
  thread**, **Move…** (another folder, another machine, or send the folder), **Archive
  thread**, **Delete thread**. Delete asks: "Delete
  "<title>"? This ends the agent and permanently removes the thread from
  helm." with **Cancel** / **Delete**. Archived chats fold under
  "ARCHIVED" on the machine screen. The chat's own ⋯ menu ("more") has the
  same items plus "Unarchive thread".
- **Prove (driven):**
  ```sh
  $V click "actions for <title>"; $V click "Rename thread"
  $V key Control+a; $V type "my new name"; $V key Enter
  $V click "actions for my new name"; $V click "Archive thread"
  $V click "actions for <other>"; $V click "Delete thread"; $V click "Delete"
  ```
- **Proof:** the new name; the machine screen shows "ARCHIVED 1"; the
  deleted chat is gone. Only do this to chats you made.
- **Delete key (owner, 2026-10-26):** Delete asks to delete the open chat,
  or the sidebar row that has focus; only Enter (or the button) says yes.
  A second Delete never says yes (owner, 2026-10-27: a double press lost
  two chats). It never takes a key you type: only outside a text box or in an empty
  message box, and never in a terminal (`deleteKey`, chatKeys.ts). Prove
  (driven 2026-10-26): open a chat, empty its box, `$V key Delete`; the
  question names that chat; `$V key Delete` again and it stays; `$V key
  Enter` and it is gone.
- **Tests:** `test/browser/ui`; `test/delete-stays-deleted`, `slash-title`.

## Continue in a new chat
- **Prove (driven):** on a finished chat in a folder,
  `$V click "actions for <title>"; $V click "Continue in a new chat"; $V click "fake"`.
- **Proof:** a new chat in the same folder, its box holding
  "Run `helm pickup <id>` first."; a working chat's ⋯ does not offer it.

## Search, palette, machine screen
- **Prove (driven):** `$V key Control+k; $V text | tail -15; $V key Escape`
  lists actions; `$V key Control+Slash` shows "IN THE NEW-CHAT BOX", "IN A
  CHAT". Search for the machine name and pick it to open the machine screen.
- **Said in chats (driven 2026-10-18):** words typed in the box (two or more
  letters) are looked for inside every online machine's chats once typing
  pauses. Prove: send "the pelican flies at dawn" in a fake chat, wait
  "done.", `$V click "Search anything"; $V type pelican; $V wait "SAID IN CHATS"` (the group label is drawn in capitals):
  the chat's row shows "You: the pelican flies at dawn"; Enter opens it.
  A chat whose title already matched is not repeated. From a terminal,
  `$H search pelican` prints the same chat with the sentence. Each machine
  answers from `~/.helm/search-index.json` (`search-index.js`); the first
  search after an install reads every chat log once.
- **Traps:** the agent's reply is indexed when it finishes, not while it
  streams. Helpers, the brain and terminals are never found.
- **Traps:** a sleeping machine's screen is empty, not its last list.
- **Landing (2026-12-30):** a result opens the chat at its message (`seq`) and
  marks the words for 4 s. A message far above the loaded page is read with
  only the part around it (`reveal` in `useSessionLog.ts`); that part joins
  the newest messages when the reader scrolls down to them. The index keeps
  the start of the last 400 messages of a chat; **Find in chat**
  (Ctrl/Cmd+F, ⋯, Ctrl/Cmd+K) reads the whole log (`chat-find.js`). F3 stays
  the browser's own find. For a machine that is away, or one with an older
  Helm, only the messages on this device are searched, and the bar says so.
- **Actions of the open chat:** the ⋯ menu and Ctrl/Cmd+K show one list
  (`chatCommands.ts`). Add a chat action there, not in the menu.
- **Tests:** `test/browser/ui`, `global-keys`, `sidebar`, `palette-search`;
  `test/machine-kind`, `search-index`.

## Helm brain
- **Reach:** "Helm brain" in Settings or in search. Set up, it also has a row
  under the machines on Home.
- **Not yet driven;** starting it with a real account costs money. In the
  copy its Settings row says "Not set up".
- **Traps:** it asks permission for every Helm command, reads included. It
  stays on the VM and never moves to a laptop. Deleting it drops what it
  learned.
- **Tests:** `test/brain`, `network-brain`.
