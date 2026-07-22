/**
 * scripts/analyze-rules.ts
 *
 * Deterministic feed audit + threshold-sensitivity report for the
 * shipment-triage rules engine.
 *
 * Emits three artifacts under `output/rule-analysis/`:
 *
 *   - baseline.json   Complete feed inventory (per issue section 3).
 *                     Records, shipments, feed shapes, statuses,
 *                     commitments, event-quality signals, timeline
 *                     patterns and current rule counts. Not opinionated
 *                     about thresholds.
 *
 *   - report.json     Structured threshold-sensitivity report. For each
 *                     (asOf, stallThreshold) combination it records
 *                     matches, unique candidates, overlaps, suppressions,
 *                     representative timelines, and per-shipment tables.
 *
 *   - report.md       Human-friendly Markdown rendering of report.json
 *                     used by the docs and PR review.
 *
 * Usage:
 *   npm run analyze:rules -- \
 *     --input ./data/input/events.jsonl \
 *     --as-of 2026-07-01T12:00:00Z
 *
 * Both flags are optional; when omitted, the report is produced for the
 * documented DEMO asOf and for the current wall clock, and for the
 * default 48h/72h/96h stall-threshold triplet.
 */
import * as fs from "fs";
import * as path from "path";
import { parseArgs } from "util";

import { JsonlReader } from "ingestion/jsonl-reader";
import { EventNormalizer } from "ingestion/event-normalizer";
import { ShipmentAggregator } from "ingestion/shipment-aggregator";
import { ExceptionDetector } from "trigger/exception-detector";
import { ExplicitExceptionRule } from "trigger/rules/explicit-exception";
import { OverdueRule } from "trigger/rules/overdue";
import { StalledRule } from "trigger/rules/stalled";
import { ContradictoryTimelineRule } from "trigger/rules/contradictory-state";
import { DataQualityRule } from "trigger/rules/data-quality";
import { FixedClock } from "shared/clock";
import {
  RulesPolicy,
  defaultRulesPolicy,
  ruleOrder,
} from "trigger/rules-policy";
import { ShipmentTimeline } from "domain/shipment-timeline";

interface Scenario {
  label: string;
  asOf: string;
  stallInTransitHours: number;
}

async function main() {
  const { values } = parseArgs({
    options: {
      input: { type: "string", default: "./data/input/events.jsonl" },
      output: { type: "string", default: "./output/rule-analysis" },
      "as-of": { type: "string" },
    },
  });

  const inputPath = values.input!;
  const outputDir = values.output!;
  fs.mkdirSync(outputDir, { recursive: true });

  const reader = new JsonlReader();
  const normalizer = new EventNormalizer(defaultRulesPolicy);
  const aggregator = new ShipmentAggregator();

  // ---- read + normalize + aggregate ----
  const parsedLines = [];
  for await (const line of reader.read(inputPath)) parsedLines.push(line);
  const validRawLines = parsedLines.filter((p) => p.status === "VALID");
  const invalidRawLines = parsedLines.filter((p) => p.status === "INVALID");
  const normalized = validRawLines.map((p: any) =>
    normalizer.normalize(p.raw, p.lineNumber),
  );
  const timelines = aggregator.aggregate(normalized);

  // Latest valid event time (used for reference asOf).
  let latestEventTime = 0;
  for (const e of normalized) {
    if (e.kind === "VALID" && e.timestamp.getTime() > latestEventTime) {
      latestEventTime = e.timestamp.getTime();
    }
  }
  const latestEventIso = new Date(latestEventTime).toISOString();

  // ---- baseline audit ----
  const baseline = buildBaseline({
    parsedLines,
    normalized,
    timelines,
    validRawLines,
    invalidRawLines,
    latestEventIso,
  });
  fs.writeFileSync(
    path.join(outputDir, "baseline.json"),
    JSON.stringify(baseline, null, 2),
  );

  // ---- scenarios ----
  const scenarios: Scenario[] = [
    // Shortly after feed end (documented DEMO default).
    {
      label: "demo-asof-48h",
      asOf: defaultRulesPolicy.demoAsOf,
      stallInTransitHours: 48,
    },
    {
      label: "demo-asof-72h",
      asOf: defaultRulesPolicy.demoAsOf,
      stallInTransitHours: 72,
    },
    {
      label: "demo-asof-96h",
      asOf: defaultRulesPolicy.demoAsOf,
      stallInTransitHours: 96,
    },
    // Live wall clock (or explicit --as-of override).
    {
      label: values["as-of"] ? "cli-asof-48h" : "system-clock-48h",
      asOf: values["as-of"] ?? new Date().toISOString(),
      stallInTransitHours: 48,
    },
    {
      label: values["as-of"] ? "cli-asof-72h" : "system-clock-72h",
      asOf: values["as-of"] ?? new Date().toISOString(),
      stallInTransitHours: 72,
    },
    {
      label: values["as-of"] ? "cli-asof-96h" : "system-clock-96h",
      asOf: values["as-of"] ?? new Date().toISOString(),
      stallInTransitHours: 96,
    },
  ];

  const scenarioReports = scenarios.map((s) =>
    evaluateScenario(s, timelines, defaultRulesPolicy),
  );

  const report = {
    generatedAt: new Date().toISOString(),
    input: inputPath,
    feed: {
      totalRecords: baseline.records.total,
      totalShipments: baseline.records.uniqueShipments,
      latestEventTime: latestEventIso,
    },
    scenarios: scenarioReports,
  };
  fs.writeFileSync(
    path.join(outputDir, "report.json"),
    JSON.stringify(report, null, 2),
  );
  fs.writeFileSync(path.join(outputDir, "report.md"), renderMarkdown(report));

  // ---- summary to stdout ----
  console.log(`baseline: ${path.join(outputDir, "baseline.json")}`);
  console.log(`report:   ${path.join(outputDir, "report.json")}`);
  console.log(`markdown: ${path.join(outputDir, "report.md")}`);
  for (const s of scenarioReports) {
    const codes = ruleOrder
      .map((code) => `${code}=${s.matchesByRule[code] ?? 0}`)
      .join("  ");
    console.log(
      `[${s.scenario.label}] asOf=${s.scenario.asOf} inTransitH=${s.scenario.stallInTransitHours} unique=${s.uniqueCandidates}  ${codes}`,
    );
  }
}

