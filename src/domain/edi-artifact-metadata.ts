export interface EdiArtifactMetadata {
  shipmentId: string;
  runId: string;
  category: string;
  severity: string;
  action: string;
  ediStatus: string;
  reasonCode?: string;
  evidenceIds: string[];
  timestamp: string;
}
