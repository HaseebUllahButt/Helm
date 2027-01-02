/**
 * `helm help <command>` and `helm <command> --help`: the usage lines for that
 * command, plus the details agents used to get in every session's notes.
 * The notes now keep only rules; anything an agent can look up lives here,
 * read when it is needed instead of paid for in every chat.
 */

/** Every command and option, for helm help --all and the per-command lookup below. */
export const USAGE = `helm - Control your coding agents from anywhere

  helm setup [https-url] [--port N]   Set up an always-on Linux VM as your Helm home
  helm setup [https-url] --join <CODE> --at <url>   Add this VM to a network
  helm open                          Open the app here, signed in
  helm app [--remove]                Add Helm to this desktop's applications

  helm add controller                Add a phone or browser to control machines
  helm add pc                        Add a computer to run agents and control machines
  helm add vm                        Add a VM that other machines connect to
  helm join                          Paste a private link to join a network
  helm join <private-link>           Join and open Helm signed in. Use --no-open to skip the browser.
  helm start                         Start Helm in the background

  helm join <CODE> <home-url> --foreground   Run Helm in this terminal
  helm network-repair                Keep connections working and fast on Linux: large packets, lossy links

  helm up [--port N] [--tunnel]      Run Helm in this terminal
  helm up --tunnel --domain <d>     Make a fixed public link (needs a free ngrok account)
  helm up --tunnel --temporary      Make a temporary public link without an account
  helm up --advertise <url>         Set the public address for this machine
  helm up --host <address>          Set the local address (default 0.0.0.0)
  helm up --install                 Start Helm each time this machine starts

  helm link [minutes]               Add a phone or browser, like 'helm add controller'
  helm join <CODE> --at <url>       Join a network, like 'helm join CODE url'

  helm devices                      controllers that can drive this network
  helm browser open <url>            browse with your agent in a Chromium-based browser
  helm browser tabs | look <id>      List tabs or read a website
  helm browser screenshot <tab> [<element>] --output <path>
                                    Take a screenshot of a web page or one element
  helm machines [--load]            machines in this network; --load adds CPU, memory and GPU use
  helm wake <machine> [--wait <minutes>]
                                    Send a wake signal from an online machine on the same local network
  helm models serve <model> [--machine <name>|auto]  Run an Ollama model on a joined machine
  helm models list                  Show shared models, their addresses and memory use
  helm models stop <model> [--machine <name>]        Stop a shared model
  helm redesignate [machine] <kind> what a machine is for: pc or vm
  helm guest tools <machine>       List tools a guest can use
  helm guest create --machine <name> --tool <tool> --minutes <n> [--name <guest>]
    Repeat --machine for more machines. The first tab to open the workspace keeps access.
    OpenAI tools use your paid API account. Local models and Python run on the chosen machine.
  helm guest list                  Show active guest links and their IDs
  helm guest extend <id> --minutes <n>   Add time to a guest link
  helm guest revoke <id>           End guest access now
  helm spin <port> [options]         same as helm share; make a public link
  helm share <port> [--name <n>] [--password [pw]] [--private] [--for <hours>] [--keep]
    Make a Spin, a public link that ends after 3 hours unless you use --keep.
                                  The link opens a port on this machine through your VM.
    --private                     Limit access to devices signed in to your Helm
    --preserve-host               Send the Spin host to the app instead of localhost
  helm share list | stop <name>   List or stop Spins
  helm share setup                Set up the VM to serve Spins
  helm share <port> --to <machine>  Same as helm forward <port> --to <machine>
  helm forward <port> [--to <machine>] [--local <port>] [--for <hours>] [--keep]
                                  Open a port of this machine on the owner's machine
                                  as http://localhost:<port>. No public link.
                                  Without --to: the machine the owner used last.
  helm forward <machine> <port>   Open another machine's port on this machine's localhost
  helm forward list | stop <id|port|all>
                                  List or stop forwards (a stop removes both sides)
  helm screen [status | stop]     Show or stop the screen Helm shows of this machine
  helm screen close-window        Close the focused niri window and keep full-screen Helm screen windows open (bin/helm-close-window)
  helm sudo [--reason <text>] -- <command>
                                  Run a command as admin after the owner allows it in the app
  helm sudo password | forget     Save or delete this machine's admin password (owner only)
  helm sudo status | stop [chat]  Show saved password and 15-minute allows, or end them
  helm phone approve "<action>" --target "<who or what>" [--why "<effect>"]
                                  Ask the owner to approve this action once
  helm phone ask "<question>" [--choice <a>]... [--why <text>] [--timeout <min>]
                                  Ask the owner on the phone and print the answer. If the
                                  command ends first, each card stays open and the
                                  answer comes as a message in the chat
  helm phone photo | location ["<why>"]
                                  Get a photo (a file path) or the place (latitude longitude)
  helm phone code ["<site>" | --read <id>]
                                  Get a one-time sign-in code the owner pastes, or read one
                                  that came after the command ended
  helm phone list | cancel <id|all>
                                  Show or close open phone requests
  helm phone control <phone> [status | open <app> | look | shot | tap <x> <y>]
                                  Use a linked Android phone over Wi-Fi or mobile data
  helm phone disconnect <phone>   Stop agent access to a phone
  helm schedule list | show <id>  List scheduled tasks on every machine, or show one
  helm schedule pause | resume | remove <id>
                                  Stop a task for a while, start it again, or delete it
  helm when <event> [options] -- "<task>"
                                  Start a task when an event occurs
  helm when list | show <id> | pause <id> | resume <id> | remove <id>
                                  Find and control triggers
  helm tools find <words...> [--machine <name>] [--wake] [--json]
                                  Find Helm commands and saved tools by task
  helm tools list [words...] [--machine <name>] [--wake] [--json]
                                  List saved tools on one or all machines
  helm tools run [--machine <name>] [--wake] [--timeout <ms>] <name> [args]
                                  Run a tool with its input, output and exit code
  helm tools add <name> [--description <text>] [--machine <name>] [--cwd <path>] -- <command>
                                  Save a command as a tool (default machine: this one)
  helm tools show <name> [--machine <name>] [--wake] [--json]
                                  Show a tool without running it
  helm tools remove <name> [--machine <name>]   Delete a saved tool
  helm remove <id>                  Remove a device or machine permanently
  helm leave                        Remove this machine from its network

  helm login [minutes]              Make a temporary password to sign in a device
  helm status                       Show machines, links and agent software
  helm doctor [--json]              Check installation and connections without changing settings
  helm backup key <file>            Make a private backup key. Keep a separate safe copy.
  helm backup create <folder> <file> --key-file <file> --offline
                                    Encrypt a stopped data copy. Never use a running Helm folder.
  helm backup restore <file> <folder> --key-file <file>
                                    Restore to a new offline folder. Keep saved work blocked for review.
  helm profiles [--refresh]         List agent accounts on this machine
  helm agents [--machine <name>] [--wake] [--model <words>] [--json] [--refresh]
                                    List accounts, sign-in status and model IDs
    --model <words>                 Find available accounts and matching model IDs. Try helm agents --model opus.
  helm keys set <NAME>              Save a shared key from input or a hidden prompt
  helm keys list [--json]           List key names, use and chat access
  helm keys remove <NAME>           Remove a shared key
  helm keys revoke <grant>         Remove a chat's access to a key

  helm run [--key <NAME>] -- <command> [args]   Run a command here through Helm
  helm exec <machine> [--id <id>] [--wake] [--cwd <path>] -- <command> [args]
                                    Run a command on another machine through Helm
    --env NAME=value               Set a command environment value (repeat this flag for more values)
    --key <NAME>                   Use a shared key for this command. Repeat for more keys.
    --timeout <milliseconds>       Set the command time limit (default 15 minutes)
  helm exec-status <machine> <id> [--wait] [--json]
                                    Read command output after a connection loss
  helm exec-cancel <machine> <id>   Stop a command started earlier
  helm antigravity [install|login|status|remove]   Install or manage the Google Antigravity agent

  helm brain                       Open the Helm brain on the VM
  helm digest [--json]              Show every machine, folder and running chat
  helm usage [--by day|model|account|chat|folder|tool] [--since DATE] [--until DATE] [--json]
  helm usage --path                Show the folder with local usage records
  helm search <words...> [--json]   Find chats with these words on every machine, newest first
  helm thread <id> [-n 40]          Read recent messages from a chat
  helm delete <id>                  Delete a chat
  helm chat-folder <id> [folder] [--only]
                                    Show or change the folder a chat works in
  helm pickup [chat-id] [-n 3]      Show where earlier project chats stopped on every machine
                                    Show requests, unfinished work, commits and unsaved changes
  helm map [name ...] [--code] [--cwd <folder>]
                                  Find functions, callers and tests in local code
  helm map --clear [--cwd <folder>]  Clear the saved map for this project
  helm coworkers [--edit <files...> | --clear] [--json]
                                    Show other agents at work in this folder and their planned edits
  helm say <id> <text...>           Send a message from this agent (a plain prompt outside a chat)
  helm reply <message-id> <text...> Reply to an agent message
  helm say <chat> --check <message-id> Check delivery of a saved message
  helm messages [chat-id] [--json]  Read messages in this chat and its Agents
  helm canvas <file | https://…> [--title <text>] [--session <id>]
                                    Open a project file, saved picture or live page beside the chat
  helm render <file.html | picture.png> [--title <text>] [--height <px>] [--session <id>]
                                    Save a picture, HTML page or screenshot in this chat
  helm preview <file.html> [--output <file.png>] [--width <px>] [--appearance dark|light]
                                    screenshot a visual and report JavaScript errors
  helm chat <account> [-- text]    share a live agent between this terminal and the app
  helm chat --attach <id>          reconnect to the same managed session
  helm chat <account> --resume <id> continue a native conversation after its CLI closes
  helm chat <account> --quick      a chat with no folder, for a small question
  helm integrate [--remove]        manage automatic control of normal CLI commands
  helm spawn <machine> <folder> <account> <text...>   start a session and prompt it
  helm spawn <machine> - <account> <text...>          the same, as a sketch with no folder
    --mkdir --wait [--timeout <ms>]  create the folder; print the first completed reply
    --key <NAME>                   Give this chat access to a shared key. Repeat for more keys.
    --wake                           Wake an offline machine before starting the chat
  helm delegate <account> --model <id> --wait --json -- "<task>"
                                    Start a helper in this folder
    --machine <name> [--wake]        Start the helper on another machine
    --key <NAME>                   Give the helper access to a shared key. Repeat for more keys.
  helm delegate-result <id> [--wait] [--json]   Read the helper result or approval request
  helm dot [--wait <seconds>] -- "message"
                                    Send a message to the owner's ChatGPT Dot and wait for the reply
    --tag <tag>                     Send the same message again safely
  helm dot read <tag> [--wait <seconds>]   Read Dot's replies to a message
  helm webchat add <account> --site gemini|chatgpt|claude --profile <browser profile>
                                    Make a signed-in web chat a Helm account that answers questions
    --model <name>                  Choose this model in the site's model picker
    --temporary                     Use a temporary chat, so answers do not stay in the site history
    --machine <name>                Use the browser of that machine
  helm webchat list [--json]        List web chat accounts
  helm webchat remove <account>     Remove a web chat account
  helm handoff <machine> [text...]  Move code and this task to another machine
    --handoff-id <id>               Continue a stopped task move with the same ID
  helm dispatch <machine> [--wake] [text...]
                                    Send this folder and task when the other machine connects
  helm dispatch-status <id>         Show progress for a task sent to another machine
  helm send-task <machine> --account <id> [text...]  Send files and a task
    --include-env                   Include working .env files. Git history can include old copies.
    --allow-skipped --handoff-id <id>   Allow skipped files or reuse a task ID
    --key <NAME>                   Give the chat access to a key. Repeat for more keys. Skip .env files.
  helm receive <source> [minutes]   Allow this machine to receive one folder from <source>
  helm send <machine> [path] [--to <folder>] [--include-env] [--dry-run] [--overwrite]
                                    Leave working .env files here unless you use --include-env.
                                    Git history can include old copies.
                                    Stop when the other machine has newer work in the folder.
                                    Use --overwrite to replace that work.
  helm send <machine> [folder] --grant <token>
                                  Send a folder with the receiving machine's permission
    --target-folder <folder>        Set the folder on the receiving machine
    --include-env                   Include .env files with access for the receiving user only
    --dry-run                       Preview files to send without permission from the receiving machine
    --allow-skipped                 Send files and allow skipped files
  helm copy <machine> <file-or-folder> [--target-folder <path>]
                                  Copy through Helm and resume if stopped (needs rsync 3.2.3+ on both machines)
    --target-folder <path>          Set the destination (default: same path; ~ means the other machine's home folder)
    --exclude <pattern>             Skip matching files (repeat this flag for more patterns)
    --dry-run                       Preview the copy, including hidden files
    --direct | --relay | --ssh      Pick a connection (default: Helm picks one)
    --retries <0-5>                 Set retries after connection loss (default: 2)
  helm verify <folder> [-- cmd...]  Check what a received folder still needs

  helm dictate [--to <id>]          Start recording; run again to stop and turn speech into text
  helm proxy <host>                 Connect through SSH ProxyCommand (used by ~/.ssh/config)
  helm self-update                  Get the newest Helm and restart it on this machine
  helm self-update --rollback       Restore the saved previous release. Keep later edits and saved changes.
  helm ship                         Merge this branch into main, push it and install it on every online machine
    --check                         Also run the tests and check a private chat before and after installation
    --wait <minutes>                Wait this long for the machines to restart (default: 10)
  helm service install|uninstall    Install or remove the background service

Add devices from Settings, or run 'helm add' on a joined machine.
Paste a computer's private join link into 'helm join'.
A control device stays signed in until you remove it.
Passwords add devices and expire in minutes.
Run helm help <command> or helm <command> --help for details.
`;

