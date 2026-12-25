import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isOut } from '@helm/protocol/balance';
import { normaliseRemote } from './project-key.js';
import { expand } from './paths.js';
import { worktreeBase } from './git.js';

const exec = promisify(execFile);

// A fresh worktree cannot include uncommitted edits. Never send a remote
// URL (possibly with credentials) or the task itself in a capacity probe.
export async function helperProject(cwd) {
  if (!cwd) return null;
  const git = async (...args) => (await exec('git', ['--no-optional-locks', ...args], {
    cwd: expand(cwd), timeout: 2500, maxBuffer: 64 * 1024,
  })).stdout.trimEnd();
  try {
    const [remote, status] = await Promise.all([
      git('config', '--get', 'remote.origin.url'),
      git('status', '--porcelain=v2', '-b', '-z', '--no-ahead-behind'),
    ]);
    const origin = normaliseRemote(remote);
    const lines = status.split('\0').filter(Boolean);
    const commit = /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(lines[0])?.[1];
    if (!origin || /[?#]/.test(origin) || !commit || lines.some(line => !line.startsWith('# '))) return null;
    return { commit, origin: createHash('sha256').update(origin).digest('hex'), name: origin.split('/').at(-1) };
  } catch { return null; }
}

// Only look in folders known on this machine. A peer cannot supply a path.
// Resolve linked checkouts back to their main folder before comparing names.
export async function matchingCheckout(project, folders) {
  if (!project?.name || typeof project.name !== 'string') return null;
  const seen = new Set();
  for (const folder of folders) {
    if (typeof folder !== 'string' || !basename(folder).toLowerCase().includes(project.name) || !existsSync(join(expand(folder), '.git'))) continue;
    const cwd = worktreeBase(folder) ?? folder;
    if (seen.has(cwd)) continue;
    seen.add(cwd);
    const here = await helperProject(cwd);
    if (here && here.commit === project.commit && here.origin === project.origin) return cwd;
  }
  return null;
}

export function acceptsHelper(agent, { profileId, engine, model }) {
  return agent?.id === profileId && agent.engine === engine && agent.available && agent.auth === 'authenticated'
    && agent.models?.includes(model) && !isOut(agent.limits);
}

// A web build peaked near 1.6 GiB in the audit. Estimate how many busy
// cores the available memory can support. This ranks offers, never queues jobs.
export function helperRoom({ cpu, memory } = {}) {
  if (![cpu?.cores, cpu?.used, memory?.total, memory?.used].every(Number.isFinite)
      || cpu.cores <= 0 || cpu.used < 0 || cpu.used > 100 || memory.used < 0 || memory.total < memory.used) return null;
  return Math.min(cpu.cores * (1 - cpu.used / 100), (memory.total - memory.used) / (2 * 1024 ** 3));
}

export async function placeHelper({ net, presence, request, local, probe }) {
  const peers = Object.keys(net.machines).filter(id => id !== net.self && !net.revoked?.[id] && presence[id]?.online);
  if (!peers.length) return null;
  const [here, ...offers] = await Promise.all([local(), ...peers.map(async machine => {
    try {
      const offer = await probe(machine, request);
      if (offer?.cwd && Number.isFinite(offer.room)) return { machine, room: offer.room, cwd: offer.cwd };
    } catch { /* Offline, busy or older Helm. No task was sent. */ }
    return null;
  })]);
  let room = helperRoom(here);
  if (room === null) return null;
  let best = null;
  for (const offer of offers) {
    if (offer && offer.room > room) {
      room = offer.room;
      best = { machine: offer.machine, cwd: offer.cwd };
    }
  }
  return best;
}
