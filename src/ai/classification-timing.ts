/**
 * Timing telemetry for a single classification attempt.
 *
 * The classifier lifecycle has several distinct phases and each has a
 * different failure mode. Recording them separately lets an operator
 * answer "where did the 20 seconds go?" without guessing. See
 * docs/POLICIES.md and docs/ARCHITECTURE.md for the accompanying
 * deadline model.
 */
export interface ClassificationTiming {
  /** ISO timestamp when the classifier accepted the input. */
  enqueuedAt: string;
  /** ISO timestamp when the shared limiter granted a concurrency permit. */
  permitAcquiredAt?: string;
  /** ISO timestamp when the actual provider HTTP request started. */
  providerRequestStartedAt?: string;
  /** ISO timestamp when the provider HTTP response was received. */
  providerResponseReceivedAt?: string;
  /** ISO timestamp when JSON parsing finished. */
  parsingCompletedAt?: string;
  /** ISO timestamp when local Zod validation finished. */
  validationCompletedAt?: string;
  /** Milliseconds spent waiting for a concurrency permit only. */
  queueWaitMs: number;
  /** Milliseconds spent waiting for the interval/cooldown to elapse. */
  cooldownWaitMs: number;
  /** Milliseconds spent inside the provider HTTP request (send + wait + receive). */
  providerLatencyMs?: number;
  /** Milliseconds spent parsing the response JSON. */
  parseLatencyMs?: number;
  /** Milliseconds spent running local structural validation. */
  validationLatencyMs?: number;
  /** Total ms from `enqueuedAt` to the terminal state. */
  totalLatencyMs: number;
  /** The provider-request timeout that was in effect (ms). */
  requestTimeoutMs: number;
  /** The overall classification deadline that was in effect (ms). */
  overallDeadlineMs: number;
  /** Attempt number (1-based); a value >1 indicates a retry. */
  attempt: number;
}

/**
 * Typed timeout category. Replaces the ambiguous `kind: "TIMEOUT"` log
 * so operators can distinguish "we never left our own queue" from "the
 * provider itself was slow".
 */
export type ClassifierTimeoutCategory =
  | "CLASSIFIER_QUEUE_TIMEOUT"
  | "CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED"
  | "PROVIDER_REQUEST_TIMEOUT"
  | "OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED"
  | "RUN_ABORTED";

/**
 * Error thrown by the classifier when a phase deadline is missed. The
 * category and timing are attached so log handlers can categorize the
 * failure without stack-trace inspection.
 */
export class ClassificationTimeoutError extends Error {
  readonly name = "ClassificationTimeoutError";
  constructor(
    readonly category: ClassifierTimeoutCategory,
    readonly timing: ClassificationTiming,
    message?: string,
  ) {
    super(message ?? category);
  }
}

/**
 * Aggregate a raw phase-timestamp map into a `ClassificationTiming`
 * record. Missing phases (e.g. provider never started because we
 * timed out in the queue) are left `undefined` rather than being
 * back-filled with zeros.
 */
export function buildClassificationTiming(input: {
  enqueuedAtMs: number;
  permitAcquiredAtMs?: number;
  providerRequestStartedAtMs?: number;
  providerResponseReceivedAtMs?: number;
  parsingCompletedAtMs?: number;
  validationCompletedAtMs?: number;
  terminalAtMs: number;
  requestTimeoutMs: number;
  overallDeadlineMs: number;
  attempt: number;
}): ClassificationTiming {
  const iso = (ms?: number) =>
    ms === undefined ? undefined : new Date(ms).toISOString();

  // queueWaitMs = time waiting for a concurrency permit only. If the
  // permit is granted immediately (uncontended) it will be ~0.
  const queueWaitMs = Math.max(
    (input.permitAcquiredAtMs ?? input.terminalAtMs) - input.enqueuedAtMs,
    0,
  );
  // cooldownWaitMs = time between permit acquired and the actual
  // provider request start. This is the shared limiter's rate/
  // Retry-After cooldown, kept separate from provider latency.
  const cooldownWaitMs =
    input.permitAcquiredAtMs !== undefined &&
    input.providerRequestStartedAtMs !== undefined
      ? Math.max(
          input.providerRequestStartedAtMs - input.permitAcquiredAtMs,
          0,
        )
      : 0;
  const providerLatencyMs =
    input.providerRequestStartedAtMs !== undefined &&
    input.providerResponseReceivedAtMs !== undefined
      ? Math.max(
          input.providerResponseReceivedAtMs -
            input.providerRequestStartedAtMs,
          0,
        )
      : undefined;
  const parseLatencyMs =
    input.providerResponseReceivedAtMs !== undefined &&
    input.parsingCompletedAtMs !== undefined
      ? Math.max(
          input.parsingCompletedAtMs - input.providerResponseReceivedAtMs,
          0,
        )
      : undefined;
  const validationLatencyMs =
    input.parsingCompletedAtMs !== undefined &&
    input.validationCompletedAtMs !== undefined
      ? Math.max(
          input.validationCompletedAtMs - input.parsingCompletedAtMs,
          0,
        )
      : undefined;

  return {
    enqueuedAt: iso(input.enqueuedAtMs)!,
    permitAcquiredAt: iso(input.permitAcquiredAtMs),
    providerRequestStartedAt: iso(input.providerRequestStartedAtMs),
    providerResponseReceivedAt: iso(input.providerResponseReceivedAtMs),
    parsingCompletedAt: iso(input.parsingCompletedAtMs),
    validationCompletedAt: iso(input.validationCompletedAtMs),
    queueWaitMs,
    cooldownWaitMs,
    providerLatencyMs,
    parseLatencyMs,
    validationLatencyMs,
    totalLatencyMs: Math.max(input.terminalAtMs - input.enqueuedAtMs, 0),
    requestTimeoutMs: input.requestTimeoutMs,
    overallDeadlineMs: input.overallDeadlineMs,
    attempt: input.attempt,
  };
}
