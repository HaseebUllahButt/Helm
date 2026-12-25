import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * What Codex helpers used that share their lead's context. Such a helper is a
 * temporary copy of the lead's thread, and Codex saves no file for it. Helm
 * saves the counts it hears live, in the format of Codex's own files, so the
 * same reader adds them to the same account.
 */
export const helperUsageDir = (codexHome) => join(process.env.HELM_DIR || join(homedir(), '.helm'), 'codex-helper-usage',
  createHash('sha256').update(resolve(codexHome)).digest('hex').slice(0, 16));

export class HelperUsage {
  #file;
  #last = '';
  #model = '';
  constructor(codexHome, threadId) { this.#file = join(helperUsageDir(codexHome), `${String(threadId).replace(/[^\w-]/g, '_')}.jsonl`); }

  /** The file marks the thread as a temporary one, also for the next Helm. */
  get exists() { return existsSync(this.#file); }

  #write(type, payload) {
    appendFileSync(this.#file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n', { mode: 0o600 });
  }

  open(model, cwd) {
    mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
    this.#model = model;
    this.#write('turn_context', { model, cwd });
  }

  /** One model call. Codex can report the same one again. */
  add({ last, total }, model, cwd) {
    const said = JSON.stringify(total);
    if (!last || said === this.#last) return;
    this.#last = said;
    if (model !== this.#model) this.open(model, cwd);
    const counts = (u) => u && { input_tokens: u.inputTokens, cached_input_tokens: u.cachedInputTokens, output_tokens: u.outputTokens,
      reasoning_output_tokens: u.reasoningOutputTokens, total_tokens: u.totalTokens };
    this.#write('event_msg', { type: 'token_count', info: { last_token_usage: counts(last), total_token_usage: counts(total) } });
  }
}
