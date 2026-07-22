import { describe, it, expect } from "vitest";
import { GeminiClassifier } from "ai/providers/gemini";
import { PolicyValidator } from "ai/policy-validator";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { ClassificationResult } from "domain/classification";

describe("AI Safety & Trust Boundaries", () => {
  const validator = new PolicyValidator();

  const createTimeline = (events: any[]): ShipmentTimeline => {
    return new ShipmentTimeline("S1", "UPSN", events);
  };

  it("should detect invalid evidence IDs in classification", () => {
    const timeline = createTimeline([
      {
        eventId: "evt-1",
        timestamp: new Date(),
        canonicalStatus: "IN_TRANSIT",
        rawStatus: "In Transit",
        sourceLine: 1,
      },
    ]);

    const classification: ClassificationResult = {
      category: "DELAY",
      severity: "MEDIUM",
      recommendedAction: "MONITOR",
      shouldEscalateToCarrier: false,
      rationale: "Delayed",
      evidenceEventIds: ["non-existent-id"],
      confidence: 0.9,
    };

    const violations = validator.validate(classification, timeline);
    expect(violations.some((v) => v.code === "INVALID_EVIDENCE_ID")).toBe(true);
  });

  it("should prevent escalation for LOW severity exceptions", () => {
    const timeline = createTimeline([
      {
        eventId: "evt-1",
        timestamp: new Date(),
        canonicalStatus: "IN_TRANSIT",
        rawStatus: "In Transit",
        sourceLine: 1,
      },
    ]);

    const classification: ClassificationResult = {
      category: "DELAY",
      severity: "LOW",
      recommendedAction: "MONITOR",
      shouldEscalateToCarrier: true, // Violation: Escalating LOW severity
      rationale: "Delayed",
      evidenceEventIds: ["evt-1"],
      confidence: 0.9,
    };

    const violations = validator.validate(classification, timeline);
    expect(violations.some((v) => v.code === "UNSAFE_ESCALATION")).toBe(true);
  });
});
