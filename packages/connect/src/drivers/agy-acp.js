import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AcpDriver } from './acp.js';
import { AgyDriver } from './agy.js';
import { modeFor } from '../modes.js';
import { HELM_DIR } from '../paths.js';

/**
 * Antigravity CLI (`agy 1.6+`), headless over ACP (`agy acp --stdio`).
 *
 * Unlike `stream-json` (drivers/agy.js), `agy acp` supports live model,
 * thought_level and mode switching, real permission prompts plus `auto` mode,
 * native image prompts, `/compact` and other slash commands, session resume,
 * cancellation and per-turn usage.
 *
 * To avoid breaking live chats during an upgrade, a hosted `agy` process
 * that predates the `.agy-acp` marker is adopted with the legacy stream-json
 * driver instead of ACP. Every new launch requires `agy acp --help` to work.
 */
export const agyAcpMarker = (procId) => join(HELM_DIR, 'agent-starts', `${procId}.agy-acp`);

const acpChecks = new Map();

export function hasLegacyAgyProc(opts) {
  return !!(opts?.procId && opts?.procHost?.hasProc?.(opts.procId) && !existsSync(agyAcpMarker(opts.procId)));
}

/** Verify that this binary (or wrapper + args) supports the `acp` subcommand. */
export async function checkAgyAcpSupport(cmd, profileArgs = [], env = {}) {
  const key = JSON.stringify([cmd, ...profileArgs]);
  if (acpChecks.get(key) === true) return;
  const ok = await new Promise((resolve) => {
    execFile(cmd, [...profileArgs, 'acp', '--help'], {
      timeout: 10_000,
      maxBuffer: 1 << 18,
      env: { ...process.env, ...env },
    }, (error) => resolve(!error));
  });
  if (!ok) {
    throw new Error('Antigravity CLI needs an update to support ACP. Run `agy update` and try again.');
  }
  acpChecks.set(key, true);
}

/** Tests only. */
export function _resetAgyAcpChecks() { acpChecks.clear(); }

/** Map flat CLI slugs like `gemini-helium-xhigh` to ACP base model + thought_level. */
export function normalizeAgyModel(requested, catalog) {
  const list = catalog?.models ?? [];
  if (!requested || list.includes(requested)) return { model: requested, effort: null };
  const m = /^(.*)-(low|medium|high|xhigh|max)$/.exec(requested);
  if (m && list.includes(m[1])) return { model: m[1], effort: m[2] };
  return null;
}

/** Extract Antigravity's latest per-turn usage snapshot from `usage_update`. */
export function agyReplyUsage(update) {
  const t = update?._meta?.antigravity?.turnUsage;
  if (!t || typeof t.inputTokens !== 'number') return null;
  return {
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens ?? 0,
    cachedReadTokens: t.cachedReadTokens ?? 0,
    cachedWriteTokens: t.cachedWriteTokens ?? 0,
    thoughtTokens: t.thoughtTokens ?? 0,
    totalTokens: t.totalTokens ?? (t.inputTokens + (t.outputTokens ?? 0)),
  };
}

const cleanMarker = (d) => {
  if (d.procId) rmSync(agyAcpMarker(d.procId), { force: true });
};

export class AgyAcpDriver extends AcpDriver {
  constructor(opts) {
    // Finish an already-running pre-upgrade stream-json process cleanly.
    if (hasLegacyAgyProc(opts)) return new AgyDriver(opts);
    super({
      engine: 'agy',
      label: 'Antigravity CLI',
      min: null, // checkStart probes `agy acp --help` directly
      args: () => [], // overridden below so wrapper profileArgs come first
      acpMode: (m) => modeFor('agy', m)?.acp ?? null,
      effortId: 'thought_level',
      resumeVerb: 'session/resume',
      startKey: (d) => (modeFor('agy', d.mode)?.skipPermissions ? 'yolo' : 'interactive'),
      normalizeModel: normalizeAgyModel,
      replyUsage: agyReplyUsage,
      canAdopt: (d) => !d.procId || existsSync(agyAcpMarker(d.procId)),
      checkStart: (d) => checkAgyAcpSupport(d.cmd, d.profileArgs, d.env),
      onBeforeOpen: (d) => {
        if (!d.procId) return;
        mkdirSync(join(HELM_DIR, 'agent-starts'), { recursive: true });
        writeFileSync(agyAcpMarker(d.procId), '');
      },
      onStartError: cleanMarker,
      onExit: cleanMarker,
      explainError: (message) => /eligibility check failed|verify your account/i.test(String(message ?? ''))
        ? 'This Antigravity account needs browser verification. Run `agy models` (or its profile wrapper) in a terminal and open the link it prints.'
        : null,
    }, opts);
  }

  get args() {
    const a = [...this.profileArgs, 'acp', '--stdio'];
    const mode = modeFor('agy', this.mode);
    if (mode?.skipPermissions) a.push('--dangerously-skip-permissions');
    return a;
  }
}
