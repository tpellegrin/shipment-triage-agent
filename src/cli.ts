import * as fs from "fs";
import * as crypto from "crypto";
import { parseArgs } from "util";
import { TriageApplication } from "application/run-triage";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";
import { resolveAsOf } from "shared/asof-resolver";
import { TrackingClient } from "tracking/tracking-client";
import { DemoTrackingClient } from "tracking/demo-tracking-client";
import { FakeClassifier } from "ai/classifier";
import { GeminiClassifier } from "ai/providers/gemini";
import { RateLimiter } from "ai/rate-limiter";
import { ClassifierAvailabilityGate } from "ai/classifier-availability";
import {
  TimestampControlNumberProvider,
  FixedControlNumberProvider,
} from "edi/control-number";
import {
  ControlNumberProvider,
  TrackingPort,
  ClassifierPort,
} from "application/ports";
import { logger, setLogLevel } from "observability/logger";
import * as dotenv from "dotenv";
import { AppConfig, validateConfig } from "application/config";
import { TrustPolicy } from "tracking/trust-policy";
import { PolicyValidator } from "ai/policy-validator";
import { FallbackClassifier } from "ai/fallback-classifier";
import { EscalationFactory } from "edi/escalation-factory";
import { SafeClassifier } from "ai/safe-classifier";
import { CandidateProcessor } from "application/candidate-processor";

dotenv.config();

function deriveRunId(inputPath: string): string {
  try {
    const inputContent = fs.readFileSync(inputPath);
    return crypto
      .createHash("sha256")
      .update(inputContent)
      .digest("hex")
      .substring(0, 10);
  } catch (err) {
    return `run_${Date.now()}`;
  }
}

function composeApplication(config: AppConfig) {
  // Reference-time policy: LIVE uses the system clock (and emits a
  // `historical_feed_detected` warning if the feed is stale); DEMO
  // uses the documented reproducible asOf. An explicit --as-of / AS_OF
  // is trusted verbatim and never rewritten.
  const asOfResolution = resolveAsOf({
    mode: config.mode,
    cliAsOf: config.asOf,
  });
  const clock = new FixedClock(asOfResolution.asOf);
  const rules = [
    new ContradictoryTimelineRule(),
    new ExplicitExceptionRule(),
    new OverdueRule(),
    new StalledRule(),
    new DataQualityRule(),
  ];
  const detector = new ExceptionDetector(rules, clock);

  let trackingClient: TrackingPort;
  let classifier: ClassifierPort;
  let controlNumberProvider: ControlNumberProvider;

  if (config.mode === "DEMO") {
    trackingClient = new DemoTrackingClient(clock);
    classifier = new FakeClassifier();
    controlNumberProvider = new FixedControlNumberProvider(100000001);
  } else {
    trackingClient = new TrackingClient(config.tracking, clock);
    if (config.ai.geminiApiKey && config.ai.geminiModel) {
      const limiter = new RateLimiter({
        maxConcurrency: config.ai.gemini.maxConcurrency,
        minIntervalMs: config.ai.gemini.minRequestIntervalMs,
      });
      classifier = new GeminiClassifier({
        apiKey: config.ai.geminiApiKey,
        modelName: config.ai.geminiModel,
        limiter,
        maxRetryAfterMs: config.ai.gemini.maxRetryAfterMs,
        respectRetryAfter: config.ai.gemini.respectRetryAfter,
      });
    } else if (config.ai.useFakeClassifier) {
      classifier = new FakeClassifier();
    } else {
      // This should be caught by validateConfig, but for type safety:
      throw new Error("Missing AI configuration for LIVE mode");
    }
    controlNumberProvider = new TimestampControlNumberProvider();
  }

  const trustPolicy = new TrustPolicy();
  const policyValidator = new PolicyValidator();
  const fallbackClassifier = new FallbackClassifier();
  const escalationFactory = new EscalationFactory();
  // In LIVE mode, share a single availability gate so run-scoped
  // provider outages fall back safely without every candidate
  // rediscovering the same 429/auth failure.
  const availability =
    config.mode === "LIVE" ? new ClassifierAvailabilityGate() : undefined;
  const safeClassifier = new SafeClassifier(
    classifier,
    policyValidator,
    fallbackClassifier,
    {
      availability,
      runId: config.runId,
      model: config.ai.geminiModel,
    },
  );

  const processor = new CandidateProcessor({
    trackingClient,
    safeClassifier,
    trustPolicy,
    escalationFactory,
    controlNumberProvider,
    clock,
    runId: config.runId,
  });

  return new TriageApplication(
    {
      inputPath: config.inputPath,
      outputDir: config.outputDir,
      runId: config.runId,
      concurrencyLimit: config.concurrencyLimit,
      processor,
      shipmentId: config.shipmentId,
      maxCandidates: config.maxCandidates,
    },
    detector,
  );
}

async function listCandidates(app: TriageApplication) {
  const candidates = await app.listCandidates();
  console.log("\n--- Exception Candidates ---");
  console.table(candidates);
  console.log(`Total candidates: ${candidates.length}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string", default: "./data/input/events.jsonl" },
      output: { type: "string", default: "./output" },
      demo: { type: "boolean", default: false },
      "as-of": { type: "string" },
      verbose: { type: "boolean", default: false },
      "allow-fake-classifier": { type: "boolean", default: false },
      "shipment-id": { type: "string" },
      "max-candidates": { type: "string" },
      concurrency: { type: "string" },
      "list-candidates": { type: "boolean", default: false },
    },
  });

  if (values.verbose) {
    setLogLevel("debug");
  }

  const runId = deriveRunId(values.input!);
  const config = validateConfig(process.env, { ...values, runId });

  if (config.mode === "DEMO") {
    logger.info("Running in DEMO mode");
  } else {
    logger.info("Running in LIVE mode");
  }

  const app = composeApplication(config);

  if (values["list-candidates"]) {
    await listCandidates(app);
    return;
  }

  const controller = new AbortController();
  let sigintCount = 0;
  const onSigint = () => {
    sigintCount += 1;
    if (sigintCount === 1) {
      logger.info(
        { event: "shutdown_requested", runId: config.runId },
        "SIGINT received, shutting down gracefully...",
      );
      controller.abort();
      return;
    }
    // Second SIGINT: force immediate termination.
    logger.warn(
      { event: "shutdown_forced", runId: config.runId },
      "Second SIGINT received, forcing immediate exit",
    );
    process.exit(130);
  };
  process.on("SIGINT", onSigint);

  try {
    const summary = await app.run(controller.signal);
    console.log("\n--- Run Summary ---");
    console.log(JSON.stringify(summary, null, 2));

    if (summary.status === "INTERRUPTED") {
      process.exit(130);
    }
  } catch (err) {
    logger.error({ err }, "Fatal error");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
