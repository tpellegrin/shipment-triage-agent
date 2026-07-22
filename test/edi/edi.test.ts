import { describe, it, expect } from "vitest";
import { Edi214Builder } from "edi/edi214-builder";
import { Edi214Validator } from "edi/edi214-validator";

describe("EDI 214 Generation", () => {
  const builder = new Edi214Builder();
  const validator = new Edi214Validator();

  it("should generate a valid EDI message with correct X12 codes and ISA formatting", () => {
    const input = {
      shipmentId: "SHP-00042",
      carrierCode: "UPSN",
      statusCode: "EX",
      reasonCode: "DAMAGED",
      occurredAt: new Date("2026-06-29T06:00:00Z"),
      location: { city: "Columbus", state: "OH" },
      remark: "Damaged in transit",
    };
    const envelope = {
      senderId: "SENDER",
      receiverId: "RECEIVER",
      controlNumber: 123456789,
    };

    const edi = builder.build(input, envelope);

    // Check ISA segment length (should be 105)
    const segments = edi.split("~");
    expect(segments[0].length).toBe(105);
    expect(segments[0]).toContain("SENDER         ");
    expect(segments[0]).toContain("RECEIVER       ");

    // Check B10
    expect(edi).toContain("B10*SHP-00042*SHP-00042*UPSN");

    // Check AT7
    // Builder now takes what it's given
    expect(edi).toContain("AT7*EX*DAMAGED**");

    const errors = validator.validate(edi);
    expect(errors).toEqual([]);
  });

  it("should sanitize delimiters using visible placeholders", () => {
    const input = {
      shipmentId: "SHP*123",
      carrierCode: "UPSN",
      statusCode: "EX",
      occurredAt: new Date(),
    };
    const envelope = { senderId: "S", receiverId: "R", controlNumber: 1 };
    const edi = builder.build(input, envelope);
    expect(edi).not.toContain("SHP*123");
    expect(edi).toContain("SHP#123");
  });
});
