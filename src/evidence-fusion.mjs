import { normalizeCollectorNumber, textSimilarity } from "./catalog-loader.mjs";

/**
 * Evidence fusion: combines independent recognition signals into one ranked
 * candidate list with explicit, field-level uncertainty.
 *
 * Signal families (each can support OR contradict a candidate):
 *   name    – OCR of the card name, matched against card and species names
 *   number  – OCR consensus of the collector number numerator
 *   total   – OCR consensus of the printed set total ("102" in 47/102),
 *             checked against catalog/set-metadata.json
 *   visual  – similarity to the offline reference descriptor, normalised
 *             against the whole catalog for this photo (z-score)
 *
 * Principles:
 *   - The catalog is the only source of identities; nothing is invented.
 *   - One OCR read never decides alone: a contradicting signal costs points.
 *   - Visual similarity identifies ARTWORK, not a set. Reprints that share
 *     artwork (artGroup) get the same visual support; only number/total can
 *     separate them.
 *   - "confirmed" requires two independent families and a clear margin.
 *     Everything else is shown as uncertain. The user always confirms.
 */

export const FUSION_WEIGHTS = Object.freeze({
  nameStrong: 3.0,      // full-strength name agreement (similarity 1.0)
  nameSingleRead: 0.5,  // multiplier when only a single, non-consensus read supports the name
  nameContradiction: -2.0, // a two-pass name consensus that clearly names another card
  numberMatch: 2.0,
  totalMatch: 2.0,
  totalContradiction: -2.0,
  numberContradiction: -2.0,
  visualPerZ: 0.8,      // per standard deviation above the catalog mean, beyond visualZFloor
  visualZFloor: 2.0,
  visualZCap: 6.0,
  visualTopArtBonus: 1.5,
  visualContradiction: -1.5, // decisive visual match to a DIFFERENT artwork
  confirmMargin: 2.0
});

export const SIGNAL_LABELS = Object.freeze({
  name: "naam",
  number: "kaartnummer",
  total: "settotaal",
  visual: "afbeelding",
  symbol: "setsymbool"
});

