import { EnrichmentResult } from "domain/enrichment";
import {
  ClassificationInput,
  ClassificationResult,
} from "domain/classification";

export interface TrackingPort {
  enrich(shipmentId: string): Promise<EnrichmentResult>;
}

export interface ClassifierPort {
  classify(input: ClassificationInput): Promise<ClassificationResult>;
}

export interface ControlNumberProvider {
  next(shipmentId: string): number;
}
