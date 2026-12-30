import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { limitWindows } from '@helm/protocol/limits';
import { HELM_DIR } from './paths.js';
import { accountKey } from './settings.js';
import { materialize } from './profiles.js';
import { ENGINES } from './engines.js';
import { readCodexLimits, resetCredits } from './codex-limits.js';

const expand = (p) => p.replace(/^~(?=\/|$)/, homedir());
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const fingerprint = (engine, id) => createHash('sha256').update(`${engine}\0${id}`).digest('hex').slice(0, 16);

/**
 * Who the provider bills, the same on every machine - so one account used
 * from the laptop and the VM is one row with the newest reading, not two.
 * The local account key cannot say this: it names a home folder, and the
 * same login lives in ~/.claude-personal here and ~/.claude there.
 *
 * - A saved token is already named by a hash of its value (`HELM_SECRET_…`),
 *   identical wherever the same token was added.
 * - A browser login carries the provider's account id: Claude's
 *   `.claude.json` oauthAccount, Codex's auth.json account_id. Antigravity's
 *   sign-in file can hold the email.
 *
 * Only a one-way fingerprint leaves the machine. Null when nothing local
 * names the account; those rows stay per machine.
 */
export function accountIdentity(profile) {
  if (profile.wraps) return null;
  const token = Object.values(profile.secretRefs ?? {}).find((ref) => /^HELM_SECRET_[0-9a-f]{16,}$/.test(ref));
  if (token) return fingerprint(profile.engine, `token:${token}`);
  if ((profile.envFrom ?? []).length) return null;
  if (profile.engine === 'claude') {
    const dir = profile.env?.CLAUDE_CONFIG_DIR;
    const id = readJson(dir ? join(expand(dir), '.claude.json') : join(homedir(), '.claude.json'))?.oauthAccount?.accountUuid;
    return typeof id === 'string' && id ? fingerprint('claude', `account:${id}`) : null;
  }
  if (profile.engine === 'codex') {
    const auth = readJson(join(expand(profile.env?.CODEX_HOME ?? '~/.codex'), 'auth.json'));
    const id = auth?.tokens?.account_id;
    return typeof id === 'string' && id ? fingerprint('codex', `account:${id}`) : null;
  }
  // Some machines keep the Antigravity login in the system keyring: no file, no name.
  if (profile.engine === 'agy') {
    const { homeEnv, defaultHome } = ENGINES.agy;
    const id = readJson(join(expand(profile.env?.[homeEnv] ?? defaultHome), 'antigravity-cli/antigravity-oauth-token'))?.id_token_email;
    return typeof id === 'string' && id ? fingerprint('agy', `email:${id.toLowerCase()}`) : null;
  }
  return null;
}

/** Keep only quota readings, never the provider's credentials or raw payload. */
export class AccountLimits {
  constructor({ file = join(HELM_DIR, 'account-limits.json') } = {}) {
    this.file = file;
    // Banked resets live beside the windows, so older daemons still read the windows file.
    this.resetsFile = file.replace(/\.json$/, '') + '-resets.json';
    this.refreshes = new Map();
    try { this.rows = new Map(Object.entries(JSON.parse(readFileSync(file, 'utf8')))); }
    catch { this.rows = new Map(); }
    const resets = readJson(this.resetsFile);
    this.resets = new Map(resets && typeof resets === 'object' && !Array.isArray(resets) ? Object.entries(resets) : []);
  }

  record(account, event, at = Date.now(), persist = true, { replace = false } = {}) {
    if (!Number.isFinite(at) || at <= 0) return;
    let changed = false;
    const windows = limitWindows(event);
    if (windows.length) {
      if (replace) {
        const latest = Math.max(0, ...(this.rows.get(account) ?? []).map(w => w.at ?? 0));
        if (latest < at) {
          this.rows.set(account, windows.map(w => ({ ...w, at })));
          changed = true;
        }
      } else {
        const merged = new Map((this.rows.get(account) ?? []).map(w => [w.label, w]));
        for (const w of windows) {
          if ((merged.get(w.label)?.at ?? 0) >= at) continue;
          merged.set(w.label, { ...w, at });
          changed = true;
        }
        if (changed) this.rows.set(account, [...merged.values()]);
      }
    }
    const resets = resetCredits(event?.codexResets);
    if (resets && (this.resets.get(account)?.at ?? 0) < at) {
      this.resets.set(account, { ...resets, at });
      changed = true;
    }
    if (changed) this.onReading?.(account, at, windows, resets);
    if (changed && persist) this.save();
  }

