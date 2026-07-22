# Operational and Business Policies

## Deterministic Rules Engine

The trigger layer classifies every shipment timeline against five
rules. Every rule is table-driven from `src/trigger/rules-policy.ts`
(the single source of truth for thresholds, category catalogue and
priority bands). Rules never invent movement or exception vocabulary
of their own.

### Canonical event model

Each `NormalizedEvent` carries two orthogonal fields:

- `phase` — lifecycle position (`PRE_TRANSIT`, `IN_POSSESSION`,
  `IN_TRANSIT`, `AT_FACILITY`, `OUT_FOR_DELIVERY`, `DELIVERED`,
  `RETURNING`, `RETURNED`, `CANCELLED`, `UNKNOWN`).
- `operationalCondition` — health at this event (`NORMAL`, `DELAYED`,
  `HELD`, `DELIVERY_EXCEPTION`, `DAMAGED`, `LOST`, `ADDRESS_ISSUE`,
  `WEATHER_DELAY`, `MECHANICAL_DELAY`, `MISSED_APPOINTMENT`,
  `CONSIGNEE_UNAVAILABLE`, `REFUSED`, `UNKNOWN_EXCEPTION`).

Legacy `canonicalStatus` is preserved for the EDI mapper and the
classifier prompt but is never used to drive stall or overdue
decisions.

### Meaningful physical progress

`src/trigger/progress-policy.ts::isMeaningfulProgress` is the single
predicate every rule consults. It requires the event to be in a
progress phase, to have `NORMAL` operational condition, and to either
advance the phase or change location versus the previous meaningful
event. Duplicate scans, exception text and administrative refreshes
never qualify.

### Rules

- **CONTRADICTORY_TIMELINE** — multiple incompatible terminals or a
  strictly later non-terminal event after `DELIVERED`. Forces
  `HUMAN_REVIEW`; suppresses automatic carrier escalation.
- **EXPLICIT_EXCEPTION** — the most recent _unresolved_ non-`NORMAL`
  condition. Transient categories (`DELAYED`, `WEATHER_DELAY`,
  `HELD`, ...) are cleared by a later meaningful-progress scan;
  persistent categories (`DAMAGED`, `LOST`, `REFUSED`) survive
  intermediate movement.
- **OVERDUE** — a resolved delivery commitment (`PROMISED`, `SLA`,
  `APPT`) has elapsed by more than `overdue.gracePeriodHours`
  (default 12h). Date-only commitments are interpreted as end-of-day
  in a documented fallback timezone (`US/Central`); the assumption
  is preserved on every match.
- **STALLED** — no meaningful progress within a phase-aware threshold
  (default 72h for in-transit / at-facility / in-possession, 24h for
  out-for-delivery). Never fires without prior meaningful progress
  and never on a terminal shipment.
- **DATA_QUALITY** — only when the engine literally cannot proceed
  (all events unparseable, inconsistent shipment identity, all
  `UNKNOWN` phase).

### Precedence and suppression

`ExceptionDetector` centralizes cross-rule precedence:

1. `CONTRADICTORY_TIMELINE` always survives.
2. `DELIVERED` suppresses `OVERDUE` and `STALLED` while recording the
   suppression, so operators can audit "would-have-fired" cases.
3. Exception-only histories record an explicit `STALLED` suppression
   with reason `Exception-only history: no meaningful physical
progress ever recorded`.
4. `DATA_QUALITY` is downgraded to a suppression when a
   higher-signal rule already matched.

### Priority bands

The engine attaches a deterministic priority band
(`IMMEDIATE_REVIEW`, `REVIEW`, `MONITOR`) to every match, derived
from `exceptionCategoryCatalogue` and elapsed-severity. Downstream
disposition (LLM classification, EDI eligibility) reads this signal
without owning the decision itself.

### Reference-time policy

`src/shared/asof-resolver.ts` distinguishes:

