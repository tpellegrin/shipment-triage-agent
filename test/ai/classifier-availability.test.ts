import { describe, it, expect } from "vitest";
import { ClassifierAvailabilityGate } from "ai/classifier-availability";
import { ParsedProviderError } from "ai/provider-errors";

function rateLimited(): ParsedProviderError {
  return {
    kind: "RATE_LIMITED",
    status: 429,
    providerStatus: "RESOURCE_EXHAUSTED",
    isTemporary: true,
    isHardQuota: false,
  };
}

function quotaExhausted(): ParsedProviderError {
  return {
    kind: "QUOTA_EXHAUSTED",
    status: 429,
    providerStatus: "RESOURCE_EXHAUSTED",
    isTemporary: false,
    isHardQuota: true,
  };
}

function authFailed(): ParsedProviderError {
  return {
    kind: "AUTHENTICATION_FAILED",
    status: 401,
    isTemporary: false,
    isHardQuota: false,
  };
}

describe("ClassifierAvailabilityGate", () => {
  it("starts AVAILABLE and lets calls proceed", () => {
    const gate = new ClassifierAvailabilityGate();
    expect(gate.current.kind).toBe("AVAILABLE");
    expect(gate.reserve()).toBeNull();
  });

  it("enters COOLDOWN on first rate limit with retry-after", () => {
    let now = 1_000_000;
    const gate = new ClassifierAvailabilityGate({ now: () => now });
    gate.recordFailure(rateLimited(), { retryAfterMs: 5000 });
    expect(gate.current.kind).toBe("COOLDOWN");
    // Auto-recovers once cooldown expires.
    now += 6000;
    expect(gate.current.kind).toBe("AVAILABLE");
  });

  it("markSuccess clears cooldown and rate-limit counter", () => {
    const gate = new ClassifierAvailabilityGate();
    gate.recordFailure(rateLimited(), { retryAfterMs: 5000 });
    gate.markSuccess();
    expect(gate.current.kind).toBe("AVAILABLE");
  });

  it("disables the run after repeated rate limits", () => {
    const gate = new ClassifierAvailabilityGate({ rateLimitThreshold: 3 });
    gate.recordFailure(rateLimited());
    gate.recordFailure(rateLimited());
    gate.recordFailure(rateLimited());
    expect(gate.current.kind).toBe("UNAVAILABLE_FOR_RUN");
  });

  it("disables immediately on authentication failure", () => {
    const gate = new ClassifierAvailabilityGate();
    gate.recordFailure(authFailed());
    const state = gate.current;
    expect(state.kind).toBe("UNAVAILABLE_FOR_RUN");
    if (state.kind === "UNAVAILABLE_FOR_RUN") {
      expect(state.reason).toBe("AUTHENTICATION_FAILED");
    }
    // Reserve blocks further calls.
    expect(gate.reserve()).not.toBeNull();
  });

  it("disables immediately on hard quota exhaustion", () => {
    const gate = new ClassifierAvailabilityGate();
    gate.recordFailure(quotaExhausted());
    const state = gate.current;
    expect(state.kind).toBe("UNAVAILABLE_FOR_RUN");
    if (state.kind === "UNAVAILABLE_FOR_RUN") {
      expect(state.reason).toBe("QUOTA_EXHAUSTED");
    }
  });

  it("records transitions for run summary", () => {
    const gate = new ClassifierAvailabilityGate();
    gate.recordFailure(rateLimited(), { retryAfterMs: 1000 });
    gate.recordFailure(quotaExhausted());
    const history = gate.history();
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history[history.length - 1].to).toBe("UNAVAILABLE_FOR_RUN");
  });
});