/**
 * What plain `helm help` prints: one line per command, no options. Agents
 * read it often, so it stays small (test/agent-context-budget.json); the
 * options are one `helm help <command>` away.
 */
export const OVERVIEW = `helm - Control your coding agents from anywhere

Set up this machine
  setup            Set up this VM as your Helm home
  add              Add a phone, browser, computer or VM
  join             Join a network with a private link
  start            Start Helm in the background
  up               Run Helm in this terminal, or make a public link
  open             Open the app here, signed in
  app              Add Helm to this desktop's applications
  login            Make a temporary password to sign in a device
  link             Add a phone or browser, like helm add controller
  status           Show machines, links and agent software
  doctor           Check installation and connections
  backup           Save or inspect an offline encrypted backup
  network-repair   Fix slow or failing connections on Linux
  self-update      Get the newest Helm and restart it here
  ship             Merge, push and install a Helm change everywhere
  service          Install or remove the background service
  antigravity      Install or manage the Google Antigravity agent
  leave            Remove this machine from its network

Machines and devices
  machines         List the machines in this network
  wake             Wake a sleeping computer or offline machine
  models           Serve, list or stop shared local models
  devices          List the devices that control this network
  redesignate      Set what a machine is for: pc or vm
  remove           Remove a device or machine permanently
  exec             Run a command on another machine
  exec-status      Read a command's output after a connection loss
  exec-cancel      Stop a command started earlier
  run              Run a command here through Helm
  sudo             Run a command as admin after the owner allows it
  schedule, when   List scheduled tasks and set tasks to start on an event
  tools            Find and run tools by task
  phone            Ask the owner or use a linked Android phone
  keys             Save, list and remove shared keys
  copy             Copy files to another machine; resume if stopped
  send, receive    Send a folder with the other machine's permission
  send-task        Send files and a task to another machine
  handoff          Move code and this task to another machine
  dispatch         Send this folder and task when a machine connects
  dispatch-status  Show progress for a task sent to another machine
  verify           Check what a received folder still needs
  forward          Open a local server on another machine via localhost
  proxy            Connect through SSH ProxyCommand

Chats and agents
  agents           List accounts, sign-in status and model IDs
  profiles         List agent accounts on this machine
  digest           Show every machine, folder and running chat
  usage            Read local usage totals
  search           Find chats by words on every machine
  thread           Read recent messages from a chat
  pickup           Show where earlier project chats stopped
  spawn            Start a chat on a machine and prompt it
  chat             Share a live agent between this terminal and the app
  delegate         Start a helper for this chat
  delegate-result  Read a helper's result
  webchat          Use a signed-in web chat (Gemini, ChatGPT, Claude.ai) as an account
  dot              Talk to the owner's ChatGPT Dot
  say, reply       Send a message to an agent, or answer one
  map              Find functions, callers and tests
  coworkers        Check who else works in this folder
  messages         Read messages in this chat and its helpers
  delete           Delete a chat
  chat-folder      Show or change a chat's folder
  brain            Open the Helm brain on the VM
  integrate        Control normal CLI commands automatically
  dictate          Record speech and turn it into text

Pages and links
  browser          Use browser tabs that the owner also sees
  guest            Give temporary access to selected tools on your machines
  share, spin      Make a public link (a Spin) to a port here
  preview          Take a screenshot of an HTML file; report script errors
  render           Save a picture or HTML page in this chat
  canvas           Open a file, picture or live page beside the chat

Run helm help <command> for its options, or helm help --all for all of them.
`;