- **LIVE** with an explicit `--as-of` / `AS_OF` — trusted verbatim.
- **LIVE** without asOf — system clock; if the latest feed event is
  older than `historical.warnAgeHours` (default 96h) a
  `historical_feed_detected` warning is emitted.
- **DEMO** without asOf — `rulesPolicy.demoAsOf`
  (`2026-07-01T12:00:00Z`), documented and reproducible.

The engine never silently rewrites the operator's asOf.

### Threshold sensitivity

`npm run analyze:rules -- --as-of <iso>` produces
`output/rule-analysis/baseline.json`,
`output/rule-analysis/report.json` and
`output/rule-analysis/report.md`. The report evaluates 48h/72h/96h
in-transit stall thresholds against multiple asOf values and includes
per-shipment stall detail. It is used to justify the default of 72h,
not to hunt for the count that "looks nice".

## AI Decision Policy

### LLM Responsibilities

- Interpreting carrier status text.
- Assigning severity based on the rubric.
- Recommending actions.
- Providing rationale.

### Prohibited LLM Responsibilities

- Parsing JSONL.
- Grouping events.
- Sorting timestamps.
- Determining if enrichment is trusted.
- Generating raw EDI text.

### Severity Rubric

- **LOW**: Minor delay, no risk of loss.
- **MEDIUM**: Meaningful delay, stalled movement.
- **HIGH**: Damage, strong loss indicators, return.
- **CRITICAL**: Confirmed loss, severe contradiction.

### Safety Policies

- Reject invalid evidence IDs.
- Block escalation for LOW severity or low confidence (<0.8).
- Force HUMAN_REVIEW for material conflicts (category: DATA_CONFLICT).
- Fallback to MANUAL_REVIEW on provider failure or policy violation.
- When enrichment is UNTRUSTED, skip Gemini classification and force HUMAN_REVIEW with a data quality rationale.

## Trust and Failure Policy

### Raw Feed

- Malformed lines are preserved and counted but don't stop the run.
- Events with unparseable timestamps are retained but excluded from chronological analysis.

### Tracking API

- Retries: 3 attempts for tracking API; 2 attempts (1 retry) for Gemini AI.
- Timeout: 10s per tracking attempt; 20s per Gemini attempt.
- Overall Deadline: 30s for the entire enrichment operation.
- Gemini Failure: Retry only transient HTTP errors (429, 5xx) and timeouts.
- Jitter algorithm: Full Jitter.
- Honor `Retry-After` header.
- Trust: enrichment must match shipment ID. Malformed structures (e.g. number where string expected) are UNTRUSTED.
- Normalization: Null values in optional tracking fields (e.g. `estimatedDeliveryDate`, `destination`) are normalized to `undefined` and do not invalidate the payload.

### Pipeline Failure Semantics

- Unexpected processing failures for a specific shipment cause a fallback to `HUMAN_REVIEW`.
- A stable error code is recorded in the shipment audit.
- The batch continues to process other shipments.

## EDI 214 Eligibility and Mapping Policy

### Structure

Follows X12 4010 standard.

- ISA/IEA (Interchange)
- GS/GE (Functional Group)
- ST/SE (Transaction Set)
- B10 (Reference Numbers)
- LX (Assigned Number)
- AT7 (Status Details)
- MS1 (Location)
- L11 (Business Instructions)

### Mappings

- `statusCode`: `SD` for delays/stalls, `BE` for other exceptions.
- `reasonCode`: Mapped from classification category (e.g., `A3` for DAMAGE, `BB` for DELAY).
- `occurredAt`: Uses the latest event timestamp from the timeline.

### Eligibility

- Only shipments with `CARRIER_ESCALATION` disposition generate EDI artifacts.
- UNTRUSTED enrichment or validation failures downgrade escalation to `HUMAN_REVIEW`.

### Limitations

- Not certified against a specific carrier's implementation guide.
- Uses placeholder sender/receiver IDs (AGENT/CARRIER).
- Control numbers are deterministic in demo mode and timestamp-based in live mode.

