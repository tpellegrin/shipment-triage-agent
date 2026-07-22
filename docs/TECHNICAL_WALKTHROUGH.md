# Technical Walkthrough

A short guided tour of the codebase for new maintainers.
Pair this document with [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md).

## 1. Composition root

`src/cli.ts` is the only place where concrete adapters are wired to the
domain. It parses arguments, loads configuration through
`validateConfig`, chooses live or demo adapters, and hands a fully
constructed `TriageApplication` to `main()`.

Everything else in `src/` receives its collaborators through constructor
injection.

## 2. Run orchestration

`src/application/run-triage.ts` reads like the business process:

1. Load and normalize the feed (`JsonlReader` + `EventNormalizer`). The
   normalizer produces a `phase` (lifecycle position) and an
   `operationalCondition` (health) for every event, plus a resolved
   `commitment` when the raw record carries a promised / SLA / appt
   date.
2. Build shipment timelines (`ShipmentAggregator`). The timeline stamps
   every event with `isMeaningfulProgress` and derives facts like
   `latestMeaningfulProgress`, `latestUnresolvedException` and
   `hasDeliveredThenNonTerminal`.
3. Detect candidates (`ExceptionDetector`). Five rules
   (`CONTRADICTORY_TIMELINE`, `EXPLICIT_EXCEPTION`, `OVERDUE`,
   `STALLED`, `DATA_QUALITY`) read a shared `RulesPolicy`
   (`src/trigger/rules-policy.ts`). The detector applies precedence
   and records suppressions - matches, suppressions and warnings are
   all present on the returned `RuleEvaluation`.
4. Process each candidate safely (`CandidateProcessor`, bounded by
   `ConcurrencyLimit`).
5. Build the run summary (`buildRunSummary`).
6. Persist the run artifacts (`RunRepository`).

## 3. Candidate processing

`src/application/candidate-processor.ts` is responsible for a single
shipment:

1. Enrich (delegates to the tracking port).
2. Assess trust (`TrustPolicy`).
3. Classify safely (`SafeClassifier` wraps the provider with schema and
   policy checks).
4. Resolve disposition (`AUTO_ESCALATE` / `HUMAN_REVIEW` / `MONITOR`).
5. Build an escalation when eligible (`EscalationFactory` + EDI builder).
6. Return a `ShipmentOutcome`.

An unexpected failure in one shipment is captured and does not stop the
batch.

## 4. Trust and AI boundary

- `src/tracking/trust-policy.ts` classifies enrichment as `TRUSTED`,
  `UNTRUSTED` or `UNAVAILABLE`.
- `src/ai/prompt-builder.ts` builds the prompt with sanitized, delimited
  carrier text. Instructions live outside the evidence block.
- `src/ai/providers/gemini.ts` requests structured output constrained by
  a schema.
- `src/ai/policy-validator.ts` re-validates the result locally
  (evidence existence, escalation eligibility, action compatibility).
- On any violation, `src/ai/safe-classifier.ts` falls back to
  `FallbackClassifier` which preserves evidence invariants.

## 5. EDI 214 boundary

- `src/edi/status-map.ts` is the single source of truth for
  classification → EDI status/reason mapping. Unsupported entries are
  explicit; there is no substring inference.
- `src/edi/edi214-builder.ts` produces X12 4010 subset messages.
- `src/edi/edi214-validator.ts` parses elements and enforces envelope
  invariants (ISA widths, matching control numbers, SE segment counts).
- `src/edi/edi-artifact-metadata.ts` records that generated messages are
  not partner-certified.

## 6. Output

`src/application/run-repository.ts` writes atomically to
`output/<runId>/` with `<file>.tmp` staging + rename. Nothing in the
domain touches the filesystem.

## 7. Where to look for common questions

| Question                                | File                                |
| --------------------------------------- | ----------------------------------- |
| How is a JSONL row parsed?              | `src/ingestion/jsonl-reader.ts`     |
| Why is an event marked UNPARSEABLE?     | `src/ingestion/event-normalizer.ts` |
| How is `stalled` defined?               | `src/trigger/rules/stalled.ts`      |
| What triggers a retry?                  | `src/tracking/retry-policy.ts`      |
| Why is enrichment untrusted?            | `src/tracking/trust-policy.ts`      |
| How is the LLM prompted?                | `src/ai/prompt-builder.ts`          |
| What does the fallback classifier emit? | `src/ai/fallback-classifier.ts`     |
| Why is a classification unsafe?         | `src/ai/policy-validator.ts`        |
| Where do EDI statuses come from?        | `src/edi/status-map.ts`             |
| Where is live vs demo composed?         | `src/cli.ts`                        |

## 8. Running the demo

```bash
npm install
npm run agent:demo
```

The demo composes `DemoTrackingClient`, `FakeClassifier` and
`FixedControlNumberProvider`. With `AS_OF` frozen and a fixed run ID
derived from the input digest, two consecutive runs from clean output
directories produce byte-identical artifacts.
