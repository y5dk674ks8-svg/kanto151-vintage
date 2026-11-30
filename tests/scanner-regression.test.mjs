import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { KantoCatalog } from "../src/catalog-loader.mjs";
import { recognizeCardPhoto } from "../src/recognition-pipeline.mjs";
import { VisualIndex } from "../src/visual-index.mjs";

// Real generated catalog, real set metadata, real offline visual index.
// The OpenCV detector and Tesseract are replaced by fakes so that each
// recognition signal can be controlled exactly; those two components are
// exercised separately by the browser end-to-end benchmark.
const fetchImpl = async url => {
  const file = url.replace(/^\.\/catalog\//, "catalog/");
  if (!fs.existsSync(file)) return { ok: false, status: 404, json: async () => null };
  return { ok: true, status: 200, json: async () => JSON.parse(fs.readFileSync(file, "utf8")) };
};
const catalog = new KantoCatalog({ baseUrl: "./catalog/", fetchImpl });
const visualIndex = new VisualIndex(JSON.parse(fs.readFileSync("catalog/visual/en.json", "utf8")));

globalThis.KantoCardVision = {
  detect: async () => ({ found: true, canvas: { width: 744, height: 1039 }, numberCanvas: { width: 744, height: 1039 }, confidence: 0.9, ratio: 0.716, method: "fake" })
};

/** A "photo" whose visual descriptor equals the catalog reference of recordId. */
const visualOf = recordId => async () => {
  if (!recordId) return null;
  return visualIndex.search([visualIndex.byRecordId.get(recordId).descriptor]);
};

function fakeOcr({ en = {}, ja = {} } = {}) {
  return async (canvas, language, numberCanvas, options) => {
    const spec = language === "ja" ? ja : en;
    const numberText = options?.numberResult ? options.numberResult.text : (en.number ?? "");
    const numberConfidence = options?.numberResult ? options.numberResult.confidence : (en.number ? 80 : null);
    return {
      language,
      nameText: spec.name ?? "",
      nameConfidence: spec.name ? 85 : null,
      // English reads three crops, Japanese one (see ocr-adapter.mjs).
      namePasses: spec.passes ?? (spec.name ? Array.from({ length: language === "ja" ? 1 : 3 }, () => ({ text: spec.name, confidence: 60 })) : []),
      numberText, numberConfidence, numberPasses: [], numberVotes: [], numberDissent: 0
    };
  };
}

async function scan({ visual = null, en = {}, ja = {}, language = "auto" } = {}) {
  return recognizeCardPhoto({
    sourceCanvas: { width: 1, height: 1 },
    language,
    catalog,
    visualSearchImpl: visualOf(visual),
    ocrImpl: fakeOcr({ en, ja })
  });
}
const rankOf = (result, recordId) => result.candidates.findIndex(c => c.record.recordId === recordId);

test("1. Diglett Base Set 47/102 with all signals is the confirmed top candidate", async () => {
  const result = await scan({ visual: "en:base1-47", en: { name: "Diglett", number: "47/102" } });
  assert.equal(result.rankingMethod, "evidence-fusion");
  assert.equal(result.candidates[0].record.recordId, "en:base1-47");
  assert.equal(result.identification.status, "confirmed");
  assert.equal(result.identification.set.setId, "base1");
  assert.equal(result.identification.pokemon.status, "recognized");
  assert.deepEqual(result.identification.pokemon.dexIds, [50]);
  assert.equal(result.autoConfirmed, false);
});

test("2. same Pokémon, other set: Base Set 2 Diglett 71/130 wins on its own footer", async () => {
  const result = await scan({ visual: "en:base4-71", en: { name: "Diglett", number: "71/130" } });
  assert.equal(result.candidates[0].record.recordId, "en:base4-71");
  assert.equal(result.identification.status, "confirmed");
  const rocket = await scan({ visual: "en:base5-52", en: { name: "Diglett", number: "52/82" } });
  assert.equal(rocket.candidates[0].record.recordId, "en:base5-52");
});

test("2b. Base Set and Base Set 2 share artwork: visual alone may not pick the set", async () => {
  assert.equal(visualIndex.artGroupOf("en:base1-47"), visualIndex.artGroupOf("en:base4-71"));
  const result = await scan({ visual: "en:base1-47", en: { name: "Diglett" } });
  assert.notEqual(result.identification.status, "confirmed");
  assert.equal(result.identification.set.status, "ambiguous");
  assert.ok(result.identification.reasons.some(reason => /illustratie bestaat in meerdere sets/.test(reason)));
  assert.equal(result.identification.pokemon.status, "recognized");
  assert.ok(rankOf(result, "en:base1-47") < 2);
  assert.ok(rankOf(result, "en:base4-71") < 2);
});

test("3. unreadable collector number: correct card still in top 5, nothing confirmed wrongly", async () => {
  const result = await scan({ visual: "en:base1-47", en: { name: "Diglett", number: "4?1O2" } });
  assert.equal(result.identification.number.status, "unreadable");
  assert.ok(rankOf(result, "en:base1-47") >= 0 && rankOf(result, "en:base1-47") < 5);
  assert.notEqual(result.identification.status, "confirmed");
});

test("3b. a misread number (41/102) is reported as a conflict, not silently accepted", async () => {
  const result = await scan({ visual: "en:base1-47", en: { name: "Diglett", number: "41/102" } });
  assert.notEqual(result.identification.status, "confirmed");
  assert.ok(rankOf(result, "en:base1-47") < 5);
  assert.ok(result.candidates.find(c => c.record.recordId === "en:base1-47").contradict.includes("number"));
});

test("3c. name OCR failed completely: visual + number still find Diglett Base Set", async () => {
  const result = await scan({ visual: "en:base1-47", en: { name: "", number: "47/102" } });
  assert.equal(result.candidates[0].record.recordId, "en:base1-47");
  assert.equal(result.identification.status, "confirmed");
});

test("3d. no OCR at all: visual retrieval alone puts the card in the candidates (recall)", async () => {
  const result = await scan({ visual: "en:base1-47", language: "en" });
  assert.ok(rankOf(result, "en:base1-47") >= 0 && rankOf(result, "en:base1-47") < 30);
  assert.notEqual(result.identification.status, "confirmed");
});

test("4. Japanese card without printed number: name alone retrieves it, no number penalty", async () => {
  const result = await scan({ language: "ja", ja: { name: "ディグダ" } });
  const index = rankOf(result, "ja:PMCG1-052");
  assert.ok(index >= 0 && index < 30, "ja:PMCG1-052 rank " + index);
  const candidate = result.candidates[index];
  assert.deepEqual(candidate.contradict, []);
  assert.equal(result.identification.number.status, "unreadable");
  assert.notEqual(result.identification.status, "confirmed");
});

test("9. similar but different artworks stay separate art groups", () => {
  // Base Set Alakazam vs Dark Alakazam; Base Set Zapdos vs Fossil Zapdos.
  assert.notEqual(visualIndex.artGroupOf("en:base1-1"), visualIndex.artGroupOf("en:base5-1"));
  assert.notEqual(visualIndex.artGroupOf("en:base1-16"), visualIndex.artGroupOf("en:base3-15"));
  // True reprints share a group.
  assert.equal(visualIndex.artGroupOf("en:base1-1"), visualIndex.artGroupOf("en:base4-1"));
});

test("10. automatic language mode: Japanese OCR only runs when the English name is not resolved", async () => {
  const english = await scan({ visual: "en:base1-47", en: { name: "Diglett", number: "47/102" }, ja: { name: "ディグダ" } });
  assert.equal(english.candidates[0].record.recordId, "en:base1-47");
  assert.equal(english.identification.status, "confirmed");
  assert.deepEqual(english.results.map(r => r.language), ["en"], "Japanese OCR skipped for a resolved English card");

  const japanese = await scan({ en: { name: "" }, ja: { name: "ディグダ" } });
  assert.deepEqual(japanese.results.map(r => r.language), ["en", "ja"]);
  assert.ok(japanese.candidates.some(c => c.record.recordId === "ja:PMCG1-052"));
});

test("a confident visual match of the WRONG card cannot override name + number", async () => {
  // Visual says Base Set Dugtrio (different artwork); OCR says Diglett 47/102.
  const result = await scan({ visual: "en:base1-19", en: { name: "Diglett", number: "47/102" } });
  assert.equal(result.candidates[0].record.recordId, "en:base1-47");
  // ...but the disagreement must be visible: never a confirmed identity.
  assert.equal(result.identification.status, "conflict");
  assert.ok(result.candidates[0].contradict.includes("visual"));
});

test("offline visual index matches the current catalog", async () => {
  const records = await catalog.loadLanguage("en");
  const ids = new Set(records.map(record => record.recordId));
  const missingFromCatalog = visualIndex.entries.filter(entry => !ids.has(entry.recordId)).map(entry => entry.recordId);
  assert.deepEqual(missingFromCatalog, [], "index has records the catalog no longer has: rebuild catalog/visual/en.json");
  const coverage = visualIndex.entries.length / records.length;
  assert.ok(coverage > 0.95, "visual index covers only " + Math.round(coverage * 100) + "% of English records");
});

test("a dropped leading digit (71/130 read as 1/130) is a partial read, not a contradiction", async () => {
  const result = await scan({ visual: "en:base4-71", en: { name: "Diglett", number: "1/130" } });
  assert.equal(result.candidates[0].record.recordId, "en:base4-71");
  assert.deepEqual(result.candidates[0].contradict, []);
  assert.ok(result.candidates[0].evidence.some(item => /deels gelezen/.test(item)));
  // Base Set Diglett has the same artwork but a /102 total: it must lose.
  const baseSet = result.candidates.find(c => c.record.recordId === "en:base1-47");
  assert.ok(baseSet.contradict.includes("total"));
});

test("holo and non-holo prints of one artwork share visual evidence; the number decides", async () => {
  // Real Jungle Kangaskhan holo 5/64 photo: the non-holo 21/64 has the same art.
  assert.equal(visualIndex.artGroupOf("en:base2-5"), visualIndex.artGroupOf("en:base2-21"));
  const result = await scan({ visual: "en:base2-21", en: { name: "Kangaskhan", number: "5/64" } });
  assert.equal(result.candidates[0].record.recordId, "en:base2-5");
  assert.equal(result.identification.status, "confirmed");
});

test("same-art promos separated only by an uncorroborated number are not confirmed", async () => {
  // Black Star promos print no set total: a single misread digit must not confirm.
  if (visualIndex.artGroupOf("en:basep-8") !== visualIndex.artGroupOf("en:basep-9")) return;
  const result = await scan({ visual: "en:basep-8", en: { name: "Mew", number: "9" } });
  assert.notEqual(result.identification.status, "confirmed");
});

test("3e. a misread number does not block a card that name, artwork, set symbol and total all support", async () => {
  const { decideIdentity } = await import("../src/evidence-fusion.mjs");
  const mk = (id, score, support, contradict) => ({ record: { recordId: id, set: { setId: id.split(":")[1].split("-")[0] }, pokemonDexIds: [] }, language: "en", score, support, contradict, totalMatch: support.includes("total"), numberMatch: false });
  const strong = decideIdentity([mk("en:base5-79", 9, ["name", "total", "visual", "symbol"], ["number"]), mk("en:base5-19", 2, ["number", "total"], [])], { parsedNumber: { number: "19", total: "82" } });
  assert.equal(strong.status, "confirmed");
  const weak = decideIdentity([mk("en:base1-47", 7, ["name", "total", "visual"], ["number"]), mk("en:base1-41", 2, ["number", "total"], [])], { parsedNumber: { number: "41", total: "102" } });
  assert.notEqual(weak.status, "confirmed");
});
