import { describe, expect, it } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { JsonlReader } from "ingestion/jsonl-reader";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";

/**
 * Regression suite that pins the dataset-specific hypotheses from the
 * redesign brief. If any of these numbers drift, either the feed
 * changed or a rule regressed - either way an operator must review.
 */
describe("Feed hypotheses (fixture data/input/events.jsonl)", async () => {
  const inputPath = path.resolve("./data/input/events.jsonl");
  if (!fs.existsSync(inputPath)) return;

  const reader = new JsonlReader();
  const normalizer = new EventNormalizer();
  const aggregator = new ShipmentAggregator();
  const parsed = [];
  for await (const p of reader.read(inputPath)) parsed.push(p);
  const validRaw = parsed.filter((p) => p.status === "VALID");
  const normalized = validRaw.map((p: any) =>
    normalizer.normalize(p.raw, p.lineNumber),
  );
  const timelines = aggregator.aggregate(normalized);

  it("feed contains 260 records and 125 unique shipments across 3 carriers", () => {
    expect(parsed.length).toBe(260);
    expect(timelines.size).toBe(125);
    const carriers = new Set<string>();
    for (const [, t] of timelines) carriers.add(t.carrier);
    expect([...carriers].sort()).toEqual(["ESTE", "FXFE", "UPSN"]);
  });

  it("41 shipments delivered / 84 never delivered / 5 delivered-then-nonterminal", () => {
    let delivered = 0;
    let never = 0;
    let deliveredThenNonTerminal = 0;
    for (const [, t] of timelines) {
      const f = t.facts;
      if (f.isDelivered) delivered++;
      else never++;
      if (f.hasDeliveredThenNonTerminal) deliveredThenNonTerminal++;
    }
    expect(delivered).toBe(41);
    expect(never).toBe(84);
    expect(deliveredThenNonTerminal).toBe(5);
  });

  it("of the 84 never-delivered: 70 have prior meaningful progress, 14 do not", () => {
    let withProgress = 0;
    let without = 0;
    for (const [, t] of timelines) {
      const f = t.facts;
      if (f.isDelivered) continue;
      if (f.hasAnyMeaningfulProgress) withProgress++;
      else without++;
    }
    expect(withProgress).toBe(70);
    expect(without).toBe(14);
  });

  it("no shipment with an exception-only history is classified as STALLED", () => {
    const clock = new FixedClock(new Date("2026-07-22T12:00:00Z"));
    const detector = new ExceptionDetector(
      [
        new ContradictoryTimelineRule(),
        new ExplicitExceptionRule(),
        new OverdueRule(),
        new StalledRule(),
        new DataQualityRule(),
      ],
      clock,
    );
    for (const [, t] of timelines) {
      const f = t.facts;
      if (f.isDelivered || f.hasAnyMeaningfulProgress) continue;
      const d = detector.detect(t);
      const codes = d.reasons.map((r) => r.ruleCode);
      expect(
        codes,
        `shipment ${t.shipmentId} incorrectly classified STALLED`,
      ).not.toContain("STALLED");
    }
  });
});
