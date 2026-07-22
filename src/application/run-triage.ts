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

import { buildRunSummary } from "./run-summary-builder";

export interface TriageConfig {
  inputPath: string;
  outputDir: string;
  runId: string;
  concurrencyLimit: number;
  processor: CandidateProcessor;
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

  async run(): Promise<RunSummary> {
    const runStartTime = Date.now();
    logger.info({ runId: this.config.runId }, "Run started");

    // 1. Ingestion
    const reader = new JsonlReader();
    const normalizedEvents: NormalizedEvent[] = [];
    const invalidLines: any[] = [];

    for await (const line of reader.read(this.config.inputPath)) {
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
    const candidates: {
      timeline: ShipmentTimeline;
      decision: CandidateDecision;
    }[] = [];
    for (const timeline of timelines.values()) {
      const decision = this.detector.detect(timeline);
      if (decision.triggerOutcome === "CANDIDATE") {
        candidates.push({ timeline, decision });
      }
    }
    logger.info(
      { candidateCount: candidates.length },
      "Exception candidates identified",
    );

    // 4. Processing Candidates (Enrichment + Classification + EDI)
    const concurrency = new ConcurrencyLimit(this.config.concurrencyLimit);
    const results = await Promise.all(
      candidates.map(({ timeline, decision }) =>
        concurrency.run(() =>
          this.config.processor.process(timeline, decision),
        ),
      ),
    );

    // 5. Summary & Output
    const summary = buildRunSummary(
      this.config.runId,
      {
        linesRead: normalizedEvents.length + invalidLines.length,
        validEvents: normalizedEvents.filter((e) => e.kind === "VALID").length,
        invalidLines: invalidLines.length,
        totalShipments: timelines.size,
      },
      results,
      runStartTime,
    );

    await this.repository.save(summary, results);

    logger.info({ duration: summary.totalDuration }, "Run completed");
    return summary;
  }
}
