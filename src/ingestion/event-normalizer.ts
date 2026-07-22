import {
  CanonicalStatus,
  DeliveryCommitment,
  NormalizedEvent,
} from "domain/normalized-event";
import { RawCarrierEvent } from "domain/raw-event";
import {
  OperationalCondition,
  RulesPolicy,
  ShipmentPhase,
  defaultRulesPolicy,
} from "trigger/rules-policy";
import * as crypto from "crypto";

/**
 * Result of interpreting a raw carrier code + free-text into the
 * canonical shipment-triage vocabulary. Every carrier mapper returns
 * this triple so the normalizer's downstream logic (commitment
 * resolution, event id hashing, warnings) stays carrier-agnostic.
 */
interface StatusInterpretation {
  legacy: Exclude<CanonicalStatus, "UNPARSEABLE">;
  phase: ShipmentPhase;
  condition: OperationalCondition;
  rawReason?: string;
}

/**
 * EventNormalizer is deliberately deterministic. Given the same raw
 * feed and the same `RulesPolicy` it must produce byte-identical
 * `NormalizedEvent` objects, because downstream tests (and the
 * reproducibility guarantees documented in
 * `docs/POLICIES.md`) depend on it.
 */
export class EventNormalizer {
  constructor(private policy: RulesPolicy = defaultRulesPolicy) {}

  normalize(raw: RawCarrierEvent, sourceLine: number): NormalizedEvent {
    const warnings: string[] = [];

    // ---- identity ----
    const shipmentId = String(
      raw.shipmentId || raw.tracking_number || raw.pro_number || "",
    );
    if (!shipmentId) {
      warnings.push("Missing shipment identity");
    }
    const carrier = String(raw.scac || raw.carrier || "UNKNOWN");

    // ---- status interpretation (phase + condition) ----
    let rawStatus = "UNKNOWN";
    let interp: StatusInterpretation = {
      legacy: "UNKNOWN",
      phase: "UNKNOWN",
      condition: "UNKNOWN_EXCEPTION",
    };

    if (carrier === "UPSN") {
      rawStatus = raw.statusText || raw.statusCode || "UNKNOWN";
      interp = this.interpretUpsn(raw.statusCode, rawStatus);
    } else if (carrier === "FXFE") {
      rawStatus =
        raw.event?.description || String(raw.event?.code ?? "UNKNOWN");
      interp = this.interpretFxfe(raw.event?.code, raw.event?.description);
    } else if (carrier === "ESTE") {
      rawStatus = raw.status || "UNKNOWN";
      interp = this.interpretEste(rawStatus);
    } else {
      warnings.push(`Unknown carrier: ${carrier}`);
    }

    // ---- timestamp ----
    let timestamp: Date;
    const rawTs = raw.ts || raw.event_time || raw.datetime;
    let isUnparseable = false;

    if (typeof rawTs === "number") {
      timestamp = new Date(rawTs);
    } else if (typeof rawTs === "string") {
      // ESTE uses local MM/DD/YYYY HH:MM at their Eastern-Time HQ.
      if (carrier === "ESTE" && rawTs.includes("/")) {
        try {
          const [datePart, timePart] = rawTs.split(" ");
          const [m, d, y] = datePart.split("/");
          timestamp = new Date(
            `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${timePart}:00-05:00`,
          );
        } catch {
          timestamp = new Date(0);
          isUnparseable = true;
        }
      } else {
        timestamp = new Date(rawTs);
      }
    } else {
      timestamp = new Date(0);
      isUnparseable = true;
      warnings.push("Missing or invalid timestamp");
    }

    if (!isUnparseable && isNaN(timestamp.getTime())) {
      timestamp = new Date(0);
      isUnparseable = true;
      warnings.push(`Invalid timestamp: ${rawTs}`);
    }

    // ---- deterministic event id (sorted keys + source line) ----
    const sortedRaw = Object.keys(raw)
      .sort()
      .reduce((acc: Record<string, unknown>, key) => {
        acc[key] = raw[key];
        return acc;
      }, {});
    const eventId = crypto
      .createHash("sha256")
      .update(JSON.stringify(sortedRaw) + sourceLine)
      .digest("hex")
      .substring(0, 16);

    if (isUnparseable) {
      return {
        kind: "UNPARSEABLE",
        eventId,
        shipmentId,
        carrier,
        sourceLine,
        rawEvent: raw,
        warnings,
      };
    }

    // ---- location ----
    let location: { city?: string; state?: string } | undefined;
    if (raw.city || raw.state) {
      location = { city: raw.city, state: raw.state };
    } else if (raw.location) {
      location = {
        city: raw.location.city,
        state: raw.location.state || raw.location.region,
      };
    } else if (raw.terminal) {
      const parts = String(raw.terminal).split(",");
      location = { city: parts[0]?.trim(), state: parts[1]?.trim() };
    }

    // ---- commitment ----
    const commitment = this.extractCommitment(raw, warnings);

    return {
      kind: "VALID",
      eventId,
      shipmentId,
      carrier,
      canonicalStatus: interp.legacy,
      phase: interp.phase,
      operationalCondition: interp.condition,
      rawStatus,
      rawReason: interp.rawReason,
      timestamp,
      location,
      commitment,
      sourceLine,
      rawEvent: raw,
      warnings,
    };
  }

