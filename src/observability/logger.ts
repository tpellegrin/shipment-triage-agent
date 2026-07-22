import pino from "pino";

const isDev = process.env.NODE_ENV === "development";

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  transport: isDev
    ? {
        target: "pino-pretty",
        options: {
          colorize: true,
        },
      }
    : undefined,
});

export function setLogLevel(level: string) {
  logger.level = level;
}

export function createShipmentLogger(runId: string, shipmentId: string) {
  return logger.child({ runId, shipmentId });
}
