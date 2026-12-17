/**
 * Claude list prices, in US dollars per million tokens, for working out what
 * each AI call cost. One table for the app (ai_usage rows) and the eval script.
 * Source: Anthropic's published pricing, checked 2026-12. Cache writes are the
 * 5-minute kind (the app doesn't ask for the 1-hour one).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Some models charge more once a prompt is longer than `aboveTokens`. */
  long?: { aboveTokens: number; input: number; output: number; cacheRead: number; cacheWrite: number };
}

export const CLAUDE_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    long: { aboveTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
  },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
};

/** Used for a model missing from the table: the dearest one, so spend is never under-counted. */
const FALLBACK: ModelPrice = Object.values(CLAUDE_PRICES).reduce((a, b) => (b.output > a.output ? b : a));

/** The token counts of a Claude response (Anthropic.Usage fits). */
export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export interface ClaudeCost {
  usd: number;
  /** False when the model isn't in the table and the dearest known price was used. */
  known: boolean;
}

const warned = new Set<string>();

export function claudeCost(u: TokenUsage, model: string, opts: { warn?: (msg: string) => void } = {}): ClaudeCost {
  const listed = CLAUDE_PRICES[model];
  if (!listed && !warned.has(model)) {
    warned.add(model);
    (opts.warn ?? console.warn)(`[usage] no price for model "${model}"; counting it at the dearest known price. Add it to src/lib/ai-prices.ts.`);
  }
  const base = listed ?? FALLBACK;
  const write = u.cache_creation_input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const promptTokens = u.input_tokens + write + read;
  const p = base.long && promptTokens > base.long.aboveTokens ? base.long : base;
  const usd = (u.input_tokens * p.input + write * p.cacheWrite + read * p.cacheRead + u.output_tokens * p.output) / 1e6;
  return { usd, known: !!listed };
}
