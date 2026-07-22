import { Edi214Input, EdiEnvelope } from "./edi214-input";

export class Edi214Builder {
  private elementSeparator = "*";
  private segmentTerminator = "~";

  build(input: Edi214Input, envelope: EdiEnvelope): string {
    const segments: string[] = [];

    const now = new Date();
    const dateYYMMDD = this.formatDate(now, "YYMMDD");
    const timeHHMM = this.formatTime(now, "HHMM");
    const controlStr = String(envelope.controlNumber).padStart(9, "0");

    // ISA
    segments.push(
      "ISA" +
        this.elementSeparator +
        "00" +
        this.elementSeparator +
        "          " +
        this.elementSeparator +
        "00" +
        this.elementSeparator +
        "          " +
        this.elementSeparator +
        "ZZ" +
        this.elementSeparator +
        envelope.senderId.padEnd(15, " ") +
        this.elementSeparator +
        "ZZ" +
        this.elementSeparator +
        envelope.receiverId.padEnd(15, " ") +
        this.elementSeparator +
        dateYYMMDD +
        this.elementSeparator +
        timeHHMM +
        this.elementSeparator +
        "U" +
        this.elementSeparator +
        "00401" +
        this.elementSeparator +
        controlStr +
        this.elementSeparator +
        "0" +
        this.elementSeparator +
        "P" +
        this.elementSeparator +
        ">",
    );

    // GS
    segments.push(
      this.join(
        "GS",
        "QM",
        envelope.senderId,
        envelope.receiverId,
        this.formatDate(now, "YYYYMMDD"),
        timeHHMM,
        controlStr,
        "X",
        "004010",
      ),
    );

    // ST
    segments.push(this.join("ST", "214", "0001"));

    // B10
    segments.push(
      this.join(
        "B10",
        input.referenceNumber || input.shipmentId,
        input.shipmentId,
        input.carrierCode,
      ),
    );

    // LX
    segments.push(this.join("LX", "1"));

    // AT7
    const eventDate = this.formatDate(input.occurredAt, "YYYYMMDD");
    const eventTime = this.formatTime(input.occurredAt, "HHMM");

    segments.push(
      this.join(
        "AT7",
        input.statusCode,
        input.reasonCode || "",
        "",
        "",
        eventDate,
        eventTime,
        "LT",
      ),
    );

    // MS1
    if (input.location?.city && input.location?.state) {
      segments.push(
        this.join(
          "MS1",
          input.location.city,
          input.location.state,
          input.location.country || "US",
        ),
      );
    }

    // L11
    if (input.remark) {
      segments.push(this.join("L11", input.remark.substring(0, 30), "ZZ"));
    }

    // SE count includes ST and SE themselves
    const transactionSegments = segments.slice(2);
    const finalSeCount = transactionSegments.length + 1;
    segments.push(this.join("SE", String(finalSeCount), "0001"));

    // GE
    segments.push(this.join("GE", "1", controlStr));

    // IEA
    segments.push(this.join("IEA", "1", controlStr));

    return segments.join(this.segmentTerminator) + this.segmentTerminator;
  }

  private join(...elements: string[]): string {
    return elements.map((e) => this.sanitize(e)).join(this.elementSeparator);
  }

  private sanitize(val: string): string {
    if (
      val.includes(this.elementSeparator) ||
      val.includes(this.segmentTerminator) ||
      val.includes(">")
    ) {
      // If data contains separators, we must replace them to avoid malforming the EDI.
      // We'll use a visible placeholder to avoid silent corruption.
      return val.replace(/[*~>]/g, "#");
    }
    return val;
  }

  private formatDate(date: Date, format: "YYMMDD" | "YYYYMMDD"): string {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, "0");
    const d = String(date.getUTCDate()).padStart(2, "0");
    if (format === "YYMMDD") return `${String(y).substring(2)}${m}${d}`;
    return `${y}${m}${d}`;
  }

  private formatTime(date: Date, format: "HHMM"): string {
    const h = String(date.getUTCHours()).padStart(2, "0");
    const m = String(date.getUTCMinutes()).padStart(2, "0");
    return `${h}${m}`;
  }
}
