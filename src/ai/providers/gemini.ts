import { GoogleGenAI } from "@google/genai";
import type { Logger } from "pino";
import {
  ClassificationInput,
  ClassificationResult,
  ClassificationSchema,
  ALLOWED_CATEGORIES,
  ALLOWED_ACTIONS,
  SEVERITY_LEVELS,
} from "domain/classification";
import { ClassifierPort } from "application/ports";
import { PromptBuilder } from "../prompt-builder";
import { logger } from "observability/logger";
import { RateLimiter, AbortError } from "../rate-limiter";
import { clampRetryAfterMs, parseProviderError } from "../provider-errors";
import {
  ClassificationTiming,
  ClassificationTimeoutError,
  ClassifierTimeoutCategory,
  buildClassificationTiming,
} from "../classification-timing";

export interface GeminiClassifierOptions {
  apiKey: string;
  modelName: string;
  limiter: RateLimiter;
  /**
   * Timeout applied *only* to the provider HTTP request itself. Queue
   * wait and shared cooldown time do NOT count against it, so a
   * candidate that waits 20 seconds for a rate-limit permit does not
   * arrive at the provider with its budget already spent.
   */
  requestTimeoutMs?: number;
  /**
   * Overall classification budget from `enqueuedAt` to the terminal
   * outcome. Includes queue wait, cooldown, provider request, parsing
   * and validation. Exceeding this budget produces a typed
   * OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED failure.
   */
  overallDeadlineMs?: number;
  maxAttempts?: number;
  maxRetryAfterMs?: number;
  respectRetryAfter?: boolean;
  /** External shutdown signal (SIGINT). */
  signal?: AbortSignal;
  /** For deterministic tests. */
  now?: () => number;
  /**
   * Optional hook for observing per-attempt timings without going
   * through the logger. Used by the diagnostic harness.
   */
  onAttemptComplete?: (timing: ClassificationTiming) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 45000;
const DEFAULT_OVERALL_DEADLINE_MS = 120000;

export class GeminiClassifier implements ClassifierPort {
  private readonly client: GoogleGenAI;
  private readonly modelName: string;
  private readonly limiter: RateLimiter;
  private readonly requestTimeoutMs: number;
  private readonly overallDeadlineMs: number;
  private readonly maxAttempts: number;
  private readonly maxRetryAfterMs: number;
  private readonly respectRetryAfter: boolean;
  private readonly runSignal?: AbortSignal;
  private readonly now: () => number;
  private readonly onAttemptComplete?: (t: ClassificationTiming) => void;
  private readonly promptBuilder = new PromptBuilder();

  constructor(options: GeminiClassifierOptions) {
    this.client = new GoogleGenAI({ apiKey: options.apiKey });
    this.modelName = options.modelName;
    this.limiter = options.limiter;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.overallDeadlineMs =
      options.overallDeadlineMs ?? DEFAULT_OVERALL_DEADLINE_MS;
    this.maxAttempts = options.maxAttempts ?? 2;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 60000;
    this.respectRetryAfter = options.respectRetryAfter ?? true;
    this.runSignal = options.signal;
    this.now = options.now ?? (() => Date.now());
    this.onAttemptComplete = options.onAttemptComplete;
  }

