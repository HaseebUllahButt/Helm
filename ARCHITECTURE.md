# How Helm is built

Helm controls coding agents on several machines from one app. This page
shows the hard parts and why each one is built the way it is. The code
comments hold the details; the links below point to them.

## Size

| Part | Language | Lines |
| --- | --- | --- |
| Machine program (`packages/connect`) | JavaScript (Node 22) | about 58,000 |
| App (`apps/web`) | TypeScript, React | about 33,000 |
| Home server (`apps/relay`) | JavaScript | about 4,300 |
| Log reader (`native/log-index`) | Rust | about 1,200 |
| Tests (`test/`) | JavaScript, Playwright | 309 files |

## The parts

```mermaid
flowchart LR
  Phone[Phone or browser] -- WebRTC, direct --> M1[Machine: laptop]
  Phone -. introduction, backup path .-> Home[Helm home on a VM]
  M1 -- HTTPS, outgoing --> Home
  M2[Machine: desktop] -- HTTPS, outgoing --> Home
  M1 <-- WebRTC or same Wi-Fi --> M2
  M1 --> CLIs[Claude Code, Codex, OpenCode, Devin, Cursor, Gemini, ...]
```

- **Machine program.** Runs on each computer. It starts the agents, reads
  their history, runs terminals and answers the app.
- **Home.** An always-on VM. It introduces machines and devices to each
  other and serves the app. Chat data does not need to pass through it.
- **App.** One web app for phone, browser and desktop window.

## Hard problems and how Helm solves them

### 1. One interface for many agent tools

Each tool speaks a different protocol. Claude Code runs as `claude -p` with
a stream-json event stream. Codex runs as `codex app-server` (JSON-RPC).
OpenCode, Devin and others use ACP (Agent Client Protocol). Each driver in
[`packages/connect/src/drivers`](packages/connect/src/drivers) turns its
tool's stream into one typed event stream: text, tool calls, approvals,
questions, usage and errors. The app reads only that stream.

Helm does not read a terminal screen and type `y` or `n`. That old method
left the screen dead while the agent worked, and it guessed at prompts.
[docs/engines.md](docs/engines.md) lists what each tool supports.

### 2. Terminal chats and app chats are the same chat

A person keeps typing `claude` or `codex` in a terminal. Helm puts a small
launcher for each tool in `~/.helm/bin`, first on PATH. The launcher finds
the real command after itself, so tool updates never break it.

For Claude Code, Helm adds its own hooks for that one process only, merged
with the owner's hooks ([claude-hooks.js](packages/connect/src/claude-hooks.js)).
The hooks tell Helm what Claude does and let the app answer its questions.
The question stays on the terminal too. Whichever side answers first wins.
If Helm restarts while a hook waits, the hook asks the new Helm the same
question under the same ID.

A tool that started before Helm cannot get keystrokes from outside. So
**Take over** moves the chat instead
([takeover.js](packages/connect/src/takeover.js)). It reopens the same
conversation, account and folder in a terminal that both sides share. It
never cuts work off: it switches at the prompt, or after the current step.

### 3. Updates never kill a running agent

Every update restarts Helm. Agents must not notice. Terminals and agent
processes live in separate host processes on their own sockets
([terminals.js](packages/connect/src/terminals.js)). The terminal host is
versioned by its own code. An update that changes it starts a new host for
new terminals. The old host keeps the agents that already run and exits
after the last one ends.

The socket sits in a private 0700 folder that Helm checks for owner and
symlinks. Otherwise another user could bind the name first and receive
every agent's command line, environment and keystrokes.

### 4. Messages are delivered exactly once

A message can be sent while the daemon restarts, the network drops or the
agent is mid-turn. One durable record per message decides if it can be sent
or accepted ([input-delivery.js](packages/connect/src/input-delivery.js)).
Helm derives the tool's message ID before it writes, so a new daemon can
check whether the old one already delivered it. A repeated message number is
dropped, never sent twice.

### 5. A private network with no outside service

Helm does not use Tailscale or any hosted network. Machines connect out to
the home over HTTPS, so no router setup is needed.

