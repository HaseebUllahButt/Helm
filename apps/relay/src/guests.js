import { randomBytes, createHash } from 'node:crypto';
import { M } from '@helm/protocol';

const hash = value => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');
const valid = value => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const deadline = (start, minutes) => {
  const end = start + minutes * 60_000;
  if (!Number.isSafeInteger(minutes) || minutes < 1 || !(end < 8.64e15)) throw new Error('Enter whole minutes above zero.');
  return end;
};
const live = (net, id) => Object.hasOwn(net.machines, id) && !net.revoked?.[id];

function cleanInput(tool, input) {
  if (tool === 'python') return typeof input === 'string' && input.trim() ? input : null;
  if (!Array.isArray(input) || !input.length || input.length % 2 === 0) return null;
  if (input.some(m => typeof m?.content !== 'string' || !m.content.trim())) return null;
  return input.map(({ content }, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
}

// Only the issuing home holds a link. A guest cannot join the roster, name
// an RPC method, or pass arbitrary parameters through to a machine.
export function guestAccess({ db, network, online, callEnv, port, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS guest_access (
    id TEXT PRIMARY KEY, home TEXT, invite TEXT, browser TEXT, label TEXT,
    targets TEXT, expires INTEGER, seen INTEGER)`);
  const running = new Map();
  const home = net => net.id + '/' + net.self;
  const read = id => db.prepare('SELECT * FROM guest_access WHERE id=?').get(id);
  const active = (row, net) => row && net && row.home === home(net) && live(net, net.self) && row.expires > now();
  const cancel = id => {
    const task = running.get(id);
    if (!task) return;
    running.delete(id);
    task.end();
    void callEnv(task.machine, M.GUEST_CANCEL, { id: task.id }, { timeout: 3000 }).catch(() => {});
  };
  function sweep() {
    db.prepare('DELETE FROM guest_access WHERE expires <= ?').run(now());
    for (const id of running.keys()) if (!active(read(id), network())) cancel(id);
  }
  const timer = setInterval(() => {
    if (running.size) sweep();
  }, 1000);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    for (const id of running.keys()) cancel(id);
  };
  const describe = row => ({
    id: row.id, label: row.label, targets: JSON.parse(row.targets), expires: row.expires, seen: row.seen,
  });

  async function manage({ action, id, minutes, label, targets }) {
    const net = network();
    if (!net || !live(net, net.self)) throw new Error('Connect the Helm home.');
    sweep();
    const endpoints = net.machines[net.self].endpoints ?? [];
    const publicUrl = endpoints.find(url => /^https:\/\//.test(url));
    const base = publicUrl ? new URL(publicUrl).origin : 'http://127.0.0.1:' + port;
    if (action === 'list') {
      const links = db.prepare('SELECT * FROM guest_access WHERE home=? ORDER BY expires').all(home(net));
      return { links: links.map(describe), local: !publicUrl };
    }
    if (action === 'create') {
      if (!Array.isArray(targets) || !targets.length) throw new Error('Choose a machine and tool.');
      const chosen = targets.map(({ machine, tool }) => {
        if (typeof machine !== 'string' || !live(net, machine) || typeof tool !== 'string') throw new Error('Choose a paired machine and tool.');
        return { machine, name: net.machines[machine].name, tool };
      });
      await Promise.all([...new Set(chosen.map(t => t.machine))].map(async machine => {
        const tools = await callEnv(machine, M.GUEST_OPTIONS, {});
        if (chosen.some(t => t.machine === machine && !tools.includes(t.tool))) throw new Error('Choose an available tool.');
      }));
      const token = secret();
      const key = randomBytes(12).toString('hex');
      const expires = deadline(now(), minutes);
      db.prepare('INSERT INTO guest_access VALUES (?,?,?,NULL,?,?,?,NULL)')
        .run(key, home(net), hash(token), String(label || '').trim().slice(0, 80) || 'Guest', JSON.stringify(chosen), expires);
      return { ...describe(read(key)), url: base + '/#guest=' + key + '.' + token, local: !publicUrl };
    }
    const row = typeof id === 'string' && read(id);
    if (!active(row, net)) throw new Error('This link has ended.');
    if (action === 'revoke') {
      db.prepare('DELETE FROM guest_access WHERE id=?').run(id);
      cancel(id);
      return { revoked: true };
    }
    if (action === 'extend') {
      db.prepare('UPDATE guest_access SET expires=? WHERE id=?').run(deadline(row.expires, minutes), id);
      return describe(read(id));
    }
    throw new Error('Choose a guest action.');
  }

  async function visit(body, reply) {
    const { id, token, browser, action, target, input } = body ?? {};
    const row = typeof id === 'string' && /^[0-9a-f]{24}$/.test(id) && read(id);
    const net = row && network();
    const denied = () => reply(403, { error: 'This link has ended or another browser used it.' });
    if (!active(row, net) || !valid(browser)) return denied();
    const proof = hash(browser);
    if (!row.browser) {
      if (action !== 'join' || !valid(token) || hash(token) !== row.invite) return denied();
      db.prepare('UPDATE guest_access SET invite=NULL, browser=? WHERE id=?').run(proof, id);
    } else if (row.browser !== proof) return denied();
    if (!row.seen || now() - row.seen > 5000) db.prepare('UPDATE guest_access SET seen=? WHERE id=?').run(now(), id);
    const choices = JSON.parse(row.targets);
    if (action === 'join' || action === 'status') {
      return reply(200, { expires: row.expires, now: now(), targets: choices.map(({ name, machine, tool }) => ({
        name, tool: tool.startsWith('openai:') ? 'chat:GPT-4.1 mini' : tool, online: live(net, machine) && online.has(machine),
      })) });
    }
    if (action === 'stop') {
      cancel(id);
      return reply(200, {});
    }
    if (action !== 'run' || !Number.isInteger(target) || !choices[target]) return reply(400, { error: 'Choose a tool.' });
    const { machine, tool } = choices[target];
    if (!live(net, machine) || !online.has(machine)) return reply(503, { error: 'This machine is offline.' });
    const data = cleanInput(tool, input);
    if (!data) return reply(400, { error: 'Enter a message or code.' });
    if (running.has(id)) return reply(409, { error: 'Stop the current run first.' });
    const ended = Promise.withResolvers();
    const task = { id: secret(), machine, end: () => ended.resolve(null) };
    running.set(id, task);
    try {
      const result = await Promise.race([ended.promise, callEnv(machine, M.GUEST_RUN,
        { id: task.id, until: row.expires, tool, input: data }, { timeout: 125_000 }).catch(() => null)]);
      const current = network();
      if (!active(read(id), current) || !live(current, machine)) return denied();
      if (!result || running.get(id) !== task) return reply(503, { error: 'The run stopped or the tool is unavailable.' });
      return reply(200, { output: result.output });
    } finally {
      if (running.get(id) === task) running.delete(id);
    }
  }
  return { manage, visit, stop };
}
