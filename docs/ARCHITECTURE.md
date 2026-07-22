# Architecture

## System Context

The agent triages carrier events to identify shipments requiring human intervention.

## Pipeline

1. **Ingestion**: Read JSONL, validate lines.
2. **Normalization**: Map carrier-specific fields to a canonical model.
3. **Timeline**: Group and sort events.
4. **Trigger**: Deterministic rules identify candidates.
5. **Enrichment**: Call tracking API with retries and concurrency limits.
6. **Trust**: Evaluate if enrichment data is usable (kind: TRUSTED | UNTRUSTED).
7. **Safe Classification**: LLM interpretation bounded by safety policies and fallbacks. For `UNTRUSTED` enrichment, classification is skipped and defaults to `HUMAN_REVIEW`.
8. **Disposition**: Final decision (Monitor, Review, Escalate).
9. **EDI 214**: Generate escalation message if applicable.

## Module Ownership

- `domain/`: Owns stable business vocabulary and pure logic. No external dependencies.
- `application/`: Coordinates business flow via `CandidateProcessor`. Depends on domain and application-owned ports.
- `trigger/`: Domain logic for deterministic exception detection.
- `tracking/`: Infrastructure adapter for external tracking API.
- `ai/`: Infrastructure adapter for LLM interpretation using `@google/genai`, including `SafeClassifier`.
- `edi/`: Logic for producing and validating EDI 214 messages.
- `shared/`: Pure utilities (clock, concurrency).
- `observability/`: Logging configuration.

## Application Ports

The application layer defines interfaces for external capabilities:

- `TrackingPort`: Interface for carrier data enrichment.
- `ClassifierPort`: Interface for situation interpretation.
- `ControlNumberProvider`: Interface for EDI sequence allocation.

## Domain Model

### Normalized Event (Discriminated Union)

- **kind: VALID**: Successfully parsed event with timestamp and status.
- **kind: UNPARSEABLE**: Retained for auditability but excluded from chronological logic.

### Shipment Timeline

Chronologically sorted list of Normalized Events for a single Shipment ID.

- **validEvents**: Subset of events used for business logic.
- **Shipment Facts**: Derived state such as `isTerminal`, `latestMovement`.

### Trigger Match

Evidence of a deterministic exception.

- **ruleCode**: EXPLICIT_EXCEPTION, OVERDUE, STALLED, CONTRADICTORY_TRANSITION.

### Trust Assessment (Discriminated Union)

Assessment of enrichment data reliability.

- **kind: TRUSTED**: Valid schema, matching ID, fresh data.
- **kind: UNTRUSTED**: Schema fail, ID mismatch, or stale. Requires a `reason`.

### Classification Result

LLM interpretation of the shipment state.

- **category**: DELIVERY_EXCEPTION, DELAY, STALLED, etc.
- **severity**: LOW, MEDIUM, HIGH, CRITICAL.

### Final Disposition

- **MONITOR**: Exception detected but handled/low risk.
- **HUMAN_REVIEW**: Unsafe to automate, contradictory data, or escalation failed.
- **CARRIER_ESCALATION**: High confidence exception requiring action.

## Test Architecture

### Unit Tests

- `ingestion.test.ts`: Normalization, aggregation.
- `trigger.test.ts`: Deterministic rules.
- `tracking.test.ts`: Retry logic, trust assessment.
- `ai.test.ts`: Classification input/output, policy validation.
- `edi.test.ts`: Builder and validator.
- `application/*.test.ts`: Orchestration and mapping logic.

### End-to-End Tests

- `e2e.test.ts`: Full deterministic run with fixtures.

### Fixture Strategy

- `events.jsonl` is the primary feed source.
- `FixedClock` and `FixedControlNumberProvider` are used for determinism.
- `FakeClassifier` provides predictable outcomes.

## Observability

### Run ID

Each execution has a stable `runId` derived from input hash or timestamp.

### Logs

Structured logs using `pino`, including `runId` and `shipmentId` context.

### Artifacts

Generated in `output/`:

- `run-summary.json`: High-level counts, rule statistics, duration, and status (COMPLETED | INTERRUPTED).
- `shipments/<id>.json`: Audit trail for each candidate.
- `escalations/<id>.edi`: Generated EDI message.
- `escalations/<id>.metadata.json`: Context for the escalation.

## Diagram

```mermaid
graph TD
    A[events.jsonl] --> B[Ingestion]
    B --> C[Normalization]
    C --> D[Timeline Construction]
    D --> E[Trigger Engine]
    E --> F{Candidate?}
    F -- No --> G[Ignore]
    F -- Yes --> H[Tracking API Enrichment]
    H --> I[Trust Assessment]
    I --> J[LLM Classification]
    J --> K[Safety Policy]
    K --> L[Final Disposition]
    L -- Escalate --> M[EDI 214 Generation]
```
