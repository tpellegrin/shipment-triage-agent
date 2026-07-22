import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateDecision } from "domain/trigger-decision";
import { TrustAssessment } from "domain/trust";
import { EnrichmentResult } from "domain/enrichment";
import { ClassificationInput } from "domain/classification";

export function buildClassificationEvidence(
  timeline: ShipmentTimeline,
  triggerDecision: CandidateDecision,
  trust: TrustAssessment,
  enrichment: EnrichmentResult,
  asOf: Date,
): ClassificationInput {
  return {
    shipment: {
      shipmentId: timeline.shipmentId,
      carrier: timeline.carrier,
      events: timeline.validEvents.map((e) => ({
        eventId: e.eventId,
        timestamp: e.timestamp.toISOString(),
        status: e.rawStatus,
        location: e.location
          ? `${e.location.city}, ${e.location.state}`
          : undefined,
      })),
      triggerReasons: triggerDecision.reasons.map((r) => ({
        ruleCode: r.ruleCode,
        description: r.description,
      })),
      enrichmentStatus: enrichment.kind,
      trackingDetail:
        trust.kind === "TRUSTED" && enrichment.kind === "TRUSTED"
          ? enrichment.data
          : undefined,
    },
    context: { asOf: asOf.toISOString() },
  };
}
