import { ShipmentTimeline } from "domain/shipment-timeline";
import { CandidateDecision, TriggerMatch } from "domain/trigger-decision";
import { Clock } from "shared/clock";

export interface TriggerRule {
  evaluate(timeline: ShipmentTimeline, clock: Clock): TriggerMatch | null;
}

export class ExceptionDetector {
  constructor(
    private rules: TriggerRule[],
    private clock: Clock,
  ) {}

  detect(timeline: ShipmentTimeline): CandidateDecision {
    const reasons: TriggerMatch[] = [];

    for (const rule of this.rules) {
      const match = rule.evaluate(timeline, this.clock);
      if (match) {
        reasons.push(match);
      }
    }

    if (reasons.length > 0) {
      return {
        triggerOutcome: "CANDIDATE",
        reasons,
      };
    }

    return {
      triggerOutcome: "IGNORE",
      reasons: [],
    };
  }
}
