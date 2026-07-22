import { NormalizedEvent } from "./normalized-event";

export type TimelineWarning =
  | { code: "UNPARSEABLE_EVENTS"; count: number }
  | { code: "STATUS_REGRESSION"; message: string }
  | { code: "CONTRADICTORY_TERMINAL_STATES"; eventIds: string[] };

export interface ShipmentFacts {
  firstEvent?: Extract<NormalizedEvent, { kind: "VALID" }>;
  latestEvent?: Extract<NormalizedEvent, { kind: "VALID" }>;
  latestMovement?: Extract<NormalizedEvent, { kind: "VALID" }>;
  eventCount: number;
  duplicateCount: number;
  isTerminal: boolean;
  isDelivered: boolean;
  isReturned: boolean;
  isCancelled: boolean;
  hasException: boolean;
  latestLocation?: Extract<NormalizedEvent, { kind: "VALID" }>["location"];
  hasContradictoryTerminal: boolean;
  warnings: TimelineWarning[];
}

export class ShipmentTimeline {
  public readonly validEvents: Extract<NormalizedEvent, { kind: "VALID" }>[];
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
      (e): e is Extract<NormalizedEvent, { kind: "VALID" }> =>
        e.kind === "VALID",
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

    // De-duplicate events. sourceLine is part of the key so genuinely distinct
    // feed rows are never collapsed even if they share status and timestamp.
    const seenEventKeys = new Set<string>();
    let duplicateCount = 0;
    this.validEvents.forEach((e) => {
      const key = `${e.timestamp.getTime()}-${e.canonicalStatus}-${e.rawStatus}-${e.sourceLine}`;
      if (seenEventKeys.has(key)) {
        duplicateCount++;
      }
      seenEventKeys.add(key);
    });

    const latestEvent = this.validEvents[this.validEvents.length - 1];
    const firstEvent = this.validEvents[0];

    const terminalStatuses = ["DELIVERED", "RETURNED", "CANCELLED"];
    const isDelivered = this.validEvents.some(
      (e) => e.canonicalStatus === "DELIVERED",
    );
    const isReturned = this.validEvents.some(
      (e) => e.canonicalStatus === "RETURNED",
    );
    const isCancelled = this.validEvents.some(
      (e) => e.canonicalStatus === "CANCELLED",
    );
    const isTerminal = isDelivered || isReturned || isCancelled;

    const hasException = this.validEvents.some(
      (e) => e.canonicalStatus === "EXCEPTION",
    );

    // Find latest movement (not just terminal or exception)
    const movementStatuses = [
      "PICKED_UP",
      "IN_TRANSIT",
      "AT_TERMINAL",
      "OUT_FOR_DELIVERY",
    ];
    const latestMovement = [...this.validEvents]
      .reverse()
      .find((e) => movementStatuses.includes(e.canonicalStatus));

    const terminalEvents = this.validEvents.filter((e) =>
      terminalStatuses.includes(e.canonicalStatus),
    );
    const uniqueTerminals = new Set(
      terminalEvents.map((e) => e.canonicalStatus),
    );
    const hasContradictoryTerminal = uniqueTerminals.size > 1;

    // Check for status regression (e.g. Delivered -> In Transit)
    if (
      isTerminal &&
      latestEvent &&
      !terminalStatuses.includes(latestEvent.canonicalStatus)
    ) {
      warnings.push({
        code: "STATUS_REGRESSION",
        message: "Shipment moved after terminal state",
      });
    }

    if (hasContradictoryTerminal) {
      warnings.push({
        code: "CONTRADICTORY_TERMINAL_STATES",
        eventIds: terminalEvents.map((e) => e.eventId),
      });
    }

    return {
      firstEvent,
      latestEvent,
      latestMovement,
      eventCount,
      duplicateCount,
      isTerminal,
      isDelivered,
      isReturned,
      isCancelled,
      hasException,
      latestLocation: latestEvent?.location,
      hasContradictoryTerminal,
      warnings,
    };
  }
}