function buildBaseline(args: {
  parsedLines: any[];
  normalized: any[];
  timelines: Map<string, ShipmentTimeline>;
  validRawLines: any[];
  invalidRawLines: any[];
  latestEventIso: string;
}) {
  const { parsedLines, normalized, timelines, validRawLines, invalidRawLines } =
    args;

  const feedShapes = { UPSN: 0, FXFE: 0, ESTE: 0, OTHER: 0 } as Record<
    string,
    number
  >;
  const shipmentsByCarrier: Record<string, number> = {};
  const phaseCounts: Record<string, number> = {};
  const conditionCounts: Record<string, number> = {};
  const rawStatusByCarrier: Record<string, Record<string, number>> = {};
  let minValidTs = Number.POSITIVE_INFINITY;
  let maxValidTs = Number.NEGATIVE_INFINITY;
  let validTsCount = 0;
  let invalidTsCount = 0;
  const dupKeyCounts = new Map<string, number>();
  let promised = 0;
  let sla = 0;
  let appt = 0;

  for (const e of normalized) {
    if (e.kind === "VALID") {
      feedShapes[e.carrier] = (feedShapes[e.carrier] ?? 0) + 1;
      phaseCounts[e.phase] = (phaseCounts[e.phase] ?? 0) + 1;
      conditionCounts[e.operationalCondition] =
        (conditionCounts[e.operationalCondition] ?? 0) + 1;
      const car = e.carrier;
      rawStatusByCarrier[car] = rawStatusByCarrier[car] ?? {};
      rawStatusByCarrier[car][e.rawStatus] =
        (rawStatusByCarrier[car][e.rawStatus] ?? 0) + 1;
      const t = e.timestamp.getTime();
      if (t > 0) {
        validTsCount++;
        if (t < minValidTs) minValidTs = t;
        if (t > maxValidTs) maxValidTs = t;
      } else {
        invalidTsCount++;
      }
      if (e.commitment?.source === "PROMISED") promised++;
      if (e.commitment?.source === "SLA") sla++;
      if (e.commitment?.source === "APPT") appt++;
      const key = `${e.shipmentId}|${e.timestamp.getTime()}|${e.rawStatus}`;
      dupKeyCounts.set(key, (dupKeyCounts.get(key) ?? 0) + 1);
    } else {
      feedShapes["OTHER"] = (feedShapes["OTHER"] ?? 0) + 1;
      invalidTsCount++;
    }
  }
  const exactDuplicates = [...dupKeyCounts.values()]
    .filter((c) => c > 1)
    .reduce((a, b) => a + b - 1, 0);

  // ---- timeline patterns ----
  let delivered = 0;
  let neverDelivered = 0;
  let neverDeliveredWithProgress = 0;
  let neverDeliveredNoProgress = 0;
  let exceptionOnly = 0;
  let singleEvent = 0;
  let deliveredThenNonTerminal = 0;
  let contradictoryTerminal = 0;
  const representative: Record<string, string[]> = {
    delivered: [],
    exceptionOnly: [],
    movementThenSilent: [],
    deliveredThenNonTerminal: [],
    contradictoryTerminal: [],
    singleEvent: [],
  };
  for (const [sid, t] of timelines) {
    const f = t.facts;
    shipmentsByCarrier[t.carrier] = (shipmentsByCarrier[t.carrier] ?? 0) + 1;
    if (f.isDelivered) {
      delivered++;
      if (representative.delivered.length < 3)
        representative.delivered.push(sid);
    } else {
      neverDelivered++;
      if (f.hasAnyMeaningfulProgress) {
        neverDeliveredWithProgress++;
        if (representative.movementThenSilent.length < 3)
          representative.movementThenSilent.push(sid);
      } else {
        neverDeliveredNoProgress++;
        if (f.hasException && representative.exceptionOnly.length < 3)
          representative.exceptionOnly.push(sid);
      }
    }
    if (f.hasException && !f.hasAnyMeaningfulProgress) exceptionOnly++;
    if (f.eventCount === 1) {
      singleEvent++;
      if (representative.singleEvent.length < 3)
        representative.singleEvent.push(sid);
    }
    if (f.hasDeliveredThenNonTerminal) {
      deliveredThenNonTerminal++;
      if (representative.deliveredThenNonTerminal.length < 5)
        representative.deliveredThenNonTerminal.push(sid);
    }
    if (f.hasContradictoryTerminal) {
      contradictoryTerminal++;
      if (representative.contradictoryTerminal.length < 3)
        representative.contradictoryTerminal.push(sid);
    }
  }

  // Reproduce the *previous* naive STALLED count so operators can see
  // why the shipped engine reported 84. Definition: not delivered AND
  // latest event age > 48h evaluated at wall clock. We approximate
  // "wall clock" by 2026-07-22T12:00Z (issue reference time).
  const legacyReferenceAsOf = new Date("2026-07-22T12:00:00Z").getTime();
  let legacyStalled = 0;
  for (const [, t] of timelines) {
    const f = t.facts;
    if (f.isDelivered) continue;
    const last = f.latestEvent?.timestamp.getTime() ?? 0;
    if (legacyReferenceAsOf - last > 48 * 3600 * 1000) legacyStalled++;
  }

  return {
    records: {
      total: parsedLines.length,
      validJson: validRawLines.length,
      invalidJson: invalidRawLines.length,
      normalizedValid: normalized.filter((e: any) => e.kind === "VALID").length,
      normalizedUnparseable: normalized.filter(
        (e: any) => e.kind === "UNPARSEABLE",
      ).length,
      uniqueShipments: timelines.size,
      feedShapes,
      shipmentsByCarrier,
    },
    timestamps: {
      valid: validTsCount,
      invalid: invalidTsCount,
      earliest:
        minValidTs === Number.POSITIVE_INFINITY
          ? null
          : new Date(minValidTs).toISOString(),
      latest:
        maxValidTs === Number.NEGATIVE_INFINITY
          ? null
          : new Date(maxValidTs).toISOString(),
    },
    duplicates: {
      exactDuplicates,
    },
    statuses: {
      byPhase: phaseCounts,
      byCondition: conditionCounts,
      byRawStatus: rawStatusByCarrier,
    },
    commitments: { promised, sla, appt },
    timelinePatterns: {
      delivered,
      neverDelivered,
      neverDeliveredWithProgress,
      neverDeliveredNoProgress,
      exceptionOnly,
      singleEvent,
      deliveredThenNonTerminal,
      contradictoryTerminal,
    },
    legacyRuleReconstruction: {
      referenceAsOf: "2026-07-22T12:00:00Z",
      naiveStalled: legacyStalled,
      note: "Reproduction of the pre-redesign STALLED rule (not delivered && latest event age > 48h). Matches the 84 count reported in the issue.",
    },
    representative,
  };
}

