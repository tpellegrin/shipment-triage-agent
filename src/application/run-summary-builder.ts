import { ShipmentOutcome } from "domain/outcome";
import { RunSummary } from "./run-repository";

export function buildRunSummary(
  runId: string,
  counts: {
    linesRead: number;
    validEvents: number;
    invalidLines: number;
    totalShipments: number;
    candidatesByRule: Record<string, number>;
  },
  results: ShipmentOutcome[],
  startTime: number,
  status: "COMPLETED" | "INTERRUPTED" | "FAILED" = "COMPLETED",
): RunSummary {
  return {
    runId,
    timestamp: new Date().toISOString(),
    status,
    totalDuration: Date.now() - startTime,
    counts: {
      ...counts,
      candidates: results.length,
      escalations: results.filter(
        (r) => r.finalDisposition === "CARRIER_ESCALATION",
      ).length,
      humanReviews: results.filter((r) => r.finalDisposition === "HUMAN_REVIEW")
        .length,
      monitored: results.filter((r) => r.finalDisposition === "MONITOR").length,
    },
  };
}
