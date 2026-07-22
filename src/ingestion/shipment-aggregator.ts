import { NormalizedEvent } from "domain/normalized-event";
import { ShipmentTimeline } from "domain/shipment-timeline";

export class ShipmentAggregator {
  aggregate(events: NormalizedEvent[]): Map<string, ShipmentTimeline> {
    const shipmentMap = new Map<string, NormalizedEvent[]>();

    events.forEach((event) => {
      if (!shipmentMap.has(event.shipmentId)) {
        shipmentMap.set(event.shipmentId, []);
      }
      shipmentMap.get(event.shipmentId)!.push(event);
    });

    const timelines = new Map<string, ShipmentTimeline>();
    shipmentMap.forEach((shipmentEvents, shipmentId) => {
      // Sort: VALID events by timestamp, then source line.
      // UNPARSEABLE events don't have timestamps, so we'll put them at the end sorted by source line.
      const sortedEvents = [...shipmentEvents].sort((a, b) => {
        if (a.kind === "VALID" && b.kind === "VALID") {
          const timeDiff = a.timestamp.getTime() - b.timestamp.getTime();
          if (timeDiff !== 0) return timeDiff;
          return a.sourceLine - b.sourceLine;
        }
        if (a.kind === "UNPARSEABLE" && b.kind === "UNPARSEABLE") {
          return a.sourceLine - b.sourceLine;
        }
        return a.kind === "VALID" ? -1 : 1;
      });

      const carrier = sortedEvents[0]?.carrier || "UNKNOWN";
      timelines.set(
        shipmentId,
        new ShipmentTimeline(shipmentId, carrier, sortedEvents),
      );
    });

    return timelines;
  }
}
