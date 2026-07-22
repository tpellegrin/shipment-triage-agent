import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateDecision } from "domain/trigger-decision";
import { ShipmentOutcome } from "domain/outcome";
import { TrackingPort, ControlNumberProvider } from "./ports";
import { SafeClassifier } from "ai/safe-classifier";
import { TrustPolicy } from "tracking/trust-policy";
import { EscalationFactory } from "edi/escalation-factory";
import { Clock } from "shared/clock";
import { logger } from "observability/logger";
import { buildClassificationEvidence } from "./classification-evidence";
import { resolveDisposition } from "domain/disposition";

export interface ProcessorDependencies {
  trackingClient: TrackingPort;
  safeClassifier: SafeClassifier;
  trustPolicy: TrustPolicy;
  escalationFactory: EscalationFactory;
  controlNumberProvider: ControlNumberProvider;
  clock: Clock;
  runId: string;
}

export class CandidateProcessor {
  constructor(private deps: ProcessorDependencies) {}

  async process(
    timeline: ShipmentTimeline,
    triggerDecision: CandidateDecision,
  ): Promise<ShipmentOutcome> {
    const shipmentId = timeline.shipmentId;
    const sLog = logger.child({ shipmentId, runId: this.deps.runId });

    try {
      // 1. Enrichment
      const enrichment = await this.deps.trackingClient.enrich(shipmentId);

      // 2. Trust Assessment
      const trust = this.deps.trustPolicy.assess(enrichment, timeline);
      if (trust.kind === "UNTRUSTED") {
        sLog.warn(
          { reason: trust.reason, warnings: trust.warnings },
          "Enrichment untrusted",
        );
      }

      // 3. Safe Classification
      const evidence = buildClassificationEvidence(
        timeline,
        triggerDecision,
        trust,
        enrichment,
        this.deps.clock.now(),
      );

      let classification;
      if (trust.kind === "UNTRUSTED") {
        classification = {
          category: "OTHER" as const,
          severity: "MEDIUM" as const,
          recommendedAction: "MANUAL_REVIEW" as const,
          shouldEscalateToCarrier: true,
          rationale: `Skipping Gemini classification due to untrusted enrichment: ${trust.reason}`,
          evidenceEventIds: timeline.events.map((e) => e.eventId),
          confidence: 1,
        };
      } else {
        const safeClassification = await this.deps.safeClassifier.classify(
          evidence,
          timeline,
        );
        classification = safeClassification.classification;
      }

      // 4. Disposition Resolution
      let finalDisposition = resolveDisposition(classification, trust);

      // 5. Escalation Construction
      let edi: string | undefined;
      let ediMetadata: any | undefined;

      if (finalDisposition === "CARRIER_ESCALATION") {
        const escalationResult = this.deps.escalationFactory.buildEscalation(
          shipmentId,
          this.deps.runId,
          classification,
          timeline,
          this.deps.controlNumberProvider,
        );

        if (escalationResult.kind === "BUILT") {
          edi = escalationResult.edi;
          ediMetadata = escalationResult.metadata;
        } else {
          sLog.error(
            { reasons: escalationResult.reasons, kind: escalationResult.kind },
            "Escalation construction failed, forcing human review",
          );
          finalDisposition = "HUMAN_REVIEW";
        }
      }

      return {
        shipmentId,
        timeline,
        enrichment,
        trust,
        classification,
        finalDisposition,
        edi,
        ediMetadata,
      };
    } catch (err: any) {
      // Concise, structured error at this layer: SafeClassifier now
      // absorbs provider failures into typed fallbacks, so anything
      // reaching here is an unexpected defect and merits a stack.
      sLog.error(
        {
          event: "shipment_processing_failed",
          message: err?.message,
          code: err?.code,
          stack: err?.stack,
        },
        "Failed to process shipment",
      );
      return {
        shipmentId,
        timeline,
        trust: {
          kind: "UNTRUSTED",
          reason: "Processing failure",
          warnings: [],
        },
        finalDisposition: "HUMAN_REVIEW",
        failure: {
          code: "UNEXPECTED",
          message: err.message || "Unknown error",
        },
      };
    }
  }
}
