import * as fs from "fs";
import * as path from "path";
import { parseArgs } from "util";
import * as dotenv from "dotenv";
import { GeminiClassifier } from "ai/providers/gemini";
import { RateLimiter } from "ai/rate-limiter";
import { PolicyValidator } from "ai/policy-validator";
import { ClassificationTiming } from "ai/classification-timing";
import { logger } from "observability/logger";
import { validateConfig } from "application/config";
import {
  ScenarioDefinition,
  ScenarioId,
  buildScenarios,
} from "diagnostics/gemini-scenarios";
import { runScenarios } from "diagnostics/gemini-runner";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";
import { JsonlReader } from "ingestion/jsonl-reader";
import { NormalizedEvent } from "domain/normalized-event";

dotenv.config();

/**
 * `npm run diagnose:gemini` entry point.
 *
 * Sequentially executes one or more diagnostic scenarios against the
 * real, configured Gemini provider using the same adapter, prompt
 * builder, schema and policy validator that production uses. Writes a
 * sanitized artifact under `output/diagnostics/gemini/` and prints a
 * concise summary. Diagnostic artifacts are intentionally NOT committed
 * and never contain the API key.
 */

const ALL_IDS: ScenarioId[] = [
  "baseline",
  "real-evidence",
  "prompt-injection",
  "contradictory-evidence",
  "sparse-evidence",
];

async function loadRealEvidenceScenario(
  shipmentId: string,
  inputPath: string,
): Promise<ScenarioDefinition> {
  const normalizer = new EventNormalizer();
  const aggregator = new ShipmentAggregator();
  const reader = new JsonlReader();
  const normalizedEvents: NormalizedEvent[] = [];
  for await (const line of reader.read(inputPath)) {
    if (line.status === "VALID") {
      normalizedEvents.push(normalizer.normalize(line.raw, line.lineNumber));
    }
  }
  const timelines = aggregator.aggregate(normalizedEvents);
  const timeline = timelines.get(shipmentId);
  if (!timeline)
    throw new Error(`Shipment ${shipmentId} not found in ${inputPath}`);
  const validEvents = timeline.validEvents;
  if (validEvents.length === 0)
    throw new Error(`Shipment ${shipmentId} has no valid events`);

  return {
    id: "real-evidence",
    description: `Representative real shipment ${shipmentId} from fixture`,
    input: {
      shipment: {
        shipmentId: timeline.shipmentId,
        carrier: timeline.carrier,
        events: validEvents.map((e) => ({
          eventId: e.eventId,
          timestamp: e.timestamp.toISOString(),
          status: e.rawStatus,
          location: e.location
            ? [e.location.city, e.location.state, e.location.country]
                .filter(Boolean)
                .join(", ")
            : undefined,
        })),
        triggerReasons: [
          {
            ruleCode: "DIAGNOSTIC",
            description: "diagnose:gemini representative evidence",
          },
        ],
        enrichmentStatus: "UNAVAILABLE",
      },
      context: { asOf: new Date().toISOString() },
    },
    assertions: [
      {
        code: "REASONABLE_LATENCY",
        description:
          "Provider latency should stay within the configured request budget",
        check: () => undefined, // reported through timings; no hard bound here
      },
    ],
  };
}

