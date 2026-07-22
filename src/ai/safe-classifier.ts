import { ClassifierPort } from "application/ports";
import { PolicyValidator } from "./policy-validator";
import { FallbackClassifier } from "./fallback-classifier";
import {
  ClassificationInput,
  ClassificationResult,
} from "domain/classification";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { logger } from "observability/logger";

export type SafeClassificationResult =
  | {
      kind: "CLASSIFIED";
      classification: ClassificationResult;
      source: "LIVE";
    }
  | {
      kind: "FALLBACK";
      classification: ClassificationResult;
      reason: "PROVIDER_ERROR" | "POLICY_VIOLATION";
    };

export class SafeClassifier {
  constructor(
    private classifier: ClassifierPort,
    private validator: PolicyValidator,
    private fallback: FallbackClassifier,
  ) {}

  async classify(
    input: ClassificationInput,
    timeline: ShipmentTimeline,
  ): Promise<SafeClassificationResult> {
    const shipmentId = input.shipment.shipmentId;
    try {
      const classification = await this.classifier.classify(input);
      const violations = this.validator.validate(classification, timeline);

      if (violations.length > 0) {
        logger.warn(
          { shipmentId, violations },
          "Classification policy violations detected",
        );
        const fallbackResult = this.fallback.getFallback(
          shipmentId,
          classification.evidenceEventIds,
        );
        return {
          kind: "FALLBACK",
          classification: fallbackResult,
          reason: "POLICY_VIOLATION",
        };
      }

      return {
        kind: "CLASSIFIED",
        classification,
        source: "LIVE",
      };
    } catch (err) {
      logger.error(
        { shipmentId, err },
        "Classification failed, using fallback",
      );
      const fallbackResult = this.fallback.getFallback(shipmentId, []);
      return {
        kind: "FALLBACK",
        classification: fallbackResult,
        reason: "PROVIDER_ERROR",
      };
    }
  }
}
