#!/usr/bin/env node
// Browser end-to-end benchmark: drives the REAL app (index.html) in headless
// Chromium through its file-upload input, so OpenCV card detection,
// perspective correction, Tesseract OCR (local assets), the visual worker and
// evidence fusion all run exactly as in Safari — except that photos are
// generated from card scans (placeOnBackground), not taken with a phone.
//
// Usage:
//   node tools/benchmark/e2e-browser.mjs --queries DIR --sharp PATH --playwright PATH \
//        [--limit 20] [--conditions straight,angled,sleeve] [--language auto] [--out FILE]
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { createRequire } from "node:module";
import { mulberry32, placeOnBackground } from "./synth.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const root = args.root ? path.resolve(args.root) : path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const sharp = createRequire(path.resolve(args.sharp) + "/")("sharp");
const { chromium } = createRequire(import.meta.url)(args.playwright ?? "playwright");
const queryDir = path.resolve(args.queries);
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "kanto-e2e-"));
const seed = Number(args.seed ?? 3);
const language = args.language ?? "auto";

const CONDITIONS = {
  straight: { tilt: 0.02, background: "grey" },
  angled: { tilt: 0.09, background: "white" },
  sleeve: { tilt: 0.04, background: "grey", withSleeve: true, glare: 0.45 },
  dark_bg: { tilt: 0.05, background: "dark" },
  wood: { tilt: 0.05, background: "wood" }
};
const conditions = (args.conditions ?? "straight,angled,sleeve").split(",");

const read = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const index = read("catalog/index.json");
const records = index.languages.en.flatMap(set => read("catalog/" + set.path));
const forced = ["en:base1-47", "en:base4-71", "en:base5-52", "en:gym2-67", "en:ecard1-106"];
const shuffle = mulberry32(seed);
let ids = records.map(record => record.recordId)
  .filter(id => fs.existsSync(path.join(queryDir, id.replace(":", "_") + ".png")))
  .map(id => [shuffle(), id]).sort((a, b) => a[0] - b[0]).map(([, id]) => id);
ids = [...new Set([...forced, ...ids])].slice(0, Number(args.limit ?? 20));

