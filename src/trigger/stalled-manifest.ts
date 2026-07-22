import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateDecision, TriggerMatch } from "domain/trigger-decision";
import {
  RulesPolicy,
  defaultRulesPolicy,
  RulePolicyDescription,
  describeRulePolicy,
} from "trigger/rules-policy";
import { Clock } from "shared/clock";

/**
 * Per-shipment audit record proving *why* the STALLED rule did or did
 * not fire. Emitted for every shipment that either matched STALLED,
 * had STALLED suppressed, or has an exception-only timeline (so the
 * "exception-only cannot be stalled" invariant is provable, not
 * merely claimed).
 *
 * The shape is deliberately verbose: every field an auditor would ask
 * for is answered without them having to reopen the source events.
 */
export interface StalledDecisionAudit {
  shipmentId: string;
  matched: boolean;
  activePhase: string;
  latestEventId?: string;
  latestMeaningfulProgressEventId?: string;
  latestMeaningfulProgressAt?: string;
  elapsedSinceMeaningfulProgressHours?: number;
  applicableThresholdHours?: number;
  hasPriorMeaningfulProgress: boolean;
  hasActiveExplicitException: boolean;
  exceptionOnlyTimeline: boolean;
  terminalState?: string;
  suppressions: string[];
  reasons: string[];
}

export interface StalledManifest {
  generatedAt: string;
  asOf: string;
  rulePolicy: RulePolicyDescription;
  totals: {
    shipmentsAudited: number;
    stalled: number;
    stalledSuppressed: number;
    exceptionOnly: number;
    stalledWithPriorMeaningfulProgress: number;
  };
  invariants: {
    everyStalledHasMeaningfulProgress: boolean;
    noExceptionOnlyIsStalled: boolean;
    noTerminalIsStalled: boolean;
  };
  entries: StalledDecisionAudit[];
}

function pickThresholdHours(
  phase: string,
  policy: RulesPolicy,
): number | undefined {
  switch (phase) {
    case "IN_POSSESSION":
    case "IN_TRANSIT":
    case "AT_FACILITY":
      return policy.stall.inTransitHours;
    case "OUT_FOR_DELIVERY":
      return policy.stall.outForDeliveryHours;
    default:
      return undefined;
  }
}

function terminalStateOf(timeline: ShipmentTimeline): string | undefined {
  const facts = timeline.facts;
  if (facts.isDelivered) return "DELIVERED";
  if (facts.isReturned) return "RETURNED";
  if (facts.isCancelled) return "CANCELLED";
  return undefined;
}

function findStalledMatch(
  decision: CandidateDecision,
): TriggerMatch | undefined {
  if (decision.triggerOutcome !== "CANDIDATE") return undefined;
  return decision.reasons.find((r) => r.ruleCode === "STALLED");
}

/**
 * Build a single audit entry. Returns null when the shipment is not
 * relevant to the manifest (no STALLED match, no STALLED suppression,
 * no exception-only concern).
 */
export function auditStalledDecision(
  timeline: ShipmentTimeline,
  decision: CandidateDecision,
  policy: RulesPolicy = defaultRulesPolicy,
): StalledDecisionAudit | null {
  const facts = timeline.facts;
  const stalledMatch = findStalledMatch(decision);
  const suppressions =
    decision.evaluation?.suppressions
      .filter((s) => s.suppressedRule === "STALLED")
      .map((s) => s.reason) ?? [];
  const exceptionOnly = facts.hasException && !facts.hasAnyMeaningfulProgress;

  if (!stalledMatch && suppressions.length === 0 && !exceptionOnly) {
    return null;
  }

  const latestEventId = facts.latestEvent?.eventId;
  const progress = facts.latestMeaningfulProgress;
  const activePhase = facts.latestEvent?.phase ?? "UNKNOWN";
  const thresholdHours =
    stalledMatch?.threshold?.value ?? pickThresholdHours(activePhase, policy);

  return {
    shipmentId: timeline.shipmentId,
    matched: !!stalledMatch,
    activePhase,
    latestEventId,
    latestMeaningfulProgressEventId: progress?.eventId,
    latestMeaningfulProgressAt: progress?.timestamp.toISOString(),
    elapsedSinceMeaningfulProgressHours: stalledMatch?.elapsedHours,
    applicableThresholdHours: thresholdHours,
    hasPriorMeaningfulProgress: facts.hasAnyMeaningfulProgress,
    hasActiveExplicitException: facts.hasException,
    exceptionOnlyTimeline: exceptionOnly,
    terminalState: terminalStateOf(timeline),
    suppressions,
    reasons: stalledMatch ? [stalledMatch.description] : [],
  };
}

export interface BuildManifestInput {
  timeline: ShipmentTimeline;
  decision: CandidateDecision;
}

/**
 * Produce the full manifest artifact for a run, including totals and
 * the invariants the redesigned stalled policy is required to satisfy.
 * The caller is responsible for persistence.
 */
export function buildStalledManifest(
  entries: BuildManifestInput[],
  clock: Clock,
  policy: RulesPolicy = defaultRulesPolicy,
): StalledManifest {
  const audits: StalledDecisionAudit[] = [];
  for (const { timeline, decision } of entries) {
    const audit = auditStalledDecision(timeline, decision, policy);
    if (audit) audits.push(audit);
  }
  audits.sort((a, b) => a.shipmentId.localeCompare(b.shipmentId));

  const stalled = audits.filter((a) => a.matched);
  const stalledSuppressed = audits.filter(
    (a) => !a.matched && a.suppressions.length > 0,
  );
  const exceptionOnly = audits.filter((a) => a.exceptionOnlyTimeline);

  const everyStalledHasMeaningfulProgress = stalled.every(
    (a) => a.hasPriorMeaningfulProgress,
  );
  const noExceptionOnlyIsStalled = !exceptionOnly.some((a) => a.matched);
  const noTerminalIsStalled = !stalled.some((a) => a.terminalState);

  return {
    generatedAt: new Date().toISOString(),
    asOf: clock.now().toISOString(),
    rulePolicy: describeRulePolicy(policy),
    totals: {
      shipmentsAudited: audits.length,
      stalled: stalled.length,
      stalledSuppressed: stalledSuppressed.length,
      exceptionOnly: exceptionOnly.length,
      stalledWithPriorMeaningfulProgress: stalled.filter(
        (a) => a.hasPriorMeaningfulProgress,
      ).length,
    },
    invariants: {
      everyStalledHasMeaningfulProgress,
      noExceptionOnlyIsStalled,
      noTerminalIsStalled,
    },
    entries: audits,
  };
}