const DETAILS = {
  usage: `
  Read saved records on this machine. This command does not refresh accounts.
  Use local dates such as 2026-12-01. Helm includes both dates.
  Omit dates to see all records by day. Use commas to combine groups.
  Example: helm usage --by account,model --since 2026-12-01 --json
  Prices use published rates in US dollars. No price counts calls without a rate.
  Group by tool to see calls, failures and time for each tool.`,
  setup: `
  Install Caddy and open TCP ports 80 and 443 on the VM.
  Run helm setup to get a free HTTPS address and a private link.
  Scan the code or open the link on your phone.
  Run helm add controller if the link expires.
  Pass your own HTTPS address if it already forwards to Helm.
  Run helm join on a computer if you already have a private join link.
`,
  models: `
  Helm checks free GPU memory on each answering machine by default.
  Run the model on a Linux machine with Ollama and a systemd user service.
  Get the owner's approval before you install Ollama. Use helm sudo for admin commands.
  Use the OpenAI address that Helm prints on this machine.
  Run helm agents to see the OpenCode and Pi accounts for the model.
  Stop a model to free its memory. Its download stays on the serving machine.`,
  backup: `
  Keep keys out of command arguments. Use a private key file and keep a separate safe copy.
  Back up a stopped data copy. This command never stops services for you.
  Restored data stays offline. Startup remains blocked for review.
  Old backups do not include later device removals or completed work.
  See docs/backups.md before recovery.`,

  doctor: `
  Check this machine, its app, live connection, and known home addresses.
  The report omits addresses, keys, account data, and raw errors.
  Nothing is repaired or restarted. Read each suggested step before using it.
  --json prints the same checks for a support report.
  Exit 1 means a required local check failed. Warnings alone exit 0.
  A home health reply does not prove that its live connection works.`,

  wake: `
  Run helm machines to list machine names.
  The target needs a wired network card with Wake-on-LAN on.
  Keep another Linux machine with Helm online on the same IPv4 network.
  Run helm doctor on the target to check its settings.
  Add --wait <minutes> to wait for Helm to connect after sending the signal.
  Press Ctrl+C to stop waiting.`,

  keys: `
  Save a key in Settings or from your own terminal. Type it at the hidden
  prompt or pipe it to helm keys set. Keep the value out of arguments and chats.
  The first machine in your Helm network stores the keys. Keep it connected.
  A chat needs the owner's approval the first time it asks to use a key.
  To give another chat access, add --key NAME to delegate, spawn or send-task.
  Agent tools save their own output. Helm keeps key values out of those tools.
  In the chat, use helm run --key NAME -- <command> without interactive input.
  Helm puts the value in that command's environment and hides it in its output.
  Use helm exec <machine> --key NAME -- <command> to run it on another machine.
  Access ends when the chat ends. Use Settings or helm keys revoke to end it sooner.`,

  run: `
  Repeat --key NAME to use several shared keys. Commands with keys run
  without interactive input. Run helm keys --help for details.`,

  exec: `
  Use --id with 32 lowercase hexadecimal digits to choose a command ID before you start.
  Use a new ID for each command. The same machine checks for repeats by ID.
  Add --wake to wake an offline machine and wait up to 5 minutes for it.
  Run pipelines with: helm exec <machine> --cwd <path> -- sh -lc '<script>'.
  Do not rerun a command if Helm cannot confirm that it started.
  Read it with helm exec-status <machine> <id> --wait.
  Command output expires after one hour. You can still read the exit details.
  Stop it with helm exec-cancel.`,

  copy: `
  The default destination uses the same path on the other machine.
  ~ means that machine's home folder.`,

  delegate: `
  Start a helper for this chat.
  The owner sees a card to open, message or stop the helper.
  For work in this folder on the same account, Claude uses Agent.
  Codex uses spawn_agent when available. Use helm delegate for work
  that must continue after the Codex turn ends.
    <account>        Use same for this chat's account. If that account
                     is out of limit, same uses another account of the
                     same tool that has limit left.
                     A tool name, such as codex, uses the account of that
                     tool with the most limit left.
                     A full account name always wins.
                     Run helm agents to list accounts and limit left.
    --heavy          For builds and tests, compare free CPU and memory.
                     Use a named account and --model. An online machine
                     with more room can run a new project copy if it has
                     the same account name, model, Git origin and commit.
                     Uncommitted edits keep work here. So do same, --cwd
                     and --key. An explicit --machine always wins.
    --machine <name> Run the helper on another machine, with its accounts.
                     Use it when an account is only there.
                     Run helm agents --machine <name> to list them.
                     The helper works in this chat's folder at the same
                     place there, else in that machine's home.
                     Use --cwd for another folder there.
                     Its card and result come back to this chat.
    --wake           With --machine, wake it and wait up to 5 minutes.
    --model <id>     Pick a model ID, or cheap for the account's small model.
                     Without a choice, use the parent's model on the same CLI.
                     A saved helper model takes priority.
    --wait --json    Wait for the result, then print it as JSON.
    --cwd <folder>   Run in another folder.
    --worktree       Use a separate project copy on a new helm/ branch.
                     Merge the branch when you want the work.
                     Never remove the copy: Helm removes it once merged,
                     or after an hour of quiet, and keeps an unmerged branch.
    --mode --effort --timeout <ms>   Use options that the account supports.
  Helm closes helper software after 30 seconds without work.
  A follow-up message resumes the same chat.
  Claude keeps its context for an hour.
  A Codex helper on this chat's account, folder and model starts as a copy
  of this chat and reuses its cache. Any other helper starts empty:
  put the context it needs in the task.
  When a helper stops, this chat gets its last message, cut near 1500
  characters. Read the full output with helm delegate-result <id>.
  Keep finished helpers. The owner reads them under this chat.`,

  spawn: `
  Add --wake to wake an offline machine and wait up to 5 minutes for it.
  Account names (<account>) differ between machines.
  Run helm agents --machine <machine> to list them and their limit left.
  A tool name, such as codex, uses the account with the most limit left.
  For a helper of this chat on another machine, use helm delegate --machine.`,

  dispatch: `
  Add --wake to wake an offline machine and wait up to 5 minutes for it.
  Run helm dispatch-status <id> to check a task after Helm accepts it.`,

  map: `
  Run helm map in a project to build or refresh its map.
  Run helm map NAME to find a function and its direct calls, including tests.
  Give several names to find them together. Names are case sensitive.
  Add --code to read the function and nearby lines at each call.
  Example: helm map eventSubagents --code
  Helm reads JavaScript, TypeScript, JSX, TSX and Java files.
  It checks local changes on each use. It does no work between calls.
  Chats and worktrees on this machine share saved results for identical files.
  Every lookup uses the files in your copy. --clear clears the shared results.
  Check possible matches by hand. Java calls match by name only.
  Use text search for other languages, missing calls and indirect uses.`,
  coworkers: `
  In a chat, use paths from the chat folder. Outside a chat, see the current folder.
  Use --edit to add files to your plan and see who else plans to edit them.
  Helm does not lock files. Use helm say <id> -- "text" to agree on changes.
  Use --clear to clear your plan. Helm also clears it when your agent goes idle.`,

  say: `
  Messages wait for the receiver's next turn.
  Messages do not interrupt work.
  In a chat, the message shows you as the sender.
  A Claude chat with more than 200k tokens of history and an expired cache
  compacts its history first, so it does not read all of it again at full price.
  A chat whose helpers still work keeps its full history.
  Add --full-history to keep all of the history.
  Outside a chat, use --check <message-id> to check delivery.
  Inside a chat, use --message-id <message-id> with the same text after a timeout.
  Use --send-new to send another message before that check finishes.`,

  share: `
  Spins are public links.
  Use --keep only when the owner asks for a link that stays open.
  To show the owner a dev server, use helm forward <port> instead.
  It needs no public link, and the app sees a localhost visit.
  When the owner uses a phone, use helm share: a phone cannot open a localhost link.
  A new link needs a certificate first. Helm waits up to a minute, then prints "Live".`,

  forward: `
  Show the owner a dev server that runs on this machine:
    helm forward <port>
  Run it yourself. Do not ask the owner to run a command.
  Helm opens the port on the machine the owner used last and prints it.
  Add --to <machine> to pick the machine.
  When the owner used a phone last, Helm opens nothing and names the helm share
  command to run: a phone cannot open a localhost link.
  Give the owner only the http://localhost link that Helm prints.
  The Helm service keeps the forward open after your shell ends,
  after restarts and after the app restarts.
  When the app is not running, the link shows a "not reachable" page.
  It ends after 3 hours. Use --for <hours>, or --keep only when the owner asks.
  Stop it with helm forward stop <id>. This removes both sides.`,

  screen: `
  The owner sees and uses a machine's desktop in its own Helm window.
  Only the owner opens a screen: in the Helm app, press Ctrl+Shift+R
  and pick a machine. Agents cannot open a screen.
    helm screen          Show if this machine can show its screen, and if it is on.
    helm screen stop     Stop it now. It also stops 1 minute after the window closes.
  Linux only for now: X11, or Wayland on niri, sway or Hyprland.
  The first open builds the screen program. When packages are missing,
  the app asks the owner to set them up.`,

  schedule: `
  Find scheduled tasks and event triggers. The app lists both under Settings, then Schedules.
    --on <machine>   Look only on that machine.
    --json           Print the result as JSON.
    --link           With show: print the full webhook link. It holds a password.
  pause keeps the task and its webhook link. resume starts it again.
  remove deletes the task for good, and its webhook link stops for good.
  A restart of Helm does not pause a task.
  Webhook tasks share one Spin per machine (helm-hooks-...).
  Stop on that Spin pauses every webhook task there.`,

  when: `
  Start a new chat or run a shell command on an event.
    file-change --path <path>         Watch one path.
    file-change --glob "<pattern>"   Watch matching files.
    command-change --check "<cmd>" --every <minutes>
                                     Check for a change in output or exit code.
    webhook                          POST to its private address.
  Webhook chats use Read only, or Ask before acting if the agent has no Read only mode.
  Pick an account that offers one of these modes. This rule does not apply to --run.
    chat-finished [--chat <id>]        Watch chats and helpers on this machine.
    machine-online [--watch-machine <name>]
                                     Watch other machines come online.
    --machine <name>                 Pick the machine that runs the task. Default: here.
    --account <account>              Pick the account for the new chat.
    --cwd <folder>                    Set the folder on the chosen machine.
    --name <name>                    Set the name shown in Schedules.
    --cooldown <seconds>             Set the time between runs. Default: 60 seconds.
    --run "<command>"                Run a shell command. Read event data from stdin.
    -- "<task>"                      Start a chat and include the event data.
  For list and other controls, use --machine to look on one machine.
  Run helm when show <id> --link to see a webhook address. Keep it private.
  Reuse an Idempotency-Key header when you retry a POST.
  Helm skips observed changes during the cool-down or while a task runs.
  A webhook returns 429 during that time. Try the POST again later.
  Helm pauses a trigger after three failures in a row and tells the owner.
  Find the last fire and result in Settings, then Schedules.`,
  tools: `
  Tools are commands the owner saved by name on a machine.
  Any agent on any machine can find and run them.
  Run helm tools find <words> to search Helm commands and saved tools.
  Try helm tools find screenshot or helm tools find read web pages.
  Use --machine to limit the search for saved tools to one machine.
  Add --wake to find, list, show or run to wake that machine first.
  Run helm tools list to see only saved tools. Add words to filter them.
    helm tools run <name> [args]   Every word after the name goes to the tool.
                                   Put helm options before the name:
                                   --machine <name>  when two machines have it
                                   --wake            wake the selected machine first
                                   --timeout <ms>    default 15 minutes
  Use helm tools run --machine VM firecrawl --help for the tool's own help.
  Use helm tools show firecrawl --machine VM to inspect it without running it.
  A tool on this machine runs in your folder, with your input as it comes.
  A tool on another machine runs in its home folder (or its --cwd).
  There it gets all piped input at once, up to 1 MB.
  The exit code is the tool's own (124 when it timed out).
  A tool on an offline machine shows in the list, but cannot run.
  remove deletes the tool. Its output shows the add command to undo it.
  Add --json to find, list or show for JSON.`,

  spin: `
  This command runs helm share.
  Run helm share --help for link options.`,

  canvas: `
  Open Canvas beside the chat on wide screens.
  On phones, Canvas fills the screen and has a Close button.
  Open Markdown, text and code files from the chat's folder.
  Relative paths start from your current folder.
  With --session, paths start from the selected chat's folder.
  Canvas shows file changes and lets the owner edit and save files.
  HTML pages and pictures show a saved copy, like helm render.
  A PDF shows its pages as pictures, up to 100 pages; the owner cannot change it.
  PDFs need pdftoppm (package poppler-utils) on the machine that runs this.
  Run the command again after edits to show the new copy.
  Use an http/https Spin URL to show a live website.
  Use the public Spin address.
  localhost means the viewer's machine.
  Use Open in new tab if the site blocks frames or needs a separate login.
  Use --title, --height, --session and --render-id as with helm render.
  Run helm render --help for saved page limits and access rules.`,

  render: `
  A picture file (png, jpg, gif, webp, avif, svg) is shown as it is.
  A PDF becomes one picture per page (needs pdftoppm from poppler-utils).
  Otherwise write one self-contained HTML file: inline CSS/JS, SVG or canvas.
  It runs in an isolated frame: no app state, network fetch, external
  scripts or forms. Local images (img/srcset, SVG, CSS url()) are embedded:
  each a real image up to 2 MiB, the whole page up to 4 MiB.

  Make the page look like part of the chat:
  - The page sits on the chat background, as wide as the reply text:
    about 360 px on a phone, up to 1000 px on a computer.
  - Helm gives the page its font, text size and colours. Do not set a page
    background, a font or your own light/dark colours.
  - Start with the content. Do not add an outer card, border or title
    banner: the chat shows the title.
  - Give a box its own background only if it must stand apart. Then give it
    16 px padding and var(--radius) corners.
  - Use a fluid width. Give each chart a fixed height in px. Do not use 100vh.
  - SVG text gets smaller with the drawing. Keep labels 12 px or larger at
    phone width.
  Write math as $...$ or $$...$$, also in text your script writes. Helm
  draws it with KaTeX. Never write W_Q or x^2 as plain text.
  Colours follow the owner's theme: --bg --card --raised --text --text-dim
  --mutedfg --line, and --radius --font-sans --font-mono.

  Charts and data:
  - Give series --chart-1 to --chart-8 in that order. Keep a colour on its
    item when a filter hides others. Put more than 8 items in "Other".
  - One number is a big number, not a chart. Use one y axis only.
  - Bars 24 px wide or less, 4 px round ends, 2 px gaps. Lines 2 px.
    Dots 8 px or more. Grid and axes: 1 px solid --grid and --axis.
  - Two or more series need a legend. Label only the end, the peak or the
    item that matters. Text uses text colours, never series colours.
  - Show the value when the reader points at or taps a mark.
  - In light mode series 2 to 5 are pale: label them or add a table.
  - --good --warning --serious --critical are only for state, always with
    a word or icon.

  Check it first with helm preview (--width 390 for a phone), fix any
  reported JavaScript errors, then helm render saves it in this chat.
  The owner sees the page above your reply: do not describe it again.
  Use helm canvas instead to open the visual beside the conversation.`,

  browser: `
  Tabs use a Chromium-based browser on this machine:
  Chromium, Chrome, Brave, Edge, Vivaldi or Helium.
  localhost reaches your development servers.
  The owner shares these tabs with you.
  On machines with a screen, the tabs open in a window of that browser.
  Helm has no browser panel.
  The window does not take keyboard control.
  Your actions wait while the owner uses the window.
  They also wait while the owner holds the tab (the add-on button
  shows YOU, or the chat's tab list). Then they fail and say so.
  Put a long act JSON or script in a file, and pass the file:
  braces in a command can stop for approval.
    look <tab>        Read page text and numbered elements without a screenshot.
                      It reads every frame. A number always means one element.
                      It lists up to 300 controls and says when it cuts the list:
                      add --within <CSS selector> or --frame <number> for the rest.
    act <tab> <JSON>  Run actions: '{"actions":[{"click":"the Save button"},{"check":"Saved"}]}'
                      A check waits up to 2 s for exact page text or a control.
                      It also takes {"url":..}, {"dialog":..} or
                      {"target":..,"value":..} and "checked"; "expect":false waits
                      for it to go away.
                      A step waits up to 2 s for its control, a page load 10 s,
                      a call 30 s. Add "timeout" (ms) to a step or a batch for more.
                      Kinds: click, type, goto, check, key, scroll, hover, select,
                      upload (with files), evaluate (page script), wait (CSS
                      selector), resize ({"resize":{"width":390,"height":844}};
                      {"resize":"window"} fills the owner's window again), dialog, console, network, back,
                      forward, reload; or
                      kind/ref, selector, role/name and coordinates.
                      A failed batch stops and lists candidate elements.
    flows / run       save a repeating batch with {{param}}, values, save_as
                      and note; replay it with run <tab> <name> key=value
    script <tab> <file>
                      Run a JavaScript file in one call, with ifs and loops.
                      The file gets browser, log and args (key=value words).
                      Use - to read it from input. browser has look, click,
                      type, goto, key, select, scroll, point, evaluate, act,
                      check (gives true or false), captcha (waits for the
                      owner), handoff(note, {until}), open, tab and tabs.
                      A step does not read the page: add {look: true}.
                      --timeout <ms> stops the whole script. Example:
                      while (!(await browser.check('Under $50'))) await browser.click('Next')
    point <tab> <el>  show the owner where to click, without clicking
    captcha <tab>     never solve a CAPTCHA. Ask the owner to complete it.
                      The owner taps it in the tab, or in a live picture on
                      another device, or skips the site. Wait up to 10 minutes
                      by default. Use --timeout <ms> to change this. Also
                      works in read-only chats.
    handoff <tab> --note <what the owner does>
                      give the tab to the owner for a step only they may
                      do: a login, a two-step code or a payment.
                      The tab comes to the front and agent steps wait. Helm
                      sees in the tab when the step is over, or the owner
                      presses Done. Then Helm gives the tab back and reads
                      the page. If the step is not
                      finished, hand the tab off again.
                      --until <address, text or control> names what the page
                      shows at the end. The command waits 30 minutes
                      (--timeout <min> changes it). The card stays after
                      that, and the result comes as a message in the chat.
    screenshot <tab> [<el>] --output <path>
                      only when looks matter. Give an element number or CSS
                      selector for a small, sharp picture of that part.
                      --full-page takes the whole page.
    --json            print the full answer. Without it, look and act print
                      the page as text, with no element list.
    close <tab>       release the tab
    close all         close every tab of this chat
    open <url> --profile <name>
                      open the tab in this profile of the owner's browser,
                      in the chat's folded tab group. Later tabs of the chat
                      use it too. A profile with no open window loads in
                      the running browser, with no restart. In Helm's
                      window, it copies that profile's logins first.
    --machine <name>  use the browser of another machine, for example the
                      owner's signed-in browser on their laptop when this
                      machine has no screen. Add it to every command for
                      those tabs. Sites show a hidden browser more CAPTCHAs.
    profiles / logins list the owner's browser profiles; copy logins into
                      Helm's window
    mode              show where tabs open. extended (the default): the
                      owner's own browser, with its real logins, through
                      Helm's add-on. window: Helm's own window. Until the
                      owner's browser connects, tabs open in Helm's window.
    mode extended     use the owner's browser. Helm sets the add-on up; the
                      browser loads it on its next start. Never close,
                      restart or start the owner's browser yourself.
    mode window       use only Helm's own window
    setup             only when the owner asks: open the add-ons page of
                      Google Chrome or Edge and copy the add-on's folder.
                      The owner turns on Developer mode, clicks Load
                      unpacked and pastes. Settings has the same button.`,

  sudo: `
  The owner sees a card in the chat: Allow once, Allow for 15 min or Deny.
  Helm runs the command with the admin password the owner saved on this
  machine. You never see the password. Output and exit code come back here.
  With no password saved, the card asks the owner to type it once.
  The command waits for the owner: give it a long time limit.
  One word is a shell line: helm sudo -- "apt update && apt upgrade -y".
  Never run sudo yourself and never ask the owner for the password.
  Allow for 15 min lets this chat run more admin commands with no card.
  Helm never runs a command after its helm sudo ended.
  If Helm restarts while the command runs, helm sudo says so: check the
  result before you run it again.
  It runs on this machine only; --machine is not supported yet.`,

  dot: `
  Dot is the owner's always-on ChatGPT agent. It is one chat that handles
  many topics at once, so send a message at any time. Do not wait for Dot to
  finish other work. Use 60 words or fewer: the topic, the ask, and only the
  facts and links Dot needs. Helm asks Dot to answer in 60 words or fewer.
  When you need a full or exact text from Dot, say so in the message. Dot can
  then send all of it, at any length.
  Each message gets a tag. Dot puts the tag in its replies, so each Helm chat
  finds its own answer. helm dot waits 45 seconds for a reply. Later replies
  arrive in this chat by themselves for one day. Do not wait for them.
  Helm types into the real Dot chat in a signed-in browser, on this machine or
  on another one that is on. If none is on, Helm keeps the message and sends it
  later. After an error, repeat the message with the --tag that Helm prints.`,

  webchat: `
  A web chat account types each question into the site in the owner's
  browser and returns the answer. It cannot use tools, files or commands.
  Sign in to the site in that browser profile first.
  Use it like any account: helm delegate <account> -- "question".
  A follow-up to the same helper continues the same web conversation.
  The app lists these accounts with the other accounts.`,

  phone: `
  Use approve when you need permission for one action. For example,
  helm phone approve "Publish version 3" --target "Project website"
  Give the exact details. Keep secrets out. The command waits for the
  owner and prints the approved action and target. It runs no action.
  Continue once only on exit 0. Ask again if the action or target changes.
  Use --timeout <min> and --json as for ask.
  The owner sees a card in this chat, in the waiting box and as a
  notification on the phone and every other controller. Each card says which
  chat asks and why. The owner can send or refuse.
  The command waits for the answer: give it a long time limit, or run it in
  the background. Default wait: 30 min. Helm restarts do not lose it.
  Prints: ask, the answer text; photo, a file path; location,
  "<latitude> <longitude>" and the accuracy; code, the code. --json prints
  the answer as JSON.
  Exit codes: 0 answered, 1 refused, 2 wrong use, 3 no answer in time,
  130 closed (Ctrl+C, helm phone cancel, or the chat ended).
  Use it only for what the owner must give: never ask for passwords.

  Android control uses the visible screen. On Android, open Devices and
  select Phone control. Run helm devices to find a phone by name.
  Run helm phone control <phone> followed by one action:
    open <package|whatsapp|business|calculator>   Open an app
    look | shot                   Read words and tap points, or save a picture
    tap <x> <y> | swipe <x1> <y1> <x2> <y2> | back
    text "<words>"               Replace text in the selected field
    draft <number> "<words>"     Open a WhatsApp draft with the country code
  Check the result after each action. Do not send without the owner's request.
  Tap Stop in the notification to turn off control.`,

  'chat-folder': `
  Run helm chat-folder --find "project words" to list matches and Git account folders.
  In a sketch, run helm chat-folder --use "path" to use an existing project.
  Run helm chat-folder --new "account folder" "name" to make a local project there.
  Only this chat moves. Files stay in place. Use the path Helm prints for this step.

  Use the chat ID to change a folder after the agent stops.
  The chat keeps its messages, and the agent keeps its history (Claude,
  Codex). The change starts with the next message. A chat that is working
  keeps its folder until the step stops.
  The other chats in the old folder move too. Add --only to move one chat.
  When a folder is missing, Helm looks for it first. If Helm cannot find
  it, the chat works in an empty folder and says so.`,

  delete: `
  Delete a chat that Helm started, including its card, row and command line copy.
  Helm stops watching chats that it did not start and keeps their saved messages.
  This command cannot delete the chat you run it in.
  An agent cannot delete a helper unless it adds --helper. Add it only when the owner asks.`,
};

