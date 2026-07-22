import * as fs from "fs";
import * as readline from "readline";
import { ParsedLine, RawCarrierEventSchema } from "domain/raw-event";

export class JsonlReader {
  async *read(path: string): AsyncIterable<ParsedLine> {
    const fileStream = fs.createReadStream(path);
    const rl = readline.createInterface({
      input: fileStream,
      crlfDelay: Infinity,
    });

    let lineNumber = 0;
    for await (const line of rl) {
      lineNumber++;
      if (!line.trim()) continue;

      try {
        const raw = JSON.parse(line);
        const validated = RawCarrierEventSchema.parse(raw);
        yield {
          status: "VALID",
          lineNumber,
          raw: validated,
        };
      } catch (e: any) {
        yield {
          status: "INVALID",
          lineNumber,
          reason: e.message,
          rawText: line,
        };
      }
    }
  }
}
