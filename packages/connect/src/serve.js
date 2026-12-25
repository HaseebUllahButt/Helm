import { newDeviceId } from '@helm/protocol/identity';
import { assertRestoreReviewed } from './restore-guard.js';
import { join as pathJoin } from 'node:path';
import { hostname } from 'node:os';
import { startRelay } from '@helm/relay';
import {
  loadNetwork, saveNetwork, createNetwork, joinNetwork, allEndpoints,
  describeSelf, machineKind, machineSigningInfo,
} from '@helm/protocol/network';
import { Daemon } from './agent.js';
import { HELM_DIR } from './paths.js';
import { findWebRoot } from './web-build.js';
import { watchCodexDaemons } from './cgroup-scope.js';

/**
 * Bring this machine up as a member of a network.
 *
 * Every machine does exactly this, whether it is a VM with a public address
 * or a laptop on someone's wifi. There is no separate "server" mode, because
 * there is no server: this starts a hub that can authenticate any member of
 * the network, and a daemon that attaches to every other hub it can reach.
 *
 * A phone therefore connects to whichever machine it can see, and reaches all
 * the others through it - so the network is up whenever *any* machine is.
 */
export async function up({
  port = 8787, password, name, tunnel = null, domain, advertise = [],
  temporary = false, host = '0.0.0.0',
} = {}) {
  assertRestoreReviewed(HELM_DIR);
  let net = loadNetwork();
  const fresh = !net;
  if (!net) net = createNetwork({ name: name || hostname(), port });

  const webRoot = findWebRoot();
  let hub;
  try {
    hub = await startRelay({
      port,
      password,
      dbFile: pathJoin(HELM_DIR, 'hub.sqlite'),
      webRoot,
      host,
    });
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      throw new Error(
        `port ${port} is already in use - helm is probably already running on this machine.\n` +
        `  check the service:  systemctl --user status helm-serve helm-agent\n` +
        `  watch its logs:     journalctl --user -u helm-serve -f\n` +
        `  or pick a port:     helm up --port ${port + 1}`
      );
    }
    throw err;
  }
  // Every other `helm` command finds this Helm at the saved port, so it has to
  // be the one that opened. Read the list again: startRelay waited.
  const saved = loadNetwork();
  if (saved && port > 0 && (saved.port ?? 8787) !== port) {
    saved.port = port;
    saveNetwork(saved);
  }

  // systemd sends SIGTERM before replacing the daemon during an update. Do
  // the same orderly detach as an explicit stop and wait for it to finish;
  // otherwise systemd can end the main process before its session drivers
  // have handed their surviving agents back to the proc host. Set before the
  // tunnel opens: the tunnel listens for these signals too, and with nobody
  // here to end Helm it would stay up without one.
  let running = null;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await running?.stop();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  // A tunnel is a hub address like any other, so it has to exist before the
  // daemon advertises where it can be found.
  //
  // Failing to get one is not fatal. A machine with only a LAN address is
  // still a full member: it dials out to every other machine it knows, and
  // is reachable through them. Refusing to start at all - which is what this
  // used to do - turns "no public address" into "no machine", and with one
  // reserved domain between several laptops, not getting it is the norm.
  let publicUrl = null;
  let tunnelError = null;
  let tunnelKind = null;
  let tunnelChanged = null;
  let tunnelHandle = null;
  if (tunnel) {
    try {
      const { openTunnel } = await import('./tunnel.js');
      const t = await openTunnel({ port, provider: tunnel, domain, temporary });
      tunnelHandle = t;
      publicUrl = t.url;
      tunnelKind = t.provider === 'cloudflared' ? 'temporary'
        : t.permanent ? 'permanent' : 'unproven';
      tunnelChanged = t.changedFrom;
      if (!t.live) tunnelError = 'the tunnel opened but is not answering yet';
    } catch (err) {
      tunnelError = err?.message || String(err);
    }
  }

  // Addresses we cannot work out for ourselves. A machine behind a reverse
  // proxy only ever sees its own private IP, so the public name it is
  // actually reached by has to be supplied.
  const daemon = new Daemon({
    name: name || net.machines[net.self]?.name,
    port,
    extra: [...advertise, ...(publicUrl ? [publicUrl] : [])],
    advertised: advertise,
    advertiseLan: !['127.0.0.1', '::1', 'localhost'].includes(host),
  });
  daemon.attachHub(hub);
  await daemon.start();
  running = daemon;
  // A Codex daemon gets a memory group of its own, wherever Codex started it.
  watchCodexDaemons();

  // If the tunnel goes away, stop telling the network it is there.
  tunnelHandle?.onDown?.(() => {
    console.log('[helm] the tunnel closed - no longer advertising that address');
    daemon.setTunnel(null).catch(() => {});
  });

  report({
    net: loadNetwork() ?? net, hub, daemon, port, publicUrl, fresh, webRoot,
    tunnelError, tunnelKind, tunnelChanged, host,
  });
  await (await import('./update.js')).confirmRelease();
  return { daemon, hub, port, publicUrl };
}

