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

export class GeminiClassifier implements ClassifierPort {
  private client: GoogleGenAI;
  private modelName: string;
  private promptBuilder = new PromptBuilder();

  constructor(apiKey: string, modelName: string) {
    this.client = new GoogleGenAI({ apiKey });
    this.modelName = modelName;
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
    const maxAttempts = 2;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000); // 20s timeout per attempt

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
      } catch (err: any) {
        lastError = err;
        clearTimeout(timeout);

        const status = err.status || err.statusCode;
        const isAbort = err.name === "AbortError";

        log.warn(
          {
            attempt,
            status,
            isAbort,
            message: err.message,
          },
          "Gemini classification attempt failed",
        );

        if (isAbort) {
          if (attempt < maxAttempts) continue;
          const timeoutErr = new Error("Gemini request timed out");
          (timeoutErr as any).code = "PROVIDER_TIMEOUT";
          throw timeoutErr;
        }

        // Retry only transient errors
        const retryableStatuses = [429, 500, 502, 503, 504];
        if (retryableStatuses.includes(status) && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, 1000 * attempt));
          continue;
        }

        throw err;
      } finally {
        clearTimeout(timeout);
      }
    }

    throw lastError || new Error("Failed to classify after retries");
  }
}