  async classify(input: ClassificationInput): Promise<ClassificationResult> {
    const prompt = this.promptBuilder.build(input);
    const shipmentId = input.shipment.shipmentId;
    const log = logger.child({ model: this.modelName, shipmentId });

    const responseJsonSchema = {
      type: "object",
      properties: {
        category: { type: "string", enum: [...ALLOWED_CATEGORIES] },
        severity: { type: "string", enum: [...SEVERITY_LEVELS] },
        recommendedAction: { type: "string", enum: [...ALLOWED_ACTIONS] },
        shouldEscalateToCarrier: { type: "boolean" },
        rationale: { type: "string" },
        evidenceEventIds: { type: "array", items: { type: "string" } },
        confidence: { type: "number" },
      },
      required: [
        "category",
        "severity",
        "recommendedAction",
        "shouldEscalateToCarrier",
        "rationale",
        "evidenceEventIds",
        "confidence",
      ],
    };

    const enqueuedAtMs = this.now();
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const overallDeadlineAt = enqueuedAtMs + this.overallDeadlineMs;

      // If the overall deadline is already gone (retry after a long
      // cooldown, for example) do not start another attempt.
      if (this.now() >= overallDeadlineAt) {
        throw this.emitTimeout(
          "OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED",
          log,
          {
            enqueuedAtMs,
            terminalAtMs: this.now(),
            attempt,
          },
        );
      }

      if (this.runSignal?.aborted) {
        throw this.emitTimeout("RUN_ABORTED", log, {
          enqueuedAtMs,
          terminalAtMs: this.now(),
          attempt,
        });
      }

      try {
        return await this.attempt({
          prompt,
          responseJsonSchema,
          enqueuedAtMs,
          overallDeadlineAt,
          attempt,
          log,
        });
      } catch (err) {
        lastError = err;

        if (err instanceof ClassificationTimeoutError) {
          // Typed timeouts do not repeat: queue/cooldown/overall
          // deadlines already accounted for elapsed time. Rethrow.
          throw err;
        }

        const parsed = parseProviderError(err);

        const event =
          parsed.kind === "RATE_LIMITED" || parsed.kind === "QUOTA_EXHAUSTED"
            ? "classification_rate_limited"
            : "classification_attempt_failed";

        log.warn(
          {
            event,
            attempt,
            status: parsed.status,
            providerStatus: parsed.providerStatus,
            kind: parsed.kind,
            retryAfterMs: parsed.retryAfterMs,
            quotaMetric: parsed.quotaMetric,
          },
          parsed.kind === "RATE_LIMITED"
            ? "Gemini rate-limited"
            : "Gemini classification attempt failed",
        );

        // For 429, extend the shared limiter cooldown so every queued
        // caller waits.
        if (parsed.kind === "RATE_LIMITED") {
          if (this.respectRetryAfter && parsed.retryAfterMs !== undefined) {
            const clamped = clampRetryAfterMs(
              parsed.retryAfterMs,
              this.maxRetryAfterMs,
            );
            if (clamped !== undefined) {
              const until = this.now() + clamped;
              this.limiter.blockUntil(until);
              log.info(
                {
                  event: "classifier_cooldown_started",
                  reason: "RATE_LIMITED",
                  retryAfterMs: clamped,
                  blockedUntil: new Date(until).toISOString(),
                },
                "Classifier cooldown started",
              );
            }
          }
          if (attempt < this.maxAttempts) continue;
        }

        // 5xx: retry through the limiter, no local sleep.
        if (
          parsed.kind === "TRANSIENT_PROVIDER_FAILURE" &&
          attempt < this.maxAttempts
        ) {
          continue;
        }

        // Attach parsed info so callers can distinguish outcomes.
        (err as any).parsed = parsed;
        throw err;
      }
    }

    if (lastError && typeof lastError === "object") {
      (lastError as any).parsed =
        (lastError as any).parsed ?? parseProviderError(lastError);
    }
    throw lastError || new Error("Failed to classify after retries");
  }

  private async attempt(ctx: {
    prompt: string;
    responseJsonSchema: unknown;
    enqueuedAtMs: number;
    overallDeadlineAt: number;
    attempt: number;
    log: Logger;
  }): Promise<ClassificationResult> {
    const { prompt, responseJsonSchema, enqueuedAtMs, overallDeadlineAt } = ctx;

    let permitAcquiredAtMs: number | undefined;
    let providerRequestStartedAtMs: number | undefined;
    let providerResponseReceivedAtMs: number | undefined;
    let parsingCompletedAtMs: number | undefined;
    let validationCompletedAtMs: number | undefined;

    try {
      const result = await this.limiter.schedule(
        async () => {
          // We're inside `slot_ready`: interval + cooldown is done.
          // Enforce the overall deadline *before* starting the provider
          // request so a long cooldown yields a typed cooldown-deadline
          // result rather than being blamed on the provider.
          const now = this.now();
          if (now >= overallDeadlineAt) {
            throw new ClassificationTimeoutError(
              "CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED",
              buildClassificationTiming({
                enqueuedAtMs,
                permitAcquiredAtMs,
                terminalAtMs: now,
                requestTimeoutMs: this.requestTimeoutMs,
                overallDeadlineMs: this.overallDeadlineMs,
                attempt: ctx.attempt,
              }),
            );
          }

          providerRequestStartedAtMs = now;

          // Bound the provider call by whichever comes first: the
          // dedicated request timeout, or the remaining overall
          // deadline. Which one triggers determines the category.
          const remainingBudget = overallDeadlineAt - now;
          const effectiveTimeout = Math.min(
            this.requestTimeoutMs,
            remainingBudget,
          );
          const raw = await this.callProvider({
            prompt,
            responseJsonSchema,
            timeoutMs: effectiveTimeout,
          });
          providerResponseReceivedAtMs = this.now();

          const text =
            raw.response.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
          if (!text) {
            const empty = new Error("Empty response from Gemini");
            throw empty;
          }

          const json = JSON.parse(text);
          parsingCompletedAtMs = this.now();

          const parsed = ClassificationSchema.parse(json);
          validationCompletedAtMs = this.now();

          return parsed;
        },
        {
          signal: this.runSignal,
          onPhase: (phase, nowMs) => {
            if (phase === "permit_acquired") permitAcquiredAtMs = nowMs;
          },
        },
      );

      const timing = buildClassificationTiming({
        enqueuedAtMs,
        permitAcquiredAtMs,
        providerRequestStartedAtMs,
        providerResponseReceivedAtMs,
        parsingCompletedAtMs,
        validationCompletedAtMs,
        terminalAtMs: this.now(),
        requestTimeoutMs: this.requestTimeoutMs,
        overallDeadlineMs: this.overallDeadlineMs,
        attempt: ctx.attempt,
      });
      ctx.log.info(
        {
          event: "classification_attempt_completed",
          attempt: ctx.attempt,
          timing,
        },
        "Gemini classification attempt completed",
      );
      this.onAttemptComplete?.(timing);
      return result;
    } catch (err) {
      // Categorize abort/timeout precisely.
      if (err instanceof ClassificationTimeoutError) throw err;

      if (err instanceof AbortError) {
        // Aborted during limiter wait: distinguish shutdown from
        // provider-request timeout.
        const now = this.now();
        const category: ClassifierTimeoutCategory = this.runSignal?.aborted
          ? "RUN_ABORTED"
          : now >= overallDeadlineAt
            ? "OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED"
            : "CLASSIFIER_QUEUE_TIMEOUT";
        throw this.emitTimeout(category, ctx.log, {
          enqueuedAtMs,
          permitAcquiredAtMs,
          providerRequestStartedAtMs,
          providerResponseReceivedAtMs,
          parsingCompletedAtMs,
          validationCompletedAtMs,
          terminalAtMs: now,
          attempt: ctx.attempt,
        });
      }

      if ((err as any)?.name === "AbortError") {
        // Provider-request timeout (AbortController we control).
        const now = this.now();
        const category: ClassifierTimeoutCategory = this.runSignal?.aborted
          ? "RUN_ABORTED"
          : now >= overallDeadlineAt
            ? "OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED"
            : "PROVIDER_REQUEST_TIMEOUT";
        throw this.emitTimeout(category, ctx.log, {
          enqueuedAtMs,
          permitAcquiredAtMs,
          providerRequestStartedAtMs,
          providerResponseReceivedAtMs,
          parsingCompletedAtMs,
          validationCompletedAtMs,
          terminalAtMs: now,
          attempt: ctx.attempt,
        });
      }

      throw err;
    }
  }

