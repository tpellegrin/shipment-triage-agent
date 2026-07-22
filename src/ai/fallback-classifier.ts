import { ClassificationResult } from "domain/classification";

export type FallbackReason =
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_QUOTA_EXHAUSTED"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_STRUCTURED_OUTPUT"
  | "POLICY_VIOLATION"
  | "PROVIDER_ERROR";

const RATIONALES: Record<FallbackReason, string> = {
  PROVIDER_RATE_LIMITED:
    "Automated classification unavailable: provider rate-limited the run.",
  PROVIDER_QUOTA_EXHAUSTED:
    "Automated classification unavailable: provider quota exhausted for the run.",
  PROVIDER_TIMEOUT:
    "Automated classification unavailable: provider timed out.",
  PROVIDER_UNAVAILABLE:
    "Automated classification unavailable: provider disabled for the run.",
  INVALID_STRUCTURED_OUTPUT:
    "Automated classification could not be safely validated.",
  POLICY_VIOLATION:
    "Automated classification could not be safely validated or provider failed.",
  PROVIDER_ERROR:
    "Automated classification could not be safely validated or provider failed.",
};

export class FallbackClassifier {
  getFallback(
    shipmentId: string,
    evidenceEventIds: string[],
    reason: FallbackReason = "PROVIDER_ERROR",
  ): ClassificationResult {
    return {
      category: "DATA_CONFLICT",
      severity: "MEDIUM",
      recommendedAction: "MANUAL_REVIEW",
      shouldEscalateToCarrier: false,
      rationale: RATIONALES[reason],
      evidenceEventIds: evidenceEventIds.length > 0 ? evidenceEventIds : [],
      confidence: 0,
    };
  }
}
