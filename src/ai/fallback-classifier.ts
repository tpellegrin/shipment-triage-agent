import { ClassificationResult } from "domain/classification";

export class FallbackClassifier {
  getFallback(
    shipmentId: string,
    evidenceEventIds: string[],
  ): ClassificationResult {
    return {
      category: "DATA_CONFLICT",
      severity: "MEDIUM",
      recommendedAction: "MANUAL_REVIEW",
      shouldEscalateToCarrier: false,
      rationale:
        "Automated classification could not be safely validated or provider failed.",
      evidenceEventIds: evidenceEventIds.length > 0 ? evidenceEventIds : [],
      confidence: 0,
    };
  }
}
