import { passkeyRequest } from './passkeys.js';
import { phoneRequest, phoneInfo } from './phone-control.js';
import { forgetDevice } from './forget-device.js';
import { timingSafeEqual } from 'node:crypto';
import { gzip } from 'node:zlib';
import { q, now, newId, newInviteCode, pushRows, noteSeen, seenTimes } from './db.js';
import {
  loadNetwork, saveNetwork, roster, mergeRoster, issueDevice, revoke,
  authenticate, allEndpoints, localKey, deviceToken,
  hubHelloAnswer, issueChallenge, HELLO_PATH, sanitizeRoster, hubTrust, signNetworkProof, checkDeviceRequest,
  admitMachine, stillMember,
} from '@helm/protocol/network';
import { possibleWakers, wakeState } from '@helm/protocol/wake-state';
import { ROLE } from '@helm/protocol/identity';
import { fanOut } from './notify.js';
import { desktop } from './desktop-notify.js';
import { sameUserPeer } from './peer-user.js';
import { takeOpenLink } from '@helm/protocol/open-links';

/** Compare two secrets without leaking where they first differ. */
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

const LOOPBACK_HOST = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\])(:\d+)?$/;

// A public Helm page can inherit this computer's membership, but only if
// its exact origin is already an address in this computer's network.
/** A request a proxy passed on: it can come over loopback from anywhere. */
export const forwarded = (req) => Object.keys(req.headers).some(k => k === 'forwarded' || k.startsWith('x-forwarded-'));

/** A page served to this computer's own browser, not one proxied from outside. */

function localPage(req) {
  if (forwarded(req)) return false;
  if (!isLoopback(req) || !LOOPBACK_HOST.test(String(req.headers.host))) return false;
  if (!sameUserPeer(req)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return LOOPBACK_HOST.test(new URL(origin).host); } catch { return false; }
}

function desktopOrigin(req, net) {
  if (forwarded(req) || !isLoopback(req) || !LOOPBACK_HOST.test(String(req.headers.host))) return null;
  if (!sameUserPeer(req)) return null;
  const origin = req.headers.origin;
  if (!origin || !net) return null;
  return allEndpoints(net).some((endpoint) => {
    try { const url = new URL(endpoint); return url.protocol === 'https:' && url.origin === origin; } catch { return false; }
  }) ? origin : null;
}

function localSignIn(net, label, proofKey) {
  const remembered = q.localDeviceGet.get()?.device_id;
  const existing = remembered ? deviceToken(net, remembered, proofKey) : null;
  const { id, token } = existing
    ? { id: remembered, token: existing }
    : issueDevice(net, label || 'this machine', proofKey);
  if (!existing) q.localDeviceSet.run(id);
  return { token, deviceId: id, network: net.id, endpoints: allEndpoints(net), trust: hubTrust(net), local: true };
}

function confirmNetwork(net) {
  if (net.provisional) { delete net.provisional; saveNetwork(net); }
}

const INVITE_TTL_MS = 10 * 60 * 1000;

/** Wrong passwords a login window survives before it is burned. */
const MAX_PASSWORD_ATTEMPTS = 10;

/**
 * Invite guesses allowed across all callers, per minute.
 *
 * An invite code is 40 bits, so this is not what makes guessing one hopeless;
 * it is what stops a hub spending its life answering someone who is trying
 * anyway. Global rather than per-address on purpose: behind Caddy every
 * request shares one remote address, so a per-address bucket is a global one
 * that only looks careful.
 */
const MAX_JOIN_ATTEMPTS = 30;
const JOIN_WINDOW_MS = 60 * 1000;
let joinAttempts = [];

const joinAllowed = () => {
  const cutoff = now() - JOIN_WINDOW_MS;
  joinAttempts = joinAttempts.filter((t) => t > cutoff);
  if (joinAttempts.length >= MAX_JOIN_ATTEMPTS) return false;
  joinAttempts.push(now());
  return true;
};

/**
 * How long a login password stays usable.
 *
 * Short on purpose. The password only has to survive the walk from the
 * terminal that printed it to the phone that types it; after that the device
 * holds a durable token and never needs it again.
 */
export const PASSWORD_TTL_MS = Number(process.env.HELM_PASSWORD_TTL_MS || 10 * 60 * 1000);
const MIN_PASSWORD_TTL_MS = 60 * 1000;
const MAX_PASSWORD_TTL_MS = 15 * 60 * 1000;

const passwordTtl = (value) => {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return PASSWORD_TTL_MS;
  return Math.min(MAX_PASSWORD_TTL_MS, Math.max(MIN_PASSWORD_TTL_MS, requested));
};