/**
 * Join a network that already exists, using an invite from any of its
 * machines. The invite carries the network key, which is what lets this
 * machine authenticate every device in the network from the first second -
 * including ones it will never meet.
 */
const JOIN_REFUSAL =
  'the hub address must be a bare https origin - http is allowed only on loopback';

const joinOrigin = (at) => {
  let url;
  try { url = new URL(String(at ?? '')); } catch { throw new Error(JOIN_REFUSAL); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error(JOIN_REFUSAL);
  }
  const host = url.hostname;
  const loopback = host === 'localhost' || host === '[::1]' || host === '::1'
    || (/^127(?:\.\d{1,3}){3}$/.test(host)
      && host.split('.').every((o) => Number(o) >= 0 && Number(o) <= 255));
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url.origin;
  throw new Error(JOIN_REFUSAL);
};

export async function join({ code, at, name, port = 8787 }) {
  const previous = loadNetwork();
  if (previous && (!previous.provisional || Object.keys(previous.machines).length !== 1)) {
    throw new Error('this machine is already in a network - run `helm leave` first');
  }
  const base = joinOrigin(at);
  const self = newDeviceId();
  const codeSignPubkey = machineSigningInfo().codeSignPubkey;
  const res = await fetch(`${base}/api/join`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, name: name || hostname(), self, codeSignPubkey }),
  });
  if (!res.ok) {
    throw new Error(`could not join: ${(await res.json().catch(() => ({}))).error ?? res.status}`);
  }

  const { id, key, machines, devices, revoked, self: inviter, role, admission } = await res.json();
  joinNetwork({ id, key, self, name: name || hostname(), port, machines, devices, revoked, admission });
  if (previous) {
    // Invites and passwords minted in the temporary install network must
    // never become a route into the network we have just joined.
    const { db } = await import('@helm/relay/db');
    db.exec('DELETE FROM invites; DELETE FROM auth_state; DELETE FROM local_device;');
  }

  // We just reached the inviter at `base`, which is not necessarily an address
  // it knows to advertise about itself - it cannot see itself from out here.
  // Credit it to the inviter alone: giving every machine every address was
  // wrong, and made each of them look reachable at the others' addresses.
  const net = loadNetwork();
  const host = net.machines[inviter];
  if (host && !(host.endpoints ?? []).includes(base)) {
    // Keep this invitation address local. Only the inviter signs its record.
    net.bootstrap = { machine: inviter, url: base, at: Date.now() };
    saveNetwork(net);
  }

  // What it was invited as travels with the code, so the far end does not
  // have to be told a second time which kind of machine it is. `role` is the
  // local note of it; `kind` is the same fact on our own roster record, which
  // only this machine may write - so it goes through describeSelf rather
  // than being poked into the file.
  const kind = machineKind(role) ?? 'pc';
  net.role = kind;
  describeSelf(net, { kind });
  saveNetwork(net);

  return net;
}

// ----------------------------------------------------------------- printing

