import { TrackingPort } from "application/ports";
import {
  EnrichmentResult,
  TrackingDetailSchema,
  AttemptRecord,
} from "domain/enrichment";
import { sleep } from "shared/sleep";
import { Clock } from "shared/clock";
import { RetryPolicy } from "./retry-policy";

export interface TrackingClientConfig {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  maxAttempts: number;
  initialRetryDelayMs: number;
  overallDeadlineMs?: number;
  maxBackoffMs?: number;
}

export class TrackingClient implements TrackingPort {
  private retryPolicy: RetryPolicy;

  constructor(
    private config: TrackingClientConfig,
    private clock: Clock,
  ) {
    this.retryPolicy = new RetryPolicy({
      maxAttempts: config.maxAttempts,
      initialRetryDelayMs: config.initialRetryDelayMs,
      maxBackoffMs: config.maxBackoffMs || 10000,
    });
  }

  async enrich(shipmentId: string): Promise<EnrichmentResult> {
    const attempts: AttemptRecord[] = [];
    let lastError: string = "";
    const overallStart = this.clock.now();
    const overallDeadline = this.config.overallDeadlineMs || 30000;

    for (let i = 0; i < this.config.maxAttempts; i++) {
      const now = this.clock.now();
      const timeElapsed = now.getTime() - overallStart.getTime();
      const timeLeft = overallDeadline - timeElapsed;

      if (timeLeft <= 0) {
        return {
          kind: "UNAVAILABLE",
          reason: `Overall deadline exceeded. Last error: ${lastError}`,
          attempts,
        };
      }

      const attemptTimeout = Math.min(this.config.timeoutMs, timeLeft);
      const start = now;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), attemptTimeout);

      let response: Response;
      try {
        response = await fetch(
          `${this.config.baseUrl}/tracking/${shipmentId}`,
          {
            headers: { "x-api-key": this.config.apiKey },
            signal: controller.signal,
            keepalive: true,
          },
        );
      } catch (err: any) {
        const latency = this.clock.now().getTime() - start.getTime();
        clearTimeout(timeout);
        const errorMsg = err.name === "AbortError" ? "Timeout" : err.message;
        attempts.push({
          timestamp: start,
          status: "error",
          error: errorMsg,
          latency,
        });
        lastError = errorMsg;

        if (i < this.config.maxAttempts - 1) {
          const delay = this.retryPolicy.getBackoff(i);
          await sleep(delay);
        }
        continue;
      }

      const latency = this.clock.now().getTime() - start.getTime();
      clearTimeout(timeout);
      attempts.push({ timestamp: start, status: response.status, latency });

      if (response.ok) {
        try {
          const rawData = await response.json();
          const validation = TrackingDetailSchema.safeParse(rawData);
          if (!validation.success) {
            const issues = validation.error.issues.map((i) => ({
              path: i.path.join("."),
              message: i.message,
              code: i.code,
            }));
            return {
              kind: "UNTRUSTED",
              reason: `Schema validation failed: ${JSON.stringify(issues)}`,
              rawData,
              attempts,
            };
          }

          if (validation.data.shipmentId !== shipmentId) {
            return {
              kind: "UNTRUSTED",
              reason: `Shipment ID mismatch: expected ${shipmentId}, got ${validation.data.shipmentId}`,
              rawData,
              attempts,
            };
          }

          return {
            kind: "TRUSTED",
            data: validation.data,
            attempts,
          };
        } catch (err: any) {
          lastError = `JSON parse error: ${err.message}`;
          return {
            kind: "UNTRUSTED",
            reason: lastError,
            attempts,
          };
        }
      }

      if (response.status === 404) {
        return {
          kind: "UNAVAILABLE",
          reason: "Shipment not found",
          attempts,
        };
      }

      if (!this.retryPolicy.shouldRetry(response.status, i)) {
        return {
          kind: "UNAVAILABLE",
          reason: `Permanent HTTP error or retries exhausted: ${response.status}`,
          attempts,
        };
      }

      lastError = `HTTP ${response.status}`;
      const delay = this.retryPolicy.getBackoff(
        i,
        response.headers.get("Retry-After"),
      );
      await sleep(delay);
    }

    return {
      kind: "UNAVAILABLE",
      reason: `Retries exhausted. Last error: ${lastError}`,
      attempts,
    };
  }
}
