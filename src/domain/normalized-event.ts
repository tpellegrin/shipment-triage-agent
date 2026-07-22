export type CanonicalStatus =
  | "LABEL_CREATED"
  | "PICKED_UP"
  | "IN_TRANSIT"
  | "AT_TERMINAL"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "EXCEPTION"
  | "RETURNED"
  | "CANCELLED"
  | "UNKNOWN"
  | "UNPARSEABLE";

export type NormalizedEvent =
  | {
      kind: "VALID";
      eventId: string;
      shipmentId: string;
      carrier: string;
      canonicalStatus: Exclude<CanonicalStatus, "UNPARSEABLE">;
      rawStatus: string;
      rawReason?: string;
      timestamp: Date;
      location?: {
        city?: string;
        state?: string;
        country?: string;
      };
      sourceLine: number;
      rawEvent: any;
      warnings: string[];
    }
  | {
      kind: "UNPARSEABLE";
      eventId: string;
      shipmentId: string;
      carrier: string;
      sourceLine: number;
      rawEvent: any;
      warnings: string[];
    };
