# Shipment Triage Agent

A batch pipeline that turns raw carrier tracking events into auditable
shipment exception decisions and, where evidence supports it, EDI 214
status messages for carrier escalation.

The initial release prioritizes correctness, safety, and reproducibility
over throughput. Production deployment would additionally require partner
certification, secret management, and a persistent run store — see
[docs/DECISIONS.md](./docs/DECISIONS.md).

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

| Variable                       | Required | Description                                                      |
| ------------------------------ | -------- | ---------------------------------------------------------------- |
| `TRACKING_API_BASE_URL`        | LIVE     | Base URL of the tracking provider.                               |
| `TRACKING_API_KEY`             | LIVE     | Credential for the tracking provider.                            |
| `GEMINI_API_KEY`               | LIVE\*   | LLM provider key. \*Not required with `--allow-fake-classifier`. |
| `GEMINI_MODEL`                 | LIVE\*   | Gemini model name (e.g. `gemini-1.5-flash`).                     |
| `TRACKING_TIMEOUT_MS`          | optional | Per-attempt timeout (default 10000).                             |
| `TRACKING_MAX_ATTEMPTS`        | optional | Bounded retry attempts (default 3).                              |
| `TRACKING_RETRY_DELAY_MS`      | optional | Initial backoff (default 1000).                                  |
| `TRACKING_OVERALL_DEADLINE_MS` | optional | Overall enrichment deadline (default 30000).                     |
| `INPUT_PATH`, `OUTPUT_PATH`    | optional | Override CLI defaults.                                           |
| `AS_OF`                        | optional | Freeze the clock for deterministic runs.                         |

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

## Requirements

- Node.js >= 20

## Limitations

- EDI 214 output targets an X12 4010 compatibility subset. Real partner
  onboarding requires an implementation guide.
- Tracking retries recognize a bounded set of statuses; provider quirks
  outside that set surface as `UNAVAILABLE`.
- The run summary is written to the local filesystem. Multi-run indexing
  and remote persistence are intentionally out of scope.
