/**
 * When an open screen should ask the server for changes. Every request wakes
 * the phone's radio and keeps it awake for several seconds, so: not too often
 * while the person is using the app, rarely once they stop touching it, and
 * never while the app is out of sight.
 */
export const ACTIVE_MS = 45_000;
export const IDLE_AFTER_MS = 2 * 60_000;

/** How long to wait for the next check, given how long since the last touch. */
export function pollDelay(idleMs: number): number {
  if (idleMs < IDLE_AFTER_MS) return ACTIVE_MS;
  return idleMs < 10 * 60_000 ? 2 * 60_000 : 5 * 60_000;
}

/** `own`: asked because this person just saved something. */
export function createPoller(check: (own: boolean) => Promise<void>, isHidden: () => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastTouch = Date.now();
  let running = false;
  let stopped = false;
  /** A check asked for while one was on its way: it may have missed the reason. */
  let again: { own: boolean } | null = null;

  const run = async (own = false) => {
    if (stopped || isHidden()) return;
    if (running) {
      again = { own: own || !!again?.own };
      return;
    }
    clearTimeout(timer);
    running = true;
    try {
      await check(own);
    } catch {
      // Offline: the next check catches up.
    }
    running = false;
    const next = again;
    again = null;
    if (next) return run(next.own);
    if (!stopped && !isHidden()) timer = setTimeout(run, pollDelay(Date.now() - lastTouch));
  };

  timer = setTimeout(run, ACTIVE_MS);
  return {
    checkNow: run,
    /** The person touched the screen: coming back from a pause, check at once. */
    touched() {
      const wasIdle = Date.now() - lastTouch >= IDLE_AFTER_MS;
      lastTouch = Date.now();
      if (wasIdle) void run();
    },
    visibilityChanged() {
      if (isHidden()) return clearTimeout(timer);
      lastTouch = Date.now();
      void run();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
