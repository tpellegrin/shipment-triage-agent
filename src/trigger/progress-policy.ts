import { NormalizedEvent } from "domain/normalized-event";
import { ShipmentPhase } from "trigger/rules-policy";

type ValidEvent = Extract<NormalizedEvent, { kind: "VALID" }>;

/**
 * Phases which represent physical custody or movement of the shipment
 * and therefore count as *candidates* for meaningful progress. The
 * PROGRESS_PHASES set is intentionally narrow: an EXCEPTION-only event
 * or an UNKNOWN-phase event never counts as physical progress by
 * itself.
 */
const PROGRESS_PHASES: ReadonlySet<ShipmentPhase> = new Set<ShipmentPhase>([
  "IN_POSSESSION",
  "IN_TRANSIT",
  "AT_FACILITY",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
]);

const TERMINAL_PHASES: ReadonlySet<ShipmentPhase> = new Set<ShipmentPhase>([
  "DELIVERED",
  "RETURNED",
  "CANCELLED",
]);

export function isTerminalPhase(phase: ShipmentPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

export function isProgressPhase(phase: ShipmentPhase): boolean {
  return PROGRESS_PHASES.has(phase);
}

function sameLocation(
  a?: ValidEvent["location"],
  b?: ValidEvent["location"],
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    (a.city || "") === (b.city || "") &&
    (a.state || "") === (b.state || "") &&
    (a.country || "") === (b.country || "")
  );
}

/**
 * Central definition of "meaningful physical progress". Every rule
 * that reasons about movement MUST route through this predicate so the
 * engine has a single, testable notion of progression.
 *
 * The definition is deliberately conservative:
 *   1. Non-progress phases (UNKNOWN, PRE_TRANSIT, or an exception with
 *      no movement) never qualify.
 *   2. The event's operational condition must be NORMAL. A weather
 *      delay while the truck is in-transit is still an EXCEPTION, not
 *      progress.
 *   3. Relative to a previous meaningful event, the new event must
 *      either advance the phase (e.g. IN_TRANSIT -> AT_FACILITY),
 *      change location within IN_TRANSIT/AT_FACILITY, or be strictly
 *      newer in time within a natural forward phase progression.
 *   4. Duplicate scans - identical phase and location at a timestamp
 *      not strictly later - are ignored.
 */
export function isMeaningfulProgress(
  event: ValidEvent,
  previous: ValidEvent | undefined,
): boolean {
  if (!isProgressPhase(event.phase)) return false;
  if (event.operationalCondition !== "NORMAL") return false;
  if (!previous) return true;

  // Duplicate or non-forward timestamp within the same phase/location
  // is not treated as progress.
  const advancedInTime =
    event.timestamp.getTime() > previous.timestamp.getTime();
  if (!advancedInTime) return false;

  const phaseOrder: ShipmentPhase[] = [
    "IN_POSSESSION",
    "IN_TRANSIT",
    "AT_FACILITY",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ];
  const prevRank = phaseOrder.indexOf(previous.phase);
  const nextRank = phaseOrder.indexOf(event.phase);

  // Any strictly forward phase transition is progress.
  if (nextRank > prevRank) return true;

  // Same phase: require a location change to distinguish real network
  // movement from a duplicate refresh scan.
  if (nextRank === prevRank && nextRank !== -1) {
    return !sameLocation(event.location, previous.location);
  }

  // Backward phase (e.g. OUT_FOR_DELIVERY -> IN_TRANSIT) is not
  // treated as forward progress. It may still be legitimate (retry
  // after a missed appointment) but the stall rule needs a strictly
  // stronger signal to declare progression.
  return false;
}
