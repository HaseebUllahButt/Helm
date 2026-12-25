import { readFileSync, existsSync, mkdirSync, statSync, chmodSync, renameSync } from 'node:fs';
import { discoverProfiles } from './discover.js';
import { ENGINES } from './engines.js';
import { HELM_DIR, PROFILES_FILE, SECRETS_FILE, expand } from './paths.js';
import { migrateProfileSettings, replaceFile } from './settings.js';
import { opencodeServiceSessions, opencodeServiceProfile } from './opencode-service.js';
import { cachedModelProfiles } from './local-model-accounts.js';

const write = (file, body, mode = 0o600) => {
  mkdirSync(HELM_DIR, { recursive: true, mode: 0o700 });
  chmodSync(HELM_DIR, 0o700);
  replaceFile(file, body, mode);
};

export function loadProfiles() {
  if (!existsSync(PROFILES_FILE)) return null;
  try {
    return JSON.parse(readFileSync(PROFILES_FILE, 'utf8'));
  } catch {
    return null;
  }
}

export function saveProfiles(profiles) {
  // Discovery finds most accounts again, but not the owner's own ones. Keep
  // the file they are in; refusing to save would leave no account to use.
  if (existsSync(PROFILES_FILE) && !loadProfiles()) {
    renameSync(PROFILES_FILE, `${PROFILES_FILE}.damaged`);
    console.error(`helm: could not read the saved accounts. The old file is ${PROFILES_FILE}.damaged`);
  }
  write(PROFILES_FILE, JSON.stringify({ version: 1, profiles }, null, 2), 0o600);
}

/**
 * Secrets found while importing aliases are written here, not into the
 * profile. The profile keeps only the variable name; this file keeps the
 * value, stays on this machine, and is never sent to the relay.
 */
export function saveSecrets(secrets) {
  if (!Object.keys(secrets).length) return;
  const existing = readSecrets();
  const merged = { ...existing, ...secrets };
  const body =
    '# Written by helm. Values stay on this machine and are never uploaded.\n' +
    Object.entries(merged).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
  write(SECRETS_FILE, body, 0o600);
}

export function readSecrets() {
  if (!existsSync(SECRETS_FILE)) return {};
  const out = {};
  for (const line of readFileSync(SECRETS_FILE, 'utf8').split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

/** Discover, merge with anything already saved, and persist. */
export async function refreshProfiles({ keepCustom = true } = {}) {
  const { profiles: found, secrets, installed } = await discoverProfiles();
  saveSecrets(secrets);

  const saved = loadProfiles();
  if (saved && keepCustom) {
    // Discovery can run while an installer replaces a binary. Missing tools
    // and shell aliases do not authorize deleting saved accounts.
    const custom = saved.profiles.filter((p) => p.source === 'custom' || !found.some(next => next.id === p.id));
    const disabled = new Set(
      saved.profiles.filter((p) => p.disabled).map((p) => p.id)
    );
    for (const p of found) if (disabled.has(p.id)) p.disabled = true;
    found.push(...custom);
  }
  if (saved?.profiles) migrateProfileSettings(saved.profiles, found);
  await addServiceProfile(found);
  saveProfiles(found);
  return { profiles: found, installed };
}

export async function getProfiles() {
  const saved = loadProfiles();
  const profiles = saved?.profiles?.length ? saved.profiles : (await refreshProfiles()).profiles;
  if (await addServiceProfile(profiles)) saveProfiles(profiles);
  return [...profiles, ...cachedModelProfiles(profiles)];
}

async function addServiceProfile(profiles) {
  if (!profiles.some((p) => p.engine === 'opencode2')) {
    await opencodeServiceSessions();
    const service = opencodeServiceProfile();
    // An O2 installed outside the login shell's PATH is still usable. The
    // validated local service tells us its real command, including wrappers.
    if (service) { profiles.push(service); return true; }
  }
  return false;
}

/**
 * Whether the saved list is old enough that discovery is worth re-running.
 * A CLI installed after this machine joined never appears otherwise - the
 * file is written at join and nothing checks it again until asked to.
 */
const PROFILE_TTL_MS = 5 * 60_000;
export function profilesStale() {
  try {
    return Date.now() - statSync(PROFILES_FILE).mtimeMs > PROFILE_TTL_MS;
  } catch {
    return true;
  }
}

let rediscovering = null;

/**
 * getProfiles, but rediscovers when the saved list is old enough to predate
 * a CLI installed after this machine joined. Anything that answers "what
 * can this machine run" should ask this, not getProfiles.
 *
 * Discovery takes a second or two (an interactive shell for the aliases, a
 * login shell per engine), and the picker is waiting on this answer. So a
 * stale list is answered as saved and rediscovered behind it; the next ask
 * gets the new one. Only a machine with no list at all waits for discovery.
 */
export async function currentProfiles() {
  const saved = loadProfiles();
  if (!saved?.profiles?.length) return (await refreshProfiles()).profiles;
  if (profilesStale() && !rediscovering) {
    rediscovering = refreshProfiles()
      .catch(() => {})
      .finally(() => { rediscovering = null; });
  }
  return saved.profiles;
}

/** Resolve the command, arguments and environment for a profile. */
export function materialize(profile) {
  const secrets = readSecrets();
  const env = {};

  for (const [k, v] of Object.entries(profile.env || {})) {
    env[k] = expand(v);
  }
  for (const name of profile.envFrom || []) {
    const ref = profile.secretRefs?.[name] ?? name;
    if (secrets[ref]) env[name] = secrets[ref];
  }
  // A blank value masks an inherited variable that the alias unsets.
  for (const name of profile.unset || []) env[name] = '';

  const engine = ENGINES[profile.engine];
  return {
    env,
    cmd: expand(profile.cmd),
    args: profile.args || [],
    plain: !!engine?.plain,
  };
}
