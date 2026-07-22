import { describe, it, expect } from "vitest";
import { parseProviderError, clampRetryAfterMs } from "ai/provider-errors";

describe("parseProviderError", () => {
  it("classifies 429 with structured RetryInfo as RATE_LIMITED", () => {
    const err = {
      status: 429,
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.RetryInfo",
            retryDelay: "45s",
          },
        ],
      },
    };
    const parsed = parseProviderError(err);
    expect(parsed.kind).toBe("RATE_LIMITED");
    expect(parsed.status).toBe(429);
    expect(parsed.retryAfterMs).toBe(45000);
    expect(parsed.isTemporary).toBe(true);
  });

  it("classifies daily/PerDay quota as QUOTA_EXHAUSTED", () => {
    const err = {
      status: 429,
      error: {
        status: "RESOURCE_EXHAUSTED",
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.QuotaFailure",
            violations: [{ quotaMetric: "generate_content_free_tier_PerDay" }],
          },
        ],
      },
    };
    const parsed = parseProviderError(err);
    expect(parsed.kind).toBe("QUOTA_EXHAUSTED");
    expect(parsed.isHardQuota).toBe(true);
    expect(parsed.isTemporary).toBe(false);
  });

  it("reads Retry-After header when structured details are absent", () => {
    const parsed = parseProviderError({
      status: 429,
      headers: { "Retry-After": "30" },
      message: "rate limited",
    });
    expect(parsed.kind).toBe("RATE_LIMITED");
    expect(parsed.retryAfterMs).toBe(30000);
  });

  it("falls back to textual retry hint", () => {
    const parsed = parseProviderError({
      status: 429,
      message: "please retry in 20 seconds",
    });
    expect(parsed.retryAfterMs).toBe(20000);
  });

  it("classifies 401 as AUTHENTICATION_FAILED and non-temporary", () => {
    const parsed = parseProviderError({ status: 401 });
    expect(parsed.kind).toBe("AUTHENTICATION_FAILED");
    expect(parsed.isTemporary).toBe(false);
  });

  it("classifies 400 as INVALID_REQUEST (caller bug, not throttling)", () => {
    const parsed = parseProviderError({ status: 400 });
    expect(parsed.kind).toBe("INVALID_REQUEST");
    expect(parsed.isTemporary).toBe(false);
  });

  it("classifies AbortError as TIMEOUT", () => {
    const err = Object.assign(new Error("aborted"), { name: "AbortError" });
    const parsed = parseProviderError(err);
    expect(parsed.kind).toBe("TIMEOUT");
    expect(parsed.isTemporary).toBe(true);
  });

  it("returns UNKNOWN_PROVIDER_FAILURE for unrecognized errors", () => {
    const parsed = parseProviderError(new Error("weird"));
    expect(parsed.kind).toBe("UNKNOWN_PROVIDER_FAILURE");
  });

  it("clamps excessive retry delays to configured ceiling", () => {
    expect(clampRetryAfterMs(120000, 60000)).toBe(60000);
    expect(clampRetryAfterMs(5000, 60000)).toBe(5000);
    expect(clampRetryAfterMs(undefined, 60000)).toBeUndefined();
    expect(clampRetryAfterMs(-1, 60000)).toBe(0);
  });
});
