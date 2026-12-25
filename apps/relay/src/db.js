/**
 * Local, disposable state for one hub.
 *
 * Everything that defines the network - who the machines are, which devices
 * are allowed in, what has been revoked - now lives in the shared roster
 * (`@helm/protocol/network`), because every machine needs a full copy of it.
 * What is left here is genuinely local: the login window this hub is offering
 * right now, invites it has issued, a cache of what it last saw each machine
 * reporting, the digest stream, and the queue of handoffs waiting for a
 * machine to come online.
 *
 * Almost everything here is disposable: the network survives in the roster,
 * not here. Deleting this file can drop queued handoffs and passkey
 * registrations for this home.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const FILE = process.env.HELM_DB || './helm.sqlite';
mkdirSync(dirname(FILE), { recursive: true });

export const db = new DatabaseSync(FILE);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  -- The login password is a bootstrap credential and nothing more: valid for
  -- a few minutes, exchanged once for a durable device token. Rotating it
  -- opens a new window; it does NOT sign anyone out, because the devices you
  -- already trust have no further use for it.
  CREATE TABLE IF NOT EXISTS auth_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    password   TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER NOT NULL,
    failures   INTEGER NOT NULL DEFAULT 0
  );

  -- Invites let a new machine join the network. Claiming one hands over the
  -- network key, so they are single-use and short-lived.
  -- role is what the person adding the machine said it was: 'pc' for one that
  -- dials out, 'vm' for one that also becomes a home with its own address.
  -- Carrying it on the invite is what lets "helm join" be the only command
  -- typed on the far machine, whichever kind it is.
  CREATE TABLE IF NOT EXISTS invites (
    code       TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    used_by    TEXT,
    role       TEXT NOT NULL DEFAULT 'pc'
  );

  -- What each machine last told us about itself. A cache, so the UI can show
  -- a machine that is currently offline; never gossiped, never authoritative.
  CREATE TABLE IF NOT EXISTS machine_state (
    id        TEXT PRIMARY KEY,
    info      TEXT NOT NULL DEFAULT '{}',
    last_seen INTEGER
  );

  CREATE TABLE IF NOT EXISTS digests (
    id         TEXT PRIMARY KEY,
    env_id     TEXT NOT NULL,
    session_id TEXT NOT NULL,
    cwd        TEXT,
    engine     TEXT,
    summary    TEXT,
    state      TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS digests_env_time ON digests(env_id, created_at DESC);

  -- A machine's whole usage rollup, pushed by its daemon while it was
  -- attached. It is what lets the hub keep answering usage.report after the
  -- machine goes to sleep: the same courtesy the digest's snapshot pays the
  -- brain. A cache like machine_state - never authoritative, replaced whole.
  CREATE TABLE IF NOT EXISTS usage_cache (
    env_id    TEXT PRIMARY KEY,
    buckets   TEXT NOT NULL,
    accounts  TEXT NOT NULL DEFAULT '[]',
    scan      TEXT NOT NULL DEFAULT '{}',
    at        INTEGER NOT NULL,
    stored_at INTEGER NOT NULL
  );

  -- The one device credential this machine's own browsers share.
  --
  -- A local sign-in is not a new device joining the network - it is this
  -- machine saying who it is, to a hub running on it, proved with a key that
  -- sits next to the network key itself. Minting a fresh durable device for
  -- every page load turned that into an ever-growing pile of permanent
  -- credentials nobody could tell apart: sixteen of them in three days, one
  -- per browser profile and one more every time a token was cut. Remembering
  -- which one was issued makes it idempotent.
  --
  -- Local, like everything else here: deleting this file costs the machine one
  -- re-pair of its own browser, which happens by itself on the next load.
  CREATE TABLE IF NOT EXISTS local_device (
    id        INTEGER PRIMARY KEY CHECK (id = 1),
    device_id TEXT NOT NULL
  );

  -- When each device was last connected to *this* hub. Deliberately not in the
  -- roster: the roster gossips, and a timestamp that moves every time a phone
  -- wakes would make every machine re-send it for ever. It is a fact about
  -- this hub's own sockets, so it lives here and is answered as such.
  CREATE TABLE IF NOT EXISTS device_seen (
    device_id TEXT PRIMARY KEY,
    seen_at   INTEGER NOT NULL
  );

  -- Where to reach a device when the app is closed. One row per browser that
  -- turned notifications on; the endpoint is the browser vendor's, and the
  -- keys are that browser's, so nothing here is useful to anyone else.
  --
  -- Keyed by endpoint rather than by device: the same phone re-subscribing
  -- (a reinstall, a cleared site) gets a new endpoint and the old one starts
  -- answering 410, which is when it is deleted.
  CREATE TABLE IF NOT EXISTS push_subs (
    endpoint   TEXT PRIMARY KEY,
    device_id  TEXT NOT NULL,
    p256dh     TEXT NOT NULL,
    auth       TEXT NOT NULL,
    label      TEXT,
    created_at INTEGER NOT NULL
  );

  -- A code handoff waiting for its target machine to connect. payload is
  -- the whole handoff.accept params object, opaque to us: the code inside
  -- its envelope is encrypted to the target's machine key, and the task
  -- text is exactly what the live RPC would have carried anyway.
  --
  -- status walks queued -> delivered -> running, or -> failed; a failed row
  -- is reset to queued when the source resubmits the same request. Unlike
  -- every other table here this is durable state, not a cache: losing it is
  -- losing someone's queued work.
  CREATE TABLE IF NOT EXISTS handoff_queue (
    id              TEXT PRIMARY KEY,
    source_id       TEXT NOT NULL,
    target_id       TEXT NOT NULL,
    snapshot_digest TEXT NOT NULL,
    payload         TEXT NOT NULL,
    status          TEXT NOT NULL,
    result          TEXT,
    error           TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS handoff_target_status ON handoff_queue(target_id, status, created_at);
  CREATE INDEX IF NOT EXISTS handoff_waiting_order ON handoff_queue(target_id, created_at, id)
    WHERE status IN ('queued', 'delivered');
  CREATE INDEX IF NOT EXISTS handoff_receipt_order ON handoff_queue(source_id, created_at, id)
    WHERE status = 'running';
`);

// `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, so a hub that
// predates a column needs to be told about it directly.
for (const [table, column, spec] of [
  ['invites', 'role', "TEXT NOT NULL DEFAULT 'pc'"],
  // Wrong guesses against the current window, so one that is being attacked
  // can be burned rather than left standing for its full ten minutes.
  ['auth_state', 'failures', 'INTEGER NOT NULL DEFAULT 0'],
  // Taken out by the Helm app on this computer itself, which the desktop
  // notifier answers for instead (see desktop-notify.js).
  ['push_subs', 'local', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  const has = db.prepare(`SELECT 1 FROM pragma_table_info(?) WHERE name = ?`).get(table, column);
  if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${spec}`);
}

/**
 * The push subscriptions of devices that are in the network now. Every send
 * starts here: a removal made on another machine can reach this hub's roster
 * before its rows are deleted, and rows from before that cleanup can remain.
 */
