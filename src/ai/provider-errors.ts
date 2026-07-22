/**
 * Provider-error parser for @google/genai failures.
 *
 * The parser extracts a small set of typed, operationally useful facts
 * from provider errors without ever exposing the full raw body at
 * normal log levels. It never returns free-form provider text as part
 * of the classified failure — only stable fields (kind, status, model,
 * retryAfterMs, quotaMetric).
 *
 * Rate-limit information may arrive in several shapes:
 *   1. `error.error.details[]` may contain a `RetryInfo` with a
 *      Duration-encoded `retryDelay` (e.g. "45s" or "45.2s").
 *   2. `error.error.details[]` may contain a `QuotaFailure` describing
 *      the metric (per-minute request cap vs. daily quota).
 *   3. A `Retry-After` HTTP header (seconds or HTTP-date) may be exposed
 *      via `error.headers` or `error.response.headers`.
 *   4. As a defensive fallback, textual "retry in N seconds" hints.
 *
 * Only structured metadata is preferred; textual parsing is the last
 * resort and results are clamped to a safe cap by the caller.
 */

export type GeminiFailureKind =
  | "RATE_LIMITED"
  | "QUOTA_EXHAUSTED"
  | "TIMEOUT"
  | "AUTHENTICATION_FAILED"
  | "MODEL_UNAVAILABLE"
  | "INVALID_REQUEST"
  | "TRANSIENT_PROVIDER_FAILURE"
  | "INVALID_RESPONSE"
  | "UNKNOWN_PROVIDER_FAILURE";

export interface ParsedProviderError {
  kind: GeminiFailureKind;
  status?: number;
  providerStatus?: string;
  quotaMetric?: string;
  retryAfterMs?: number;
  isTemporary: boolean;
  /**
   * True if evidence suggests a hard project/daily quota rather than a
   * short rolling-window rate limit.
   */
  isHardQuota: boolean;
  message?: string;
}

const HARD_QUOTA_HINTS = [
  "PerDay",
  "per day",
  "daily",
  "generate_content_free_tier_input_token_count",
];

export function parseProviderError(err: unknown): ParsedProviderError {
  const anyErr = err as any;
  const status: number | undefined =
    anyErr?.status ?? anyErr?.statusCode ?? anyErr?.error?.code;
  const providerStatus: string | undefined =
    anyErr?.error?.status ?? anyErr?.status?.toString?.();
  const message: string | undefined = anyErr?.message;
  const isAbort = anyErr?.name === "AbortError";

  if (isAbort) {
    return { kind: "TIMEOUT", isTemporary: true, isHardQuota: false, message };
  }

  const details: any[] = Array.isArray(anyErr?.error?.details)
    ? anyErr.error.details
    : [];

  const retryAfterMs = extractRetryAfterMs(anyErr, details);
  const quotaMetric = extractQuotaMetric(details);

  const looksHardQuota =
    !!quotaMetric && HARD_QUOTA_HINTS.some((h) => quotaMetric.includes(h));

  // 401/403 → auth
  if (status === 401 || status === 403) {
    return {
      kind: "AUTHENTICATION_FAILED",
      status,
      providerStatus,
      isTemporary: false,
      isHardQuota: false,
      message,
    };
  }

  // 429 → rate limited or quota exhausted
  if (status === 429 || providerStatus === "RESOURCE_EXHAUSTED") {
    return {
      kind: looksHardQuota ? "QUOTA_EXHAUSTED" : "RATE_LIMITED",
      status: status ?? 429,
      providerStatus: providerStatus ?? "RESOURCE_EXHAUSTED",
      quotaMetric,
      retryAfterMs,
      isTemporary: !looksHardQuota,
      isHardQuota: looksHardQuota,
      message,
    };
  }

  // 400 / INVALID_ARGUMENT → caller bug, not transient
  if (status === 400 || providerStatus === "INVALID_ARGUMENT") {
    return {
      kind: "INVALID_REQUEST",
      status,
      providerStatus,
      isTemporary: false,
      isHardQuota: false,
      message,
    };
  }

  // 404 / NOT_FOUND (model) → unavailable
  if (status === 404 || providerStatus === "NOT_FOUND") {
    return {
      kind: "MODEL_UNAVAILABLE",
      status,
      providerStatus,
      isTemporary: false,
      isHardQuota: false,
      message,
    };
  }

  // 5xx → transient provider failure
  if (typeof status === "number" && status >= 500 && status < 600) {
    return {
      kind: "TRANSIENT_PROVIDER_FAILURE",
      status,
      providerStatus,
      retryAfterMs,
      isTemporary: true,
      isHardQuota: false,
      message,
    };
  }

  // Empty/malformed response body
  if (
    typeof message === "string" &&
    (message.includes("Empty response") || message.includes("Unexpected token"))
  ) {
    return {
      kind: "INVALID_RESPONSE",
      isTemporary: true,
      isHardQuota: false,
      message,
    };
  }

  return {
    kind: "UNKNOWN_PROVIDER_FAILURE",
    status,
    providerStatus,
    isTemporary: false,
    isHardQuota: false,
    message,
  };
}

function extractRetryAfterMs(
  err: any,
  details: any[],
): number | undefined {
  // 1. Structured RetryInfo detail.
  for (const detail of details) {
    const type =
      detail?.["@type"] ?? detail?.type ?? detail?.["@_type"] ?? "";
    if (
      typeof type === "string" &&
      type.includes("RetryInfo") &&
      typeof detail?.retryDelay === "string"
    ) {
      const parsed = parseDurationString(detail.retryDelay);
      if (parsed !== undefined) return parsed;
    }
  }

  // 2. HTTP Retry-After header.
  const headers =
    err?.headers ?? err?.response?.headers ?? err?.response?.headers?.raw?.();
  const raw = getHeader(headers, "retry-after");
  if (raw) {
    const asNumber = Number(raw);
    if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber * 1000;
    const asDate = Date.parse(raw);
    if (Number.isFinite(asDate)) {
      const delta = asDate - Date.now();
      if (delta > 0) return delta;
    }
  }

  // 3. Textual fallback ("retry in 45s", "please retry after 30 seconds").
  const message: string = err?.message ?? "";
  const textMatch = message.match(/retry[^0-9]*(\d+(?:\.\d+)?)\s*(s|sec|seconds)?/i);
  if (textMatch) {
    const n = Number(textMatch[1]);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }

  return undefined;
}

function extractQuotaMetric(details: any[]): string | undefined {
  for (const detail of details) {
    const type = detail?.["@type"] ?? detail?.type ?? "";
    if (typeof type === "string" && type.includes("QuotaFailure")) {
      const violations = Array.isArray(detail?.violations)
        ? detail.violations
        : [];
      const metric = violations[0]?.quotaMetric ?? violations[0]?.quotaId;
      if (typeof metric === "string") return metric;
    }
  }
  return undefined;
}

function parseDurationString(value: string): number | undefined {
  // Accept "45s", "45.2s", or plain seconds like "45".
  const match = value.trim().match(/^(\d+(?:\.\d+)?)s?$/);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.round(seconds * 1000);
}

function getHeader(headers: any, name: string): string | undefined {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    return value ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) {
      const value = (headers as Record<string, unknown>)[key];
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

/** Clamp `retryAfterMs` to a caller-provided ceiling. */
export function clampRetryAfterMs(
  retryAfterMs: number | undefined,
  maxMs: number,
): number | undefined {
  if (retryAfterMs === undefined) return undefined;
  if (retryAfterMs < 0) return 0;
  return Math.min(retryAfterMs, maxMs);
}
