import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";
import { RulesPolicy, defaultRulesPolicy } from "trigger/rules-policy";

/**
 * Rule B. Match when a trusted delivery commitment has passed by the
 * configured grace period. The rule never fires without a resolved
 * commitment: unlike a naive `promised < now` check, date-only values
 * are interpreted as end-of-day in a documented fallback timezone by
 * the normalizer, and that assumption is preserved in the evidence.
 */
export class OverdueRule implements TriggerRule {
  constructor(private readonly policy: RulesPolicy = defaultRulesPolicy) {}

  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null {
    const facts = timeline.facts;
    // NOTE: terminal suppression is applied centrally by
    // ExceptionDetector so the suppression is auditable. This rule's
    // job is to answer "did the commitment elapse?" independently of
    // whether the shipment was later delivered.
    if (facts.isReturned || facts.isCancelled) {
      return null;
    }
    const commitment = facts.latestCommitment;
    if (!commitment) return null;

    const graceMs = this.policy.overdue.gracePeriodHours * 3600 * 1000;
    const dueAt = commitment.resolvedAt.getTime() + graceMs;
    const now = clock.now();
    if (now.getTime() <= dueAt) return null;

    const elapsedHours =
      (now.getTime() - commitment.resolvedAt.getTime()) / 3600 / 1000;

    return {
      ruleCode: "OVERDUE",
      description: `Delivery commitment ${commitment.raw} (${commitment.source}) elapsed by ${elapsedHours.toFixed(1)}h beyond grace`,
      priority: elapsedHours >= 72 ? "IMMEDIATE_REVIEW" : "REVIEW",
      threshold: {
        name: "gracePeriodHours",
        value: this.policy.overdue.gracePeriodHours,
        units: "hours",
      },
      elapsedHours: Number(elapsedHours.toFixed(2)),
      referenceTime: now.toISOString(),
      evidence: {
        commitmentSource: commitment.source,
        commitmentRaw: commitment.raw,
        commitmentResolvedAt: commitment.resolvedAt.toISOString(),
        commitmentDateOnly: commitment.dateOnly,
        timezoneAssumption: commitment.timezoneAssumption,
        gracePeriodHours: this.policy.overdue.gracePeriodHours,
      },
      // Evidence event ids: the events on which we found the commitment.
      evidenceEventIds: timeline.validEvents
        .filter((e) => e.commitment?.raw === commitment.raw)
        .map((e) => e.eventId),
    };
  }
}