export function pushRows(net) {
  if (!net) return [];
  return q.pushAll.all().filter((row) => {
    if (Object.hasOwn(net.devices, row.device_id)) return true;
    q.pushDeleteDevice.run(row.device_id);
    return false;
  });
}

export const now = () => Date.now();
export const newId = (n = 8) => randomBytes(n).toString('hex');

/** Human-typable invite code: no ambiguous characters. */
export function newInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const pick = (n) =>
    Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
  return `${pick(4)}-${pick(4)}`;
}

export const q = {
  authGet: db.prepare('SELECT * FROM auth_state WHERE id = 1'),
  // A new window starts with a clean slate: the count belongs to the password
  // being guessed at, not to the hub.
  authSet: db.prepare(
    `INSERT INTO auth_state (id, password, expires_at, rotated_at, failures)
     VALUES (1, ?, ?, ?, 0)
     ON CONFLICT(id) DO UPDATE SET
       password = excluded.password,
       expires_at = excluded.expires_at,
       rotated_at = excluded.rotated_at,
       failures = 0`
  ),
  authFail: db.prepare('UPDATE auth_state SET failures = ? WHERE id = 1'),
  /** Close the window now, without disturbing anyone already paired. */
  authExpire: db.prepare('UPDATE auth_state SET expires_at = 0 WHERE id = 1'),

  localDeviceGet: db.prepare('SELECT device_id FROM local_device WHERE id = 1'),
  localDeviceSet: db.prepare(
    `INSERT INTO local_device (id, device_id) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET device_id = excluded.device_id`
  ),

  seenSet: db.prepare(
    `INSERT INTO device_seen (device_id, seen_at) VALUES (?, ?)
     ON CONFLICT(device_id) DO UPDATE SET seen_at = excluded.seen_at`
  ),
  seenAll: db.prepare('SELECT device_id, seen_at FROM device_seen'),
  seenDelete: db.prepare('DELETE FROM device_seen WHERE device_id = ?'),

  inviteInsert: db.prepare('INSERT INTO invites (code, expires_at, role) VALUES (?, ?, ?)'),
  inviteGet: db.prepare('SELECT * FROM invites WHERE code = ?'),
  inviteUse: db.prepare('UPDATE invites SET used_by = ? WHERE code = ?'),
  inviteSweep: db.prepare('DELETE FROM invites WHERE expires_at < ?'),

  stateSet: db.prepare(
    `INSERT INTO machine_state (id, info, last_seen) VALUES (?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET info = excluded.info, last_seen = excluded.last_seen`
  ),
  stateGet: db.prepare('SELECT * FROM machine_state WHERE id = ?'),
  stateAll: db.prepare('SELECT * FROM machine_state'),

  usageSet: db.prepare(
    `INSERT INTO usage_cache (env_id, buckets, accounts, scan, at, stored_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(env_id) DO UPDATE SET
       buckets = excluded.buckets, accounts = excluded.accounts,
       scan = excluded.scan, at = excluded.at, stored_at = excluded.stored_at`
  ),
  usageGet: db.prepare('SELECT * FROM usage_cache WHERE env_id = ?'),

  digestInsert: db.prepare(
    `INSERT INTO digests (id, env_id, session_id, cwd, engine, summary, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ),
  digestRecent: db.prepare('SELECT * FROM digests ORDER BY created_at DESC LIMIT ?'),
  digestByEnv: db.prepare(
    'SELECT * FROM digests WHERE env_id = ? ORDER BY created_at DESC LIMIT ?'
  ),

  pushSet: db.prepare(
    `INSERT INTO push_subs (endpoint, device_id, p256dh, auth, label, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       device_id = excluded.device_id, p256dh = excluded.p256dh,
       auth = excluded.auth, label = excluded.label`
  ),
  pushAll: db.prepare('SELECT * FROM push_subs'),
  pushForDevice: db.prepare('SELECT * FROM push_subs WHERE device_id = ?'),
  pushDelete: db.prepare('DELETE FROM push_subs WHERE endpoint = ?'),
  pushDeleteDevice: db.prepare('DELETE FROM push_subs WHERE device_id = ?'),
  pushMarkLocal: db.prepare('UPDATE push_subs SET local = ? WHERE endpoint = ?'),
  pushMarkLocalDevice: db.prepare('UPDATE push_subs SET local = 1 WHERE device_id = ? AND local = 0'),

  // The handoff queue. Insert is a plain INSERT on purpose: a same-id retry
  // must never replace the stored payload, so a conflict is the caller's
  // signal to compare rather than overwrite.
  handoffGet: db.prepare('SELECT * FROM handoff_queue WHERE id = ?'),
  handoffInsert: db.prepare(
    `INSERT INTO handoff_queue (id, source_id, target_id, snapshot_digest, payload, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`
  ),
  handoffPending: db.prepare(
    `SELECT * FROM handoff_queue
     WHERE target_id = ? AND status IN ('queued', 'delivered')
     ORDER BY created_at, id LIMIT 1`
  ),
  handoffPendingAfter: db.prepare(
    `SELECT * FROM handoff_queue
     WHERE target_id = ? AND status IN ('queued', 'delivered') AND (created_at, id) > (?, ?)
     ORDER BY created_at, id LIMIT 1`
  ),
  handoffDelivered: db.prepare(
    `UPDATE handoff_queue SET status = 'delivered', attempts = attempts + 1, updated_at = ?
     WHERE id = ? AND status IN ('queued', 'delivered')`
  ),
  // Finished work travelling back to its source, in stable creation order.
  handoffCompletions: db.prepare(
    `SELECT * FROM handoff_queue WHERE source_id = ? AND status = 'running'
     ORDER BY created_at, id LIMIT 1`
  ),
  handoffCompletionsAfter: db.prepare(
    `SELECT * FROM handoff_queue WHERE source_id = ? AND status = 'running' AND (created_at, id) > (?, ?)
     ORDER BY created_at, id LIMIT 1`
  ),
  handoffRunning: db.prepare(
    `UPDATE handoff_queue SET status = 'running', result = ?, error = NULL, updated_at = ?
     WHERE id = ?`
  ),
  handoffFailed: db.prepare(
    `UPDATE handoff_queue SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`
  ),
  // A resubmitted failure goes back to waiting; the original payload stays.
  handoffRequeue: db.prepare(
    `UPDATE handoff_queue SET status = 'queued', error = NULL, updated_at = ? WHERE id = ?`
  ),
  // A result that never arrived is swept after a week; everything else has
  // thirty days before the row is history either way.
  handoffSweep: db.prepare(
    `DELETE FROM handoff_queue
     WHERE (status = 'running' AND updated_at < ?) OR created_at < ?`
  ),
};

/**
 * When each device was last here. A write waits for the disk, and one for
 * every socket opened or closed held all requests on a busy machine, so the
 * times are kept in memory and saved together.
 */
const SEEN_SAVE_MS = 5000;
const unsavedSeen = new Map();
let seenTimer = null;

export function noteSeen(id, at) {
  if (!id) return;
  unsavedSeen.set(id, at);
  seenTimer ??= setTimeout(saveSeen, SEEN_SAVE_MS);
  seenTimer.unref?.();
}

export function forgetSeen(id) {
  unsavedSeen.delete(id);
  q.seenDelete.run(id);
}

export function saveSeen() {
  clearTimeout(seenTimer); seenTimer = null;
  const rows = [...unsavedSeen];
  unsavedSeen.clear();
  if (!rows.length) return;
  try {
    db.exec('BEGIN');
    for (const [id, at] of rows) q.seenSet.run(id, at);
    db.exec('COMMIT');
  } catch { try { db.exec('ROLLBACK'); } catch { /* presence is a courtesy */ } }
}

/** Device id -> when it was last here, with what is not saved yet. */
export const seenTimes = () => new Map([...q.seenAll.all().map((r) => [r.device_id, r.seen_at]), ...unsavedSeen]);
