import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCardText,
  normalizeCollectorNumber,
  textSimilarity,
  rankCatalogCandidates,
  KantoCatalog
} from "../src/catalog-loader.mjs";

test("normalizes Latin and Japanese card names without destroying Japanese text", () => {
  assert.equal(normalizeCardText("Mr. Mime"), "mrmime");
  assert.equal(normalizeCardText("Pokémon"), "pokemon");
  assert.equal(normalizeCardText("フシギダネ"), "フシギダネ");
  assert.equal(normalizeCardText("フシギダネ"), normalizeCardText("フシギダネ"));
});

test("normalizes collector numbers but preserves non-numeric identifiers", () => {
  assert.equal(normalizeCollectorNumber(" 004 / 102 "), "4");
  assert.equal(normalizeCollectorNumber("TG01"), "tg01");
});

test("calculates useful fuzzy name similarity", () => {
  assert.equal(textSimilarity("Pikachu", "Pikachu"), 1);
  assert.ok(textSimilarity("Pikachu", "Pikach") > 0.8);
});

test("ranks matching dex id and collector number above weaker candidates", () => {
  const records = [
    { recordId: "a", pokemonDexIds: [25], collectorNumber: { raw: "58" }, cardIdentity: { name: "Pikachu" }, set: { name: "Base Set", setId: "base1" } },
    { recordId: "b", pokemonDexIds: [25], collectorNumber: { raw: "4" }, cardIdentity: { name: "Pikachu" }, set: { name: "Jungle", setId: "base2" } },
    { recordId: "c", pokemonDexIds: [26], collectorNumber: { raw: "4" }, cardIdentity: { name: "Raichu" }, set: { name: "Base Set", setId: "base1" } }
  ];
  const ranked = rankCatalogCandidates(records, { dexId: 25, collectorNumber: "4/102", name: "Pikachu" });
  assert.equal(ranked[0].record.recordId, "b");
  assert.ok(ranked[0].score > ranked[1].score);
  assert.ok(ranked[0].evidence.includes("Pokédexnummer komt overeen"));
});

test("matches canonical Japanese species names even when source card names are mistranslated", () => {
  const records = [{
    recordId: "ja:neo1-001",
    pokemonDexIds: [43],
    pokemonNames: [{ dexId: 43, en: "Gloom", ja: "クサイハナ" }],
    collectorNumber: { raw: "1" },
    cardIdentity: { name: "奇妙な" },
    set: { name: "Neo Genesis", setId: "neo1" }
  }];
  const ranked = rankCatalogCandidates(records, { name: "クサイハナ" });
  assert.equal(ranked[0].record.recordId, "ja:neo1-001");
  assert.ok(ranked[0].evidence.some(item => item.includes("Canonieke Pokémonnaam")));
});

test("loads each set once and searches a local language catalog", async () => {
  const payloads = {
    "./catalog/index.json": { languages: { en: [{ setId: "base1", path: "cards/en/base1.json" }] } },
    "./catalog/cards/en/base1.json": [
      { recordId: "en:base1-58", pokemonDexIds: [25], collectorNumber: { raw: "58" }, cardIdentity: { name: "Pikachu" }, set: { name: "Base Set", setId: "base1" } }
    ]
  };
  const calls = [];
  const optionsSeen = [];
  const fetchImpl = async (url, options) => {
    calls.push(url);
    optionsSeen.push(options);
    return { ok: true, json: async () => payloads[url] };
  };
  const catalog = new KantoCatalog({ fetchImpl });
  const first = await catalog.search("en", { name: "Pikachu", dexId: 25 });
  const second = await catalog.search("en", { name: "Pikachu", dexId: 25 });
  assert.equal(first[0].record.recordId, "en:base1-58");
  assert.equal(second.length, 1);
  assert.equal(calls.filter(url => url.endsWith("base1.json")).length, 1);
  assert.equal(optionsSeen[0]?.cache, "no-cache");
});


test("ranks the photographed Diglett Base Set 47/102 ahead of same-species cards", () => {
  const records = [
    { recordId: "en:base1-47", pokemonDexIds: [50], collectorNumber: { raw: "47" }, cardIdentity: { name: "Diglett" }, set: { name: "Base Set", setId: "base1" } },
    { recordId: "en:base4-71", pokemonDexIds: [50], collectorNumber: { raw: "71" }, cardIdentity: { name: "Diglett" }, set: { name: "Base Set 2", setId: "base4" } },
    { recordId: "en:base5-52", pokemonDexIds: [50], collectorNumber: { raw: "52" }, cardIdentity: { name: "Diglett" }, set: { name: "Team Rocket", setId: "base5" } },
    { recordId: "en:gym2-67", pokemonDexIds: [50], collectorNumber: { raw: "67" }, cardIdentity: { name: "Brock's Diglett" }, set: { name: "Gym Challenge", setId: "gym2" } },
    { recordId: "en:ecard1-106", pokemonDexIds: [50], collectorNumber: { raw: "106" }, cardIdentity: { name: "Diglett" }, set: { name: "Expedition Base Set", setId: "ecard1" } }
  ];
  const ranked = rankCatalogCandidates(records, { name: "Diglett", collectorNumber: "47" });
  assert.equal(ranked[0].record.recordId, "en:base1-47");
  assert.ok(ranked.findIndex(x => x.record.recordId === "en:base1-47") < 30);
});

test("default fetch is called unbound so browsers do not throw Illegal invocation", async () => {
  const original = globalThis.fetch;
  let receiver = "unset";
  globalThis.fetch = function (url) {
    receiver = this;
    // Browsers throw when the native fetch is invoked with a foreign receiver.
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return Promise.resolve({ ok: true, json: async () => ({ languages: { en: [] } }) });
  };
  try {
    const catalog = new KantoCatalog({ baseUrl: "./catalog/" });
    await catalog.loadIndex();
    assert.ok(receiver === undefined || receiver === globalThis);
  } finally {
    globalThis.fetch = original;
  }
});

test("Jungle 'reverse' printings from TCGdex are corrected to Unlimited normal", async () => {
  const { correctKnownSourceErrors } = await import("../src/catalog-loader.mjs");
  const fs = await import("node:fs");
  const records = correctKnownSourceErrors(JSON.parse(fs.readFileSync("catalog/cards/en/base2.json", "utf8")));
  const rhydon = records.find(r => r.recordId === "en:base2-45");
  assert.ok(rhydon.printings.every(p => p.variant.finish !== "reverse"));
  assert.ok(rhydon.printings.some(p => p.variant.edition === "Unlimited" && p.variant.finish === "normal"));
});

test("trainer catalog: Base Set has 26 trainers, no energy, no dex ids", () => {
  const fs = require_fs();
  const base = JSON.parse(fs.readFileSync("catalog/trainers/en/base1.json", "utf8"));
  assert.equal(base.length, 26);
  assert.ok(base.every(r => r.cardIdentity.category === "Trainer" && r.pokemonDexIds.length === 0));
  assert.ok(!base.some(r => / Energy$/.test(r.cardIdentity.name)));
  assert.ok(base.some(r => r.cardIdentity.name === "Bill" && r.collectorNumber.raw === "91"));
});
function require_fs() { return globalThis.process.getBuiltinModule("node:fs"); }
