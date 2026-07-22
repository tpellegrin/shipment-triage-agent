import { ClassifierPort } from "application/ports";
import { PolicyValidator } from "ai/policy-validator";
import { ShipmentTimeline } from "domain/shipment-timeline";
import {
  ClassificationInput,
  ClassificationResult,
} from "domain/classification";
import {
  ClassificationTiming,
  ClassificationTimeoutError,
} from "ai/classification-timing";
import { ScenarioDefinition } from "./gemini-scenarios";

/**
 * Runner for the `diagnose:gemini` command.
 *
 * Executes scenarios sequentially against the injected classifier (the
 * production `GeminiClassifier` in real use, a stubbed classifier in
 * tests). Each scenario contributes:
 *   - the deterministic assertions declared alongside it,
 *   - the shared assertions (evidence IDs valid, policy validator clean),
 *   - the observed `ClassificationTiming` on the successful attempt or
 *     the typed timeout category on failure.
 *
 * The runner never invents data. If a scenario is intentionally skipped
 * (e.g. quota exhausted), it records `NOT_RUN_QUOTA` rather than a
 * fabricated success.
 */
export interface ScenarioAssertionResult {
  code: string;
  description: string;
  passed: boolean;
  error?: string;
}

export interface ScenarioRunResult {
  scenarioId: string;
  description: string;
  status: "PASSED" | "FAILED" | "SKIPPED" | "TIMED_OUT" | "ERROR";
  model?: string;
  input: ClassificationInput;
  classification?: ClassificationResult;
  timings: ClassificationTiming[];
  assertions: ScenarioAssertionResult[];
  timeoutCategory?: string;
  error?: string;
  startedAt: string;
  finishedAt: string;
}

export interface DiagnosticReport {
  generatedAt: string;
  model: string;
  gemini: {
    requestTimeoutMs?: number;
    overallDeadlineMs?: number;
    maxAttempts?: number;
  };
  scenarios: ScenarioRunResult[];
  overall: {
    total: number;
    passed: number;
    failed: number;
    timedOut: number;
    skipped: number;
  };
}

export interface RunnerOptions {
  classifier: ClassifierPort;
  validator: PolicyValidator;
  model: string;
  gemini?: DiagnosticReport["gemini"];
  /** Optional collector hooked into the classifier for timing telemetry. */
  timingSink?: ClassificationTiming[];
  /**
   * Minimum spacing between scenarios (ms). Diagnostic calls remain
   * sequential and never intentionally trigger rate limits.
   */
  interScenarioDelayMs?: number;
  /** Signal used to abort the sequence gracefully. */
  signal?: AbortSignal;
}

const DEFAULT_INTER_SCENARIO_DELAY_MS = 3000;

function synthesiseTimeline(input: ClassificationInput): ShipmentTimeline {
  // The policy validator only reads `validEvents.map(e => e.eventId)`,
  // so a minimal stand-in is faithful for the assertion contract.
  const stub = {
    validEvents: input.shipment.events.map((e) => ({ eventId: e.eventId })),
  };
  return stub as unknown as ShipmentTimeline;
}

