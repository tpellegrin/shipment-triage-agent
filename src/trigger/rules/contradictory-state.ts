import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

export class ContradictoryTimelineRule implements TriggerRule {
  evaluate(timeline: ShipmentTimeline, _clock: Clock): TriggerMatch | null {
    const events = timeline.validEvents;
    if (events.length < 2) return null;

    if (timeline.facts.hasContradictoryTerminal) {
      return {
        ruleCode: "CONTRADICTORY_TERMINAL",
        description: "Shipment has multiple conflicting terminal states",
        evidence: {
          terminalStates: events
            .filter((e) =>
              ["DELIVERED", "RETURNED", "CANCELLED"].includes(
                e.canonicalStatus,
              ),
            )
            .map((e) => e.canonicalStatus),
        },
        evidenceEventIds: events
          .filter((e) =>
            ["DELIVERED", "RETURNED", "CANCELLED"].includes(e.canonicalStatus),
          )
          .map((e) => e.eventId),
      };
    }

    // Check for movement after terminal
    const terminalStatuses: any[] = ["DELIVERED", "RETURNED", "CANCELLED"];
    let terminalEvent: any = null;
    for (const event of events) {
      if (terminalStatuses.includes(event.canonicalStatus)) {
        terminalEvent = event;
      } else if (terminalEvent) {
        // Movement after terminal
        return {
          ruleCode: "CONTRADICTORY_TRANSITION",
          description: `Shipment moved (${event.canonicalStatus}) after reaching terminal state (${terminalEvent.canonicalStatus})`,
          evidence: {
            terminalStatus: terminalEvent.canonicalStatus,
            terminalTime: terminalEvent.timestamp,
            subsequentStatus: event.canonicalStatus,
            subsequentTime: event.timestamp,
          },
          evidenceEventIds: [terminalEvent.eventId, event.eventId],
        };
      }
    }

    return null;
  }
}
