import { normalizeCardText, textSimilarity } from "./catalog-loader.mjs";

/**
 * Catalog-grounded name resolution for OCR reads.
 *
 * Tesseract's own confidence is unusable as a gate here (measured on 40 card
 * scans: median confidence 51 for correct names vs 54 for wrong ones, and 0
 * whenever a character whitelist is active). Instead, every OCR pass is
 * matched against the closed vocabulary of catalog card names and species
 * names; independent passes must agree on the same catalog name.
 *
 * Safety: Stage 1/2 cards print "Evolves from <pre-evolution>" right above
 * the name. That text is removed before matching, otherwise an Alakazam card
 * could be read as "Kadabra".
 */

// Dutch card names seen on real Dutch vintage cards (the catalog has no
// Dutch data). Only names verified on a physical card are listed here;
// further names are learned from the user's own choices (see aliases).
export const VERIFIED_NL_ALIASES = Object.freeze([
  { alias: "PokéBal", name: "Poké Ball" },
  { alias: "Volledige Genezing", name: "Full Heal" },
  { alias: "Pokémon-Handelaar", name: "Pokémon Trader" }
]);

/**
 * @param aliases [{alias, name}]: another printed name (e.g. Dutch) for the
 *   card name `name`; resolves to `name` so the rest of the pipeline is unchanged.
 */
export function buildNameVocabulary(records, aliases = []) {
  const entries = new Map();
  const add = (name, dexIds, kind, display = name) => {
    const key = normalizeCardText(name);
    if (key.length < 3) return;
    const entry = entries.get(key) ?? { name: display, key, dexIds: new Set(), kind };
    for (const dex of dexIds ?? []) entry.dexIds.add(dex);
    if (kind === "card") entry.kind = "card";
    entries.set(key, entry);
  };
  for (const record of records) {
    add(record.cardIdentity?.name, record.pokemonDexIds, "card");
    for (const names of record.pokemonNames ?? []) {
      add(names.en, [names.dexId], "species");
      add(names.ja, [names.dexId], "species");
    }
  }
  for (const { alias, name } of [...VERIFIED_NL_ALIASES, ...aliases]) {
    const targets = records.filter(record => record.cardIdentity?.name === name);
    if (!targets.length || normalizeCardText(alias) === normalizeCardText(name)) continue;
    add(alias, targets.flatMap(record => record.pokemonDexIds ?? []), "alias", name);
  }
  return [...entries.values()].map(entry => ({ ...entry, dexIds: [...entry.dexIds] }));
}

/** Removes evolution-rule text and other non-name furniture from an OCR read. */
export function stripNonNameText(text) {
  return String(text ?? "")
    .split(/\n+/)
    .filter(line => !/volves|from\b|\bput\b|stage|basic\s*pok|進化|たね/i.test(line))
    .join("\n")
    .replace(/\b\d+\s*hp\b/gi, " ")
    .replace(/\bhp\s*\d+\b/gi, " ");
}

function phrases(text) {
  const out = new Set();
  for (const line of text.split(/\n+/)) {
    const words = line.split(/[^\p{L}'’.\-]+/u).filter(Boolean);
    for (let start = 0; start < words.length; start++) {
      for (let length = 1; length <= 3 && start + length <= words.length; length++) {
        out.add(words.slice(start, start + length).join(" "));
      }
    }
    const compact = line.replace(/[^\p{L}]/gu, "");
    if (compact) out.add(compact);
  }
  return [...out].filter(value => normalizeCardText(value).length >= 3);
}

/** Best vocabulary match for one OCR read, or null. */
export function matchReadToVocabulary(text, vocabulary, { minSimilarity = 0.8 } = {}) {
  const cleaned = stripNonNameText(text);
  let best = null;
  for (const phrase of phrases(cleaned)) {
    const key = normalizeCardText(phrase);
    for (const entry of vocabulary) {
      // Cheap length gate before the Levenshtein comparison.
      if (Math.abs(entry.key.length - key.length) > Math.max(2, entry.key.length * 0.35)) continue;
      const similarity = textSimilarity(key, entry.key);
      if (similarity >= minSimilarity && (!best || similarity > best.similarity ||
          (similarity === best.similarity && entry.key.length > best.entry.key.length))) {
        best = { entry, similarity, phrase };
      }
    }
  }
  return best;
}

/**
 * Combines several OCR passes. Returns:
 *   { status: "consensus" | "single" | "conflict" | "none", name, dexIds, support, reads }
 * "consensus": ≥2 passes resolve to the same catalog name (or the same
 *              species) and no other name has equal support.
 * "single":    exactly one pass matched with high similarity; weak evidence.
 */
export function resolveNameFromReads(reads, vocabulary) {
  const matches = reads.map(read => matchReadToVocabulary(read.text, vocabulary));
  const tally = new Map();
  matches.forEach(match => {
    if (!match) return;
    const item = tally.get(match.entry.key) ?? { entry: match.entry, count: 0, best: 0 };
    item.count++;
    item.best = Math.max(item.best, match.similarity);
    tally.set(match.entry.key, item);
  });
  // A cut-off read ("Brock's Training") can resolve to a shorter name that
  // is its prefix ("Brock"). When another read matched the full, longer name
  // exactly, those prefix votes belong to the longer name.
  for (const full of [...tally.values()].filter(item => item.best >= 0.95)) {
    for (const [key, short] of tally) {
      if (short !== full && full.entry.key.startsWith(key) && full.entry.key.length > key.length) {
        full.count += short.count;
        tally.delete(key);
      }
    }
  }
  const ranked = [...tally.values()].sort((a, b) => b.count - a.count || b.best - a.best);
  const summary = { reads: matches.map(match => match ? { name: match.entry.name, similarity: Math.round(match.similarity * 100) / 100 } : null) };
  if (!ranked.length) return { status: "none", name: "", dexIds: [], support: 0, ...summary };
  const [top, second] = ranked;
  // Same species reached through different strings ("Diglett" vs "Dlglett"
  // resolving to card name and species name) still counts as agreement.
  // Trainer cards have no species: their card name is their identity.
  const speciesKey = entry => entry.dexIds.length ? entry.dexIds.slice().sort().join("+") : "card:" + entry.key;
  const speciesSupport = ranked.filter(item => speciesKey(item.entry) === speciesKey(top.entry))
    .reduce((sum, item) => sum + item.count, 0);
  const competing = ranked.filter(item => speciesKey(item.entry) !== speciesKey(top.entry))
    .reduce((max, item) => Math.max(max, item.count), 0);
  if ((top.count >= 2 || speciesSupport >= 2) && (second ? top.count > second.count || speciesSupport > competing : true) && competing < speciesSupport) {
    return { status: "consensus", name: top.entry.name, dexIds: top.entry.dexIds, support: Math.max(top.count, speciesSupport), ...summary };
  }
  if (ranked.length === 1 && top.count === 1 && top.best >= 0.85) {
    return { status: "single", name: top.entry.name, dexIds: top.entry.dexIds, support: 1, ...summary };
  }
  return { status: ranked.length > 1 ? "conflict" : "none", name: "", dexIds: [], support: 0, ...summary };
}
