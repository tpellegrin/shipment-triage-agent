# Engineering Decisions

Focused records of non-obvious choices. Each entry captures the context and the
rationale so a maintainer can revisit the trade-off later.

## 1. CLI as the primary interface

- **Context**: The system is a batch-oriented triage pipeline over a JSONL feed.
- **Decision**: Expose the workflow as a CLI (`src/cli.ts`) rather than an HTTP
  service. A service layer can be added later without changing the domain.

## 2. Deterministic triggers before LLM

- **Context**: LLM calls are expensive and non-deterministic.
- **Decision**: Only shipments matched by deterministic exception rules are
  forwarded to the classifier. Non-candidates never leave the deterministic
  pipeline.

## 3. Zod at every external boundary

- **Decision**: Parse JSONL input, tracking API responses, and LLM output with
  Zod schemas. Domain code never sees unvalidated shapes.

## 4. ESTE carrier timezone assumption

- **Context**: ESTE events use local time strings without offsets.
- **Decision**: Normalize ESTE timestamps as fixed Eastern Time (`-05:00`).
  This assumption is documented in `docs/POLICIES.md` and is the only place
  in the codebase where a carrier timezone is inferred.

## 5. Unparseable timestamps stay unparseable

- **Context**: Coercing unparseable timestamps to the Unix epoch would silently
  corrupt time-based business rules.
- **Decision**: `NormalizedEvent` is a discriminated union (`VALID` |
  `UNPARSEABLE`). Only `VALID` events participate in ordering, staleness,
  overdue and stalled rules. Malformed rows are retained for observability.

## 6. Bounded concurrency for candidate processing

- **Decision**: Enrichment and classification run through `p-limit` so a
  burst of candidates cannot exhaust the tracking provider or the LLM quota.

## 7. Deterministic jitter in retries

- **Context**: `Math.random()` makes retry behavior untestable.
- **Decision**: `RetryPolicy` accepts an injectable `RandomSource` so tests
  can pin jitter to a known sequence.

## 8. Demo mode is a first-class composition

- **Context**: Live mode depends on an external tracking provider and an LLM.
- **Decision**: `--demo` selects an in-process tracking adapter and a
  deterministic fake classifier so the full pipeline can be exercised
  offline with a fixed control number provider.

## 9. Post-model policy is deterministic

- **Decision**: All safety enforcement (evidence existence, escalation
  eligibility, action compatibility) lives in `PolicyValidator` and runs
  after the classifier. The prompt encodes the rules; the policy enforces
  them.

## 10. EDI 214 scope is deliberately narrow

- **Decision**: The builder targets an X12 4010 compatibility subset with a
  fixed status/reason mapping. Unsupported statuses fail closed. No claim of
  partner certification is made; a partner implementation guide is required
  before production use.

## 11. Run-scoped output layout

- **Decision**: Each run writes under `output/<runId>/` so re-runs never
  overwrite prior artifacts and every escalation can be traced back to a
  concrete input digest.

## 12. Migration to @google/genai

- **Context**: The legacy `@google/generative-ai` SDK and its request shape (specifically `signal` at top level) caused integration failures.
- **Decision**: Migrate to the modern `@google/genai` SDK. Environment-based model configuration (`GEMINI_MODEL`) is mandatory for LIVE mode.

## 13. Tracking Null Normalization

- **Context**: Real-world tracking APIs often return `null` for legitimately absent fields like `estimatedDeliveryDate` or `statusReason`.
- **Decision**: Automatically normalize `null` to `undefined` at the Zod schema boundary for optional fields. This prevents valid but incomplete responses from being marked as `UNTRUSTED`, while still rejecting structural corruption (e.g. primitive where object expected).

## 14. Skip Classification for Untrusted Enrichment

- **Decision**: If enrichment is `UNTRUSTED`, the pipeline skips the LLM call entirely and immediately produces `HUMAN_REVIEW`. This avoids wasting tokens on data that cannot be trusted for escalation and ensures safety.

## 15. Rules-engine redesign (phase + condition + suppression)

- **Context**: The pre-redesign engine reported 84 STALLED matches
  against a 125-shipment fixture. Investigation showed the count was
  mechanically `notDelivered ∧ latestEventAge > 48h`. Because live
  execution evaluated a June feed at a late-July wall clock, virtually
  every unfinished shipment satisfied the age condition, including
  exception-only histories with no evidence of physical movement.
- **Decision**: Split the event model into orthogonal `phase` (lifecycle
  position) and `operationalCondition` (health) fields, promote the
  legacy `canonicalStatus` to a compatibility artifact, and route every
  stall / overdue / exception decision through a shared
  `isMeaningfulProgress` predicate and a documented `RulesPolicy`
  (`src/trigger/rules-policy.ts`).
- **Consequences**: Rules now emit typed evidence (threshold, elapsed
  hours, commitment source, timezone assumption, priority). A
  central `ExceptionDetector` applies precedence and records
  suppressions so operators can audit "would-have-fired" cases. The
  `scripts/analyze-rules.ts` tool reproduces the legacy 84-count for
  traceability, produces `output/rule-analysis/baseline.json`, and
  runs a threshold-sensitivity report against 48h/72h/96h × multiple
  asOf times.
- **Reference-time**: `resolveAsOf` distinguishes LIVE vs DEMO and
  emits `historical_feed_detected` when the feed is materially older
  than asOf. It never rewrites operator-supplied asOf.

## Live rate control

- **Shared limiter over per-shipment retries.** Per-candidate retries
  cannot avoid a project-wide 429: while one shipment sleeps, other
  shipments continue calling the same quota. A single shared limiter
  with a `blockedUntil` cooldown updated on every 429 is the smallest
  correct fix.
- **Global provider cooldown.** Gemini quotas are project- and
  model-scoped. When Retry-After is signalled, the cooldown applies to
  every queued call, not only the failing one.
- **Run-scoped quota gate, not a circuit-breaker framework.** The gate
  is a small state machine with three states (AVAILABLE / COOLDOWN /
  UNAVAILABLE_FOR_RUN). Nothing about the shipment pipeline benefits
  from a generic breaker with half-open probes, sliding windows, or
  cross-process state; a run-scoped gate covers every observed failure
  mode.
- **Free-tier constraint is data, not policy.** The pipeline does not
  assume 15 RPM. Defaults target that profile because the observed
  failure was against it, but `GEMINI_*` env vars must be tuned per
  project and model. A full 89-candidate run is not expected to
  complete under a 15 RPM free-tier quota without either horizontal
  time-spreading or a larger paid quota.
