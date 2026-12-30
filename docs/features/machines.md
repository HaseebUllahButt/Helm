# Machines, devices and moving work

Each private copy starts with one machine ("verify-<you>"). Pair two private
copies only with each other to test work between machines. For automatic task
returns, keep each private `HELM_DIR` inside its private `HOME`. The default
verify-helm folders are siblings, so a custom private daemon needs a containing
home. Return materialization refuses folders outside that home. Never use the
owner's home or network to bypass this check.

## Machines and devices
- Open a machine from search or Settings → Dashboard. On a computer, you can also use Home.
- **Prove (driven 2026-10-15):** `$V click "Search anything"; $V type
  verify-<you>; $V key Enter` opens its screen. `$V key
  Control+Shift+s; $V click "Devices & pairing"; $V text` shows "Linux
  Chrome · this device · online now".
- **Transport:** remote access requires HTTPS. HTTP works only on loopback.
  Local network finding is on: machines on one Wi-Fi find each other on
  UDP 8787 and set up the direct link without waiting for the hub. Packets
  are encrypted and signed; no hub address is announced. Turn it off with
  `"lanDiscovery": false` in `config.json` or `HELM_LAN_DISCOVERY=0`. Test
  copies stay quiet unless `HELM_LAN_DISCOVERY=1`. `helm status` shows
  "local network finding" and the machines it heard.
  ufw drops these packets by default, and the only symptom is a slow route
  through the hub. Helm opens UDP 8787 and 44301–44332 in ufw for this
  machine's private range only: at start with `sudo -n`, and with a password
  prompt in `helm network-repair`. `helm status` warns while a rule is
  missing. Other firewalls are left alone.
  A desktop join opens the browser unless the command has `--no-open`.
  The machine requests a single-use browser ticket from its authenticated
  home. The ticket lasts one minute and travels in the URL fragment.
  This keeps the public web address when the browser blocks local access.
  Older homes and offline computers use the local page. Test both paths
  with `test/onboarding` and `test/browser/onboarding`.
  A paired browser can save a passkey in Settings → Devices on its HTTPS home.
  If site data is lost, **Sign in with a passkey** binds a fresh browser key
  to the same device. Each home stores its own registrations. Removing the
  device blocks recovery even if another home still has the registration.
  Test with `test/browser/onboarding`.
  Its credential still carries a seven-day expiry, because older Helm refuses
  one without it; newer Helm ignores the expiry.
  Old credentials stop working after the security update. A browser pairs
  with a private device key. Remote requests prove that key for one machine,
  challenge and request. Direct offers prove it for the target and connection.
  Removing the credential's signer also closes existing direct connections.
  A machine connects only to a hub that signs as the owner of the address
  it dialled. A machine that joined through an older Helm has no inviter
  receipt. Machines that have not seen it yet refuse it: make a new join
  command. The machine that removes an inviter signs new receipts for the
  machines it invited (`admissions` in the roster, outside the fingerprint).
- **Signing out** deletes the saved chats, the speech key and the unsent
  messages from this browser, after a warning that counts the messages. When
  a machine refuses the device (removed, or its key is lost), the chats and
  the speech key go too. Unsent messages stay: nobody was asked, and they
  exist only there. Test: `test/browser/offline-cache`.
- **Traps:** never press "Make join command" or remove devices on the real
  network to test. Removing a device signs it out everywhere. Join links
  expire in minutes. Public machines need inbound UDP 44301–44332 in both
  cloud and host firewalls for direct links. Native peers share these ports;
  `config.json` can override them with `directPorts: {begin, end}`. The end
  must be greater than the beginning. Private tests must match their own
  firewall rules and never change the owner's network.
- **Tests:** `test/machine-kind`, `device-presence`, `roster-watch`,
  `gossip`, `lan-discovery`, `network-monitor`, `hub-mesh`, `frame-lanes`, `direct-mesh`, `auth`, `local-login`,
  `hub-authz`, `roster-trust`, `security-transport`, `security-routes`; `test/browser/hub-auth`.