  // ---------- carrier mappings ----------
  //
  // Each mapper is table-driven and only depends on carrier-native
  // codes. `condition` is always `NORMAL` for pure movement scans, so
  // an event of kind "IN_TRANSIT" alone never contaminates the
  // exception detector; only carrier-reported abnormal conditions
  // (weather, damage, held, etc.) surface a non-NORMAL condition.

  private interpretUpsn(code: unknown, text: string): StatusInterpretation {
    const c = String(code || "").toUpperCase();
    switch (c) {
      case "PU":
        return {
          legacy: "PICKED_UP",
          phase: "IN_POSSESSION",
          condition: "NORMAL",
        };
      case "IT":
        return {
          legacy: "IN_TRANSIT",
          phase: "IN_TRANSIT",
          condition: "NORMAL",
        };
      case "AR":
        return {
          legacy: "AT_TERMINAL",
          phase: "AT_FACILITY",
          condition: "NORMAL",
        };
      case "DP":
        return {
          legacy: "IN_TRANSIT",
          phase: "IN_TRANSIT",
          condition: "NORMAL",
        };
      case "OD":
        return {
          legacy: "OUT_FOR_DELIVERY",
          phase: "OUT_FOR_DELIVERY",
          condition: "NORMAL",
        };
      case "DL":
        return { legacy: "DELIVERED", phase: "DELIVERED", condition: "NORMAL" };
      case "DE":
        return {
          legacy: "EXCEPTION",
          phase: "OUT_FOR_DELIVERY",
          condition: "DELIVERY_EXCEPTION",
          rawReason: text,
        };
      case "HL":
        return {
          legacy: "EXCEPTION",
          phase: "AT_FACILITY",
          condition: "HELD",
          rawReason: text,
        };
      case "EX":
        return {
          legacy: "EXCEPTION",
          phase: "UNKNOWN",
          condition: "UNKNOWN_EXCEPTION",
          rawReason: text,
        };
    }
    return {
      legacy: "UNKNOWN",
      phase: "UNKNOWN",
      condition: "UNKNOWN_EXCEPTION",
      rawReason: text,
    };
  }

