import { TriggerRule } from "../exception-detector";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

/**
 * Rule G. Match only when data quality is materially blocking a
 * deterministic decision:
 *
 *   - Every event for the shipment is UNPARSEABLE.
 *   - No valid timestamps at all.
 *   - Shipment identity is inconsistent across events (>1 distinct id
 *     under the same normalized key - can happen if a carrier feed
 *     collapses tracking numbers).
 *
 * Informational anomalies (a single duplicate, a location typo, a
 * warning about an unusual raw status) are recorded on the timeline
 * but do NOT match this rule. The point is to force HUMAN_REVIEW only
 * when the engine genuinely cannot proceed.
 */
export class DataQualityRule implements TriggerRule {
  evaluate(timeline: ShipmentTimeline, _clock: Clock): TriggerMatch | null {
    const facts = timeline.facts;

    const totalEvents = timeline.events.length;
    const validCount = timeline.validEvents.length;
    const unparseableCount = timeline.unparseableEvents.length;
    const distinctIds = new Set(timeline.events.map((e) => e.shipmentId));

    const noValid = validCount === 0 && totalEvents > 0;
    const idsInconsistent = distinctIds.size > 1;
    const allUnknownPhase =
      validCount > 0 &&
      timeline.validEvents.every((e) => e.phase === "UNKNOWN");

    // A single valid event is *ambiguous* but is NOT by itself material
    // uncertainty: an EXCEPTION-only history should surface under
    // EXPLICIT_EXCEPTION, not DATA_QUALITY. Data quality is reserved
    // for cases where the deterministic engine literally cannot pick
    // a decision.
    if (!noValid && !idsInconsistent && !allUnknownPhase) {
      return null;
    }

    return {
      ruleCode: "DATA_QUALITY",
      description:
        "Material data-quality uncertainty prevents deterministic classification",
      priority: "REVIEW",
      evidence: {
        totalEvents,
        validEvents: validCount,
        unparseableEvents: unparseableCount,
        distinctShipmentIds: [...distinctIds],
        noValidTimestamps: noValid,
        allUnknownPhase,
      },
      evidenceEventIds: timeline.events.map((e) => e.eventId),
    };
  }
}
