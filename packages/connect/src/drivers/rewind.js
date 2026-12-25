/** Stage a Codex cut in a new provider thread. The source is never reverted. */
export async function stageCodexRewind(call, threadId, beforeTurnId, historyMode) {
  // Codex cannot revert a legacy chat. Cut it when copying so a missing
  // turn fails before Codex saves a duplicate of the whole conversation.
  const legacy = historyMode === 'legacy';
  const fork = await call('thread/fork', { threadId, persistExtendedHistory: true, ...(legacy && { beforeTurnId }) });
  const candidate = fork.thread?.id;
  if (!candidate || candidate === threadId) throw new Error('Codex did not create a separate recovery thread.');
  const options = { engineSessionId: candidate, transcript: null, forkFrom: null, unsent: false };
  try {
    await call('thread/resume', { threadId: candidate, excludeTurns: true });
    if (legacy) {
      if (!Array.isArray(fork.thread.turns) || fork.thread.turns.some(turn => turn.id === beforeTurnId)) {
        throw new Error('Codex did not confirm the edit. The original chat is unchanged.');
      }
      return options;
    }
    try {
      await call('thread/revert', { threadId: candidate, beforeTurnId });
    } catch (error) {
      // Only an explicit unknown-method response permits the older protocol.
      // A timeout may have succeeded; never repeat an ambiguous mutation.
      if (error.code !== -32601) throw error;
      const read = await call('thread/read', { threadId: candidate, includeTurns: true });
      const turns = read.thread?.turns;
      const index = turns?.findIndex(turn => turn.id === beforeTurnId) ?? -1;
      if (index < 0) throw new Error('Codex cannot locate that rewind boundary.');
      await call('thread/rollback', { threadId: candidate, numTurns: turns.length - index });
    }
    return options;
  } catch (error) {
    // The source conversation is still authoritative, including on timeout.
    throw new Error(`Codex could not prepare rewind: ${error.message}`, { cause: error });
  }
}
