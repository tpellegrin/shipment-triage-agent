import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";
import {
  RulesPolicy,
  defaultRulesPolicy,
  exceptionCategoryCatalogue,
} from "trigger/rules-policy";

/**
 * Rule A. Match when the latest unresolved carrier evidence reports a
 * meaningful operational exception. Resolution semantics (transient vs
 * persistent) are enforced upstream by ShipmentTimeline; this rule
 * simply reports the current unresolved condition together with the
 * category-driven priority band.
 */
export class ExplicitExceptionRule implements TriggerRule {
  constructor(private readonly policy: RulesPolicy = defaultRulesPolicy) {}

  evaluate(timeline: ShipmentTimeline, _clock: Clock): TriggerMatch | null {
    const facts = timeline.facts;
    const open = facts.latestUnresolvedException;
    if (!open) return null;

    const definition = exceptionCategoryCatalogue[open.condition];

    return {
      ruleCode: "EXPLICIT_EXCEPTION",
      description: `Carrier reports unresolved condition: ${open.condition} (${open.event.rawStatus})`,
      priority: definition.priority,
      evidence: {
        condition: open.condition,
        resolution: open.resolution,
        rawStatus: open.event.rawStatus,
        rawReason: open.event.rawReason,
        eventTime: open.event.timestamp.toISOString(),
        phase: open.event.phase,
        location: open.event.location,
        ediHint: definition.ediHint,
      },
      evidenceEventIds: [open.event.eventId],
    };
  }
}
