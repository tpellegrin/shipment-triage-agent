import { describe, it, expect } from "vitest";
import { FakeClassifier } from "ai/classifier";
import { PolicyValidator } from "ai/policy-validator";
import { ClassificationInput } from "domain/classification";

describe("AI Classification & Policy", () => {
  const classifier = new FakeClassifier();
  const validator = new PolicyValidator();

  const mockInput: ClassificationInput = {
    shipment: {
      shipmentId: "S1",
      carrier: "UPSN",
      events: [
        {
          eventId: "e1",
          timestamp: "2026-06-30T12:00:00Z",
          status: "In Transit",
        },
        {
          eventId: "e2",
          timestamp: "2026-06-30T13:00:00Z",
          status: "Exception",
        },
      ],
      triggerReasons: [
        { ruleCode: "EXPLICIT_EXCEPTION", description: "Damaged" },
      ],
      enrichmentStatus: "TRUSTED",
    },
    context: { asOf: "2026-07-01T12:00:00Z" },
  };

  it("should classify and validate successfully", async () => {
    const result = await classifier.classify(mockInput);
    const violations = validator.validate(result, {
      shipmentId: "S1",
      validEvents: [{ eventId: "e1" }, { eventId: "e2" }] as any,
    } as any);
    expect(violations.length).toBe(0);
    expect(result.category).toBe("DELIVERY_EXCEPTION");
  });

  it("should detect invalid evidence IDs", async () => {
    const result = await classifier.classify(mockInput);
    result.evidenceEventIds = ["invalid-id"];

    const violations = validator.validate(result, {
      shipmentId: "S1",
      validEvents: [{ eventId: "e1" }, { eventId: "e2" }] as any,
    } as any);
    expect(violations.some((v) => v.code === "INVALID_EVIDENCE_ID")).toBe(true);
  });
});
