import { TriageApplication } from "application/run-triage";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";
import { resolveAsOf } from "shared/asof-resolver";
import { defaultRulesPolicy, RulesPolicy } from "trigger/rules-policy";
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
import { AppConfig } from "application/config";
import { TrustPolicy } from "tracking/trust-policy";
import { PolicyValidator } from "ai/policy-validator";
import { FallbackClassifier } from "ai/fallback-classifier";
import { EscalationFactory } from "edi/escalation-factory";
import { SafeClassifier } from "ai/safe-classifier";
import { CandidateProcessor } from "application/candidate-processor";

/**
 * Composition root used by every entry point (the `cli`, the
 * one-shipment diagnostic harness, and the regression tests). Keeping
 * a single implementation guarantees that tests exercise the same
 * rule wiring, clock, policy and classifier stack that the live run
 * uses, so a "rules are actually running" claim can be proven.
 */
export interface CompositionOverrides {
  rulesPolicy?: RulesPolicy;
  /** Optional run-scoped shutdown signal wired into the classifier. */
  signal?: AbortSignal;
}

export function composeApplication(
  config: AppConfig,
  overrides: CompositionOverrides = {},
): TriageApplication {
  // Reference-time policy: LIVE uses the system clock (and emits a
  // `historical_feed_detected` warning if the feed is stale); DEMO
  // uses the documented reproducible asOf. An explicit --as-of / AS_OF
  // is trusted verbatim and never rewritten.
  const asOfResolution = resolveAsOf({
    mode: config.mode,
    cliAsOf: config.asOf,
  });
  const clock = new FixedClock(asOfResolution.asOf);
  // A single rules-policy instance is threaded through every rule and
  // through the application so run artifacts can prove that the same
  // policy produced the candidate set and the audit manifest.
  const rulesPolicy = overrides.rulesPolicy ?? defaultRulesPolicy;
  const rules = [
    new ContradictoryTimelineRule(),
    new ExplicitExceptionRule(rulesPolicy),
    new OverdueRule(rulesPolicy),
    new StalledRule(rulesPolicy),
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
        requestTimeoutMs: config.ai.gemini.requestTimeoutMs,
        overallDeadlineMs: config.ai.gemini.overallDeadlineMs,
        maxAttempts: config.ai.gemini.maxAttempts,
        maxRetryAfterMs: config.ai.gemini.maxRetryAfterMs,
        respectRetryAfter: config.ai.gemini.respectRetryAfter,
        signal: overrides.signal,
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
      clock,
      rulesPolicy,
    },
    detector,
  );
}
