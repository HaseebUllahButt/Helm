import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

/**
 * Whether the program at the other end of a loopback connection runs as the
 * same user as this Helm.
 *
 * Loopback alone does not say who is calling: every account on a shared
 * computer, and every service user on the VM, can dial 127.0.0.1:8787. The
 * routes that trust "a page on this computer" (the local key, desktop
 * sign-in, the device-proof skip) hand out the owner's full power, so they
 * also need the caller to be the owner's own user.
 *
 * Linux lists every TCP socket with its owner in /proc/net/tcp{,6}. The
 * caller's socket is the one whose local port is our peer port and whose
 * remote port is our own port. All such sockets must belong to us or to
 * root; one that does not, or none at all, is refused. Root may pass: it can
 * read the local key file anyway, and WSL's relay for a Windows browser runs
 * as root. macOS uses lsof, which shows only
 * this user's sockets unless it runs as root, so a missing socket is refused
 * the same way. Other systems are refused.
 */
const seen = new WeakMap();

export function sameUserPeer(req) {
  const socket = req.socket;
  if (!socket) return false;
  if (seen.has(socket)) return seen.get(socket);
  let ok = false;
  try { ok = check(socket.remotePort, socket.localPort); } catch { ok = false; }
  seen.set(socket, ok);
  return ok;
}

function check(peerPort, ownPort) {
  if (!peerPort || !ownPort) return false;
  const uid = process.getuid?.();
  if (uid === undefined) return false;
  if (process.platform === 'linux') {
    const texts = [];
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      try { texts.push(readFileSync(file, 'utf8')); } catch { /* no IPv6 */ }
    }
    return procOwnersMatch(texts, peerPort, ownPort, uid);
  }
  if (process.platform === 'darwin') {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${peerPort}`, '-sTCP:ESTABLISHED', '-F', 'un'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return lsofOwnersMatch(out, peerPort, ownPort, uid);
  }
  return false;
}

const portOf = (cell) => parseInt(String(cell).split(':').pop(), 16);

/** True when every caller socket in /proc/net/tcp text is owned by `uid` or root, and there is one. */
export function procOwnersMatch(texts, peerPort, ownPort, uid) {
  const owners = [];
  for (const text of texts) {
    for (const line of text.split('\n').slice(1)) {
      const cells = line.trim().split(/\s+/);
      if (cells.length < 8 || cells[3] !== '01') continue;
      if (portOf(cells[1]) === peerPort && portOf(cells[2]) === ownPort) owners.push(Number(cells[7]));
    }
  }
  return owners.length > 0 && owners.every((owner) => owner === uid || owner === 0);
}

/** The same rule for `lsof -F un` output: `u<uid>` then `n<local>-><remote>` lines. */
export function lsofOwnersMatch(out, peerPort, ownPort, uid) {
  const owners = [];
  let owner = null;
  for (const line of String(out).split('\n')) {
    if (line.startsWith('u')) owner = Number(line.slice(1));
    else if (line.startsWith('n')) {
      const [local, remote] = line.slice(1).split('->');
      if (!remote) continue;
      const port = (s) => Number(s.slice(s.lastIndexOf(':') + 1));
      if (port(local) === peerPort && port(remote) === ownPort) owners.push(owner);
    }
  }
  return owners.length > 0 && owners.every((o) => o === uid || o === 0);
}
