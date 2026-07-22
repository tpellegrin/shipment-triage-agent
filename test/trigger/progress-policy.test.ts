import { describe, expect, it } from "vitest";
import { isMeaningfulProgress } from "trigger/progress-policy";
import { NormalizedEvent } from "domain/normalized-event";
import { OperationalCondition, ShipmentPhase } from "trigger/rules-policy";

function ev(over: {
  phase: ShipmentPhase;
  condition?: OperationalCondition;
  ts: string;
  id?: string;
  city?: string;
}): Extract<NormalizedEvent, { kind: "VALID" }> {
  return {
    kind: "VALID",
    eventId: over.id ?? over.ts,
    shipmentId: "S1",
    carrier: "UPSN",
    canonicalStatus: "IN_TRANSIT",
    phase: over.phase,
    operationalCondition: over.condition ?? "NORMAL",
    rawStatus: "test",
    timestamp: new Date(over.ts),
    sourceLine: 1,
    rawEvent: {},
    warnings: [],
    location: over.city ? { city: over.city } : undefined,
  };
}

describe("isMeaningfulProgress", () => {
  it("first NORMAL progress-phase event is meaningful", () => {
    expect(
      isMeaningfulProgress(
        ev({ phase: "IN_TRANSIT", ts: "2026-06-22T10:00Z" }),
        undefined,
      ),
    ).toBe(true);
  });

  it("EXCEPTION-condition events never qualify", () => {
    expect(
      isMeaningfulProgress(
        ev({
          phase: "IN_TRANSIT",
          condition: "WEATHER_DELAY",
          ts: "2026-06-22T10:00Z",
        }),
        undefined,
      ),
    ).toBe(false);
  });

  it("UNKNOWN phase never qualifies", () => {
    expect(
      isMeaningfulProgress(
        ev({ phase: "UNKNOWN", ts: "2026-06-22T10:00Z" }),
        undefined,
      ),
    ).toBe(false);
  });

  it("forward phase transition counts", () => {
    const prev = ev({ phase: "IN_TRANSIT", ts: "2026-06-22T10:00Z" });
    const next = ev({ phase: "OUT_FOR_DELIVERY", ts: "2026-06-23T10:00Z" });
    expect(isMeaningfulProgress(next, prev)).toBe(true);
  });

  it("same phase + same location = duplicate scan, NOT progress", () => {
    const prev = ev({
      phase: "IN_TRANSIT",
      ts: "2026-06-22T10:00Z",
      city: "Reno",
    });
    const next = ev({
      phase: "IN_TRANSIT",
      ts: "2026-06-22T12:00Z",
      city: "Reno",
    });
    expect(isMeaningfulProgress(next, prev)).toBe(false);
  });

  it("same phase + new location = network movement, counts as progress", () => {
    const prev = ev({
      phase: "IN_TRANSIT",
      ts: "2026-06-22T10:00Z",
      city: "Reno",
    });
    const next = ev({
      phase: "IN_TRANSIT",
      ts: "2026-06-23T10:00Z",
      city: "Salt Lake City",
    });
    expect(isMeaningfulProgress(next, prev)).toBe(true);
  });

  it("backward phase transitions do not count as forward progress", () => {
    const prev = ev({ phase: "OUT_FOR_DELIVERY", ts: "2026-06-22T10:00Z" });
    const next = ev({ phase: "IN_TRANSIT", ts: "2026-06-23T10:00Z" });
    expect(isMeaningfulProgress(next, prev)).toBe(false);
  });
});