  private interpretFxfe(
    code: unknown,
    description: unknown,
  ): StatusInterpretation {
    const n = typeof code === "number" ? code : parseInt(String(code));
    const desc = String(description || "");
    switch (n) {
      case 100:
        return {
          legacy: "PICKED_UP",
          phase: "IN_POSSESSION",
          condition: "NORMAL",
        };
      case 200:
        return {
          legacy: "IN_TRANSIT",
          phase: "IN_TRANSIT",
          condition: "NORMAL",
        };
      case 300:
        return {
          legacy: "AT_TERMINAL",
          phase: "AT_FACILITY",
          condition: "NORMAL",
        };
      case 320:
        return {
          legacy: "IN_TRANSIT",
          phase: "IN_TRANSIT",
          condition: "NORMAL",
        };
      case 400:
        return {
          legacy: "OUT_FOR_DELIVERY",
          phase: "OUT_FOR_DELIVERY",
          condition: "NORMAL",
        };
      case 500:
        return { legacy: "DELIVERED", phase: "DELIVERED", condition: "NORMAL" };
      case 850:
        return {
          legacy: "EXCEPTION",
          phase: "AT_FACILITY",
          condition: "HELD",
          rawReason: desc || "Held",
        };
      case 900:
        return {
          legacy: "EXCEPTION",
          phase: "OUT_FOR_DELIVERY",
          condition: "DELIVERY_EXCEPTION",
          rawReason: desc,
        };
      case 950:
        return {
          legacy: "EXCEPTION",
          phase: "IN_TRANSIT",
          condition: "WEATHER_DELAY",
          rawReason: desc,
        };
    }
    // Free-text fallback covers unknown numeric codes that describe
    // known conditions in prose.
    const u = desc.toUpperCase();
    if (u.includes("DAMAG"))
      return {
        legacy: "EXCEPTION",
        phase: "IN_TRANSIT",
        condition: "DAMAGED",
        rawReason: desc,
      };
    if (u.includes("LOST") || u.includes("MISSING"))
      return {
        legacy: "EXCEPTION",
        phase: "UNKNOWN",
        condition: "LOST",
        rawReason: desc,
      };
    return {
      legacy: "UNKNOWN",
      phase: "UNKNOWN",
      condition: "UNKNOWN_EXCEPTION",
      rawReason: desc,
    };
  }

  private interpretEste(text: string): StatusInterpretation {
    const s = text.toUpperCase();
    if (s.includes("PICKED UP"))
      return {
        legacy: "PICKED_UP",
        phase: "IN_POSSESSION",
        condition: "NORMAL",
      };
    if (s.includes("DELIVERED"))
      return { legacy: "DELIVERED", phase: "DELIVERED", condition: "NORMAL" };
    if (s.includes("OUT FOR DELIVERY"))
      return {
        legacy: "OUT_FOR_DELIVERY",
        phase: "OUT_FOR_DELIVERY",
        condition: "NORMAL",
      };
    if (s.includes("ARRIVED"))
      return {
        legacy: "AT_TERMINAL",
        phase: "AT_FACILITY",
        condition: "NORMAL",
      };
    if (s.includes("DEPART"))
      return { legacy: "IN_TRANSIT", phase: "IN_TRANSIT", condition: "NORMAL" };
    if (s.includes("IN TRANSIT"))
      return { legacy: "IN_TRANSIT", phase: "IN_TRANSIT", condition: "NORMAL" };
    if (s.includes("RETURN"))
      return {
        legacy: "RETURNED",
        phase: "RETURNED",
        condition: "NORMAL",
        rawReason: text,
      };
    if (s.includes("CANCEL"))
      return {
        legacy: "CANCELLED",
        phase: "CANCELLED",
        condition: "NORMAL",
        rawReason: text,
      };
    if (s.includes("MISSED DELIVERY APPOINTMENT"))
      return {
        legacy: "EXCEPTION",
        phase: "OUT_FOR_DELIVERY",
        condition: "MISSED_APPOINTMENT",
        rawReason: text,
      };
    if (s.includes("HELD - CONSIGNEE CLOSED"))
      return {
        legacy: "EXCEPTION",
        phase: "AT_FACILITY",
        condition: "CONSIGNEE_UNAVAILABLE",
        rawReason: text,
      };
    if (s.includes("HELD") || s.includes("HOLD"))
      return {
        legacy: "EXCEPTION",
        phase: "AT_FACILITY",
        condition: "HELD",
        rawReason: text,
      };
    if (s.includes("DAMAG"))
      return {
        legacy: "EXCEPTION",
        phase: "IN_TRANSIT",
        condition: "DAMAGED",
        rawReason: text,
      };
    if (s.includes("LOST") || s.includes("MISSING"))
      return {
        legacy: "EXCEPTION",
        phase: "UNKNOWN",
        condition: "LOST",
        rawReason: text,
      };
    if (s.includes("REFUS"))
      return {
        legacy: "EXCEPTION",
        phase: "OUT_FOR_DELIVERY",
        condition: "REFUSED",
        rawReason: text,
      };
    if (s.includes("ADDRESS"))
      return {
        legacy: "EXCEPTION",
        phase: "OUT_FOR_DELIVERY",
        condition: "ADDRESS_ISSUE",
        rawReason: text,
      };
    if (s.includes("WEATHER"))
      return {
        legacy: "EXCEPTION",
        phase: "IN_TRANSIT",
        condition: "WEATHER_DELAY",
        rawReason: text,
      };
    if (s.includes("MECHANICAL"))
      return {
        legacy: "EXCEPTION",
        phase: "IN_TRANSIT",
        condition: "MECHANICAL_DELAY",
        rawReason: text,
      };
    if (s.includes("DELAY") || s.includes("EXCEPTION"))
      return {
        legacy: "EXCEPTION",
        phase: "IN_TRANSIT",
        condition: "DELAYED",
        rawReason: text,
      };
    return {
      legacy: "UNKNOWN",
      phase: "UNKNOWN",
      condition: "UNKNOWN_EXCEPTION",
      rawReason: text,
    };
  }

