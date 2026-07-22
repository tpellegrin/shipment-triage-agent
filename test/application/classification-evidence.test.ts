import { describe, it, expect } from "vitest";
import { buildClassificationEvidence } from "application/classification-evidence";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateDecision } from "domain/trigger-decision";
import { TrustAssessment } from "domain/trust";
import { EnrichmentResult } from "domain/enrichment";

describe("Classification Evidence Mapper", () => {
  it("should build correct evidence DTO from domain objects", () => {
    const timeline = new ShipmentTimeline("SHP-1", "UPSN", [
      {
        kind: "VALID",
        eventId: "evt-1",
        shipmentId: "SHP-1",
        carrier: "UPSN",
        canonicalStatus: "IN_TRANSIT",
        phase: "IN_TRANSIT",
        operationalCondition: "NORMAL",
        rawStatus: "In Transit",
        timestamp: new Date("2026-06-30T12:00:00Z"),
        sourceLine: 1,
        rawEvent: {},
        warnings: [],
      },
    ]);

    const triggerDecision: CandidateDecision = {
      triggerOutcome: "CANDIDATE",
      reasons: [
        {
          ruleCode: "TEST",
          description: "test reason",
          evidence: {},
          evidenceEventIds: ["evt-1"],
        },
      ],
    };

    const trust: TrustAssessment = {
      kind: "TRUSTED",
      warnings: [],
    };

    const enrichment: EnrichmentResult = {
      kind: "TRUSTED",
      data: {
        shipmentId: "SHP-1",
        scac: "UPSN",
        currentStatus: "IN_TRANSIT",
        lastEventTime: "2026-06-30T13:00:00Z",
      },
      attempts: [],
    };

    const asOf = new Date("2026-07-01T12:00:00Z");

    const result = buildClassificationEvidence(
      timeline,
      triggerDecision,
      trust,
      enrichment,
      asOf,
    );

    expect(result.shipment.shipmentId).toBe("SHP-1");
    expect(result.shipment.events).toHaveLength(1);
    expect(result.shipment.events[0].eventId).toBe("evt-1");
    expect(result.shipment.triggerReasons[0].ruleCode).toBe("TEST");
    expect(result.shipment.trackingDetail).toBeDefined();
    expect(result.context.asOf).toBe(asOf.toISOString());
  });

  it("should exclude tracking detail when untrusted", () => {
    const timeline = new ShipmentTimeline("SHP-1", "UPSN", []);
    const triggerDecision: CandidateDecision = {
      triggerOutcome: "IGNORE",
      reasons: [],
    };
    const trust: TrustAssessment = {
      kind: "UNTRUSTED",
      reason: "stale",
      warnings: ["stale"],
    };
    const enrichment: EnrichmentResult = {
      kind: "TRUSTED",
      data: {} as any,
      attempts: [],
    };

    const result = buildClassificationEvidence(
      timeline,
      triggerDecision,
      trust,
      enrichment,
      new Date(),
    );

    expect(result.shipment.trackingDetail).toBeUndefined();
  });
});