/** Usage blocks: a `  helm <word>` line and the deeper-indented lines under it. */
function blocks(usage) {
  const out = [];
  for (const line of usage.split('\n')) {
    const head = line.match(/^ {2}helm (\S+)/);
    if (head) out.push({ word: head[1], lines: [line] });
    else if (/^ {3,}\S/.test(line) && out.length) out.at(-1).lines.push(line);
    else out.push({ word: null, lines: [] });
  }
  return out.filter((b) => b.word);
}

/** Help for one command, or null when the usage has nothing for it. */
export function commandHelp(command, usage) {
  const want = String(command ?? '').toLowerCase();
  if (!want) return null;
  // exec also shows exec-status and exec-cancel; delegate shows delegate-result.
  const own = blocks(usage).filter((b) => b.word === want || b.word.startsWith(`${want}-`));
  const details = DETAILS[want];
  if (!own.length && !details) return null;
  return [...own.flatMap((b) => b.lines), ...(details ? [details.replace(/^\n/, '')] : [])].join('\n');
}

/** `helm <command> --help` asks for help only before `--`; after it, words are a task. */
export function wantsHelp(args, command) {
  // After the tool name even --help and -h belong to the saved program.
  if (['tools', 'tool'].includes(command) && args[0] === 'run') {
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--help' || args[i] === '-h') return true;
      if (args[i] === '--machine' || args[i] === '--timeout') i++;
      else if (args[i] !== '--wake') break;
    }
    return false;
  }
  const end = args.indexOf('--');
  return (end < 0 ? args : args.slice(0, end)).some((a) => a === '--help' || a === '-h');
}

