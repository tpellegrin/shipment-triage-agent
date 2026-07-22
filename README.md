# Shipment Triage Agent

A batch pipeline that turns raw carrier tracking events into auditable
shipment exception decisions and, where evidence supports it, EDI 214
status messages for carrier escalation.

The initial release prioritizes correctness, safety, and reproducibility
over throughput. Production deployment would additionally require partner
certification, secret management, and a persistent run store — see
[docs/DECISIONS.md](./docs/DECISIONS.md).

## Latest live run

Snapshot of the most recent end-to-end run against the live tracking
provider and Gemini, kept here for quick reference alongside the full
artifacts under `output/<runId>/`.

- **Run ID:** `f6cb76fd34`
- **Timestamp (UTC):** 2026-07-22T22:04:05.806Z
- **Status:** `COMPLETED`
- **Wall-clock duration:** ~4m 45s (285,557 ms)
- **Rule policy:** `v1` — stalled thresholds 72h (in-transit) / 24h
  (out-for-delivery) with meaningful-progress required; overdue grace
  12h with `US/Central (fallback)`; historical feed warn age 96h.

Counts:

| Metric               | Value |
|----------------------|------:|
| Lines read           |   260 |
| Valid events         |   260 |
| Invalid lines        |     0 |
| Total shipments      |   125 |
| Candidates detected  |    82 |
| Candidates started   |    82 |
| Candidates completed |    82 |
| Candidates remaining |     0 |
| Auto-escalations     |    58 |
| Human reviews        |    20 |
| Monitored            |     4 |

Candidates by rule (non-additive — a shipment may match several rules;
`candidatesByRuleAreOverlapping: true`):

| Rule                    | Count |
| ----------------------- | ----: |
| OVERDUE                 |    64 |
| STALLED                 |    54 |
| EXPLICIT_EXCEPTION      |    34 |
| CONTRADICTORY_TIMELINE  |     5 |

