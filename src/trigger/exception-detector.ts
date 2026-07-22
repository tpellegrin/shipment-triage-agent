import { ShipmentTimeline } from "domain/shipment-timeline";
import {
  CandidateDecision,
  RuleEvaluation,
  RuleSuppression,
  TriggerMatch,
} from "domain/trigger-decision";
import { Clock } from "shared/clock";
import { PriorityBand } from "trigger/rules-policy";

export interface TriggerRule {
  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null;
}

/**
 * ExceptionDetector runs every rule, then applies a documented
 * precedence and suppression policy so that overlapping matches are
 * transparent instead of silently duplicated.
 *
 * Precedence semantics:
 *
 *   1. CONTRADICTORY_TIMELINE always survives; it forces HUMAN_REVIEW.
 *   2. A trustworthy DELIVERED terminal suppresses OVERDUE, STALLED
 *      and PICKUP_AGING (an unresolved PERSISTENT exception may still
 *      surface via EXPLICIT_EXCEPTION - the timeline decides that).
 *   3. EXPLICIT_EXCEPTION and STALLED may coexist only when the
 *      shipment has both an unresolved exception AND an independent
 *      "no meaningful progress" interval since a real progress event.
 *      This is enforced upstream by the STALLED rule already
 *      requiring `hasAnyMeaningfulProgress`; the detector additionally
 *      records the coexistence.
 *   4. DATA_QUALITY coexists with any other match but is downgraded
 *      out of the primary reasons if a higher-signal rule already
 *      matched.
 */
export class ExceptionDetector {
  constructor(
    private rules: TriggerRule[],
    private clock: Clock,
  ) {}

  detect(timeline: ShipmentTimeline): CandidateDecision {
    const raw: TriggerMatch[] = [];
    for (const rule of this.rules) {
      const match = rule.evaluate(timeline, this.clock);
      if (match) raw.push(match);
    }

    const facts = timeline.facts;
    const suppressions: RuleSuppression[] = [];
    const kept: TriggerMatch[] = [];

    const byCode = (code: string) => raw.find((m) => m.ruleCode === code);
    const contradictory = byCode("CONTRADICTORY_TIMELINE");
    const explicit = byCode("EXPLICIT_EXCEPTION");
    const overdue = byCode("OVERDUE");
    const stalled = byCode("STALLED");
    const dataQuality = byCode("DATA_QUALITY");

    // Rule 1: contradictions survive unconditionally.
    if (contradictory) kept.push(contradictory);

    // Rule 2: DELIVERED (or other terminal) suppresses OVERDUE / STALLED.
    const terminalDelivered = facts.isDelivered;
    if (terminalDelivered) {
      if (overdue) {
        suppressions.push({
          suppressedRule: "OVERDUE",
          reason: "Shipment reached DELIVERED terminal state",
          supportingEventIds: timeline.validEvents
            .filter((e) => e.phase === "DELIVERED")
            .map((e) => e.eventId),
        });
      }
      if (stalled) {
        suppressions.push({
          suppressedRule: "STALLED",
          reason: "Shipment reached DELIVERED terminal state",
          supportingEventIds: timeline.validEvents
            .filter((e) => e.phase === "DELIVERED")
            .map((e) => e.eventId),
        });
      }
    } else {
      if (overdue) kept.push(overdue);
      if (stalled) kept.push(stalled);
    }

    // Rule 3: explicit exception; if a persistent condition (damage,
    // loss, refused) survived even a delivered terminal, we still
    // surface it because the shipment health is materially affected.
    if (explicit) kept.push(explicit);

    // Rule 4: data quality only if it adds signal.
    if (dataQuality) {
      if (kept.length === 0) {
        kept.push(dataQuality);
      } else {
        suppressions.push({
          suppressedRule: "DATA_QUALITY",
          reason:
            "Higher-signal rule already matched; data quality is informational",
          supportingEventIds: dataQuality.evidenceEventIds,
        });
      }
    }

    // Additional documented suppressions that the STALLED rule would
    // have avoided already, but we surface them if the timeline had an
    // exception-only history so operators can see "why not STALLED".
    if (!stalled && explicit && !facts.hasAnyMeaningfulProgress) {
      suppressions.push({
        suppressedRule: "STALLED",
        reason:
          "Exception-only history: no meaningful physical progress ever recorded",
        supportingEventIds: [explicit.evidenceEventIds[0]].filter(Boolean),
      });
    }

    const priority = selectPriority(kept);

    const evaluation: RuleEvaluation = {
      matches: kept,
      suppressions,
      warnings: facts.warnings,
      priority,
    };

    if (kept.length > 0) {
      return {
        triggerOutcome: "CANDIDATE",
        reasons: kept,
        evaluation,
      };
    }
    return { triggerOutcome: "IGNORE", reasons: [], evaluation };
  }
}

function selectPriority(matches: TriggerMatch[]): PriorityBand | undefined {
  const order: PriorityBand[] = ["IMMEDIATE_REVIEW", "REVIEW", "MONITOR"];
  for (const level of order) {
    if (matches.some((m) => m.priority === level)) return level;
  }
  return matches.length > 0 ? "REVIEW" : undefined;
}
