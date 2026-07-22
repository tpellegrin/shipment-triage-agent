import { z } from "zod";
function nullishOptional<T extends z.ZodTypeAny>(schema: T) {
  return schema.nullish().transform((value) => value ?? undefined);
}

export const TrackingDetailSchema = z.object({
  shipmentId: z.string(),
  scac: nullishOptional(z.string()),
  currentStatus: z.string(),
  statusReason: nullishOptional(z.string()),
  lastEventTime: nullishOptional(z.string()),
  promisedDeliveryDate: nullishOptional(z.string()),
  estimatedDeliveryDate: nullishOptional(z.string()),
  origin: nullishOptional(
    z.object({
      city: nullishOptional(z.string()),
      state: nullishOptional(z.string()),
    }),
  ),
  destination: nullishOptional(
    z.object({
      city: nullishOptional(z.string()),
      state: nullishOptional(z.string()),
    }),
  ),
  referenceNumbers: nullishOptional(z.record(z.string())),
  pieces: nullishOptional(z.number()),
  weightLbs: nullishOptional(z.number()),
  scanHistory: nullishOptional(
    z.array(
      z.object({
        time: z.string(),
        status: z.string(),
        city: nullishOptional(z.string()),
        state: nullishOptional(z.string()),
      }),
    ),
  ),
  exceptionNotes: nullishOptional(z.string()),
});

export type TrackingDetail = z.infer<typeof TrackingDetailSchema>;

export interface AttemptRecord {
  timestamp: Date;
  status: number | "error";
  error?: string;
  latency: number;
}

export type EnrichmentResult =
  | {
      kind: "TRUSTED";
      data: TrackingDetail;
      attempts: AttemptRecord[];
    }
  | {
      kind: "UNTRUSTED";
      reason: string;
      rawData?: any;
      attempts: AttemptRecord[];
    }
  | {
      kind: "UNAVAILABLE";
      reason: string;
      attempts: AttemptRecord[];
    };
