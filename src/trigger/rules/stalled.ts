import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

export class StalledRule implements TriggerRule {
  constructor(private stallThresholdHours: number = 48) {}

  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null {
    if (timeline.facts.isTerminal) return null;

    const lastMovement = timeline.facts.latestMovement;
    if (!lastMovement) {
      // If it was never picked up, is it stalled?
      // Requirement says "meaningful physical movement has not occurred".
      // Let's check from the first event if no movement yet.
      const firstEvent = timeline.facts.firstEvent;
      if (!firstEvent) return null;

      const idleTime = clock.now().getTime() - firstEvent.timestamp.getTime();
      if (idleTime > this.stallThresholdHours * 60 * 60 * 1000) {
        return {
          ruleCode: "STALLED",
          description: `Shipment has no physical movement for > ${this.stallThresholdHours}h`,
          evidence: {
            idleHours: Math.round(idleTime / (1000 * 60 * 60)),
            threshold: this.stallThresholdHours,
          },
          evidenceEventIds: timeline.validEvents.map((e) => e.eventId),
        };
      }
      return null;
    }

    const idleTime = clock.now().getTime() - lastMovement.timestamp.getTime();
    if (idleTime > this.stallThresholdHours * 60 * 60 * 1000) {
      return {
        ruleCode: "STALLED",
        description: `Shipment stalled for > ${this.stallThresholdHours}h since last movement`,
        evidence: {
          lastMovement: lastMovement.rawStatus,
          lastMovementTime: lastMovement.timestamp,
          idleHours: Math.round(idleTime / (1000 * 60 * 60)),
          threshold: this.stallThresholdHours,
        },
        evidenceEventIds: [lastMovement.eventId],
      };
    }

    return null;
  }
}
