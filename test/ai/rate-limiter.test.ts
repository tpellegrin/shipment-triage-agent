import { describe, it, expect } from "vitest";
import { RateLimiter, AbortError } from "ai/rate-limiter";

// A deterministic virtual clock + sleep. `sleep` resolves on the microtask
// queue after advancing the fake clock by the requested delay. That is
// enough to exercise ordering and interval logic without real timers.
function makeClock(start = 1_000_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new AbortError();
      current += Math.max(0, ms);
    },
  };
}

describe("RateLimiter", () => {
  it("caps concurrent operations at maxConcurrency", async () => {
    const clock = makeClock();
    const limiter = new RateLimiter({
      maxConcurrency: 2,
      minIntervalMs: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    let observedMax = 0;
    let inFlight = 0;
    const gates: Array<() => void> = [];

    const runOne = () =>
      limiter.schedule(async () => {
        inFlight++;
        observedMax = Math.max(observedMax, inFlight);
        await new Promise<void>((resolve) => gates.push(resolve));
        inFlight--;
      });

    const flush = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    const p1 = runOne();
    const p2 = runOne();
    const p3 = runOne();
    await flush();
    expect(limiter.activeCount).toBe(2);
    expect(limiter.queueDepth).toBe(1);
    gates.shift()!();
    await flush();
    gates.shift()!();
    await flush();
    gates.shift()!();
    await Promise.all([p1, p2, p3]);
    expect(observedMax).toBe(2);
  });

  it("enforces minIntervalMs between request starts", async () => {
    const clock = makeClock();
    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    const starts: number[] = [];
    const op = () =>
      limiter.schedule(async () => {
        starts.push(clock.now());
      });

    await op();
    await op();
    await op();
    expect(starts.length).toBe(3);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(500);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(500);
  });

  it("blocks new starts until shared cooldown expires", async () => {
    const clock = makeClock();
    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 0,
      now: clock.now,
      sleep: clock.sleep,
    });

    limiter.blockUntil(clock.now() + 2000);
    const before = clock.now();
    await limiter.schedule(async () => {});
    expect(clock.now() - before).toBeGreaterThanOrEqual(2000);
  });

  it("releases permits after operation rejection", async () => {
    const limiter = new RateLimiter({ maxConcurrency: 1, minIntervalMs: 0 });
    await expect(
      limiter.schedule(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(limiter.activeCount).toBe(0);
    // Subsequent calls still work.
    await limiter.schedule(async () => {});
  });

  it("rejects queued operations that are aborted", async () => {
    const limiter = new RateLimiter({ maxConcurrency: 1, minIntervalMs: 0 });
    const hold = new Promise<void>(() => {}); // never resolves
    const first = limiter.schedule(() => hold);

    const controller = new AbortController();
    const queued = limiter.schedule(async () => {}, {
      signal: controller.signal,
    });
    // Give the queue a tick to accept the second entry.
    await Promise.resolve();
    expect(limiter.queueDepth).toBe(1);
    controller.abort();
    await expect(queued).rejects.toBeInstanceOf(AbortError);
    // The first promise is still pending; we don't await it.
    expect(first).toBeDefined();
  });
});
