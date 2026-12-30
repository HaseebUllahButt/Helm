import { AcpDriver } from './acp.js';
import { modeFor } from '../modes.js';

/**
 * Grok, headless: `grok agent stdio` speaks ACP over stdio.
 *
 * Verified against grok 1.0.41: `initialize` answers protocol 1 with
 * loadSession, session/list, prompt capabilities and a command menu;
 * `session/new` emits `_x.ai/session/setup` progress notices before the
 * result, which on an unauthenticated box never arrives - that surfaces as
 * the agent's own init error, which is the truth.
 *
 * `--no-leader` keeps this process its own agent: grok can otherwise attach
 * to a shared leader and helm would be steering somebody else's backend.
 * Flags sit between `agent` and `stdio`, so this driver builds argv itself
 * rather than letting profileArgs trail the subcommand.
 */
export const GROK_MIN_VERSION = '1.0.0';

/**
 * Grok offers no mode picker over ACP. A resume of the open session with these
 * fields changes its approvals at once, also during a reply, and overrides
 * `--always-approve` from the start (tried with 1.0.116). `autoMode: false`
 * does not end auto mode; only always-approve does, so that goes first.
 */
async function applyGrokMode(d, id, call) {
  const mode = modeFor('grok', id);
  const set = (_meta) => call('session/resume', { sessionId: d.engineSessionId, cwd: d.cwd, mcpServers: [], _meta });
  if (mode?.approveAll) return set({ yoloMode: true });
  if (mode?.id === 'auto') { d.grokAuto = true; return set({ yoloMode: false, autoMode: true }); }
  // One after the other: Grok handles two at once in any order.
  if (d.grokAuto) {
    const left = await set({ yoloMode: true });
    if (left.error) return left;
    d.grokAuto = false;
    const restricted = await set({ yoloMode: false, autoMode: false });
    if (!restricted.error) return restricted;
    // Never leave Grok in temporary yoloMode if switching back down fails.
    const reverted = await set({ yoloMode: false, autoMode: true });
    if (!reverted.error) d.grokAuto = true;
    else restricted.error = { ...restricted.error, message: `${restricted.error.message} (Grok could not leave full-access mode; restart this chat)` };
    return restricted;
  }
  return set({ yoloMode: false, autoMode: false });
}

export class GrokDriver extends AcpDriver {
  constructor(opts) {
    super({
      engine: 'grok',
      label: 'Grok',
      min: GROK_MIN_VERSION,
      // Unused - args is built below so profile args land before `stdio`.
      args: () => [],
      acpMode: (m) => modeFor('grok', m)?.acp ?? null,
      applyMode: (d, m, call) => applyGrokMode(d, m, call),
      // Grok names this option in its guide and does not list it on a new
      // session. It takes effect at the next message (tried with 1.0.116).
      effortId: 'reasoning_effort',
      effortAtStart: true,
      adoptOption: (d) => d.effort ? ['reasoning_effort', d.effort] : null,
    }, opts);
  }

  get args() {
    const a = ['agent', '--no-leader'];
    const mode = modeFor('grok', this.mode);
    // The only approval flag `grok agent` accepts; finer modes go through
    // ACP session modes / configOptions once the session is up.
    if (mode?.approveAll) a.push('--always-approve');
    if (this.model) a.push('-m', this.model);
    if (this.effort) a.push('--reasoning-effort', this.effort);
    a.push(...this.profileArgs);
    a.push('stdio');
    return a;
  }
}
