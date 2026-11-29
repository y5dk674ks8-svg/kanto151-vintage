#!/usr/bin/env node
// Scanner benchmark: visual retrieval + evidence fusion on degraded card scans.
//
// Usage:
//   node tools/benchmark/run-benchmark.mjs --queries DIR --sharp PATH \
//        [--limit N] [--conditions clean,sleeve_glare,...] [--seed 1] [--out FILE]
//
// --queries holds one image per record, named <recordId ":"->"_">.png
// (e.g. en_base1-47.png). Each query is resized to the app's rectified card
// size (744x1039), degraded by a condition from synth.mjs, and searched
// against catalog/visual/en.json. OCR is SIMULATED per scenario (see
// SCENARIOS); the real Tesseract path is measured by the browser e2e bench.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { computeQueryDescriptors } from "../../src/visual-features.mjs";
import { VisualIndex } from "../../src/visual-index.mjs";
import { fuseCandidates, decideIdentity } from "../../src/evidence-fusion.mjs";
import { CONDITIONS, mulberry32 } from "./synth.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const require = createRequire(path.resolve(args.sharp) + "/");
const sharp = require("sharp");
const queryDir = path.resolve(args.queries);
const conditions = (args.conditions ?? Object.keys(CONDITIONS).join(",")).split(",");
const seed = Number(args.seed ?? 1);

const read = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const index = read("catalog/index.json");
const setMetadata = read("catalog/set-metadata.json");
const records = index.languages.en.flatMap(set => read("catalog/" + set.path));
const byId = new Map(records.map(record => [record.recordId, record]));
const visualIndex = new VisualIndex(read("catalog/visual/en.json"));

// Deterministic sample: every record with a query image, optionally limited
// by a seeded shuffle. Diglett Base Set and its same-species cards are always
// included as named regression cases.
const forced = ["en:base1-47", "en:base4-71", "en:base5-52", "en:gym2-67", "en:ecard1-106"];
let ids = records.map(record => record.recordId)
  .filter(id => fs.existsSync(path.join(queryDir, id.replace(":", "_") + ".png")) && visualIndex.has(id));
const shuffle = mulberry32(seed);
ids = ids.map(id => [shuffle(), id]).sort((a, b) => a[0] - b[0]).map(([, id]) => id);
const limit = Number(args.limit ?? ids.length);
ids = [...new Set([...forced.filter(id => ids.includes(id)), ...ids])].slice(0, Math.max(limit, forced.length));

// OCR scenarios. "misread" uses a WRONG but valid number from the same set.
const SCENARIOS = {
  visual_only: () => ({ ocr: null, parsedNumber: null }),
  name_only: record => ({ ocr: { nameText: record.cardIdentity.name }, parsedNumber: null }),
  name_number: record => ({ ocr: { nameText: record.cardIdentity.name }, parsedNumber: numberOf(record) }),
  number_only: record => ({ ocr: { nameText: "" }, parsedNumber: numberOf(record) }),
  wrong_number: (record, random) => ({ ocr: { nameText: record.cardIdentity.name }, parsedNumber: wrongNumberOf(record, random) })
};
function numberOf(record) {
  const total = setMetadata.languages.en[record.set.setId]?.printedTotal;
  return record.collectorNumber.raw ? { number: String(Number(record.collectorNumber.raw)), total: total ? String(total) : null } : null;
}
function wrongNumberOf(record, random) {
  const correct = numberOf(record);
  if (!correct) return null;
  const n = Number(correct.number);
  const wrong = n > 9 && random() < 0.5 ? n + (random() < 0.5 ? -6 : 6) : (n % 10 === 1 ? n + 6 : n - 0 + 1);
  return { number: String(Math.max(1, wrong)), total: correct.total };
}

async function loadQuery(id) {
  const { data, info } = await sharp(path.join(queryDir, id.replace(":", "_") + ".png"))
    .resize(744, 1039, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength) };
}

const stats = {};
const failures = [];
const timings = { descriptor: [], search: [], fusion: [] };
let peakRss = 0;
const bump = (key, field, value = 1) => {
  stats[key] ??= { n: 0, top1: 0, top5: 0, recall30: 0, artTop1: 0, confirmed: 0, confirmedWrong: 0, uncertain: 0, conflict: 0 };
  stats[key][field] += value;
};

