# Browser for chats

Each chat has its own browser. On a machine with a screen, the owner uses
an external Chromium window. The VM uses hidden Chromium for agent commands.
Helm has no browser panel, Browser button, or browser shortcut.
Design: [`docs/browser-use.md`](../browser-use.md).

## Open the external browser

- **Reach:** Run `helm browser open <url>` in a chat. Use `--session <chat-id>`
  outside a chat. Run `helm browser tabs` to list tabs. Run
  `helm browser script <tab> <file>` for steps with ifs and loops.
- **Prove:** In a private Helm, open a chat with the fake agent. Check the
  header at phone and desktop sizes. Open a local test page with the CLI.
  Check that Helm keeps the chat visible and sends no browser requests.
  Use `tabs`, `look`, `act`, `point`, `script`, `screenshot`, and `close`
  on that tab. A script loops over pages, stops at an if, and names the step
  that failed; a read-only chat refuses its click.
- **Traps:** Do not open private test tabs on the owner's screen. Use hidden
  Chromium for tests. On niri, the external window needs the `helm-browser`
  window rule. A machine without a screen cannot show the owner a window.
- **Found by evidence, not names:** Helm uses any Chromium-based browser the
  owner has, even an unfamiliar one. It finds programs with Chromium resources
  beside them (not Electron apps) and user-data folders by their "Local State"
  file, on Linux, macOS and Windows (`chromium-find.js`). No brand-name lists.
- **Tests:** `test/chromium-find`, `test/agent-browser`, `browser-window`,
  `browser-smarts`, `browser-script`, `browser-queue`, `test/browser/agent-browser`, and
  `test/browser/browser-smarts`.
- **Speed checks:** The first native window opens only the requested page,
  with copied logins already present. Reopening a sleeping window reuses
  cached site files. Pointer checks cover clipped controls and frame targets.

## CAPTCHA help

- **Reach:** a read names a visible CAPTCHA and tells the agent to run
  `helm browser captcha <tab> [--timeout <ms>]`. The owner gets a notice
  and a card: see [Site checks](phone.md#site-checks). When the check has no
  visible box, Helm waits, scrolls to it and tries again, then shows the
  whole page. The page must show an answer or clear the check twice. The
  wait lasts 10 minutes by default.
- **Prove:** a local page with a fake `.g-recaptcha` and a hidden
  `g-recaptcha-response`: the read reports it, the wait points and alerts,
  other reads still run, and a filled answer ends the wait.
- **Tests:** `test/browser-script.test.mjs` checks a local demo button,
  an old view, a different device and a request from another machine.
  `test/phone.test.mjs` checks that approval cannot complete a site check.
  Use a local demo for these tests. Never automate a real CAPTCHA.

## Permission to act

For an action the agent can take, ask for any missing permission with
[`helm phone approve`](phone.md#approve-one-action). Name the exact draft
and recipient. Check both again before sending.

## Hand-off and holding a tab

- **Reach:** an agent runs `helm browser handoff <tab> --note "<step>"`
  (or `browser.handoff(note)` in a script). The owner holds a tab with the
  add-on button or with Hold in Browser tabs, which also has Show, Close
  and Close all. Browser tabs is in the chat menu, the ⋯ on a chat row in
  the sidebar and on the machine screen, and the palette (in a chat).
- **Prove:** `verify-helm`: write a `tabs.json` with two asleep rows under
  the copy's `helm/browser/<chat>/`, open Browser tabs from the row ⋯ at
  phone width, add a row and see it appear, and close one. Do not open
  tabs in the copy: it has a screen and opens a window on the owner's.
  Groups, popups, renames and the held note: the real-Chromium test in
  `test/browser-extension` and a headless script like it.
- **How a hand-off ends (`browser-step.js`):** the owner presses Done
  on the card, gives the tab back, closes it or writes in the chat; `--until` is true; a sign-in or code form
  is gone and the page is still; or the address changed, the page is still
  and the owner stopped using it. A form with typed text never ends it. The
  agent reads the page and may hand the tab off again: no second notice.
- **Prove a hand-off (driven 2026-12-30):** local pages for a sign-in with a
  code, a payment with a review page, an app that never changes its address
  and a slow page. Fill half a form and wait: the card must stay. Stop the
  command, finish the step: the chat gets a message. Restart Helm in the
  middle: the command goes on.
- **Not driven:** the add-on button in a real browser (it hides in the
  add-on menu until pinned).
- **Tests:** `test/browser-queue` (a held tab), `test/browser-script`
  (when a step is over), `test/phone` (answers after the command ended).

## Logins and saved flows

- **Reach:** Run `helm browser profiles`, then `helm browser logins "<profile>"`.
  Add `--default` to use those logins for new chats.
- **Not driven:** Copying real browser logins needs the owner's profiles.
- **Found by evidence:** profiles are every "Local State" folder under the
  config roots (Linux ~/.config, ~/.var/app, ~/snap; macOS Application Support;
  Windows %LOCALAPPDATA%), named by their folder. No brand-name lists. Each
  profile's key holds a hash of its full data-folder path, so a saved default
  or cached cookies never move to another account when a browser is installed.
  Keys an older Helm saved ("chrome:Default") map to that one folder or are
  refused. The system default browser is matched by its app id or name.
- **Tests:** `test/browser-logins`, `test/browser-starting-logins`, `test/chromium-find`, `test/agent-browser`, and `test/browser-smarts`.

## Extended mode (the owner's own browser)

- **Reach:** on by default on a machine with a screen. The Helm service
  adds the add-on through the browser's flags file or Linux menu entry, so the
  browser loads it on its next start. An agent runs
  `helm browser mode extended --restart` only when the owner asks.
  `helm browser main` lists browsers; add a name to save the main browser.
  Settings has the same main browser list. `helm browser mode` shows the state; `helm browser mode window` turns it
  off. Settings > Machines > a machine > Browser for agents shows the
  same state. Its one button is the next step: Restart now, Set up (Google
  Chrome, Edge), Use my browser, or Use Helm's window instead.
  `helm browser setup` is Set up for an agent, only when the owner asks.
- **Prove:** a real Chromium with the add-on loaded, driven through
  `BrowserManager`: open, look, type, click, check, screenshot, a Helm
  restart that keeps the tab, the way back to window mode, and a tab that
  opens in Helm's window first and moves to the owner's browser once it
  connects.
- **Prove the row:** `verify-helm`, open the machine's settings, click
  Use my browser. Never click Restart now in a private copy: it restarts
  the owner's real browser.
- **Traps:** never test on the owner's own browser profile or flags file.
  Tests start a headless Chromium with its own profile and
  `--load-extension`; only the service (no `HELM_NO_SERVICE`) writes the
  flags file.
- **Tests:** `test/browser-extension`, `test/chromium-find`.
