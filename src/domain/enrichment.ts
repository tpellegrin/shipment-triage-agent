import { z } from "zod";

export const TrackingDetailSchema = z.object({
  shipmentId: z.string(),
  scac: z.string(),
  currentStatus: z.string(),
  statusReason: z.string().optional(),
  lastEventTime: z.string(),
  promisedDeliveryDate: z.string().optional(),
  estimatedDeliveryDate: z.string().optional(),
  origin: z
    .object({
      city: z.string().optional(),
      state: z.string().optional(),
    })
    .optional(),
  destination: z
    .object({
      city: z.string().optional(),
      state: z.string().optional(),
    })
    .optional(),
  referenceNumbers: z.record(z.string()).optional(),
  pieces: z.number().optional(),
  weightLbs: z.number().optional(),
  scanHistory: z
    .array(
      z.object({
        time: z.string(),
        status: z.string(),
        city: z.string().optional(),
        state: z.string().optional(),
      }),
    )
    .optional(),
  exceptionNotes: z.string().optional(),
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
