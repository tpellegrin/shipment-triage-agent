export type ProcessingErrorCode =
  | "ENRICHMENT_FAILED"
  | "CLASSIFICATION_FAILED"
  | "UNSUPPORTED_ESCALATION"
  | "EDI_VALIDATION_FAILED"
  | "UNEXPECTED";

export interface ProcessingFailure {
  code: ProcessingErrorCode;
  message: string;
}
