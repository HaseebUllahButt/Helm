# Settings, usage, limits, dashboard, updates and connectors

## Settings and appearance
- **Reach:** Ctrl/⌘+Shift+S from anywhere except a terminal.
- **Layout (owner, 2026-12-30: "there's too much small text there"):** main
  text 15.5px, second text 14.5px, and nothing below 13px. A row is a name
  and its value. An explanation goes behind the "?" of its row. New rows use
  `SettingsParts.tsx`; styles are in `settings.css`, under `.set`.
- **Search:** `settingsIndex.ts` lists every setting, for the search box in
  Settings and for the palette. A new row needs a line there, or nobody
  finds it. A result opens the page and marks the row.
- **Wide windows (1160px and more):** the list stays on the left. One page
  replaces another there, so Back leaves Settings at once.
- **Prove (driven 2026-10-15):** `$V key Control+Shift+s; $V text`; for a
  sub-screen `$V click "<name>"`, then `$V click Back`. Theme: `$V click Appearance; $V click
  Dark; $V eval "document.documentElement.dataset.theme"` gives `"dark"`;
  `$V click Auto` after.
- **Themes (owner, 2026-11-24):** Auto, Dark, Light and Tokyo Night. Navy
  was dropped: a device that saved Navy opens in Tokyo Night. Also in
  search ("Theme:"). The owner tried and rejected a second "New" look
  (Omarchy tiles, then Apple polish); do not bring one back unasked.
- **Agent steps (owner, 2026-12-30):** a chat shows only its words by default.
  Commands and thinking stay hidden. A helper is one short line with its name
  and state, never its instructions (owner: "just the snakes i like"). "Worked
  for" opens the steps of one reply, and Agent steps in Appearance shows
  them all. What needs the owner always shows. Each device has its own choice.
- **Traps:** keep the manifest address and app identity stable. The build
  updates icon addresses from the official artwork. The app loads the new
  page after an update, and the icon comes with it. Android decides when
  to apply it to the home screen.
  Optional screens load when opened. A failed app file leaves Back and
  Reload Helm in the current pane. Use Reload Helm, then reopen the screen;
  browsers can keep a failed import until the page reloads.
- **Prove a failed file (driven 2026-10-23):** block the preferences app file
  in the private browser, open Your preferences, use Back, then Reload Helm.
  Reopen Your preferences after the reload; the editor appears.
- **Tests:** `test/browser/global-keys`, `ui`.

## Your preferences and the keeper
- **Reach:** Settings → Your preferences.
- **Prove (driven 2026-10-18):** edit the box, Save; the line under it says
  "Changed just now by you". A new chat's brief ends with `[Helm owner: …]`
  (`grep "Helm owner" <copy>/helm/events/*.jsonl`). Keeper: write a rule in a
  fake chat ("Never delete my files without asking, I keep telling you"),
  then `up --real`, `rpc profile.list '{"refresh":true}'` and Run now: the
  list gains a line and "Last changes" shows it. With only
  fake accounts Run now says no account has a small model.
- **Two devices (driven 2026-12-25):** type a line and do not save. Save another
  list with `$V rpc owner.set '{"lines":[…]}'`. Then press Save: both changes
  stay, and a note says so. The same holds for hidden agents, starred models
  and Agent defaults.
- **Rule:** a screen that saves a whole list or form also sends `base`, the
  values that it showed. The machine then saves only what the owner changed.
  An older app sends no `base`; its whole list replaces the saved one.
- **Traps:** the copy reads the web build only at `up`; rebuild, then
  `down`/`up`. The keeper runs on one machine (the vm, else the oldest).
- **Tests:** `test/owner-preferences`, `owner-sync`.

## Usage
- **Order (owner, 2026-12-30):** limits first (what is left, and when it
  comes back), then spending with one number and one chart. Red marks only
  the limit that stops the account. An account at 0% says when it works again.
