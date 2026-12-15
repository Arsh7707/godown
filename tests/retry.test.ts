import { describe, expect, it } from "vitest";
import { backoffMs, classifyResponse, isRetryableStatus, JSON_TIMEOUT_MS, MAX_BACKOFF_MS, timeoutFor } from "@/client/retry";

describe("which failures the outbox retries", () => {
  it("retries busy or broken servers, not answers about the entry", () => {
    for (const s of [408, 429, 500, 502, 503, 504]) expect(isRetryableStatus(s)).toBe(true);
    for (const s of [200, 400, 401, 403, 404, 409, 413, 415, 422]) expect(isRetryableStatus(s)).toBe(false);
  });

  it("sorts replies into ok, retry and needs-fix", () => {
    expect(classifyResponse(200, { ok: true })).toBe("ok");
    expect(classifyResponse(422, { ok: false, code: "INVALID_QTY" })).toBe("fix");
    expect(classifyResponse(400, { ok: false, code: "INCOMPLETE" })).toBe("fix");
    // Busy or down, even with one of our JSON codes.
    expect(classifyResponse(429, { ok: false, code: "TOO_MANY_REQUESTS" })).toBe("retry");
    expect(classifyResponse(503, { ok: false, code: "SEND_FAILED" })).toBe("retry");
    // Not our JSON: a gateway error page, a wifi login page served with 200.
    expect(classifyResponse(504, null)).toBe("retry");
    expect(classifyResponse(200, null)).toBe("retry");
    expect(classifyResponse(200, "<html>")).toBe("retry");
    expect(classifyResponse(200, { hello: 1 })).toBe("retry");
  });
});

describe("backoff", () => {
  it("doubles from 2 s, between half and all of the step", () => {
    expect(backoffMs(1, () => 0)).toBe(1_000);
    expect(backoffMs(1, () => 1)).toBe(2_000);
    expect(backoffMs(2, () => 1)).toBe(4_000);
    expect(backoffMs(5, () => 1)).toBe(32_000);
    expect(backoffMs(5, () => 0)).toBe(16_000);
  });

  it("never waits more than 5 minutes, whatever the count", () => {
    for (const n of [9, 10, 50, 1e6, Infinity]) {
      expect(backoffMs(n, () => 1)).toBe(MAX_BACKOFF_MS);
      expect(backoffMs(n, () => 0)).toBe(MAX_BACKOFF_MS / 2);
    }
  });

  it("treats odd counts as the first failure", () => {
    expect(backoffMs(0, () => 1)).toBe(2_000);
    expect(backoffMs(-3, () => 1)).toBe(2_000);
  });

  it("spreads phones out with jitter", () => {
    const seen = new Set(Array.from({ length: 50 }, () => backoffMs(4)));
    expect(seen.size).toBeGreaterThan(10);
    for (const ms of seen) {
      expect(ms).toBeGreaterThanOrEqual(8_000);
      expect(ms).toBeLessThanOrEqual(16_000);
    }
  });
});

describe("timeouts", () => {
  it("gives slow AI and import routes longer than ordinary calls", () => {
    expect(timeoutFor("/api/orders")).toBe(JSON_TIMEOUT_MS);
    expect(timeoutFor("/api/dispatches/preview")).toBe(JSON_TIMEOUT_MS);
    expect(timeoutFor("/api/extract")).toBeGreaterThan(60_000);
    expect(timeoutFor("/api/orders/abc/interpret")).toBeGreaterThan(60_000);
    expect(timeoutFor("/api/import?kind=items")).toBeGreaterThan(120_000);
  });
});