function sanitizeReport(report: any): any {
  // Defensive: strip anything that looks like a secret. The provider
  // adapter does not currently emit API keys, but this makes future
  // regressions loud.
  const forbidden = /(api[_-]?key|authorization|token)/i;
  return JSON.parse(
    JSON.stringify(report, (key, value) => {
      if (typeof key === "string" && forbidden.test(key)) return "[REDACTED]";
      return value;
    }),
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string", multiple: true },
      "shipment-id": { type: "string" },
      input: { type: "string", default: "./data/input/events.jsonl" },
      repeat: { type: "string", default: "1" },
      output: { type: "string", default: "./output/diagnostics/gemini" },
      "inter-scenario-delay-ms": { type: "string" },
    },
  });

  const config = validateConfig(process.env, {
    input: values.input,
    output: "./output",
    runId: `diagnose-${Date.now()}`,
  });

  if (!config.ai.geminiApiKey || !config.ai.geminiModel) {
    logger.error(
      {
        event: "diagnose_gemini_config_missing",
      },
      "GEMINI_API_KEY and GEMINI_MODEL must be set to run diagnose:gemini",
    );
    process.exit(2);
  }

  const requested: ScenarioId[] = (
    values.scenario as string[] | undefined
  )?.filter((s): s is ScenarioId => (ALL_IDS as string[]).includes(s)) ?? [
    "baseline",
  ];
  const repeat = Math.max(1, parseInt(values.repeat!, 10) || 1);

  // Build scenario list.
  const synthesised = buildScenarios();
  const scenarios: ScenarioDefinition[] = [];
  for (const id of requested) {
    if (id === "real-evidence") {
      const shipmentId = values["shipment-id"];
      if (!shipmentId) {
        logger.error(
          {
            event: "diagnose_gemini_missing_shipment",
          },
          "The real-evidence scenario requires --shipment-id",
        );
        process.exit(2);
      }
      const scenario = await loadRealEvidenceScenario(
        shipmentId,
        values.input!,
      );
      for (let i = 0; i < repeat; i++) scenarios.push(scenario);
    } else {
      const scenario = synthesised[id];
      for (let i = 0; i < repeat; i++) scenarios.push(scenario);
    }
  }

  if (scenarios.length === 0) {
    logger.error("No scenarios selected");
    process.exit(2);
  }

  const controller = new AbortController();
  const sigint = () => {
    logger.info(
      { event: "diagnose_gemini_shutdown_requested" },
      "SIGINT received, aborting diagnostic run",
    );
    controller.abort();
  };
  process.on("SIGINT", sigint);

  // Timing sink; the classifier pushes into it.
  const timings: ClassificationTiming[] = [];

  const limiter = new RateLimiter({
    maxConcurrency: config.ai.gemini.maxConcurrency,
    minIntervalMs: config.ai.gemini.minRequestIntervalMs,
  });
  const classifier = new GeminiClassifier({
    apiKey: config.ai.geminiApiKey,
    modelName: config.ai.geminiModel,
    limiter,
    requestTimeoutMs: config.ai.gemini.requestTimeoutMs,
    overallDeadlineMs: config.ai.gemini.overallDeadlineMs,
    maxAttempts: config.ai.gemini.maxAttempts,
    maxRetryAfterMs: config.ai.gemini.maxRetryAfterMs,
    respectRetryAfter: config.ai.gemini.respectRetryAfter,
    signal: controller.signal,
    onAttemptComplete: (t) => timings.push(t),
  });
  const validator = new PolicyValidator();

  const interScenarioDelayMs = values["inter-scenario-delay-ms"]
    ? parseInt(values["inter-scenario-delay-ms"], 10)
    : undefined;

  logger.info(
    {
      event: "diagnose_gemini_started",
      model: config.ai.geminiModel,
      scenarios: scenarios.map((s) => s.id),
      requestTimeoutMs: config.ai.gemini.requestTimeoutMs,
      overallDeadlineMs: config.ai.gemini.overallDeadlineMs,
      maxAttempts: config.ai.gemini.maxAttempts,
    },
    "Gemini diagnostic run started",
  );

  const report = await runScenarios(scenarios, {
    classifier,
    validator,
    model: config.ai.geminiModel,
    timingSink: timings,
    interScenarioDelayMs,
    signal: controller.signal,
    gemini: {
      requestTimeoutMs: config.ai.gemini.requestTimeoutMs,
      overallDeadlineMs: config.ai.gemini.overallDeadlineMs,
      maxAttempts: config.ai.gemini.maxAttempts,
    },
  });

  const outDir = values.output!;
  await fs.promises.mkdir(outDir, { recursive: true });
  const outPath = path.join(
    outDir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  await fs.promises.writeFile(
    outPath,
    JSON.stringify(sanitizeReport(report), null, 2),
  );

  logger.info(
    {
      event: "diagnose_gemini_finished",
      path: outPath,
      overall: report.overall,
    },
    "Gemini diagnostic run finished",
  );
  console.log("\n--- Gemini diagnostic summary ---");
  console.log(JSON.stringify(report.overall, null, 2));
  console.log(`Artifact: ${outPath}`);

  process.off("SIGINT", sigint);
  if (report.overall.failed > 0 || report.overall.timedOut > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
