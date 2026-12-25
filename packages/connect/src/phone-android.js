import { allEndpoints, requireNetwork, hubCredential } from '@helm/protocol/network';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { HELM_DIR } from './paths.js';

// Match the phone's public home by its live registration. Only discovery can
// try more than one address. A lost reply never causes a second action.
async function post(net, base, path, body, timeout = 16000) {
  const signal = AbortSignal.timeout(timeout);
  const credential = await hubCredential(net, base, { signal });
  const response = await fetch(base + '/api/phone-control/' + path, {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'The phone could not answer.');
  return data;
}

async function homes(net, timeout) {
  const addresses = allEndpoints(net).filter(base => base.startsWith('https://'));
  const answers = await Promise.allSettled(addresses.map(async url => {
    const base = url.replace(/\/+$/, '');
    const { phones } = await post(net, base, 'list', {}, timeout);
    if (!Array.isArray(phones)) throw new Error('Update this Helm home.');
    return { base, phones };
  }));
  return answers.filter(r => r.status === 'fulfilled').map(r => r.value);
}

export async function listPhones(print) {
  for (const { phones } of await homes(requireNetwork(), 2200)) {
    for (const { name, device, online } of phones)
      print(`${device.slice(0, 8)}  ${name}  phone control ${online ? 'online' : 'paused or offline'}`);
  }
}

export async function androidPhone([verb, name, ...args], print) {
  if (!/^[a-z][a-z0-9_-]{0,39}$/i.test(name || '')) throw new Error('Use a short phone name, like Infinix.');
  const net = requireNetwork();
  const found = await homes(net, 6000);
  if (!found.length) throw new Error('No Helm home answered. Check helm status.');
  const matches = found.filter(h => h.phones.some(phone => phone.name.toLowerCase() === name.toLowerCase()));
  if (matches.length > 1) throw new Error('Two Helm homes have this phone name.');
  if (verb === 'connect') {
    const devices = Object.keys(net.devices).filter(id => args.length === 1 && args[0] && id.startsWith(args[0]));
    if (devices.length !== 1) throw new Error('Give the device ID from helm devices.');
    if (matches.length) throw new Error('That phone name is in use.');
    const base = found[0].base;
    const { code } = await post(net, base, 'connect', { name, device: devices[0] });
    return print(`${base}/#phone=${code}`);
  }
  const base = matches[0]?.base;
  if (!base) throw new Error('No such phone. Open Devices on the phone and select Set up phone control.');
  if (verb === 'disconnect') {
    if (args.length) throw new Error('Use helm phone disconnect <name>.');
    await post(net, base, 'disconnect', { name });
    return print('Disconnected phone control.');
  }
  if (!args.length || args[0] === 'status') {
    const current = matches[0].phones.find(p => p.name.toLowerCase() === name.toLowerCase());
    return print(current.online ? 'Phone control is online.' : 'Phone control is paused or offline.');
  }
  const { result } = await post(net, base, 'control', { name, args });
  if (result?.error) throw new Error(result.error);
  if (args[0] === 'shot' && typeof result?.image === 'string') {
    const dir = join(HELM_DIR, 'phone', 'screens');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, randomUUID() + '.jpg');
    writeFileSync(file, Buffer.from(result.image, 'base64'), { mode: 0o600, flag: 'wx' });
    return print(file);
  }
  if (typeof result?.text !== 'string') throw new Error('No result. Check the phone before repeating this action.');
  print(result.text);
}
