#!/usr/bin/env node
// Builds catalog/visual/<language>.json: compact visual descriptors for every
// catalog record that has a TCGdex reference image.
//
// Only derived descriptors are committed; reference images are NOT stored in
// the repository. Images are cached in --image-cache (outside the repo) so the
// benchmark can reuse them.
//
// Usage: node tools/build-visual-index.mjs --image-cache DIR [--language en] [--sharp PATH]
// Requires the `sharp` package for WebP decoding (dev-only; not used by the app).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import {
  DESCRIPTOR_VERSION, LAYOUT, computeCardDescriptor, compareDescriptors, serializeDescriptor
} from "../src/visual-features.mjs";

const args = Object.fromEntries(process.argv.slice(2).reduce((pairs, value, index, all) => {
  if (value.startsWith("--")) pairs.push([value.slice(2), all[index + 1]]);
  return pairs;
}, []));
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const language = args.language ?? "en";
const imageCache = path.resolve(args["image-cache"] ?? path.join(root, "..", "kanto151-image-cache"));
const require = createRequire(args.sharp ? path.resolve(args.sharp) + "/" : import.meta.url);
const sharp = require("sharp");

// Two references are the "same artwork" (a reprint) when their illustration
// descriptors are this similar. Calibrated on known reprint pairs; see
// docs/SCANNER-REBUILD.md.
// Measured on the English catalog: same-artwork reprints scored art >= 0.93
// and hash >= 0.81; different artworks of one species reached art 0.89 but
// hash <= 0.72 (Base Set vs Dark Alakazam, Base Set vs Fossil Zapdos).
const ART_GROUP_THRESHOLD = Number(args["art-threshold"] ?? 0.92);
const HASH_GROUP_THRESHOLD = Number(args["hash-threshold"] ?? 0.78);

const index = JSON.parse(fs.readFileSync(path.join(root, "catalog/index.json"), "utf8"));
const trainerIndexFile = path.join(root, "catalog/trainers/index.json");
const trainerSets = fs.existsSync(trainerIndexFile) ? (JSON.parse(fs.readFileSync(trainerIndexFile, "utf8")).languages?.[language] ?? []) : [];
const records = [...index.languages[language], ...trainerSets].flatMap(set =>
  JSON.parse(fs.readFileSync(path.join(root, "catalog", set.path), "utf8")));

export async function decodeImage(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength) };
}

async function fetchWithRetry(url, attempts = 4) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url);
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      lastError = new Error("HTTP " + response.status);
      if (response.status === 404) break;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw lastError;
}

// --source-dir DIR uses pre-downloaded local images named <recordId with ":"->"_">.png|.webp
const sourceDir = args["source-dir"] ? path.resolve(args["source-dir"]) : null;
const sourceLabel = args["source-label"] ?? (sourceDir ? "local image directory" : "TCGdex high.webp reference images");

async function cachedImage(record) {
  if (sourceDir) {
    const base = path.join(sourceDir, record.recordId.replace(":", "_"));
    const file = [".png", ".webp", ".jpg"].map(ext => base + ext).find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).size > 0);
    if (!file) throw new Error("not in source directory");
    return file;
  }
  const file = path.join(imageCache, language, record.recordId.replace(/[^a-z0-9_-]/gi, "_") + ".webp");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await fetchWithRetry(record.images.highUrl));
  }
  return file;
}