/** Index the same names and descriptions as helm help. Each verb gets
 * its own search text, so "exec" does not also match all of exec-status. */
export function commandIndex() {
  const usage = blocks(USAGE);
  const entries = new Map();
  for (const line of OVERVIEW.split('\n')) {
    const row = line.match(/^  ([a-z-]+(?:, [a-z-]+)*) {2,}(.+)$/);
    if (row) for (const word of row[1].split(', ')) entries.set(word, row[2]);
  }
  for (const { word, lines } of usage) {
    if (!entries.has(word)) entries.set(word, lines[0].trim().split(/ {2,}/).at(-1));
  }
  return [...entries].map(([name, description]) => ({
    name, description, help: `helm help ${name}`,
    forms: usage.filter(b => b.word === name).map(b => ({
      syntax: b.lines[0].trim().split(/ {2,}/)[0], text: b.lines.join(' '),
    })),
  }));
}

/** A one-letter slip in a verb should not cost an agent the entire manual. */
export function unknownCommand(word, names = commandIndex().map(c => c.name), prefix = 'helm') {
  const input = word.toLowerCase();
  const likely = names.find(name => {
    if (Math.abs(name.length - input.length) > 1) return false;
    let i = 0;
    while (i < name.length && name[i] === input[i]) i++;
    return name.slice(i + 1) === input.slice(i + 1) || name.slice(i) === input.slice(i + 1)
      || name.slice(i + 1) === input.slice(i) || (name[i] === input[i + 1] && name[i + 1] === input[i] && name.slice(i + 2) === input.slice(i + 2));
  });
  return `Unknown command "${word}". ${likely ? `Did you mean ${prefix} ${likely}?` : `Run ${prefix} --help.`}`;
}
