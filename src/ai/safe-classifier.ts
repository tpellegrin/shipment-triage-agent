import { ClassifierPort } from "application/ports";
import { PolicyValidator } from "./policy-validator";
import { FallbackClassifier, FallbackReason } from "./fallback-classifier";
import {
  ClassificationInput,
  ClassificationResult,
} from "domain/classification";
import { ShipmentTimeline } from "domain/shipment-timeline";
import { logger } from "observability/logger";
import { ClassifierAvailabilityGate } from "./classifier-availability";
import { parseProviderError } from "./provider-errors";
import {
  ClassificationTimeoutError,
  ClassifierTimeoutCategory,
} from "./classification-timing";

export type SafeClassificationResult =
  | {
      kind: "CLASSIFIED";
      classification: ClassificationResult;
      source: "LIVE";
    }
  | {
      kind: "FALLBACK";
      classification: ClassificationResult;
      reason: FallbackReason;
    };

export interface SafeClassifierOptions {
  availability?: ClassifierAvailabilityGate;
  runId?: string;
  model?: string;
}

export class SafeClassifier {
  private readonly availability?: ClassifierAvailabilityGate;
  private readonly runId?: string;
  private readonly model?: string;

  constructor(
    private classifier: ClassifierPort,
    private validator: PolicyValidator,
    private fallback: FallbackClassifier,
    options: SafeClassifierOptions = {},
  ) {
    this.availability = options.availability;
    this.runId = options.runId;
    this.model = options.model;
  }

  async classify(
    input: ClassificationInput,
    timeline: ShipmentTimeline,
  ): Promise<SafeClassificationResult> {
    const shipmentId = input.shipment.shipmentId;
    const sLog = logger.child({ shipmentId, runId: this.runId });

    // 1. Fast-path: if the run has been disabled or is cooling down,
    //    fall back immediately without touching the provider.
    const gated = this.availability?.reserve();
    if (gated) {
      const reason = fallbackReasonForGate(gated);
      sLog.info(
        {
          event: "classification_fallback",
          reason,
          availability: gated.kind,
        },
        "Classifier unavailable, using fallback",
      );
      return {
        kind: "FALLBACK",
        classification: this.fallback.getFallback(shipmentId, [], reason),
        reason,
      };
    }

    try {
      const classification = await this.classifier.classify(input);
      const violations = this.validator.validate(classification, timeline);
      this.availability?.markSuccess();

      if (violations.length > 0) {
        sLog.warn({ violations }, "Classification policy violations detected");
        return {
          kind: "FALLBACK",
          classification: this.fallback.getFallback(
            shipmentId,
            classification.evidenceEventIds,
            "POLICY_VIOLATION",
          ),
          reason: "POLICY_VIOLATION",
        };
      }

      return { kind: "CLASSIFIED", classification, source: "LIVE" };
    } catch (err) {
      // Phase-precise timeout: the classifier already logged the
      // structured event with timing at warn level, so we only add
      // the fallback outcome. No stack trace for expected timeouts.
      if (err instanceof ClassificationTimeoutError) {
        const reason = fallbackReasonForTimeout(err.category);
        this.availability?.recordFailure(
          { kind: "TIMEOUT", isTemporary: true, isHardQuota: false },
          { runId: this.runId, model: this.model },
        );
        sLog.info(
          {
            event: "classification_fallback",
            reason,
            timeoutCategory: err.category,
          },
          "Classification timed out, using fallback",
        );
        return {
          kind: "FALLBACK",
          classification: this.fallback.getFallback(shipmentId, [], reason),
          reason,
        };
      }

      const parsed = (err as any)?.parsed ?? parseProviderError(err);
      const gateState = this.availability?.recordFailure(parsed, {
        retryAfterMs: parsed.retryAfterMs,
        runId: this.runId,
        model: this.model,
      });

      const reason = fallbackReasonForFailure(parsed.kind, gateState?.kind);
      sLog.info(
        {
          event: "classification_fallback",
          reason,
          providerKind: parsed.kind,
          status: parsed.status,
        },
        "Classification failed, using fallback",
      );

      return {
        kind: "FALLBACK",
        classification: this.fallback.getFallback(shipmentId, [], reason),
        reason,
      };
    }
  }
}

function fallbackReasonForTimeout(
  category: ClassifierTimeoutCategory,
): FallbackReason {
  // All timeout categories collapse to PROVIDER_TIMEOUT for the
  // deterministic fallback classifier's rationale, but the structured
  // log preserves the precise category for the operator.
  switch (category) {
    case "RUN_ABORTED":
      return "PROVIDER_UNAVAILABLE";
    default:
      return "PROVIDER_TIMEOUT";
  }
}

function fallbackReasonForGate(state: {
  kind: "COOLDOWN" | "UNAVAILABLE_FOR_RUN" | "AVAILABLE";
}): FallbackReason {
  if (state.kind === "COOLDOWN") return "PROVIDER_RATE_LIMITED";
  if (state.kind === "UNAVAILABLE_FOR_RUN") {
    const reason = (state as any).reason as string | undefined;
    if (reason === "QUOTA_EXHAUSTED") return "PROVIDER_QUOTA_EXHAUSTED";
    if (reason === "AUTHENTICATION_FAILED") return "PROVIDER_UNAVAILABLE";
    return "PROVIDER_UNAVAILABLE";
  }
  return "PROVIDER_ERROR";
}

function fallbackReasonForFailure(
  kind: string,
  gateKind?: "AVAILABLE" | "COOLDOWN" | "UNAVAILABLE_FOR_RUN",
): FallbackReason {
  if (gateKind === "UNAVAILABLE_FOR_RUN") {
    return kind === "AUTHENTICATION_FAILED"
      ? "PROVIDER_UNAVAILABLE"
      : "PROVIDER_QUOTA_EXHAUSTED";
  }
  switch (kind) {
    case "RATE_LIMITED":
      return "PROVIDER_RATE_LIMITED";
    case "QUOTA_EXHAUSTED":
      return "PROVIDER_QUOTA_EXHAUSTED";
    case "TIMEOUT":
      return "PROVIDER_TIMEOUT";
    case "AUTHENTICATION_FAILED":
    case "MODEL_UNAVAILABLE":
      return "PROVIDER_UNAVAILABLE";
    case "INVALID_RESPONSE":
      return "INVALID_STRUCTURED_OUTPUT";
    default:
      return "PROVIDER_ERROR";
  }
}