- **Which accounts show (owner's 17, 2026-12-30):** those that worked in the
  last 7 days, most used first, in whole rows; 4 on a phone. One that is in
  use and is out, or soon will be, always shows. The rest wait behind "Show
  all". The last week's cost stays on the device (`helm.limits.week`), so
  cards do not change places while the screen loads.
- **One account, two machines:** machines name the account when they can.
  Antigravity names it only in its sign-in file; a login in the system keyring
  has no name. Then two machines' readings are one account when a limit in
  use ends at the same moment. An unused limit proves nothing: its reset
  moves with each reading, for every account alike.
- **Work:** tool calls, failed tools and the time to first words, from
  `usage.work`. Each machine reads its own history and keeps the counts of
  each hour in `usage-work.json`, so a view reads only new lines. That file
  is a copy: delete it and Helm makes it again. The part does not show without
  history, and offline machines are not in it.
- **Prove:** Use `$V key Control+Shift+4`. Select cost, tokens and turns.
  Check that the chart and the sorted list change together. Select a model
  to see its history. Compare the totals with `$V rpc usage.report` for
  the same machine, dates and time zone. Check widths of 390, 960 and 1280.
  Usage and Dashboard share account rows. Check both screens.
  Today has no chart. All shows weekly totals after 62 days. One line at the
  end names the machines that did not report.
- **Antigravity:** Helm reads the chat files of `agy` and the ACP agent, also
  in `~/.config/google-cli-profiles/*`. Linked folders count once.
- **Logos:** a model shows its maker's logo (`makerMarks.ts`), or the logo of
  the tool that ran it when no maker is known.
- **Traps:** A model without a rate shows **No price**, and Usage counts those
  models under the chart. Use Add price to fill the rate. The browser saves these rates and sends them with each report request.
  Machines and hubs use them only for models with no known price.
  Pi and OMP can report a price of zero. Keep that price.
  Costs use pay-per-use rates before plan allowances. Devin data can be five
  minutes late. With `up --real` the screen shows the owner's usage.
- **Local history:** `helm usage` reads this machine's saved records without
  refreshing accounts. It uses local dates. It counts measured Claude and
  Codex calls, including archived and compressed rollouts. Other engines
  contribute Helm events only. This differs from the screen, which also
  includes estimates and other engines' bills. Aliases share a home.
  Prices use the list rate at import for the call date. Missing prices stay
  unknown. Reasoning is part of output. Hour writes are part of cache writes.
  Tool totals sum individual durations. Turn records count overlaps once.
- **Storage:** `helm usage --path` shows the private history folder. Monthly
  JSON lines use UTC milliseconds. Older months use gzip. Count a Claude
  `growth` row as extra units for its original call. Never count another call.
  Helm saves rows before source positions. Keep history separate from the
  replaceable screen index. Never sync it or send copies to the hub.
  Copies under `logs` contain private chat text. Helm checks hourly, after
  five quiet minutes, starting 14 days before Claude cleanup. It reads
  cleanupPeriodDays from the home settings or uses 30 days. Codex compresses
  transcripts after seven days. It has no known age for deletion, so the
  reader uses those files in place. Below 10% free space, copies pause.
- **Tests:** `test/browser/usage`; `test/usage-history`, `test/usage`, `usage-sync`,
  `usage-estimates`, `cost-accounting`, `devin-usage`.

## Dashboard and the limit balancer
- **Reach:** Ctrl/⌘+Shift+D, the palette ("Dashboard"), Settings →
  Dashboard, and the Dashboard link on computer Home. `helm machines --load` and `helm agents` give the same
  numbers to agents.
- **What it shows:** compute online (machines, CPU, memory, GPUs), each
  machine's load (`machine.stats`, read only while the screen is open; GPUs
  from `nvidia-smi` only), the limit balancer per tool, then Accounts.
- **Balancer rule (protocol/balance.js):** work stays on the usual account
  until a window is 98% used, then goes to the account of the same tool with
  the most limit left (10% at least). A hand pick always wins: an account
  picked in Home or the new-chat list, or a full name in `helm delegate` /
  `helm spawn`. `helm delegate same` and a tool name (`codex`) balance.
- **Prove (driven 2026-11-11):** `up --real`, write readings into
  `<copy>/helm/account-limits.json` for two Claude account keys (one at 100%),
  `restart`, then `rpc picker.prefs '{"last":"<out key>"}'`. Home says
  "… is out of limit, back in …. This chat uses …" and the new-chat list
  puts "limit left" first. Fake accounts report no limits.
- **Traps:** a machine on an older Helm shows "Update Helm on this machine to
  see its load". Limits come only from Claude and Codex.
- **Tests:** `test/balance`, `machine-stats`, `web-balancer`, `delegation`.

## Limits and context
- **Not yet driven;** the fake agent reports tiny usage and no limits. The
  "Compact at" setting applies to every chat on the account, on every
  machine. The meter uses a new size at once; Claude confirms it with its
  next reply.
