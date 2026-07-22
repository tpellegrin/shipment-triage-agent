import { z } from "zod";
import { TrackingDetail } from "./enrichment";

export const ALLOWED_CATEGORIES = [
  "DELIVERY_EXCEPTION",
  "DELAY",
  "STALLED",
  "MISSING_SCAN",
  "DAMAGE",
  "LOSS_RISK",
  "ADDRESS_ISSUE",
  "CUSTOMS_HOLD",
  "RETURN",
  "DATA_CONFLICT",
  "OTHER",
] as const;

export type ClassificationCategory = (typeof ALLOWED_CATEGORIES)[number];

export const ALLOWED_ACTIONS = [
  "MONITOR",
  "VERIFY_WITH_CARRIER",
  "REQUEST_LOCATION_UPDATE",
  "REQUEST_DELIVERY_REATTEMPT",
  "CORRECT_ADDRESS",
  "START_LOSS_INVESTIGATION",
  "START_DAMAGE_CLAIM",
  "CONTACT_CUSTOMER",
  "MANUAL_REVIEW",
] as const;

export type RecommendedAction = (typeof ALLOWED_ACTIONS)[number];

export const SEVERITY_LEVELS = ["LOW", "MEDIUM", "HIGH", "CRITICAL"] as const;
export type SeverityLevel = (typeof SEVERITY_LEVELS)[number];

export const ClassificationSchema = z.object({
  category: z.enum(ALLOWED_CATEGORIES),
  severity: z.enum(SEVERITY_LEVELS),
  recommendedAction: z.enum(ALLOWED_ACTIONS),
  shouldEscalateToCarrier: z.boolean(),
  rationale: z.string().min(1).max(300),
  evidenceEventIds: z.array(z.string()).min(1),
  confidence: z.number().min(0).max(1),
});

export type ClassificationResult = z.infer<typeof ClassificationSchema>;

export interface ClassificationInput {
  shipment: {
    shipmentId: string;
    carrier: string;
    events: {
      eventId: string;
      timestamp: string;
      status: string;
      location?: string;
    }[];
    triggerReasons: { ruleCode: string; description: string }[];
    enrichmentStatus: "TRUSTED" | "UNTRUSTED" | "UNAVAILABLE";
    trackingDetail?: TrackingDetail;
  };
  context: {
    asOf: string;
  };
}
