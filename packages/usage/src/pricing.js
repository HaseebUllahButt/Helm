/**
 * What a token costs, per model, on the day it was spent.
 *
 * Rates are published per million tokens and change - Codex re-cut its card on
 * 2026-07-30 -
 * so every lookup takes the date the tokens were actually spent rather than
 * today's. That is the whole reason the scanners cache raw token counts and
 * price them at read time: a rate corrected here reaches history that will
 * never be touched again.
 *
 * A model with no entry is reported `unpriced` rather than costed at zero. A
 * missing rate should look missing.
 *
 * Extracted from BroMyLimits (the cc-usage-dashboard), which is where these
 * tables are maintained and checked against the published cards.
 */

// (checked 2026-09-24), $ per million tokens. cacheWrite is the 5-minute
// rate (1.25x input); a 1-hour write bills at 2x input, and the transcripts
// say which it was (`cacheWrite1h`), so claudeModelCost prices the two apart.
export const CLAUDE_PRICING = {
  'claude-fable-5': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 },
  // From 5.1 on, Fable and Mythos cache reads cost 0.025x input (checked 2026-11-10).
  'claude-fable-5-1': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 },
  'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-mythos-5': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 1 },
  'claude-mythos-5-1': { input: 10, output: 50, cacheWrite: 12.5, cacheRead: 0.25 },
  'claude-mythos-5-2': { input: 8, output: 40, cacheWrite: 10, cacheRead: 0.2 },
  'claude-opus-5-6': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-6': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-1': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-opus-4': { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
  // From Sonnet 5.5 on, cache reads cost 0.05x input (checked 2026-12-30).
  'claude-sonnet-5-6': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 },
  // The launch price stayed: the rise planned for 2026-09-01 did not happen (checked 2026-12-30).
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  // Haiku 5.5 bills 5x above 100K prompt tokens. Buckets do not keep prompt
  // sizes, so this is the lower rate and the figure is a floor.
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-haiku-3-5': { input: 0.8, output: 4, cacheWrite: 1, cacheRead: 0.08 },
};

// Model names in ccusage's JSON sometimes carry a dated suffix
// (claude-haiku-4-5-20251001) — strip it to match the rate table above.
const isClaudeModel = (m) => /^(?:anthropic\/)?claude-/.test(m);

