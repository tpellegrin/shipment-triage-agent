import { CanonicalStatus, NormalizedEvent } from "domain/normalized-event";
import { RawCarrierEvent } from "domain/raw-event";
import * as crypto from "crypto";

export class EventNormalizer {
  normalize(raw: RawCarrierEvent, sourceLine: number): NormalizedEvent {
    const warnings: string[] = [];

    // Identify shipmentId
    const shipmentId = String(
      raw.shipmentId || raw.tracking_number || raw.pro_number || "",
    );
    if (!shipmentId) {
      warnings.push("Missing shipment identity");
    }

    // Identify carrier
    const carrier = String(raw.scac || raw.carrier || "UNKNOWN");

    // Identify status and reason
    let rawStatus = "UNKNOWN";
    const rawReason: string | undefined = undefined;
    let canonicalStatus: CanonicalStatus = "UNKNOWN";

    if (carrier === "UPSN") {
      rawStatus = raw.statusText || raw.statusCode || "UNKNOWN";
      canonicalStatus = this.mapUpsnStatus(raw.statusCode, rawStatus);
    } else if (carrier === "FXFE") {
      rawStatus = raw.event?.description || "UNKNOWN";
      canonicalStatus = this.mapFxfeStatus(raw.event?.code, rawStatus);
    } else if (carrier === "ESTE") {
      rawStatus = raw.status || "UNKNOWN";
      canonicalStatus = this.mapEsteStatus(rawStatus);
    }

    // Timestamp normalization
    let timestamp: Date;
    const rawTs = raw.ts || raw.event_time || raw.datetime;
    let isUnparseable = false;

    if (typeof rawTs === "number") {
      timestamp = new Date(rawTs);
    } else if (typeof rawTs === "string") {
      // ESTE uses MM/DD/YYYY HH:MM
      if (carrier === "ESTE" && rawTs.includes("/")) {
        try {
          const [datePart, timePart] = rawTs.split(" ");
          const [m, d, y] = datePart.split("/");
          // ESTE timestamps are recorded in Eastern Time; pin an explicit offset
          // instead of silently treating them as UTC.
          timestamp = new Date(
            `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}T${timePart}:00-05:00`,
          );
        } catch (e) {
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

    // Deterministic event id: hash sorted raw keys so the same input always produces the same id.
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

    // Location normalization
    let location: { city?: string; state?: string } | undefined = undefined;
    if (raw.city || raw.state) {
      location = { city: raw.city, state: raw.state };
    } else if (raw.location) {
      location = {
        city: raw.location.city,
        state: raw.location.state || raw.location.region,
      };
    } else if (raw.terminal) {
      const parts = raw.terminal.split(",");
      location = {
        city: parts[0]?.trim(),
        state: parts[1]?.trim(),
      };
    }

    return {
      kind: "VALID",
      eventId,
      shipmentId,
      carrier,
      canonicalStatus: canonicalStatus as Exclude<
        CanonicalStatus,
        "UNPARSEABLE"
      >,
      rawStatus,
      rawReason,
      timestamp,
      location,
      sourceLine,
      rawEvent: raw,
      warnings,
    };
  }

  private mapUpsnStatus(code: unknown, text: string): CanonicalStatus {
    const s = String(code || text).toUpperCase();
    if (s === "PU" || s.includes("PICKED UP")) return "PICKED_UP";
    if (s === "IT" || s.includes("IN TRANSIT")) return "IN_TRANSIT";
    if (s === "AR" || s.includes("ARRIVED")) return "AT_TERMINAL";
    if (s === "DP" || s.includes("DEPARTED")) return "IN_TRANSIT";
    if (s === "OD" || s.includes("OUT FOR DELIVERY")) return "OUT_FOR_DELIVERY";
    if (s === "DL" || s.includes("DELIVERED")) return "DELIVERED";
    if (s === "EX" || s.includes("EXCEPTION")) return "EXCEPTION";
    return "UNKNOWN";
  }

  private mapFxfeStatus(_code: unknown, text: string): CanonicalStatus {
    const s = text.toUpperCase();
    if (s.includes("PICKED UP")) return "PICKED_UP";
    if (s.includes("IN TRANSIT")) return "IN_TRANSIT";
    if (s.includes("ARRIVED")) return "AT_TERMINAL";
    if (s.includes("DEPARTED")) return "IN_TRANSIT";
    if (s.includes("OUT FOR DELIVERY")) return "OUT_FOR_DELIVERY";
    if (s.includes("DELIVERED")) return "DELIVERED";
    if (s.includes("DELAY") || s.includes("EXCEPTION")) return "EXCEPTION";
    return "UNKNOWN";
  }

  private mapEsteStatus(text: string): CanonicalStatus {
    const s = text.toUpperCase();
    if (s.includes("PICKED UP")) return "PICKED_UP";
    if (s.includes("IN TRANSIT")) return "IN_TRANSIT";
    if (s.includes("ARRIVED")) return "AT_TERMINAL";
    if (s.includes("DEPARTED")) return "IN_TRANSIT";
    if (s.includes("OUT FOR DELIVERY")) return "OUT_FOR_DELIVERY";
    if (s.includes("DELIVERED")) return "DELIVERED";
    if (s.includes("DELAY") || s.includes("EXCEPTION") || s.includes("MISSED"))
      return "EXCEPTION";
    return "UNKNOWN";
  }
}