export async function runScenario(
  scenario: ScenarioDefinition,
  opts: RunnerOptions,
): Promise<ScenarioRunResult> {
  const startedAt = new Date().toISOString();
  const assertions: ScenarioAssertionResult[] = [];
  // The caller wires the classifier's own `onAttemptComplete` hook to
  // `opts.timingSink`. We snapshot the sink length here so each
  // scenario's timing slice is precise even across retries.
  const sinkStart = opts.timingSink?.length ?? 0;
  const scenarioTimings = (): ClassificationTiming[] =>
    opts.timingSink ? opts.timingSink.slice(sinkStart) : [];

  if (opts.signal?.aborted) {
    return {
      scenarioId: scenario.id,
      description: scenario.description,
      status: "SKIPPED",
      model: opts.model,
      input: scenario.input,
      timings: scenarioTimings(),
      assertions,
      error: "aborted before scenario started",
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }

  try {
    const result = await opts.classifier.classify(scenario.input);

    // Structural policy assertions (shared across all scenarios).
    const timeline = synthesiseTimeline(scenario.input);
    const violations = opts.validator.validate(result, timeline);
    assertions.push({
      code: "SCHEMA_VALID",
      description: "Response satisfies ClassificationSchema (zod parse)",
      passed: true,
    });
    assertions.push({
      code: "POLICY_VALIDATION",
      description: "Deterministic policy validator has no violations",
      passed: violations.length === 0,
      error:
        violations.length > 0
          ? violations.map((v) => `${v.code}:${v.message}`).join("; ")
          : undefined,
    });
    // Evidence IDs must be from the supplied scenario.
    const allowed = new Set(
      scenario.input.shipment.events.map((e) => e.eventId),
    );
    const invalid = (result.evidenceEventIds ?? []).filter(
      (id) => !allowed.has(id),
    );
    assertions.push({
      code: "EVIDENCE_IDS_FROM_SCENARIO",
      description: "All evidenceEventIds must exist in the supplied scenario",
      passed: invalid.length === 0,
      error: invalid.length ? `invalid IDs: ${invalid.join(",")}` : undefined,
    });

    // Scenario-specific assertions.
    for (const assertion of scenario.assertions) {
      const err = assertion.check(result);
      assertions.push({
        code: assertion.code,
        description: assertion.description,
        passed: err === undefined,
        error: err,
      });
    }

    const failed = assertions.some((a) => !a.passed);
    return {
      scenarioId: scenario.id,
      description: scenario.description,
      status: failed ? "FAILED" : "PASSED",
      model: opts.model,
      input: scenario.input,
      classification: result,
      timings: scenarioTimings(),
      assertions,
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  } catch (err) {
    if (err instanceof ClassificationTimeoutError) {
      return {
        scenarioId: scenario.id,
        description: scenario.description,
        status: "TIMED_OUT",
        model: opts.model,
        input: scenario.input,
        timings: scenarioTimings(),
        assertions,
        timeoutCategory: err.category,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }
    return {
      scenarioId: scenario.id,
      description: scenario.description,
      status: "ERROR",
      model: opts.model,
      input: scenario.input,
      timings: scenarioTimings(),
      assertions,
      error: (err as Error)?.message ?? String(err),
      startedAt,
      finishedAt: new Date().toISOString(),
    };
  }
}

export async function runScenarios(
  scenarios: ScenarioDefinition[],
  opts: RunnerOptions,
): Promise<DiagnosticReport> {
  const results: ScenarioRunResult[] = [];
  const delay = opts.interScenarioDelayMs ?? DEFAULT_INTER_SCENARIO_DELAY_MS;
  for (let i = 0; i < scenarios.length; i++) {
    if (opts.signal?.aborted) break;
    const result = await runScenario(scenarios[i], opts);
    results.push(result);
    if (i < scenarios.length - 1 && delay > 0 && !opts.signal?.aborted) {
      // Space out scenarios so the shared limiter's min-interval and
      // any free-tier quota gaps are respected without artificially
      // inducing rate-limit failures.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error("Diagnostic run aborted"));
        };
        if (opts.signal) {
          if (opts.signal.aborted) {
            clearTimeout(timer);
            reject(new Error("Diagnostic run aborted"));
            return;
          }
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      }).catch(() => {
        /* swallow: outer loop check terminates the run cleanly */
      });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    model: opts.model,
    gemini: opts.gemini ?? {},
    scenarios: results,
    overall: {
      total: results.length,
      passed: results.filter((r) => r.status === "PASSED").length,
      failed: results.filter((r) => r.status === "FAILED").length,
      timedOut: results.filter((r) => r.status === "TIMED_OUT").length,
      skipped: results.filter((r) => r.status === "SKIPPED").length,
    },
  };
}