export const SECURITY_HEADERS = {
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    // blob: is not optional: the composer decodes a picked photo locally
    // before sending it, and without this every attachment failed with "the
    // browser could not decode it" - the CSP, not the file.
    "img-src 'self' data: blob:",
    "connect-src 'self' https: wss: http: ws:",
    // Live canvas pages use their own sandbox; saved visuals keep their stricter policy.
    "frame-src 'self' https: http:",
    "frame-ancestors 'none'",
  ].join('; '),
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // The composer's dictation mic needs getUserMedia, which an empty
  // microphone policy would forbid even to this page itself - (self) keeps
  // it for the app and denies it to anything it embeds.
  'permissions-policy': 'camera=(), microphone=(self), geolocation=()',
};

/**
 * Open a fresh login window.
 *
 * This used to revoke every device token as well, which was a mistake: the
 * hub rotates on every start, so restarting it - a reboot, a crash, a code
 * change - silently signed out every phone in the network. A password and a
 * paired device are different kinds of thing with different lifetimes, and
 * conflating them made the durable one as fragile as the temporary one.
 * Devices now leave only when you remove them.
 */
export function rotatePassword(password, ttl = PASSWORD_TTL_MS) {
  const value = password || newId(6);
  const expiresAt = now() + ttl;
  q.authSet.run(value, expiresAt, now());
  return { password: value, expiresAt };
}

function currentPassword() {
  const row = q.authGet.get();
  if (!row || row.expires_at < now()) return null;
  return row.password;
}

/**
 * Is this request from the machine itself?
 *
 * The socket's own address is the only thing worth trusting here - a header
 * saying "I am 127.0.0.1" is written by whoever sent it. `::ffff:127.0.0.1`
 * is the same address seen through a dual-stack socket.
 */
export function isLoopback(req) {
  const addr = req.socket?.remoteAddress;
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
    || addr.startsWith('127.');
};

/**
 * Which cross-origin pages may read an answer from this hub.
 *
 * Something is needed here: a device paired at the VM keeps the VM's origin
 * while probing every other hub in the network, and those are cross-origin
 * requests that have to work. `*` was too much, though - it let every page the
 * owner happens to visit reach this hub, on loopback and across the LAN, and
 * read what came back.
 *
 * So the origin is reflected only when it is somewhere this network actually
 * lives: loopback, or an address the roster advertises. Deliberately *not*
 * "whatever host this request was addressed to" - that sounds equivalent and
 * is not, because in a DNS rebinding attack the browser puts the attacker's
 * own name in both headers, and a hub comparing them to each other would
 * agree with itself and let the page straight in.
 *
 * Nothing legitimate needs the looser rule: the app only ever learns an
 * address from the roster, and a page talking to the hub that served it is
 * same-origin, which asks no permission of anybody. A request with no Origin
 * at all - curl, the CLI, another daemon - needs no header and gets none;
 * CORS is a browser rule and nothing else has ever consulted it.
 */
function allowedOrigin(req, net) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return null;

  let host;
  try { ({ host } = new URL(origin)); } catch { return null; }
  if (!host) return null;

  if (/^(127\.\d+\.\d+\.\d+|\[::1\]|localhost)(:\d+)?$/.test(host)) return origin;

  for (const endpoint of net ? allEndpoints(net) : []) {
    try { if (new URL(endpoint).origin === origin) return origin; } catch { /* not a URL */ }
  }
  return null;
}

const reply = (res, code, body, origin = null) => {
  const text = JSON.stringify(body);
  const headers = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    // Origin decides the body's audience, so it decides the cached copy too.
    vary: 'Origin, Accept-Encoding',
    ...(origin ? {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'content-type, authorization, x-helm-proof',
      'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    } : {}),
    ...SECURITY_HEADERS,
  };
  // The web route is the app's backup for reads, and a page of chat history
  // can be 1 MB of JSON. Compress it for a client that accepts that.
  if (text.length < 1024 || !/\bgzip\b/.test(res.req?.headers?.['accept-encoding'] ?? '')) {
    res.writeHead(code, headers);
    res.end(text);
    return;
  }
  gzip(text, { level: 6 }, (error, zipped) => {
    if (res.headersSent || res.destroyed) return;
    if (error) { res.writeHead(code, headers); res.end(text); return; }
    res.writeHead(code, { ...headers, 'content-encoding': 'gzip' });
    res.end(zipped);
  });
};

export const readBody = (req, maxBytes = 1_000_000) =>
  new Promise((resolve, reject) => {
    let chunks = [];
    let byteLength = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onError);
      req.off('close', onClose);
    };

    const rejectAndRelease = (error, { drain = false } = {}) => {
      if (settled) return;
      settled = true;
      chunks = null;
      byteLength = 0;
      // Keep the end, error, and close listeners until the incoming request
      // terminates. Oversized bodies are drained without retaining their data,
      // and any late stream error remains handled.
      req.off('data', onData);
      req.off('aborted', onAborted);
      reject(error);
      if (drain) req.resume();
    };

    const onData = (chunk) => {
      if (settled) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      byteLength += bytes.length;
      if (byteLength > maxBytes) {
        rejectAndRelease(new Error('body too large'), { drain: true });
        return;
      }
      chunks.push(bytes);
    };

    const onEnd = () => {
      if (settled) {
        cleanup();
        return;
      }
      const bytes = Buffer.concat(chunks, byteLength);
      chunks = null;
      byteLength = 0;
      try {
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const body = raw ? JSON.parse(raw) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected an object');
        settled = true;
        cleanup();
        resolve(body);
      } catch {
        settled = true;
        cleanup();
        reject(new Error('invalid json'));
      }
    };

    const onAborted = () => {
      rejectAndRelease(new Error('request aborted'));
    };

    const onError = (error) => {
      rejectAndRelease(error);
      // A stream can emit an error after it was rejected for size. Keep this
      // listener through close so it is consumed, then release all listeners.
    };

    const onClose = () => {
      if (!settled && !req.complete) rejectAndRelease(new Error('request aborted'));
      cleanup();
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('aborted', onAborted);
    req.on('error', onError);
    req.on('close', onClose);
  });

