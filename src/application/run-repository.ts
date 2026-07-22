import * as fs from "fs";
import * as path from "path";
import { ShipmentOutcome } from "domain/outcome";
import { RulePolicyDescription } from "trigger/rules-policy";

export interface RunSummary {
  runId: string;
  timestamp: string;
  status: "COMPLETED" | "INTERRUPTED" | "FAILED";
  totalDuration: number;
  /**
   * Compact description of the deterministic rules policy that actually
   * produced this run's candidate set. Present in every artifact so an
   * auditor can prove which policy was executed without cross-checking
   * source code.
   */
  rulePolicy: RulePolicyDescription;
  counts: {
    linesRead: number;
    validEvents: number;
    invalidLines: number;
    totalShipments: number;
    /** Total candidates detected by the deterministic triggers. */
    candidatesDetected: number;
    /** Candidates that actually started processing. */
    candidatesStarted: number;
    /** Candidates that completed (fulfilled outcome). */
    candidatesCompleted: number;
    /** Candidates left unprocessed (detected − started). */
    candidatesRemaining: number;
    /** Alias for candidatesCompleted, kept for backward compatibility. */
    candidates: number;
    escalations: number;
    humanReviews: number;
    monitored: number;
    /**
     * Rule counts overlap: a single candidate may match multiple rules.
     * These values are for reporting only and are not additive with
     * candidatesDetected.
     */
    candidatesByRule: Record<string, number>;
    candidatesByRuleAreOverlapping: true;
  };
}

export class RunRepository {
  constructor(private outputDir: string) {}

  async save(summary: RunSummary, results: ShipmentOutcome[]) {
    const runDir = path.join(this.outputDir, summary.runId);
    await fs.promises.mkdir(runDir, { recursive: true });

    // Atomic write for summary
    const summaryPath = path.join(runDir, "run-summary.json");
    await this.atomicWrite(summaryPath, JSON.stringify(summary, null, 2));

    const shipDir = path.join(runDir, "shipments");
    await fs.promises.mkdir(shipDir, { recursive: true });

    const escDir = path.join(runDir, "escalations");
    await fs.promises.mkdir(escDir, { recursive: true });

    await Promise.all(
      results.map(async (r) => {
        const shipPath = path.join(shipDir, `${r.shipmentId}.json`);
        // Redact internal data before saving
        const redactedOutcome = this.redact(r);
        await this.atomicWrite(
          shipPath,
          JSON.stringify(redactedOutcome, null, 2),
        );

        if (r.edi) {
          const ediPath = path.join(escDir, `${r.shipmentId}.edi`);
          await this.atomicWrite(ediPath, r.edi);

          const metaPath = path.join(escDir, `${r.shipmentId}.metadata.json`);
          await this.atomicWrite(
            metaPath,
            JSON.stringify(r.ediMetadata, null, 2),
          );
        }
      }),
    );
  }

  private redact(outcome: ShipmentOutcome): any {
    return {
      shipmentId: outcome.shipmentId,
      timeline: outcome.timeline,
      enrichment: outcome.enrichment
        ? {
            kind: outcome.enrichment.kind,
            data:
              outcome.enrichment.kind === "TRUSTED"
                ? outcome.enrichment.data
                : undefined,
            reason:
              outcome.enrichment.kind !== "TRUSTED"
                ? outcome.enrichment.reason
                : undefined,
            attempts: outcome.enrichment.attempts.map((a) => ({
              status: a.status,
              latency: a.latency,
              timestamp: a.timestamp,
            })),
          }
        : undefined,
      trust: outcome.trust,
      classification: outcome.classification,
      finalDisposition: outcome.finalDisposition,
      failure: outcome.failure,
    };
  }

  private async atomicWrite(filePath: string, content: string) {
    const tmpPath = `${filePath}.${Math.random().toString(36).substring(2, 10)}.tmp`;
    await fs.promises.writeFile(tmpPath, content);
    await fs.promises.rename(tmpPath, filePath);
  }
}
