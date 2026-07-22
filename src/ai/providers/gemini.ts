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

export interface GeminiClassifierOptions {
  apiKey: string;
  modelName: string;
  limiter: RateLimiter;
  requestTimeoutMs?: number;
  maxAttempts?: number;
}

export class GeminiClassifier implements ClassifierPort {
  private readonly client: GoogleGenAI;
  private readonly modelName: string;
  private readonly limiter: RateLimiter;
  private readonly requestTimeoutMs: number;
  private readonly maxAttempts: number;
  private readonly promptBuilder = new PromptBuilder();

  constructor(options: GeminiClassifierOptions) {
    this.client = new GoogleGenAI({ apiKey: options.apiKey });
    this.modelName = options.modelName;
    this.limiter = options.limiter;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20000;
    this.maxAttempts = options.maxAttempts ?? 2;
  }

  async classify(input: ClassificationInput): Promise<ClassificationResult> {
    const prompt = this.promptBuilder.build(input);
    const log = logger.child({ model: this.modelName });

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

    let lastError: any = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await this.limiter.schedule(() =>
          this.callProvider(prompt, responseJsonSchema),
        );
      } catch (err: any) {
        lastError = err;
        const status = err?.status ?? err?.statusCode;
        const isAbort = err?.name === "AbortError";

        log.warn(
          { attempt, status, isAbort, message: err?.message },
          "Gemini classification attempt failed",
        );

        if (isAbort) {
          if (attempt < this.maxAttempts) continue;
          const timeoutErr = new Error("Gemini request timed out");
          (timeoutErr as any).code = "PROVIDER_TIMEOUT";
          throw timeoutErr;
        }

        // Retry only transient errors. Provider Retry-After handling is
        // applied by higher-level policy that owns the shared limiter.
        const retryableStatuses = [429, 500, 502, 503, 504];
        if (retryableStatuses.includes(status) && attempt < this.maxAttempts) {
          continue;
        }

        throw err;
      }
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
