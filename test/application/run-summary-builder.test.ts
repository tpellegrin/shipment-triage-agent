import { describe, it, expect } from "vitest";
import { buildRunSummary } from "application/run-summary-builder";
import { ShipmentOutcome } from "domain/outcome";

function outcome(finalDisposition: any): ShipmentOutcome {
  return {
    shipmentId: "SHP-1",
    timeline: { shipmentId: "SHP-1", carrier: "UPS", events: [] } as any,
    trust: { kind: "TRUSTED", warnings: [] } as any,
    finalDisposition,
  };
}

describe("buildRunSummary", () => {
  it("computes candidatesRemaining from detected minus started", () => {
    const summary = buildRunSummary(
      "run-1",
      {
        linesRead: 0,
        validEvents: 0,
        invalidLines: 0,
        totalShipments: 5,
        candidatesDetected: 89,
        candidatesStarted: 29,
        candidatesByRule: { OVERDUE: 60, STALLED: 40 },
      },
      [
        outcome("CARRIER_ESCALATION"),
        outcome("HUMAN_REVIEW"),
        outcome("MONITOR"),
      ],
      Date.now(),
      "INTERRUPTED",
    );

    expect(summary.status).toBe("INTERRUPTED");
    expect(summary.counts.candidatesDetected).toBe(89);
    expect(summary.counts.candidatesStarted).toBe(29);
    expect(summary.counts.candidatesCompleted).toBe(3);
    expect(summary.counts.candidatesRemaining).toBe(60);
    // Legacy alias preserved for callers that read `candidates`.
    expect(summary.counts.candidates).toBe(3);
    expect(summary.counts.candidatesByRuleAreOverlapping).toBe(true);
    expect(summary.counts.escalations).toBe(1);
    expect(summary.counts.humanReviews).toBe(1);
    expect(summary.counts.monitored).toBe(1);
  });

  it("reconciles when a run completes fully", () => {
    const summary = buildRunSummary(
      "run-2",
      {
        linesRead: 0,
        validEvents: 0,
        invalidLines: 0,
        totalShipments: 3,
        candidatesDetected: 3,
        candidatesStarted: 3,
        candidatesByRule: {},
      },
      [outcome("MONITOR"), outcome("MONITOR"), outcome("MONITOR")],
      Date.now(),
      "COMPLETED",
    );
    expect(summary.counts.candidatesRemaining).toBe(0);
    expect(summary.counts.candidatesCompleted).toBe(3);
  });
});