  windows(profile) { return this.rows.get(accountKey(profile)) ?? []; }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    for (const [file, rows] of [[this.file, this.rows], [this.resetsFile, this.resets]]) {
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(rows)), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
  }

  /** One migration of recent retained events, without loading chat attachments. */
  async seed(sessions, profiles, eventsDir) {
    const keys = new Map(profiles.map(p => [p.id, accountKey(p)]));
    const count = new Map();
    for (const s of [...sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))) {
      const key = keys.get(s.profileId);
      if (!key || !['claude', 'codex'].includes(s.engine) || !/^[\w-]+$/.test(s.id)) continue;
      const n = count.get(key) ?? 0;
      if (n >= 3) continue;
      count.set(key, n + 1);
      try {
        const content = await readFile(join(eventsDir, `${s.id}.jsonl`), 'utf8');
        for (const line of content.split('\n')) {
          if (!line.includes('"limits"')) continue;
          try {
            const e = JSON.parse(line);
            if (e.type === 'limits' && Number.isFinite(e.at)) this.record(key, e, e.at, false);
          } catch { /* a torn last event is not a reading */ }
        }
      } catch { /* no retained history for this session */ }
    }
    this.save();
  }

  /** Native Claude has no stream-json quota events. Read its cache, then its OAuth quota endpoint. */
  async refreshClaude(profiles, { fetchUsage = fetch, spec = materialize, now = Date.now() } = {}) {
    const unique = new Map(profiles.filter(p => p.engine === 'claude' && !p.disabled && !p.wraps).map(p => [accountKey(p), p]));
    await Promise.all([...unique].map(async ([key, profile]) => {
      const pending = this.refreshes.get(key);
      if (pending && now - pending.at < 15 * 60_000) return pending.work;
      const work = (async () => {
        const env = spec(profile).env;
        // An API-key or proxy login cannot borrow the browser login's quota cache.
        if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return;
        const home = expand(env.CLAUDE_CONFIG_DIR || '~/.claude');
        const config = readJson(join(home, '.claude.json'))
          ?? (home === join(homedir(), '.claude') ? readJson(join(homedir(), '.claude.json')) : null);
        const cached = config?.cachedUsageUtilization;
        if (!env.CLAUDE_CODE_OAUTH_TOKEN && cached?.utilization) this.record(key, claudeQuota(cached.utilization), cached.fetchedAtMs);
        const recent = (this.rows.get(key) ?? []).filter(w => !w.resetsAt || w.resetsAt * 1000 > now);
        if (recent.length && recent.every(w => now - w.at < 15 * 60_000)) return;
        // The CLI token, when supplied, owns the quota rather than the config folder's login.
        const saved = readJson(join(home, '.credentials.json'))?.claudeAiOauth;
        const token = env.CLAUDE_CODE_OAUTH_TOKEN || saved?.accessToken;
        if (!token || (!env.CLAUDE_CODE_OAUTH_TOKEN && saved.expiresAt && saved.expiresAt <= now)) return;
        const response = await fetchUsage('https://api.anthropic.com/api/oauth/usage', {
          headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
          signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) return; // Retain the last reading and back off, including on 429.
        this.record(key, claudeQuota(await response.json()), now);
      })().catch(() => {}); // Credentials and provider errors never leave this machine.
      this.refreshes.set(key, { at: now, work });
      await work;
    }));
  }

  /**
   * Codex says how many resets an account has banked only when asked. Ask
   * a private app-server, at most every 15 minutes per account. The same
   * read brings fresh windows for an account with no chat open.
   */
  async refreshCodex(profiles, { read = readCodexLimits, spec = materialize, now = Date.now() } = {}) {
    const unique = new Map(profiles.filter(p => p.engine === 'codex' && !p.disabled && !p.wraps).map(p => [accountKey(p), p]));
    await Promise.all([...unique].map(async ([key, profile]) => {
      const pending = this.refreshes.get(key);
      if (pending && now - pending.at < 15 * 60_000) return pending.work;
      if (now - (this.resets.get(key)?.at ?? 0) < 15 * 60_000) return;
      const work = (async () => {
        const { cmd, env } = spec(profile);
        const live = await read(cmd || 'codex', env);
        if (!live) return;
        const byId = live.rateLimitsByLimitId && typeof live.rateLimitsByLimitId === 'object' ? Object.values(live.rateLimitsByLimitId) : [];
        const at = Date.now();
        for (const snapshot of byId.length ? byId : [live.rateLimits]) if (snapshot) this.record(key, { codex: snapshot }, at, false);
        this.record(key, { codexResets: live.rateLimitResetCredits }, at, false);
        this.save();
      })().catch(() => {}); // Credentials and provider errors never leave this machine.
      this.refreshes.set(key, { at: now, work });
      await work;
    }));
  }

  /** Ask `agy usage --json` at most every 15 minutes per account, including wrappers. */
  async refreshAgy(profiles, { read = readAgyLimits, spec = materialize, now = Date.now() } = {}) {
    const unique = new Map(profiles.filter(p => p.engine === 'agy' && !p.disabled).map(p => [accountKey(p), p]));
    await Promise.all([...unique].map(async ([key, profile]) => {
      const pending = this.refreshes.get(key);
      if (pending && now - pending.at < 15 * 60_000) return pending.work;
      const recent = (this.rows.get(key) ?? []).filter(w => !w.resetsAt || w.resetsAt * 1000 > now);
      if (recent.length && recent.every(w => now - w.at < 15 * 60_000)) return;
      const work = (async () => {
        const s = spec(profile);
        const lead = profile.wraps ? s.args : [];
        const groups = await read(s.cmd || 'agy', lead, s.env);
        if (!Array.isArray(groups) || !groups.length) return;
        this.record(key, { agy: { groups } }, now, true, { replace: true });
      })().catch(() => {}); // Retain the last reading on failure or verification errors.
      this.refreshes.set(key, { at: now, work });
      await work;
    }));
  }

  report(profiles) {
    const accounts = new Map();
    let unsupported = 0;
    for (const p of profiles) {
      if (p.disabled || p.engine === 'shell') continue;
      const key = accountKey(p);
      if (accounts.has(key)) { accounts.get(key).aliases.push(p.id); continue; }
      const home = Object.values(p.env ?? {}).find(v => /^[~/]/.test(v));
      const suffix = (home?.split('/').pop() ?? '').replace(/^\.?(claude|codex)-?/, '');
      const identity = accountIdentity(p);
      accounts.set(key, { account: key, engine: p.engine,
        label: suffix || (p.wraps ? p.id : 'default'), aliases: [p.id],
        ...(identity ? { identity } : {}),
        ...(this.resets.has(key) ? { resetCredits: this.resets.get(key) } : {}),
        windows: this.rows.get(key) ?? [] });
    }
    const supported = [...accounts.values()].filter(a => {
      if (['claude', 'codex', 'agy'].includes(a.engine)) return true;
      unsupported++;
      return false;
    });
    for (const a of supported) {
      if ([...accounts.values()].filter(b => b.engine === a.engine && b.label === a.label).length > 1) {
        a.displayLabel = `${a.label} (${a.aliases[0]})`;
      }
    }
    supported.sort((a, b) => Number(!!b.windows.length) - Number(!!a.windows.length)
      || a.engine.localeCompare(b.engine) || a.label.localeCompare(b.label));
    return { accounts: supported, unsupported };
  }
}

/** OAuth utilization is a percentage; stream-json utilization is a fraction. */
export function claudeQuota(data) {
  const windows = {};
  for (const key of ['five_hour', 'seven_day']) {
    const window = data?.[key];
    if (typeof window?.utilization !== 'number' || !Number.isFinite(window.utilization) || window.utilization < 0) continue;
    const resetsAt = typeof window.resets_at === 'number' ? window.resets_at : Date.parse(window.resets_at) / 1000;
    windows[key] = { utilization: window.utilization / 100, resetsAt };
  }
  return { claude: { unifiedWindows: windows } };
}

/** Run `agy usage --json` and return quota groups, or null on any failure. */
export function readAgyLimits(cmd, leadArgs = [], env = {}) {
  return new Promise((resolve) => {
    execFile(cmd, [...leadArgs, 'usage', '--json'], {
      timeout: 15_000,
      maxBuffer: 1 << 20,
      env: { ...process.env, ...env },
    }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const groups = JSON.parse(String(stdout ?? ''))?.command?.data?.groups;
        resolve(Array.isArray(groups) ? groups : null);
      } catch { resolve(null); }
    });
  });
}
