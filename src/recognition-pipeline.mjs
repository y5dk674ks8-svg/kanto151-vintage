import { recognizeCardText, interpretCollectorNumberRead } from "./ocr-adapter.mjs";
import { fuseCandidates, decideIdentity, knownPrintedTotals, compareFused } from "./evidence-fusion.mjs";
import { buildNameVocabulary, resolveNameFromReads } from "./name-resolver.mjs";
import { suggestPrinting } from "./printing-detector.mjs";
import { measureTrainerSymbol, applyTrainerSymbol, identifySymbol, applySymbolIdentity, applyPokemonSymbol } from "./trainer-symbol.mjs";

const vocabularyCache = new WeakMap();
// Learned name aliases (e.g. Dutch names), set by the app: [{alias, name}].
function vocabularyFor(records) {
  const aliases = Array.isArray(globalThis.kanto151NameAliases) ? globalThis.kanto151NameAliases : [];
  const cached = vocabularyCache.get(records);
  if (cached && cached.aliasCount === aliases.length) return cached.vocabulary;
  const vocabulary = buildNameVocabulary(records, aliases);
  vocabularyCache.set(records, { vocabulary, aliasCount: aliases.length });
  return vocabulary;
}

const MAX_VINTAGE_SET_TOTAL = 250;

/**
 * Evidence from all footer passes, also when no full number was agreed:
 *  - total: a printed set total read by >= 2 passes and no competing total
 *    ("4/62", "34/62", "54/62" -> 62 = Fossil).
 *  - copyright2000: true for "©1999-2000", false for "©1999 Wizards", else null.
 */
export function footerEvidenceFrom(passes, knownTotals) {
  const totals = new Map();
  let has2000 = false, has1999 = false;
  for (const pass of passes) {
    const text = String(pass?.text ?? "");
    if (/1999\s*[-–—.]?\s*2000/.test(text)) has2000 = true;
    else if (/1999\s*W/i.test(text)) has1999 = true;
    const seen = new Set();
    for (const match of text.matchAll(/(\d{1,3})\s*[\/|]\s*(\d{2,3})(?!\d)/g)) {
      const total = Number(match[2]);
      if (knownTotals?.has(total)) seen.add(total);
    }
    if (!seen.size) {
      const read = interpretCollectorNumberRead(text, { knownTotals });
      if (read) seen.add(Number(read.fraction.split("/")[1]));
    }
    for (const total of seen) totals.set(total, (totals.get(total) ?? 0) + 1);
  }
  const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  const total = ranked[0] && ranked[0][1] >= 2 && (!ranked[1] || ranked[1][1] < ranked[0][1]) ? ranked[0][0] : null;
  return { total, copyright2000: has2000 && !has1999 ? true : has1999 && !has2000 ? false : null };
}

async function defaultVisualSearch(canvas, language) {
  if (typeof document === "undefined") return null;
  const { visualSearch } = await import("./visual-search.mjs");
  return visualSearch(canvas, language);
}

export function parseCollectorNumber(ocrText) {
  const text = String(ocrText ?? "").replace(/[|Il]/g, "/");
  const matches = [...text.matchAll(/(?<!\d)(\d{1,3})\s*\/\s*(\d{1,3})(?!\d)/g)];
  const valid = matches.map(match => ({
    rawNumber: match[1],
    number: Number(match[1]),
    total: Number(match[2])
  })).filter(pair =>
    pair.number > 0 &&
    pair.number <= 250 &&
    pair.total > pair.number &&
    pair.total <= MAX_VINTAGE_SET_TOTAL
  );
  if (valid.length) {
    const distinct = new Map(valid.map(pair => [pair.number + "/" + pair.total, pair]));
    if (distinct.size === 1) {
      const pair = [...distinct.values()][0];
      return { number: String(pair.number), total: String(pair.total), repaired: false };
    }
    return null;
  }

  // Only repair a three-digit impossible numerator when dropping its first
  // character yields a valid vintage pair. Do not guess from a plausible pair.
  const repairs = matches.map(match => ({
    rawNumber: match[1],
    number: Number(match[1].slice(1)),
    total: Number(match[2])
  })).filter(pair =>
    pair.rawNumber.length === 3 &&
    pair.number > 0 &&
    pair.number < pair.total &&
    pair.total <= MAX_VINTAGE_SET_TOTAL
  );
  const distinctRepairs = new Map(repairs.map(pair => [pair.number + "/" + pair.total, pair]));
  if (distinctRepairs.size === 1) {
    const pair = [...distinctRepairs.values()][0];
    return { number: String(pair.number), total: String(pair.total), repaired: true };
  }
  return null;
}

