/**
 * Deterministic rules policy for the shipment-exception engine.
 *
 * This module is the single source of truth for:
 *   - thresholds used by the trigger rules,
 *   - the ordered rule precedence,
 *   - the exception-category catalogue and resolution semantics,
 *   - the deterministic priority signal returned with each candidate.
 *
 * Rule implementations MUST NOT scatter magic numbers or category checks
 * of their own. They read from `defaultRulesPolicy` (or an injected
 * override) so operators can retune the engine in one place and so the
 * threshold-sensitivity report is comparable across runs.
 */
export type ShipmentPhase =
  | "PRE_TRANSIT"
  | "IN_POSSESSION"
  | "IN_TRANSIT"
  | "AT_FACILITY"
  | "OUT_FOR_DELIVERY"
  | "DELIVERED"
  | "RETURNING"
  | "RETURNED"
  | "CANCELLED"
  | "UNKNOWN";

export type OperationalCondition =
  | "NORMAL"
  | "DELAYED"
  | "HELD"
  | "DELIVERY_EXCEPTION"
  | "DAMAGED"
  | "LOST"
  | "ADDRESS_ISSUE"
  | "WEATHER_DELAY"
  | "MECHANICAL_DELAY"
  | "MISSED_APPOINTMENT"
  | "CONSIGNEE_UNAVAILABLE"
  | "REFUSED"
  | "UNKNOWN_EXCEPTION";

/**
 * Persistent classifier for an exception condition. Transient conditions
 * are cleared by a later normal movement scan; persistent ones are not,
 * because they typically require operator action (damage claim,
 * loss investigation, return initiation).
 */
export type ExceptionResolution = "TRANSIENT" | "PERSISTENT";

export type PriorityBand = "IMMEDIATE_REVIEW" | "REVIEW" | "MONITOR";

export interface ExceptionCategoryDefinition {
  condition: OperationalCondition;
  resolution: ExceptionResolution;
  priority: PriorityBand;
  /** Suggested EDI L11 reason bucket; final EDI mapping still lives in edi/status-map. */
  ediHint: "DELAY" | "DAMAGE" | "LOSS" | "HOLD" | "ADDRESS" | "OTHER";
}

export const exceptionCategoryCatalogue: Record<
  OperationalCondition,
  ExceptionCategoryDefinition
> = {
  NORMAL: {
    condition: "NORMAL",
    resolution: "TRANSIENT",
    priority: "MONITOR",
    ediHint: "OTHER",
  },
  DELAYED: {
    condition: "DELAYED",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "DELAY",
  },
  HELD: {
    condition: "HELD",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "HOLD",
  },
  DELIVERY_EXCEPTION: {
    condition: "DELIVERY_EXCEPTION",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "DELAY",
  },
  DAMAGED: {
    condition: "DAMAGED",
    resolution: "PERSISTENT",
    priority: "IMMEDIATE_REVIEW",
    ediHint: "DAMAGE",
  },
  LOST: {
    condition: "LOST",
    resolution: "PERSISTENT",
    priority: "IMMEDIATE_REVIEW",
    ediHint: "LOSS",
  },
  ADDRESS_ISSUE: {
    condition: "ADDRESS_ISSUE",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "ADDRESS",
  },
  WEATHER_DELAY: {
    condition: "WEATHER_DELAY",
    resolution: "TRANSIENT",
    priority: "MONITOR",
    ediHint: "DELAY",
  },
  MECHANICAL_DELAY: {
    condition: "MECHANICAL_DELAY",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "DELAY",
  },
  MISSED_APPOINTMENT: {
    condition: "MISSED_APPOINTMENT",
    resolution: "TRANSIENT",
    priority: "IMMEDIATE_REVIEW",
    ediHint: "DELAY",
  },
  CONSIGNEE_UNAVAILABLE: {
    condition: "CONSIGNEE_UNAVAILABLE",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "HOLD",
  },
  REFUSED: {
    condition: "REFUSED",
    resolution: "PERSISTENT",
    priority: "IMMEDIATE_REVIEW",
    ediHint: "OTHER",
  },
  UNKNOWN_EXCEPTION: {
    condition: "UNKNOWN_EXCEPTION",
    resolution: "TRANSIENT",
    priority: "REVIEW",
    ediHint: "OTHER",
  },
};