## Wake an offline machine

- Open Settings → Dashboard or use Home on a computer.
  **Wake** appears next to an offline machine when Helm can see
  an online sender on its last wired network.
- Run `helm wake <machine>` to send a signal. Add `--wait <minutes>`
  to wait for the machine to connect. Add `--wake` to `exec`, `spawn`,
  `delegate --machine` or `dispatch` to wait up to five minutes before
  starting the job. Press Ctrl+C to stop waiting.
- Run current Helm on both Linux machines. Connect the target by
  Ethernet and start Helm there before putting it to sleep. Keep one
  machine online on the same IPv4 network and router. The sender can use
  Wi-Fi if its access point passes broadcasts to the wired network.
  Run `helm doctor` on the target to check the card and see how to enable wake.
- Machines share signed wake details with current hubs. A target's
  last wired network stays available across a restart. Helm checks the
  sender's current network before it sends the signal.
- Keep test packets inside a private network namespace. Give
  two fake targets the same IP range and different router addresses. Confirm
  that Wake appears for only the matching target, then capture its packet.
  Attach the matching target after the packet and check that `exec --wake`
  runs its command after the target connects.
- See `test/wake-state`, `test/wake-machine` and `test/wake-cli`.

## Remote screens
- **What:** the owner sees and uses another machine's real desktop in its own
  Helm app window. The engine is screen-relay's (`native/screen`, see its
  README). Decided 2026-11-19: this is for the owner only. Agents keep
  `helm browser` and never open a screen.
- **Reach:** Ctrl/Cmd+Shift+R in Helm (a machine menu), search "Open a
  screen" or "Screen of <machine>", or the screen button on a machine's
  page. `helm screen [status | stop]` shows or stops this machine's own.
- **Rules:** only an owner device may call `screen.*` on another machine,
  and only an owner device may press Set up (admin rights with no card).
  Each start makes a new 64-character key; the viewer link carries it in
  the fragment, so other local pages cannot use the engine. The window
  opens only from a page on a loopback address (the Helm app on a
  computer), because the forward listens on that computer's 127.0.0.1.
  A phone gets a note instead.
- **Keys:** the window works like a virtual machine's window. It opens
  full screen with control on and the keyboard locked, so Super keys and
  the browser's own keys (Ctrl+W) reach the other machine. No click first:
  screens open in their own browser profile (`~/.helm/screen-window`,
  `seedScreenProfile` in desktop.js) that allows 127.0.0.1 pages automatic
  fullscreen and keyboard lock. Brave hides keyboard lock behind its Shields
  (`navigator.keyboard.lock` is missing); its `brave_webcompat_keyboard`
  setting brings it back (tested 2026-11-23, Brave 1.99). A browser that
  asks for a click can take the lock at the first click or key press. The
  window asks again on focus and if fullscreen ends on its own. Select
  **Send all keys** to retry if the browser blocks the request. Select the
  toolbar's fullscreen button to leave fullscreen and use Super keys here.
- **Give keys back:** Super+Ctrl+Esc releases the lock where the browser
  gets the shortcut. On niri, that shortcut belongs to the desktop. Press
  it again or go to another window and back to send Super keys again.
- **Protect Super+Q on niri:** replace the `Mod+Q` close binding with
  `Mod+Q { spawn "/home/<you>/.helm/bin/helm-close-window"; }` (Helm
  writes that link with the `helm` shim).
  It is a shell script, because the `helm` command needs most of a second
  to start; `helm screen close-window` runs the same script. A full-screen
  screen window stays open: the guard types Super+Q into it with `wtype`, so
  the key reaches the other machine. niri skips its binds for `wtype` keys,
  so the guard cannot start itself again. This also works for a binding with
  `allow-inhibiting=false` (kept on Laptop so games close). `wtype` puts its
  key on the Escape key position, so the viewer reads that key's letter.
  A screen window that is not full screen closes, like any window.
  The guard finds full screen when the window size equals the display size.
  The guard uses the focused window's process to identify
  the screen profile. It leaves the window open if it cannot read that
  process.
