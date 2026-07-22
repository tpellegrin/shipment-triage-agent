import * as fs from "fs";
import * as readline from "readline";
import * as path from "path";

async function inspectFeed(inputPath: string, outputPath: string) {
  const fileStream = fs.createReadStream(inputPath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  let totalLines = 0;
  let validJsonLines = 0;
  let invalidJsonLines = 0;
  const rawEvents: any[] = [];
  const malformedLineTexts: string[] = [];

  for await (const line of rl) {
    totalLines++;
    if (!line.trim()) continue;

    try {
      const event = JSON.parse(line);
      validJsonLines++;
      rawEvents.push(event);
    } catch (e) {
      invalidJsonLines++;
      malformedLineTexts.push(line);
    }
  }

  const shipmentMap = new Map<string, any[]>();
  const carriers = new Set<string>();
  const rawStatuses = new Set<string>();
  const rawReasons = new Set<string>();
  const timestampFormats = new Set<string>();
  const allFields = new Set<string>();
  const carrierFields = new Map<string, Set<string>>();

  const exactDuplicates = new Map<string, number>();

  rawEvents.forEach((event) => {
    const eventStr = JSON.stringify(event);
    exactDuplicates.set(eventStr, (exactDuplicates.get(eventStr) || 0) + 1);

    const shipmentId =
      event.shipmentId || event.tracking_number || event.pro_number || event.id;
    if (shipmentId) {
      if (!shipmentMap.has(shipmentId)) shipmentMap.set(shipmentId, []);
      shipmentMap.get(shipmentId)!.push(event);
    }

    const carrier = event.scac || event.carrier || event.carrier_code;
    if (carrier) {
      carriers.add(carrier);
      if (!carrierFields.has(carrier)) carrierFields.set(carrier, new Set());
      Object.keys(event).forEach((k) => carrierFields.get(carrier)!.add(k));
    }

    Object.keys(event).forEach((k) => allFields.add(k));

    const status =
      event.status ||
      event.statusText ||
      event.statusCode ||
      (event.event && event.event.description);
    if (status) rawStatuses.add(String(status));

    const reason = event.reason || event.reasonCode || event.exceptionReason;
    if (reason) rawReasons.add(String(reason));

    const ts =
      event.ts || event.event_time || event.datetime || event.timestamp;
    if (ts) {
      if (typeof ts === "number") timestampFormats.add("number");
      else if (typeof ts === "string") {
        if (ts.includes("T")) timestampFormats.add("ISO8601");
        else if (ts.includes("-")) timestampFormats.add("YYYY-MM-DD");
        else timestampFormats.add("other string");
      }
    }
  });

  const report = {
    totalLines,
    validJsonLines,
    invalidJsonLines,
    uniqueShipments: shipmentMap.size,
    eventsPerShipment: Array.from(shipmentMap.values()).map((v) => v.length),
    carriers: Array.from(carriers),
    rawStatuses: Array.from(rawStatuses).sort(),
    rawReasons: Array.from(rawReasons).sort(),
    timestampFormats: Array.from(timestampFormats),
    allFields: Array.from(allFields),
    carrierSpecificFields: Object.fromEntries(
      Array.from(carrierFields.entries()).map(([c, fields]) => [
        c,
        Array.from(fields),
      ]),
    ),
    exactDuplicatesCount: Array.from(exactDuplicates.values()).filter(
      (v) => v > 1,
    ).length,
    representativeTimelines: Object.fromEntries(
      Array.from(shipmentMap.entries()).slice(0, 3),
    ),
    malformedSamples: malformedLineTexts.slice(0, 5),
  };

  if (!fs.existsSync(path.dirname(outputPath))) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  }
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(`Report written to ${outputPath}`);
}

const args = process.argv.slice(2);
const inputArg = args.indexOf("--input");
const inputPath =
  inputArg !== -1 ? args[inputArg + 1] : "./data/input/events.jsonl";
const outputPath = "./output/inspection-report.json";

inspectFeed(inputPath, outputPath).catch(console.error);
