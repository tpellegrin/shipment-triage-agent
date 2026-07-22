import { describe, it, expect } from "vitest";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { FixedClock } from "shared/clock";
import { NormalizedEvent } from "domain/normalized-event";
import { ShipmentTimeline } from "domain/shipment-timeline";

describe("Exception Detection", () => {
  const clock = new FixedClock(new Date("2026-07-01T12:00:00Z"));
  const rules = [
    new ExplicitExceptionRule(),
    new OverdueRule(),
    new StalledRule(),
    new ContradictoryTimelineRule(),
  ];
  const detector = new ExceptionDetector(rules, clock);

  const createEvent = (data: Partial<NormalizedEvent>): NormalizedEvent => {
    const base = {
      eventId: Math.random().toString(),
      shipmentId: "S1",
      carrier: "UPSN",
      sourceLine: 1,
      rawEvent: {},
      warnings: [],
      ...data,
    };

    if (base.kind === "UNPARSEABLE") {
      return base as NormalizedEvent;
    }

    return {
      kind: "VALID",
      canonicalStatus: "IN_TRANSIT",
      rawStatus: "In Transit",
      timestamp: new Date("2026-06-30T12:00:00Z"),
      ...base,
    } as NormalizedEvent;
  };

  const createTimeline = (events: NormalizedEvent[]): ShipmentTimeline => {
    return new ShipmentTimeline("S1", events[0]?.carrier || "UPSN", events);
  };

  it("should flag explicit exceptions", () => {
    const timeline = createTimeline([
      createEvent({ canonicalStatus: "EXCEPTION", rawStatus: "DAMAGED" }),
    ]);
    const decision = detector.detect(timeline);
    expect(decision.triggerOutcome).toBe("CANDIDATE");
    expect(decision.reasons[0].ruleCode).toBe("EXPLICIT_EXCEPTION");
  });

  it("should flag overdue shipments", () => {
    const timeline = createTimeline([
      createEvent({
        timestamp: new Date("2026-06-25T12:00:00Z"),
        rawEvent: { promisedDeliveryDate: "2026-06-26" },
      }),
    ]);
    const decision = detector.detect(timeline);
    expect(decision.triggerOutcome).toBe("CANDIDATE");
    expect(decision.reasons[0].ruleCode).toBe("OVERDUE");
  });

  it("should flag stalled shipments", () => {
    const timeline = createTimeline([
      createEvent({
        canonicalStatus: "PICKED_UP",
        timestamp: new Date("2026-06-20T12:00:00Z"),
      }),
    ]);
    const decision = detector.detect(timeline);
    expect(decision.triggerOutcome).toBe("CANDIDATE");
    expect(decision.reasons[0].ruleCode).toBe("STALLED");
  });

  it("should flag contradictory transitions", () => {
    const timeline = createTimeline([
      createEvent({
        canonicalStatus: "DELIVERED",
        timestamp: new Date("2026-06-28T12:00:00Z"),
      }),
      createEvent({
        canonicalStatus: "IN_TRANSIT",
        timestamp: new Date("2026-06-29T12:00:00Z"),
      }),
    ]);
    const decision = detector.detect(timeline);
    expect(decision.triggerOutcome).toBe("CANDIDATE");
    expect(decision.reasons[0].ruleCode).toBe("CONTRADICTORY_TRANSITION");
  });

  it("should ignore normal shipments", () => {
    const timeline = createTimeline([
      createEvent({
        canonicalStatus: "IN_TRANSIT",
        timestamp: new Date("2026-07-01T10:00:00Z"),
      }),
    ]);
    const decision = detector.detect(timeline);
    expect(decision.triggerOutcome).toBe("IGNORE");
  });
});