- **Codex banked resets:** only `account/rateLimits/read` names them, so
  `usage.limits` asks a private `codex app-server` at most every 15 minutes,
  and only for Codex accounts with chats. To drive it, add a codex profile
  whose `cmd` answers that read, start a chat on it, and open Usage
  (Ctrl+Shift+4): the account shows "2 banked resets · the next one ends …".
- **Traps:** Claude's live limit check returns 403 on the laptop; values
  can come from saved reports.
- **Tests:** `test/account-limits`, `limits-line`, `context-limit`, `context-usage`,
  `usage-recovery`.

## Updates
- `helm ship --check` checks a free private chat before merging and after the
  machines update (plain `helm ship` skips it). It restarts the private daemon, checks the same approval, then uses it
  and checks that one provider turn completes. It never creates owner chats.
  A failed proof prevents a successful ship result. The local check needs
  Playwright and its Chromium browser. Run `node scripts/release-proof.mjs`
  to see its failed step. This does not prove every network or operating system.
- **Prove (screen only):** `$V key Control+Shift+s; $V click Updates; $V
  text` shows "verify-<you>" and the repo's current commit.
- **Traps:** never press either GitHub button in the private copy: it runs
  from the real repo. To prove a button, run `verify-helm` inside a private
  clone whose `origin` is another private clone, with a `systemctl` that
  always fails first in `PATH`. Without that, the update restarts the owner's
  real Helm. Machines sync the newest committed version between
  themselves; GitHub pulls happen only from the explicit button. Linux
  background services and macOS login services can take these updates.
  Native Windows has no automatic service replacement. Open apps reload at a quiet moment.
  Daemons restart immediately after an update. Agent hosts stay running;
  chats and open transfers never postpone replacement.
- **Coding tools:** Helm runs each tool's own updater every six hours. An
  npm tool in a folder in the home (`npm i -g --prefix ~/.local`, used where
  npm's own folder needs sudo) updates into that same folder. Helm postpones
  npm updates while a chat uses the tool. During a Codex update, npm can
  remove the command while it downloads the package. A new Codex server
  waits for npm to finish. Running servers can still take messages.
  On a model launch, the Claude Code build that knows the model is often only on
  the early channel. A build that does not know a model treats it as 200k
  and compacts early. So when the program does not name a model on
  Anthropic's page, Helm installs the newer early build.
- **Prove restart:** start a private `fake-slow` chat, run `$V restart`,
  and confirm it finishes. Repeat with `fake-ask`: approve after restart
  and confirm the same request completes.
- **Tests:** `test/browser/app-update`; `test/self-update`,
  `version-sync`, `cli-updates`.

## Connectors & skills
- **Prove (driven):** `$V up --real`, machine screen → "Connectors &
  skills" → "Choose account", pick a Claude or Codex account, then "Add
  connector" for the logos, and tap a row for details. Look only; never
  Remove the owner's items. The fake account says "Connector management is
  not supported for this CLI yet." Without `--real`, add a Codex profile to
  the copy's `helm/profiles.json` whose `CODEX_HOME` is a seeded folder in
  the copy (a `config.toml` with `[mcp_servers.*]` and `[plugins.*]`, and
  `skills/`).
- **Traps:** a skill reachable by two links shows once, and Remove clears
  both.
- **Tests:** `test/integrations`. Design:
  [`docs/integrations.md`](../integrations.md).

## Guest access

- Open Settings and select Guest access. Use the command palette or
  `helm guest --help` for the other ways in. The VM holds all guest links.
  Select tools on one or more machines. A link with a loopback address
  works only on the VM. Use a public HTTPS home for other people.
- Keep guests out of pairing. The first tab to select **Open workspace**
  exchanges the link for temporary access. Reload in that tab to reconnect.
  Closing it loses access. Create a new link for a different browser.
  Guest code and conversations stay in the page. Copy them before leaving.
- Each Python run starts with empty temporary storage. The tool requires
  Linux with systemd user scopes, Bubblewrap, Python 3 and libseccomp.
  Chat uses a shared local model or a paid OpenAI API profile. Select an
  API profile only if the guest can spend from that account. Guest chats
  have no tools. The owner's terminal agents and login sessions stay private.
- **Prove** in a private Helm. Choose Python and create a link. Open it
  in a fresh browser and run the sample. Check for “Hello from Helm!”.
  Try the link in another browser. It must refuse access. Extend the link,
  then revoke it during a run. The workspace must close.
- **Tests** in `test/hub-authz.test.mjs` cover reuse, machine selection,
  expiry, restarts and revocation.