export function normalizeClaudeModel(modelName) {
  return String(modelName ?? '').replace(/^anthropic\//, '').replace(/-(minimal|low|medium|high|xhigh|max|thinking)$/, '').replace(/-\d{8}$/, '');
}

export function claudeRatesFor(modelName) {
  const base = normalizeClaudeModel(modelName);
  return Object.hasOwn(CLAUDE_PRICING, base) ? CLAUDE_PRICING[base] : null;
}

export function claudeModelCost(modelName, tokens) {
  const rates = claudeRatesFor(modelName);
  const { inputTokens = 0, outputTokens = 0, cacheCreationTokens = 0, cacheCreation1hTokens = 0, cacheReadTokens = 0 } = tokens;
  if (!rates) return null;
  const hour = Math.min(cacheCreation1hTokens, cacheCreationTokens);
  return {
    input: (inputTokens * rates.input) / 1_000_000,
    output: (outputTokens * rates.output) / 1_000_000,
    cacheWrite: ((cacheCreationTokens - hour) * rates.cacheWrite + hour * rates.input * 2) / 1_000_000,
    cacheRead: (cacheReadTokens * rates.cacheRead) / 1_000_000,
  };
}

export const CODEX_PRICING = {
  // input / cachedInput / output, $ per million tokens (standard, short context)
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol and -astra
  // (checked 2026-12-01). Above 272K prompt tokens both bill 2x input and
  // 1.5x output. Buckets do not keep prompt sizes, so these are floors.
  // https://openai.com/index/introducing-gpt-6-3-astra/
  'gpt-6.3-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6-astra': { input: 10, cachedInput: 1, output: 50 },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, output: 10 },
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra (checked 2026-10-27)
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5 },
  'gpt-6-sol': { input: 2, cachedInput: 0.2, output: 10 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-5.6-sol': { input: 4, cachedInput: 0.4, output: 20 },
  'gpt-5.6-terra': { input: 2, cachedInput: 0.2, output: 12 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2 },
  'gpt-5.5': { input: 5, cachedInput: 0.5, output: 30 },
  'gpt-5.5-pro': { input: 30, cachedInput: 30, output: 180 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5.4-pro': { input: 30, cachedInput: 30, output: 180 },
};

export const CODEX_CUTOVER_MS = Date.parse('2026-07-30T00:00:00Z');
export const CODEX_PRICING_PRE_CUT = {
  'gpt-5.6-luna': { input: 1.0, cachedInput: 0.1, output: 6 },
  'gpt-5.6-terra': { input: 2.5, cachedInput: 0.25, output: 15 },
};
// Sol's promotional cut began 2026-08-21; before it, the old card.
export const CODEX_SOL_PROMO_START_MS = Date.parse('2026-08-21T00:00:00Z');
export const CODEX_PRICING_PRE_SOL_PROMO = {
  'gpt-5.6-sol': { input: 5, cachedInput: 0.5, output: 30 },
};

/** A Codex model's card on the day the tokens were spent, or undefined. */
export function codexRatesFor(modelName, date) {
  const key = String(modelName || '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const ms = date ? Date.parse(date) : NaN;
  if (Number.isFinite(ms) && ms < CODEX_CUTOVER_MS && Object.hasOwn(CODEX_PRICING_PRE_CUT, key)) return CODEX_PRICING_PRE_CUT[key];
  if (Number.isFinite(ms) && ms < CODEX_SOL_PROMO_START_MS && Object.hasOwn(CODEX_PRICING_PRE_SOL_PROMO, key)) return CODEX_PRICING_PRE_SOL_PROMO[key];
  return Object.hasOwn(CODEX_PRICING, key) ? CODEX_PRICING[key] : undefined;
}

/**
 * Every other CLI's models: OpenCode's own catalogue and the providers behind
 * it, as listed on models.dev (the catalogue OpenCode prices from), checked
 * 2026-10-06. $ per million tokens; cacheWrite is given only where the
 * provider bills writes apart, otherwise a write costs input.
 *
 * OpenCode's free models are listed at $0 on purpose: OpenCode records their
 * cost as nothing, and leaving them out made them read as unknown rather than
 * free. Models nobody publishes a rate for - OpenCode's union-alpha, Devin's
 * compactor, Codex's own codex-auto-review and chatgpt-web - stay
 * out, so they still say unpriced.
 */
const FREE = { input: 0, cachedInput: 0, output: 0 };
export const OTHER_PRICING = {
  // https://docs.devin.ai/desktop/models (extra usage, before plan allowances)
  'swe-2': { input: 3, cachedInput: 0.3, output: 15 },
  'swe-2.1': { input: 2, cachedInput: 0.2, output: 10 },
  'swe-2-flash': { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  'big-pickle': FREE,
  'fledge-alpha-free': FREE,
  'hy3-free': FREE,
  'ling-3.0-flash-fin-free': FREE,
  'longcat-2.0-free': FREE,
  'mimo-v2.5-free': FREE,
  'mimo-v2.6-flash-free': FREE,
  'muse-spark-1.2-contributor-free': FREE,
  'muse-spark-1.3-contributor-free': FREE,
  'nemotron-3-ultra-free': FREE,
  'nemotron-3.5-lightning-free': FREE,
  'deepseek-v4-flash': { input: 0.14, cachedInput: 0.028, output: 0.28 },
  'deepseek-v4.1-flash': { input: 0.3, cachedInput: 0.006, output: 1.2 },
  'deepseek-v4-pro': { input: 1.74, cachedInput: 0.145, output: 3.84 },
  'glm-5.3-flash': { input: 0.15, cachedInput: 0.03, output: 0.5 },
  'gpt-5.4-mini-fast': { input: 1.5, cachedInput: 0.15, output: 9 },
  'grok-4.20-0309-non-reasoning': { input: 1.25, cachedInput: 0.2, output: 2.5 },
  'grok-4.5': { input: 2, cachedInput: 0.3, output: 6 },
  'grok-4.6': { input: 2, cachedInput: 0.5, output: 6 },
  'hy3': { input: 0.14, cachedInput: 0.035, output: 0.58 },
  'hy4-preview': { input: 0.834, cachedInput: 0.042, output: 2.501 },
  'minimax-m3': { input: 0.3, cachedInput: 0.06, output: 1.2 },
  'muse-spark-1.2': { input: 1.25, cachedInput: 0.15, output: 4.25 },
};

/**
 * Rates for a model outside Claude's and Codex's own tables, or undefined.
 * Devin names models with dashes for dots and the effort tacked on -
 * `gpt-5-6-sol-high` is gpt-5.6-sol, `deepseek-v4-1-flash-high` is
 * deepseek-v4.1-flash - so its names are read that way too.
 */
export function otherRatesFor(modelName, date) {
  const name = String(modelName || '').replace(/^[a-z0-9-]+\//, '');
  const plain = name.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, '');
  for (const id of [name, plain, plain.replace(/(\d)-(\d)/g, '$1.$2')]) {
    // Devin's promotional extra-usage rates end at midnight Pacific.
    const end = id === 'swe-2' ? '2027-01-01T08' : id === 'swe-2.1' ? '2027-01-31T08' : null;
    if (end && date && date < end) return { input: 0.5, cachedInput: 0.05, output: 2.5 };
    if (id === 'zai-glm-5-3-flash') return OTHER_PRICING['glm-5.3-flash'];
    if (Object.hasOwn(OTHER_PRICING, id)) return OTHER_PRICING[id];
    const codex = codexRatesFor(id, date);
    if (codex) return codex;
  }
  return undefined;
}

// Gemini rates: https://aistudio.google.com/docs/pricing (checked 2027-01-01).
export const ANTIGRAVITY_PRICING = {
  'gemini-helium': { input: 1.5, cachedInput: 0.075, output: 7.5 },
  'gemini-4-hydrogen': { input: 1.5, cachedInput: 0.075, output: 7.5 },
  'gemini-3.8-flash': { input: 1.5, cachedInput: 0.15, output: 7.5 },
  'gemini-3.7-flash': { input: 0.75, cachedInput: 0.1875, output: 3.75 },
  'gemini-3.6-flash': { input: 1.5, cachedInput: 0.15, output: 7.5 },
  'gemini-3.5-flash': { input: 0.5, cachedInput: 0.125, output: 3.0 },
  'gemini-3.1-pro': { input: 1.25, cachedInput: 0.3125, output: 5.0 },
  'claude-opus-4-6': { input: 15.0, cachedInput: 1.875, output: 75.0 },
  'claude-sonnet-4-6': { input: 3.0, cachedInput: 0.375, output: 15.0 },
  'gpt-oss-120b': { input: 1.0, cachedInput: 0.1, output: 6.0 },
};

// Half price through 2026-12-31, which ends at midnight Pacific.
const GEMINI_PROMO_END = '2027-01-01T08';
const GEMINI_PROMO = { input: 0.75, cachedInput: 0.075, output: 3.75 };

/** An Antigravity model's rates on the day the tokens were spent, or undefined. */
export function antigravityRatesFor(modelName, date) {
  const name = normalizeAntigravityModelName(modelName);
  if (date && date < GEMINI_PROMO_END && /^gemini-3\.[68]-flash$/.test(name)) return GEMINI_PROMO;
  return Object.hasOwn(ANTIGRAVITY_PRICING, name) ? ANTIGRAVITY_PRICING[name] : undefined;
}

export function normalizeAntigravityModelName(modelName) {
  const name = String(modelName || 'unknown').replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/^(gemini-.*)-(?:minimal|low|medium|high|xhigh|max)$/, '$1');
  // The chat files say "gemini-4-helium"; Google sells it as Gemini Helium.
  if (/^gemini-(?:4-)?helium$/.test(name)) return 'gemini-helium';
  // Test builds of one model: -exp-a, -exp-b, -n.
  if (/^gemini-3\.[78]-flash(?:-exp)?(?:-agent)?(?:-[a-z])?$/.test(name)) return name.slice(0, 'gemini-3.7-flash'.length);
  if (/^gemini-3\.6-flash(?:-tiered)?$/.test(name)) return 'gemini-3.6-flash';
  if (/^gemini-3\.5-flash(?:-extra)?$/.test(name)) return 'gemini-3.5-flash';
  if (/^gemini-3\.1-pro(?:-low)?$/.test(name)) return 'gemini-3.1-pro';
  if (/^claude-(?:opus|sonnet)-4-6-thinking$/.test(name)) return name.replace(/-thinking$/, '');
  if (name === 'gpt-oss-120b-medium') return 'gpt-oss-120b';
  return name;
}

// Antigravity CLI stores response usage in protobuf blobs inside one SQLite
// database per conversation. These helpers decode only the documented fields
// needed for usage; message content is never loaded or exposed.

export function providerOf(modelName, engine) {
  modelName = String(modelName ?? '').replace(/^(?!chatgpt-web\/)[a-z0-9-]+\//, '');
  if (/^(?:swe-|compactor$)/.test(modelName)) return 'Cognition';
  if (/^(?:chatgpt-web|codex-)/.test(modelName)) return 'OpenAI';
  if (/^deepseek-/.test(modelName)) return 'DeepSeek';
  if (/^(?:zai-)?glm-/.test(modelName)) return 'Z.ai';
  if (/^minimax-/.test(modelName)) return 'MiniMax';
  if (/^mimo-/.test(modelName)) return 'Xiaomi';
  if (/^nemotron-/.test(modelName)) return 'NVIDIA';
  if (/^muse-spark-/.test(modelName)) return 'Meta';
  if (/^claude-/.test(modelName)) return 'Anthropic';
  if (/^gpt-/.test(modelName)) return 'OpenAI';
  if (/^grok-/.test(modelName)) return 'xAI';
  if (/^gemini-/.test(modelName)) return 'Google';
  return engine === 'opencode' || engine === 'opencode2' ? 'OpenCode' : 'Unknown';
}

// Granular breakdown: real tokens x real published per-category rate for
// every model, not just a lump total. Computed entirely from our own rate
// tables rather than ccusage's own cost field, so every model missing a
// rate is flagged instead of silently reading $0.

/**
 * Per-million rates as {input, cacheRead, cacheWrite} for one model, or null.
 *
 * One resolver over every provider's table, so the prompt-cache arithmetic is
 * written once. OpenCode reports a billed total rather than per-channel rates
 * and Grok reports only a tick cost, so both are left null: their tokens count
 * and their saving is not claimed.
 */
export function cacheRatesFor(modelName, engine, asOfDate) {
  const flat = (r) => (r ? { input: r.input, cacheRead: r.cachedInput, cacheWrite: r.input } : null);
  switch (isClaudeModel(modelName) ? 'claude' : engine) {
    case 'claude': {
      const r = claudeRatesFor(modelName);
      return r ? { input: r.input, cacheRead: r.cacheRead, cacheWrite: r.cacheWrite } : null;
    }
    case 'codex': {
      // The cutover is not decoration: Codex re-cut its card on 2026-07-30,
      // and this used to answer with today's rate whatever date it was given.
      // priceBucket honoured it and this did not, so cache savings on tokens
      // spent before the cut were understated fivefold on gpt-5.6-luna.
      return flat(codexRatesFor(modelName, asOfDate));
    }
    case 'antigravity':
    case 'agy':
      return flat(antigravityRatesFor(modelName, asOfDate));
    default: {
      const r = otherRatesFor(modelName, asOfDate);
      return r ? { input: r.input, cacheRead: r.cachedInput, cacheWrite: r.cacheWrite ?? r.input } : null;
    }
  }
}

/** Cost of one (date, model) bucket of raw token counts, or null if unpriced. */
export function priceBucket(engine, modelName, tokens, date) {
  // OpenCode labels free variants separately from the paid model.
  if ((engine === 'opencode' || engine === 'opencode2') && modelName?.endsWith('-free')) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  }
  // A Claude model is priced as one whichever CLI ran it: Devin and OpenCode
  // can drive Claude too, and the OpenAI-shaped table below has no entry for
  // it - those buckets used to come out unpriced.
  if (engine === 'claude' || isClaudeModel(modelName)) {
    const c = claudeModelCost(modelName, {
      inputTokens: tokens.input || 0,
      outputTokens: tokens.output || 0,
      cacheCreationTokens: tokens.cacheWrite || 0,
      cacheCreation1hTokens: tokens.cacheWrite1h || 0,
      cacheReadTokens: tokens.cacheRead || 0,
    }, date);
    return c ? { ...c, total: c.input + c.output + c.cacheWrite + c.cacheRead } : null;
  }
  if (engine === 'antigravity' || engine === 'agy') {
    const r = antigravityRatesFor(modelName, date);
    if (!r) return null;
    const input = ((tokens.input || 0) * r.input) / 1e6;
    const cacheRead = ((tokens.cacheRead || 0) * r.cachedInput) / 1e6;
    const cacheWrite = ((tokens.cacheWrite || 0) * r.input) / 1e6;
    const output = ((tokens.output || 0) * r.output) / 1e6;
    return { input, output, cacheWrite, cacheRead, total: input + output + cacheWrite + cacheRead };
  }
  // Codex and the OpenAI-rate engines: the bucket already holds fresh input
  // separately from cached, so this prices it directly.
  const rates = codexRatesFor(modelName, date);
  if (rates) {
    const input = ((tokens.input || 0) * rates.input) / 1e6;
    const cacheRead = ((tokens.cacheRead || 0) * rates.cachedInput) / 1e6;
    const output = ((tokens.output || 0) * rates.output) / 1e6;
    return { input, output, cacheWrite: 0, cacheRead, total: input + output + cacheRead };
  }
  // OpenCode, Devin and the rest. They record cache writes apart, which bill
  // at the write rate where a provider has one and at input otherwise.
  const other = otherRatesFor(modelName, date);
  if (!other) return null;
  const input = ((tokens.input || 0) * other.input) / 1e6;
  const cacheRead = ((tokens.cacheRead || 0) * other.cachedInput) / 1e6;
  const cacheWrite = ((tokens.cacheWrite || 0) * (other.cacheWrite ?? other.input)) / 1e6;
  const output = ((tokens.output || 0) * other.output) / 1e6;
  return { input, output, cacheWrite, cacheRead, total: input + output + cacheWrite + cacheRead };
}
