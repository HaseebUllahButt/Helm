import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './network.js';

/**
 * When the owner last used Helm in a browser on this machine.
 *
 * The hub notes it when the app served by this machine itself (over
 * loopback, signed in as a device, never a machine credential) asks for
 * something only a person does: start a chat, type, answer. Agents ask
 * which machine the owner sits at (`helm forward` with no --to), so the
 * local link they give opens where the owner is.
 */
const FILE = () => join(HELM_DIR, 'owner-seen.json');
// Rare writes: a few per minute are enough to pick a machine.
const EVERY_MS = 20_000;
let last = 0;

/** Methods only a person sends from the app. */
export const OWNER_METHODS = new Set([
  'session.start', 'session.input', 'session.deliver', 'session.answer',
  'session.send-now', 'session.interrupt', 'session.stop-command', 'session.attach',
]);

export function noteOwnerSeen(now = Date.now()) {
  if (now - last < EVERY_MS) return;
  last = now;
  try {
    const tmp = `${FILE()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ at: now }) + '\n', { mode: 0o600 });
    renameSync(tmp, FILE());
  } catch { /* a hint, never worth a failure */ }
}

export function ownerSeenAt() {
  try {
    const at = Number(JSON.parse(readFileSync(FILE(), 'utf8'))?.at);
    return Number.isFinite(at) && at > 0 ? at : null;
  } catch { return null; }
}

/**
 * The device the owner last drove a chat on this machine with, whatever way
 * its request came (this hub, another one, a direct channel). A phone never
 * shows up in `ownerSeenAt`, and a localhost link opens nothing there.
 */
const DEVICE_FILE = () => join(HELM_DIR, 'owner-device.json');
let lastDeviceNote = { id: null, at: 0 };

export function noteOwnerDevice(device, now = Date.now()) {
  if (!device?.id || (lastDeviceNote.id === device.id && now - lastDeviceNote.at < EVERY_MS)) return;
  lastDeviceNote = { id: device.id, at: now };
  try {
    const name = String(device.label || 'device').slice(0, 80);
    const tmp = `${DEVICE_FILE()}.tmp`;
    // The app names a device after its system when it pairs ("Android Chrome").
    writeFileSync(tmp, JSON.stringify({ at: now, name, phone: /android|iphone|ipad|phone/i.test(name) }) + '\n', { mode: 0o600 });
    renameSync(tmp, DEVICE_FILE());
  } catch { /* a hint, never worth a failure */ }
}

export function ownerDevice() {
  try {
    const { at, name, phone } = JSON.parse(readFileSync(DEVICE_FILE(), 'utf8'));
    return Number.isFinite(at) && at > 0 ? { at, name: String(name), phone: phone === true } : null;
  } catch { return null; }
}

/** The newest of what each machine noted. */
export const lastDevice = (notes) => notes.filter((d) => d?.at > 0).sort((a, b) => b.at - a.at)[0] ?? null;

/** For tests: forget the last write, so the next note is written. */
export const resetOwnerSeen = () => { last = 0; lastDeviceNote = { id: null, at: 0 }; };
