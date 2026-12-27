import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { materialize } from './profiles.js';
import { ENGINES } from './engines.js';
import { HELM_DIR, expand } from './paths.js';
import { agyModelsFromOutput, primeModels } from './models.js';

/**
 * Whether each profile can actually sign in, so the app offers only accounts
 * that work. Discovery finds every alias and install on the box, including a
 * plain `agy` next to the `a1`..`a3` wrappers that hold the real logins - and
 * a signed-out one looks exactly like a working one until its first turn fails.
 *
 * Each CLI is asked the way the profile would run it (its env, and its wrapper
 * script if it has one). The answer is one of:
 *   authenticated   - the CLI says it is signed in
 *   unauthenticated - the CLI says it is not; hide the profile
 *   unknown         - no probe for this engine, or it failed or timed out
 * Only `unauthenticated` hides anything: a slow or odd CLI must never make a
 * working account vanish.
 */

const PROBE_TIMEOUT_MS = 20_000;
const TTL_MS = 10 * 60_000;

/** engine -> { args, read(stdout, stderr, code) } */
const PROBES = {
  claude: {
    args: ['auth', 'status', '--json'],
    read(out) {
      try {
        const parsed = JSON.parse(out);
        return parsed.loggedIn === true ? 'authenticated' : parsed.loggedIn === false ? 'unauthenticated' : 'unknown';
      } catch {
        return /not logged in/i.test(out) ? 'unauthenticated' : 'unknown';
      }
    },
  },
  codex: {
    args: ['login', 'status'],
    read(out, err, code) {
      const text = `${out}\n${err}`;
      if (/not logged in/i.test(text)) return 'unauthenticated';
      return code === 0 && /logged in/i.test(text) ? 'authenticated' : 'unknown';
    },
  },
  agy: {
    // Signed out, agy refuses to list models and says so. Ineligible accounts
    // ask for browser verification instead; keep those unknown with a reason
    // so only signed-out profiles are hidden. Signed in, the answer *is* the
    // model list - handed to models.js below.
    args: ['models'],
    read(out, err) {
      const text = `${out}\n${err}`;
      if (/eligibility check failed|verify your account/i.test(text)) {
        return { status: 'unknown', reason: 'verification_required' };
      }
      if (/sign in/i.test(text)) return 'unauthenticated';
      return /^\S+\t/m.test(out) ? 'authenticated' : 'unknown';
    },
    prime(profile, spec, out) {
      const engine = ENGINES.agy;
      const home = spec.env?.[engine.homeEnv] ?? engine.defaultHome;
      const launcher = profile.wraps ? { cmd: spec.cmd, args: spec.args } : null;
      const value = agyModelsFromOutput(expand(home), out);
      if (value.models.length) primeModels('agy', home, launcher, value);
    },
  },
};

const run = (cmd, args, env) =>
  new Promise((resolve) => {
    execFile(cmd, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1 << 20,
      env: { ...process.env, ...env },
    }, (error, stdout, stderr) => {
      if (error?.killed || error?.code === 'ENOENT') return resolve(null);
      resolve({ out: String(stdout ?? ''), err: String(stderr ?? ''), code: error ? (error.code ?? 1) : 0 });
    });
  });

export async function probeAuthDetail(profile) {
  if (profile.source === 'local-model') return { status: 'authenticated', reason: null };
  const probe = PROBES[profile.engine];
  if (!probe) return { status: 'unknown', reason: null };
  const spec = materialize(profile);
  // A wrapper script needs its own arguments (`agy-profile 1`); an alias's
  // flags (`--model x`) would only get in the way of a subcommand.
  const lead = profile.wraps ? spec.args : [];
  const result = await run(spec.cmd, [...lead, ...probe.args], spec.env);
  if (!result) return { status: 'unknown', reason: null };
  const raw = probe.read(result.out, result.err, result.code);
  const detail = typeof raw === 'string' ? { status: raw, reason: null } : { status: raw.status, reason: raw.reason ?? null };
  if (detail.status === 'authenticated') probe.prime?.(profile, spec, result.out);
  return detail;
}

export async function probeAuth(profile) {
  return (await probeAuthDetail(profile)).status;
}

// profile identity -> { status, at, pending }. Kept on disk too: a restarted
// daemon should not greet the picker with a round of five-second probes.
const cache = new Map();
const keyOf = (p) => JSON.stringify([p.id, p.engine, p.cmd, p.args ?? [], p.env ?? {}, p.envFrom ?? [], p.secretRefs ?? {}, p.unset ?? []]);
const AUTH_FILE = () => join(HELM_DIR, 'auth.json');
let loaded = false;

