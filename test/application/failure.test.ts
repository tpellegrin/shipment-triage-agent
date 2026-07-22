import { describe, it, expect, vi } from "vitest";
import { FixedClock } from "shared/clock";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateProcessor } from "application/candidate-processor";

describe("Application Failure Handling", () => {
  it("should set HUMAN_REVIEW and UNEXPECTED code when tracking client throws", async () => {
    const clock = new FixedClock(new Date());
    const mockTrackingClient = {
      enrich: vi.fn().mockImplementation(() => {
        throw new Error("Simulated crash");
      }),
    };

    const processor = new CandidateProcessor({
      trackingClient: mockTrackingClient as any,
      safeClassifier: {} as any,
      trustPolicy: {} as any,
      escalationFactory: {} as any,
      controlNumberProvider: {} as any,
      clock,
      runId: "test-run",
    });

    const timeline = new ShipmentTimeline("SHP-1", "UPSN", []);
    const triggerDecision = {
      triggerOutcome: "CANDIDATE" as const,
      reasons: [],
    };

    const result = await processor.process(timeline, triggerDecision);

    expect(result.finalDisposition).toBe("HUMAN_REVIEW");
    expect(result.failure?.code).toBe("UNEXPECTED");
    expect(result.failure?.message).toBe("Simulated crash");
  });
});
