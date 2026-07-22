import { ClassificationResult } from "domain/classification";

export type EdiStatusResult = {
  statusCode: string;
  reasonCode?: string;
};

const STATUS_MAP: Record<string, string> = {
  DELIVERY_EXCEPTION: "BE",
  DELAY: "SD",
  STALLED: "SD",
  MISSING_SCAN: "BE",
  DAMAGE: "BE",
  LOSS_RISK: "BE",
  ADDRESS_ISSUE: "BE",
  CUSTOMS_HOLD: "BE",
  RETURN: "BE",
  DATA_CONFLICT: "BE",
  OTHER: "BE",
};

const REASON_MAP: Record<string, string> = {
  DELAY: "BB",
  STALLED: "BB",
  DAMAGE: "A3",
  MISSING_SCAN: "A3",
  ADDRESS_ISSUE: "AD",
  CUSTOMS_HOLD: "HB",
  RETURN: "RT",
  LOSS_RISK: "A3",
};

export function toEdiStatus(category: string): string | undefined {
  return STATUS_MAP[category];
}

export function toEdiReason(category: string): string | undefined {
  return REASON_MAP[category];
}

export function mapClassificationToEdi(
  classification: ClassificationResult,
): EdiStatusResult | null {
  const statusCode = toEdiStatus(classification.category);
  if (!statusCode) return null;

  return {
    statusCode,
    reasonCode: toEdiReason(classification.category),
  };
}