export const clientTokenFrom = (header) => {
  const m = /^Bearer\s+(.+)$/i.exec(header || '');
  return m ? m[1] : null;
};

/**
 * Identify a bearer.
 *
 * The roster is re-read per call rather than cached. It is a few hundred
 * bytes, requests are rare (the WebSocket carries the real traffic), and it
 * means a revocation from the CLI or another process takes effect on the very
 * next request instead of whenever this process happened to reload.
 */
export function identify(token, req, proof) {
  const net = loadNetwork();
  if (!net || net.revoked?.[net.self]) return null;
  const claims = authenticate(net, token);
  if (claims && req) {
    const path = new URL(req.url, 'http://localhost').pathname.replace(/^\/helm(?=\/)/, '');
    // The proof first: to see whether the caller is on this computer, the
    // system lists every connection, which held all requests 5 to 20 ms for
    // each `helm` command. A machine needs neither.
    if (!checkDeviceRequest(net, claims, proof ?? req.headers['x-helm-proof'], req.method, path) && !localPage(req)) return null;
  }
  return claims ? { net, claims } : null;
}

/** Machines, with their live-connection state and cached description. */
export function listMachines(online) {
  const net = loadNetwork();
  if (!net) return [];
  const wake = wakeState.records(net);
  return Object.values(net.machines).map((m) => {
    const cached = q.stateGet.get(m.id);
    const wakeVia = possibleWakers(wake, m.id, net.self);
    return {
      id: m.id,
      name: m.name,
      // What the machine is for; absent on records from before kinds existed.
      kind: m.kind ?? null,
      self: m.id === net.self,
      online: online.has(m.id),
      lastSeen: cached?.last_seen ?? null,
      info: online.get?.(m.id)?.info ?? JSON.parse(cached?.info || '{}'),
      endpoints: m.endpoints ?? [],
      ...(wakeVia.length ? { wakeVia } : {}),
      createdAt: m.addedAt,
    };
  });
}

/**
 * Tell every subscribed device that another one just paired.
 *
 * Best effort and never in the way of the login it reports on: the pairing
 * has already happened, and a push service being slow must not hold a phone
 * on the sign-in screen. The new device has no subscription yet, so it cannot
 * be woken by its own arrival.
 */
function announceNewDevice(device, restored = false) {
  if (!device) return;
  fanOut(pushRows(loadNetwork()), {
    tag: `device-paired-${device.id}`,
    title: restored ? 'Passkey used to sign in' : 'A new device paired',
    view: 'devices', // where tapping it should land
    body: `${device.label} can now control your machines. Not you? Open Devices and remove it.`,
  }, {
    drop: (endpoint) => q.pushDelete.run(endpoint),
    log: (line) => console.error(`[helm] ${line}`),
  }).catch(() => {});
}

// These calls return snapshots. Mutations must use the live, acknowledged
// transport so a reconnect/hedge can never submit an action twice.
const HTTP_READ_METHODS = new Set([
  'session.events', 'session.messages', 'session.visual', 'session.photo', 'session.list', 'session.commands',
  'model.list', 'env.info', 'session.watch', 'session.unwatch',
  'project.list', 'net.routes',
]);

