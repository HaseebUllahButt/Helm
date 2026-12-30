# Git and CI / CD

Every chat has a **Git** button (not the Helm brain). It vanished more
than once when it showed only for chats whose own folder is a Git project;
keep it unconditional. A chat outside a project shows the project it last
edited files in; with none, the Git sheet says so.

## The dock beside the chat
From 1000 px wide, Git, the canvas and the terminal share one place beside the
chat (`chatPanels.ts`). Only one is open. The open one comes back after a
reload, and all three share one width. On a phone each is a whole screen, and
a chat never opens under one by itself. A canvas that the agent opens takes
the place of the other two.

## The next Git step
- **Reach:** the button beside the branch name. It says **Commit**, then
  **Push**, then **Create pull request**. Its arrow shows all three, with the
  reason when one is not possible.
- **Rules:** a step runs only from the owner's press. A commit needs only
  Git. A push without GitHub uses the machine's own Git login. A push to the
  main branch asks once more. The machine refuses a commit when the branch
  changed, a merge is not finished or a chosen file has a conflict: `git add`
  would tell Git that the conflict is solved. Password files start unticked,
  also inside a new folder. A file that the agent adds after the form opened
  shows unticked.
- **Traps:** a push to GitHub goes to an address, not to a remote name, so
  Helm moves the remote branch mark itself. An older Helm has no `git.steps`:
  the button then uses the status, and commits only GitHub projects.
- **Tests:** `test/github`.

## Notes on lines
- **Reach:** in a diff, click or drag the line numbers, tap a line on a phone,
  or use the arrow keys, Shift and Enter. The note is a chip in the message
  box. The next message sends all chips, except when the words are a `/`
  command or an answer to the agent's question.
- **Rules:** each letter is saved on the device, per chat. On send, the notes
  go into the draft before the chips go, so no moment loses them.
- **Tests:** `test/browser/inline-diff`.

## Git: graph and changes
- **Rules:** push never forces. Secrets (`.env`, keys,
  `.pem`…) show "hidden" and never leave the machine. **Open full file** opens
  the canvas, which holds the one file list (**Notes** and **All files**).
- **Prove (driven 2026-10-17):** make a throwaway repo in the copy's folder.
  ```sh
  W=/tmp/helm-verify-<you>/work/demo; mkdir -p $W/src && cd $W && git init -q
  printf 'a\nb\n' > src/x.ts; printf 'S=1\n' > .env; git add -A; git -c user.email=a@b -c user.name=t commit -qm base
  printf 'a\nB\n' > src/x.ts; cd -
  ID=$($V rpc session.start "{\"cwd\":\"$W\",\"profileId\":\"fake\",\"title\":\"demo\"}" | grep -o '"id": "[^"]*"' | head -1 | cut -d'"' -f4)
  $H say $ID hello                          # an unsent chat does not show
  $V open; $V click verify-<you>; $V click "Devin · …/work/demo"
  $V click "Git: 1 changed files"; $V click x.ts; $V shot /tmp/diff.png
  $V click "Open full file"; $V shot /tmp/file.png    # the canvas
  $V click "See changes"; $V click .env; $V text | grep passwords
  ```
- **Proof:** a red "2 −" and green "2 +" row; the whole file in the canvas;
  "Helm hides files that can contain passwords or keys."
- **Traps:** commit by path in real repos; other sessions leave edits in the
  same tree.
- **Tests:** `test/git`, `git-head`; `test/browser/inline-diff`.

## Optional change tours
- **Reach:** open a chat's **Git** screen. In **Changes**, press **Tour**. Choose
  **Uncommitted edits** or **Branch compared with main**. In **Graph**, open a
  commit and press **Tour this commit**. Opening Git never starts a helper.
- **Rules:** the helper uses the chat's account and its small model when one
  is available. The diff is a saved copy, treated as data. The helper has no
  inherited parent context and sends no result into the parent's conversation.
  It runs outside the repo, so repo instructions do not enter its prompt.
  Changed files without a valid stop appear under **Also changed**. Secrets
  stay hidden. Tours stay on the machine under `git-tours`, outside the repo.
  Saved tours use the exact change, including its base and content. Old tours
  keep their saved excerpts and say they are old; reads never replace them.
- **Prove (driven 2026-10-27):** use the private copy and a fake chat in a
  throwaway repo. Change two text files, add one file and `.env`. Press
  **Tour**. See the stops, **Needs your decision**, and **Also changed**.
  Use **Next**, close and reopen the tour, and check that no helper starts.
  Use **fake-slow** with a new change to see **Stop writing** and stop it.
  Choose the branch comparison, then tour a commit from **Graph**. Tour an
  older commit and see its old-tour notice. Check phone and computer sizes.
- **Tests:** `test/git-tour.test.mjs`, `test/delegation.test.mjs`;
  `test/driver-acp.test.mjs` covers the fake agent's transport.
  `test/browser/git-notifications.test.mjs` checks the tour controls at both sizes.

## A worktree per chat (`helm.json`)
- **Rules:** a repo opts in with a committed `helm.json` at its root:
  `{"worktrees": "per-chat", "setup": "<optional command>"}`. A sketch gets its copy
  when it joins the project. Never for the brain, clones, hidden helpers, a folder that is already
  a linked worktree, or the checkout Helm runs from. Only the branch is
  renamed after the chat; the folder keeps its `-chat-<id>` name because
  the CLI files its conversation under that path. Copies live in
  `~/.helm/copies/<project hash>/`, never beside the project: they filled the
  owner's home folder. Older copies stay where they are until they are merged.
