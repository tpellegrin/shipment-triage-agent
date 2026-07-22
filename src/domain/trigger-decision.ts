import type { PriorityBand, RuleCode } from "trigger/rules-policy";
import type { TimelineWarning } from "./shipment-timeline";

/**
 * Structured evidence produced by a trigger rule. Consumers rely on
 * `ruleCode`, `description`, and `evidence`; the new fields are
 * additive and optional so the classifier prompt, EDI mapper, and
 * regression tests continue to work unchanged.
 */
export interface TriggerMatch {
  ruleCode: RuleCode | string;
  description: string;
  evidence: Record<string, any>;
  evidenceEventIds: string[];
  /** Deterministic priority indicator for downstream disposition. */
  priority?: PriorityBand;
  /**
   * Threshold used by rules that reason about elapsed time. Kept
   * outside `evidence` so tests and reports can read it without
   * spelunking a `Record<string, any>`.
   */
  threshold?: { name: string; value: number; units: string };
  elapsedHours?: number;
  referenceTime?: string;
}

/**
 * A rule that decided *not* to match, plus the reason. The engine
 * records suppressions so operators can audit why a shipment did not
 * receive an escalation they might have expected (e.g. STALLED
 * suppressed by DELIVERED).
 */
export interface RuleSuppression {
  suppressedRule: RuleCode | string;
  reason: string;
  supportingEventIds: string[];
}

export interface RuleEvaluation {
  matches: TriggerMatch[];
  suppressions: RuleSuppression[];
  warnings: TimelineWarning[];
  priority?: PriorityBand;
}

export type CandidateDecision =
  | {
      triggerOutcome: "IGNORE";
      reasons: [];
      evaluation?: RuleEvaluation;
    }
  | {
      triggerOutcome: "CANDIDATE";
      reasons: TriggerMatch[];
      evaluation?: RuleEvaluation;
    };