// A sign-in changes this file without changing the saved profile. Recheck
// immediately instead of hiding a newly signed-in account for ten minutes.
function loginStamp(profile) {
  if (profile.engine !== 'codex') return null;
  const spec = materialize(profile);
  const home = spec.env.CODEX_HOME ?? process.env.CODEX_HOME;
  const path = join(home ? expand(home) : join(spec.env.HOME || process.env.HOME || '', '.codex'), 'auth.json');
  try {
    const s = statSync(path);
    return JSON.stringify([path, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch { return JSON.stringify([path, 'missing']); }
}

function load() {
  if (loaded) return;
  loaded = true;
  try {
    for (const [key, v] of Object.entries(JSON.parse(readFileSync(AUTH_FILE(), 'utf8')))) {
      if (v && typeof v.status === 'string' && typeof v.at === 'number') {
        cache.set(key, { status: v.status, reason: typeof v.reason === 'string' ? v.reason : null, at: v.at, stamp: v.stamp });
      }
    }
  } catch { /* first run */ }
}

function save() {
  const out = {};
  for (const [key, v] of cache) if (v.at) out[key] = { status: v.status, ...(v.reason ? { reason: v.reason } : {}), at: v.at, stamp: v.stamp };
  try {
    const tmp = `${AUTH_FILE()}.tmp`;
    writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    renameSync(tmp, AUTH_FILE());
  } catch { /* the in-memory answer still stands */ }
}

function check(profile, forLaunch = false) {
  const key = keyOf(profile);
  const hit = cache.get(key);
  if (hit?.pending) {
    if (forLaunch) hit.forLaunch = true;
    return hit.pending;
  }
  const stamp = loginStamp(profile);
  const entry = { status: hit?.status, reason: hit?.reason ?? null, at: hit?.at ?? 0, stamp: hit?.stamp, forLaunch };
  entry.pending = probeAuthDetail(profile)
    .catch(() => ({ status: 'unknown', reason: null }))
    .then(({ status, reason }) => {
      cache.set(key, { status, reason, at: Date.now(), stamp, freshForLaunch: entry.forLaunch });
      save();
      return status;
    });
  cache.set(key, entry);
  return entry.pending;
}

/**
 * Each profile's auth status. Probes take seconds (agy asks its server), and
 * the picker is waiting, so this answers from what is already known and
 * re-probes anything older than the TTL behind the answer. It waits - at
 * most `waitMs` - only for a profile never probed before, or for all of them
 * when the caller asked for a refresh. A launch can also check a saved
 * signed-out result again, since the owner may have just signed in.
 */
export async function authStatuses(profiles, { refresh = false, retrySignedOut = false, waitMs = 4000 } = {}) {
  load();
  const waitFor = [];
  for (const p of profiles) {
    const hit = cache.get(keyOf(p));
    const known = hit && typeof hit.status === 'string' && hit.stamp === loginStamp(p);
    const recentCheck = known && hit.freshForLaunch && Date.now() - hit.at < PROBE_TIMEOUT_MS;
    const checkLogin = retrySignedOut && hit?.status === 'unauthenticated' && !recentCheck;
    if (refresh || checkLogin || !known || Date.now() - hit.at >= TTL_MS) {
      const job = check(p, checkLogin);
      // Codex rewrites its sign-in file each time it renews it. An account
      // that was signed in and still has the file is not worth a wait.
      const renewed = hit?.status === 'authenticated' && !loginStamp(p)?.includes('"missing"');
      if (refresh || checkLogin || (!known && !renewed)) waitFor.push(job);
    }
  }
  if (waitFor.length) {
    let timer;
    await Promise.race([
      Promise.all(waitFor),
      new Promise((resolve) => { timer = setTimeout(resolve, waitMs); }),
    ]);
    clearTimeout(timer);
  }
  return new Map(profiles.map(p => {
    const hit = cache.get(keyOf(p));
    const waiting = retrySignedOut && hit?.status === 'unauthenticated' && hit.pending;
    if (retrySignedOut && hit && !hit.pending) hit.freshForLaunch = false;
    return [p.id, waiting ? 'checking' : hit?.status ?? 'unknown'];
  }));
}

/** Cached probe reasons (for example `verification_required`) keyed by profile id. */
export function authReasons(profiles) {
  load();
  return new Map(profiles.map(p => [p.id, cache.get(keyOf(p))?.reason ?? null]).filter(([, r]) => r));
}

/** The profiles worth offering: everything the CLI didn't say is signed out. */
export async function usableProfiles(profiles, options) {
  const statuses = await authStatuses(profiles, options);
  return profiles
    .filter((p) => statuses.get(p.id) !== 'unauthenticated')
    .map((p) => ({ ...p, auth: statuses.get(p.id) }));
}

/** Tests only. */
export function _resetAuthCache() {
  cache.clear();
  loaded = true;
}
