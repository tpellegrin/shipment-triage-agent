export type TrustAssessment =
  | {
      kind: "TRUSTED";
      warnings: string[];
    }
  | {
      kind: "UNTRUSTED";
      reason: string;
      warnings: string[];
    };
