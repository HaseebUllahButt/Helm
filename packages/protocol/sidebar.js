// The hub and daemon on a machine share this copy. Only the version travels
// on a normal reconnect. A machine missing the picture asks for it once.
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR, MAX_CLOCK_SKEW_MS, assertWritableDirectory, loadNetwork } from './network.js';

const file = join(HELM_DIR, 'sidebar.json');
const listeners = new Set();
let network, current;

const validVersion = v => typeof v === 'string' && /^\d{13}-[a-f0-9]{16}$/.test(v)
  && Number(v.slice(0, 13)) <= Date.now() + MAX_CLOCK_SKEW_MS;

function validLook(look) {
  // Keep future scene and lighting names intact on an older machine.
  const name = s => typeof s === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(s);
  return look && name(look.scene) && name(look.light)
    && ['small', 'medium', 'large'].includes(look.size) && typeof look.motion === 'boolean'
    && Number.isFinite(look.position) && look.position >= 0 && look.position <= 100
    && (look.scene === 'photo'
      ? typeof look.photo === 'string' && /^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+=*$/.test(look.photo)
      : look.photo === undefined);
}

function valid(record) {
  return record && record.network === network && validVersion(record.version)
    && JSON.stringify(record).length <= 2 * 1024 * 1024 && validLook(record.look);
}

export function readSidebar() {
  const id = loadNetwork()?.id;
  if (network !== id) {
    network = id;
    current = null;
    if (id) {
      try {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        if (valid(saved)) current = saved;
      } catch (error) { if (error.code !== 'ENOENT') console.warn('[helm] Cannot read the sidebar:', error.message); }
    }
  }
  return current;
}

export function watchSidebar(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function store(record, source) {
  assertWritableDirectory();
  const temporary = file + '.' + randomBytes(6).toString('hex');
  try {
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally { rmSync(temporary, { force: true }); }
  current = record;
  for (const listener of listeners) listener(record, source);
  return record;
}

// An imported browser setting is a fallback. It must never beat a real
// save, even if the phone went offline before it read the fallback.
const imported = version => version?.startsWith('0000000000001-');
export function saveSidebar({ look, base, seen, legacy }, source) {
  const previous = readSidebar();
  if (!network) throw new Error('Connect to Helm to save the sidebar.');
  if (legacy && previous) return previous;
  if (base !== undefined && previous && !imported(previous.version) && previous.version > base) return previous;
  // When a device switches hubs its last read can be ahead of this hub.
  // Imported local choices always sort before explicit saves.
  const time = v => validVersion(v) ? Number(v.slice(0, 13)) : 0;
  const at = legacy && !previous ? 1 : Math.max(Date.now(), time(previous?.version) + 1, time(seen) + 1);
  const record = { network, version: String(at).padStart(13, '0') + '-' + randomBytes(8).toString('hex'), look };
  if (!valid(record)) throw new Error('Cannot save the sidebar. Try a smaller picture.');
  return store(record, source);
}

export function sidebarVersion() {
  return { version: readSidebar()?.version ?? '' };
}

export function syncSidebar(message, reply) {
  const ours = readSidebar();
  const version = ours?.version ?? '';
  const theirs = message.record?.version ?? message.version;
  if (!network || theirs === version || !(theirs === '' || validVersion(theirs))) return;
  if (theirs < version) return reply({ record: ours });
  if (!message.record) return reply({ version });
  if (valid(message.record)) store(message.record);
}
