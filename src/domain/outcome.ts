import { ShipmentTimeline } from "./shipment-timeline";
import { EnrichmentResult } from "./enrichment";
import { TrustAssessment } from "./trust";
import { ClassificationResult } from "./classification";
import { Disposition } from "./disposition";
import { ProcessingFailure } from "./failure";

import { EdiArtifactMetadata } from "./edi-artifact-metadata";

export interface ShipmentOutcome {
  shipmentId: string;
  timeline: ShipmentTimeline;
  enrichment?: EnrichmentResult;
  trust: TrustAssessment;
  classification?: ClassificationResult;
  finalDisposition: Disposition;
  edi?: string;
  ediMetadata?: EdiArtifactMetadata;
  failure?: ProcessingFailure;
}
