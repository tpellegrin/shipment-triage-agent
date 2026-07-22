import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";
import {
  RulesPolicy,
  ShipmentPhase,
  defaultRulesPolicy,
} from "trigger/rules-policy";

/**
 * Rule C. A shipment is stalled only when:
 *   (a) prior meaningful physical progress exists,
 *   (b) no terminal state resolves the shipment,
 *   (c) the elapsed time since the *last* meaningful progress event
 *       exceeds the phase-appropriate threshold,
 *   (d) chronology is sufficient (at least two valid events + a
 *       progress event).
 *
 * A shipment with only exception scans and no progress is NOT stalled;
 * it is an EXPLICIT_EXCEPTION candidate. This is the specific
 * misclassification the redesign fixes.
 */
export class StalledRule implements TriggerRule {
  constructor(private readonly policy: RulesPolicy = defaultRulesPolicy) {}

  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null {
    const facts = timeline.facts;
    // NOTE: terminal suppression is applied centrally by
    // ExceptionDetector, so both the STALLED-would-have-fired match
    // and its suppression remain auditable.
    if (facts.isReturned || facts.isCancelled) return null;
    if (!facts.hasAnyMeaningfulProgress) return null;
    if (!facts.hasSufficientChronology) return null;

    const progress = facts.latestMeaningfulProgress!;
    const phase: ShipmentPhase = progress.phase;
    const threshold = this.thresholdForPhase(phase);
    if (threshold === null) return null;

    const now = clock.now();
    const elapsedMs = now.getTime() - progress.timestamp.getTime();
    const elapsedHours = elapsedMs / 3600 / 1000;
    if (elapsedHours <= threshold.value) return null;

    return {
      ruleCode: "STALLED",
      description: `No meaningful progress for ${elapsedHours.toFixed(1)}h from phase ${phase} (threshold ${threshold.value}h)`,
      priority:
        elapsedHours >= threshold.value * 2 ? "IMMEDIATE_REVIEW" : "REVIEW",
      threshold,
      elapsedHours: Number(elapsedHours.toFixed(2)),
      referenceTime: now.toISOString(),
      evidence: {
        phase,
        latestProgressEventId: progress.eventId,
        latestProgressStatus: progress.rawStatus,
        latestProgressTime: progress.timestamp.toISOString(),
        latestProgressLocation: progress.location,
        meaningfulProgressCount: facts.meaningfulProgressCount,
      },
      evidenceEventIds: [progress.eventId],
    };
  }

  private thresholdForPhase(
    phase: ShipmentPhase,
  ): { name: string; value: number; units: string } | null {
    switch (phase) {
      case "IN_POSSESSION":
      case "IN_TRANSIT":
      case "AT_FACILITY":
        return {
          name: "inTransitHours",
          value: this.policy.stall.inTransitHours,
          units: "hours",
        };
      case "OUT_FOR_DELIVERY":
        return {
          name: "outForDeliveryHours",
          value: this.policy.stall.outForDeliveryHours,
          units: "hours",
        };
      // The stall rule does not itself judge PRE_TRANSIT / UNKNOWN /
      // terminal phases. Pickup aging is intentionally a separate,
      // future-enabled rule (see RulesPolicy.stall.pickupAgingHours).
      default:
        return null;
    }
  }
}
