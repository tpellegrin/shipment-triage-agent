import {
  ClassificationCategory,
  SEVERITY_LEVELS,
  SeverityLevel,
} from "domain/classification";

export interface ClassificationPolicy {
  minEscalationConfidence: number;
  minEscalationSeverity: SeverityLevel;
}

export const DEFAULT_POLICY: ClassificationPolicy = {
  minEscalationConfidence: 0.8,
  minEscalationSeverity: "MEDIUM",
};

export function isEscalationAllowed(
  category: ClassificationCategory,
  severity: SeverityLevel,
  confidence: number,
  policy: ClassificationPolicy = DEFAULT_POLICY,
): boolean {
  if (confidence < policy.minEscalationConfidence) return false;

  const severityIndex = SEVERITY_LEVELS.indexOf(severity);
  const minSeverityIndex = SEVERITY_LEVELS.indexOf(
    policy.minEscalationSeverity,
  );

  if (severityIndex < minSeverityIndex) return false;

  // Certain categories might never be escalated automatically
  return !(category === "OTHER" || category === "DATA_CONFLICT");
}
