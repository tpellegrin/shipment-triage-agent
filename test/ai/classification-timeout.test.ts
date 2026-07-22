import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the SDK *before* importing the classifier. Every test controls
// the mock via `mockGenerateContent`.
const mockGenerateContent = vi.fn();
vi.mock("@google/genai", () => ({
  GoogleGenAI: class {
    models = { generateContent: mockGenerateContent };
  },
}));

import { GeminiClassifier } from "ai/providers/gemini";
import { RateLimiter } from "ai/rate-limiter";
import { ClassificationTimeoutError } from "ai/classification-timing";
import { ClassificationInput } from "domain/classification";

/**
 * Deterministic coverage for the phase-precise classifier timeouts.
 * We do not want any of these to hit the real Gemini SDK; we mock the
 * `@google/genai` module and steer each attempt through a specific
 * failure path.
 */

function inputFor(shipmentId = "SHP-TEST"): ClassificationInput {
  return {
    shipment: {
      shipmentId,
      carrier: "TEST_CARRIER",
      events: [
        {
          eventId: "e1",
          timestamp: "2026-07-20T00:00:00.000Z",
          status: "IN_TRANSIT",
        },
      ],
      triggerReasons: [{ ruleCode: "STALLED", description: "no progress" }],
      enrichmentStatus: "TRUSTED",
    },
    context: { asOf: "2026-07-22T00:00:00.000Z" },
  };
}

function successfulResponse() {
  return {
    candidates: [
      {
        content: {
          parts: [
            {
              text: JSON.stringify({
                category: "DELAY",
                severity: "MEDIUM",
                recommendedAction: "MONITOR",
                shouldEscalateToCarrier: false,
                rationale: "ok",
                evidenceEventIds: ["e1"],
                confidence: 0.9,
              }),
            },
          ],
        },
      },
    ],
  };
}

describe("GeminiClassifier phase-precise timeouts", () => {
  beforeEach(() => {
    mockGenerateContent.mockReset();
  });

  it("emits PROVIDER_REQUEST_TIMEOUT when the provider request itself aborts", async () => {
    mockGenerateContent.mockImplementationOnce(({ config }: any) => {
      return new Promise((_, reject) => {
        const listener = () => {
          const err = new Error("Aborted");
          (err as any).name = "AbortError";
          reject(err);
        };
        config.abortSignal.addEventListener("abort", listener, { once: true });
      });
    });

    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const classifier = new GeminiClassifier({
      apiKey: "test",
      modelName: "test-model",
      limiter,
      requestTimeoutMs: 20, // very short: forces PROVIDER_REQUEST_TIMEOUT
      overallDeadlineMs: 5000,
      maxAttempts: 1,
    });

    await expect(classifier.classify(inputFor())).rejects.toMatchObject({
      name: "ClassificationTimeoutError",
      category: "PROVIDER_REQUEST_TIMEOUT",
    });
  });

  it("emits CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED when a shared cooldown outlasts the overall deadline", async () => {
    // The mock is never called because the cooldown gate rejects us
    // before we start the provider request.
    mockGenerateContent.mockImplementation(async () => successfulResponse());

    let virtualNow = 0;
    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 0,
      now: () => virtualNow,
      // Simulate the wait: advance virtual time instead of really
      // sleeping so the test stays fast.
      sleep: async (ms: number) => {
        virtualNow += ms;
      },
    });
    // Block the limiter far past the overall deadline.
    limiter.blockUntil(999_999_999);

    const classifier = new GeminiClassifier({
      apiKey: "test",
      modelName: "test-model",
      limiter,
      requestTimeoutMs: 45_000,
      overallDeadlineMs: 500, // tiny budget
      maxAttempts: 1,
      now: () => virtualNow,
    });

    await expect(classifier.classify(inputFor())).rejects.toMatchObject({
      name: "ClassificationTimeoutError",
      category: "CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED",
    });
    // Provider was never called: cooldown gate blocked the request.
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  it("emits RUN_ABORTED when the run-scoped signal fires before the provider call", async () => {
    mockGenerateContent.mockImplementation(async () => successfulResponse());

    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const controller = new AbortController();
    controller.abort();

    const classifier = new GeminiClassifier({
      apiKey: "test",
      modelName: "test-model",
      limiter,
      requestTimeoutMs: 1000,
      overallDeadlineMs: 5000,
      maxAttempts: 1,
      signal: controller.signal,
    });

    await expect(classifier.classify(inputFor())).rejects.toMatchObject({
      name: "ClassificationTimeoutError",
      category: "RUN_ABORTED",
    });
    expect(mockGenerateContent).not.toHaveBeenCalled();
  });

  it("records timing on a successful attempt with provider, parse and validation latency", async () => {
    mockGenerateContent.mockImplementation(async () => successfulResponse());

    const timings: any[] = [];
    const limiter = new RateLimiter({
      maxConcurrency: 1,
      minIntervalMs: 0,
    });
    const classifier = new GeminiClassifier({
      apiKey: "test",
      modelName: "test-model",
      limiter,
      requestTimeoutMs: 5000,
      overallDeadlineMs: 10000,
      maxAttempts: 1,
      onAttemptComplete: (t) => timings.push(t),
    });

    const result = await classifier.classify(inputFor());
    expect(result.category).toBe("DELAY");
    expect(timings).toHaveLength(1);
    const t = timings[0];
    expect(t.enqueuedAt).toBeTruthy();
    expect(t.permitAcquiredAt).toBeTruthy();
    expect(t.providerRequestStartedAt).toBeTruthy();
    expect(t.providerResponseReceivedAt).toBeTruthy();
    expect(t.parsingCompletedAt).toBeTruthy();
    expect(t.validationCompletedAt).toBeTruthy();
    expect(t.attempt).toBe(1);
    expect(t.requestTimeoutMs).toBe(5000);
    expect(t.overallDeadlineMs).toBe(10000);
  });

  it("ClassificationTimeoutError carries the raw timing snapshot", () => {
    const err = new ClassificationTimeoutError("PROVIDER_REQUEST_TIMEOUT", {
      enqueuedAt: "2026-07-22T00:00:00.000Z",
      queueWaitMs: 0,
      cooldownWaitMs: 0,
      totalLatencyMs: 100,
      requestTimeoutMs: 100,
      overallDeadlineMs: 500,
      attempt: 1,
    });
    expect(err.category).toBe("PROVIDER_REQUEST_TIMEOUT");
    expect(err.timing.attempt).toBe(1);
  });
});
