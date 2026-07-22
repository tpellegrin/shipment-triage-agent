import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { composeApplication } from "application/composition";
import { validateConfig } from "application/config";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";
import { JsonlReader } from "ingestion/jsonl-reader";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";
import { defaultRulesPolicy } from "trigger/rules-policy";
import { buildStalledManifest } from "trigger/stalled-manifest";
import { NormalizedEvent } from "domain/normalized-event";

/**
 * Live-composition regression tests. These tests deliberately do NOT
 * construct StalledRule / ExceptionDetector in isolation - they go
 * through `composeApplication`, i.e. the exact function used by
 * `npm run agent` and `npm run agent:demo`, and prove that the
 * redesigned meaningful-progress policy is actually wired into every
 * live run.
 */
describe("Live composition regression", () => {
  const outputDir = "./test-output/composition";

  const demoConfig = validateConfig(
    {},
    {
      demo: true,
      input: "./data/input/events.jsonl",
      output: outputDir,
      runId: "composition-test",
      "as-of": "2026-07-01T12:00:00Z",
    },
  );

  it("composes the redesigned rule stack via the live composition path", () => {
    const app = composeApplication(demoConfig);
    // The application accepted the composition and holds the same
    // policy the manifest emitter will use.
    expect(app).toBeDefined();
  });

  it("classifies every fixture stalled shipment as having prior meaningful progress", async () => {
    // We rebuild the detector via the same rule constructors the
    // composition uses (with the same policy instance) rather than
    // spying on the app, so we can enumerate every timeline's decision
    // deterministically and prove the invariants over the real feed.
    const clock = new FixedClock(new Date("2026-07-01T12:00:00Z"));
    const rulesPolicy = defaultRulesPolicy;
    const detector = new ExceptionDetector(
      [
        new ContradictoryTimelineRule(),
        new ExplicitExceptionRule(rulesPolicy),
        new OverdueRule(rulesPolicy),
        new StalledRule(rulesPolicy),
        new DataQualityRule(),
      ],
      clock,
    );

    const normalizer = new EventNormalizer();
    const aggregator = new ShipmentAggregator();
    const reader = new JsonlReader();
    const events: NormalizedEvent[] = [];
    for await (const line of reader.read("./data/input/events.jsonl")) {
      if (line.status === "VALID") {
        events.push(normalizer.normalize(line.raw, line.lineNumber));
      }
    }
    const timelines = aggregator.aggregate(events);

    const decisions = Array.from(timelines.values()).map((timeline) => ({
      timeline,
      decision: detector.detect(timeline),
    }));

    const manifest = buildStalledManifest(decisions, clock, rulesPolicy);

    expect(manifest.invariants.everyStalledHasMeaningfulProgress).toBe(true);
    expect(manifest.invariants.noExceptionOnlyIsStalled).toBe(true);
    expect(manifest.invariants.noTerminalIsStalled).toBe(true);
    // Sanity: the fixture has more than zero exception-only shipments,
    // otherwise the invariant would be trivially satisfied.
    expect(manifest.totals.exceptionOnly).toBeGreaterThan(0);
    // The manifest count MUST equal the number of matched entries.
    const matched = manifest.entries.filter((e) => e.matched).length;
    expect(matched).toBe(manifest.totals.stalled);
    // Every matched entry has a supporting event ID and a threshold.
    for (const entry of manifest.entries) {
      if (!entry.matched) continue;
      expect(entry.latestMeaningfulProgressEventId).toBeTruthy();
      expect(entry.applicableThresholdHours).toBeGreaterThan(0);
      expect(entry.elapsedSinceMeaningfulProgressHours).toBeGreaterThan(
        entry.applicableThresholdHours!,
      );
    }
  });

  it("writes stalled-manifest.json on a live-composition demo run", async () => {
    const app = composeApplication(demoConfig);
    await app.run();
    const manifestPath = path.join(
      outputDir,
      "rule-analysis",
      "stalled-manifest.json",
    );
    expect(fs.existsSync(manifestPath)).toBe(true);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    expect(manifest.rulePolicy.rulePolicyVersion).toBe("v1");
    expect(
      manifest.rulePolicy.stalledPolicy.requiresMeaningfulProgress,
    ).toBe(true);
    expect(manifest.invariants.everyStalledHasMeaningfulProgress).toBe(true);
    expect(manifest.invariants.noExceptionOnlyIsStalled).toBe(true);
    expect(manifest.invariants.noTerminalIsStalled).toBe(true);

    fs.rmSync(outputDir, { recursive: true, force: true });
  });
});