for (const [position, id] of ids.entries()) {
  const record = byId.get(id);
  const base = await loadQuery(id);
  for (const condition of conditions) {
    const random = mulberry32(seed * 7919 + position * 31 + conditions.indexOf(condition));
    const image = CONDITIONS[condition](base, random);
    let t = performance.now();
    const queries = computeQueryDescriptors(image);
    timings.descriptor.push(performance.now() - t);
    t = performance.now();
    const visual = visualIndex.search(queries);
    timings.search.push(performance.now() - t);
    const trueArt = visualIndex.artGroupOf(id);
    for (const [scenario, makeOcr] of Object.entries(SCENARIOS)) {
      const { ocr, parsedNumber } = makeOcr(record, random);
      if (scenario.includes("number") && !parsedNumber && scenario !== "wrong_number") continue;
      t = performance.now();
      const ranked = fuseCandidates({ language: "en", records, setMetadata, ocr, parsedNumber, visual, limit: 30 });
      const decision = decideIdentity(ranked, { visual, parsedNumber });
      timings.fusion.push(performance.now() - t);
      const rank = ranked.findIndex(candidate => candidate.record.recordId === id);
      const key = scenario + " / " + condition;
      bump(key, "n");
      if (rank === 0) bump(key, "top1");
      if (rank >= 0 && rank < 5) bump(key, "top5");
      if (rank >= 0 && rank < 30) bump(key, "recall30");
      if (ranked[0] && visualIndex.artGroupOf(ranked[0].record.recordId) === trueArt) bump(key, "artTop1");
      if (decision.status === "confirmed") {
        bump(key, "confirmed");
        if (decision.candidateRecordId !== id) {
          bump(key, "confirmedWrong");
          failures.push({ id, condition, scenario, confirmed: decision.candidateRecordId });
        }
      } else if (decision.status === "conflict") bump(key, "conflict");
      else bump(key, "uncertain");
      if (rank < 0 || rank >= 30) failures.push({ id, condition, scenario, rank });
    }
  }
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
  if ((position + 1) % 50 === 0) process.stderr.write("… " + (position + 1) + "/" + ids.length + "\n");
}

const pct = (a, b) => b ? Math.round(1000 * a / b) / 10 : null;
const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? null;
const p95 = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length * 0.95)] ?? null;
const table = Object.entries(stats).map(([key, s]) => ({
  case: key, n: s.n,
  top1: pct(s.top1, s.n), top5: pct(s.top5, s.n), recall30: pct(s.recall30, s.n),
  artTop1: pct(s.artTop1, s.n),
  confirmed: pct(s.confirmed, s.n), falseConfirm: pct(s.confirmedWrong, s.n),
  uncertain: pct(s.uncertain, s.n), conflict: pct(s.conflict, s.n)
}));
const scenarioTotals = {};
for (const [key, s] of Object.entries(stats)) {
  const scenario = key.split(" / ")[0];
  scenarioTotals[scenario] ??= { n: 0, top1: 0, top5: 0, recall30: 0, artTop1: 0, confirmed: 0, confirmedWrong: 0, uncertain: 0, conflict: 0 };
  for (const field of Object.keys(s)) scenarioTotals[scenario][field] += s[field];
}
const report = {
  generatedAt: new Date().toISOString(),
  note: "Synthetic degradations of real card scans; OCR outcomes simulated per scenario. Not a substitute for real iPhone photos.",
  queriesFrom: queryDir.split(path.sep).slice(-2).join("/"),
  visualIndexSource: read("catalog/visual/en.json").imageSource,
  cards: ids.length, conditions, seed,
  timingMs: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, { median: median(v), p95: p95(v) }])),
  peakRssMB: Math.round(peakRss / 1048576),
  scenarios: Object.fromEntries(Object.entries(scenarioTotals).map(([k, s]) => [k, {
    n: s.n, top1: pct(s.top1, s.n), top5: pct(s.top5, s.n), recall30: pct(s.recall30, s.n), artTop1: pct(s.artTop1, s.n),
    confirmed: pct(s.confirmed, s.n), falseConfirm: pct(s.confirmedWrong, s.n), uncertain: pct(s.uncertain, s.n), conflict: pct(s.conflict, s.n)
  }])),
  table,
  regression: Object.fromEntries(forced.map(id => [id, failures.filter(f => f.id === id)])),
  failureSample: failures.slice(0, 60)
};
if (args.out) fs.writeFileSync(args.out, JSON.stringify(report, null, 1));
console.log(JSON.stringify({ cards: report.cards, timingMs: report.timingMs, peakRssMB: report.peakRssMB, scenarios: report.scenarios }, null, 1));
