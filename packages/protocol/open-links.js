import { mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, chmodSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { HELM_DIR } from './network.js';

/**
 * One-use local links that stand in for a secret URL on a command line.
 *
 * A browser is started with its URL as an argument, and every account on the
 * computer can read a program's arguments (`ps`). A URL that holds a sign-in
 * ticket or a screen key must therefore not go there. Instead the secret URL
 * is saved here under a random ID, and the browser opens
 * http://127.0.0.1:<port>/api/open/<id>. The hub sends it on to the saved URL
 * once, within a minute, and only to a caller that runs as Helm's own user
 * (apps/relay/src/peer-user.js). Another account can read the ID, but its
 * request is refused.
 */
const DIR = () => join(HELM_DIR, 'open-links');
const LIFE_MS = 60_000;
const ID = /^[a-f0-9]{32}$/;

export function saveOpenLink(url, now = Date.now()) {
  const dir = DIR();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    try { if (now - statSync(join(dir, name)).mtimeMs > LIFE_MS) rmSync(join(dir, name), { force: true }); } catch { /* gone */ }
  }
  const id = randomBytes(16).toString('hex');
  writeFileSync(join(dir, id), JSON.stringify({ url, expires: now + LIFE_MS }), { mode: 0o600 });
  return id;
}

/** The saved URL for `id`, removed as it is read. Null when unknown, used or old. */
export function takeOpenLink(id, now = Date.now()) {
  if (!ID.test(String(id))) return null;
  // Rename first: only one of two requests at the same moment can win it.
  const file = join(DIR(), id);
  const taken = `${file}.taken-${randomBytes(6).toString('hex')}`;
  try { renameSync(file, taken); } catch { return null; }
  let record = null;
  try { record = JSON.parse(readFileSync(taken, 'utf8')); } catch { /* bad file */ }
  rmSync(taken, { force: true });
  if (!record || typeof record.url !== 'string' || !(record.expires > now)) return null;
  return record.url;
}

/** The address a browser on this computer opens instead of `url`. */
export function localOpenUrl(port, url) {
  return `http://127.0.0.1:${port}/api/open/${saveOpenLink(url)}`;
}
