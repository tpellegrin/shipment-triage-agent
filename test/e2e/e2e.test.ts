import { describe, it, expect } from "vitest";
import { TriageApplication } from "application/run-triage";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { FixedClock } from "shared/clock";
import { DemoTrackingClient } from "tracking/demo-tracking-client";
import { FakeClassifier } from "ai/classifier";
import { FixedControlNumberProvider } from "edi/control-number";
import * as fs from "fs";
import * as path from "path";
import { CandidateProcessor } from "application/candidate-processor";
import { SafeClassifier } from "ai/safe-classifier";
import { TrustPolicy } from "tracking/trust-policy";
import { PolicyValidator } from "ai/policy-validator";
import { FallbackClassifier } from "ai/fallback-classifier";
import { EscalationFactory } from "edi/escalation-factory";

describe("End-to-End Workflow (Deterministic)", () => {
  it("should complete a full run and generate artifacts", async () => {
    const outputDir = "./test-output";
    const clock = new FixedClock(new Date("2026-07-01T12:00:00Z"));

    const trackingClient = new DemoTrackingClient(clock);
    const classifier = new FakeClassifier();
    const safeClassifier = new SafeClassifier(
      classifier,
      new PolicyValidator(),
      new FallbackClassifier(),
    );

    const processor = new CandidateProcessor({
      trackingClient,
      safeClassifier,
      trustPolicy: new TrustPolicy(),
      escalationFactory: new EscalationFactory(),
      controlNumberProvider: new FixedControlNumberProvider(),
      clock,
      runId: "test-run",
    });

    const app = new TriageApplication(
      {
        inputPath: "./data/input/events.jsonl",
        outputDir,
        runId: "test-run",
        concurrencyLimit: 2,
        processor,
      },
      new ExceptionDetector([new ExplicitExceptionRule()], clock),
    );

    const summary = await app.run();

    expect(summary.counts.totalShipments).toBeGreaterThan(0);
    expect(
      fs.existsSync(path.join(outputDir, "test-run", "run-summary.json")),
    ).toBe(true);

    // Cleanup
    fs.rmSync(outputDir, { recursive: true, force: true });
  });
});