// "Brock's Diglett", "Dark Dugtrio", "Lt. Surge's ..." print an owner/prefix
// that is part of the card name. A bare species read must not score those
// as highly as the plain-named card.
const PREFIXED_NAME = /('s\s|^dark\s|^light\s|^shining\s)/i;

// Base Set 2 and Legendary Collection reprint Base/Jungle/Fossil artwork. When
// the evidence is exactly equal, list the original first (ordering only; the
// status stays uncertain and the user decides).
const REPRINT_SETS = new Set(["base4", "lc"]);
export function compareFused(a, b) {
  return b.score - a.score ||
    (REPRINT_SETS.has(a.record.set?.setId) ? 1 : 0) - (REPRINT_SETS.has(b.record.set?.setId) ? 1 : 0) ||
    (b.ownVisualScore ?? -1) - (a.ownVisualScore ?? -1) ||
    a.record.recordId.localeCompare(b.record.recordId);
}

function bestNameSimilarity(text, record) {
  if (!text) return 0;
  const cardName = record.cardIdentity?.name ?? "";
  let best = textSimilarity(text, cardName);
  const aliasDiscount = record.language === "en" && PREFIXED_NAME.test(cardName) ? 0.85 : 1;
  for (const names of record.pokemonNames ?? []) {
    best = Math.max(best, aliasDiscount * Math.max(textSimilarity(text, names.en), textSimilarity(text, names.ja)));
  }
  return best;
}

/**
 * Name evidence strings. A two-pass consensus is strong; individual reads that
 * did not agree are still usable as weak evidence, never as strong evidence.
 */
function nameEvidenceStrings(ocr) {
  const strings = [];
  if (ocr?.nameResolution) {
    // Catalog-grounded resolution (name-resolver.mjs): raw OCR text is never
    // matched directly, so "Evolves from Kadabra" cannot leak in.
    const resolution = ocr.nameResolution;
    if (resolution.status === "consensus") strings.push({ text: resolution.name, weight: 1 });
    else if (resolution.status === "single") strings.push({ text: resolution.name, weight: FUSION_WEIGHTS.nameSingleRead });
    return strings;
  }
  if (ocr?.nameText) strings.push({ text: ocr.nameText, weight: 1 });
  else {
    for (const pass of ocr?.namePasses ?? []) {
      const text = String(pass?.text ?? "").trim();
      if (text.replace(/[^\p{L}]/gu, "").length >= 4 && Number(pass.confidence) > 0) {
        strings.push({ text, weight: FUSION_WEIGHTS.nameSingleRead });
      }
    }
  }
  return strings;
}

function nameScore(similarity) {
  // Below 0.6 a Levenshtein match on short names is mostly noise.
  if (similarity < 0.6) return 0;
  return FUSION_WEIGHTS.nameStrong * Math.min(1, (similarity - 0.6) / 0.4);
}

/** Builds the Map<printedTotal, maxNumber> used by the OCR number validator. */
export function knownPrintedTotals(recordsBySet, setMetadata, language) {
  const totals = new Map();
  for (const [setId, meta] of Object.entries(setMetadata?.languages?.[language] ?? {})) {
    if (!meta.printedTotal) continue;
    const numbers = (recordsBySet.get(setId) ?? [])
      .map(record => Number(record.collectorNumber?.raw)).filter(Number.isFinite);
    const maxNumber = Math.max(meta.printedTotal, meta.sourceTotalWithSecrets ?? 0, ...numbers);
    totals.set(meta.printedTotal, Math.max(totals.get(meta.printedTotal) ?? 0, maxNumber));
  }
  return totals;
}

/**
 * @param {object} input
 * @param {string} input.language
 * @param {object[]} input.records          all catalog records of this language
 * @param {object} input.setMetadata        catalog/set-metadata.json
 * @param {object} [input.ocr]              recognizeCardText() result
 * @param {{number:string,total:string}|null} [input.parsedNumber]
 * @param {object} [input.numberVotes]      selectCollectorNumberRead() votes/dissent
 * @param {object} [input.visual]           VisualIndex.search() result
 * @param {number} [input.limit]
 */
export function fuseCandidates({ language, records, setMetadata, ocr = null, parsedNumber = null, visual = null, totalConsensus = null, limit = 30 }) {
  const setMeta = setMetadata?.languages?.[language] ?? {};
  const nameStrings = nameEvidenceStrings(ocr);
  const queryNumber = parsedNumber ? normalizeCollectorNumber(parsedNumber.number) : "";
  const queryTotal = parsedNumber?.total ? Number(parsedNumber.total) : null;
  const visualById = new Map((visual?.results ?? []).map(item => [item.recordId, item]));
  const topArtGroup = visual?.top?.artGroup ?? null;
  const visualDecisive = visual?.top && (visual.artMarginZ ?? 0) >= 1.0 && visual.top.z >= 3;

  const scored = [];
  for (const record of records) {
    const meta = setMeta[record.set?.setId] ?? {};
    const support = new Set(), contradict = new Set();
    const evidence = [];
    let score = 0;

    // ---- name
    let nameSim = 0, nameWeight = 0, nameComponent = 0;
    for (const item of nameStrings) {
      const similarity = bestNameSimilarity(item.text, record);
      const component = nameScore(similarity) * item.weight;
      if (component > nameComponent) {
        nameComponent = component; nameSim = similarity; nameWeight = item.weight;
      }
    }
    if (nameComponent > 0) {
      score += nameComponent;
      if (nameWeight === 1 && nameSim >= 0.8) support.add("name");
      evidence.push((nameWeight === 1 ? "Naam gelezen" : "Naam deels gelezen") + ": " + Math.round(nameSim * 100) + "% overeenkomst");
    } else if (nameStrings[0]?.weight === 1 && bestNameSimilarity(nameStrings[0].text, record) < 0.5) {
      score += FUSION_WEIGHTS.nameContradiction;
      contradict.add("name");
      evidence.push("Naam-OCR \u201c" + nameStrings[0].text + "\u201d past niet bij deze kaart");
    }

    // ---- collector number + printed total
    const recordNumber = normalizeCollectorNumber(record.collectorNumber?.raw);
    const printsFraction = meta.printedNumbering === "fraction";
    let numberMatch = false, totalMatch = false;
    if (queryNumber) {
      if (recordNumber && recordNumber === queryNumber) {
        numberMatch = true;
        score += FUSION_WEIGHTS.numberMatch;
        support.add("number");
        evidence.push("Kaartnummer " + queryNumber + " komt overeen");
      } else if (printsFraction && recordNumber && recordNumber.length > queryNumber.length &&
                 recordNumber.endsWith(queryNumber) && queryTotal && meta.printedTotal === queryTotal) {
        // Tesseract drops a thin leading digit next to the slash: 71/130 is
        // read as 1/130. With a matching printed total this is a partial
        // read — neither support nor contradiction.
        evidence.push("Kaartnummer deels gelezen (" + queryNumber + " van " + recordNumber + ")");
      } else if (printsFraction && recordNumber) {
        score += FUSION_WEIGHTS.numberContradiction;
        contradict.add("number");
        evidence.push("Gelezen kaartnummer " + queryNumber + " ≠ " + recordNumber);
      }
      if (queryTotal && printsFraction && meta.printedTotal) {
        if (meta.printedTotal === queryTotal) {
          totalMatch = true;
          score += numberMatch ? FUSION_WEIGHTS.totalMatch : FUSION_WEIGHTS.totalMatch / 2;
          support.add("total");
          evidence.push("Settotaal /" + queryTotal + " past bij " + (record.set?.name ?? record.set?.setId));
        } else {
          score += FUSION_WEIGHTS.totalContradiction;
          contradict.add("total");
          evidence.push("Gelezen settotaal /" + queryTotal + " ≠ /" + meta.printedTotal);
        }
      }
    }

    // ---- printed total agreed by several footer passes (no agreed number)
    if (!queryNumber && totalConsensus && printsFraction && meta.printedTotal) {
      if (meta.printedTotal === totalConsensus) {
        totalMatch = true;
        score += FUSION_WEIGHTS.totalMatch / 2;
        support.add("total");
        evidence.push("Settotaal /" + totalConsensus + " (meerdere lezingen) past bij " + (record.set?.name ?? record.set?.setId));
      } else {
        score += FUSION_WEIGHTS.totalContradiction / 2;
        contradict.add("total");
        evidence.push("Gelezen settotaal /" + totalConsensus + " ≠ /" + meta.printedTotal);
      }
    }

    // ---- visual
    // A shared artwork carries the best visual evidence of its group.
    let vis = visualById.get(record.recordId) ?? null;
    const sharedGroup = visual?.groupOf?.[record.recordId];
    const groupBest = sharedGroup ? visual.groupBest?.[sharedGroup] : null;
    if (groupBest && (!vis || groupBest.z > vis.z)) {
      vis = { ...(vis ?? {}), score: groupBest.score, z: groupBest.z, rank: Math.min(vis?.rank ?? Infinity, groupBest.rank), artGroup: sharedGroup };
    }
    if (vis) {
      const z = Math.min(FUSION_WEIGHTS.visualZCap, vis.z);
      const visualComponent = Math.max(0, z - FUSION_WEIGHTS.visualZFloor) * FUSION_WEIGHTS.visualPerZ;
      score += visualComponent;
      const sameTopArt = topArtGroup && vis.artGroup === topArtGroup;
      if (sameTopArt && visualDecisive) {
        score += FUSION_WEIGHTS.visualTopArtBonus;
        support.add("visual");
      }
      if (visualDecisive && !sameTopArt && vis.z < visual.top.z - 2) {
        score += FUSION_WEIGHTS.visualContradiction;
        contradict.add("visual");
        evidence.push("Afbeelding lijkt duidelijk meer op een andere illustratie");
      }
      if (visualComponent > 0 || sameTopArt) {
        evidence.push("Afbeelding lijkt " + (sameTopArt ? "het sterkst (dezelfde illustratie)" : "sterk") + " · z=" + vis.z.toFixed(1));
      }
    }

    const inPool = nameComponent > 0 || numberMatch || (vis && vis.rank <= 30);
    if (!inPool) continue;
    scored.push({
      record, language, score,
      fusedScore: score,
      support: [...support], contradict: [...contradict],
      evidence,
      nameSimilarity: nameSim,
      numberMatch, totalMatch,
      visualScore: vis?.score ?? null, visualZ: vis?.z ?? null, visualRank: vis?.rank ?? null,
      ownVisualScore: visualById.get(record.recordId)?.score ?? null,
      artGroup: vis?.artGroup ?? null
    });
  }
  // Equal evidence (shared artwork): the record's own reference scan breaks the tie.
  scored.sort(compareFused);
  return scored.slice(0, limit);
}

/**
 * Field-level decision over a fused, ranked list (possibly multi-language).
 * Returns what is actually known — never fills gaps by guessing.
 */
export function decideIdentity(ranked, { visual = null, parsedNumber = null } = {}) {
  const top = ranked[0] ?? null;
  const second = ranked[1] ?? null;
  const result = {
    status: "unknown",
    pokemon: { status: "unknown", dexIds: [] },
    set: { status: "unknown", setId: null, setName: null },
    number: { status: parsedNumber ? "read" : "unreadable", value: parsedNumber ? parsedNumber.number + (parsedNumber.total ? "/" + parsedNumber.total : "") : null },
    candidateRecordId: null,
    margin: null,
    reasons: []
  };
  if (!top) {
    result.reasons.push("Geen kandidaat met voldoende bewijs.");
    return result;
  }
  result.margin = second ? top.score - second.score : top.score;

  // ---- Pokémon: species agreement among the leading candidates
  const leaders = ranked.filter(candidate => candidate.score >= top.score - FUSION_WEIGHTS.confirmMargin);
  const speciesKey = candidate => (candidate.record.pokemonDexIds ?? []).slice().sort((a, b) => a - b).join("+");
  const leaderSpecies = new Set(leaders.map(speciesKey));
  const topSpeciesSupport = top.support.filter(signal => signal === "name" || signal === "visual");
  if (leaderSpecies.size === 1 && (topSpeciesSupport.length >= 1 || top.support.length >= 2)) {
    result.pokemon = {
      status: topSpeciesSupport.length >= 1 && !top.contradict.includes("name") ? "recognized" : "probable",
      dexIds: top.record.pokemonDexIds ?? []
    };
  } else if (leaderSpecies.size > 1) {
    result.pokemon = { status: "ambiguous", dexIds: [] };
    result.reasons.push("Meerdere Pokémon scoren vergelijkbaar.");
  }

  // ---- number vs catalog
  if (parsedNumber && !top.numberMatch) {
    result.number.status = ranked.some(candidate => candidate.numberMatch) ? "read" : "read-not-matched";
  }

  // ---- set: separate cards that share artwork only with number/total
  const leaderSets = new Set(leaders.map(candidate => candidate.language + ":" + candidate.record.set?.setId));
  const setEvidence = top.totalMatch && top.numberMatch;
  if (setEvidence || (leaderSets.size === 1 && top.support.length >= 2)) {
    result.set = { status: "recognized", setId: top.record.set?.setId, setName: top.record.set?.name };
  } else if (leaderSets.size > 1) {
    result.set = { status: "ambiguous", setId: null, setName: null };
    const sharedArt = top.artGroup && leaders.some(candidate => candidate !== top && candidate.artGroup === top.artGroup);
    result.reasons.push(sharedArt
      ? "Dezelfde illustratie bestaat in meerdere sets; het kaartnummer is nodig om de set te bepalen."
      : "Meerdere sets blijven mogelijk.");
  } else {
    result.set = { status: "probable", setId: top.record.set?.setId, setName: top.record.set?.name };
  }

  // ---- identity
  const independent = new Set(top.support.map(signal => signal === "total" ? "number" : signal));
  const contradicted = top.contradict.length > 0;
  const clearMargin = result.margin >= FUSION_WEIGHTS.confirmMargin - 1e-9; // float-safe
  // Same artwork, number is the only separator, and no printed set total
  // backs the number (e.g. Black Star promos Mew 8 / Mew 9): one misread
  // digit would silently confirm the wrong card, so do not confirm.
  const sameArtSibling = top.artGroup && ranked.slice(1).some(candidate =>
    candidate.artGroup === top.artGroup && candidate.score >= top.score - 2 * FUSION_WEIGHTS.confirmMargin - FUSION_WEIGHTS.numberMatch);
  const numberUncorroborated = top.numberMatch && !top.totalMatch;
  if (sameArtSibling && numberUncorroborated) {
    result.reasons.push("Dezelfde illustratie bestaat onder een ander kaartnummer en er is geen settotaal ter controle.");
  }
  // A misread footer digit ("19/82" for 79/82) must not block a card that
  // three other independent families agree on (name, artwork, set symbol)
  // with a matching printed total. Two families stay a conflict (test 3b).
  const strongFamilies = ["name", "visual", "symbol"].filter(signal => top.support.includes(signal)).length;
  const onlyNumberContradicts = top.contradict.length > 0 && top.contradict.every(signal => signal === "number");
  const overridesNumber = onlyNumberContradicts && strongFamilies >= 3 && top.totalMatch;
  if (overridesNumber) result.reasons.push("Het gelezen kaartnummer wijkt af, maar naam, afbeelding, setsymbool en settotaal passen alle vier bij deze kaart; controleer het nummer zelf.");
  if ((independent.size >= 2 && (!contradicted || overridesNumber)) && clearMargin && !(sameArtSibling && numberUncorroborated)) {
    result.status = "confirmed";
  } else if (top.support.length >= 1 && !contradicted) {
    result.status = "ambiguous";
    if (!clearMargin) result.reasons.push("Verschil met de tweede kandidaat is te klein.");
    if (independent.size < 2) result.reasons.push("Slechts één onafhankelijk signaal ondersteunt de beste kandidaat.");
  } else if (contradicted && top.support.length >= 1) {
    result.status = "conflict";
    result.reasons.push("Signalen spreken elkaar tegen: " + top.contradict.map(signal => SIGNAL_LABELS[signal]).join(", ") + " past niet bij de beste kandidaat.");
  } else {
    result.status = "unknown";
  }
  result.candidateRecordId = result.status === "unknown" ? null : top.record.recordId;
  if (visual && visual.top && visual.artMarginZ != null && visual.artMarginZ < 0.5) {
    result.reasons.push("Beeldvergelijking geeft geen duidelijke voorkeur voor één illustratie.");
  }
  return result;
}
