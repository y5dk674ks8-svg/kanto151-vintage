import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildNameVocabulary, matchReadToVocabulary, resolveNameFromReads, stripNonNameText } from "../src/name-resolver.mjs";

const index = JSON.parse(fs.readFileSync("catalog/index.json", "utf8"));
const english = index.languages.en.flatMap(set => JSON.parse(fs.readFileSync("catalog/" + set.path, "utf8")));
const japanese = index.languages.ja.flatMap(set => JSON.parse(fs.readFileSync("catalog/" + set.path, "utf8")));
const vocabulary = buildNameVocabulary(english);
const reads = texts => texts.map(text => ({ text, confidence: 0 }));

test("three agreeing passes resolve to the catalog name, even with OCR noise", () => {
  const result = resolveNameFromReads(reads(["Diglett", "&s. pon\npiglet", "Dlglett"]), vocabulary);
  assert.equal(result.status, "consensus");
  assert.equal(result.name, "Diglett");
  assert.deepEqual(result.dexIds, [50]);
});

test("'Evolves from <pre-evolution>' text never becomes the card name", () => {
  assert.equal(stripNonNameText("STAGE 1 Evolves from Kadabra Put Alakazam\nAlakazam").trim(), "Alakazam");
  // Real read of Sabrina's Alakazam: only the evolution line is legible.
  const evolutionOnly = resolveNameFromReads(reads([
    "alk Evolves from Sabrina’s Kadabra Put Sab\np {oat | Sabrina’",
    "Evolves from Sabrina's Kadabra",
    "STAGE 2 Evolves from Kadabra"
  ]), vocabulary);
  assert.notEqual(evolutionOnly.name, "Sabrina's Kadabra");
  assert.notEqual(evolutionOnly.name, "Kadabra");
});

test("owner-prefixed names keep their owner and are not swapped for another owner's card", () => {
  const result = resolveNameFromReads(reads(["Blaine’s Charmande", "Basic than —_—\nBlaine s Charmandei", "Blaine's Charmander"]), vocabulary);
  assert.equal(result.status, "consensus");
  assert.equal(result.name, "Blaine's Charmander");
  // Below 0.8 similarity nothing is matched (the old 0.75 matched Koga's Muk for Koga's Koffing).
  assert.equal(matchReadToVocabulary("Koga's Mfn", vocabulary), null);
});

test("disagreeing or illegible passes give no name instead of a guess", () => {
  assert.equal(resolveNameFromReads(reads(["", "~~ ;", "x"]), vocabulary).status, "none");
  const conflict = resolveNameFromReads(reads(["Diglett", "Dugtrio", ""]), vocabulary);
  assert.notEqual(conflict.status, "consensus");
  assert.equal(conflict.name, "");
});

test("a single clean pass is reported as weak 'single' evidence only", () => {
  const result = resolveNameFromReads(reads(["Diglett", "", "~~"]), vocabulary);
  assert.equal(result.status, "single");
  assert.equal(result.support, 1);
});

test("Japanese names resolve through canonical species names", () => {
  const ja = buildNameVocabulary(japanese);
  const result = resolveNameFromReads(reads(["ディグダ"]), ja);
  assert.equal(result.status, "single");
  assert.ok(result.dexIds.includes(50));
});

test("trainer names (no species) reach consensus on their card name", () => {
  const vocabulary = buildNameVocabulary([
    { cardIdentity: { name: "Pokédex" }, pokemonDexIds: [], pokemonNames: [] },
    { cardIdentity: { name: "Bill" }, pokemonDexIds: [], pokemonNames: [] }
  ]);
  const result = resolveNameFromReads([{ text: "Pokédex" }, { text: "Pokedex" }], vocabulary);
  assert.equal(result.status, "consensus");
  assert.equal(result.name, "Pokédex");
});

test("a cut-off read votes for the full name it is a prefix of, not for a shorter name", () => {
  const vocabulary = buildNameVocabulary([
    { cardIdentity: { name: "Brock" }, pokemonDexIds: [], pokemonNames: [] },
    { cardIdentity: { name: "Brock's Training Method" }, pokemonDexIds: [], pokemonNames: [] }
  ]);
  const result = resolveNameFromReads([{ text: "Brock's Training" }, { text: "Brock's Training Method" }, { text: "Brock's Training" }], vocabulary);
  assert.equal(result.name, "Brock's Training Method");
});

test("Dutch names resolve to the English card name (verified list and learned aliases)", () => {
  const records = [
    { cardIdentity: { name: "Full Heal" }, pokemonDexIds: [], pokemonNames: [] },
    { cardIdentity: { name: "Potion" }, pokemonDexIds: [], pokemonNames: [] }
  ];
  const vocabulary = buildNameVocabulary(records, [{ alias: "Drankje", name: "Potion" }]);
  assert.equal(resolveNameFromReads([{ text: "Volledige Genezing" }, { text: "Volledige Genezing" }], vocabulary).name, "Full Heal");
  assert.equal(resolveNameFromReads([{ text: "Drankje" }, { text: "Drankje" }], vocabulary).name, "Potion");
  // an alias for a card that is not in the catalog adds nothing
  assert.equal(buildNameVocabulary(records, [{ alias: "Onbekend", name: "Nope" }]).length, buildNameVocabulary(records).length);
});
