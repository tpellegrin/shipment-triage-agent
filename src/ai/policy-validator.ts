import { ClassificationResult } from "domain/classification";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { isEscalationAllowed } from "./classification-policy";

export interface PolicyViolation {
  code: string;
  message: string;
  fixable: boolean;
}

export class PolicyValidator {
  validate(
    result: ClassificationResult,
    timeline: ShipmentTimeline,
  ): PolicyViolation[] {
    const violations: PolicyViolation[] = [];

    // 1. Evidence existence
    const validEventIds = new Set(timeline.validEvents.map((e) => e.eventId));
    for (const id of result.evidenceEventIds) {
      if (!validEventIds.has(id)) {
        violations.push({
          code: "INVALID_EVIDENCE_ID",
          message: `Evidence ID ${id} does not exist for this shipment`,
          fixable: false,
        });
      }
    }

    // 2. Escalation safety
    if (
      result.shouldEscalateToCarrier &&
      !isEscalationAllowed(result.category, result.severity, result.confidence)
    ) {
      violations.push({
        code: "UNSAFE_ESCALATION",
        message:
          "Escalation criteria not met (confidence, severity, or category)",
        fixable: true,
      });
    }

    // 3. Action compatibility
    if (
      result.category === "DAMAGE" &&
      result.recommendedAction === "MONITOR"
    ) {
      violations.push({
        code: "INCOMPATIBLE_ACTION",
        message: "DAMAGE category should not be just MONITORED",
        fixable: true,
      });
    }

    return violations;
  }
}