- **Direct links.** The home introduces two sides once. Then the phone and
  machine (or two machines) talk over WebRTC
  ([peer.js](packages/connect/src/peer.js),
  [direct-mesh.js](packages/connect/src/direct-mesh.js)). The home stays as
  the backup path.
- **Measured routes.** A "direct" path can itself cross a slow VPN. Helm
  times each full route and uses the fastest one
  ([hub-mesh.js](packages/connect/src/hub-mesh.js)). On the owner's network
  that turned about 600 ms per click into about 3 ms.
- **Same Wi-Fi.** Setup messages also go as one UDP datagram on the local
  network ([lan-discovery.js](packages/connect/src/lan-discovery.js)). Each
  one is sealed with AES-256-GCM and signed with the sender's machine key.
  Old or repeated datagrams are refused. This fixed links that took minutes
  when the home was slow.
- **Large replies.** WebRTC caps message size. Big chat histories are cut
  into small frames and put back together on the other side.

### 6. Who may speak for a machine

The machine list (roster) spreads between machines by gossip. Two rules keep
it stable ([docs/intent.md](docs/intent.md)):

- A machine is the only author of its own record. A home never writes
  another machine's record.
- Cleaning a record must leave a valid record exactly as it is. If it
  changes a valid record, machines resend rosters forever.

Machine records carry the owner's signature. A machine proves itself with
its own private signing key, not only the shared network key. A new machine
needs a signed receipt from the machine that invited it. A browser keeps a
non-exportable device key, so a copied password alone cannot control a
machine.

### 7. Moving a task to another machine

**Send task** pauses the agent, copies the project and recent messages, and
starts the task on the other machine
([task-transfer.js](packages/connect/src/task-transfer.js)).

- The copy is encrypted to the target's X25519 public key with a one-time
  key, and signed with Ed25519
  ([code-transfer.js](packages/connect/src/code-transfer.js)). The home
  passes it on but cannot read it.
- Helm keeps private Git checkpoints outside the project's history.
- When the task ends, the changes come back. For each file Helm compares
  three versions: the start, the local file now and the returned file
  ([task-return.js](packages/connect/src/task-return.js)). If both sides
  changed a file, Helm stops and asks for review. It never overwrites the
  owner's edits.
- A project over the size cap goes by rsync over a signed tunnel. A stopped
  copy continues from where it stopped.

### 8. Helpers across tools and accounts

An agent runs `helm delegate claudea --model opus -- "task"` to start a
helper chat on another account, model, tool or machine
([delegation.js](packages/connect/src/delegation.js)). So Codex can ask
Claude Opus for a review. Helpers stay attached to their parent chat. Exit
codes tell a script the result: 0 done, 1 failed, 2 waits for approval,
3 timeout.

### 9. Fast reads of large chat logs

Agent tools keep their history in large log files. Helm reads them for
chat lists, search and usage. The hot paths are in Rust
([native/log-index](native/log-index)) and run in Node's worker pool, so the
main loop stays free. JavaScript keeps the rules and recovery. If the Rust
part is missing, JavaScript does the same work more slowly.

### 10. Updates spread between the owner's machines

Helm never pulls from GitHub by itself. A machine takes a newer saved
version from its own checkout or from another of the owner's machines
([version-sync.js](packages/connect/src/version-sync.js)). A machine only
moves forward. Unsaved edits never spread. If two machines have different
changes, Helm overwrites neither and asks the owner. `helm ship` merges,
pushes and waits until every online machine runs the new version.

## Security choices

- One trusted owner per network. Helm is not built for shared use.
- Provider logins stay on the machine where the agent runs. Profiles point
  at them; they are never copied.
- Pairing passwords last minutes and only start pairing.
- GitHub text and webhook data are untrusted input for the agent.
- Helper routing is not a security boundary. An agent with a shell can
  still start a tool directly.
- Only HTTPS is public. Port 8787 stays behind Caddy.

## Testing

- `npm run check` runs only the tests named after the changed files
  ([scripts/test-smart.mjs](scripts/test-smart.mjs)). Each run gets its own
  temporary folder and stops what the tests left running.
- Tests use fake agent tools and temporary Helm data. They never touch a
  real network.
- `scripts/verify-helm.mjs` starts a private Helm with a free fake agent and
  drives the real app in a hidden browser, with screenshots as proof.
