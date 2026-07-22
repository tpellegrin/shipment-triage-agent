import { z } from "zod";

export const AppConfigSchema = z.object({
  mode: z.enum(["LIVE", "DEMO"]),
  inputPath: z.string(),
  outputDir: z.string(),
  asOf: z.string().optional(),
  runId: z.string(),
  concurrencyLimit: z.number().int().positive().default(5),
  shipmentId: z.string().optional(),
  maxCandidates: z.number().int().positive().optional(),
  tracking: z.object({
    baseUrl: z.string().url(),
    apiKey: z.string(),
    timeoutMs: z.number().int().positive().default(10000),
    maxAttempts: z.number().int().positive().default(3),
    initialRetryDelayMs: z.number().int().nonnegative().default(1000),
    overallDeadlineMs: z.number().int().positive().default(30000),
  }),
  ai: z.object({
    geminiApiKey: z.string().optional(),
    geminiModel: z.string().optional(),
    useFakeClassifier: z.boolean().default(false),
    gemini: z
      .object({
        maxConcurrency: z.number().int().positive().default(1),
        minRequestIntervalMs: z.number().int().nonnegative().default(4200),
        maxRetryAfterMs: z.number().int().positive().default(60000),
        respectRetryAfter: z.boolean().default(true),
        /**
         * Timeout applied only to the provider HTTP request. Queue wait
         * and cooldown time do not count against it.
         */
        requestTimeoutMs: z.number().int().positive().default(45000),
        /**
         * Overall classification budget from enqueue to terminal
         * outcome. Includes queue wait, cooldown, provider request,
         * parsing, and validation.
         */
        overallDeadlineMs: z.number().int().positive().default(120000),
        maxAttempts: z.number().int().positive().default(2),
      })
      .default({}),
  }),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;

export function validateConfig(
  env: Record<string, string | undefined>,
  overrides: any = {},
): AppConfig {
  const isDemo = overrides.demo || env.NODE_ENV === "demo";
  const mode = isDemo ? "DEMO" : "LIVE";

  if (mode === "LIVE") {
    if (!env.TRACKING_API_BASE_URL) {
      throw new Error(
        "TRACKING_API_BASE_URL is required in LIVE mode. " +
          "Provide it via environment or .env (see .env.example).",
      );
    }
    if (!env.TRACKING_API_KEY) {
      throw new Error("TRACKING_API_KEY is required in LIVE mode");
    }
  }

  const rawConfig = {
    mode,
    inputPath: overrides.input || env.INPUT_PATH || "./data/input/events.jsonl",
    outputDir: overrides.output || env.OUTPUT_PATH || "./output",
    asOf: overrides["as-of"] || env.AS_OF,
    runId: overrides.runId,
    shipmentId: overrides["shipment-id"],
    maxCandidates: overrides["max-candidates"]
      ? parseInt(overrides["max-candidates"])
      : undefined,
    concurrencyLimit:
      overrides.concurrency || overrides.concurrencyLimit
        ? parseInt(overrides.concurrency || overrides.concurrencyLimit)
        : undefined,
    tracking: {
      // In LIVE mode the tracking provider base URL is supplied by the operator
      // through TRACKING_API_BASE_URL. No hard-coded default endpoint is used.
      baseUrl: isDemo
        ? "https://tracking.local.demo"
        : env.TRACKING_API_BASE_URL,
      apiKey: isDemo ? "demo-key" : env.TRACKING_API_KEY,
      timeoutMs: isDemo
        ? 1000
        : env.TRACKING_TIMEOUT_MS
          ? parseInt(env.TRACKING_TIMEOUT_MS)
          : undefined,
      maxAttempts: isDemo
        ? 1
        : env.TRACKING_MAX_ATTEMPTS
          ? parseInt(env.TRACKING_MAX_ATTEMPTS)
          : undefined,
      initialRetryDelayMs: isDemo
        ? 0
        : env.TRACKING_RETRY_DELAY_MS
          ? parseInt(env.TRACKING_RETRY_DELAY_MS)
          : undefined,
      overallDeadlineMs: env.TRACKING_OVERALL_DEADLINE_MS
        ? parseInt(env.TRACKING_OVERALL_DEADLINE_MS)
        : undefined,
    },
    ai: {
      geminiApiKey: env.GEMINI_API_KEY,
      geminiModel: env.GEMINI_MODEL,
      useFakeClassifier: isDemo || overrides.allowFakeClassifier || false,
      gemini: {
        maxConcurrency:
          (overrides["gemini-max-concurrency"] ?? env.GEMINI_MAX_CONCURRENCY)
            ? parseInt(
                overrides["gemini-max-concurrency"] ??
                  env.GEMINI_MAX_CONCURRENCY,
              )
            : undefined,
        minRequestIntervalMs:
          (overrides["gemini-min-interval-ms"] ??
          env.GEMINI_MIN_REQUEST_INTERVAL_MS)
            ? parseInt(
                overrides["gemini-min-interval-ms"] ??
                  env.GEMINI_MIN_REQUEST_INTERVAL_MS,
              )
            : undefined,
        maxRetryAfterMs: env.GEMINI_MAX_RETRY_AFTER_MS
          ? parseInt(env.GEMINI_MAX_RETRY_AFTER_MS)
          : undefined,
        respectRetryAfter:
          env.GEMINI_RESPECT_RETRY_AFTER === undefined
            ? undefined
            : env.GEMINI_RESPECT_RETRY_AFTER !== "false",
        requestTimeoutMs: env.GEMINI_REQUEST_TIMEOUT_MS
          ? parseInt(env.GEMINI_REQUEST_TIMEOUT_MS)
          : undefined,
        overallDeadlineMs: env.GEMINI_OVERALL_CLASSIFICATION_DEADLINE_MS
          ? parseInt(env.GEMINI_OVERALL_CLASSIFICATION_DEADLINE_MS)
          : undefined,
        maxAttempts: env.GEMINI_MAX_ATTEMPTS
          ? parseInt(env.GEMINI_MAX_ATTEMPTS)
          : undefined,
      },
    },
  };

  const result = AppConfigSchema.safeParse(rawConfig);

  if (!result.success) {
    const errors = result.error.format();
    throw new Error(
      `Invalid configuration: ${JSON.stringify(errors, null, 2)}`,
    );
  }

  const config = result.data;

  if (config.mode === "LIVE") {
    if (!config.tracking.apiKey || config.tracking.apiKey === "") {
      throw new Error("TRACKING_API_KEY is required in LIVE mode");
    }
    if (!config.ai.geminiApiKey && !config.ai.useFakeClassifier) {
      throw new Error(
        "GEMINI_API_KEY is required in LIVE mode unless --allow-fake-classifier is used",
      );
    }
    if (config.ai.geminiApiKey && !config.ai.geminiModel) {
      throw new Error(
        "GEMINI_MODEL is required in LIVE mode when GEMINI_API_KEY is provided",
      );
    }
  }

  return config;
}
