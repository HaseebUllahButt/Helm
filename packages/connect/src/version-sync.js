import { M } from '@helm/protocol';
import { recentCommits } from './update.js';

/** Automatic updates come from the owner's machines; GitHub needs a request. */
export async function synchronizeVersion({ running, currentVersion, rebuildIfCommitted,
  rebuildStaleApp, syncFromBundle, net, id, rpc, told = new Set(), differ = new Map() }) {
  const mine = await currentVersion();
  if (!mine) return { note: { reason: 'Cannot determine the installed Helm version.' } };
  if (mine.dirty) return { note: { reason: 'Local changes are blocking automatic updates. Save and publish them to update every machine.' } };
  if (running && mine.full !== running) {
    const result = await rebuildIfCommitted(running);
    if (result.updated || result.reason === 'an update is already running') return { ...result, note: null };
  }
  // The checkout can move during an update's build or restart; the app then
  // lags the code it runs, and nothing else would rebuild it.
  if (running && mine.full === running) await rebuildStaleApp?.(running).catch(() => {});
  const peers = await Promise.all(Object.keys(net.machines ?? {}).filter((peer) => peer !== id).map((peer) =>
    rpc(net, peer, M.ENV_INFO, {}, { timeout: 8000, budget: 8000 })
      .then((info) => ({ id: peer, name: info.name, v: info.version }), () => null)));
  const newer = peers.filter((p) => p?.v?.full && p.v.full !== mine.full && p.v.time > mine.time)
    .sort((a, b) => b.v.time - a.v.time);
  // This machine runs a version that others lack: tell them now, once per
  // version, so they need not wait for their next round.
  if (running && mine.full === running) {
    for (const peer of peers) {
      if (!peer?.v?.full || peer.v.full === mine.full || !(peer.v.time < mine.time) || told.has(`${peer.id} ${mine.full}`)) continue;
      told.add(`${peer.id} ${mine.full}`);
      rpc(net, peer.id, M.ENV_NEWER, { full: mine.full, time: mine.time }, { timeout: 8000, budget: 8000 }).catch(() => {});
    }
  }
  let divergence = null, fetchError = null, have = null;
  const diverged = (peer, result) => {
    divergence ??= { ...result, note: { diverged: true, with: peer.name ?? peer.id } };
  };
  for (const peer of newer) {
    // Two saved versions that differ do so until one machine saves another.
    // Asking again would send the same commits on every check.
    const pair = `${mine.full} ${peer.v.full}`;
    if (differ.has(pair)) { diverged(peer, differ.get(pair)); continue; }
    let bundle;
    have ??= [...new Set([mine.full, ...await recentCommits(mine.dir)])];
    try { ({ bundle } = await rpc(net, peer.id, M.ENV_BUNDLE, { have }, { timeout: 120_000, budget: 120_000 })); }
    catch (error) { fetchError = error; continue; }
    if (!bundle) continue;
    const result = await syncFromBundle(bundle);
    if (result.diverged) {
      differ.set(pair, result);
      diverged(peer, result);
      continue;
    }
    // An update may have started or changed the checkout. Never try another
    // bundle after any result other than a proven divergence.
    return { ...result, note: result.updated || result.reason === 'an update is already running' ? null : { reason: result.reason } };
  }
  if (divergence) return divergence;
  if (fetchError) throw fetchError;
  return { note: null };
}
