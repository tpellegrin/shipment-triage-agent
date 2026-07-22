import { DeliveryCommitment, NormalizedEvent } from "./normalized-event";
import { isMeaningfulProgress, isTerminalPhase } from "trigger/progress-policy";
import {
  ExceptionResolution,
  OperationalCondition,
  exceptionCategoryCatalogue,
} from "trigger/rules-policy";

type ValidEvent = Extract<NormalizedEvent, { kind: "VALID" }>;

export type TimelineWarning =
  | { code: "UNPARSEABLE_EVENTS"; count: number }
  | { code: "STATUS_REGRESSION"; message: string }
  | { code: "CONTRADICTORY_TERMINAL_STATES"; eventIds: string[] }
  | { code: "DELIVERED_THEN_NONTERMINAL"; eventIds: string[] }
  | { code: "SINGLE_EVENT"; message: string }
  | { code: "NO_MEANINGFUL_PROGRESS"; message: string };

export interface UnresolvedException {
  event: ValidEvent;
  condition: OperationalCondition;
  resolution: ExceptionResolution;
}

export interface ShipmentFacts {
  firstEvent?: ValidEvent;
  latestEvent?: ValidEvent;
  /**
   * Latest event stamped as meaningful physical progress. Preferred by
   * the stall rule over the raw "latest movement scan".
   */
  latestMeaningfulProgress?: ValidEvent;
  /**
   * Legacy field: latest event whose canonicalStatus is a movement.
   * Retained so existing consumers (EDI, legacy tests) do not break.
   */
  latestMovement?: ValidEvent;
  latestCommitment?: DeliveryCommitment;
  /**
   * The most recent non-NORMAL condition that has not been superseded
   * by a later normal-movement scan. PERSISTENT categories (damage,
   * loss, refused) are never suppressed by later movement.
   */
  latestUnresolvedException?: UnresolvedException;
  eventCount: number;
  duplicateCount: number;
  meaningfulProgressCount: number;
  isTerminal: boolean;
  isDelivered: boolean;
  isReturned: boolean;
  isCancelled: boolean;
  hasException: boolean;
  hasAnyMeaningfulProgress: boolean;
  hasSufficientChronology: boolean;
  latestLocation?: ValidEvent["location"];
  hasContradictoryTerminal: boolean;
  /** DELIVERED followed by any non-terminal / non-duplicate event. */
  hasDeliveredThenNonTerminal: boolean;
  deliveredThenNonTerminalEventIds: string[];
  warnings: TimelineWarning[];
}

export class ShipmentTimeline {
  public readonly validEvents: ValidEvent[];
  public readonly unparseableEvents: Extract<
    NormalizedEvent,
    { kind: "UNPARSEABLE" }
  >[];

  constructor(
    public readonly shipmentId: string,
    public readonly carrier: string,
    public readonly events: NormalizedEvent[],
  ) {
    this.validEvents = events.filter(
      (e): e is ValidEvent => e.kind === "VALID",
    );
    this.unparseableEvents = events.filter(
      (e): e is Extract<NormalizedEvent, { kind: "UNPARSEABLE" }> =>
        e.kind === "UNPARSEABLE",
    );
  }

