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

## Rule runtime wiring, verified

- **Single composition path.** Live and demo modes build the
  application through `buildApplication` in
  `src/application/composition.ts`, so there is exactly one
  `ExceptionDetector`, one `StalledRule`, and one
  `MeaningfulProgressPolicy` at runtime. Duplicate rule files, path-
  alias divergence, and stale `dist/` output were ruled out by
  inspection.
- **Composition regression test.** `test/application/composition.test.ts`
  builds the app through the production entry point and asserts that
  every stalled fixture has prior meaningful progress. This closes the
  hole where a unit test on `new StalledRule(...)` in isolation could
  pass while the composition path used a different implementation.
- **Startup metadata.** Each run stamps `rulePolicyVersion: "v1"` and
  the active stalled-policy thresholds into `run-summary.json` so an
  operator can prove which rule executed without reading source.
- **Manifest as proof.** `output/rule-analysis/stalled-manifest.json`
  is generated on every run. In the current demo dataset it contains
  30 stalled entries, all with prior meaningful progress, zero
  exception-only histories, zero terminal shipments. The manifest
  count equals the value printed in the run summary.

## Separate provider and overall deadlines

- **Two deadlines, two failure modes.** `GEMINI_REQUEST_TIMEOUT_MS`
  bounds the HTTP request only; `GEMINI_OVERALL_CLASSIFICATION_DEADLINE_MS`
  bounds queue + cooldown + request + parse + validate. Collapsing
  them into a single timeout was the source of misleading
  `kind: "TIMEOUT"` logs that could not tell "we never left the local
  queue" apart from "the model itself was slow".
- **Typed timeout categories.** Log consumers now read
  `CLASSIFIER_QUEUE_TIMEOUT`,
  `CLASSIFIER_COOLDOWN_DEADLINE_EXCEEDED`, `PROVIDER_REQUEST_TIMEOUT`,
  `OVERALL_CLASSIFICATION_DEADLINE_EXCEEDED`, or `RUN_ABORTED`
  directly, without inspecting stack traces.

## Real-model testing uses controlled scenarios

- **Sequential, quota-safe.** The full 89-candidate feed is a poor
  regression harness because it hides which phase failed. A
  fixture-backed scenario matrix (baseline / representative /
  prompt-injection / contradictory / sparse) exercises the identical
  production adapter, prompt builder, schema and validator, one
  scenario at a time.
- **Same code path as production.** The runner uses the production
  `GeminiClassifier`, `PromptBuilder`, `ClassificationSchema` and
  `PolicyValidator` — never a fake or a bespoke prompt.
- **Deterministic tests remain.** For every real-model scenario there
  is a deterministic test that exercises the runner and the validator
  with a stubbed classifier. Quota outages therefore never leave the
  scenario contract unverified.

## Timeout defaults, evidence

- **Measured baseline.** `diagnose:gemini --scenario baseline` against
  `gemini-3.1-flash-lite` produced `providerLatencyMs = 1276`,
  `queueWaitMs = 0`, `cooldownWaitMs = 1`.
- **Measured representative.** `--scenario real-evidence
--shipment-id SHP-00003` produced `providerLatencyMs = 1439`,
  `queueWaitMs = 0`, `cooldownWaitMs = 0`.
- **Chosen defaults.** `GEMINI_REQUEST_TIMEOUT_MS = 45000` and
  `GEMINI_OVERALL_CLASSIFICATION_DEADLINE_MS = 120000` provide
  ~30× headroom over the measured provider latency, absorb the
  free-tier minimum request interval, and leave margin for a bounded
  retry. `GEMINI_MAX_ATTEMPTS = 2` keeps quota impact bounded when a
  timed-out request may still be executing server-side.

## Thinking configuration

- **Left at SDK default for this narrow classification task.** The
  measured provider latency (~1.3-1.4 s) is comfortably within the
  request budget, and the classification output is short structured
  JSON. Turning thinking down or off may reduce token usage but was
  not necessary to fit the deadline. Any future latency regression
  should re-evaluate `thinkingConfig` before increasing the timeout.

## Why live tests remain sequential

- **Diagnostics are not a benchmark.** Real-model diagnostics exist to
  categorize failure phases and validate the schema-plus-policy
  contract, not to compare providers. Concurrent calls would
  contaminate timing evidence and could trip the free-tier quota that
  the diagnostics themselves are trying to observe.