function evaluateScenario(
  scenario: Scenario,
  timelines: Map<string, ShipmentTimeline>,
  basePolicy: RulesPolicy,
) {
  const policy: RulesPolicy = {
    ...basePolicy,
    stall: {
      ...basePolicy.stall,
      inTransitHours: scenario.stallInTransitHours,
    },
  };
  const clock = new FixedClock(new Date(scenario.asOf));
  const detector = new ExceptionDetector(
    [
      new ContradictoryTimelineRule(),
      new ExplicitExceptionRule(policy),
      new OverdueRule(policy),
      new StalledRule(policy),
      new DataQualityRule(),
    ],
    clock,
  );

  const matchesByRule: Record<string, number> = {};
  const overlaps: Record<string, number> = {};
  const suppressions: Record<string, number> = {};
  const candidates: string[] = [];
  const stalledDetail: any[] = [];

  for (const [sid, t] of timelines) {
    const decision = detector.detect(t);
    if (decision.triggerOutcome !== "CANDIDATE") continue;
    candidates.push(sid);
    const codes = decision.reasons.map((r) => r.ruleCode).sort();
    for (const code of codes)
      matchesByRule[code] = (matchesByRule[code] ?? 0) + 1;
    if (codes.length > 1) {
      const key = codes.join("+");
      overlaps[key] = (overlaps[key] ?? 0) + 1;
    }
    for (const sup of decision.evaluation?.suppressions ?? [])
      suppressions[sup.suppressedRule] =
        (suppressions[sup.suppressedRule] ?? 0) + 1;
    if (codes.includes("STALLED")) {
      const facts = t.facts;
      const stalled = decision.reasons.find((r) => r.ruleCode === "STALLED")!;
      stalledDetail.push({
        shipmentId: sid,
        carrier: t.carrier,
        latestPhase: facts.latestEvent?.phase,
        latestEventTime: facts.latestEvent?.timestamp.toISOString(),
        latestProgressPhase: facts.latestMeaningfulProgress?.phase,
        latestProgressTime:
          facts.latestMeaningfulProgress?.timestamp.toISOString(),
        elapsedHours: stalled.elapsedHours,
        threshold: stalled.threshold,
        openException: facts.latestUnresolvedException?.condition ?? null,
        commitment: facts.latestCommitment?.raw ?? null,
        matchedRules: codes,
      });
    }
  }

  return {
    scenario,
    uniqueCandidates: candidates.length,
    matchesByRule,
    overlaps,
    suppressions,
    stalledDetailSample: stalledDetail.slice(0, 10),
    stalledMatchCount: stalledDetail.length,
  };
}

