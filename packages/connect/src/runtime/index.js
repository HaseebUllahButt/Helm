import { EventEmitter } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * SessionRuntime — the contract helm needs from whatever actually owns the
 * terminals.
 *
 * helm itself knows nothing about herdr, tmux or PTYs; it knows it can create
 * a session in a directory with an environment, put an agent in it, read what
 * came out, send input, and be told when the agent's state changes. Anything
 * that can do those things can back helm.
 *
 * Implementations emit:
 *   'status' { paneId, status, agent }   status: idle|working|blocked|done|unknown
 *   'closed' { paneId }
 *
 * and declare what they can do:
 *   capabilities.agentState  - reports blocked/working/done without us parsing output
 *   capabilities.rawStream   - can stream raw terminal bytes rather than rendered text
 *   capabilities.persistent  - sessions outlive the helm daemon
 *
 * @typedef {Object} SessionHandle
 * @property {string} paneId
 * @property {string} [workspaceId]
 * @property {string} [tabId]
 * @property {string} [agentName]
 */

// Helm owns its chats and terminals. Only external panes need Herdr.
// Keep old pane records readable as exited when that program is absent.
class LocalRuntime extends EventEmitter {
  capabilities = { panes: false };
  async ensureReady() { return { name: 'helm' }; }
  async listLive() { return new Map(); }
  watch() {}
  stop() {}
  async close() {}
  async read() { throw new Error('This terminal is no longer connected. Open a new terminal.'); }
  async sendText() { return this.read(); }
  async sendPrompt() { return this.read(); }
}

function hasHerdr() {
  return (process.env.PATH || '').split(delimiter).some(dir => {
    if (!dir) return false;
    try { accessSync(join(dir, 'herdr'), constants.X_OK); return true; }
    catch { return false; }
  });
}

export async function createRuntime(kind = process.env.HELM_RUNTIME, opts = {}) {
  if (!kind) kind = process.env.HELM_HERDR_BIN || opts.herdr || hasHerdr() ? 'herdr' : 'helm';
  if (kind === 'helm') return new LocalRuntime();
  if (kind === 'herdr') {
    const { HerdrRuntime } = await import('./herdr-runtime.js');
    return new HerdrRuntime(opts);
  }
  throw new Error(`unknown session runtime: ${kind}`);
}