  get facts(): ShipmentFacts {
    const warnings: TimelineWarning[] = [];
    const eventCount = this.validEvents.length;

    if (this.unparseableEvents.length > 0) {
      warnings.push({
        code: "UNPARSEABLE_EVENTS",
        count: this.unparseableEvents.length,
      });
    }

    // ---- duplicates ----
    const seenEventKeys = new Set<string>();
    let duplicateCount = 0;
    this.validEvents.forEach((e) => {
      const key = `${e.timestamp.getTime()}-${e.canonicalStatus}-${e.rawStatus}-${e.sourceLine}`;
      if (seenEventKeys.has(key)) duplicateCount++;
      seenEventKeys.add(key);
    });

    const latestEvent = this.validEvents[this.validEvents.length - 1];
    const firstEvent = this.validEvents[0];

    // ---- meaningful-progress annotation (mutates events in-place) ----
    let latestMeaningful: ValidEvent | undefined;
    let meaningfulCount = 0;
    for (const e of this.validEvents) {
      const meaningful = isMeaningfulProgress(e, latestMeaningful);
      e.isMeaningfulProgress = meaningful;
      if (meaningful) {
        latestMeaningful = e;
        meaningfulCount++;
      }
    }

    // ---- terminal flags ----
    const isDelivered = this.validEvents.some((e) => e.phase === "DELIVERED");
    const isReturned = this.validEvents.some((e) => e.phase === "RETURNED");
    const isCancelled = this.validEvents.some((e) => e.phase === "CANCELLED");
    const isTerminal = isDelivered || isReturned || isCancelled;

    // ---- legacy latestMovement (kept for EDI mapping / evidence) ----
    const legacyMovement = new Set([
      "PICKED_UP",
      "IN_TRANSIT",
      "AT_TERMINAL",
      "OUT_FOR_DELIVERY",
    ]);
    let latestMovement: ValidEvent | undefined;
    for (let i = this.validEvents.length - 1; i >= 0; i--) {
      if (legacyMovement.has(this.validEvents[i].canonicalStatus)) {
        latestMovement = this.validEvents[i];
        break;
      }
    }

    // ---- latest commitment (event with commitment closest to the end) ----
    let latestCommitment: DeliveryCommitment | undefined;
    for (let i = this.validEvents.length - 1; i >= 0; i--) {
      if (this.validEvents[i].commitment) {
        latestCommitment = this.validEvents[i].commitment;
        break;
      }
    }

    // ---- latest unresolved exception ----
    // Scan forward: for each non-NORMAL condition, record it; a later
    // normal-movement event clears TRANSIENT categories. PERSISTENT
    // categories (damage, loss, refused) never clear until they're
    // superseded by a stronger PERSISTENT category or the shipment
    // reaches a trustworthy terminal state.
    let openException: UnresolvedException | undefined;
    for (const e of this.validEvents) {
      if (e.operationalCondition !== "NORMAL") {
        const cat = exceptionCategoryCatalogue[e.operationalCondition];
        // Do not downgrade a PERSISTENT exception with a later
        // TRANSIENT one, but do upgrade a TRANSIENT to a PERSISTENT.
        if (
          !openException ||
          openException.resolution === "TRANSIENT" ||
          cat.resolution === "PERSISTENT"
        ) {
          openException = {
            event: e,
            condition: e.operationalCondition,
            resolution: cat.resolution,
          };
        }
      } else if (
        e.isMeaningfulProgress &&
        openException?.resolution === "TRANSIENT"
      ) {
        openException = undefined;
      }
    }
    // A trustworthy terminal DELIVERED clears TRANSIENT exceptions
    // as well; PERSISTENT ones remain material and still surface.
    if (isDelivered && openException?.resolution === "TRANSIENT") {
      openException = undefined;
    }

    const hasException = openException !== undefined;

    // ---- contradictory histories ----
    const terminalEvents = this.validEvents.filter((e) =>
      isTerminalPhase(e.phase),
    );
    const uniqueTerminals = new Set(terminalEvents.map((e) => e.phase));
    const hasContradictoryTerminal = uniqueTerminals.size > 1;
    if (hasContradictoryTerminal) {
      warnings.push({
        code: "CONTRADICTORY_TERMINAL_STATES",
        eventIds: terminalEvents.map((e) => e.eventId),
      });
    }

    // DELIVERED followed by any non-terminal event, ignoring exact
    // duplicate DELIVERED scans and later DELIVERED refreshes.
    let firstDeliveredIndex = -1;
    for (let i = 0; i < this.validEvents.length; i++) {
      if (this.validEvents[i].phase === "DELIVERED") {
        firstDeliveredIndex = i;
        break;
      }
    }
    const deliveredThenNonTerminalIds: string[] = [];
    if (firstDeliveredIndex !== -1) {
      const deliveredEvent = this.validEvents[firstDeliveredIndex];
      for (let i = firstDeliveredIndex + 1; i < this.validEvents.length; i++) {
        const e = this.validEvents[i];
        if (isTerminalPhase(e.phase)) continue;
        deliveredThenNonTerminalIds.push(e.eventId);
        if (!warnings.some((w) => w.code === "DELIVERED_THEN_NONTERMINAL")) {
          warnings.push({
            code: "DELIVERED_THEN_NONTERMINAL",
            eventIds: [deliveredEvent.eventId, e.eventId],
          });
        }
      }
    }
    const hasDeliveredThenNonTerminal = deliveredThenNonTerminalIds.length > 0;

    // Legacy warning name (STATUS_REGRESSION) preserved for existing
    // observability code that greps for it.
    if (isTerminal && latestEvent && !isTerminalPhase(latestEvent.phase)) {
      warnings.push({
        code: "STATUS_REGRESSION",
        message: "Shipment moved after terminal state",
      });
    }

    if (eventCount === 1) {
      warnings.push({
        code: "SINGLE_EVENT",
        message: "Only one valid event; chronology is ambiguous",
      });
    }
    if (!isDelivered && meaningfulCount === 0) {
      warnings.push({
        code: "NO_MEANINGFUL_PROGRESS",
        message: "Shipment has no meaningful physical-progress event",
      });
    }

    return {
      firstEvent,
      latestEvent,
      latestMeaningfulProgress: latestMeaningful,
      latestMovement,
      latestCommitment,
      latestUnresolvedException: openException,
      eventCount,
      duplicateCount,
      meaningfulProgressCount: meaningfulCount,
      isTerminal,
      isDelivered,
      isReturned,
      isCancelled,
      hasException,
      hasAnyMeaningfulProgress: meaningfulCount > 0,
      hasSufficientChronology: eventCount >= 2 && !!latestMeaningful,
      latestLocation: latestEvent?.location,
      hasContradictoryTerminal,
      hasDeliveredThenNonTerminal,
      deliveredThenNonTerminalEventIds: deliveredThenNonTerminalIds,
      warnings,
    };
  }
}
