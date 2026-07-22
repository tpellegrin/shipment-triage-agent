import { EnrichmentResult } from "domain/enrichment";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TrustAssessment } from "domain/trust";

export class TrustPolicy {
  assess(
    enrichment: EnrichmentResult,
    timeline: ShipmentTimeline,
  ): TrustAssessment {
    const warnings: string[] = [];

    if (enrichment.kind === "UNAVAILABLE") {
      return { kind: "UNTRUSTED", reason: enrichment.reason, warnings };
    }

    if (enrichment.kind === "UNTRUSTED") {
      return { kind: "UNTRUSTED", reason: enrichment.reason, warnings };
    }

    const data = enrichment.data;

    // 1. Shipment ID Consistency (already checked in TrackingClient, but good to be explicit)
    if (data.shipmentId !== timeline.shipmentId) {
      return {
        kind: "UNTRUSTED",
        reason: "Mismatched shipment ID",
        warnings,
      };
    }

    // 2. Freshness check
    const lastFeedEvent = timeline.facts.latestEvent;
    if (lastFeedEvent && lastFeedEvent.kind === "VALID" && data.lastEventTime) {
      const enrichmentTime = new Date(data.lastEventTime);
      if (enrichmentTime < lastFeedEvent.timestamp) {
        warnings.push(
          `Enrichment data is stale: ${enrichmentTime.toISOString()} vs feed ${lastFeedEvent.timestamp.toISOString()}`,
        );
      }
    }

    // 3. Contradiction check
    // If feed says DELIVERED and enrichment says IN_TRANSIT, it's a conflict
    if (timeline.facts.isDelivered && data.currentStatus !== "DELIVERED") {
      warnings.push(
        `Feed says DELIVERED but enrichment says ${data.currentStatus}`,
      );
    }

    // 4. Missing critical fields for escalation
    if (!data.origin?.city || !data.destination?.city) {
      warnings.push("Missing origin/destination cities");
    }

    return {
      kind: "TRUSTED",
      warnings,
    };
  }
}
