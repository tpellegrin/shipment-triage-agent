import * as fs from "fs";
import * as crypto from "crypto";
import { parseArgs } from "util";
import { TriageApplication } from "application/run-triage";
import { composeApplication } from "application/composition";
import { describeRulePolicy } from "trigger/rules-policy";
import { logger, setLogLevel } from "observability/logger";
import * as dotenv from "dotenv";
import { validateConfig } from "application/config";

dotenv.config();

function deriveRunId(inputPath: string): string {
  try {
    const inputContent = fs.readFileSync(inputPath);
    return crypto
      .createHash("sha256")
      .update(inputContent)
      .digest("hex")
      .substring(0, 10);
  } catch (err) {
    return `run_${Date.now()}`;
  }
}

async function listCandidates(app: TriageApplication) {
  const candidates = await app.listCandidates();
  console.log("\n--- Exception Candidates ---");
  console.table(candidates);
  console.log(`Total candidates: ${candidates.length}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string", default: "./data/input/events.jsonl" },
      output: { type: "string", default: "./output" },
      demo: { type: "boolean", default: false },
      "as-of": { type: "string" },
      verbose: { type: "boolean", default: false },
      "allow-fake-classifier": { type: "boolean", default: false },
      "shipment-id": { type: "string" },
      "max-candidates": { type: "string" },
      concurrency: { type: "string" },
      "list-candidates": { type: "boolean", default: false },
    },
  });

  if (values.verbose) {
    setLogLevel("debug");
  }

  const runId = deriveRunId(values.input!);
  const config = validateConfig(process.env, { ...values, runId });

  const rulePolicyDescription = describeRulePolicy();
  logger.info(
    {
      event: "cli_started",
      mode: config.mode,
      rulePolicy: rulePolicyDescription,
    },
    config.mode === "DEMO" ? "Running in DEMO mode" : "Running in LIVE mode",
  );

  const controller = new AbortController();
  const app = composeApplication(config, { signal: controller.signal });

  if (values["list-candidates"]) {
    await listCandidates(app);
    return;
  }
  let sigintCount = 0;
  const onSigint = () => {
    sigintCount += 1;
    if (sigintCount === 1) {
      logger.info(
        { event: "shutdown_requested", runId: config.runId },
        "SIGINT received, shutting down gracefully...",
      );
      controller.abort();
      return;
    }
    // Second SIGINT: force immediate termination.
    logger.warn(
      { event: "shutdown_forced", runId: config.runId },
      "Second SIGINT received, forcing immediate exit",
    );
    process.exit(130);
  };
  process.on("SIGINT", onSigint);

  try {
    const summary = await app.run(controller.signal);
    console.log("\n--- Run Summary ---");
    console.log(JSON.stringify(summary, null, 2));

    if (summary.status === "INTERRUPTED") {
      process.exit(130);
    }
  } catch (err) {
    logger.error({ err }, "Fatal error");
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
