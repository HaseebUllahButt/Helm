/** The headless driver for each engine, and what a session record looks like once it leaves this machine. */
import { ClaudeDriver } from './drivers/claude.js';
import { CodexDriver } from './drivers/codex.js';
import { OpencodeDriver, Opencode2Driver } from './drivers/opencode.js';
import { DevinDriver } from './drivers/devin.js';
import { GrokDriver } from './drivers/grok.js';
import { CursorDriver } from './drivers/cursor.js';
import { VibeDriver } from './drivers/vibe.js';
import { AgyAcpDriver } from './drivers/agy-acp.js';
import { AntigravityDriver } from './drivers/antigravity.js';
import { PiDriver, OmpDriver } from './drivers/pi.js';
import { WebchatDriver } from './drivers/webchat.js';
import { bareTitle } from './titles.js';
import { askPreview } from './notify.js';

/** engine id -> its headless driver class; ENGINES[id].driver names one. */
export const DRIVERS = {
  claude: ClaudeDriver,
  codex: CodexDriver,
  opencode: OpencodeDriver,
  opencode2: Opencode2Driver,
  devin: DevinDriver,
  grok: GrokDriver,
  cursor: CursorDriver,
  vibe: VibeDriver,
  agy: AgyAcpDriver,
  antigravity: AntigravityDriver,
  pi: PiDriver,
  omp: OmpDriver,
  webchat: WebchatDriver,
};

/** How many prompts wait, and what the newest one is about. */
export const pendingSummary = (pending) => ({ pending: pending.length,
  ask: pending.length ? { ...askPreview(pending[pending.length - 1]), requestId: pending[pending.length - 1].requestId } : null });

const OWN_NOTES = new Set([
  'promptSample', 'unsent', 'transcript', 'externalHome', 'externalLock', 'externalPid', 'nativeHome',
  'nativePid', 'nativeSocket', 'claudeCommands', 'claudeCapabilities', 'nativeAgents', 'dismissedNativeFailures', 'nativeSent',
  'externalImported', 'externalSource', 'externalTail', 'externalAfter', 'externalImagesVersion',
  'externalTranscriptDigests', 'externalTranscriptDigestBase', 'externalTranscriptPrefixDigest',
  'externalTranscriptRevision', 'originHandoffId', 'delegationReply', 'taskReturnContext', 'lastLimits',
  'signIn', 'rewindProcId', 'rewindFailure', 'folderStamp', 'folderKeys', 'finishedLog',
]);

/** What a card shows of a helper whose machine is off. */
const HELPER_KEEPS = ['id', 'driver', 'engine', 'profileId', 'model', 'effort', 'mode', 'speed', 'cwd', 'engineModel', 'createdAt', 'updatedAt'];
const briefHelper = (helper) => {
  const session = helper.result?.session;
  if (!helper.result) return helper;
  const { result, ...rest } = helper;
  return session ? { ...rest, result: { session: Object.fromEntries(HELPER_KEEPS.filter((key) => session[key] != null).map((key) => [key, session[key]])) } } : rest;
};

/**
 * What a session looks like on the wire: everything but helm's own notes.
 * Both ways out - `list()` and every `session` event - go through it, so a
 * note kept for naming a thread never rides along to every paired device.
 * The transcript digests are most of a machine's chat list by size; on a
 * slow link a list that carried them took longer than a device waited.
 */
export function wire(s) {
  // A loop, not a rest pattern: that took 25 microseconds a chat, a third of
  // the whole list on a machine with hundreds.
  const row = {};
  for (const key in s) if (!OWN_NOTES.has(key)) row[key] = s[key];
  // A finished helper's record holds its task and its whole result. The list
  // needs neither: they were 70% of it on a machine with many helpers. An
  // opened helper card asks for its result by itself.
  if (row.remoteHelpers?.length) row.remoteHelpers = row.remoteHelpers.map(briefHelper);
  if (row.nativeCards?.length) row.nativeCards = row.nativeCards.map((card) => card.last && card.status === 'done' ? { ...card, last: '' } : card);
  row.rewindSupported = !!DRIVERS[s.driver]?.canRewind && !s.external && !s.nativeSocket && !s.nativeCli && !s.shared && !s.rewindFailure;
  // SessionUpdates needs a snapshot when the owner dismisses a failure in place.
  if (s.recovery) row.recovery = { ...s.recovery };
  // This machine can compact a big, cold history before a send (idle-history.js).
  if (s.driver === 'claude' && !s.external && !s.nativeSocket && !s.nativeCli) row.compactFirst = true;
  if (typeof s.title === 'string' && /\[(?:Image|Pasted text) #/.test(s.title)) row.title = bareTitle(s.title) || s.title;
  return row;
}

/** The chats that work or wait for the owner, and the newest others, in list order. */
export function firstRows(sessions, count) {
  const now = (s) => !s.archived && (s.pinnedAt || s.pending || s.recovery && !s.recovery.dismissed || ['working', 'starting', 'blocked'].includes(s.status));
  const rest = sessions.filter((s) => !now(s) && !s.archived).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).slice(0, count);
  const keep = new Set([...sessions.filter(now), ...rest]);
  // A second trip for a few rows costs more than the rows.
  return sessions.length - keep.size > 10 ? sessions.filter((s) => keep.has(s)) : sessions;
}