const withImages = records.filter(record => sourceDir || (record.images?.available && record.images?.highUrl));
const built = [];
const failures = [];
let cursor = 0;
async function worker() {
  while (cursor < withImages.length) {
    const record = withImages[cursor++];
    try {
      const image = await decodeImage(await cachedImage(record));
      built.push({ record, descriptor: computeCardDescriptor(image) });
    } catch (error) {
      failures.push({ recordId: record.recordId, error: String(error.message ?? error) });
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
built.sort((a, b) => a.record.recordId.localeCompare(b.record.recordId));

// Union-find over references of the same Pokémon whose artwork matches.
const parent = new Map(built.map(item => [item.record.recordId, item.record.recordId]));
const find = id => { while (parent.get(id) !== id) { parent.set(id, parent.get(parent.get(id))); id = parent.get(id); } return id; };
const pairs = [];
for (let i = 0; i < built.length; i++) {
  for (let j = i + 1; j < built.length; j++) {
    const a = built[i], b = built[j];
    if (!a.record.pokemonDexIds.some(dex => b.record.pokemonDexIds.includes(dex))) continue;
    const { art, hash } = compareDescriptors(a.descriptor, b.descriptor).components;
    pairs.push({ a: a.record.recordId, b: b.record.recordId, art, hash });
    if (art >= ART_GROUP_THRESHOLD && hash >= HASH_GROUP_THRESHOLD) {
      const ra = find(a.record.recordId), rb = find(b.record.recordId);
      if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
    }
  }
}

// Catalog rule: Jungle, Fossil and Team Rocket print the same artwork as a
// holo (low numbers) and a non-holo (higher numbers). Foil makes the two
// reference scans look different, so pair them from the catalog: same set,
// same card name, same illustrator, one holo and one non-holo printing.
// Grouping only ever makes the visual signal less decisive (safe direction).
const finishOf = record => (record.printings ?? []).some(p => p.variant?.finish === "holo") ? "holo" : "non-holo";
const byKey = new Map();
for (const item of built) {
  const r = item.record;
  const key = [r.set?.setId, r.cardIdentity?.name, r.cardIdentity?.illustrator ?? ""].join("|");
  if (!byKey.has(key)) byKey.set(key, []);
  byKey.get(key).push(r);
}
let catalogPairs = 0;
for (const group of byKey.values()) {
  if (group.length !== 2) continue;
  const finishes = new Set(group.map(finishOf));
  if (finishes.size !== 2 || !group[0].cardIdentity?.illustrator) continue;
  const ra = find(group[0].recordId), rb = find(group[1].recordId);
  if (ra !== rb) { parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); catalogPairs++; }
}

// Cross-set reprints (Base Set 2 and Legendary Collection reuse Base, Jungle
// and Fossil artwork): same card name and illustrator plus a moderate visual
// check (art >= 0.80) so that e.g. Base Set and Jungle Pikachu (same
// illustrator, different drawing) stay apart. Measured: 14 extra pairs.
const REPRINT_FAMILY = new Set(["base1", "base2", "base3", "base4", "lc"]);
const byNameIllustrator = new Map();
for (const item of built) {
  const r = item.record;
  if (!REPRINT_FAMILY.has(r.set?.setId) || !r.cardIdentity?.illustrator) continue;
  const key = r.cardIdentity.name + "|" + r.cardIdentity.illustrator;
  if (!byNameIllustrator.has(key)) byNameIllustrator.set(key, []);
  byNameIllustrator.get(key).push(item);
}
let reprintPairs = 0;
for (const items of byNameIllustrator.values()) {
  for (let i = 0; i < items.length; i++) for (let j = i + 1; j < items.length; j++) {
    const a = items[i], b = items[j];
    if (a.record.set.setId === b.record.set.setId) continue;
    if (compareDescriptors(a.descriptor, b.descriptor).components.art < 0.8) continue;
    const ra = find(a.record.recordId), rb = find(b.record.recordId);
    if (ra !== rb) { parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb); reprintPairs++; }
  }
}

const payload = {
  language,
  descriptorVersion: DESCRIPTOR_VERSION,
  layout: LAYOUT,
  generatedAt: new Date().toISOString(),
  catalogGeneratedAt: index.generatedAt,
  imageSource: sourceLabel + " (descriptors only; images not redistributed)",
  artGroupThreshold: { art: ART_GROUP_THRESHOLD, hash: HASH_GROUP_THRESHOLD },
  artGroupCatalogRule: "same set + card name + illustrator, one holo and one non-holo printing",
  records: built.map(item => ({
    recordId: item.record.recordId,
    artGroup: find(item.record.recordId),
    descriptor: serializeDescriptor(item.descriptor)
  })),
  missing: [
    ...(sourceDir ? [] : records.filter(record => !(record.images?.available && record.images?.highUrl)).map(record => ({ recordId: record.recordId, reason: "no-reference-image" }))),
    ...failures.map(item => ({ recordId: item.recordId, reason: "fetch-or-decode-failed: " + item.error }))
  ]
};
fs.mkdirSync(path.join(root, "catalog/visual"), { recursive: true });
fs.writeFileSync(path.join(root, "catalog/visual", language + ".json"), JSON.stringify(payload));
const groups = new Map();
for (const item of payload.records) groups.set(item.artGroup, (groups.get(item.artGroup) ?? 0) + 1);
console.log(JSON.stringify({
  language, indexed: payload.records.length, missing: payload.missing.length,
  sharedArtGroups: [...groups.values()].filter(count => count > 1).length,
  catalogPairs,
  reprintPairs,
  pairArtSimilarityTop: pairs.sort((x, y) => y.art - x.art).slice(0, 5)
}, null, 1));
