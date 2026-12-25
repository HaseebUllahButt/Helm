import { deviceToken, loadNetwork } from '@helm/protocol/network';
import { db } from './db.js';

// A passkey restores one existing device on this home. Removing the device
// invalidates it on every home, including one that was offline at removal.
db.exec(`CREATE TABLE IF NOT EXISTS passkeys (
  network TEXT NOT NULL, origin TEXT NOT NULL, device TEXT NOT NULL,
  id TEXT PRIMARY KEY, public_key BLOB NOT NULL, counter INTEGER NOT NULL,
  UNIQUE (network, origin, device)
)`);
const registered = db.prepare('SELECT id FROM passkeys WHERE network=? AND origin=? AND device=?');
const find = db.prepare('SELECT * FROM passkeys WHERE network=? AND origin=? AND id=?');
const save = db.prepare('INSERT OR IGNORE INTO passkeys VALUES (?, ?, ?, ?, ?, ?)');
const advance = db.prepare('UPDATE passkeys SET counter=? WHERE id=? AND counter=?');
const remove = db.prepare('DELETE FROM passkeys WHERE network=? AND origin=? AND device=?');
export const forgetPasskey = db.prepare('DELETE FROM passkeys WHERE network=? AND device=?');

const pending = new Map();
const timeout = 120_000;
const denied = { error: 'Helm could not verify this passkey. Try again or use a pairing link.' };

export async function passkeyRequest(net, origin, device, action, body, reply) {
  if (!origin?.startsWith('https://') || !net || net.revoked[net.self] || !body) return reply(403, denied);
  const rpID = new URL(origin).hostname;
  const scope = [net.id, origin, device];
  if (device) {
    if (action === 'remove') remove.run(...scope);
    const saved = !!registered.get(...scope);
    if (action === 'status' || action === 'remove') return reply(200, { saved });
    if (saved) return reply(409, { error: 'This device already has a passkey.' });
  }
  const webauthn = await import('@simplewebauthn/server');
  if (action === 'register' || action === 'login') {
    const { proofKey } = body;
    if (!device && (typeof proofKey !== 'string' || !proofKey || proofKey.length > 512)) return reply(400, denied);
    const options = device
      ? await webauthn.generateRegistrationOptions({
        rpName: 'Helm', rpID, timeout,
        userName: net.devices[device].label + ' · ' + device.slice(0, 6),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      })
      : await webauthn.generateAuthenticationOptions({ rpID, timeout, userVerification: 'required' });
    // Bind the new browser key before the phone approves the challenge.
    const now = Date.now();
    for (const [id, entry] of pending) {
      if (entry.expires > now && pending.size < 1024) break;
      pending.delete(id);
    }
    pending.set(options.challenge, { network: net.id, origin, device, proofKey: device ? null : proofKey, expires: now + timeout });
    return reply(200, options);
  }

  const { challenge, response } = body;
  const request = pending.get(challenge);
  pending.delete(challenge);
  if (!request || request.network !== net.id || request.origin !== origin || request.device !== device
    || request.expires <= Date.now() || typeof response?.id !== 'string') return reply(403, denied);
  const checks = {
    response, expectedChallenge: challenge, expectedOrigin: origin,
    expectedRPID: rpID, requireUserVerification: true,
  };
  const active = (id) => {
    const current = loadNetwork();
    return current?.id === net.id && current.self === net.self && !current.revoked[current.self]
      && current.devices[id] && !current.revoked[id] ? current : null;
  };
  if (device) {
    const result = await webauthn.verifyRegistrationResponse(checks).catch(() => null);
    if (!result?.verified || !active(device) || registered.get(...scope)) return reply(403, denied);
    const key = result.registrationInfo.credential;
    if (!save.run(...scope, key.id, key.publicKey, key.counter).changes) return reply(403, denied);
    return reply(200, { saved: true });
  }
  const key = find.get(net.id, origin, response.id);
  if (!key || !active(key.device)) return reply(403, denied);
  const result = await webauthn.verifyAuthenticationResponse({
    ...checks, credential: { id: key.id, publicKey: key.public_key, counter: key.counter },
  }).catch(() => null);
  const current = active(key.device);
  if (!result?.verified || !current || !advance.run(result.authenticationInfo.newCounter, key.id, key.counter).changes) {
    return reply(403, denied);
  }
  const token = deviceToken(current, key.device, request.proofKey);
  return reply(200, { token, deviceId: key.device });
}
