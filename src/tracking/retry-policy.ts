export interface RandomSource {
  next(): number;
}

export const DefaultRandomSource: RandomSource = {
  next: () => Math.random(),
};

export const RETRYABLE_HTTP_STATUSES = [408, 429, 500, 502, 503, 504];

export interface RetryConfig {
  maxAttempts: number;
  initialRetryDelayMs: number;
  maxBackoffMs: number;
}

export class RetryPolicy {
  constructor(
    private config: RetryConfig,
    private random: RandomSource = DefaultRandomSource,
  ) {}

  shouldRetry(status: number, attempt: number): boolean {
    return (
      attempt < this.config.maxAttempts - 1 &&
      RETRYABLE_HTTP_STATUSES.includes(status)
    );
  }

  getBackoff(attempt: number, retryAfterHeader?: string | null): number {
    let delay = this.config.initialRetryDelayMs * Math.pow(2, attempt);

    if (retryAfterHeader) {
      const seconds = parseInt(retryAfterHeader, 10);
      if (!isNaN(seconds)) {
        delay = Math.max(delay, seconds * 1000);
      }
    }

    // Apply jitter
    delay = this.random.next() * Math.min(delay, this.config.maxBackoffMs);

    return delay;
  }
}
