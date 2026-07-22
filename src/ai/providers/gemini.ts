import { GoogleGenAI } from "@google/genai";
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
import { RateLimiter } from "../rate-limiter";
import {
  clampRetryAfterMs,
  parseProviderError,
} from "../provider-errors";

export interface GeminiClassifierOptions {
  apiKey: string;
  modelName: string;
  limiter: RateLimiter;
  requestTimeoutMs?: number;
  maxAttempts?: number;
  maxRetryAfterMs?: number;
  respectRetryAfter?: boolean;
  /** For deterministic tests. */
  now?: () => number;
}

export class GeminiClassifier implements ClassifierPort {
  private readonly client: GoogleGenAI;
  private readonly modelName: string;
  private readonly limiter: RateLimiter;
  private readonly requestTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxRetryAfterMs: number;
  private readonly respectRetryAfter: boolean;
  private readonly now: () => number;
  private readonly promptBuilder = new PromptBuilder();

  constructor(options: GeminiClassifierOptions) {
    this.client = new GoogleGenAI({ apiKey: options.apiKey });
    this.modelName = options.modelName;
    this.limiter = options.limiter;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
    this.maxAttempts = options.maxAttempts ?? 2;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 60000;
    this.respectRetryAfter = options.respectRetryAfter ?? true;
    this.now = options.now ?? (() => Date.now());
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

    let lastError: unknown = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await this.limiter.schedule(() =>
          this.callProvider(prompt, responseJsonSchema),
        );
      } catch (err) {
        lastError = err;
        const parsed = parseProviderError(err);

        // Log a specific event for expected 429s so operators can
        // filter throttling from real defects.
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

        // Timeouts get one retry.
        if (parsed.kind === "TIMEOUT") {
          if (attempt < this.maxAttempts) continue;
          const timeoutErr = new Error("Gemini request timed out");
          (timeoutErr as any).code = "PROVIDER_TIMEOUT";
          (timeoutErr as any).parsed = parsed;
          throw timeoutErr;
        }

        // For 429, extend the shared limiter cooldown so every queued
        // caller waits — do not sleep locally while others hammer the
        // provider.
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

  private async callProvider(
    prompt: string,
    responseJsonSchema: unknown,
  ): Promise<ClassificationResult> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.requestTimeoutMs,
    );
    try {
      const response = await this.client.models.generateContent({
        model: this.modelName,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: {
          abortSignal: controller.signal,
          responseMimeType: "application/json",
          responseJsonSchema: responseJsonSchema as any,
          temperature: 0,
        },
      });

      const text = response.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) {
        throw new Error("Empty response from Gemini");
      }

      const json = JSON.parse(text);
      return ClassificationSchema.parse(json);
    } finally {
      clearTimeout(timeout);
    }
  }
}
