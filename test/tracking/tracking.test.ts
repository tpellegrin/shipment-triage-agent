import { describe, it, expect, vi } from "vitest";
import { TrackingClient } from "tracking/tracking-client";
import { FixedClock } from "shared/clock";

describe("Tracking Client", () => {
  const clock = new FixedClock(new Date());
  const config = {
    baseUrl: "https://api.test",
    apiKey: "test-key",
    timeoutMs: 1000,
    maxAttempts: 2,
    initialRetryDelayMs: 1,
  };

  it("should handle successful response", async () => {
    const mockResponse = {
      shipmentId: "SHP-1",
      scac: "UPSN",
      currentStatus: "IN_TRANSIT",
      lastEventTime: "2026-06-30T12:00:00Z",
    };

    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => mockResponse,
    });

    const client = new TrackingClient(config, clock);
    const result = await client.enrich("SHP-1");

    expect(result.kind).toBe("TRUSTED");
    if (result.kind === "TRUSTED") {
      expect(result.data.shipmentId).toBe("SHP-1");
    }
  });

  it("should handle 404", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
    });

    const client = new TrackingClient(config, clock);
    const result = await client.enrich("SHP-1");
    expect(result.kind).toBe("UNAVAILABLE");
    if (result.kind === "UNAVAILABLE") {
      expect(result.reason).toBe("Shipment not found");
    }
  });

  it("should retry on 500", async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: { get: () => null },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          shipmentId: "SHP-1",
          scac: "UPSN",
          currentStatus: "IN_TRANSIT",
          lastEventTime: "2026-06-30T12:00:00Z",
        }),
      });

    const client = new TrackingClient(config, clock);
    const result = await client.enrich("SHP-1");
    expect(result.kind).toBe("TRUSTED");
    expect(result.attempts.length).toBe(2);
  });
});
