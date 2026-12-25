# Rewind: Edit from here, Branch from here

See [`docs/rewind.md`](../rewind.md). The fake agent (Devin) does not support
these actions. Use a private test chat. Delete it after the check.

## Edit from here
- Open an idle Claude or Codex chat that Helm started. Select "Edit from here"
  on the second message and confirm. For Codex, also try an older chat
  (`historyMode: legacy`). Use `rpc session.rewind-check` to check file restore.
- **Proof:** the second message and its reply are gone; its text is back
  in the box; nothing new was sent.
- **Traps:** file restore needs the chat's own git worktree; the main
  checkout and shared folders are refused.
- **Tests:** `test/rewind`; `test/browser/rewind`.

## Branch from here
- **Not yet driven.** Claude only. Proof: a new chat in Home holding only
  the earlier messages; the original is untouched.
- **Traps:** the branch's cost line starts from the original's total; it is
  not a new charge.
- **Tests:** `test/session-fork`; `test/browser/rewind`.
