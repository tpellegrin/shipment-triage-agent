import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

export class ExplicitExceptionRule implements TriggerRule {
  evaluate(timeline: ShipmentTimeline, _clock: Clock): TriggerMatch | null {
    const exceptionEvents = timeline.validEvents.filter(
      (e) => e.canonicalStatus === "EXCEPTION",
    );
    if (exceptionEvents.length > 0) {
      const latest = exceptionEvents[exceptionEvents.length - 1];
      return {
        ruleCode: "EXPLICIT_EXCEPTION",
        description: `Carrier reported exception: ${latest.rawStatus}`,
        evidence: {
          rawStatus: latest.rawStatus,
          timestamp: latest.timestamp,
        },
        evidenceEventIds: exceptionEvents.map((e) => e.eventId),
      };
    }
    return null;
  }
}