  private async callProvider(opts: {
    prompt: string;
    responseJsonSchema: unknown;
    timeoutMs: number;
  }): Promise<{ response: any }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), opts.timeoutMs);
    // Chain the run-scoped shutdown signal so SIGINT aborts a
    // provider request already in flight.
    const runAbortHandler = () => controller.abort();
    if (this.runSignal) {
      if (this.runSignal.aborted) controller.abort();
      else
        this.runSignal.addEventListener("abort", runAbortHandler, {
          once: true,
        });
    }
    try {
      const response = await this.client.models.generateContent({
        model: this.modelName,
        contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
        config: {
          abortSignal: controller.signal,
          responseMimeType: "application/json",
          responseJsonSchema: opts.responseJsonSchema as any,
          temperature: 0,
          // Bounded classification output. The response is short JSON;
          // a large budget only invites latency and hallucinated tokens.
          maxOutputTokens: 512,
          // Thinking is a general chat feature; for a narrow, schema-
          // validated classification it adds latency without measured
          // benefit. See docs/DECISIONS.md.
          thinkingConfig: { thinkingBudget: 0 },
        } as any,
      });
      return { response };
    } finally {
      clearTimeout(timeout);
      if (this.runSignal)
        this.runSignal.removeEventListener("abort", runAbortHandler);
    }
  }

  private emitTimeout(
    category: ClassifierTimeoutCategory,
    log: Logger,
    phases: {
      enqueuedAtMs: number;
      permitAcquiredAtMs?: number;
      providerRequestStartedAtMs?: number;
      providerResponseReceivedAtMs?: number;
      parsingCompletedAtMs?: number;
      validationCompletedAtMs?: number;
      terminalAtMs: number;
      attempt: number;
    },
  ): ClassificationTimeoutError {
    const timing = buildClassificationTiming({
      enqueuedAtMs: phases.enqueuedAtMs,
      permitAcquiredAtMs: phases.permitAcquiredAtMs,
      providerRequestStartedAtMs: phases.providerRequestStartedAtMs,
      providerResponseReceivedAtMs: phases.providerResponseReceivedAtMs,
      parsingCompletedAtMs: phases.parsingCompletedAtMs,
      validationCompletedAtMs: phases.validationCompletedAtMs,
      terminalAtMs: phases.terminalAtMs,
      requestTimeoutMs: this.requestTimeoutMs,
      overallDeadlineMs: this.overallDeadlineMs,
      attempt: phases.attempt,
    });
    // Expected timeouts do NOT get a stack trace at normal log level.
    log.warn(
      {
        event: "classification_attempt_failed",
        attempt: phases.attempt,
        kind: category,
        timing,
      },
      "Gemini classification attempt timed out",
    );
    this.onAttemptComplete?.(timing);
    return new ClassificationTimeoutError(category, timing);
  }
}