// Static server for the repository (module workers need http, not file://).
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".gz": "application/gzip", ".webmanifest": "application/manifest+json" };
const server = http.createServer((request, response) => {
  const file = path.join(root, decodeURIComponent(new URL(request.url, "http://x").pathname));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const fallback = path.join(file, "index.html");
    if (fs.existsSync(fallback)) { response.writeHead(200, { "content-type": "text/html" }); return fs.createReadStream(fallback).pipe(response); }
    response.writeHead(404); return response.end();
  }
  response.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" });
  fs.createReadStream(file).pipe(response);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + server.address().port + "/";

const browser = await chromium.launch({ args: ["--enable-precise-memory-info"] });
const page = await browser.newPage();
// Remote TCGdex thumbnails in the candidate list are irrelevant offline.
await page.route(url => !url.href.startsWith(baseUrl), route => route.abort());
await page.goto(baseUrl + "index.html");
await page.evaluate(() => show("scanner"));
await page.selectOption("#scanlang", language);

async function makePhoto(id, condition, position) {
  const { data, info } = await sharp(path.join(queryDir, id.replace(":", "_") + ".png"))
    .resize(734, 1024, { fit: "fill" }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const card = { width: info.width, height: info.height, data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength) };
  const random = mulberry32(seed * 1009 + position * 17 + conditions.indexOf(condition));
  const { image } = placeOnBackground(card, random, CONDITIONS[condition]);
  const file = path.join(workDir, id.replace(":", "_") + "-" + condition + ".jpg");
  await sharp(Buffer.from(image.data.buffer), { raw: { width: image.width, height: image.height, channels: 4 } })
    .jpeg({ quality: 86 }).toFile(file);
  return file;
}

const rows = [];
for (const [position, id] of ids.entries()) {
  for (const condition of conditions) {
    const photo = await makePhoto(id, condition, position);
    await page.evaluate(() => { window.lastScanResult = null; document.getElementById("scanstatus").textContent = ""; });
    const started = Date.now();
    await page.setInputFiles("#upload", photo);
    await page.waitForFunction(() => {
      const status = document.getElementById("scanstatus").textContent;
      return window.lastScanResult || /niet betrouwbaar|mislukt/.test(status);
    }, null, { timeout: 240000 }).catch(() => null);
    const elapsedMs = Date.now() - started;
    const outcome = await page.evaluate(trueId => {
      const r = window.lastScanResult;
      const status = document.getElementById("scanstatus").textContent;
      const memory = performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null;
      if (!r) return { detected: false, status, detail: document.getElementById("scanresult").innerText.slice(0, 300), memory };
      const en = r.results.find(x => x.language === "en");
      return {
        detected: true, memory,
        rank: r.candidates.findIndex(c => c.record.recordId === trueId),
        top: r.candidates.slice(0, 3).map(c => c.record.recordId),
        legacyRank: (r.legacyCandidates ?? []).findIndex(c => c.record.recordId === trueId),
        identification: r.identification && {
          status: r.identification.status, candidate: r.identification.candidateRecordId,
          pokemon: r.identification.pokemon.status, set: r.identification.set.status, number: r.identification.number.status
        },
        ocrName: en?.ocr?.nameText ?? null,
        ocrNamePasses: (en?.ocr?.namePasses ?? []).map(p => p.text + " @" + p.confidence),
        ocrNumber: en?.parsedNumber ? en.parsedNumber.number + "/" + en.parsedNumber.total : null,
        ocrNumberPasses: (en?.ocr?.numberPasses ?? []).map(p => p.text + " @" + p.confidence),
        firstEdition: r.identification?.printing?.firstEdition ?? null,
        stampConfidence: r.identification?.printing?.stamp?.confidence ?? null,
        visualTop: r.visual?.top?.recordId ?? null, visualMs: r.visual?.timingMs ?? null, visualRanIn: r.visual?.ranIn ?? null,
        visualError: r.visualError ?? null
      };
    }, id);
    const record = records.find(item => item.recordId === id);
    const truthNumber = record.collectorNumber.raw ? String(Number(record.collectorNumber.raw)) : null;
    rows.push({ id, condition, elapsedMs, ...outcome,
      nameCorrect: outcome.ocrName ? outcome.ocrName.toLowerCase().includes(record.cardIdentity.name.toLowerCase().split(" ").pop()) : false,
      numberCorrect: outcome.ocrNumber ? outcome.ocrNumber.split("/")[0] === truthNumber : null });
    process.stderr.write(id + " " + condition + " rank=" + outcome.rank + " id=" + outcome.identification?.status + " status=" + (outcome.status ?? "") + " ocr=" + outcome.ocrName + " " + outcome.ocrNumber + " " + (outcome.detail ?? "") + " " + elapsedMs + "ms\n");
  }
}
await browser.close();
server.close();

const n = rows.length;
const pct = count => Math.round(1000 * count / n) / 10;
const sorted = rows.map(row => row.elapsedMs).sort((a, b) => a - b);
const summary = {
  generatedAt: new Date().toISOString(),
  note: "Real app in headless Chromium (desktop CPU). Photos are generated from card scans, not real phone photos.",
  cards: ids.length, conditions, language, runs: n,
  detected: pct(rows.filter(r => r.detected).length),
  top1: pct(rows.filter(r => r.rank === 0).length),
  top5: pct(rows.filter(r => r.rank >= 0 && r.rank < 5).length),
  recall30: pct(rows.filter(r => r.rank >= 0 && r.rank < 30).length),
  legacyRecall30: pct(rows.filter(r => r.legacyRank >= 0 && r.legacyRank < 30).length),
  legacyTop1: pct(rows.filter(r => r.legacyRank === 0).length),
  confirmed: pct(rows.filter(r => r.identification?.status === "confirmed").length),
  falseConfirm: pct(rows.filter(r => r.identification?.status === "confirmed" && r.identification.candidate !== r.id).length),
  uncertain: pct(rows.filter(r => r.detected && r.identification?.status !== "confirmed").length),
  ocrNameCorrect: pct(rows.filter(r => r.nameCorrect).length),
  ocrNumberCorrect: pct(rows.filter(r => r.numberCorrect === true).length),
  ocrNumberWrong: pct(rows.filter(r => r.numberCorrect === false).length),
  // Query scans of sets with a 1st Edition run are 1st Edition prints
  // (stamp verified on 527/528 clean scans); other sets have no 1st Edition.
  stampOnFirstEditionSets: (() => {
    const subset = rows.filter(r => r.identification?.status === "confirmed" && ["base1","base2","base3","base5","gym1","gym2","neo1","neo2","neo3","neo4"].includes(r.id.split(":")[1].split("-")[0]));
    return { runs: subset.length, detected: subset.filter(r => r.firstEdition === true).length, missed: subset.filter(r => r.firstEdition === false).length, undecided: subset.filter(r => r.firstEdition === null).length };
  })(),
  elapsedMs: { median: sorted[Math.floor(n / 2)], p95: sorted[Math.floor(n * 0.95)] },
  peakJsHeapMB: Math.max(...rows.map(r => r.memory ?? 0)),
  byCondition: Object.fromEntries(conditions.map(condition => {
    const subset = rows.filter(r => r.condition === condition), m = subset.length;
    return [condition, {
      runs: m,
      detected: Math.round(1000 * subset.filter(r => r.detected).length / m) / 10,
      top1: Math.round(1000 * subset.filter(r => r.rank === 0).length / m) / 10,
      recall30: Math.round(1000 * subset.filter(r => r.rank >= 0 && r.rank < 30).length / m) / 10,
      falseConfirm: Math.round(1000 * subset.filter(r => r.identification?.status === "confirmed" && r.identification.candidate !== r.id).length / m) / 10
    }];
  })),
  rows
};
if (args.out) fs.writeFileSync(args.out, JSON.stringify(summary, null, 1));
const { rows: _rows, ...printable } = summary;
console.log(JSON.stringify(printable, null, 1));