Reconciliation: 58 escalations + 20 human reviews + 4 monitored = 82
candidates completed, matching `candidatesDetected` and
`candidatesStarted` with 0 remaining. The full artifact (including
per-shipment audit trails and EDI 214 envelopes) is emitted under
`output/<runId>/` as described in [Outputs](#outputs).

## Documentation

- [Architecture](./docs/ARCHITECTURE.md)
- [Operational Policies](./docs/POLICIES.md)
- [Engineering Decisions](./docs/DECISIONS.md)
- [Technical Walkthrough](./docs/TECHNICAL_WALKTHROUGH.md)

## Pipeline

1. **Ingestion** — Read JSONL events, validate with Zod, normalize per
   carrier (`src/ingestion`).
2. **Aggregation** — Group events into per-shipment timelines and derive
   shipment facts (`src/domain`, `src/ingestion/shipment-aggregator.ts`).
3. **Trigger detection** — Apply deterministic rules (explicit exception,
   overdue, stalled, contradictory-state) to identify candidates
   (`src/trigger`).
4. **Enrichment** — Fetch tracking data for candidates only, with bounded
   retries, per-attempt timeouts and an overall deadline (`src/tracking`).
5. **Trust assessment** — Decide whether enrichment can be surfaced to the
   model or is UNAVAILABLE / UNTRUSTED (`src/tracking/trust-policy.ts`).
6. **Safe classification** — Prompt an LLM under a structured schema,
   validate its output locally, and fall back deterministically on any
   violation (`src/ai`).
7. **Disposition** — Resolve `AUTO_ESCALATE`, `HUMAN_REVIEW` or `MONITOR`
   from classification and trust (`src/application/candidate-processor.ts`).
8. **EDI 214** — For eligible escalations, build and validate an X12 4010
   compatibility-subset message (`src/edi`).
9. **Run repository** — Write a run summary, per-shipment audit trails and
   escalation artifacts under `output/<runId>/` (`src/application/run-repository.ts`).

## Quick start

```bash
npm install
npm run agent:demo
```

Demo mode reads the bundled feed at `data/input/events.jsonl`, uses an
in-process tracking adapter, a deterministic fake classifier and a fixed
EDI control number provider. No network access is required.

## Run modes

- **Demo** (`npm run agent:demo`): fully deterministic, offline. Suitable
  for CI and walkthroughs.
- **Live** (`npm run agent -- --input ./data/input/events.jsonl --output ./output`):
  requires a real tracking provider and (unless `--allow-fake-classifier`
  is passed) a real LLM API key.
- **Smoke test** (`npm run agent -- --shipment-id SHP-00042`):
  processes only the specified shipment.
- **Inspection** (`npm run agent -- --list-candidates`):
  summarizes trigger candidates without calling Gemini.
- **Inspection (deprecated)** (`npm run inspect`): old feed inspection script.

## CLI Options

| Option              | Description                          |
| ------------------- | ------------------------------------ |
| `--input`           | Path to JSONL events file.           |
| `--output`          | Output directory.                    |
| `--demo`            | Use demo adapters (offline).         |
| `--shipment-id`     | Process only this shipment ID.       |
| `--max-candidates`  | Process at most N candidates.        |
| `--concurrency`     | Max concurrent candidate processing. |
| `--list-candidates` | Dry-run: list candidates and exit.   |
| `--verbose`         | Enable debug logging.                |
| `--as-of`           | Override system time (ISO 8601).     |

## Configuration

Configuration is environment-driven. Copy `.env.example` to `.env` for
local use — `.env` is gitignored.

| Variable                         | Required | Description                                                      |
| -------------------------------- | -------- | ---------------------------------------------------------------- |
| `TRACKING_API_BASE_URL`          | LIVE     | Base URL of the tracking provider.                               |
| `TRACKING_API_KEY`               | LIVE     | Credential for the tracking provider.                            |
| `GEMINI_API_KEY`                 | LIVE\*   | LLM provider key. \*Not required with `--allow-fake-classifier`. |
| `GEMINI_MODEL`                   | LIVE\*   | Gemini model name (e.g. `gemini-1.5-flash`).                     |
| `TRACKING_TIMEOUT_MS`            | optional | Per-attempt timeout (default 10000).                             |
| `TRACKING_MAX_ATTEMPTS`          | optional | Bounded retry attempts (default 3).                              |
| `TRACKING_RETRY_DELAY_MS`        | optional | Initial backoff (default 1000).                                  |
| `TRACKING_OVERALL_DEADLINE_MS`   | optional | Overall enrichment deadline (default 30000).                     |
| `INPUT_PATH`, `OUTPUT_PATH`      | optional | Override CLI defaults.                                           |
| `AS_OF`                          | optional | Freeze the clock for deterministic runs.                         |
| `GEMINI_MAX_CONCURRENCY`         | optional | Max concurrent Gemini calls (default 1).                         |
| `GEMINI_MIN_REQUEST_INTERVAL_MS` | optional | Min ms between Gemini request starts (default 4200).             |
| `GEMINI_MAX_RETRY_AFTER_MS`      | optional | Ceiling on provider-requested retry delay (default 60000).       |
| `GEMINI_RESPECT_RETRY_AFTER`     | optional | Honor `Retry-After` / `RetryInfo` (default true).                |

The tracking provider is described generically. This repository ships no
credentials and no provider-specific endpoint.

## Outputs

Every run writes to `output/<runId>/`:

- `run-summary.json` — counts and duration.
- `shipments/<id>.json` — redacted audit trail (timeline, enrichment,
  trust, classification, final disposition).
- `escalations/<id>.edi` — validated EDI 214 message when the disposition
  is `AUTO_ESCALATE` and evidence is sufficient.
- `escalations/<id>.metadata.json` — envelope metadata; explicitly notes
  the message is not partner-certified.

## Live rate controls

Gemini calls are governed by a **shared** request-rate limiter for the
whole run. Candidate concurrency (`--concurrency`) and Gemini
concurrency (`GEMINI_MAX_CONCURRENCY`) are independent knobs — the
pipeline may enrich and prepare several candidates in parallel while
still routing every Gemini call through a single serialized queue.

- Retries respect provider-supplied delays (`RetryInfo`, `Retry-After`)
  and update the shared cooldown so no queued request starts early.
- Repeated 429s, authentication failures, or a hard project/daily quota
  open a **run-scoped classifier gate**. Remaining candidates receive a
  deterministic fallback classification (reason
  `PROVIDER_QUOTA_EXHAUSTED` / `PROVIDER_RATE_LIMITED`) instead of
  hammering the provider.
- Real quotas vary by project and model. The default 4.2s minimum
  interval targets a 15 RPM free-tier profile; tune it for your account.
- Recommended smoke sequence before running the full feed:

  ```bash
  npm run agent -- --input ./data/input/events.jsonl \
    --output ./output-smoke --shipment-id SHP-00013 --concurrency 1
  npm run agent -- --input ./data/input/events.jsonl \
    --output ./output-small --max-candidates 3 --concurrency 1
  ```

- The final summary distinguishes `candidatesDetected`,
  `candidatesStarted`, `candidatesCompleted`, and `candidatesRemaining`.
  Interrupted runs (SIGINT, exit 130) mark output as partial; rule
  counts in `candidatesByRule` are non-additive (a shipment may match
  several rules).

## Trust and AI boundaries

- The tracking payload is validated with Zod. Shipment-ID mismatches,
  stale data, and malformed responses collapse to `UNAVAILABLE` /
  `UNTRUSTED`.
- The LLM sees delimited, sanitized carrier text as untrusted evidence.
  Prompt instructions live outside the evidence block.
- Structured output is enforced at the provider and revalidated locally.
  Invalid or unsafe outputs fall back to a deterministic classifier that
  preserves evidence invariants.
- Post-model policy (`PolicyValidator`) governs escalation eligibility.
  The prompt encodes it; the policy enforces it.

## Commands

```bash
npm run agent:demo    # Deterministic offline run
npm run agent         # Live run (requires env config)
npm run inspect       # Feed inspection report
npm run test          # Unit + e2e tests
npm run typecheck     # tsc --noEmit
npm run lint          # eslint
npm run format:check  # prettier --check
npm run build         # Compile to dist/
npm run validate      # format:check + typecheck + test + build
```

## Layout

```
src/
  domain/           # Pure types and invariants
  ingestion/        # JSONL reader + per-carrier normalization
  trigger/          # Deterministic exception rules
  tracking/         # Tracking port, live + demo adapters, trust policy
  ai/               # Prompt builder, classifier port, safety wrapper, provider adapter
  edi/              # X12 4010 subset builder, validator, mapping, control numbers
  application/      # Composition-facing ports, candidate processor, run orchestration
  observability/    # Structured logger
  shared/           # Clock, sleep, concurrency primitives
data/input/         # Deliberate project input (JSONL feed)
docs/               # Architecture, policies, decisions, walkthrough
test/               # Unit + e2e tests and fixtures
scripts/            # Utility scripts (feed inspection, provider probe)
```

## Diagnostics

Each run stamps the active rule policy into `run-summary.json` under
`meta.rulePolicy` so operators can prove which rule version and
thresholds actually executed:

```json
{
  "rulePolicyVersion": "v1",
  "stalledPolicy": {
    "requiresMeaningfulProgress": true,
    "inTransitThresholdHours": 72,
    "outForDeliveryThresholdHours": 24,
    "exceptionOnlyCountsAsStalled": false
  }
}
```

Every run also writes an auditable manifest of every stalled decision
to `output/rule-analysis/stalled-manifest.json`. Each entry records the
event that established meaningful progress, the elapsed hours, the
threshold applied, and any suppression reason.

### One-shipment Gemini diagnostics

The `diagnose:gemini` command exercises the same provider adapter,
prompt builder, schema, and policy validator as production against a
single scenario. Diagnostic artifacts are written under
`output/diagnostics/gemini/<timestamp>.json` and are not committed.

```bash
npm run diagnose:gemini -- --scenario baseline
npm run diagnose:gemini -- --scenario real-evidence --shipment-id SHP-00003
npm run diagnose:gemini -- --scenario prompt-injection
npm run diagnose:gemini -- --scenario contradictory-evidence
npm run diagnose:gemini -- --scenario sparse-evidence
```

Scenarios execute sequentially; the shared rate limiter and provider
cooldown apply. Every timing artifact separates queue wait, cooldown,
and provider latency so `TIMEOUT` events can be attributed to a phase.

## Requirements

- Node.js >= 20

## Limitations

- EDI 214 output targets an X12 4010 compatibility subset. Real partner
  onboarding requires an implementation guide.
- Tracking retries recognize a bounded set of statuses; provider quirks
  outside that set surface as `UNAVAILABLE`.
- The run summary is written to the local filesystem. Multi-run indexing
  and remote persistence are intentionally out of scope.
