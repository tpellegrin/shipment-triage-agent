import { ClassifierPort } from "application/ports";
import {
  ClassificationInput,
  ClassificationResult,
} from "domain/classification";

export class FakeClassifier implements ClassifierPort {
  async classify(input: ClassificationInput): Promise<ClassificationResult> {
    // Determine a reasonable result based on input for testing
    const hasException = input.shipment.triggerReasons.some(
      (r) => r.ruleCode === "EXPLICIT_EXCEPTION",
    );
    const isStalled = input.shipment.triggerReasons.some(
      (r) => r.ruleCode === "STALLED",
    );

    if (hasException) {
      return {
        category: "DELIVERY_EXCEPTION",
        severity: "HIGH",
        recommendedAction: "VERIFY_WITH_CARRIER",
        shouldEscalateToCarrier: true,
        rationale: "Carrier reported an explicit exception in the feed.",
        evidenceEventIds: [
          input.shipment.events[input.shipment.events.length - 1].eventId,
        ],
        confidence: 1.0,
      };
    }

    if (isStalled) {
      return {
        category: "STALLED",
        severity: "MEDIUM",
        recommendedAction: "REQUEST_LOCATION_UPDATE",
        shouldEscalateToCarrier: false,
        rationale: "Shipment has not moved for a significant period.",
        evidenceEventIds: [
          input.shipment.events[input.shipment.events.length - 1].eventId,
        ],
        confidence: 0.9,
      };
    }

    return {
      category: "OTHER",
      severity: "LOW",
      recommendedAction: "MONITOR",
      shouldEscalateToCarrier: false,
      rationale: "No critical exceptions detected.",
      evidenceEventIds: [input.shipment.events[0].eventId],
      confidence: 0.8,
    };
  }
}
