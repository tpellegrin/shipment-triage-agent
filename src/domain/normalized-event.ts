import { OperationalCondition, ShipmentPhase } from "trigger/rules-policy";

/**
 * Legacy canonical status kept for backward compatibility with the EDI
 * mapper, the classifier prompt, and existing tests. New code should
 * consume the `phase` and `operationalCondition` fields on
 * `NormalizedEvent` instead, which cleanly separate lifecycle position
 * from operational health.
 */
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

export type CommitmentSource = "PROMISED" | "SLA" | "APPT";

/**
 * A delivery commitment observed on a raw carrier event. `resolvedAt`
 * is the concrete UTC instant we treat as the commitment deadline
 * after applying the timezone policy defined in `RulesPolicy.overdue`.
 * `dateOnly` records whether the source was a plain calendar date
 * (which we interpret as end-of-day, per policy) versus a full datetime.
 */
export interface DeliveryCommitment {
  source: CommitmentSource;
  raw: string;
  resolvedAt: Date;
  dateOnly: boolean;
  timezoneAssumption: string;
}

export type NormalizedEvent =
  | {
      kind: "VALID";
      eventId: string;
      shipmentId: string;
      carrier: string;
      /** Legacy single-status classification; see module doc. */
      canonicalStatus: Exclude<CanonicalStatus, "UNPARSEABLE">;
      /** Lifecycle position of the shipment at this event. */
      phase: ShipmentPhase;
      /** Operational health at this event; NORMAL for pure movement scans. */
      operationalCondition: OperationalCondition;
      /**
       * Whether this event represents meaningful forward progress
       * relative to the previous meaningful event on the timeline.
       * Populated by the timeline once events have been sorted; the
       * normalizer leaves it as `undefined` for new events, and the
       * timeline stamps it during fact derivation.
       */
      isMeaningfulProgress?: boolean;
      rawStatus: string;
      rawReason?: string;
      timestamp: Date;
      location?: {
        city?: string;
        state?: string;
        country?: string;
      };
      commitment?: DeliveryCommitment;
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
