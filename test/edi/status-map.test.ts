import { describe, it, expect } from "vitest";
import { toEdiStatus, toEdiReason } from "edi/status-map";

describe("EDI Status Map", () => {
  it("should map categories to status codes", () => {
    expect(toEdiStatus("DELAY")).toBe("SD");
    expect(toEdiStatus("DAMAGE")).toBe("BE");
    expect(toEdiStatus("CUSTOMS_HOLD")).toBe("BE");
  });

  it("should map categories to reason codes", () => {
    expect(toEdiReason("DELAY")).toBe("BB");
    expect(toEdiReason("DAMAGE")).toBe("A3");
    expect(toEdiReason("ADDRESS_ISSUE")).toBe("AD");
  });

  it("should return null for unknown categories", () => {
    expect(toEdiStatus("UNKNOWN")).toBeUndefined();
  });
});
