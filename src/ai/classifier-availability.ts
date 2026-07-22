/**
 * Run-scoped classifier availability gate.
 *
 * Once the provider has demonstrated that live classification is not
 * usable for the current run, every remaining candidate must fall back
 * safely instead of independently rediscovering the same 429 or auth
 * failure. This module owns that state and never accepts a Gemini call
 * again after the run is disabled.
 */

import { logger } from "observability/logger";
import { ParsedProviderError } from "./provider-errors";

export type ClassifierAvailability =
  | { kind: "AVAILABLE" }
  | {
      kind: "COOLDOWN";
      until: Date;
      reason: "RATE_LIMITED";
    }
  | {
      kind: "UNAVAILABLE_FOR_RUN";
      reason:
        | "QUOTA_EXHAUSTED"
        | "AUTHENTICATION_FAILED"
        | "REPEATED_RATE_LIMIT";
    };

export interface AvailabilityTransition {
  from: ClassifierAvailability["kind"];
  to: ClassifierAvailability["kind"];
  at: Date;
  reason?: string;
}

export class ClassifierAvailabilityGate {
  private state: ClassifierAvailability = { kind: "AVAILABLE" };
  private rateLimitFailures = 0;
  private readonly rateLimitThreshold: number;
  private readonly transitions: AvailabilityTransition[] = [];
  private readonly now: () => number;
  private disabledLogged = false;

  constructor(options?: {
    rateLimitThreshold?: number;
    now?: () => number;
  }) {
    this.rateLimitThreshold = options?.rateLimitThreshold ?? 3;
    this.now = options?.now ?? (() => Date.now());
  }

  get current(): ClassifierAvailability {
    // Auto-transition out of COOLDOWN if the deadline has passed.
    if (
      this.state.kind === "COOLDOWN" &&
      this.state.until.getTime() <= this.now()
    ) {
      this.setState({ kind: "AVAILABLE" });
    }
    return this.state;
  }

  /**
   * Ask the gate whether a live call may proceed. Returns null if it may;
   * otherwise returns the current unavailable state.
   */
  reserve(): ClassifierAvailability | null {
    const now = this.current;
    return now.kind === "AVAILABLE" ? null : now;
  }

  /** A live call succeeded — clear any latched failure count. */
  markSuccess(): void {
    this.rateLimitFailures = 0;
    if (this.state.kind === "COOLDOWN") {
      this.setState({ kind: "AVAILABLE" });
    }
  }

  /**
   * Record a failure and possibly transition the availability state.
   * Returns the new state so callers can classify the fallback reason.
   */
  recordFailure(
    parsed: ParsedProviderError,
    context?: { retryAfterMs?: number; runId?: string; model?: string },
  ): ClassifierAvailability {
    switch (parsed.kind) {
      case "AUTHENTICATION_FAILED":
        this.setState(
          {
            kind: "UNAVAILABLE_FOR_RUN",
            reason: "AUTHENTICATION_FAILED",
          },
          context,
        );
        return this.state;

      case "QUOTA_EXHAUSTED":
        this.setState(
          { kind: "UNAVAILABLE_FOR_RUN", reason: "QUOTA_EXHAUSTED" },
          context,
        );
        return this.state;

      case "RATE_LIMITED": {
        this.rateLimitFailures++;
        if (this.rateLimitFailures >= this.rateLimitThreshold) {
          this.setState(
            {
              kind: "UNAVAILABLE_FOR_RUN",
              reason: "REPEATED_RATE_LIMIT",
            },
            context,
          );
        } else if (context?.retryAfterMs && context.retryAfterMs > 0) {
          const until = new Date(this.now() + context.retryAfterMs);
          this.setState(
            { kind: "COOLDOWN", until, reason: "RATE_LIMITED" },
            context,
          );
        }
        return this.state;
      }

      default:
        return this.state;
    }
  }

  history(): ReadonlyArray<AvailabilityTransition> {
    return this.transitions;
  }

  private setState(
    next: ClassifierAvailability,
    context?: { runId?: string; model?: string },
  ): void {
    if (next.kind === this.state.kind) {
      // Only log once per transition kind.
      return;
    }
    const transition: AvailabilityTransition = {
      from: this.state.kind,
      to: next.kind,
      at: new Date(this.now()),
      reason: "reason" in next ? next.reason : undefined,
    };
    this.state = next;
    this.transitions.push(transition);

    if (next.kind === "COOLDOWN") {
      logger.info(
        {
          event: "classifier_cooldown_started",
          runId: context?.runId,
          model: context?.model,
          blockedUntil: next.until.toISOString(),
          reason: next.reason,
        },
        "Classifier cooldown started",
      );
    } else if (next.kind === "UNAVAILABLE_FOR_RUN" && !this.disabledLogged) {
      this.disabledLogged = true;
      logger.warn(
        {
          event: "classifier_disabled_for_run",
          runId: context?.runId,
          model: context?.model,
          reason: next.reason,
        },
        "Classifier disabled for this run",
      );
    }
  }
}
