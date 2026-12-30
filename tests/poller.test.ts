/** How often an open screen asks for changes: slowly, slower when left alone, not at all when hidden. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVE_MS, createPoller, IDLE_AFTER_MS, pollDelay } from "@/client/poller";

const MIN = 60_000;

describe("poll delay", () => {
  it("is 45 s while in use, then backs off to 2 and 5 minutes", () => {
    expect(pollDelay(0)).toBe(45_000);
    expect(pollDelay(IDLE_AFTER_MS - 1)).toBe(45_000);
    expect(pollDelay(IDLE_AFTER_MS)).toBe(2 * MIN);
    expect(pollDelay(10 * MIN)).toBe(5 * MIN);
  });
});

describe("poller", () => {
  let hidden = false;
  let check = vi.fn(async () => {});
  let poller: ReturnType<typeof createPoller>;
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    check = vi.fn(async () => {});
    poller = createPoller(check, () => hidden);
  });
  afterEach(() => {
    poller.stop();
    vi.useRealTimers();
  });

  it("checks every 45 s while the person is using the app", async () => {
    await wait(ACTIVE_MS - 1);
    expect(check).toHaveBeenCalledTimes(0);
    await wait(1);
    poller.touched();
    await wait(ACTIVE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("slows down when left alone, and checks at once on the next touch", async () => {
    await wait(20 * MIN);
    check.mockClear();
    await wait(5 * MIN);
    expect(check).toHaveBeenCalledTimes(1);
    check.mockClear();
    poller.touched();
    await wait(0);
    expect(check).toHaveBeenCalledTimes(1);
    await wait(ACTIVE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("stops completely while hidden and resumes when shown", async () => {
    hidden = true;
    poller.visibilityChanged();
    await wait(60 * MIN);
    await poller.checkNow();
    expect(check).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);

    hidden = false;
    poller.visibilityChanged();
    await wait(0);
    expect(check).toHaveBeenCalledTimes(1);
    await wait(ACTIVE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("keeps going after a failed check", async () => {
    check.mockRejectedValueOnce(new Error("offline"));
    await wait(2 * ACTIVE_MS);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not lose a save made while a check is on its way", async () => {
    let finish = () => {};
    check.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    void poller.checkNow();
    await poller.checkNow(true);
    expect(check).toHaveBeenCalledTimes(1);
    finish();
    await wait(0);
    expect(check.mock.calls).toEqual([[false], [true]]);
  });
});
