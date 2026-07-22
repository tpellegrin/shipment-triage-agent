import { logger } from "observability/logger";
import { RulesPolicy, defaultRulesPolicy } from "trigger/rules-policy";

/**
 * Result of resolving the reference time for a run. `explicit` is true
 * if the caller supplied an asOf, in which case we trust it verbatim.
 * `warnings` collects observability signals (historical feed detected,
 * demo default applied, ...); we NEVER silently rewrite the operator's
 * choice.
 */
export interface AsOfResolution {
  asOf: Date;
  source: "cli" | "env" | "demo-default" | "system-clock";
  explicit: boolean;
  warnings: Array<{ event: string; details: Record<string, unknown> }>;
}

export interface AsOfInputs {
  mode: "LIVE" | "DEMO";
  cliAsOf?: string;
  envAsOf?: string;
  systemNow?: () => Date;
  latestValidEventTime?: Date | null;
  policy?: RulesPolicy;
}

/**
 * Compute the effective reference time for the trigger engine.
 *
 *  - LIVE mode + no asOf   -> system clock; if the latest feed event
 *    is older than `policy.historical.warnAgeHours`, log a
 *    `historical_feed_detected` warning so operators know the run is
 *    evaluating a stale fixture against wall-clock time (which is
 *    almost always the wrong thing operationally).
 *  - DEMO mode + no asOf   -> `policy.demoAsOf` (documented in
 *    RulesPolicy) so demo runs are reproducible.
 *  - Any mode + asOf given -> trust it. Never overwrite.
 */
export function resolveAsOf(inputs: AsOfInputs): AsOfResolution {
  const policy = inputs.policy ?? defaultRulesPolicy;
  const warnings: AsOfResolution["warnings"] = [];

  if (inputs.cliAsOf) {
    return {
      asOf: new Date(inputs.cliAsOf),
      source: "cli",
      explicit: true,
      warnings,
    };
  }
  if (inputs.envAsOf) {
    return {
      asOf: new Date(inputs.envAsOf),
      source: "env",
      explicit: true,
      warnings,
    };
  }

  if (inputs.mode === "DEMO") {
    return {
      asOf: new Date(policy.demoAsOf),
      source: "demo-default",
      explicit: false,
      warnings: [
        {
          event: "demo_asof_applied",
          details: { asOf: policy.demoAsOf, reason: "DEMO mode default" },
        },
      ],
    };
  }

  const now = (inputs.systemNow ?? (() => new Date()))();
  if (inputs.latestValidEventTime) {
    const feedAgeHours =
      (now.getTime() - inputs.latestValidEventTime.getTime()) / 3600 / 1000;
    if (feedAgeHours > policy.historical.warnAgeHours) {
      const warning = {
        event: "historical_feed_detected",
        details: {
          latestEventTime: inputs.latestValidEventTime.toISOString(),
          effectiveAsOf: now.toISOString(),
          feedAgeHours: Math.round(feedAgeHours),
          warnAgeHours: policy.historical.warnAgeHours,
        },
      };
      warnings.push(warning);
      logger.warn(warning.details, warning.event);
    }
  }
  return { asOf: now, source: "system-clock", explicit: false, warnings };
}
