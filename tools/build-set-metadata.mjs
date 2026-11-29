#!/usr/bin/env node
// Derives printed set totals from the committed raw TCGdex snapshots.
// Offline and deterministic: it never fetches anything and never edits card
// records. Output: catalog/set-metadata.json
//
// The printed total ("102" in "47/102") is a strong, independent set signal:
// Diglett Base Set (47/102) and Diglett Base Set 2 (71/130) share identical
// artwork, so only the footer fraction separates them.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const index = read("catalog/index.json");

// How the physical card prints its collector number. Only sets listed here
// as "fraction" may use the printed total as set evidence. Everything else is
// conservative: a missing number is expected, never a contradiction.
//  - English WotC main sets print "NN/TTT".
//  - English Black Star promos print a bare number; other promo groups are
//    left "unknown" until verified against physical cards.
//  - Japanese PMCG / Neo / Vending print no collector number.
//  - Japanese e-Card (E1–E5), VS and web print "NNN/TTT".
const NUMBERING = {
  en: {
    base1: "fraction", base2: "fraction", base3: "fraction", base4: "fraction",
    base5: "fraction", gym1: "fraction", gym2: "fraction", neo1: "fraction",
    neo2: "fraction", neo3: "fraction", neo4: "fraction", lc: "fraction",
    ecard1: "fraction", si1: "fraction",
    basep: "number-only", miscp: "unknown", bog: "unknown"
  },
  ja: {
    E1: "fraction", E2: "fraction", E3: "fraction", E4: "fraction", E5: "fraction",
    VS1: "fraction", web1: "fraction"
  }
};

const out = { generatedFrom: "catalog/audit/raw/*-set-details.json (TCGdex cardCount.official)", languages: {} };
for (const language of Object.keys(index.languages)) {
  const raw = read(`catalog/audit/raw/${language}-set-details.json`);
  const byId = new Map(raw.map(set => [set.id, set]));
  out.languages[language] = {};
  for (const entry of index.languages[language]) {
    const source = byId.get(entry.setId);
    const numbering = NUMBERING[language]?.[entry.setId] ?? (language === "ja" ? "none" : "unknown");
    const official = Number(source?.cardCount?.official);
    out.languages[language][entry.setId] = {
      setName: entry.setName,
      printedNumbering: numbering,
      printedTotal: numbering === "fraction" && Number.isFinite(official) && official > 0 ? official : null,
      sourceTotalWithSecrets: Number.isFinite(Number(source?.cardCount?.total)) ? Number(source.cardCount.total) : null
    };
  }
}
fs.writeFileSync(path.join(root, "catalog/set-metadata.json"), JSON.stringify(out, null, 2) + "\n");
console.log("Wrote catalog/set-metadata.json");
