import { describe, it, expect } from "vitest";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";

describe("Ingestion & Normalization", () => {
  const normalizer = new EventNormalizer();
  const aggregator = new ShipmentAggregator();

  it("should normalize UPSN events correctly", () => {
    const raw = {
      shipmentId: "SHP-00042",
      scac: "UPSN",
      statusCode: "EX",
      statusText: "Exception",
      ts: "2026-06-29T06:00:00Z",
      city: "Columbus",
      state: "OH",
    };
    const normalized = normalizer.normalize(raw, 1);
    expect(normalized.kind).toBe("VALID");
    if (normalized.kind === "VALID") {
      expect(normalized.shipmentId).toBe("SHP-00042");
      expect(normalized.carrier).toBe("UPSN");
      expect(normalized.canonicalStatus).toBe("EXCEPTION");
      expect(normalized.location?.city).toBe("Columbus");
    }
  });

  it("should normalize ESTE events with custom date format and timezone offset", () => {
    const raw = {
      pro_number: "SHP-00019",
      scac: "ESTE",
      status: "DELAYED - WEATHER",
      datetime: "06/28/2026 09:00",
      terminal: "Phoenix, AZ",
    };
    const normalized = normalizer.normalize(raw, 1);
    expect(normalized.kind).toBe("VALID");
    if (normalized.kind === "VALID") {
      expect(normalized.shipmentId).toBe("SHP-00019");
      // 09:00 Eastern (UTC-5) -> 14:00 UTC
      expect(normalized.timestamp.toISOString()).toBe(
        "2026-06-28T14:00:00.000Z",
      );
      expect(normalized.canonicalStatus).toBe("EXCEPTION");
    }
  });

  it("should handle invalid timestamps as UNPARSEABLE", () => {
    const raw = {
      shipmentId: "S1",
      scac: "UPSN",
      ts: "invalid-date",
    };
    const normalized = normalizer.normalize(raw, 1);
    expect(normalized.kind).toBe("UNPARSEABLE");

    const timelines = aggregator.aggregate([normalized]);
    const s1 = timelines.get("S1")!;
    expect(s1.facts.eventCount).toBe(0);
    expect(s1.facts.warnings).toContainEqual(
      expect.objectContaining({ code: "UNPARSEABLE_EVENTS", count: 1 }),
    );
  });

  it("should group and sort events by shipment", () => {
    const events = [
      normalizer.normalize(
        {
          shipmentId: "S1",
          scac: "UPSN",
          ts: "2026-06-29T10:00:00Z",
          statusText: "A",
        },
        1,
      ),
      normalizer.normalize(
        {
          shipmentId: "S1",
          scac: "UPSN",
          ts: "2026-06-29T09:00:00Z",
          statusText: "B",
        },
        2,
      ),
    ];
    const timelines = aggregator.aggregate(events);
    const s1 = timelines.get("S1")!;
    expect(s1.events[0].kind).toBe("VALID");
    expect(s1.events[1].kind).toBe("VALID");
    if (s1.events[0].kind === "VALID" && s1.events[1].kind === "VALID") {
      expect(s1.events[0].rawStatus).toBe("B");
      expect(s1.events[1].rawStatus).toBe("A");
    }
  });

  it("should detect terminal states and duplicates", () => {
    const events = [
      normalizer.normalize(
        {
          shipmentId: "S1",
          scac: "UPSN",
          ts: "2026-06-29T09:00:00Z",
          statusCode: "PU",
        },
        1,
      ),
      normalizer.normalize(
        {
          shipmentId: "S1",
          scac: "UPSN",
          ts: "2026-06-29T10:00:00Z",
          statusCode: "DL",
        },
        2,
      ),
      normalizer.normalize(
        {
          shipmentId: "S1",
          scac: "UPSN",
          ts: "2026-06-29T10:00:00Z",
          statusCode: "DL",
        },
        2,
      ), // Duplicate (same sourceLine)
    ];
    const timelines = aggregator.aggregate(events);
    const s1 = timelines.get("S1")!;
    expect(s1.facts.isTerminal).toBe(true);
    expect(s1.facts.isDelivered).toBe(true);
    expect(s1.facts.duplicateCount).toBe(1);
  });
});
