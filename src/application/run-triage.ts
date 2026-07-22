import * as fs from "fs";
import * as path from "path";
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
import { Clock } from "shared/clock";
import {
  RulesPolicy,
  defaultRulesPolicy,
  describeRulePolicy,
} from "trigger/rules-policy";
import { buildStalledManifest } from "trigger/stalled-manifest";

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
  /** Reference clock owned by composition; used for the manifest asOf. */
  clock?: Clock;
  /** Active rules policy; embedded in every run artifact. */
  rulesPolicy?: RulesPolicy;
}

export class TriageApplication {
  private normalizer = new EventNormalizer();
  private aggregator = new ShipmentAggregator();
  private repository: RunRepository;
  private rulesPolicy: RulesPolicy;

  constructor(
    private config: TriageConfig,
    private detector: ExceptionDetector,
  ) {
    this.repository = new RunRepository(config.outputDir);
    this.rulesPolicy = config.rulesPolicy ?? defaultRulesPolicy;
  }

  async run(signal?: AbortSignal): Promise<RunSummary> {
    const runStartTime = Date.now();
    const rulePolicyDescription = describeRulePolicy(this.rulesPolicy);
    logger.info(
      {
        event: "run_started",
        runId: this.config.runId,
        rulePolicy: rulePolicyDescription,
      },
      "Run started",
    );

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
    // We retain every timeline's decision (not just candidates) so the
    // stalled manifest can prove the "exception-only cannot be stalled"
    // invariant against the same detector instance that produced the
    // candidate set.
    const allDecisions: {
      timeline: ShipmentTimeline;
      decision: CandidateDecision;
    }[] = [];
    const candidatesByRule: Record<string, number> = {};

    const sortedTimelines = Array.from(timelines.values()).sort((a, b) =>
      a.shipmentId.localeCompare(b.shipmentId),
    );

    for (const timeline of sortedTimelines) {
      const decision = this.detector.detect(timeline);
      allDecisions.push({ timeline, decision });

      if (
        this.config.shipmentId &&
        timeline.shipmentId !== this.config.shipmentId
      ) {
        continue;
      }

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

    // 3.5 Emit stalled-decision manifest for auditability.
    await this.emitStalledManifest(allDecisions);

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
      rulePolicyDescription,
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

  /**
   * Write `output/rule-analysis/stalled-manifest.json` recording, for
   * every shipment that either matched STALLED, had STALLED suppressed,
   * or has an exception-only timeline, the evidence that the redesigned
   * meaningful-progress policy actually produced the decision. The
   * three invariants required by the policy are asserted inline in the
   * artifact.
   */
  private async emitStalledManifest(
    entries: {
      timeline: ShipmentTimeline;
      decision: CandidateDecision;
    }[],
  ): Promise<void> {
    const clock: Clock = this.config.clock ?? {
      now: () => new Date(),
    };
    const manifest = buildStalledManifest(entries, clock, this.rulesPolicy);

    const dir = path.join(this.config.outputDir, "rule-analysis");
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = path.join(dir, "stalled-manifest.json");
    const tmpPath = `${filePath}.${Math.random().toString(36).substring(2, 10)}.tmp`;
    await fs.promises.writeFile(tmpPath, JSON.stringify(manifest, null, 2));
    await fs.promises.rename(tmpPath, filePath);

    logger.info(
      {
        event: "stalled_manifest_emitted",
        runId: this.config.runId,
        path: filePath,
        totals: manifest.totals,
        invariants: manifest.invariants,
      },
      "Stalled-decision manifest written",
    );

    // A live run must never ship a broken stalled invariant. Log at
    // error level so operators cannot miss it; we do not throw because
    // the manifest itself is the diagnostic.
    if (
      !manifest.invariants.everyStalledHasMeaningfulProgress ||
      !manifest.invariants.noExceptionOnlyIsStalled ||
      !manifest.invariants.noTerminalIsStalled
    ) {
      logger.error(
        {
          event: "stalled_manifest_invariants_violated",
          runId: this.config.runId,
          invariants: manifest.invariants,
        },
        "Stalled-decision invariants violated - policy wiring regression",
      );
    }
  }
}
