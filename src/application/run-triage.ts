import { JsonlReader } from "ingestion/jsonl-reader";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { ExceptionDetector } from "trigger/exception-detector";
import { ConcurrencyLimit } from "shared/concurrency";
import { CandidateProcessor } from "./candidate-processor";
import { RunRepository, RunSummary } from "./run-repository";
import { logger } from "observability/logger";
import { NormalizedEvent } from "domain/normalized-event";
import { CandidateDecision } from "domain/trigger-decision";

import { ShipmentOutcome } from "domain/outcome";
import { buildRunSummary } from "./run-summary-builder";

export interface TriageConfig {
  inputPath: string;
  outputDir: string;
  runId: string;
  concurrencyLimit: number;
  processor: CandidateProcessor;
  shipmentId?: string;
  maxCandidates?: number;
}

export class TriageApplication {
  private normalizer = new EventNormalizer();
  private aggregator = new ShipmentAggregator();
  private repository: RunRepository;

  constructor(
    private config: TriageConfig,
    private detector: ExceptionDetector,
  ) {
    this.repository = new RunRepository(config.outputDir);
  }

  async run(signal?: AbortSignal): Promise<RunSummary> {
    const runStartTime = Date.now();
    logger.info({ runId: this.config.runId }, "Run started");

    // 1. Ingestion
    const reader = new JsonlReader();
    const normalizedEvents: NormalizedEvent[] = [];
    const invalidLines: any[] = [];

    for await (const line of reader.read(this.config.inputPath)) {
      if (signal?.aborted) {
        const summary = buildRunSummary(
          this.config.runId,
          {
            linesRead: normalizedEvents.length + invalidLines.length,
            validEvents: normalizedEvents.filter((e) => e.kind === "VALID")
              .length,
            invalidLines: invalidLines.length,
            totalShipments: 0,
            candidatesDetected: 0,
            candidatesStarted: 0,
            candidatesByRule: {},
          },
          [],
          runStartTime,
          "INTERRUPTED",
        );
        logger.info(
          {
            event: "run_finished",
            runId: this.config.runId,
            status: summary.status,
            duration: summary.totalDuration,
          },
          "Run finished",
        );
        return summary;
      }
      if (line.status === "VALID") {
        normalizedEvents.push(
          this.normalizer.normalize(line.raw, line.lineNumber),
        );
      } else {
        invalidLines.push(line);
      }
    }

    // 2. Aggregation
    const timelines = this.aggregator.aggregate(normalizedEvents);
    logger.info({ shipmentCount: timelines.size }, "Shipment timelines built");

    // 3. Triage
    if (this.config.shipmentId && !timelines.has(this.config.shipmentId)) {
      throw new Error(
        `Shipment ID ${this.config.shipmentId} not found in input data`,
      );
    }

    const candidates: {
      timeline: ShipmentTimeline;
      decision: CandidateDecision;
    }[] = [];
    const candidatesByRule: Record<string, number> = {};

    const sortedTimelines = Array.from(timelines.values()).sort((a, b) =>
      a.shipmentId.localeCompare(b.shipmentId),
    );

    for (const timeline of sortedTimelines) {
      if (
        this.config.shipmentId &&
        timeline.shipmentId !== this.config.shipmentId
      ) {
        continue;
      }

      const decision = this.detector.detect(timeline);
      if (decision.triggerOutcome === "CANDIDATE") {
        candidates.push({ timeline, decision });
        for (const reason of decision.reasons) {
          candidatesByRule[reason.ruleCode] =
            (candidatesByRule[reason.ruleCode] || 0) + 1;
        }
      } else if (this.config.shipmentId) {
        logger.info(
          { shipmentId: timeline.shipmentId },
          "Requested shipment is not a trigger candidate",
        );
      }
    }

    if (
      this.config.maxCandidates !== undefined &&
      candidates.length > this.config.maxCandidates
    ) {
      candidates.splice(this.config.maxCandidates);
    }

    logger.info(
      {
        candidateCount: candidates.length,
        candidatesByRule,
      },
      "Exception candidates identified",
    );

    // 4. Processing Candidates (Enrichment + Classification + EDI)
    const concurrency = new ConcurrencyLimit(this.config.concurrencyLimit);
    let isInterrupted = false;
    let candidatesStarted = 0;

    const resultsSettled = await Promise.allSettled(
      candidates.map(({ timeline, decision }) =>
        concurrency.run(async () => {
          if (signal?.aborted) {
            isInterrupted = true;
            throw new Error("Aborted");
          }
          candidatesStarted += 1;
          return this.config.processor.process(timeline, decision);
        }),
      ),
    );

    const results = resultsSettled
      .filter(
        (r): r is PromiseFulfilledResult<ShipmentOutcome> =>
          r.status === "fulfilled",
      )
      .map((r) => r.value);

    // 5. Summary & Output
    const summary = buildRunSummary(
      this.config.runId,
      {
        linesRead: normalizedEvents.length + invalidLines.length,
        validEvents: normalizedEvents.filter((e) => e.kind === "VALID").length,
        invalidLines: invalidLines.length,
        totalShipments: timelines.size,
        candidatesDetected: candidates.length,
        candidatesStarted,
        candidatesByRule,
      },
      results,
      runStartTime,
      isInterrupted ? "INTERRUPTED" : "COMPLETED",
    );

    await this.repository.save(summary, results);

    logger.info(
      {
        event: "run_finished",
        runId: this.config.runId,
        status: summary.status,
        duration: summary.totalDuration,
        candidatesDetected: summary.counts.candidatesDetected,
        candidatesStarted: summary.counts.candidatesStarted,
        candidatesCompleted: summary.counts.candidatesCompleted,
        candidatesRemaining: summary.counts.candidatesRemaining,
      },
      "Run finished",
    );
    return summary;
  }

  async listCandidates() {
    // Re-run the ingestion and detection steps
    const reader = new JsonlReader();
    const normalizedEvents: NormalizedEvent[] = [];
    for await (const line of reader.read(this.config.inputPath)) {
      if (line.status === "VALID") {
        normalizedEvents.push(
          this.normalizer.normalize(line.raw, line.lineNumber),
        );
      }
    }
    const timelines = this.aggregator.aggregate(normalizedEvents);
    const sortedTimelines = Array.from(timelines.values()).sort((a, b) =>
      a.shipmentId.localeCompare(b.shipmentId),
    );

    const candidatesList = [];
    for (const timeline of sortedTimelines) {
      const decision = this.detector.detect(timeline);
      if (decision.triggerOutcome === "CANDIDATE") {
        const validEvents = timeline.events.filter((e) => e.kind === "VALID");
        const lastEvent = validEvents[validEvents.length - 1];

        candidatesList.push({
          shipmentId: timeline.shipmentId,
          matchedRules: decision.reasons.map((r) => r.ruleCode),
          latestEventTime: lastEvent?.timestamp,
          currentStatus: lastEvent?.canonicalStatus,
        });
      }
    }
    return candidatesList;
  }
}
