import { TrackingPort } from "application/ports";
import { EnrichmentResult, TrackingDetail } from "domain/enrichment";
import { Clock } from "shared/clock";

export class DemoTrackingClient implements TrackingPort {
  constructor(private clock: Clock) {}

  async enrich(shipmentId: string): Promise<EnrichmentResult> {
    const data: TrackingDetail = {
      shipmentId,
      scac: "UPSN",
      currentStatus: "EXCEPTION",
      lastEventTime: this.clock.now().toISOString(),
      origin: { city: "Demo City", state: "DS" },
      destination: { city: "Target City", state: "TS" },
    };

    return {
      kind: "TRUSTED",
      data,
      attempts: [],
    };
  }
}
