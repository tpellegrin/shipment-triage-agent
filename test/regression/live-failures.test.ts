import { describe, it, expect, vi } from "vitest";
import { TrackingDetailSchema } from "domain/enrichment";
import { GeminiClassifier } from "ai/providers/gemini";
import { RateLimiter } from "ai/rate-limiter";
import { CandidateProcessor } from "application/candidate-processor";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { FixedClock } from "shared/clock";

// Mock @google/genai
vi.mock("@google/genai", () => {
  return {
    GoogleGenAI: vi.fn().mockImplementation(() => ({
      models: {
        generateContent: vi.fn(),
      },
    })),
  };
});

describe("Regression: Observed Live Failures", () => {
  describe("Tracking Schema", () => {
    it("should normalize null values to undefined in tracking schema", () => {
      const payload = {
        shipmentId: "SHP-1",
        scac: null,
        currentStatus: "IN_TRANSIT",
        statusReason: null,
        lastEventTime: null,
        estimatedDeliveryDate: null,
        exceptionNotes: null,
        destination: null,
      };

      const result = TrackingDetailSchema.parse(payload);
      expect(result.scac).toBeUndefined();
      expect(result.statusReason).toBeUndefined();
      expect(result.lastEventTime).toBeUndefined();
      expect(result.estimatedDeliveryDate).toBeUndefined();
      expect(result.exceptionNotes).toBeUndefined();
      expect(result.destination).toBeUndefined();
    });

    it("should handle missing optional fields in tracking schema", () => {
      const payload = {
        shipmentId: "SHP-1",
        currentStatus: "DELIVERED",
      };

      const result = TrackingDetailSchema.parse(payload);
      expect(result.shipmentId).toBe("SHP-1");
      expect(result.currentStatus).toBe("DELIVERED");
      expect(result.scac).toBeUndefined();
    });

    it("should reject structural corruption (currentStatus as number)", () => {
      const payload = {
        shipmentId: "SHP-1",
        currentStatus: 123,
      };

      const result = TrackingDetailSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });

    it("should reject structural corruption (scanHistory as string)", () => {
      const payload = {
        shipmentId: "SHP-1",
        currentStatus: "IN_TRANSIT",
        scanHistory: "some string",
      };

      const result = TrackingDetailSchema.safeParse(payload);
      expect(result.success).toBe(false);
    });
  });

  describe("Gemini Request Shape", () => {
    it("should place signal in config, not at top level", async () => {
      const { GoogleGenAI } = await import("@google/genai");
      const mockGenerateContent = vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    category: "DELAY",
                    severity: "LOW",
                    recommendedAction: "MONITOR",
                    shouldEscalateToCarrier: false,
                    rationale: "test",
                    evidenceEventIds: ["evt-1"],
                    confidence: 0.9,
                  }),
                },
              ],
            },
          },
        ],
      });

      const mockClient = {
        models: {
          generateContent: mockGenerateContent,
        },
      };
      (GoogleGenAI as any).mockImplementation(() => mockClient);

      const limiter = new RateLimiter({
        maxConcurrency: 1,
        minIntervalMs: 0,
      });
      const classifier = new GeminiClassifier({
        apiKey: "api-key",
        modelName: "gemini-1.5-flash",
        limiter,
      });
      await classifier.classify({
        shipment: {
          shipmentId: "SHP-1",
          carrier: "UPS",
          events: [],
          triggerReasons: [],
          enrichmentStatus: "TRUSTED",
        },
        context: { asOf: "2026-07-22T15:57:00Z" },
      });

      const callArgs = mockGenerateContent.mock.calls[0][0];
      expect(callArgs.signal).toBeUndefined();
      expect(callArgs.config.abortSignal).toBeDefined();
    });
  });

  describe("Candidate Processor", () => {
    it("should skip Gemini classification when enrichment is untrusted", async () => {
      const clock = new FixedClock(new Date());
      const mockTrackingClient = {
        enrich: vi.fn().mockResolvedValue({
          kind: "UNTRUSTED",
          reason: "Malformed payload",
          attempts: [],
        }),
      };
      const mockSafeClassifier = {
        classify: vi.fn(),
      };
      const mockTrustPolicy = {
        assess: vi.fn().mockReturnValue({
          kind: "UNTRUSTED",
          reason: "Malformed payload",
          warnings: [],
        }),
      };

      const processor = new CandidateProcessor({
        trackingClient: mockTrackingClient as any,
        safeClassifier: mockSafeClassifier as any,
        trustPolicy: mockTrustPolicy as any,
        escalationFactory: {} as any,
        controlNumberProvider: {} as any,
        clock,
        runId: "test-run",
      });

      const timeline = new ShipmentTimeline("SHP-1", "UPSN", []);
      const triggerDecision = {
        triggerOutcome: "CANDIDATE" as const,
        reasons: [],
      };

      const result = await processor.process(timeline, triggerDecision);

      expect(mockSafeClassifier.classify).not.toHaveBeenCalled();
      expect(result.finalDisposition).toBe("HUMAN_REVIEW");
      expect(result.classification?.rationale).toContain(
        "Skipping Gemini classification",
      );
    });
  });
});