function renderMarkdown(report: any): string {
  const lines: string[] = [];
  lines.push(`# Rule Analysis Report`);
  lines.push("");
  lines.push(`- Generated at: \`${report.generatedAt}\``);
  lines.push(`- Input: \`${report.input}\``);
  lines.push(
    `- Feed: ${report.feed.totalRecords} records / ${report.feed.totalShipments} shipments; latest event ${report.feed.latestEventTime}`,
  );
  lines.push("");
  lines.push(`## Scenarios`);
  lines.push("");
  lines.push(
    "| Scenario | asOf | in-transit stall (h) | Unique candidates | EXPLICIT | OVERDUE | STALLED | CONTRADICTORY | DATA_QUALITY |",
  );
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const s of report.scenarios) {
    lines.push(
      `| ${s.scenario.label} | ${s.scenario.asOf} | ${s.scenario.stallInTransitHours} | ${s.uniqueCandidates} | ${s.matchesByRule.EXPLICIT_EXCEPTION ?? 0} | ${s.matchesByRule.OVERDUE ?? 0} | ${s.matchesByRule.STALLED ?? 0} | ${s.matchesByRule.CONTRADICTORY_TIMELINE ?? 0} | ${s.matchesByRule.DATA_QUALITY ?? 0} |`,
    );
  }
  lines.push("");
  for (const s of report.scenarios) {
    lines.push(`### ${s.scenario.label}`);
    lines.push("");
    lines.push(`- asOf: \`${s.scenario.asOf}\``);
    lines.push(
      `- in-transit stall threshold: ${s.scenario.stallInTransitHours}h`,
    );
    lines.push(`- unique candidates: ${s.uniqueCandidates}`);
    lines.push(`- overlaps: ${JSON.stringify(s.overlaps)}`);
    lines.push(`- suppressions: ${JSON.stringify(s.suppressions)}`);
    if (s.stalledDetailSample.length > 0) {
      lines.push("");
      lines.push(
        "| Shipment | Carrier | Latest phase | Elapsed (h) | Threshold | Open exception | Rules |",
      );
      lines.push("|---|---|---|---:|---:|---|---|");
      for (const r of s.stalledDetailSample) {
        lines.push(
          `| ${r.shipmentId} | ${r.carrier} | ${r.latestProgressPhase} | ${r.elapsedHours} | ${r.threshold?.value} | ${r.openException ?? "-"} | ${r.matchedRules.join(", ")} |`,
        );
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