export function makeHttpHandler({ online, kick, connectedDevices = () => new Set(), callEnv, guests }) {
  // A desktop opens the public website after joining. A browser that
  // blocks loopback can still prove it came from that computer. Keep this
  // separate from the phone password and never reuse a machine invite.
  const browserTickets = new Map();
  return async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    // Worked out once and bound into every answer below, so no route can
    // forget it and quietly go back to answering everyone.
    const origin = allowedOrigin(req, loadNetwork());
    const json = (r, code, body) => reply(r, code, body, origin);

    // A secret link for this computer's own browser, kept off the command
    // line (@helm/protocol/open-links). Checked before it is spent, so a
    // refused caller cannot use up the owner's link.
    const opening = /^\/api\/open\/([a-f0-9]{32})$/.exec(path);
    if (opening && req.method === 'GET') {
      if (forwarded(req) || !isLoopback(req) || !LOOPBACK_HOST.test(String(req.headers.host)) || !sameUserPeer(req)) {
        return reply(res, 403, { error: 'only a browser of this computer\'s owner may open that' });
      }
      const target = takeOpenLink(opening[1]);
      if (!target) return reply(res, 410, { error: 'This link was used or is too old. Run the command again.' });
      res.writeHead(302, { location: target, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...SECURITY_HEADERS });
      return res.end();
    }

    if (path === '/api/auth/desktop') {
      const trusted = desktopOrigin(req, loadNetwork());
      if (!trusted) return reply(res, 403, { error: 'this page is not in this computer\'s network' });
      if (req.method === 'OPTIONS') {
        if (req.headers['access-control-request-private-network'] === 'true') {
          res.setHeader('access-control-allow-private-network', 'true');
        }
        return reply(res, 204, {}, trusted);
      }
      if (req.method !== 'POST') return reply(res, 405, { error: 'POST required' }, trusted);
      const body = await readBody(req).catch(() => ({}));
      const net = loadNetwork();
      if (!desktopOrigin(req, net)) return reply(res, 403, { error: 'this page is not in this computer\'s network' });
      if (body.network !== net.id) {
        return reply(res, 409, { error: 'this computer belongs to a different network' }, trusted);
      }
      if (body.proofKey !== undefined && (typeof body.proofKey !== 'string' || body.proofKey.length > 512)) {
        return reply(res, 400, { error: 'Send a valid browser key.' }, trusted);
      }
      return reply(res, 200, localSignIn(net, body.label, body.proofKey), trusted);
    }

    if (req.method === 'OPTIONS') return json(res, 204, {});

    // -------------------------------------------------- unauthenticated routes

    // The hub goes first: a machine dialling us sends a nonce, we MAC it
    // with the network key and hand back a challenge its credential must
    // answer. Unauthenticated by nature - it is how the caller decides
    // whether we are worth authenticating to. See hubCredential.
    if (path === HELLO_PATH && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const net = loadNetwork();
      if (!net) return json(res, 503, { error: 'this machine is not in a network yet' });
      const nonce = typeof body?.nonce === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(body.nonce) ? body.nonce : null;
      if (!nonce) return json(res, 400, { error: 'nonce required' });
      return json(res, 200, hubHelloAnswer(net, nonce));
    }

    if (path === '/api/hub/identity' && req.method === 'POST') {
      const body = await readBody(req, 4096).catch(() => ({}));
      const net = loadNetwork();
      if (!net || net.revoked?.[net.self]) return json(res, 403, { error: 'This machine is no longer a network member.' });
      if (typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(body.nonce)) return json(res, 400, { error: 'Send a valid challenge.' });
      return json(res, 200, signNetworkProof(net, 'hub-identity', {
        nonce: body.nonce, network: net.id, challenge: issueChallenge(), key: net.machines[net.self]?.codeSignPubkey,
      }));
    }

    if (path === '/api/health') {
      const net = loadNetwork();
      // `machine`: which of the network's machines this is, so the app window
      // on it can open a terminal here (Ctrl+Alt+T) with nothing selected.
      return json(res, 200, { ok: true, network: net?.id ?? null, machine: net?.self ?? null });
    }

    // The local key, for a page this machine itself is serving. `helm open`
    // used to be the only way it reached a browser; this makes opening
    // 127.0.0.1:8787 sign itself in with nothing to type.
    //
    // Held to the claim actually being made: the request must arrive over
    // loopback, be addressed to a loopback name, and not be a cross-site
    // fetch - Caddy on a public machine forwards internet requests that look
    // local to the socket but carry its public host, and a browser blocks a
    // foreign site from reading a response with no CORS headers anyway.
    if (path === '/api/auth/local' && req.method === 'POST') {
      //
      // The host is matched whole. A prefix match let `localhost.evil.com`
      // through: DNS-rebind that name to 127.0.0.1 and the attacker's page is
      // same-origin with this route, reads the key, and trades it for a
      // device token every machine accepts.
      const LOOPBACK = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\])(:\d+)?$/;
      const localHost = LOOPBACK.test(String(req.headers.host));
      const site = req.headers['sec-fetch-site'];
      const sameSite = !site || site === 'same-origin' || site === 'none';
      let localOrigin = true;
      if (req.headers.origin) {
        try { localOrigin = LOOPBACK.test(new URL(req.headers.origin).host); } catch { localOrigin = false; }
      }
      if (!isLoopback(req) || forwarded(req) || !localHost || !sameSite || !localOrigin || !sameUserPeer(req)) {
        res.writeHead(403, { 'content-type': 'application/json', ...SECURITY_HEADERS });
        return res.end(JSON.stringify({ error: 'only a page served by this machine may do that' }));
      }
      res.writeHead(200, {
        'content-type': 'application/json', 'cache-control': 'no-store', ...SECURITY_HEADERS,
      });
      return res.end(JSON.stringify({ local: localKey() }));
    }

    const passkey = /^\/api\/passkey\/(register|save|status|remove|login|verify)$/.exec(path);
    if (passkey && req.method === 'POST') {
      const action = passkey[1];
      const signingIn = action === 'login' || action === 'verify';
      const caller = signingIn ? null : identify(clientTokenFrom(req.headers.authorization), req);
      if (!signingIn && caller?.claims.role !== ROLE.DEVICE) return json(res, 401, { error: 'Pair this device first.' });
      const body = await readBody(req, 64 * 1024).catch(() => null);
      const current = caller ? stillMember(caller.net, caller.claims) : loadNetwork();
      if (caller && !current) {
        return json(res, 403, { error: 'Pair this device again.' });
      }
      return passkeyRequest(current, origin, caller?.claims.sub, action, body, (code, result) => {
        if (result.token) {
          noteSeen(result.deviceId, now());
          announceNewDevice(current.devices[result.deviceId], true);
          result.endpoints = allEndpoints(current);
          result.trust = hubTrust(current);
        }
        return json(res, code, result);
      });
    }

    // Exchange the short-lived password for a durable device token. The token
    // is signed with the network key, so every machine in the network will
    // accept it - including ones that have never heard of this device.
    if (path === '/api/auth/login' && req.method === 'POST') {
      // Read the body first: this route saves the member list, and a copy from
      // before the wait would undo a removal made during it.
      const body = await readBody(req).catch(() => ({}));
      const net = loadNetwork();
      if (!net) return json(res, 503, { error: 'this machine is not in a network yet' });
      if (body.proofKey !== undefined && (typeof body.proofKey !== 'string' || body.proofKey.length > 512)) return json(res, 400, { error: 'Send a valid browser key.' });

      // A browser on the machine itself signs in with the local key instead of
      // a pairing password: anyone who can read that file can already read the
      // network key sitting beside it, so there is nothing left to protect by
      // sending them to another device for a link.
      //
      // Both halves are required. Loopback alone would be wrong - Caddy
      // terminates HTTPS and proxies to this hub over loopback, so a request
      // from the internet also arrives from 127.0.0.1 - and the key alone
      // would travel further than this machine.
      if (body.local && localPage(req) && safeEqual(body.local, localKey())) {
        // One credential for this machine's own browsers, not one per page
        // load. Every fresh profile, every cleared site-data and every token
        // this hub cut used to leave another permanent device in a roster that
        // gossips to the whole network, and no way to tell which was live.
        //
        // Re-issuing is safe precisely here: the caller proved it holds the
        // local key, and anyone who can read that can read the network key
        // beside it, so this hands back nothing they could not mint. If the
        // remembered device has since been removed, `deviceToken` says so and
        // a new one is issued - which is what makes pruning stick rather than
        // locking the owner out of their own machine.
        return json(res, 200, localSignIn(net, body.label, body.proofKey));
      }

      if (typeof body.password === 'string' && body.password.startsWith('desktop-')) {
        const ticket = browserTickets.get(body.password);
        browserTickets.delete(body.password);
        const current = loadNetwork();
        if (!ticket || !body.proofKey || ticket.expires <= now() || current?.id !== ticket.network ||
            current.revoked?.[current.self] || current.revoked?.[ticket.machine] || !current.machines[ticket.machine]) {
          return json(res, 403, { error: 'Open Helm again on the joined computer.' });
        }
        const { id, token } = issueDevice(current, body.label || 'this computer', body.proofKey);
        noteSeen(id, now());
        announceNewDevice(current.devices[id]);
        return json(res, 200, { token, deviceId: id, network: current.id, endpoints: allEndpoints(current), trust: hubTrust(current) });
      }

      const expected = currentPassword();
      if (!expected) {
        return json(res, 403, {
          error: 'This pairing link expired. Make a new one: run helm add controller, or open Settings, then Devices.',
        });
      }
      // Constant-time, like every other secret comparison here: the password
      // is short-lived but it is still the thing standing between a stranger
      // and a durable token.
      if (!safeEqual(body.password ?? '', expected)) {
        // A window that has been guessed at this many times is being attacked,
        // not mistyped. Burning it costs the owner one `helm add controller`
        // and costs an attacker the whole attempt - and unlike a per-address
        // limit it still works behind Caddy, where every request on earth
        // arrives from 127.0.0.1 and would share one bucket.
        const failures = (q.authGet.get()?.failures ?? 0) + 1;
        q.authFail.run(failures);
        if (failures >= MAX_PASSWORD_ATTEMPTS) {
          q.authExpire.run();
          return json(res, 403, {
            error: 'Too many wrong codes. This link is closed. Run helm add controller to make a new one.',
          });
        }
        return json(res, 401, { error: 'This code is wrong. Check it and try again.' });
      }

      confirmNetwork(net);
      const { id, token } = issueDevice(net, body.label || 'web', body.proofKey);
      // Pairing is the first time this device was here, and the moment the
      // owner most wants to hear about it: a link that leaked would look
      // exactly like this, and the only witness is a device already paired.
      noteSeen(id, now());
      announceNewDevice(net.devices[id]);
      return json(res, 200, {
        token, deviceId: id, network: net.id, endpoints: allEndpoints(net), trust: hubTrust(net),
      });
    }

    // Claim an invite. This hands over the network key, which is why invites
    // are single-use, short-lived, and only exist because someone with access
    // asked for one moments ago.
    if (path === '/api/join' && req.method === 'POST') {
      if (!joinAllowed()) {
        return json(res, 429, { error: 'too many join attempts - wait a minute' });
      }

      // Read the body first, for the reason given at login above.
      const body = await readBody(req).catch(() => ({}));
      const net = loadNetwork();
      if (!net) return json(res, 503, { error: 'this machine is not in a network yet' });
      const code = String(body.code || '').trim().toUpperCase();
      q.inviteSweep.run(now());
      const row = q.inviteGet.get(code);
      if (!row) return json(res, 404, { error: 'This invite does not exist or expired. Make a new command in Settings, then Devices.' });
      if (row.used_by) return json(res, 409, { error: 'Another computer used this invite. Make a new command in Settings, then Devices.' });
      if (row.expires_at < now()) return json(res, 410, { error: 'This invite expired. Make a new command in Settings, then Devices.' });

      const member = sanitizeRoster({ machines: { [body.self]: {
        id: body.self, name: body.name, codeSignPubkey: body.codeSignPubkey,
        endpoints: [], updatedAt: Date.now(), addedAt: Date.now(),
      } } }).machines[body.self];
      if (!member?.codeSignPubkey || net.machines[body.self] || net.revoked[body.self]) {
        return json(res, 400, { error: 'Update Helm on the joining machine and try again.' });
      }
      // The receipt other machines need before they accept the new machine.
      const admission = admitMachine(net, body.self, member.codeSignPubkey);
      net.machines[body.self] = { ...member, admission };
      saveNetwork(net);
      q.inviteUse.run(String(body.name || 'machine').slice(0, 64), code);
      // `role` travels back so the joining machine knows what it was invited
      // as, and can set itself up as a home without being told again.
      return json(res, 200, {
        id: net.id, key: net.key, self: net.self, ...roster(net),
        endpoints: allEndpoints(net), role: row.role ?? 'pc', admission,
      });
    }

    if (path === '/api/guest' && guests && req.method === 'POST') {
      const body = await readBody(req, 256 * 1024).catch(() => null);
      if (!body) return reply(res, 400, { error: 'Send less than 256 KB.' });
      return guests.visit(body, (code, value) => reply(res, code, value));
    }

    if (path.startsWith('/api/phone-control/')) {
      const action = path.slice('/api/phone-control/'.length);
      const caller = ['pair', 'receive', 'answer'].includes(action) ? null : identify(clientTokenFrom(req.headers.authorization), req);
      return phoneRequest(req, res, action, caller, readBody, (status, body) => json(res, status, body));
    }

    // ---------------------------------------------------- authenticated routes

    const who = identify(clientTokenFrom(req.headers.authorization), req);
    if (!who) return json(res, 401, { error: 'unauthorized' });
    const { claims } = who;
    let { net } = who;
    // Every route below that waits for its body must call this before it acts:
    // the caller, or another member, can be removed during the wait.
    const stillIn = () => {
      const current = stillMember(net, claims);
      if (current) net = current;
      else json(res, 401, { error: 'unauthorized' });
      return !!current;
    };

    if (path === '/api/action' && req.method === 'POST') {
      let body;
      try { body = await readBody(req, 64 * 1024 * 1024); }
      catch { return json(res, 400, { error: 'Cannot read this action.' }); }
      if (!stillIn()) return;
      if (!body || typeof body.env !== 'string' || !Object.hasOwn(net.machines, body.env)
        || !body.params || typeof body.params !== 'object' || Array.isArray(body.params)) {
        return json(res, 400, { error: 'Choose a valid machine and action.' });
      }
      if (!['session.deliver', 'session.answer-deliver', 'session.action-status'].includes(body.method)) {
        return json(res, 403, { error: 'This action cannot use this connection.' });
      }
      if (!callEnv) return json(res, 503, { error: 'The machine is not connected.' });
      try {
        const result = await callEnv(body.env, body.method, body.params, { timeout: 12_000, sub: claims.sub });
        return json(res, 200, { result });
      } catch (error) {
        return json(res, 503, { error: String(error?.message || error), code: error?.code });
      }
    }

    if (path === '/api/read' && req.method === 'POST') {
      let body;
      try { body = await readBody(req, 16_384); }
      catch { return json(res, 400, { error: 'invalid read request' }); }
      if (!stillIn()) return;
      if (!body || typeof body.env !== 'string' || !Object.hasOwn(net.machines, body.env)
        || !body.params || typeof body.params !== 'object' || Array.isArray(body.params)) {
        return json(res, 400, { error: 'invalid machine or parameters' });
      }
      if (!HTTP_READ_METHODS.has(body.method)) return json(res, 403, { error: 'read-only method required' });
      if (body.method === 'session.unwatch') return json(res, 200, { result: { ok: true } });
      if (!callEnv) return json(res, 503, { error: 'machine unavailable' });
      try {
        // HTTP is polling, with no socket subscription to leak on disconnect.
        const watch = body.method === 'session.watch';
        // Let a slow reply use the time the browser still has. Older clients
        // omit the deadline and keep the existing default.
        const timeout = Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
          ? Math.min(30_000, Math.ceil(body.timeoutMs)) : 12_000;
        const result = await callEnv(body.env, watch ? 'session.events' : body.method,
          watch ? { id: body.params.id, tail: 1 } : body.params, { timeout, sub: claims.sub });
        return json(res, 200, { result: watch
          ? { ok: true, last: result.last, status: result.session?.status } : result });
      } catch (error) {
        const message = String(error?.message || error);
        return json(res, /timed? ?out|timeout/i.test(message) ? 504 : 503, { error: message });
      }
    }

    if (path === '/api/network' && req.method === 'GET') {
      return json(res, 200, {
        id: net.id,
        self: net.self,
        you: claims.sub,
        trust: hubTrust(net),
        machines: listMachines(online),
        devices: Object.values(net.devices),
        endpoints: allEndpoints(net),
      });
    }

    // A pass into one private link (`helm share --private`), for the browser
    // this signed-in app runs in. The link is another origin and cannot see
    // the app's sign-in, so the app posts this to the link, which swaps it
    // for a cookie of its own. Good once, for a minute, for this member, this
    // name and this host. The address it goes to is worked out here from the
    // network's own hosts: a pass is entry, and must never be handed to a
    // page someone else named.
    if (path === '/api/share/grant' && req.method === 'POST') {
      const { shareName, publicHosts, mintShareGrant, safeSharePath } = await import('@helm/protocol/share');
      const body = await readBody(req, 8192).catch(() => ({}));
      if (!stillIn()) return;
      const name = shareName(body?.name);
      const host = String(body?.host ?? '').toLowerCase();
      const hosts = [...publicHosts(net), ...(process.env.HELM_SHARE_DOMAIN ? [process.env.HELM_SHARE_DOMAIN] : [])];
      if (!name || !hosts.includes(host)) return json(res, 400, { error: 'not a link of this network' });
      // As in `authenticate`: a device stays a member until it is removed, and
      // its expiry is only for older Helm. Every other credential's is a limit.
      const credentialExpiresAt = claims.role === ROLE.DEVICE ? undefined : claims.exp;
      return json(res, 200, {
        action: `https://${name}.${host}/.helm-share/enter`,
        grant: mintShareGrant(net, { name, host, sub: claims.sub, authority: claims.issuer, credentialExpiresAt }),
        next: safeSharePath(body?.next),
      });
    }

    // Gossip. A peer posts its roster and gets ours back, so one exchange
    // reconciles both directions.
    //
    // Machines only. Replication is something daemons do to each other; a
    // phone has never had a reason to post a roster, and letting it meant the
    // weakest credential in the network could write the SSH keys every machine
    // trusts and the addresses every device dials next. Reading the roster is
    // a different question, and stays open to anyone in the network via
    // `/api/network`.
    if (path === '/api/roster' && req.method === 'POST') {
      if (claims.role !== ROLE.MACHINE) {
        return json(res, 403, { error: 'only a machine can gossip the roster' });
      }
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      mergeRoster(net, body);
      return json(res, 200, roster(loadNetwork()));
    }

    // ---- push: where to reach this device when the app is not open.
    //
    // The VAPID public key is not a secret - it is what the browser checks
    // the signature against, and it has to be handed out before anything can
    // subscribe.
    if (path === '/api/push/key' && req.method === 'GET') {
      const { keys } = await import('@helm/protocol/push');
      return json(res, 200, { key: keys().publicKey });
    }

    if (path === '/api/push/subscribe' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      const endpoint = String(body.endpoint ?? '');
      const p256dh = String(body.keys?.p256dh ?? '');
      const auth = String(body.keys?.auth ?? '');
      // An endpoint is a URL this machine will POST to. Only accept the
      // https ones the push services actually use; anything else would make
      // the hub a willing sender of requests chosen by whoever asked.
      if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) {
        return json(res, 400, { error: 'that is not a push subscription' });
      }
      q.pushSet.run(endpoint, claims.sub, p256dh, auth, String(body.label ?? '').slice(0, 60), now());
      q.pushMarkLocal.run(localPage(req) ? 1 : 0, endpoint);
      return json(res, 200, { ok: true });
    }

    // A Helm window on this computer, waiting to be told to open a chat (a
    // desktop notification was clicked) and saying what it is showing, so an
    // alert about that chat stays quiet. See desktop-notify.js.
    if (path === '/api/desktop/wait' && req.method === 'POST') {
      if (!localPage(req)) return json(res, 403, { error: 'only a Helm window on this computer' });
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      const id = `${claims.sub}:${String(body.window ?? '').slice(0, 40)}`;
      const state = {
        focused: !!body.focused,
        envId: body.envId ? String(body.envId) : null,
        sessionId: body.sessionId ? String(body.sessionId) : null,
      };
      // A device signed in from this computer's own page only ever subscribes
      // from it, so subscriptions it took out before this existed are its too.
      q.pushMarkLocalDevice.run(claims.sub);
      const { windows } = desktop();
      req.on('close', () => { if (!res.writableEnded) windows.forget(id); });
      const open = await windows.wait(id, state);
      if (res.destroyed) return;
      return json(res, 200, { open, desktop: desktop().capable });
    }

    if (path === '/api/push/unsubscribe' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      if (body.endpoint) q.pushDelete.run(String(body.endpoint));
      else for (const row of q.pushForDevice.all(claims.sub)) q.pushDelete.run(row.endpoint);
      return json(res, 200, { ok: true });
    }

    if (path === '/api/push/status' && req.method === 'GET') {
      return json(res, 200, { subscribed: q.pushForDevice.all(claims.sub).length > 0 });
    }

    if (path === '/api/auth/browser' && req.method === 'POST') {
      if (claims.role !== ROLE.MACHINE || !net.machines[claims.sub] || net.provisional) {
        return json(res, 403, { error: 'Open Helm on a joined computer.' });
      }
      const ticket = 'desktop-' + newId(32);
      browserTickets.set(ticket, { machine: claims.sub, network: net.id, expires: now() + 60_000 });
      setTimeout(() => browserTickets.delete(ticket), 60_000).unref();
      return json(res, 200, { ticket });
    }

    if (path === '/api/auth/rotate' && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      confirmNetwork(net);
      return json(res, 200, rotatePassword(null, passwordTtl(body.ttlMs)));
    }

    // Close the pairing window now. The password is not spent by a login - it
    // stays good for anyone holding the link until it times out - so "I have
    // paired my phone" and "nobody else can" are two different facts, and this
    // is what makes the second one true. Devices already paired are untouched.
    if (path === '/api/auth/close' && req.method === 'POST') {
      q.authExpire.run();
      return json(res, 200, { ok: true });
    }

    if (path === '/api/invite' && req.method === 'POST') {
      // Paired controllers are the owner's devices too: adding a computer
      // must work from a phone just as adding another controller does.
      const body = await readBody(req).catch(() => ({}));
      if (!stillIn()) return;
      confirmNetwork(net);
      q.inviteSweep.run(now());
      // The kind the inviter says the machine will be. Anything outside the
      // set quietly becomes 'pc', the kind with no extra duties - an invite
      // must never mint something the network does not have a meaning for.
      const role = body.role === 'vm' ? 'vm' : 'pc';
      const code = newInviteCode();
      const expiresAt = now() + INVITE_TTL_MS;
      q.inviteInsert.run(code, expiresAt, role);
      return json(res, 200, { code, expiresAt, role, endpoints: allEndpoints(net) });
    }

    if (path === '/api/machines' && req.method === 'GET') {
      return json(res, 200, { machines: listMachines(online) });
    }

    if (path === '/api/devices' && req.method === 'GET') {
      // Presence is this hub's own: a device connected to another machine's
      // hub shows as not online here. It is answered as "seen by this hub",
      // not "seen", and kept out of the roster (see `device_seen`).
      const live = connectedDevices();
      const seen = seenTimes();
      return json(res, 200, {
        devices: Object.values(net.devices).map((d) => ({
          ...d,
          self: d.id === claims.sub,
          control: phoneInfo(net.id, d.id),
          online: live.has(d.id),
          lastSeen: live.has(d.id) ? now() : seen.get(d.id) ?? null,
        })),
      });
    }

    // Removing a member is the one and only way something leaves the network.
    const memberMatch = /^\/api\/(machines|devices)\/([a-f0-9]+)$/.exec(path);
    if (memberMatch && req.method === 'DELETE') {
      const [, kind, id] = memberMatch;
      const bucket = kind === 'machines' ? net.machines : net.devices;
      if (!bucket[id]) return json(res, 404, { error: `no such ${kind.slice(0, -1)}` });
      if (id === net.self) {
        return json(res, 409, {
          error: 'a machine cannot remove itself - do it from another machine, or run `helm leave` here',
        });
      }
      revoke(net, id);
      if (kind === 'devices') forgetDevice(net.id, id);
      // Close what they have open, not just what they open next: a machine's
      // daemon socket, and every client socket a removed device holds.
      if (kick) kick(id);
      else online.get(id)?.close?.(4004, 'removed from the network');
      return json(res, 200, { ok: true, removed: id });
    }

    if (path === '/api/digests' && req.method === 'GET') {
      const requested = Number(url.searchParams.get('limit'));
      const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 500) : 50;
      const env = url.searchParams.get('env');
      return json(res, 200, {
        digests: env ? q.digestByEnv.all(env, limit) : q.digestRecent.all(limit),
      });
    }

    return json(res, 404, { error: 'not found' });
  };
}

export { ROLE };
