import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

export class OverdueRule implements TriggerRule {
  constructor(private gracePeriodHours: number = 24) {}

  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null {
    if (timeline.facts.isTerminal) return null;

    // Check for promisedDeliveryDate in raw events
    const promisedDates = timeline.events
      .map(
        (e) =>
          e.rawEvent.promisedDeliveryDate ||
          e.rawEvent.sla_date ||
          e.rawEvent.appt,
      )
      .filter((d) => !!d);

    if (promisedDates.length === 0) return null;

    const latestPromised = promisedDates[promisedDates.length - 1];
    const promisedTime = new Date(latestPromised);
    if (isNaN(promisedTime.getTime())) return null;

    const threshold = new Date(
      promisedTime.getTime() + this.gracePeriodHours * 60 * 60 * 1000,
    );

    if (clock.now() > threshold) {
      return {
        ruleCode: "OVERDUE",
        description: `Shipment is overdue. Promised: ${latestPromised}, Threshold: ${threshold.toISOString()}`,
        evidence: {
          promisedDate: latestPromised,
          threshold: threshold.toISOString(),
          currentTime: clock.now().toISOString(),
        },
        evidenceEventIds: timeline.events
          .filter(
            (e) =>
              e.rawEvent.promisedDeliveryDate ||
              e.rawEvent.sla_date ||
              e.rawEvent.appt,
          )
          .map((e) => e.eventId),
      };
    }

    return null;
  }
}
