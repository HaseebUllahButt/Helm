import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { configDir } from './context-limit.js';

/**
 * How much one read or one command may add to a chat. All of it stays in
 * the chat, and each later step reads it again. On 2026-12-22 one chat
 * opened whole source files and grew from 180k to 361k in four minutes, so
 * Claude had to shorten it. The owner asked for a rule (`usageNote`) and
 * for these limits. Both use the CLI's own settings: nothing is lost, the
 * agent is told, and it can read the next part. A number the owner set on
 * the account wins.
 */
export const CLAUDE_READ_TOKENS = 8_000; // Claude's own: 25,000
export const CLAUDE_OUTPUT_CHARS = 16_000; // Claude's own: 30,000; the rest goes to a file
export const CODEX_OUTPUT_TOKENS = 6_000; // Codex's own: 10,000; it cuts the middle

const READ_VAR = 'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS';

/** Claude accepts one `--settings`: take it out of the arguments so more can be added. */
export function takeClaudeSettings(args, cwd = process.cwd()) {
  const rest = [];
  let settings = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg !== '--settings' && !arg.startsWith('--settings=')) { rest.push(arg); continue; }
    const value = arg === '--settings' ? args[++i] : arg.slice('--settings='.length);
    if (!value) throw new Error('--settings needs a JSON object or file');
    settings = JSON.parse(value.trimStart().startsWith('{') ? value : readFileSync(resolve(cwd, value), 'utf8'));
    if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error('--settings needs a JSON object');
  }
  return { rest, settings };
}

/** `settings` with the limits added where neither it, the environment nor the account has a number. */
export function withReadLimits(settings = {}, env = process.env) {
  let account = {};
  try { account = JSON.parse(readFileSync(join(configDir(env), 'settings.json'), 'utf8')) ?? {}; } catch { /* no settings yet */ }
  const out = { ...settings };
  if (out.bashOutputMaxChars === undefined && account.bashOutputMaxChars === undefined && !env?.BASH_MAX_OUTPUT_LENGTH) {
    out.bashOutputMaxChars = CLAUDE_OUTPUT_CHARS;
  }
  if (!env?.[READ_VAR] && !account.env?.[READ_VAR] && !out.env?.[READ_VAR]) {
    out.env = { ...out.env, [READ_VAR]: String(CLAUDE_READ_TOKENS) };
  }
  return out;
}

/** The Codex thread setting, or nothing when the account's config.toml has its own. */
export function codexReadLimit(env) {
  const home = (env?.CODEX_HOME || process.env.CODEX_HOME || '~/.codex').replace(/^~(?=\/|$)/, homedir());
  try { if (/^\s*tool_output_token_limit\s*=/m.test(readFileSync(join(home, 'config.toml'), 'utf8'))) return {}; } catch { /* no config yet */ }
  return { tool_output_token_limit: CODEX_OUTPUT_TOKENS };
}
