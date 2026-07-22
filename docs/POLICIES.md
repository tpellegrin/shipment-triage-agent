# Operational and Business Policies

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