  // ---------- commitment extraction ----------

  private extractCommitment(
    raw: RawCarrierEvent,
    warnings: string[],
  ): DeliveryCommitment | undefined {
    // Order matters: an appointment datetime is more specific than a
    // date-only SLA / promise, and UPSN never reports appointments.
    if (typeof raw.appt === "string" && raw.appt.trim().length > 0) {
      return this.resolveCommitment("APPT", raw.appt, warnings);
    }
    if (
      typeof raw.promisedDeliveryDate === "string" &&
      raw.promisedDeliveryDate.trim().length > 0
    ) {
      return this.resolveCommitment(
        "PROMISED",
        raw.promisedDeliveryDate,
        warnings,
      );
    }
    if (typeof raw.sla_date === "string" && raw.sla_date.trim().length > 0) {
      return this.resolveCommitment("SLA", raw.sla_date, warnings);
    }
    return undefined;
  }

  private resolveCommitment(
    source: DeliveryCommitment["source"],
    raw: string,
    warnings: string[],
  ): DeliveryCommitment | undefined {
    // Full datetime with an explicit offset / Z: trust it as-is.
    const hasTime = /[T ]\d{2}:\d{2}/.test(raw);
    const hasOffset = /Z|[+-]\d{2}:?\d{2}$/.test(raw);
    if (hasTime && hasOffset) {
      const d = new Date(raw);
      if (!isNaN(d.getTime())) {
        return {
          source,
          raw,
          resolvedAt: d,
          dateOnly: false,
          timezoneAssumption: "explicit-in-source",
        };
      }
    }
    // Full datetime with no offset: treat as the fallback local zone.
    if (hasTime && !hasOffset) {
      const offsetSign =
        this.policy.overdue.fallbackTimezoneOffsetMinutes >= 0 ? "+" : "-";
      const off = Math.abs(this.policy.overdue.fallbackTimezoneOffsetMinutes);
      const hh = String(Math.floor(off / 60)).padStart(2, "0");
      const mm = String(off % 60).padStart(2, "0");
      const iso = raw.replace(" ", "T") + `${offsetSign}${hh}:${mm}`;
      const d = new Date(iso);
      if (!isNaN(d.getTime())) {
        return {
          source,
          raw,
          resolvedAt: d,
          dateOnly: false,
          timezoneAssumption: this.policy.overdue.fallbackTimezoneLabel,
        };
      }
    }
    // Date-only: interpret as END-OF-DAY in the fallback timezone.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    if (dateOnly) {
      const offsetSign =
        this.policy.overdue.fallbackTimezoneOffsetMinutes >= 0 ? "+" : "-";
      const off = Math.abs(this.policy.overdue.fallbackTimezoneOffsetMinutes);
      const hh = String(Math.floor(off / 60)).padStart(2, "0");
      const mm = String(off % 60).padStart(2, "0");
      const d = new Date(`${raw}T23:59:59${offsetSign}${hh}:${mm}`);
      if (!isNaN(d.getTime())) {
        return {
          source,
          raw,
          resolvedAt: d,
          dateOnly: true,
          timezoneAssumption: this.policy.overdue.fallbackTimezoneLabel,
        };
      }
    }
    warnings.push(`Unparseable commitment (${source}): ${raw}`);
    return undefined;
  }
}
