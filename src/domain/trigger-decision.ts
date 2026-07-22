export interface TriggerMatch {
  ruleCode: string;
  description: string;
  evidence: Record<string, any>;
  evidenceEventIds: string[];
}

export type CandidateDecision =
  | {
      triggerOutcome: "IGNORE";
      reasons: [];
    }
  | {
      triggerOutcome: "CANDIDATE";
      reasons: TriggerMatch[];
    };
