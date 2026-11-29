#!/usr/bin/env node
// Builds catalog/trainers/en/<setId>.json: the Trainer cards of the English
// vintage sets already in the catalog, in the same record schema as the
// Kanto Pokémon records. Kept separate from catalog/cards/ so the
// catalog-audit workflow (which regenerates catalog/cards/) never touches it.
// Energy cards are intentionally excluded.
//
// The TCGdex card API was unreachable (HTTP 503) when this was built, so the
// card list comes from the committed raw set snapshot. That is only safe for
// sets whose Pokémon are ALL Kanto Pokémon: there, every card that is not a
// Kanto record and not an Energy card is a Trainer. Neo / Expedition also
// contain Johto Pokémon and are skipped until the card API is reachable.
// Printing options are derived from the set's known print runs (marked
// "derived"); rarity, illustrator and prices are not available offline.
//
// Usage: node tools/build-trainer-catalog.mjs
import fs from "node:fs";
import path from "node:path";

const BASE = "https://api.tcgdex.net/v2";
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const index = read("catalog/index.json");
const setDetails = new Map(read("catalog/audit/raw/en-set-details.json").map(set => [set.id, set]));
const retrievedAt = new Date().toISOString();

async function getJson(url, attempts = 4) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
      last = new Error("HTTP " + response.status);
      if (response.status === 404) break;
    } catch (error) { last = error; }
    await new Promise(resolve => setTimeout(resolve, 300 * (i + 1)));
  }
  throw last;
}

function toRecord(card, set) {
  const language = "en";
  const imageBase = card.image || null;
  const variants = card.variants ?? null;
  const detailed = card.variants_detailed ?? (Array.isArray(variants) ? variants : null);
  const raw = Array.isArray(detailed) ? detailed : [];
  const variantArray = raw.filter((v, i, all) => all.findIndex(c => JSON.stringify(c) === JSON.stringify(v)) === i);
  const hasHolo = variantArray.some(v => v.type === "holo") || variants?.holo === true;
  const hasNormal = variantArray.some(v => v.type === "normal") || variants?.normal === true;
  const sourceUrl = `${BASE}/${language}/cards/${encodeURIComponent(card.id)}`;
  return {
    recordId: `${language}:${card.id}`,
    language,
    source: { provider: "TCGdex", sourceCardId: card.id, sourceUrl, retrievedAt },
    cardIdentity: { name: card.name ?? "", category: "Trainer", trainerType: card.trainerType ?? null, illustrator: card.illustrator ?? null, rarity: card.rarity ?? null },
    pokemonDexIds: [],
    pokemonNames: [],
    set: { setId: set.setId, name: set.setName, releaseDate: set.releaseDate ?? null, series: null, isPromo: /promo/i.test(set.setName + " " + set.setId) },
    collectorNumber: { raw: String(card.localId ?? ""), normalized: null, total: null },
    images: { sourceBaseUrl: imageBase, lowUrl: imageBase ? imageBase + "/low.webp" : null, highUrl: imageBase ? imageBase + "/high.webp" : null, localPath: null, sha256: null, available: Boolean(imageBase) },
    printings: variantArray.length ? variantArray.map((v, i) => ({
      printingId: `${language}:${card.id}:${v.variantId ?? i + 1}`,
      variant: {
        edition: (Array.isArray(v.stamp) && v.stamp.some(s => /1st[ -]?edition/i.test(s))) ? "1st Edition" : (v.subtype === "unlimited" ? "Unlimited" : null),
        shadowless: v.subtype === "shadowless" ? true : null,
        finish: v.type === "holo" ? "holo" : v.type === "reverse" ? "reverse" : v.type === "normal" ? "normal" : (hasHolo ? "holo" : hasNormal ? "normal" : null),
        promoStamp: Array.isArray(v.stamp) ? v.stamp.filter(s => !/1st[ -]?edition/i.test(s)).join("; ") || null : null,
        other: v.subtype && !["shadowless", "unlimited", "no-rarity"].includes(v.subtype) ? v.subtype : null
      },
      sourceVariants: variants,
      sourceDetailedVariants: v,
      verificationStatus: "unverified",
      evidence: [{ kind: "source-record", description: "Imported from TCGdex detailed variant data.", url: sourceUrl }]
    })) : [{
      printingId: `${language}:${card.id}:source`,
      variant: { edition: null, shadowless: null, finish: hasHolo ? "holo" : hasNormal ? "normal" : null, promoStamp: null, other: null },
      sourceVariants: variants, sourceDetailedVariants: detailed, verificationStatus: "unverified",
      evidence: [{ kind: "source-record", description: "Imported from TCGdex.", url: sourceUrl }]
    }],
    audit: { recordStatus: imageBase ? "needs-review" : "missing-image", issues: ["Trainer record imported from TCGdex; not yet manually verified."] }
  };
}