/**
 * Only trust a parsed collector number when OCR reached independent consensus.
 * Raw text may contain a plausible fraction even when separate OCR passes
 * conflict, so parsing the joined diagnostic text would be unsafe.
 */
export function parseTrustedCollectorNumber(ocr) {
  if (!ocr || ocr.numberConfidence == null) return null;
  return parseCollectorNumber(ocr.numberText);
}

/**
 * End-to-end first-pass pipeline: locate one card, read the name/number, then
 * retrieve ranked local catalog candidates. It never auto-confirms a card.
 */
export async function recognizeCardPhoto({
  sourceCanvas,
  fullResolutionCanvas = sourceCanvas,
  language = "auto",
  catalog,
  onStage = null,
  visualSearchImpl = defaultVisualSearch,
  ocrImpl = recognizeCardText
}) {
  if (!catalog || typeof catalog.search !== "function") {
    throw new Error("Een geladen KantoCatalog is vereist.");
  }
  const detector = globalThis.KantoCardVision;
  if (!detector?.detect) {
    throw new Error("De lokale OpenCV-kaartdetector is niet geladen.");
  }
  onStage?.("Kaartcontour zoeken");
  const detection = await detector.detect(sourceCanvas, fullResolutionCanvas);
  if (!detection?.found) {
    return {
      status: "needs-better-photo",
      reason: detection?.reason ?? "Geen betrouwbare kaartcontour gevonden.",
      detection
    };
  }

  const languages = language === "auto" ? ["en", "ja"] : [language];
  const setMetadata = typeof catalog.loadSetMetadata === "function" ? await catalog.loadSetMetadata() : null;
  const recordsByLanguage = new Map();
  const knownTotals = new Map();
  if (typeof catalog.loadLanguage === "function") {
    for (const currentLanguage of languages) {
      const records = await catalog.loadLanguage(currentLanguage);
      recordsByLanguage.set(currentLanguage, records);
      const bySet = new Map();
      for (const record of records) {
        const list = bySet.get(record.set?.setId) ?? [];
        list.push(record);
        bySet.set(record.set?.setId, list);
      }
      for (const [total, max] of knownPrintedTotals(bySet, setMetadata, currentLanguage)) {
        knownTotals.set(total, Math.max(knownTotals.get(total) ?? 0, max));
      }
    }
  }

  // Visual retrieval runs in parallel with OCR (Web Worker when available).
  // Only English has reference images; a missing index is not an error.
  let visualError = null;
  const visualPromise = languages.includes("en") && visualSearchImpl
    ? visualSearchImpl(detection.canvas, "en").catch(error => { visualError = error.message; return null; })
    : Promise.resolve(null);

  const results = [];
  let sharedNumber = null;
  for (const currentLanguage of languages) {
    // Automatic mode: an English card whose name was resolved needs no
    // Japanese OCR (saves loading the 16 MB Japanese model on every scan).
    if (language === "auto" && currentLanguage === "ja" &&
        results.some(result => result.language === "en" && result.ocr.nameResolution?.status === "consensus")) {
      continue;
    }
    onStage?.(currentLanguage === "ja" ? "Japanse kaarttekst uitlezen" : "Engelse kaarttekst uitlezen");
    const languageVocabulary = recordsByLanguage.get(currentLanguage)?.length
      ? vocabularyFor(recordsByLanguage.get(currentLanguage)) : null;
    const ocr = await ocrImpl(
      detection.canvas,
      currentLanguage,
      detection.numberCanvas ?? detection.canvas,
      {
        knownTotals: knownTotals.size ? knownTotals : null,
        numberResult: sharedNumber,
        nameIsSettled: languageVocabulary
          ? passes => resolveNameFromReads(passes, languageVocabulary).status === "consensus"
          : null
      }
    );
    // Resolve the name passes against the catalog vocabulary. Only a
    // multi-pass agreement on one catalog name becomes the name query.
    const languageRecords = recordsByLanguage.get(currentLanguage);
    if (languageRecords?.length && Array.isArray(ocr.namePasses)) {
      const resolution = resolveNameFromReads(ocr.namePasses, vocabularyFor(languageRecords));
      ocr.rawNameText = ocr.nameText;
      ocr.nameResolution = resolution;
      ocr.nameText = resolution.status === "consensus" ? resolution.name : "";
    }
    sharedNumber ??= {
      text: ocr.numberText, confidence: ocr.numberConfidence, passes: ocr.numberPasses,
      votes: ocr.numberVotes, dissent: ocr.numberDissent, error: ocr.numberError, singleRead: ocr.numberSingleRead
    };
    let parsedNumber = parseTrustedCollectorNumber(ocr);
    // A number read only once is weak: when the resolved name has no card
    // with that number, the read is the likelier error (real photo:
    // Mysterious Fossil 62/62 read once as "42/62").
    if (parsedNumber && (ocr.numberSingleRead || sharedNumber.singleRead) && ocr.nameResolution?.status === "consensus" && languageRecords?.length) {
      const name = ocr.nameResolution.name;
      const fits = languageRecords.some(record =>
        (record.cardIdentity?.name === name || (record.pokemonNames ?? []).some(n => n.en === name || n.ja === name)) &&
        String(Number(record.collectorNumber?.raw)) === String(Number(parsedNumber.number)));
      if (!fits) parsedNumber = null;
    }
    const query = {
      name: ocr.nameText,
      collectorNumber: parsedNumber?.number ?? ""
    };

    onStage?.("Lokale " + (currentLanguage === "ja" ? "Japanse" : "Engelse") + " catalogus doorzoeken");
    let candidates = await catalog.search(currentLanguage, query, { limit: 30 });
    let numberFallbackUsed = false;
    if (!candidates.length && query.collectorNumber) {
      candidates = await catalog.search(currentLanguage, { name: query.name }, { limit: 30 });
      numberFallbackUsed = true;
    }
    results.push({ language: currentLanguage, ocr, parsedNumber, candidates, numberFallbackUsed });
  }

  onStage?.("Afbeelding vergelijken met de catalogus");
  const visual = await visualPromise;
  let fused = [];
  if (recordsByLanguage.size) {
    for (const result of results) {
      result.fusedCandidates = fuseCandidates({
        language: result.language,
        records: recordsByLanguage.get(result.language),
        setMetadata,
        ocr: result.ocr,
        parsedNumber: result.parsedNumber,
        visual: result.language === "en" ? visual : null,
        totalConsensus: result.parsedNumber ? null : footerEvidenceFrom(result.ocr.numberPasses ?? [], knownTotals).total,
        limit: 30
      });
      fused.push(...result.fusedCandidates);
    }
    fused.sort(compareFused);
  }
  // Trainer cards: the set symbol in the text box separates Base Set from
  // its reprints when the footer number is unreadable.
  let trainerSymbol = null;
  if (fused[0]?.record?.cardIdentity?.category === "Trainer" && typeof detection.canvas?.getContext === "function") {
    try {
      const context = detection.canvas.getContext("2d", { willReadFrequently: true });
      const pixels = context.getImageData(0, 0, detection.canvas.width, detection.canvas.height);
      trainerSymbol = measureTrainerSymbol(pixels);
      const templates = typeof catalog.loadTrainerSymbols === "function" ? await catalog.loadTrainerSymbols() : null;
      // A decisive shape match counts even when the presence check was unsure
      // (a shifted warp puts part of the symbol outside the presence region).
      trainerSymbol.identity = trainerSymbol.state !== "absent" ? identifySymbol(pixels, templates) : null;
      const changed = trainerSymbol.identity?.setId
        ? applySymbolIdentity(fused, trainerSymbol.identity)
        : applyTrainerSymbol(fused, trainerSymbol);
      if (changed) fused.sort(compareFused);
    } catch { trainerSymbol = null; }
  }
  // Pokémon reprints (same artwork): compare the symbol area per printing.
  let pokemonSymbol = null;
  if (fused[0] && fused[0].record?.cardIdentity?.category !== "Trainer" && typeof detection.canvas?.getContext === "function" && typeof catalog.loadSymbolPatches === "function") {
    try {
      const patches = await catalog.loadSymbolPatches();
      if (patches) {
        const context = detection.canvas.getContext("2d", { willReadFrequently: true });
        pokemonSymbol = applyPokemonSymbol(fused, context.getImageData(0, 0, detection.canvas.width, detection.canvas.height), patches);
        if (pokemonSymbol?.decided) fused.sort(compareFused);
      }
    } catch { pokemonSymbol = null; }
  }
  const parsedNumber = results.find(result => result.parsedNumber)?.parsedNumber ?? null;
  const footerEvidence = footerEvidenceFrom(sharedNumber?.passes ?? [], knownTotals);
  const identification = fused.length || recordsByLanguage.size
    ? decideIdentity(fused, { visual, parsedNumber })
    : null;

  // Printing (1st Edition stamp) for the identified card only.
  if (identification?.candidateRecordId && typeof detection.canvas?.getContext === "function") {
    const top = fused.find(candidate => candidate.record.recordId === identification.candidateRecordId);
    if (top) {
      onStage?.("Drukvariant controleren");
      try {
        const context = detection.canvas.getContext("2d", { willReadFrequently: true });
        identification.printing = suggestPrinting(top.record, context.getImageData(0, 0, detection.canvas.width, detection.canvas.height), { copyright2000: footerEvidence.copyright2000 });
      } catch (error) {
        identification.printing = { printingId: null, candidates: [], evidence: ["Drukvariant niet bepaald: " + error.message] };
      }
    }
  }

  // Legacy text-only ranking stays available for comparison and fallback.
  const legacyCandidates = results.flatMap(result => result.candidates.map(candidate => ({
    ...candidate,
    language: result.language
  }))).sort((a, b) => b.score - a.score || a.record.recordId.localeCompare(b.record.recordId));
  const candidates = fused.length ? fused : legacyCandidates;

  return {
    status: candidates.length ? "candidate-review" : "no-candidates",
    detection: {
      confidence: detection.confidence ?? null,
      ratio: detection.ratio ?? null,
      method: detection.method ?? null
    },
    results,
    candidates: candidates.slice(0, 60),
    legacyCandidates: legacyCandidates.slice(0, 60),
    identification,
    trainerSymbol,
    pokemonSymbol,
    visual: visual ? {
      top: visual.top ? { recordId: visual.top.recordId, score: visual.top.score, z: visual.top.z, artGroup: visual.top.artGroup } : null,
      artMargin: visual.artMargin,
      artMarginZ: visual.artMarginZ,
      timingMs: visual.timingMs ?? null,
      ranIn: visual.ranIn ?? null
    } : null,
    visualError,
    rankingMethod: fused.length ? "evidence-fusion" : "legacy-text",
    visualCanvas: detection.canvas,
    // Full-resolution perspective-corrected card (also used for the footer number), for a zoomable view.
    detailCanvas: detection.numberCanvas ?? detection.canvas,
    autoConfirmed: false
  };
}
