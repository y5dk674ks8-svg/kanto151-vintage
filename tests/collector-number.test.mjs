import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { interpretCollectorNumberRead, selectCollectorNumberRead } from "../src/ocr-adapter.mjs";

const setMetadata = JSON.parse(fs.readFileSync("catalog/set-metadata.json", "utf8"));

test("set metadata exposes printed totals only for sets that print fractions", () => {
  assert.equal(setMetadata.languages.en.base1.printedTotal, 102);
  assert.equal(setMetadata.languages.en.base4.printedTotal, 130);
  assert.equal(setMetadata.languages.en.base2.printedTotal, 64);
  assert.equal(setMetadata.languages.en.basep.printedTotal, null);
  // Japanese PMCG / Neo cards print no collector number at all.
  assert.equal(setMetadata.languages.ja.PMCG1.printedTotal, null);
  assert.equal(setMetadata.languages.ja.PMCG1.printedNumbering, "none");
  assert.equal(setMetadata.languages.ja.E1.printedTotal, 128);
});

test("a digit-only read with two slash hypotheses is rejected, not guessed", () => {
  // "11102" = 11/102 (slash dropped) OR 1/102 (slash read as "1").
  assert.equal(interpretCollectorNumberRead("11102"), null);
  // "41102" = 41/102 OR 4/102 (Charizard!). Must not silently become 41/102.
  assert.equal(interpretCollectorNumberRead("41102"), null);
  const twoVotes = selectCollectorNumberRead([
    { text: "41102", confidence: 85 },
    { text: "41102", confidence: 83 }
  ]);
  assert.equal(twoVotes.confidence, null);
});

test("the Diglett footer misreads still resolve uniquely to 47/102", () => {
  assert.deepEqual(interpretCollectorNumberRead("471102"), { fraction: "47/102", kind: "slash-read-as-one" });
  assert.deepEqual(interpretCollectorNumberRead("47102"), { fraction: "47/102", kind: "slash-dropped" });
  assert.deepEqual(interpretCollectorNumberRead("47/102"), { fraction: "47/102", kind: "explicit" });
});

test("catalog-known printed totals prune impossible split hypotheses", () => {
  const knownTotals = new Map([[48, 48], [102, 102]]);
  // Without the catalog "1248" is 1/248 or 12/48; 248 is no printed total.
  assert.equal(interpretCollectorNumberRead("1248"), null);
  assert.deepEqual(interpretCollectorNumberRead("1248", { knownTotals }), { fraction: "12/48", kind: "slash-dropped" });
  // A fraction whose total is not a printed set total cannot be real.
  assert.equal(interpretCollectorNumberRead("47/103", { knownTotals }), null);
});

test("secret-rare numbers above the printed total are allowed only when the catalog has them", () => {
  const knownTotals = new Map([[82, 83]]); // Team Rocket: Dark Raichu 83/82
  assert.deepEqual(interpretCollectorNumberRead("83/82", { knownTotals }), { fraction: "83/82", kind: "explicit" });
  assert.equal(interpretCollectorNumberRead("84/82", { knownTotals }), null);
  assert.equal(interpretCollectorNumberRead("83/82"), null);
});

test("vote summary is exposed so the ranker can see OCR dissent", () => {
  const result = selectCollectorNumberRead([
    { text: "47/102", confidence: 80 },
    { text: "47/102", confidence: 76 },
    { text: "41/102", confidence: 72 }
  ]);
  assert.equal(result.text, "47/102");
  assert.equal(result.dissent, 1);
  assert.deepEqual(result.votes, [{ fraction: "47/102", count: 2 }, { fraction: "41/102", count: 1 }]);
});

test("a six-digit read with the slash misread as any digit resolves only when unique", () => {
  const knownTotals = new Map([[102, 102], [64, 64], [62, 62], [130, 130], [110, 110]]);
  // Real Gastly photo: 50/102 read as 505102 and 500102.
  assert.equal(interpretCollectorNumberRead("505102", { knownTotals })?.fraction, "50/102");
  assert.equal(interpretCollectorNumberRead("500102", { knownTotals })?.fraction, "50/102");
  assert.equal(interpretCollectorNumberRead("294102", { knownTotals })?.fraction, "29/102");
  // Five digits keep the stricter rules (no 'any digit' guess).
  assert.equal(interpretCollectorNumberRead("29462", { knownTotals })?.fraction ?? null, null);
});

test("a garbled total with the same number supports the one clean read; a different number blocks it", async () => {
  const { selectCollectorNumberRead } = await import("../src/ocr-adapter.mjs");
  const knownTotals = new Map([[102, 102], [130, 130]]);
  const agree = selectCollectorNumberRead([{ text: "87/ 32", confidence: 12 }, { text: "prds 87/102 &", confidence: 56 }], { knownTotals });
  assert.equal(agree.text, "87/102");
  assert.equal(agree.agreement, 2);
  const disagree = selectCollectorNumberRead([{ text: "37/ 32", confidence: 12 }, { text: "prds 87/102 &", confidence: 56 }], { knownTotals });
  assert.notEqual(disagree.text, "87/102");
});
