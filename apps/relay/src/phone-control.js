import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { db } from './db.js';
import { loadNetwork, stillMember } from '@helm/protocol/network';
import { ROLE } from '@helm/protocol/identity';

// Only an enrollment belongs on disk. Commands go straight to a waiting phone,
// never into a queue. Losing the reply must never repeat the gesture.
db.exec(`CREATE TABLE IF NOT EXISTS phone_controls (
  network TEXT NOT NULL, device TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
  digest TEXT UNIQUE NOT NULL, PRIMARY KEY(network,device), UNIQUE(network,name)
)`);
const select = db.prepare('SELECT * FROM phone_controls WHERE network=? AND name=?');
const byKey = db.prepare('SELECT * FROM phone_controls WHERE network=? AND digest=?');
const all = db.prepare('SELECT * FROM phone_controls WHERE network=?');
const remove = db.prepare('DELETE FROM phone_controls WHERE network=? AND device=?');
const save = db.prepare('INSERT INTO phone_controls VALUES (?,?,?,?)');
const invitations = new Map(), waiting = new Map(), sent = new Map();
const random = () => randomBytes(32).toString('base64url');
const hash = key => createHash('sha256').update(key).digest('hex');
const member = (net, device) => net && !net.revoked[net.self] && Object.hasOwn(net.devices, device) && !net.revoked[device];

export function phoneInfo(network, device) {
  const row = db.prepare('SELECT name FROM phone_controls WHERE network=? AND device=?').get(network, device);
  const key = network + '/' + device;
  return row && { name: row.name, online: waiting.has(key) || sent.has(key) };
}

export function dropPhone(network, device) {
  remove.run(network, device);
  for (const [code, entry] of invitations) if (entry.network === network && entry.device === device) invitations.delete(code);
  const key = network + '/' + device;
  waiting.get(key)?.(403, { error: 'Disconnected.' });
  sent.get(key)?.finish(409, { error: 'Phone disconnected. Check the result before another action.' });
}

function hold(map, key, res, send, timeout, expired, wrap = fn => fn) {
  const entry = wrap(finish);
  const timer = setTimeout(() => finish(...expired), timeout);
  function finish(code, body) {
    if (map.get(key) !== entry) return;
    clearTimeout(timer);
    map.delete(key);
    res.off('close', finish);
    if (code && !res.destroyed) send(code, body);
  }
  res.once('close', finish);
  map.set(key, entry);
}

export async function phoneRequest(req, res, path, who, readBody, send) {
  if (req.method !== 'POST') return send(405, { error: 'Use POST.' });
  let net = loadNetwork();
  if (!net || net.revoked[net.self]) return send(403, { error: 'Disconnected.' });
  const receiver = path === 'receive' || path === 'answer';
  const auth = req.headers.authorization || '';
  const row = receiver && byKey.get(net.id, hash(auth));
  if (receiver && (!row || !member(net, row.device))) return send(403, { error: 'Disconnected.' });
  if (path === 'installer' && who) {
    try {
      const dir = process.env.HELM_DIR || join(homedir(), '.helm');
      const apk = await readFile(join(dir, 'phone', 'Helm.apk'));
      return send(200, { apk: apk.toString('base64') });
    } catch { return send(404, { error: 'This Helm home has no Android installer.' }); }
  }
  const selfSetup = ['connect', 'disconnect'].includes(path) && who?.claims.role === ROLE.DEVICE;
  if (!receiver && path !== 'pair' && !selfSetup && who?.claims.role !== ROLE.MACHINE)
    return send(403, { error: 'Use a connected Helm machine.' });
  let body;
  try { body = await readBody(req, path === 'answer' ? 8000000 : 16384); }
  catch { return send(400, { error: 'Could not read the phone request.' }); }
  // The caller, or the phone, can be removed while the body arrives.
  net = who ? stillMember(net, who.claims) : loadNetwork();
  if (!net || net.revoked[net.self]) return send(403, { error: 'Disconnected.' });
  if (!body || typeof body !== 'object') return send(400, { error: 'Missing request.' });
  if (path === 'pair') {
    const invite = invitations.get(auth);
    if (!invite || invite.network !== net.id || invite.until < Date.now() || !member(net, invite.device))
      return send(403, { error: 'Make a new link in Helm.' });
    invitations.delete(auth);
    const secret = random();
    try { save.run(net.id, invite.device, invite.name, hash('Phone ' + secret)); }
    catch { return send(409, { error: 'This name or phone is already in use.' }); }
    return send(200, { secret, name: invite.name });
  }
  if (receiver) {
    const key = net.id + '/' + row.device;
    if (!byKey.get(net.id, hash(auth)) || !member(net, row.device)) return send(403, { error: 'Disconnected.' });
    if (path === 'receive') {
      waiting.get(key)?.(200, {});
      return hold(waiting, key, res, send, 24000, [200, {}]);
    }
    const pending = sent.get(key);
    if (!pending || pending.id !== body.id) return send(409, { error: 'This action ended.' });
    pending.finish(200, { result: body.result });
    return send(200, {});
  }
  if (path === 'list') {
    const phones = all.all(net.id).filter(r => member(net, r.device)).map(({ name, device }) => {
      const key = net.id + '/' + device;
      return { name, device, online: waiting.has(key) || sent.has(key) };
    });
    return send(200, { phones });
  }
  const name = body.name;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/i.test(name))
    return send(400, { error: 'Use one word for the phone name, like Infinix.' });
  // A phone removed while this hub was off must not keep its name.
  if (path === 'connect') for (const r of all.all(net.id)) if (!member(net, r.device)) dropPhone(net.id, r.device);
  const phone = select.get(net.id, name);
  if (path === 'connect') {
    const device = selfSetup ? who.claims.sub : body.device;
    if (typeof device !== 'string' || !member(net, device)) return send(404, { error: 'Choose an existing device.' });
    if (phone || all.all(net.id).some(r => r.device === device)) return send(409, { error: 'Disconnect the old phone control first.' });
    for (const [code, entry] of invitations)
      if (entry.until <= Date.now() || entry.device === device) invitations.delete(code);
    const code = random();
    invitations.set('Invite ' + code, { network: net.id, name, device, until: Date.now() + 600000 });
    return send(200, { code });
  }
  if (path === 'disconnect') {
    if (selfSetup && phone?.device !== who.claims.sub) return send(403, { error: 'Choose this phone.' });
    if (phone) dropPhone(net.id, phone.device);
    for (const [code, entry] of invitations)
      if (entry.network === net.id && entry.name.toLowerCase() === name.toLowerCase()) invitations.delete(code);
    return send(200, { closed: true });
  }
  if (!phone || !member(net, phone.device)) return send(404, { error: 'No connected phone with this name.' });
  const key = net.id + '/' + phone.device;
  if (path !== 'control' || !Array.isArray(body.args) || !body.args.every(a => typeof a === 'string'))
    return send(400, { error: 'Invalid phone action.' });
  if (sent.has(key)) return send(409, { error: 'The phone is busy.' });
  const deliver = waiting.get(key);
  if (!deliver) return send(409, { error: 'The phone is offline or paused. No action was sent.' });
  const id = random();
  hold(sent, key, res, send, 12000, [504, { error: 'No reply. Check the phone before repeating the action.' }], finish => ({ id, finish }));
  deliver(200, { id, args: body.args });
}
