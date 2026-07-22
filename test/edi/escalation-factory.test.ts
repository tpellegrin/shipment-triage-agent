import { describe, it, expect } from "vitest";
import { EscalationFactory } from "edi/escalation-factory";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { FixedControlNumberProvider } from "edi/control-number";

describe("Escalation Factory", () => {
  const factory = new EscalationFactory();
  const controlNumberProvider = new FixedControlNumberProvider(123456789);

  it("should build a valid EDI escalation", () => {
    const timeline = new ShipmentTimeline("SHP-1", "UPSN", []);
    const classification = {
      category: "DAMAGE" as const,
      severity: "HIGH" as const,
      recommendedAction: "VERIFY_WITH_CARRIER" as const,
      shouldEscalateToCarrier: true,
      rationale: "Item is broken",
      evidenceEventIds: ["evt-1"],
      confidence: 1.0,
    };

    const result = factory.buildEscalation(
      "SHP-1",
      "run-1",
      classification,
      timeline,
      controlNumberProvider,
    );

    expect(result.kind).toBe("BUILT");
    if (result.kind === "BUILT") {
      expect(result.edi).toContain("AT7*BE*A3");
      expect(result.edi).toContain(
        "ISA*00*          *00*          *ZZ*AGENT          *ZZ*UPSN           ",
      );
      expect(result.metadata.ediStatus).toBe("BE");
      expect(result.metadata.reasonCode).toBe("A3");
    }
  });

  it("should return UNSUPPORTED for invalid category", () => {
    const timeline = new ShipmentTimeline("SHP-1", "UPSN", []);
    const classification = {
      category: "INVALID" as any,
      severity: "HIGH" as any,
      recommendedAction: "MONITOR" as any,
      shouldEscalateToCarrier: true,
      rationale: "bad",
      evidenceEventIds: ["e1"],
      confidence: 1,
    };

    const result = factory.buildEscalation(
      "SHP-1",
      "run-1",
      classification,
      timeline,
      controlNumberProvider,
    );

    expect(result.kind).toBe("UNSUPPORTED");
  });
});
