/**
 * Shared request-rate limiter for the classifier provider.
 *
 * A single instance is created at the composition root and shared by every
 * live classifier call in a run. It enforces two independent controls:
 *
 *   - a maximum number of in-flight provider calls (concurrency)
 *   - a minimum interval between successive request starts (throttle)
 *
 * It also exposes a shared `blockedUntil` cooldown that any caller can
 * update after the provider signals a project-wide 429 with Retry-After,
 * preventing every queued candidate from independently rediscovering the
 * same rate limit.
 *
 * The implementation is deliberately small: FIFO scheduling, atomic
 * permit accounting, permit release in `finally`, and abort-aware queued
 * operations. It is not a general job-queue framework.
 */

export interface RateLimiterOptions {
  /** Maximum number of concurrent provider calls. */
  maxConcurrency: number;
  /** Minimum interval, in ms, between successive request starts. */
  minIntervalMs: number;
  /** Optional injected `now()` for deterministic testing. */
  now?: () => number;
  /** Optional injected sleeper for deterministic testing. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ScheduleOptions {
  /** Aborts the queued/waiting request. */
  signal?: AbortSignal;
  /**
   * Phase-transition callback. Invoked at the moments the limiter
   * hands the caller a concurrency permit (`permit_acquired`) and
   * finishes any interval/cooldown wait so the actual operation is
   * about to start (`slot_ready`). Callers use it to separate
   * queue-wait time from provider latency in their telemetry without
   * peeking at the limiter's internals.
   */
  onPhase?: (phase: "permit_acquired" | "slot_ready", now: number) => void;
}

interface QueueEntry {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

export class AbortError extends Error {
  readonly name = "AbortError";
  constructor(message = "Operation aborted") {
    super(message);
  }
}

export class RateLimiter {
  private readonly maxConcurrency: number;
  private readonly minIntervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private active = 0;
  private lastStart = 0;
  private blockedUntil = 0;
  private readonly queue: QueueEntry[] = [];

  constructor(options: RateLimiterOptions) {
    if (!Number.isInteger(options.maxConcurrency) || options.maxConcurrency < 1)
      throw new Error("maxConcurrency must be a positive integer");
    if (!Number.isFinite(options.minIntervalMs) || options.minIntervalMs < 0)
      throw new Error("minIntervalMs must be a non-negative number");
    this.maxConcurrency = options.maxConcurrency;
    this.minIntervalMs = options.minIntervalMs;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Update the shared cooldown so no new request starts before `until`.
   * Only extends the cooldown; earlier timestamps are ignored.
   */
  blockUntil(until: number): void {
    if (until > this.blockedUntil) {
      this.blockedUntil = until;
    }
  }

  /** Current active in-flight requests. Useful for tests and metrics. */
  get activeCount(): number {
    return this.active;
  }

  /** Current queue depth. Useful for tests and metrics. */
  get queueDepth(): number {
    return this.queue.length;
  }

  /** Current shared cooldown timestamp (0 if none). */
  get blockedUntilTs(): number {
    return this.blockedUntil;
  }

  async schedule<T>(
    operation: () => Promise<T>,
    opts: ScheduleOptions = {},
  ): Promise<T> {
    await this.acquirePermit(opts.signal);
    opts.onPhase?.("permit_acquired", this.now());
    try {
      await this.waitForSlot(opts.signal);
      this.lastStart = this.now();
      opts.onPhase?.("slot_ready", this.lastStart);
      return await operation();
    } finally {
      this.releasePermit();
    }
  }

  private acquirePermit(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new AbortError());
    if (this.active < this.maxConcurrency) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const entry: QueueEntry = { resolve, reject, signal };
      if (signal) {
        entry.onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx >= 0) this.queue.splice(idx, 1);
          reject(new AbortError());
        };
        signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  private releasePermit(): void {
    // Hand the permit to the next non-aborted waiter, if any.
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal) next.signal.removeEventListener("abort", next.onAbort!);
      if (next.signal?.aborted) {
        next.reject(new AbortError());
        continue;
      }
      // Permit passes directly to the waiter; `active` stays constant.
      next.resolve();
      return;
    }
    this.active--;
  }

  private async waitForSlot(signal?: AbortSignal): Promise<void> {
    // Combined wait: the later of (min-interval since lastStart) and blockedUntil.
    for (;;) {
      const now = this.now();
      const intervalReady = this.lastStart + this.minIntervalMs;
      const target = Math.max(intervalReady, this.blockedUntil);
      const waitMs = target - now;
      if (waitMs <= 0) return;
      await this.sleep(waitMs, signal);
    }
  }
}
