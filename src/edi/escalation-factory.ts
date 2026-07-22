import { ClassificationResult } from "domain/classification";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { ControlNumberProvider } from "application/ports";
import { Edi214Builder } from "./edi214-builder";
import { Edi214Validator } from "./edi214-validator";
import { mapClassificationToEdi } from "./status-map";
import { EdiArtifactMetadata } from "domain/edi-artifact-metadata";

export type EscalationBuildResult =
  | {
      kind: "BUILT";
      edi: string;
      metadata: EdiArtifactMetadata;
    }
  | {
      kind: "UNSUPPORTED";
      reasons: string[];
    }
  | {
      kind: "INVALID";
      reasons: string[];
    };

export class EscalationFactory {
  private builder = new Edi214Builder();
  private validator = new Edi214Validator();

  buildEscalation(
    shipmentId: string,
    runId: string,
    classification: ClassificationResult,
    timeline: ShipmentTimeline,
    controlNumberProvider: ControlNumberProvider,
  ): EscalationBuildResult {
    const ediStatus = mapClassificationToEdi(classification);
    if (!ediStatus) {
      return {
        kind: "UNSUPPORTED",
        reasons: [
          `Category ${classification.category} is not representable in EDI 214`,
        ],
      };
    }

    const ediInput = {
      shipmentId,
      carrierCode: timeline.carrier,
      statusCode: ediStatus.statusCode,
      reasonCode: ediStatus.reasonCode,
      occurredAt:
        timeline.facts.latestEvent?.kind === "VALID"
          ? timeline.facts.latestEvent.timestamp
          : new Date(),
      location: timeline.facts.latestLocation,
      remark: classification.rationale,
    };

    const envelope = {
      senderId: "AGENT",
      receiverId: timeline.carrier,
      controlNumber: controlNumberProvider.next(shipmentId),
    };

    const edi = this.builder.build(ediInput, envelope);
    const errors = this.validator.validate(edi);

    if (errors.length > 0) {
      return {
        kind: "INVALID",
        reasons: errors,
      };
    }

    const metadata = {
      shipmentId,
      runId,
      category: classification.category,
      severity: classification.severity,
      action: classification.recommendedAction,
      ediStatus: ediInput.statusCode,
      reasonCode: ediInput.reasonCode,
      evidenceIds: classification.evidenceEventIds,
      timestamp: new Date().toISOString(),
    };

    return {
      kind: "BUILT",
      edi,
      metadata,
    };
  }
}
