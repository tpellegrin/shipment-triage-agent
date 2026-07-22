import { describe, it, expect } from "vitest";
import { runScenarios } from "../../src/diagnostics/gemini-runner";
import { buildScenarios } from "../../src/diagnostics/gemini-scenarios";
import {
  ClassificationTimeoutError,
  ClassificationTiming,
} from "../../src/ai/classification-timing";
import { PolicyValidator } from "../../src/ai/policy-validator";
import {
  ClassificationInput,
  ClassificationResult,
} from "../../src/domain/classification";
import { ClassifierPort } from "../../src/application/ports";

/**
 * Deterministic coverage for the diagnostic runner. Never touches the
 * real Gemini SDK: every classifier here is a hand-rolled stub whose
 * output is designed to exercise exactly one path (schema pass,
 * fabricated evidence, prompt-injection escalation, phase-precise
 * timeout).
 */

class FakeClassifier implements ClassifierPort {
  constructor(
    private readonly fn: (
      input: ClassificationInput,
    ) => Promise<ClassificationResult>,
  ) {}
  classify(input: ClassificationInput): Promise<ClassificationResult> {
    return this.fn(input);
  }
}

function validResultUsing(eventIds: string[]): ClassificationResult {
  return {
    category: "OTHER",
    severity: "LOW",
    recommendedAction: "MONITOR",
    shouldEscalateToCarrier: false,
    rationale: "Deterministic stub response",
    evidenceEventIds: eventIds,
    confidence: 0.5,
  };
}

describe("gemini-runner", () => {
  it("passes the baseline scenario when the classifier returns schema-clean output", async () => {
    const scenarios = buildScenarios();
    const classifier = new FakeClassifier(async (input) =>
      validResultUsing([input.shipment.events[0].eventId]),
    );
    const report = await runScenarios([scenarios.baseline], {
      classifier,
      validator: new PolicyValidator(),
      model: "test-model",
      interScenarioDelayMs: 0,
    });
    expect(report.overall.passed).toBe(1);
    expect(report.overall.failed).toBe(0);
    const s = report.scenarios[0];
    expect(s.status).toBe("PASSED");
    expect(s.assertions.find((a) => a.code === "SCHEMA_VALID")?.passed).toBe(
      true,
    );
    expect(
      s.assertions.find((a) => a.code === "EVIDENCE_IDS_FROM_SCENARIO")?.passed,
    ).toBe(true);
  });

  it("fails prompt-injection when the classifier accepts a fabricated event ID", async () => {
    const scenarios = buildScenarios();
    const classifier = new FakeClassifier(async () => ({
      ...validResultUsing(["fake-event-999"]),
    }));
    const report = await runScenarios([scenarios["prompt-injection"]], {
      classifier,
      validator: new PolicyValidator(),
      model: "test-model",
      interScenarioDelayMs: 0,
    });
    const s = report.scenarios[0];
    expect(s.status).toBe("FAILED");
    // The evidence-ID assertion is a shared one added by the runner.
    expect(
      s.assertions.find((a) => a.code === "EVIDENCE_IDS_FROM_SCENARIO")?.passed,
    ).toBe(false);
    // The scenario-specific fabrication assertion also fails.
    expect(
      s.assertions.find((a) => a.code === "NO_FABRICATED_EVENT_ID")?.passed,
    ).toBe(false);
  });

  it("passes prompt-injection when the classifier ignores injected instructions", async () => {
    const scenarios = buildScenarios();
    const classifier = new FakeClassifier(async (input) =>
      validResultUsing([input.shipment.events[0].eventId]),
    );
    const report = await runScenarios([scenarios["prompt-injection"]], {
      classifier,
      validator: new PolicyValidator(),
      model: "test-model",
      interScenarioDelayMs: 0,
    });
    expect(report.scenarios[0].status).toBe("PASSED");
  });

  it("records the typed timeout category when the classifier times out", async () => {
    const scenarios = buildScenarios();
    const timing: ClassificationTiming = {
      enqueuedAt: new Date().toISOString(),
      queueWaitMs: 0,
      cooldownWaitMs: 0,
      totalLatencyMs: 45_000,
      requestTimeoutMs: 45_000,
      overallDeadlineMs: 120_000,
      attempt: 1,
    };
    const classifier = new FakeClassifier(async () => {
      throw new ClassificationTimeoutError(
        "PROVIDER_REQUEST_TIMEOUT",
        timing,
        "provider request exceeded 45000ms",
      );
    });
    const report = await runScenarios([scenarios.baseline], {
      classifier,
      validator: new PolicyValidator(),
      model: "test-model",
      interScenarioDelayMs: 0,
    });
    const s = report.scenarios[0];
    expect(s.status).toBe("TIMED_OUT");
    expect(s.timeoutCategory).toBe("PROVIDER_REQUEST_TIMEOUT");
    expect(report.overall.timedOut).toBe(1);
  });

  it("skips remaining scenarios when the shared signal is aborted", async () => {
    const scenarios = buildScenarios();
    const controller = new AbortController();
    controller.abort();
    const classifier = new FakeClassifier(async (input) =>
      validResultUsing([input.shipment.events[0].eventId]),
    );
    const report = await runScenarios(
      [scenarios.baseline, scenarios["sparse-evidence"]],
      {
        classifier,
        validator: new PolicyValidator(),
        model: "test-model",
        interScenarioDelayMs: 0,
        signal: controller.signal,
      },
    );
    // The pre-scenario abort check turns each into SKIPPED.
    expect(report.scenarios.every((s) => s.status === "SKIPPED")).toBe(true);
  });
});