const SAFE_SETS = {
  base1: ["Unlimited", "1st Edition", "Shadowless"],
  base2: ["Unlimited", "1st Edition"],
  base3: ["Unlimited", "1st Edition"],
  base5: ["Unlimited", "1st Edition"],
  gym1: ["Unlimited", "1st Edition"],
  gym2: ["Unlimited", "1st Edition"],
  base4: ["Unlimited"],
  lc: ["Unlimited"]
};
const isEnergy = name => / Energy$/i.test(name.trim());

function derivedRecord(brief, set) {
  const card = { id: brief.id, localId: brief.localId, name: brief.name, image: brief.image, variants_detailed: null };
  const record = toRecord(card, set);
  record.printings = SAFE_SETS[set.setId].map(edition => ({
    printingId: `en:${brief.id}:${edition.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    variant: { edition: edition === "Shadowless" ? null : edition, shadowless: edition === "Shadowless" || edition === "1st Edition" && set.setId === "base1" ? true : null, finish: "normal", promoStamp: null, other: null },
    sourceVariants: null, sourceDetailedVariants: null, verificationStatus: "derived",
    evidence: [{ kind: "derived", description: "Derived from the set's known print runs; TCGdex card API unavailable at build time." }]
  }));
  record.audit.issues.push("Card list from raw set snapshot; printings derived, not from TCGdex variant data.");
  return record;
}

const outDir = path.join(root, "catalog/trainers/en");
fs.mkdirSync(outDir, { recursive: true });
const summary = [];
// Vintage sets that print Trainer cards (promo/misc groups have none relevant).
const TRAINER_SETS = new Set(["base1", "base2", "base3", "base5", "gym1", "gym2", "neo1", "neo2", "neo3", "neo4", "base4", "lc", "ecard1", "si1"]);
for (const set of index.languages.en) {
  if (!TRAINER_SETS.has(set.setId)) continue;
  const details = setDetails.get(set.setId);
  if (!details) continue;
  const kanto = new Set(read("catalog/" + set.path).map(r => r.source.sourceCardId));
  const others = (details.cards ?? []).filter(card => !kanto.has(card.id) && !isEnergy(card.name ?? ""));
  // Preferred: TCGdex card API (real category, variants, rarity, prices).
  let records = [], failures = [], cursor = 0;
  // Two at a time: the API answers 503 under heavier parallel load.
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (cursor < others.length) {
      const brief = others[cursor++];
      try {
        const card = await getJson(`${BASE}/en/cards/${encodeURIComponent(brief.id)}`, 6);
        if (card?.category === "Trainer") records.push(toRecord(card, set));
      } catch { failures.push(brief); }
    }
  }));
  // A card whose category is unknown could be a Trainer: never guess. Fall
  // back to the derived list for safe sets, otherwise skip the whole set.
  const apiOk = failures.length === 0;
  if (failures.length) console.log(set.setId, "API failures:", failures.map(f => f.id).join(" "));
  let mode = "tcgdex-api";
  if (!apiOk) {
    // Fallback only where it is safe (sets with Kanto Pokémon only).
    if (!SAFE_SETS[set.setId]) { console.log(set.setId, "skipped: card API unavailable"); continue; }
    records = others.map(card => derivedRecord(card, set));
    mode = "derived";
  }
  records.sort((a, b) => Number(a.collectorNumber.raw) - Number(b.collectorNumber.raw) || a.recordId.localeCompare(b.recordId));
  if (!records.length) continue;
  fs.writeFileSync(path.join(outDir, set.setId + ".json"), JSON.stringify(records, null, 1));
  summary.push({ setId: set.setId, setName: set.setName, recordCount: records.length, mode, path: `trainers/en/${set.setId}.json` });
  console.log(set.setId, records.length, mode);
}
fs.writeFileSync(path.join(root, "catalog/trainers/index.json"), JSON.stringify({ generatedAt: retrievedAt, source: "TCGdex card API, raw set snapshot fallback", languages: { en: summary } }, null, 1) + "\n");