- **Desktop shortcuts on Wayland:** niri never runs its own binds for keys
  from a Wayland virtual keyboard (tested 2026-11-19: `wtype` Super+Esc did
  not open the overview). So the engine presses keys through a kernel
  keyboard (/dev/uinput, Helm's edit in `input.cpp`) and keeps the virtual
  keyboard for typed text. Set up writes a `uaccess` udev rule
  (`70-helm-screen.rules`) so the signed-in person may use it. Until then a
  Wayland screen asks for Set up; "Open without shortcuts" skips it.
- **Speed:** a screen forward uses the direct channel when it is faster
  (`helm status`, or spins.md under Route). A hub adds both legs of the
  network path. A lost packet can hold later pictures until it arrives.
  The engine writes to a loopback socket, so its TCP timings cover only
  that socket. `--behind-tls-proxy` makes the engine pace the stream from
  the viewer's acknowledgements. On a long path it measures the line's speed
  and tells a lost packet (no replies for a moment) from a full line (late
  replies): only a full line lowers the quality. A slow, long path also gets
  a tighter video mode, which costs more CPU. The viewer draws as soon as it can and
  keeps one decoded picture while it waits to draw again. To find a slow
  path, compare the engine's write time with the viewer's receive time.
- **Linux only** for now: X11, or Wayland on niri, sway or Hyprland. GNOME
  and KDE on Wayland lack the screen copy the engine uses.
- **Not this computer:** the menu, search and the machine page leave out
  the computer that runs the window: its screen would only show itself.
  With no other machine online the menu says so.
- **Menu asks first:** on open, the menu calls `screen.status { quick }` on
  each machine (no package check). Machines that can show a screen come
  first. The rest are grey with the reason: no desktop open, desktop not
  supported, not Linux, older Helm, offline. Picking one says what to do
  instead (sign in to a desktop there, or Ctrl+Shift+T for its terminal).
  An answer that takes over 8 s counts as "can open".
- **Stops:** the engine stops 1 minute after the last viewer goes, with
  the forwards that carry it.
- **Prove (driven 2026-11-23):** `$V open --desktop; $V key
  Control+Shift+KeyR` shows "Open a screen" and "No other machine is
  online". The copy has one machine, so to see the Set up box, let the
  picker list this machine for a moment (App.tsx screenPicker filter): it
  shows "Turn on shortcuts for …" with stacked buttons. Never press it in a
  copy: it changes the real machine. The live picture needs two real
  machines.
- **Tests:** `test/screen.test.mjs`. Drive keyboard lock and focus changes
  in a visible browser on a private Wayland compositor.

## Check installation and connections
- Open Settings → **Connection**. The check starts by itself. Each answering machine reports
  its paths to the others. A failed read identifies the device-to-machine step.
  A route proves a path is present, not that a chat or agent can run.
- Open **Recent changes** for observations from each machine. The
  last 100 changes survive restarts. Samples run every 15 seconds and on checks;
  short failures between samples may be absent. Last seen means a route was
  observed, not that a message was delivered.
- Select **Save support report** to download fixed fields with generated
  machine names. Reports omit addresses, keys, raw errors and chat data.
- Run `helm doctor` on the affected machine. Use `--json` for a support report.
  It reads status only. It never starts a service or changes settings.
- Network checks ignore container links, link-local addresses and Tailscale
  address changes. Physical addresses, default routes, VPN rules and DNS still
  trigger a check. Keep working hub and direct routes while probes run.
  A failed path can use a backup. A faster measured path can replace it.
- The live connection check stays on loopback. A healthy remote home must not
  hide a failed local service. A home health reply proves only its web response.
- Reports omit addresses, keys, account data, and raw errors. A route count
  does not prove a missing machine is asleep. Check that machine separately.
- **Tests:** `test/doctor`, `connection-history`, `connection-report`.

## Send a project or a task to another machine
- **Prove (driven 2026-10-21):** use two private Helm copies, each with its
  own home and sockets, paired only with each other. Open the source machine,
  choose **Send a project**, choose a folder, then **Send to** the target.
  Slow the test sender to observe progress, choose **Cancel send**, then
  **Retry**. Check the received files after **Sent** appears.
- **Proof:** a 36 MB file resumed with the same job and destination. Its
  SHA-256 matched, an executable kept mode 0751, and its symlink survived.
  Interrupted-job and signed-receipt recovery are also covered by the tests.
- **Traps:** current Send streams files without the old snapshot size or
  file-count caps. It keeps source files. Sending again keeps files created
  on the target, and stops before it replaces work done there: files changed
  since the last send (by their change time, `send-changes.js`) and commits
  the source lacks. The owner then chooses a new folder or replaces the work.
  A target with an older Helm cannot answer, so the owner chooses there too.
  A source with an older Helm does not ask, and still replaces. Send task
  uses a new folder unless one is named. Send and Send task leave working .env files here unless
  you select them or add --include-env. Git history may contain old copies.
  Folder copies skip private paths such as .ssh, .helm and .npmrc.
  Helm checks common settings files up to 1 MB for likely passwords and
  keys. This check cannot find every secret.
  Older targets show a compatibility message: their copy has no atomic
  publication or signed completion receipt. A lost start reply needs **Check
  status**, not another send. A stopped send's **Retry** uses its original
  destination, or a new one if you choose it. Git history travels with current Send; dependencies and caches
  stay behind. It does not use GitHub; a new agent rebuilds dependencies.
  Task sends save their request number and content before sending. Reopening
  Send keeps that request until its confirmed result is dismissed. Source
  machines resume saved copies after restart. If the owner resumed work in
  the source chat, copying waits for that reply to finish. After an attempted
  delivery, automatic recovery only checks receipts; the hub delivers queued
  work. Only an owner retry can restart a failed target prompt. A known target
  refusal waits for that retry. Unconfirmed delivery must never become a new
  task number.
- **Tests:** `test/transfers`, `task-transfer`, `transfer-cli`,
  `transfer-check`, `transfer-activity`, `code-transfer`, `handoffs`,
  `send-engine`, `send-recovery`, `task-send`; `test/browser/transfers`, `send-v2`.

## Move a chat to another machine
- **Reach:** ⋯ on a sidebar row or in the chat → **Move…** → **Another machine**.
  Claude and Codex chats only; not helpers, terminal chats, a working reply or
  a chat that waits for a helper (its result would reach neither copy).
- **Rules:** the move copies the folder, then the CLI's own conversation
  file with a new id and the new folder path (`chat-move.js`). Only `cwd`,
  `*roots` and the id change: Claude signs its thinking, so message text
  stays byte for byte. The target opens it as a saved chat ("Moved from
  …"); the next message resumes it with full memory. The old copy is
  archived, shows "Moved to …" and refuses messages. Both copies are kept
  when left unused (`discardEmpty`). Each step is saved; a restart
  continues it, and **Try again** resends what changed. Newer work in the
  folder there stops the move until the owner replaces it or names another folder.
- **Prove (driven 2026-10-30):** pair two private copies (join code from
  `helm add pc` against the first copy's address), give both a `claude`
  account whose `auth status` says logged in, write a Claude transcript into
  the first copy's home and open it with `rpc session.resume`. Move it from
  the row ⋯; "Open chat on …" shows its messages and "Moved from". A real
  Claude resumed a moved conversation in a new folder and still knew a word
  from before the move.
- **Usage:** both machines hold the old replies, and the first one counts
  them. The target saves the size of the copied part in `moved-chats.json`
  and counts only what follows it.
- **Traps:** both copies are hidden Send jobs (`internal`), so no "View …
  on …" notice appears. The receiver checks rsync's options per job
  (`copy-arguments.js`); a new Send flag needs a line there.
- **Tests:** `test/chat-move`, `session-driver`, `copy-arguments`,
  `send-engine`.

## `helm exec` and `helm copy`
- **Prove:** start a command with `$V rpc exec.start` using a 32-digit hex
  id. Read its output with `exec.read`, restart the private daemon, then
  read the same id again. A running command and its output must survive.
- **Traps:** if exec says the command may have started, never rerun it;
  read it with `exec-status`. A detached supervisor saves its output and
  result across daemon restarts. Output keeps only the last 256 KB for an
  hour. The exit details and reserved ID remain after the output expires.
  `helm copy` needs rsync 3.2.3+ on both ends (`rsync.js` finds the Homebrew one
  on a Mac); a break resumes on rerun.
  With protected arguments, rsync receives its folder and options inside
  the byte stream. Check those before passing them to rsync, and bind the
  folder to the signed request. A Send must also match its approved stage.
  Plain copy still permits the sender to choose an absolute destination;
  this check is not a general file sandbox. Unsupported options fail with
  no retry, so a newer rsync needs a reviewed allowlist change.
- **Tests:** `test/execution`, `execution-rpc`, `copy`,
  `copy-transport`, `copy-arguments`, `copy-binary`, `bulk-transfer`.

## Tools: `helm tools`
- **Reach:** `helm tools find|add|list|show|run|remove`, and **Settings >
  Tools** (also in the palette). The app lists and removes; adding is
  only through the command, on the machine that has the program.
- **Rules:** each machine keeps its own tools in `~/.helm/tools.json`.
  `find` searches Helm commands and saved descriptions. It never searches
  private command arguments. `list` shows saved tools. Both ask every
  machine unless you give `--machine`. Helm keeps the last answers in
  `tools-seen.json`. Offline results show the last known tools.
  With `run --machine <name> --wake`, Helm wakes the machine first and
  reads the current command from it. Never run a cached command.
  Helm passes all options after the tool name to the tool, including
  `--help`. Use `show` to inspect a command without running it. A tool on this
  machine runs like `helm run` (this shell's settings, live input). On
  another machine it runs like `helm exec`: the caller reads all piped
  input first (1 MB, sent with `exec.start` as `stdin`). An older Helm
  drops that input, and the caller says so.
- **Prove:** with the private copy, `$H tools add hi --description "Say hi."
  -- echo hi`, then `$H tools run hi there` prints `hi there`. Open Settings >
  Tools at phone and computer sizes, open the tool, press Remove, and see the notice with
  the add command to undo it.
- **Tests:** `test/tools`, `test/execution`.

## Saved CLI conversations and Take over
- **Rules:** a saved Claude, Codex, OpenCode or Pi conversation opens with
  its messages; opening alone starts no agent, and the next message resumes
  it. Take over waits for the current step. A terminal in the same folder
  must not hide the saved conversation. OpenCode 2's shared service reports
  busy chat IDs directly. Its saved tabs count as open only while a terminal
  in their folder is alive. Its process must never be stopped to take over
  one chat. Those chats can continue here after their current step finishes.
- **Prove:** `test/helpers/external-fixtures.mjs` puts outside histories in
  the copy's home and adds their profiles. Open each from the machine
  screen, check the answer and tray, reload and check again. Check that
  Load older chats reaches past the first page and search finds older rows.
  Taking over a live CLI still needs a real one.
- **Traps:** keep the fixture's working folder outside `/tmp` (histories
  there are hidden).
- **Tests:** `test/takeover`, `native-cli`, `native-launchers`,
  `native-claude-chat`, `external-open`.