- **End of a copy:** Helm removes the folder and branch once the branch is
  merged. After an hour of quiet with commits not merged and nothing else in
  the folder (ignored files count, built output does not), the folder goes
  and the branch stays ("parked") until it is merged. A message rebuilds
  the folder, from the current branch if the base is gone. With the base
  gone, "merged" also means "in the current branch". Deleting a parked
  chat removes its branch only if merged: no chat is left to check later. A helper made
  with `helm delegate --worktree` gets the same record; agents never remove
  these copies by hand, because a helper whose folder was gone failed on
  every message.
- **Prove (driven 2026-10-20):** make `$W` as above with
  `{"worktrees":"per-chat","setup":"sleep 45"}` and a `node_modules/x`.
  `session.start` in `$W` returns a `cwd` that ends in `-chat-<id>` under `$HELM_DIR/copies`; open it: the
  header says "setting up" and a message waits "Once setup is done". The
  machine page counts it under the repo's project; Git shows the branch
  and "worktree". Commit in the worktree, merge into main in `$W`, send one
  more message: the folder and branch are gone. Send again: it is back.
- **Traps:** the agent's process runs in that folder, so Helm stops it
  before removing a merged worktree; a rebuilt branch starts afresh. Files
  Git ignores, commits on another branch or on none, and another chat in the
  folder keep an unused worktree; a merged one still loses ignored files. A
  Codex thread still open in its daemon keeps its folder: the native check
  joins it again within 2.5 s and rebuilds it, which looped every 3 s.
  `helm ship` merges first and installs after, so the merged chat looked
  done mid-install: its folder went, the agent and its background jobs
  stopped, and the install's helper program crashed in the deleted folder
  ("Cannot start release recovery"). Ship leaves `helm-ship.json` in the
  worktree's git folder; a live ship keeps the folder (`keepReason`
  "shipping").
- **Tests:** `test/chat-worktree`, `native-codex`, `delegation`, `ship`.

## CI / CD
- **Not yet driven;** needs a GitHub repo and account. Merge needs an
  explicit choice.
- **Traps:** a passing check does not prove a deploy. GitHub text is
  untrusted for the agent. Pending GitHub messages wait for Read only
  or, for agents without it, Ask before acting.
- **Tests:** `test/github`; `test/browser/git-notifications`. Run with `npm run test:automation`.

## Schedules

- **Reach.** Open **Settings → Schedules** or find **Schedules** in the command
  palette. The screen shows timed tasks and triggers from each machine.
  Use `helm when --help` to add a trigger. Use `helm when list` to find
  triggers and `helm schedule list` to find both kinds of task.
- **Late runs.** A task at a set time waits for a busy chat, then runs once.
  When the machine was off, or the chat was stopped, for more than 10 minutes
  after the set time, Helm skips that run and shows the missed time.
  An open error blocks a task in that chat, and Schedules says so. A
  dismissed error does not. A task that starts new chats also runs after its
  last chat failed; it waits only for a usage limit.
- **Events.** Watch a path or glob, a check command's output or exit code,
  a private webhook POST, a chat or helper completion, or a machine that
  comes online. With `--machine`, that machine keeps the trigger and runs
  the task. Use `--watch-machine` to watch a different machine come online.
  File checks use file metadata every five seconds. A command's first check
  sets the starting result.
- **Runs.** Use `--run` for a shell command and read event data from stdin.
  A task prompt starts a new Helm chat. It uses the current chat's account
  when available, then the machine's default or last account. Native-only
  accounts can supply chat events when Helm sees them finish. Choose
  an account Helm can start for the new chat.
- **Pause and recovery.** During the cool-down and while a run is active,
  Helm skips observed changes and asks webhook callers to retry. Three
  consecutive check failures or task failures pause the trigger and send
  a notice. Resume takes a new starting sample. A restart keeps the saved
  run, event samples and accepted POST IDs.
- **Webhooks.** New webhook chats use Read only. If the agent lacks that
  mode, Helm uses Ask before acting. Other accounts cannot take webhook
  messages. For an existing chat, select the required mode before dispatch.
  If Helm pauses the task, resume it to retry. Commands still take the
  original bytes on standard input.
  Run `helm when show <id> --link` to read the private address.
  Reuse the same `Idempotency-Key` when you retry a POST. The address uses
  the machine's webhook Spin when available and localhost otherwise. Stop
  on the Spin pauses its webhook tasks (see [spins.md](spins.md)).
- **Prove.** Use the private Helm from [README.md](README.md). Add a
  file-change trigger with `$H when file-change --path "$W/watch" --run "cat > '$W/result'"`.
  Write to the watched file. Open Schedules and wait for **Succeeded**.
  Restart the private daemon and check the same last fire. Add a webhook
  with `--account fake` and POST a small body. Check the new chat and its
  result in Schedules. Pause, resume and remove triggers with `helm when`.
- **Tests.** `test/event-triggers`, `test/when-cli`, `test/schedules`,
  `test/schedule-cli`, `test/usage-recovery`, `test/shell-task-alarm`.
