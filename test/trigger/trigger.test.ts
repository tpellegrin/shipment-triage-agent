import { describe, it, expect } from "vitest";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";
import {
  CanonicalStatus,
  DeliveryCommitment,
  NormalizedEvent,
} from "domain/normalized-event";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { OperationalCondition, ShipmentPhase } from "trigger/rules-policy";

describe("Exception Detection", () => {
  const clock = new FixedClock(new Date("2026-07-01T12:00:00Z"));
  const detector = new ExceptionDetector(
    [
      new ExplicitExceptionRule(),
      new OverdueRule(),
      new StalledRule(),
      new ContradictoryTimelineRule(),
      new DataQualityRule(),
    ],
    clock,
  );

  /**
   * Test-only builder for a canonical VALID event. Requires the caller
   * to pass `phase` and `operationalCondition` so tests always reflect
   * the same shape as production data - no silent defaults that hide
   * a real model regression.
   */
  const evt = (over: {
    canonicalStatus?: Exclude<CanonicalStatus, "UNPARSEABLE">;
    phase: ShipmentPhase;
    condition?: OperationalCondition;
    ts: string;
    id?: string;
    rawStatus?: string;
    commitment?: DeliveryCommitment;
  }): NormalizedEvent => ({
    kind: "VALID",
    eventId: over.id ?? Math.random().toString(),
    shipmentId: "S1",
    carrier: "UPSN",
    canonicalStatus: over.canonicalStatus ?? "IN_TRANSIT",
    phase: over.phase,
    operationalCondition: over.condition ?? "NORMAL",
    rawStatus: over.rawStatus ?? "In Transit",
    timestamp: new Date(over.ts),
    sourceLine: 1,
    rawEvent: {},
    warnings: [],
    commitment: over.commitment,
  });

  const timelineOf = (events: NormalizedEvent[]) =>
    new ShipmentTimeline("S1", "UPSN", events);

  it("flags an unresolved explicit exception on the latest event", () => {
    const t = timelineOf([
      evt({
        phase: "IN_TRANSIT",
        canonicalStatus: "EXCEPTION",
        condition: "DAMAGED",
        rawStatus: "Damaged in transit",
        ts: "2026-06-30T10:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.triggerOutcome).toBe("CANDIDATE");
    expect(d.reasons.map((r) => r.ruleCode)).toContain("EXPLICIT_EXCEPTION");
    // Damage is PERSISTENT and IMMEDIATE_REVIEW.
    expect(d.evaluation?.priority).toBe("IMMEDIATE_REVIEW");
  });

  it("suppresses STALLED for an exception-only history with no meaningful progress", () => {
    const t = timelineOf([
      evt({
        phase: "IN_TRANSIT",
        canonicalStatus: "EXCEPTION",
        condition: "WEATHER_DELAY",
        ts: "2026-06-20T12:00:00Z",
      }),
      evt({
        phase: "IN_TRANSIT",
        canonicalStatus: "EXCEPTION",
        condition: "WEATHER_DELAY",
        ts: "2026-06-21T12:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).toEqual(["EXPLICIT_EXCEPTION"]);
    expect(
      d.evaluation?.suppressions.some((s) => s.suppressedRule === "STALLED"),
    ).toBe(true);
  });

  it("flags OVERDUE when a promised date has elapsed beyond grace", () => {
    const t = timelineOf([
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-06-25T12:00:00Z",
        commitment: {
          source: "PROMISED",
          raw: "2026-06-26",
          resolvedAt: new Date("2026-06-27T05:59:59Z"),
          dateOnly: true,
          timezoneAssumption: "US/Central (fallback)",
        },
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).toContain("OVERDUE");
    const overdue = d.reasons.find((r) => r.ruleCode === "OVERDUE")!;
    expect(overdue.evidence.commitmentDateOnly).toBe(true);
    expect(overdue.evidence.timezoneAssumption).toContain("Central");
  });

  it("suppresses OVERDUE when the shipment reached DELIVERED", () => {
    const t = timelineOf([
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-06-24T12:00:00Z",
        commitment: {
          source: "PROMISED",
          raw: "2026-06-26",
          resolvedAt: new Date("2026-06-27T05:59:59Z"),
          dateOnly: true,
          timezoneAssumption: "US/Central (fallback)",
        },
      }),
      evt({
        phase: "DELIVERED",
        canonicalStatus: "DELIVERED",
        ts: "2026-06-28T12:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).not.toContain("OVERDUE");
    expect(
      d.evaluation?.suppressions.some((s) => s.suppressedRule === "OVERDUE"),
    ).toBe(true);
  });

  it("flags STALLED only after prior meaningful progress and past threshold", () => {
    const t = timelineOf([
      evt({
        phase: "IN_POSSESSION",
        canonicalStatus: "PICKED_UP",
        ts: "2026-06-22T12:00:00Z",
      }),
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-06-23T12:00:00Z",
        rawStatus: "In transit",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).toContain("STALLED");
    const stalled = d.reasons.find((r) => r.ruleCode === "STALLED")!;
    expect(stalled.threshold?.name).toBe("inTransitHours");
    expect(stalled.threshold?.value).toBe(72);
    expect(stalled.elapsedHours).toBeGreaterThan(72);
  });

  it("does NOT flag STALLED before the in-transit threshold", () => {
    const t = timelineOf([
      evt({
        phase: "IN_POSSESSION",
        canonicalStatus: "PICKED_UP",
        ts: "2026-06-30T09:00:00Z",
      }),
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-06-30T10:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).not.toContain("STALLED");
  });

  it("flags CONTRADICTORY_TIMELINE for delivered-then-nonterminal", () => {
    const t = timelineOf([
      evt({
        phase: "DELIVERED",
        canonicalStatus: "DELIVERED",
        ts: "2026-06-28T12:00:00Z",
      }),
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-06-29T12:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.reasons.map((r) => r.ruleCode)).toContain(
      "CONTRADICTORY_TIMELINE",
    );
    expect(d.evaluation?.priority).toBe("IMMEDIATE_REVIEW");
  });

  it("ignores healthy in-transit shipments below all thresholds", () => {
    const t = timelineOf([
      evt({
        phase: "IN_POSSESSION",
        canonicalStatus: "PICKED_UP",
        ts: "2026-07-01T09:00:00Z",
      }),
      evt({
        phase: "IN_TRANSIT",
        ts: "2026-07-01T10:00:00Z",
      }),
    ]);
    const d = detector.detect(t);
    expect(d.triggerOutcome).toBe("IGNORE");
  });
});
