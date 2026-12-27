# <img src="apps/web/public/icon-192.png" width="40" alt=""> Helm

Start a coding task in your terminal and answer the agent from your phone.
Helm brings Claude Code, Codex, OpenCode and other agents into one app across your computers.
Keep your coding sessions running across your computers, answer agent questions from your phone, and pick up where you left off.

<p align="center">
  <img src="docs/images/desktop.png" width="76%" alt="Helm on desktop with a gallery update open beside two running chats">
  <img src="docs/images/mobile.png" width="21%" alt="Helm on a phone asking for approval to publish the gallery preview">
</p>

*Sample chats in Helm. Track work on your computer and approve a preview from your phone.*

[Setup guide](SETUP.md) · [Supported agents](docs/engines.md) · [Features](docs/features/README.md) · [Architecture](ARCHITECTURE.md) · [Noncommercial license](LICENSE)

**One owner, several devices.** Agents run under your system account and can access your Helm files.
For a team, I would run the Helm service under a separate account and give each job a temporary sandbox.

## Try Helm on one computer

Use Git, Node.js 22 or later and npm. On Windows, follow the [WSL 2 guide](SETUP.md#windows).
On macOS, choose Node for your processor and run `xcode-select --install` if Git is missing.

```bash
curl -fsSL https://raw.githubusercontent.com/HaseebUllahButt/Helm/main/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
helm open
```

1. Open a project folder and start a chat with an agent you have signed in to.
2. Ask “Which files changed in the last commit?” Follow the chat under **Running**.
3. Open **Needs you** when an agent asks a question. Find finished chats under **Settled**.

Run `helm app` to add the desktop app. If a new terminal cannot find Helm, add the export command to `~/.zshrc` or `~/.bashrc`.

## Under the hood

- **[Live terminals](packages/connect/src/terminals.js)** stay open when Helm restarts. Helm reconnects to each native terminal host through a versioned Unix socket.
- **[Memory groups](packages/connect/src/cgroup-scope.js)** limit what stops when Linux runs out of memory. After [one incident stopped 3,440 processes](https://github.com/HaseebUllahButt/Helm/commit/d534dfce4578a2d5fd2f4185b9d94bb21bea6b05), Helm began using `systemd-run` to group each terminal and agent separately.
- **[Encrypted handoffs](packages/connect/src/code-transfer.js)** use X25519 to agree on a key and AES-256-GCM to encrypt the code and prompt. The sender signs the request with Ed25519.
- **[Remote commands](packages/connect/src/execution.js)** claim a job ID with one atomic directory creation. If the directory exists (`EEXIST`), `helm exec` reuses the job only when the owner, command and input match.
- **[Local sign-in links](packages/protocol/open-links.js)** expire after 60 seconds. Helm checks [who owns the connection](apps/relay/src/peer-user.js). An atomic file rename lets only one request claim the link.

## Connect your phone and computers

Use an always-on Linux VM as your Helm home. Keep its pairing links private.
Use one home per trusted owner.

| What you want to do | Where to start |
| --- | --- |
| Reach your agents from anywhere | [Set up your first Helm home](SETUP.md#create-your-first-helm-home). |
| Add a computer to your Helm network | [Install Helm and join with a private link](SETUP.md#add-a-computer). |
| Add a phone or browser | [Open a private pairing link](SETUP.md#add-a-phone-or-browser). |
| Give a guest temporary access to selected tools | [Create or revoke a guest link](docs/features/settings.md#guest-access). |
| Fix a setup problem | [Check a setup problem](SETUP.md#check-a-setup-problem), or run `helm doctor`. |

## User guide

Use `helm help` for terminal commands. Expand a topic for examples and limits.

<details>
<summary>Machines, pairing and the app</summary>

### How your machines connect

Your computers connect out to your Helm home over HTTPS. Keep the home online
so your phone can reach those computers from outside your Wi-Fi. Machines on
the same Wi-Fi also find each other and talk directly. You can add a
[second home](SETUP.md#add-a-second-home) for when one is down.

## What you see in the app

- **Machines, folders and chats.** Each chat runs one account of one AI tool.
- **Needs you.** Chats that wait for an answer or an approval. Answer them
  from the list.
- **Running** shows chats you started. **Settled** holds finished chats.
- **Helpers** shows the helper chats that a chat started.
- **Usage** shows tokens and cost for every account on every machine.
- **Settings** holds Updates, Schedules, Connectors and skills, Guest access
  and the look of the app (dark, navy and light themes).

Run `helm help` for the full list of terminal commands. The feature notes in
[docs/features](docs/features/README.md) say how each part works.

</details>

<details>
<summary>Share a chat between your terminal, computer and phone</summary>

## How a chat runs

Claude Code and Codex chats that Helm starts run **headless** (with no
terminal window): `claude -p` with stream-json, and `codex app-server`.
OpenCode, OpenCode 2 and Devin use ACP. [docs/engines.md](docs/engines.md)
says what each AI tool supports.

Closing Helm does not end a chat. It continues on the next message with the
same account.

**How much the agent may do without asking** is a chip next to Send:
`ask` · `edit` · `auto` · `yolo` for Claude Code, `ask` · `edit` · `yolo` ·
`read` for Codex. Chats you start use YOLO unless the account says otherwise.
Helm waits for Claude Code to confirm a change. Codex uses the new mode on
the next turn. Helm does not support Plan mode.

**Edit from here** goes back to an earlier message and continues from there,
on the AI tools that support it. See [docs/rewind.md](docs/rewind.md).

Helm runs terminals in a separate process. Open terminals stay open when
Helm restarts. Chats still work if the terminal add-on is missing. Run
`helm status` to check terminal support.

### Chats started outside Helm

Live AI tools that you started in a terminal appear in **Running**. Opening
one reads its history. It does not start a second agent or stop the first.
This works on Linux and macOS. Other systems may show only saved history.

A tool that was open before Helm started shows **Take over**. Take over never
cuts work off. At the prompt it moves at once. In the middle of a task it
waits until the current step is done. Helm then closes that process and
reopens the same chat in a terminal that both sides share. In the old window,
`claude -c` (or `codex resume --last`) joins the same live terminal.

### One live chat from terminal and app

Keep using `claude`, `codex`, and aliases such as `claudea`. Recent Codex
versions share a local app-server, and Helm joins its chats directly.

For Claude Code and the other terminal tools (Pi, OMP, Devin, OpenCode 1/2,
Grok, Cursor, Antigravity CLI, Gemini, Kimi and Muse), Helm puts a small
launcher for each in `~/.helm/bin`. It adds that folder to the front of PATH
in your shell's startup file. Nothing of the tool's own is replaced: each
launcher finds the real command after itself, so tool updates need no repair.
Open a new terminal after the first start. Helm adds no provider login.

The terminal and the app share one process. Closing either view leaves it
running. **Stop chat** stops it. A chat that nobody watches and that waits at
its prompt for 30 minutes stops by itself. Its history stays in the tool.

Not covered: Claude Desktop, cloud chats, `claude --bg`, tools called by an
explicit binary path, and scripts that do not use a terminal.

```bash
HELM_NATIVE_BYPASS=1 claude    # skip Helm for one command
helm integrate --remove        # remove the launchers and PATH line
helm integrate                 # turn it back on
```

For Helm's chat view in a terminal:

```bash
helm chat claude
helm chat codex --mode ask -- "Work on this project"
helm chat --attach <Helm-chat-ID>
helm chat claude --resume <tool-chat-ID>
```

`--resume` needs the original tool to be closed. Ctrl+C or `/detach` leaves
the agent running. `/stop` stops the current turn. `/end` stops the agent and
deletes its Helm chat. At a permission prompt use `/allow`, `/always` or
`/deny`. For questions use `/answer <question number> <choice number or text>`.

## Messages while the agent works

A message sent while the agent works waits. The chat says when the tool will
read it. **Send now** pushes it in at once. On tools that cannot take a
message in the middle of a turn, it stops only the current answer. You can
edit, reorder or remove waiting messages until delivery starts.

Type **@** to add short parts of up to three other chats. Those parts go to
this chat's account and model.

When an account reaches its usage limit, the chat shows when the limit
resets. Select **Continue when the limit resets** to let Helm continue once at
that time, with no browser open. If the reset time is not known, Helm does not
retry.

</details>

<details>
<summary>Updates, schedules and GitHub checks</summary>

## Updates

Helm is yours to change: tell your agent to change it. Each machine checks
every couple of minutes, and on start and reconnect. It starts a newer version
when it finds one:

- a new version **saved** (committed) in its own Helm checkout;
- a newer saved version on another of your machines.

Helm gets updates from GitHub only when you ask. Unsaved edits never spread,
and a machine only moves forward. If two machines both have their own
changes, neither is overwritten. An update notice links to
**Settings → Updates** with the reason. There you choose:

- **Ask your agent to update Helm.** An agent merges GitHub's version into
  yours, keeps your changes, runs the tests and saves the result.
- **Replace with GitHub's version.** This replaces your changes on every
  machine. Helm keeps them, also the unsaved ones, on a `helm-backup-…`
  branch.

`helm self-update` gets the newest Helm on this machine.
`helm self-update --rollback` goes back to the release before it.

If you change Helm, run `helm ship` from your checkout. It merges, pushes,
and waits until each online machine runs the new version.

Run `helm doctor` to check the installation and connections: the local app,
the live connection, the background service and the home addresses.
`helm doctor --json` makes a support report with no addresses, keys, account
data or raw errors. It does not change settings or restart anything.

## Schedules

**Settings → Schedules** lists scheduled tasks and event triggers on every
machine. A task starts on an interval, at a fixed time, or from a webhook.
Each run sends a saved message to its chat. Busy, stopped or archived chats
never get scheduled work. Schedules do not skip approvals, and each run uses
provider usage.

From a terminal, use `helm schedule list`, `helm schedule show <id>`, and
`pause`, `resume` or `remove <id>`. `helm when` starts a task on an event.
A Helm restart does not pause a task.

A webhook gets a secret POST link through a Spin. The machine and home must
be online. Optional HMAC uses `X-Hub-Signature-256`. Prompts can use
`{{body}}`, `{{body.field}}`, `{{query.field}}` and `{{headers.name}}`.
Treat webhook data as untrusted input. The template controls what the agent sees.
Schedules and their webhook secrets are saved in `~/.helm/schedules.json`
(mode 0600).

**GitHub and webhook messages** require **Read only**. If the agent has no
read-only mode, Helm requires **Ask before acting**. Helm [checks again](packages/connect/src/session-delivery.js)
before it sends a queued message, even after a restart.

## GitHub pull requests, checks and deployments

**Git → CI / CD** shows pull requests, checks, workflow runs and deployments.
From there you can comment, review, merge, commit and push. A passing
workflow does not prove that a deploy worked. Push never forces history.

Helm uses the GitHub CLI logins on the project's machine: run `gh auth login`
there for each account. `GH_TOKEN` or `GITHUB_TOKEN` also work. These stay on
that machine. Helm never sends them to the app or saves them.

**Notify this chat** keeps watching with the app closed. **Wake the agent on
GitHub changes** is a separate choice. It wakes an idle chat when checks
finish, reviews change or conflicts appear, up to five times per UTC day by
default. Wakes never skip an approval, a stop or a usage-limit card. GitHub
text is untrusted context for the agent.

</details>

<details>
<summary>Ask another agent for help</summary>

## Helpers

A chat can give a task to another account, model or AI tool. That task runs
as a helper chat. Helpers stay attached to the chat that started them. Open
**Helpers** in the chat to follow them, stop them and answer their approvals.
Helpers that Claude Code starts by itself appear as **native**
and are read-only.

Any agent with a shell on a joined machine can start helpers:

```bash
helm agents --json
helm delegate claudea --model opus --wait --json -- "Review the security changes"
helm delegate-result <child-id> --wait --json
```

`helm agents` lists accounts, sign-in status and model IDs. It never shows
secret values. Use `--refresh` after a new login. `--model` picks the
helper's model through its own tool, so Codex can ask Claude Opus with an
existing login. `--machine <name>` starts the helper on another machine.

The task text is all the helper knows. Helm does not copy the parent chat.
Helpers share the folder (or `--cwd <folder>`), so give each one separate
work. Helpers start in YOLO. A read-only parent needs a read-only helper.

`--wait` returns when the helper is done, or at once if it needs approval.
Exit codes: 0 success, 1 failure, 2 approval waiting, 3 wait timeout (the
helper keeps working).

Agents in the same folder can see each other. `helm coworkers` shows who
works there, and `helm say` and `helm reply` send messages between chats.

</details>

<details>
<summary>Run commands and move projects between computers</summary>

## Machines

### Remote commands

```sh
helm exec Laptop --cwd /home/haseeb/dev/project -- npm run check
helm exec VM -- sh -lc 'uptime; free -h'
helm exec VM --env SERVICE_NAME=example -- printenv SERVICE_NAME
helm exec-status VM <command-id> --wait --json
helm exec-cancel VM <command-id>
```

`helm exec` runs over Helm's own connection, not SSH. Arguments stay separate;
use `sh -lc` for pipelines. Helm never copies your local environment; pass
`--env NAME=value`. `--cwd` takes an absolute path on the target. The default
time limit is 15 minutes. A timeout exits 124.

**If Helm did not confirm a start, do not run it again.** The CLI prints the
command ID. Read the result with `exec-status` or stop it with `exec-cancel`.
By default, each new `helm exec` gets a new ID. Scripts can set one with
`--id` followed by 32 lowercase hexadecimal digits.

Other machine commands:

- `helm wake <machine>` wakes a sleeping computer from another machine on the
  same local network.
- `helm forward <port>` opens a server on another machine through localhost.
- `helm models serve <model>` runs an Ollama model on a joined machine for
  all your agents. `helm models list` shows the shared models.
- `helm sudo -- <command>` runs a command as admin after you allow it in the
  app.
- `helm keys` saves shared keys. `helm run --key NAME -- <command>` gives a
  key only to that command.

### Moving work to another machine

**Send task** (in a chat's header) pauses the agent, copies the project and
recent messages, and continues on the other machine. When the task finishes,
the changes come back to the first machine once it is online and idle. Your
own edits are kept. Edits that overlap stop with **Returned changes need
review**. Nothing goes to your project's Git remote.

Things that surprise people:

- Working `.env` files stay here unless you select them or add
  `--include-env` to `helm send-task` or `helm send`. Git history can include old copies.
- Both machines need Git. Helm keeps private checkpoints outside your
  project history. They may contain project secrets.
- It is a copy at one point in time, not a live move. Logins, services,
  virtual environments and installed packages stay behind. The other agent
  installs packages again.
- Limits: 32 MiB in total, 16 MiB per file, 20,000 files. Use `helm copy` for
  bigger folders.
- To retry, use the same arguments with `--handoff-id <id>`. Helm reuses the
  saved copy and does not start another chat.

`helm handoff <machine>` moves the code and the current task.
`helm dispatch` queues work for a machine that may be offline. The machine
picks it up when it connects. `helm receive` and `helm send` move one folder
while both machines are online. `.env` files move only with `--include-env`.

### Large folder copies

```sh
helm copy why ./my-project
helm copy why ./my-project --target-folder ~/dev/my-project --exclude node_modules --exclude .cache
```

Both computers need `rsync` 3.2.3 or newer. The one that Apple ships is too old:
run `brew install rsync` on a Mac. Without `--target-folder`, files
go to the same place on the other machine (under its home if they were under
yours). This copies hidden files and Git history too, and can replace
matching files. It does not delete other files. Use `--exclude .env` to keep
environment files here. Run it again after a stop to continue.

</details>

<details>
<summary>Share links, use the browser and find past work</summary>

## Links, pages and the browser

- `helm share <port>` makes a **Spin**: a public link to a port on this
  machine, through your VM. A Spin ends after 3 hours unless you add
  `--keep`. `--private` limits it to your signed-in devices.
- `helm browser` opens tabs that you and the agent both see. The agent asks
  you to do the sign-in, payment or send steps.
- `helm render` saves a picture or HTML page in the chat. `helm canvas` opens
  a file, picture or live page next to the chat.
  Helm [blocks approval shortcuts](apps/web/src/session/VisualReply.tsx) from embedded chat pages.
  The [browser test](test/browser/visual-replies.test.mjs) checks that Ctrl+K still works while a page tries to send approval keys.
- `helm guest create` gives someone temporary access to selected tools on
  your machines.
- `helm phone` asks you a question on your phone, or uses a linked Android
  phone.

## Helm brain

One long-lived chat for the whole network, on the always-on VM:

```bash
helm brain --account claudea
```

An offline VM stays the brain's home. Helm never moves it to a laptop.
Without a VM, pick one with `helm redesignate <machine> vm`. Tell it "go to
why, then this folder, do this." It keeps a network map in
`~/.helm/snapshot.json` and notes you confirmed in
`~/.helm/brain/KNOWLEDGE.md`.

The same commands work from any terminal:

```bash
helm digest                       every machine, folder and running chat
helm search <words>               find chats on every machine
helm thread <id>                  read recent messages from one chat
helm say <id> -- "<text>"         send a message to a chat
helm spawn <machine> <folder> <account> "<text>"
helm pickup                       show where earlier project chats stopped
```

`helm digest` lists a sleeping machine with the time it was last seen.

</details>

<details>
<summary>Usage, accounts and credentials</summary>

## What it costs

**Usage** adds up the token records each tool keeps on every machine,
including chats that Helm never started.

Costs are published rates × real tokens. On a subscription that is not what
you paid, so the screen says `API-equivalent`. A model with no published rate
shows `unpriced`, never zero. A plus sign marks a partial cost. A machine
that does not answer does not count as zero: the footer says how many
machines reported.

## Profiles and secrets

Helm reads shell aliases and functions and turns them into profiles. You can
then choose a different Codex, Claude, OpenCode or Devin account for each
chat. Profiles point at secret locations. They do not upload credentials.
Agents and credentials stay on the computer where the work runs.

</details>

## Security model

- Every user owns a separate Helm home.
- Pairing links last a few minutes. Machine invites work once.
- Joined devices stay until you remove them. Removal also closes their live
  connections.
- The network key stays in files that only the local user can read. Never
  copy `~/.helm/network.json`.
- Provider credentials never go to the VM unless the agent itself runs there.
- Queued code is encrypted for the target machine. The task text and settings
  pass readable through your own home, the same as a live call.
- A `helm send` transfer is end-to-end encrypted to a one-time key. The
  target gives a signed grant that works once, for a short time.
- File names decide what a task move leaves behind. This is a careful filter,
  not a promise that the code holds no secrets.
- Only HTTPS should be public. Port `8787` stays behind Caddy.

The design is for one trusted owner per Helm home. Do not put unrelated users
in the same network.

### Backups

`helm backup` makes an offline encrypted backup and restores it to a new
folder. Make a key with `helm backup key <file>` and keep a separate safe
copy. See [docs/backups.md](docs/backups.md).

<details>
<summary>Development and local checks</summary>

## Development

Requirements: Node 22+ with npm and Git. Machines that run agents need Claude
Code 2.1.260+ and codex-cli 0.154+. Older versions get a warning.

```bash
npm install
npm run check
```

`npm run check` type-checks the web app when web code changed and runs the
tests named after the changed files. It lists changed files with no test of
their own (`--list` shows the picks; see `scripts/test-smart.mjs`). Run one
test file with `npm run test:smart -- test/a.test.mjs`.

`node scripts/verify-helm.mjs` starts a private Helm with a free fake agent
for checks in a real browser. It never touches your own Helm network.

[AGENTS.md](AGENTS.md) has the rules for agents that work on Helm.
[docs/README.md](docs/README.md) lists the design notes.

### Claude account compaction policy

Apply the owner's Claude 5.5 limits separately on each machine:

```sh
node scripts/configure-claude-compaction.mjs ~/.claude-personal
```

It keeps the settings that exist and makes a backup first. It starts
auto-compaction at 350k tokens for Opus 5.5, 250k for Sonnet 5.5 and 99k for
Haiku 5.5 (checked with Claude Code 2.1.295). Accounts that share a config
folder share the policy.

</details>

## License

Helm's original source code and documentation use the
[PolyForm Noncommercial License 1.0.0](LICENSE).

You can use, copy, change, and share Helm for noncommercial purposes,
including personal study and hobby projects. Commercial use needs a separate
license from [HaseebUllahButt](https://github.com/HaseebUllahButt). Examples
include paid client work, internal business work, and selling hosted Helm.

Ali Hussain has named permission to view the source code, change it, and
develop new work on top of Helm. See the end of the [license](LICENSE).

The license also permits use by the organizations listed in its
Noncommercial Organizations section, including schools, charities, and
government institutions. Read the full license for the exact terms.

The copyright holder also offers their original code and documentation in
earlier revisions of this repository under the same license. This does not
revoke any rights already granted. Third-party code and dependencies keep
their own licenses.
