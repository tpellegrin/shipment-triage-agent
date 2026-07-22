export class Edi214Validator {
  validate(edi: string): string[] {
    const errors: string[] = [];
    const segments = edi.split("~").filter((s) => s.trim().length > 0);

    if (segments.length < 9) {
      errors.push("EDI message too short");
    }

    if (!segments[0].startsWith("ISA")) errors.push("Missing ISA segment");
    if (!segments[segments.length - 1].startsWith("IEA"))
      errors.push("Missing IEA segment");

    // Robust segment parsing and validation
    for (const segment of segments) {
      const elements = segment.split("*");
      const tag = elements[0];

      if (tag === "ISA") {
        if (segment.length !== 105) {
          errors.push(
            `ISA segment must be exactly 105 characters (got ${segment.length})`,
          );
        }
        if (elements.length !== 17) {
          errors.push(
            `ISA segment must have 16 elements (got ${elements.length - 1})`,
          );
        }
      }

      if (tag === "SE") {
        const expectedCount = parseInt(elements[1], 10);
        const stIndex = segments.findIndex((s) => s.startsWith("ST"));
        const seIndex = segments.findIndex((s) => s.startsWith("SE"));
        const actualCount = seIndex - stIndex + 1;
        if (expectedCount !== actualCount) {
          errors.push(
            `SE segment count mismatch: expected ${expectedCount}, got ${actualCount}`,
          );
        }
      }
    }

    // Delimiter safety
    if (/\Wundefined\W|\Wnull\W|\[object Object\]/.test(edi)) {
      errors.push(
        "EDI contains suspected uninitialized variables (undefined/null/[object])",
      );
    }

    return errors;
  }
}
