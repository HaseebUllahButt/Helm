import { statSync } from 'node:fs';
import { liveWindows, pickRoomiest, roomLeft } from '@helm/protocol/balance';
import { accountKey, pickerPrefs } from './settings.js';
import { expand } from './paths.js';
import { markShown } from './delegation.js';

export function checkChatFolder(cwd) {
  const path = expand(cwd);
  try { if (statSync(path).isDirectory()) return; }
  catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
  }
  throw Object.assign(new Error(`Helm cannot find the chat folder: ${path}. Choose a folder on this machine.`),
    { code: 'chat_folder_missing', deliveryNotSent: true });
}

/** Pick another visible login with a known sign-in and room to work. */
export const launchLimitReached = (windows, now = Date.now()) => liveWindows(windows, now).some(w => w.used >= 100);

export function launchAccount(wanted, profiles, statuses, windows, now = Date.now()) {
  const signedOut = statuses.get(wanted.id) === 'unauthenticated';
  const limited = launchLimitReached(windows(wanted), now);
  if (!signedOut && !limited) return { profile: wanted };
  const shown = new Set(markShown(profiles.map(profile => ({ id: profile.id, available: statuses.get(profile.id) !== 'unauthenticated' })), profiles, pickerPrefs().hidden)
    .filter(row => row.shown).map(row => row.id));
  const candidates = profiles.filter(profile => shown.has(profile.id) && !profile.disabled && profile.engine === wanted.engine
    && accountKey(profile) !== accountKey(wanted) && statuses.get(profile.id) === 'authenticated'
    && !launchLimitReached(windows(profile), now) && (!limited || roomLeft(windows(profile), now) > 0));
  const rows = candidates.map(profile => ({ key: profile.id, engine: profile.engine, windows: windows(profile) }));
  const chosen = candidates.find(profile => profile.id === pickRoomiest(rows, now)?.key);
  if (chosen) return { profile: chosen, notice: signedOut
    ? `Helm used ${chosen.id} because ${wanted.id} is signed out.`
    : `Helm used ${chosen.id} because ${wanted.id} reached its limit.` };
  throw Object.assign(new Error(signedOut
    ? `${wanted.id} is signed out. Sign in on this machine and try again.`
    : `${wanted.id} reached its usage limit. Wait for it to reset, or choose another account.`),
  { code: signedOut ? 'account_sign_in' : 'account_limit' });
}

export function launchModel(requested, catalog, preferred) {
  const list = catalog?.selectableModels;
  if (!requested || !list?.length || list.includes(requested)) return { model: requested };
  // A saved model can work before a provider lists it. Only a known
  // sign-in failure rules it out before the driver gets a chance to try it.
  if (requested === preferred && !catalog.signedOut?.some(id => requested.startsWith(`${id}/`))) return { model: requested };
  if (!requested.includes('/') && list.filter(value => value.endsWith(`/${requested}`)).length === 1) return { model: requested };
  const model = [preferred, catalog.startModel, catalog.default].find(value => list.includes(value)) ?? list[0];
  return { model, notice: `Helm used ${model} because this account cannot use ${requested}.` };
}
