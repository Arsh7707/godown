import { describe, expect, it, vi } from "vitest";
import { CLAUDE_PRICES, claudeCost } from "@/lib/ai-prices";

const M = 1_000_000;

describe("Claude prices", () => {
  it("covers the models the app can be set to use", () => {
    for (const m of ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2", "claude-haiku-4-5"]) expect(CLAUDE_PRICES[m]).toBeDefined();
  });

  it("prices input, output and cache tokens per model", () => {
    expect(claudeCost({ input_tokens: M, output_tokens: M }, "claude-haiku-4-5").usd).toBeCloseTo(6);
    expect(claudeCost({ input_tokens: 50_000, output_tokens: 50_000 }, "claude-haiku-5-5").usd).toBeCloseTo(0.03);
    expect(claudeCost({ input_tokens: M, output_tokens: M }, "claude-sonnet-5-5").usd).toBeCloseTo(12);
    expect(claudeCost({ input_tokens: M, output_tokens: M }, "claude-opus-5-5").usd).toBeCloseTo(24);
    expect(claudeCost({ input_tokens: M, output_tokens: M }, "claude-fable-5-2").usd).toBeCloseTo(48);
    // Cache reads and writes have their own rates (not one multiplier for every model).
    expect(claudeCost({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: M }, "claude-sonnet-5-5").usd).toBeCloseTo(0.1);
    expect(claudeCost({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: M }, "claude-haiku-4-5").usd).toBeCloseTo(0.1);
    expect(claudeCost({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: M }, "claude-opus-5-5").usd).toBeCloseTo(5);
    expect(claudeCost({ input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null }, "claude-opus-5-5").usd).toBe(0);
  });

  it("uses Haiku 5.5's long-prompt rate above 100K prompt tokens", () => {
    expect(claudeCost({ input_tokens: 100_000, output_tokens: 0 }, "claude-haiku-5-5").usd).toBeCloseTo(0.01);
    expect(claudeCost({ input_tokens: 100_001, output_tokens: 1000 }, "claude-haiku-5-5").usd).toBeCloseTo(0.0500005 + 0.0025);
    // Cached tokens count toward the prompt length.
    expect(claudeCost({ input_tokens: 1000, output_tokens: 0, cache_read_input_tokens: 100_000 }, "claude-haiku-5-5").usd).toBeCloseTo((1000 * 0.5 + 100_000 * 0.05) / M);
  });

  it("flags an unknown model, warns once, and counts it at the dearest price", () => {
    const warn = vi.fn();
    const r = claudeCost({ input_tokens: M, output_tokens: M }, "claude-new-model-x", { warn });
    expect(r.known).toBe(false);
    expect(r.usd).toBeCloseTo(48);
    claudeCost({ input_tokens: 1, output_tokens: 1 }, "claude-new-model-x", { warn });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("claude-new-model-x");
    expect(claudeCost({ input_tokens: 1, output_tokens: 1 }, "claude-opus-5-5").known).toBe(true);
  });
});