export interface StallThresholds {
  /** Applies while shipment phase is IN_POSSESSION / IN_TRANSIT / AT_FACILITY. */
  inTransitHours: number;
  /** Applies once the shipment is out for delivery. */
  outForDeliveryHours: number;
  /**
   * Applies before any meaningful physical progress has been recorded.
   * Kept for documentation; the feed contains no LABEL_CREATED phase
   * today so this threshold is reported but not the source of matches.
   */
  pickupAgingHours: number;
}

export interface OverduePolicy {
  /** Hours added after the local end-of-day of the commitment. */
  gracePeriodHours: number;
  /**
   * When a commitment is date-only and no timezone is known, we assume
   * end-of-day at this IANA-like offset. The assumption is preserved as
   * evidence on every match so downstream audits can revisit it.
   */
  fallbackTimezoneOffsetMinutes: number;
  fallbackTimezoneLabel: string;
}

export interface HistoricalFeedPolicy {
  /**
   * If the effective asOf is farther than this many hours from the
   * latest valid event, the engine emits a `historical_feed_detected`
   * warning. It does NOT silently rewrite asOf.
   */
  warnAgeHours: number;
}

export interface RulesPolicy {
  stall: StallThresholds;
  overdue: OverduePolicy;
  historical: HistoricalFeedPolicy;
  /**
   * asOf used by DEMO mode and by the sensitivity analysis when the
   * caller does not supply one. Chosen shortly after the latest event
   * in the shipped fixture (2026-06-30T11:00Z) so the demo run is
   * reproducible and reflects the operational cadence of the brief.
   */
  demoAsOf: string;
}

export const defaultRulesPolicy: RulesPolicy = {
  stall: {
    inTransitHours: 72,
    outForDeliveryHours: 24,
    pickupAgingHours: 48,
  },
  overdue: {
    gracePeriodHours: 12,
    // US-Central is the modal shipper timezone in the shipped fixture
    // and gives a conservative "end of business day" interpretation for
    // date-only commitments; the value is documented on every match.
    fallbackTimezoneOffsetMinutes: -6 * 60,
    fallbackTimezoneLabel: "US/Central (fallback)",
  },
  historical: {
    warnAgeHours: 96,
  },
  demoAsOf: "2026-07-01T12:00:00Z",
};

/** Ordered set of rule codes; evaluation and reporting use this order. */
export const ruleOrder = [
  "CONTRADICTORY_TIMELINE",
  "EXPLICIT_EXCEPTION",
  "OVERDUE",
  "STALLED",
  "PICKUP_AGING",
  "DATA_QUALITY",
] as const;

export type RuleCode = (typeof ruleOrder)[number];

/**
 * Semantic version of the deterministic-rules policy. Bump this string
 * whenever the *behavior* of any rule (thresholds, evidence semantics,
 * suppression order) changes in a way an operator would need to notice.
 *
 * The current value "v1" reflects the first documented, meaningful-
 * progress-aware policy. The previous ad-hoc rule stack had no version
 * label and is not referenceable by number.
 */
export const RULE_POLICY_VERSION = "v1";

export interface RulePolicyDescription {
  rulePolicyVersion: string;
  stalledPolicy: {
    requiresMeaningfulProgress: boolean;
    inTransitThresholdHours: number;
    outForDeliveryThresholdHours: number;
    exceptionOnlyCountsAsStalled: boolean;
  };
  overduePolicy: {
    gracePeriodHours: number;
    fallbackTimezoneLabel: string;
  };
  historicalFeedWarnAgeHours: number;
}

/**
 * Compact, log-friendly description of the currently active rules
 * policy. Emitted at startup and embedded in every run summary so
 * downstream audits can prove which policy actually produced a set of
 * candidates.
 */
export function describeRulePolicy(
  policy: RulesPolicy = defaultRulesPolicy,
): RulePolicyDescription {
  return {
    rulePolicyVersion: RULE_POLICY_VERSION,
    stalledPolicy: {
      requiresMeaningfulProgress: true,
      inTransitThresholdHours: policy.stall.inTransitHours,
      outForDeliveryThresholdHours: policy.stall.outForDeliveryHours,
      exceptionOnlyCountsAsStalled: false,
    },
    overduePolicy: {
      gracePeriodHours: policy.overdue.gracePeriodHours,
      fallbackTimezoneLabel: policy.overdue.fallbackTimezoneLabel,
    },
    historicalFeedWarnAgeHours: policy.historical.warnAgeHours,
  };
}
