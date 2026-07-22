import { z } from "zod";

export const RawCarrierEventSchema = z.record(z.any());
export type RawCarrierEvent = z.infer<typeof RawCarrierEventSchema>;

export type ParsedLine =
  | {
      status: "VALID";
      lineNumber: number;
      raw: RawCarrierEvent;
    }
  | {
      status: "INVALID";
      lineNumber: number;
      reason: string;
      rawText: string;
    };