## Live classifier rate limits

- **Shared limiter.** Every Gemini call is scheduled through one
  process-wide limiter with configurable `GEMINI_MAX_CONCURRENCY` and
  `GEMINI_MIN_REQUEST_INTERVAL_MS`. Defaults target a 15 RPM free-tier
  profile but must be tuned per project and model.
- **Retry delay.** On HTTP 429 the parsed retry hint
  (`RetryInfo.retryDelay`, `Retry-After`, or a textual fallback) is
  applied to the shared cooldown, clamped to `GEMINI_MAX_RETRY_AFTER_MS`
  and to the classifier deadline. Retries never occur before the
  provider-requested wait elapses.
- **Run-scoped disablement.** After repeated rate limits, an
  authentication failure, or a hard project/daily quota, the classifier
  is disabled for the remainder of the run. Pending candidates receive
  a deterministic fallback classification with
  `PROVIDER_QUOTA_EXHAUSTED` / `PROVIDER_RATE_LIMITED` and the run
  emits a single `classifier_disabled_for_run` event.
- **No provider flooding.** Once disabled, no further Gemini requests
  are issued for that run, even for retries or new candidates.
- **Fallback invariants preserved.** Fallback classifications keep valid
  evidence event IDs, `confidence = 0`, `recommendedAction =
MANUAL_REVIEW`, no carrier escalation, and final disposition
  `HUMAN_REVIEW`.

## Stalled rule (rulePolicyVersion `v1`)

- **Meaningful progress required.** A shipment is stalled only when the
  timeline contains at least one prior _meaningful progress_ event
  (pickup, in-transit scan with a real physical movement, out-for-
  delivery, delivery attempt) followed by silence beyond the phase
  threshold. The stall clock is anchored to the latest meaningful
  event, not the latest arbitrary event.
- **Exception-only histories are not stalled.** If the only physical
  activity for a shipment is a carrier exception (weather, address
  issue, custody hold), the shipment is not marked stalled. The event
  that established the stall is always exposed in
  `stalled-manifest.json`.
- **Duplicate and administrative events do not reset the clock.**
  Duplicate scans and administrative-only events (label reprint,
  status message) do not qualify as meaningful progress.
- **Invalid timestamps do not establish or reset progress.** Events
  with unparseable or clearly implausible timestamps are excluded from
  the meaningful-progress ledger.
- **Terminal states short-circuit the rule.** Delivered, returned or
  cancelled shipments are never marked stalled.
- **Phase-specific thresholds.**
  - `IN_TRANSIT`: `stalledInTransitThresholdHours` (default 72h)
  - `OUT_FOR_DELIVERY`: `stalledOutForDeliveryThresholdHours` (default 24h)

## Classifier deadlines

- **Separate provider and overall deadlines.** The provider-request
  timeout (`GEMINI_REQUEST_TIMEOUT_MS`) applies only to the actual HTTP
  request. The overall classification deadline
  (`GEMINI_OVERALL_CLASSIFICATION_DEADLINE_MS`) covers queue wait,
  cooldown wait, provider request, parsing, and validation combined.
- **Queue wait does not consume the request budget.** A candidate that
  waits N seconds for a limiter permit still arrives at the provider
  with the full request-timeout budget available.
- **Cooldown wait does count against the overall deadline.** A long
  Retry-After can therefore produce a typed
  `CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED` result before any request is
  issued.
- **Typed timeout categories.** Ambiguous `TIMEOUT` logs are replaced
  by `CLASSIFIER_QUEUE_TIMEOUT`,
  `CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED`, `PROVIDER_REQUEST_TIMEOUT`,
  `OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED`, and `RUN_ABORTED`.
- **Client-side abort is not server-side cancellation.** The Gemini
  SDK's `AbortSignal` cancels the local promise. A timed-out request
  may still complete server-side and incur quota/billing; retries
  therefore remain bounded and never fire before the previous attempt
  is known to have ended locally.
