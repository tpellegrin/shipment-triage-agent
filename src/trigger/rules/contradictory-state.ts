import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

/**
 * Rule F. Detect meaningful chronological contradictions:
 *
 *   - Multiple incompatible terminal states on the same shipment
 *     (DELIVERED and RETURNED, DELIVERED and CANCELLED, ...).
 *   - DELIVERED followed by a strictly later non-terminal event
 *     (ordinary in-transit scan or OUT_FOR_DELIVERY refresh).
 *
 * The rule intentionally does NOT flag:
 *   - Duplicate DELIVERED scans.
 *   - Ordinary arrival/departure sequences.
 *   - Events that only *appear* out of order in the file: chronology
 *     is derived from normalized timestamps, not from source-line
 *     order.
 *
 * When the rule fires, the disposition layer forces HUMAN_REVIEW and
 * automatic carrier escalation is suppressed. All evidence event ids
 * are preserved for the operator to audit.
 */
export class ContradictoryTimelineRule implements TriggerRule {
  evaluate(timeline: ShipmentTimeline, _clock: Clock): TriggerMatch | null {
    const facts = timeline.facts;
    const events = timeline.validEvents;
    if (events.length < 2) return null;

    if (facts.hasContradictoryTerminal) {
      const terminalEvents = events.filter((e) =>
        ["DELIVERED", "RETURNED", "CANCELLED"].includes(e.phase),
      );
      return {
        ruleCode: "CONTRADICTORY_TIMELINE",
        description: "Shipment has multiple conflicting terminal states",
        priority: "IMMEDIATE_REVIEW",
        evidence: {
          contradictionKind: "MULTIPLE_TERMINAL_STATES",
          terminalPhases: terminalEvents.map((e) => e.phase),
          terminalTimes: terminalEvents.map((e) => e.timestamp.toISOString()),
        },
        evidenceEventIds: terminalEvents.map((e) => e.eventId),
      };
    }

    if (facts.hasDeliveredThenNonTerminal) {
      const deliveredEvent = events.find((e) => e.phase === "DELIVERED")!;
      const laterIds = facts.deliveredThenNonTerminalEventIds;
      return {
        ruleCode: "CONTRADICTORY_TIMELINE",
        description:
          "Non-terminal movement recorded after DELIVERED terminal state",
        priority: "IMMEDIATE_REVIEW",
        evidence: {
          contradictionKind: "DELIVERED_THEN_NONTERMINAL",
          deliveredEventId: deliveredEvent.eventId,
          deliveredTime: deliveredEvent.timestamp.toISOString(),
          subsequentEventIds: laterIds,
        },
        evidenceEventIds: [deliveredEvent.eventId, ...laterIds],
      };
    }

    return null;
  }
}
