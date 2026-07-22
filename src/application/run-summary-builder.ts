import { ShipmentOutcome } from "domain/outcome";
import { RunSummary } from "./run-repository";
import {
  RulePolicyDescription,
  describeRulePolicy,
} from "trigger/rules-policy";

export interface RunSummaryCounts {
  linesRead: number;
  validEvents: number;
  invalidLines: number;
  totalShipments: number;
  /** Total candidates the triggers identified. */
  candidatesDetected: number;
  /** Candidates that actually reached the processor. */
  candidatesStarted: number;
  candidatesByRule: Record<string, number>;
}

export function buildRunSummary(
  runId: string,
  counts: RunSummaryCounts,
  results: ShipmentOutcome[],
  startTime: number,
  status: "COMPLETED" | "INTERRUPTED" | "FAILED" = "COMPLETED",
  rulePolicy?: RulePolicyDescription,
): RunSummary {
  const candidatesCompleted = results.length;
  const candidatesRemaining = Math.max(
    counts.candidatesDetected - counts.candidatesStarted,
    0,
  );
  return {
    runId,
    timestamp: new Date().toISOString(),
    status,
    totalDuration: Date.now() - startTime,
    rulePolicy: rulePolicy ?? describeRulePolicy(),
    counts: {
      linesRead: counts.linesRead,
      validEvents: counts.validEvents,
      invalidLines: counts.invalidLines,
      totalShipments: counts.totalShipments,
      candidatesDetected: counts.candidatesDetected,
      candidatesStarted: counts.candidatesStarted,
      candidatesCompleted,
      candidatesRemaining,
      candidates: candidatesCompleted,
      escalations: results.filter(
        (r) => r.finalDisposition === "CARRIER_ESCALATION",
      ).length,
      humanReviews: results.filter((r) => r.finalDisposition === "HUMAN_REVIEW")
        .length,
      monitored: results.filter((r) => r.finalDisposition === "MONITOR").length,
      candidatesByRule: counts.candidatesByRule,
      candidatesByRuleAreOverlapping: true,
    },
  };
}
