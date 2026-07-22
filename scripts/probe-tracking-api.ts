import * as fs from "fs";
import * as path from "path";
import * as dotenv from "dotenv";

dotenv.config();

const API_KEY = process.env.TRACKING_API_KEY;
const BASE_URL = process.env.TRACKING_API_BASE_URL;

async function probeApi() {
  if (!API_KEY || !BASE_URL) {
    console.error(
      "TRACKING_API_KEY and TRACKING_API_BASE_URL environment variables are required",
    );
    process.exit(1);
  }

  const results: unknown[] = [];
  const endpoints = [
    { name: "health", url: `${BASE_URL}/` },
    { name: "sample_shipment", url: `${BASE_URL}/tracking/SHP-00001` },
    { name: "exception_shipment", url: `${BASE_URL}/tracking/SHP-00042` },
    { name: "nonexistent_shipment", url: `${BASE_URL}/tracking/SHP-99999` },
  ];

  for (const endpoint of endpoints) {
    console.log(`Probing ${endpoint.name}...`);
    try {
      const start = Date.now();
      const response = await fetch(endpoint.url, {
        headers: endpoint.name === "health" ? {} : { "x-api-key": API_KEY },
      });
      const latency = Date.now() - start;
      const contentType = response.headers.get("content-type");
      const status = response.status;
      let data: unknown = null;
      if (contentType?.includes("application/json")) {
        data = await response.json();
      } else {
        data = await response.text();
      }
      results.push({
        endpoint: endpoint.name,
        status,
        latency,
        contentType,
        data,
      });
    } catch (error: unknown) {
      results.push({
        endpoint: endpoint.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const outputPath = "./output/tracking-api-probe.json";
  if (!fs.existsSync(path.dirname(outputPath))) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  }
  fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
  console.log(`Probe results written to ${outputPath}`);
}

probeApi().catch(console.error);