function report({
  net, hub, daemon, port, publicUrl, fresh, webRoot, tunnelError, tunnelKind,
  tunnelChanged, host,
}) {
  // Everything this machine answers on, however we came to know it: LAN
  // addresses we found ourselves, a tunnel we opened, an address supplied
  // with --advertise. None of it belongs under "other hubs".
  const mine = net.machines[net.self]?.endpoints ?? [];
  const lan = [];
  const others = allEndpoints(net).filter(
    (e) => !mine.includes(e) && !lan.includes(e) && e !== publicUrl
  );
  const advertised = mine.filter((e) => !lan.includes(e));
  const primary = publicUrl ?? advertised[0] ?? lan[0] ?? `http://127.0.0.1:${port}`;
  const rule = '-'.repeat(Math.max(primary.length, 26) + 4);
  const mins = Math.max(1, Math.round((hub.expiresAt - Date.now()) / 60000));
  const machines = Object.keys(net.machines).length;

  // A password on every start was the reason `setup`, `join` and a plain
  // restart all looked like they were handing you a link, with no way to tell
  // which one you were supposed to use. Print one only when there is nothing
  // yet to sign in from, or when it was asked for.
  const controllers = Object.keys(net.devices ?? {}).length;
  const offerLink = controllers === 0 || process.argv.includes('--link');

  console.log(`\n  ${rule}`);
  console.log(`    this machine:  ${primary}`);
  if (offerLink) {
    console.log(`    password:      ${hub.password}   (valid ${mins} min)`);
  }
  console.log(`  ${rule}\n`);

  if (fresh) {
    console.log(`  Started a new network. "${daemon.name}" is its first machine.`);
    console.log('  Add a phone with:      helm add controller');
    console.log('  Add a computer with:   helm add pc\n');
  } else {
    console.log(`  ${machines} machine${machines === 1 ? '' : 's'}, ` +
                `${controllers} controller${controllers === 1 ? '' : 's'} in this network.`);
    if (!offerLink) console.log('  Open it here with:  helm open');
  }

  if (lan.length) console.log(`  On this network:   ${lan.join('  ')}`);
  if (others.length) console.log(`  Other machines:    ${others.join('  ')}`);

  if (!publicUrl && !advertised.length && !others.length) {
    console.log('\n  Open Helm on this machine with helm open.');
    console.log('  Use HTTPS for access from another device.');
    console.log('  Add a machine with an HTTPS address, or use --tunnel.');
  }
  if (tunnelKind === 'permanent') {
    console.log('\n  This link is permanent - add it to your phone home screen.');
  } else if (tunnelKind === 'unproven') {
    if (tunnelChanged) {
      console.log(`\n  ! The link changed (was ${tunnelChanged}).`);
      console.log('    Anything installed from the old one cannot reach this.');
      console.log('    Claim a free domain in your ngrok dashboard and pass');
      console.log('    --domain <that> to pin it.');
    } else {
      console.log('\n  Run this once more before installing to a home screen,');
      console.log('  to confirm the link is the same every time.');
    }
  } else if (tunnelKind === 'temporary') {
    console.log('\n  ! This link is TEMPORARY. It changes every restart, so');
    console.log('    do not add it to a home screen - use it to reach this');
    console.log('    machine today. For one worth keeping, see: helm up --help');
  }
  if (tunnelError) {
    console.log(`\n  ! no public address.\n`);
    console.log(tunnelError.split('\n').map((l) => `    ${l}`).join('\n'));
    console.log('\n    Carrying on without one - this machine is still reachable');
    console.log('    through another connected machine. Local access stays available.');
  }
  if (!webRoot) {
    console.log('\n  ! the web app is not built - run: npm --workspace @helm/web run build');
  }

  if (offerLink) {
    console.log('\n  The device stays signed in until you remove it.');
  }
  console.log(`\n  Serving ${daemon.name}. Leave this running; ctrl-c to stop.\n`);
}

// The old name, kept so existing service units and scripts keep working.
export const serve = up;
