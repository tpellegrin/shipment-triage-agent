import { ClassificationResult } from "./classification";
import { TrustAssessment } from "./trust";

export type Disposition = "CARRIER_ESCALATION" | "HUMAN_REVIEW" | "MONITOR";

export function resolveDisposition(
  classification: ClassificationResult,
  trust: TrustAssessment,
): Disposition {
  // 1. Trust policy enforcement - UNTRUSTED always forces HUMAN_REVIEW if it would have been an escalation
  if (trust.kind === "UNTRUSTED") {
    if (classification.shouldEscalateToCarrier) {
      return "HUMAN_REVIEW";
    }
  }

  // 2. Data conflict forces HUMAN_REVIEW
  if (classification.category === "DATA_CONFLICT") {
    return "HUMAN_REVIEW";
  }

  // 3. Recommended escalation
  if (classification.shouldEscalateToCarrier) {
    return "CARRIER_ESCALATION";
  }

  return "MONITOR";
}
