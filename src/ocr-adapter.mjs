const workers = new Map();

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + " duurde langer dan " + ms + " ms.")), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

async function ensureTesseract() {
  if (globalThis.Tesseract?.createWorker) return globalThis.Tesseract;
  if (typeof document === "undefined") throw new Error("Tesseract kan alleen in de browser worden gestart.");
  await new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = new URL("../assets/tesseract.min.js", import.meta.url).href;
    script.async = true;
    script.onload = resolve;
    script.onerror = () => reject(new Error("Lokale Tesseract.js-runtime ontbreekt."));
    document.head.appendChild(script);
  });
  if (!globalThis.Tesseract?.createWorker) throw new Error("Tesseract.js is geladen, maar createWorker ontbreekt.");
  return globalThis.Tesseract;
}

async function getWorker(language) {
  const lang = language === "ja" ? "jpn" : "eng";
  if (workers.has(lang)) return workers.get(lang);
  const Tesseract = await ensureTesseract();
  const worker = await withTimeout(Tesseract.createWorker(lang, 1, {
    workerPath: new URL("../assets/worker.min.js", import.meta.url).href,
    corePath: new URL("../assets/tesseract-core/", import.meta.url).href,
    langPath: new URL("../assets/tessdata/", import.meta.url).href,
    cacheMethod: "write",
    gzip: true,
    workerBlobURL: false
  }), 60000, "OCR-worker initialiseren");
  workers.set(lang, worker);
  return worker;
}

// Crop scales below were measured on a 744 px wide rectified card. The
// high-resolution number canvas can be 2400 px wide; normalising keeps the
// OCR input the same size (sharper pixels, not a 3x larger image).
const REFERENCE_CARD_WIDTH = 744;

function cropRegion(source, [left, top, right, bottom], scale = 3, { contrast = false, ink = false } = {}) {
  const x = Math.max(0, Math.floor(source.width * left));
  const y = Math.max(0, Math.floor(source.height * top));
  const width = Math.max(1, Math.min(source.width - x, Math.ceil(source.width * (right - left))));
  const height = Math.max(1, Math.min(source.height - y, Math.ceil(source.height * (bottom - top))));
  const effectiveScale = scale * REFERENCE_CARD_WIDTH / Math.max(REFERENCE_CARD_WIDTH, source.width);
  const crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round(width * effectiveScale));
  crop.height = Math.max(1, Math.round(height * effectiveScale));
  const context = crop.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("OCR-uitsnede kon niet worden aangemaakt.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, x, y, width, height, 0, 0, crop.width, crop.height);
  if (ink) isolateInk(context, crop.width, crop.height);
  else if (contrast) stretchContrast(context, crop.width, crop.height);
  return crop;
}

/**
 * Black ink on white: keeps only pixels much darker than the crop's median.
 * The textured brown footer and the yellow border of a real photo made
 * Tesseract read "47/102" as "2 4 2 / 2"; after this step it reads 47/102.
 */
function isolateInk(context, width, height) {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data, count = width * height;
  const value = new Uint8ClampedArray(count), histogram = new Uint32Array(256);
  for (let i = 0; i < count; i++) {
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    value[i] = 0.5 * Math.min(r, g, b) + 0.5 * (0.299 * r + 0.587 * g + 0.114 * b);
    histogram[value[i]]++;
  }
  const percentile = fraction => {
    let seen = 0;
    for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= count * fraction) return v; }
    return 255;
  };
  const low = percentile(0.01), median = percentile(0.5);
  const threshold = low + (median - low) * 0.45;
  for (let i = 0; i < count; i++) {
    const v = value[i] < threshold ? 0 : 255;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
  }
  context.putImageData(image, 0, 0);
}

/** Greyscale + 2nd–98th percentile contrast stretch (glare / dim light). */
function stretchContrast(context, width, height) {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data, count = width * height;
  const histogram = new Uint32Array(256), grey = new Uint8ClampedArray(count);
  for (let i = 0; i < count; i++) {
    grey[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    histogram[grey[i]]++;
  }
  const percentile = fraction => {
    let seen = 0;
    for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= count * fraction) return v; }
    return 255;
  };
  const low = percentile(0.02), high = Math.max(low + 1, percentile(0.98));
  for (let i = 0; i < count; i++) {
    const value = (grey[i] - low) * 255 / (high - low);
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = value;
  }
  context.putImageData(image, 0, 0);
}

/**
 * Measured on 40 English vintage card scans (Base–Neo, Gym, LC, Expedition):
 *   old name crop [0.035,0.06,0.34,0.16] + whitelist: 7/40 names correct
 *   these three passes + catalog vocabulary (name-resolver.mjs): 40/40
 * No character whitelist: with the LSTM engine it forces confidence to 0
 * and bends unrelated glyphs into letters.
 */
export const ENGLISH_NAME_PASSES = Object.freeze([
  { bounds: [0.05, 0.055, 0.68, 0.115], mode: "7", scale: 4, contrast: true },
  { bounds: [0.03, 0.025, 0.68, 0.13], mode: "6", scale: 4 },
  { bounds: [0.03, 0.02, 0.68, 0.13], mode: "6", scale: 4, contrast: true }
]);

/** Trainer name line, below the "TRAINER" banner (measured on Base Set, Fossil, Gym Heroes scans). */
export const TRAINER_NAME_PASSES = Object.freeze([
  // Narrow first (short names on a textured frame), then wide for long names
  // ("Brock's Training Method" was cut to "Brock's Training"); the HP of
  // Mysterious Fossil sits right of 0.8.
  { bounds: [0.08, 0.165, 0.55, 0.235], mode: "7", scale: 3 },
  { bounds: [0.08, 0.165, 0.8, 0.235], mode: "7", scale: 3 },
  { bounds: [0.08, 0.165, 0.55, 0.235], mode: "7", scale: 4, contrast: true },
  { bounds: [0.08, 0.165, 0.8, 0.235], mode: "7", scale: 4, contrast: true }
]);

/**
 * Footer collector-number passes, in order of measured usefulness. Reading
 * stops as soon as two passes agree on a fraction with a printed set total
 * (early stop), so most cards need 2–3 passes instead of all 8.
 * Measured on 40 card scans + 1 real iPhone photo (Diglett 47/102):
 *   original 8 crops + original consensus:          11/40 correct, 0 wrong
 *   6 raw crops + catalog totals:                   32/41, real photo not read
 *   these passes + ink isolation + early stop:      40/41 correct, 0 wrong,
 *                                                   3.0 passes on average
 * Whitelisted passes always report confidence 0 (LSTM); agreement between
 * crops and the catalog's printed totals is the evidence.
 */
export const NUMBER_PASSES = Object.freeze([
  { bounds: [0.78, 0.94, 0.98, 0.98], mode: "6", scale: 6, whitelist: true },
  { bounds: [0.62, 0.90, 0.998, 0.998], mode: "6", scale: 4, ink: true },
  { bounds: [0.62, 0.90, 0.998, 0.998], mode: "6", scale: 4 },
  { bounds: [0.78, 0.94, 0.98, 0.98], mode: "7", scale: 6, ink: true },
  { bounds: [0.7, 0.925, 0.99, 0.99], mode: "11", scale: 5, ink: true },
  { bounds: [0.78, 0.945, 0.96, 0.975], mode: "11", scale: 6, whitelist: true },
  // Expedition (e-Card) prints the number higher, above the e-Reader strip.
  { bounds: [0.62, 0.905, 0.96, 0.945], mode: "7", scale: 5, whitelist: true },
  { bounds: [0.6, 0.9, 0.97, 0.95], mode: "7", scale: 4 }
]);

async function recognize(worker, canvas, parameters, label) {
  if (worker.setParameters) await worker.setParameters(parameters);
  const result = await withTimeout(worker.recognize(canvas), 45000, label);
  return {
    text: String(result.data?.text ?? "").trim(),
    confidence: Number.isFinite(result.data?.confidence) ? result.data.confidence : null
  };
}

/**
 * Selects a collector-number fraction only when OCR passes agree.
 * Conflicting readings remain raw text so the downstream strict parser fails closed.
 */
export function selectNameRead(reads) {
  const normalize = value => String(value ?? "").normalize("NFKC").toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const distance = (left, right) => {
    const row = Array.from({ length: right.length + 1 }, (_, i) => i);
    for (let i = 1; i <= left.length; i++) {
      let diagonal = row[0];
      row[0] = i;
      for (let j = 1; j <= right.length; j++) {
        const above = row[j];
        row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (left[i - 1] === right[j - 1] ? 0 : 1));
        diagonal = above;
      }
    }
    return row[right.length];
  };
  const valid = reads.map(read => ({
    key: normalize(read.text),
    read
  })).filter(item => item.key.length >= 4 && Number.isFinite(item.read.confidence) && item.read.confidence > 0);
  if (valid.length < 2) return { text: "", confidence: null };

  const [first, second] = valid;
  const similarity = 1 - distance(first.key, second.key) / Math.max(first.key.length, second.key.length);
  // PSM 6 and 11 inspect the same name crop differently. Permit one minor
  // OCR character error, but never accept materially different names.
  if (similarity < 0.85) return { text: "", confidence: null };

  const selected = first.read.confidence >= second.read.confidence ? first.read : second.read;
  return {
    text: selected.text,
    confidence: Math.max(first.read.confidence, second.read.confidence)
  };
}

/**
 * Interprets one OCR pass as at most one collector-number fraction.
 *
 * Digit-only reads are ambiguous: Tesseract may DROP the printed slash
 * ("47102") or read it as an extra "1" ("471102"). Both hypotheses are
 * enumerated together and the read only counts when exactly one valid
 * fraction survives. Example: "11102" can be 11/102 (slash dropped) or
 * 1/102 (slash read as "1"), so it is rejected instead of guessed.
 *
 * `knownTotals` (Map printedTotal -> highest printed number, incl. secret
 * rares) grounds validity in the catalog: a fraction whose total is not a
 * printed set total cannot be real.
 */
export function interpretCollectorNumberRead(text, { knownTotals = null } = {}) {
  const isValidFraction = fraction => {
    const [number, total] = fraction.split("/").map(Number);
    if (!(number > 0) || !(total > 0)) return false;
    if (knownTotals) {
      const maxNumber = knownTotals.get(total);
      return maxNumber != null && number <= maxNumber;
    }
    return number <= 250 && total > number && total <= 250;
  };
  const raw = String(text ?? "").trim();
  const explicit = [...new Set([...raw.matchAll(/(\d{1,3})\s*[\/|]\s*(\d{1,3})/g)]
    .map(match => Number(match[1]) + "/" + Number(match[2])))];
  if (explicit.length) {
    return explicit.length === 1 && isValidFraction(explicit[0])
      ? { fraction: explicit[0], kind: "explicit" }
      : null;
  }
  if (!/^\d{3,7}$/.test(raw)) {
    // Longer footer crops also contain copyright text ("© 1999 Wizards.
    // 71130 @"). Interpret every isolated digit run; the read only counts
    // when exactly one run yields exactly one valid fraction. Requires the
    // catalog totals so years like 1999 cannot pass as fractions.
    if (!knownTotals) return null;
    const runs = [...new Set(raw.match(/(?<![\d©])\d{3,7}(?!\d)/g) ?? [])].filter(run => !/^(19|20)\d\d$/.test(run));
    const fractions = new Map();
    for (const run of runs) {
      const result = interpretCollectorNumberRead(run, { knownTotals });
      if (result) fractions.set(result.fraction, result.kind);
    }
    if (fractions.size !== 1) return null;
    const [[fraction, kind]] = [...fractions.entries()];
    return { fraction, kind: kind + "-in-text" };
  }
  const hypotheses = new Map();
  for (let i = 1; i < raw.length; i++) {
    const fraction = Number(raw.slice(0, i)) + "/" + Number(raw.slice(i));
    if (raw.slice(0, i).length <= 3 && raw.slice(i).length <= 3 && isValidFraction(fraction)) {
      hypotheses.set(fraction, "slash-dropped");
    }
  }
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] !== "1") continue;
    const left = raw.slice(0, i), right = raw.slice(i + 1);
    if (left.length > 3 || right.length > 3) continue;
    const fraction = Number(left) + "/" + Number(right);
    if (isValidFraction(fraction) && !hypotheses.has(fraction)) hypotheses.set(fraction, "slash-read-as-one");
  }
  // Six or more digits cannot be one fraction without a misread slash; the
  // slash may come out as any digit ("505102", "500102", "294102" on real
  // photos). Try each inner position; uniqueness is still required.
  if (raw.length >= 6) {
    for (let i = 1; i < raw.length - 1; i++) {
      const left = raw.slice(0, i), right = raw.slice(i + 1);
      if (left.length > 3 || right.length > 3) continue;
      const fraction = Number(left) + "/" + Number(right);
      if (isValidFraction(fraction) && !hypotheses.has(fraction)) hypotheses.set(fraction, "slash-misread");
    }
  }
  if (hypotheses.size !== 1) return null;
  const [[fraction, kind]] = [...hypotheses.entries()];
  return { fraction, kind };
}

export function selectCollectorNumberRead(reads, options = {}) {
  // Each crop gets one vote. Multiple distinct patterns inside one crop are
  // ambiguous and must not inflate that crop's influence.
  const votes = reads.map(read => interpretCollectorNumberRead(read.text, options)?.fraction ?? null);

  const counts = new Map();
  votes.forEach((vote, index) => {
    if (!vote) return;
    const entry = counts.get(vote) || { count: 0, supporters: [] };
    entry.count++;
    entry.supporters.push(reads[index]);
    counts.set(vote, entry);
  });
  // A crop whose total came out garbled ("87/ 32") still read the number in
  // front of the slash. When exactly one valid fraction was read, such a
  // crop with the same number supports it (real Pokédex photo: "87/102" +
  // "87/ 32"). It never creates a fraction on its own.
  if (counts.size === 1) {
    const [[only, entry]] = [...counts.entries()];
    const numerator = only.split("/")[0];
    votes.forEach((vote, index) => {
      if (vote) return;
      const partial = [...String(reads[index].text ?? "").matchAll(/(\d{1,3})\s*[\/|]\s*\d{1,3}/g)].map(match => String(Number(match[1])));
      if (partial.length === 1 && partial[0] === numerator) { entry.count++; entry.supporters.push(reads[index]); entry.partial = (entry.partial ?? 0) + 1; }
    });
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
  const winner = ranked[0];
  const hasIndependentConsensus = winner?.[1].count >= 2;
  const clearWinner = ranked.length === 1 ||
    (ranked.length > 1 && winner[1].count > ranked[1][1].count);
  const voteSummary = ranked.map(([fraction, entry]) => ({ fraction, count: entry.count }));

  if (hasIndependentConsensus && clearWinner) {
    const confidenceValues = winner[1].supporters
      .map(read => read.confidence)
      .filter(value => Number.isFinite(value) && value > 0);
    const allMeasuredZero = winner[1].supporters.every(read =>
      Number.isFinite(read.confidence) && read.confidence === 0
    );
    // Tiny footer numerals can receive a zero Tesseract confidence despite
    // repeated exact reads. Permit that only with three independent crop
    // votes; two zero-confidence reads remain insufficient.
    const zeroConfidenceConsensus = allMeasuredZero && winner[1].count >= 3;
    // With a character whitelist Tesseract's LSTM engine reports confidence
    // 0 for every read (measured: 26/40 correct whitelisted footer reads, all
    // at confidence 0). When the caller validates against catalog totals,
    // agreement between independent crops is the evidence, not confidence.
    const accepted = confidenceValues.length > 0 || zeroConfidenceConsensus || Boolean(options.knownTotals);
    return {
      text: accepted ? winner[0] : reads.map(read => read.text).filter(Boolean).join("\n"),
      confidence: confidenceValues.length
        ? Math.max(...confidenceValues)
        : (accepted ? 0 : null),
      agreement: winner[1].count,
      votes: voteSummary,
      dissent: ranked.slice(1).reduce((sum, [, entry]) => sum + entry.count, 0)
    };
  }
  // One clear read and nothing else that parses: accept it only when its
  // set total is a real catalog total and Tesseract was reasonably sure
  // (real photo: Pokédex "87/102" read once at confidence 56, other crops
  // were noise). Fusion still needs a second independent signal (name or
  // artwork) before it confirms a card, so one read alone confirms nothing.
  if (ranked.length === 1 && winner[1].count === 1 && options.knownTotals) {
    const read = winner[1].supporters[0];
    const total = Number(winner[0].split("/")[1]);
    const knownTotal = typeof options.knownTotals.has === "function" ? options.knownTotals.has(total) : false;
    const numerator = winner[0].split("/")[0];
    const contradicting = reads.some(other => [...String(other.text ?? "").matchAll(/(\d{1,3})\s*[\/|]\s*\d{1,3}/g)].some(match => String(Number(match[1])) !== numerator));
    if (knownTotal && !contradicting && Number.isFinite(read.confidence) && read.confidence >= 50) {
      return { text: winner[0], confidence: read.confidence, agreement: 1, votes: voteSummary, dissent: 0, singleRead: true };
    }
  }
  return {
    text: reads.map(read => read.text).filter(Boolean).join("\n"),
    confidence: null,
    votes: voteSummary,
    dissent: 0
  };
}

/**
 * OCR on a perspective-corrected card canvas.
 * Japanese early-era cards often have no printed collector number; an empty
 * number result is therefore valid and must not hard-exclude candidates.
 */
export async function recognizeCardText(cardCanvas, language = "en", numberCanvas = cardCanvas, options = {}) {
  const { knownTotals = null, numberResult = null, nameIsSettled = null } = options;
  if (!cardCanvas || !cardCanvas.width || !cardCanvas.height) {
    throw new Error("Geen geldige, rechtgezette kaartafbeelding ontvangen.");
  }
  const nameWorker = await getWorker(language);
  // English vintage name sits below "Basic Pokémon". The old crop clipped
  // the bottom half of the name on Base Set cards, causing "Diglett" to fail.
  // Keep Japanese on its existing wider crop until Japanese fixtures validate
  // a tighter language-specific region.
  const nameAttempts = language === "ja"
    ? [{ bounds: [0.07, 0.055, 0.46, 0.115], mode: "7", scale: 4 }]
    : ENGLISH_NAME_PASSES;
  const namePasses = [];
  // Trainer cards print "TRAINER" where a Pokémon name would be; their name
  // sits on the line below. Once a pass reads TRAINER, read that line instead.
  const attempts = [...nameAttempts];
  let trainerLayout = false;
  for (let index = 0; index < attempts.length; index++) {
    const attempt = attempts[index];
    const nameCrop = cropRegion(cardCanvas, attempt.bounds, attempt.scale, { contrast: attempt.contrast });
    try {
      const params = { tessedit_pageseg_mode: attempt.mode, preserve_interword_spaces: "0", tessedit_char_whitelist: "" };
      namePasses.push(await recognize(nameWorker, nameCrop, params, "Pokémonnaam herkennen (" + (index + 1) + ")"));
    } catch (error) {
      namePasses.push({ text: "", confidence: null, error: error.message });
    } finally {
      nameCrop.width = 0;
      nameCrop.height = 0;
    }
    if (language !== "ja" && !trainerLayout && /TRA[I1L|]N|RAINE|AINER/i.test(namePasses[namePasses.length - 1]?.text ?? "")) {
      trainerLayout = true;
      attempts.splice(index + 1, attempts.length, ...TRAINER_NAME_PASSES);
      namePasses.length = 0; // banner reads are not names
      continue;
    }
    // Early stop: two passes already agree on a catalog name.
    if (nameIsSettled && namePasses.length >= 2 && nameIsSettled(namePasses)) break;
  }
  // No Pokémon name found (and no TRAINER read): the banner may have been
  // clipped, so also try the trainer name line before giving up.
  if (language !== "ja" && !trainerLayout && nameIsSettled && !nameIsSettled(namePasses)) {
    for (const attempt of TRAINER_NAME_PASSES) {
      const nameCrop = cropRegion(cardCanvas, attempt.bounds, attempt.scale, { contrast: attempt.contrast });
      try {
        namePasses.push(await recognize(nameWorker, nameCrop, { tessedit_pageseg_mode: attempt.mode, preserve_interword_spaces: "0", tessedit_char_whitelist: "" }, "Trainernaam herkennen"));
      } catch (error) {
        namePasses.push({ text: "", confidence: null, error: error.message });
      } finally { nameCrop.width = 0; nameCrop.height = 0; }
      if (nameIsSettled(namePasses)) break;
    }
  }
  const name = language === "ja"
    ? (namePasses[0] ?? { text: "", confidence: null })
    : selectNameRead(namePasses);

  // Printed number is absent on many Japanese vintage cards, and is a weak
  // signal when present. OCR failure must not cancel name-based retrieval.
  // Base Set numbers are tiny and sit close to the lower/right card edge.
  // A single crop is brittle, so read overlapping regions with different
  // page-segmentation modes and accept only an unambiguous fraction.
  let number = { text: "", confidence: null, passes: [] };
  if (numberResult) {
    // The footer number is language-independent and always read with the
    // English model; reuse the first language's reads instead of repeating
    // all footer passes (halves OCR time in automatic language mode).
    number = { ...numberResult, passes: numberResult.passes ?? [], reused: true };
  } else try {
    const numberWorker = await getWorker("en");
    const attempts = NUMBER_PASSES;
    for (const [index, attempt] of attempts.entries()) {
      const numberCrop = cropRegion(numberCanvas, attempt.bounds, attempt.scale ?? 5, { contrast: attempt.contrast, ink: attempt.ink });
      try {
        const read = await recognize(numberWorker, numberCrop, {
          tessedit_char_whitelist: attempt.whitelist ? "0123456789/|" : "",
          tessedit_pageseg_mode: attempt.mode,
          preserve_interword_spaces: "0"
        }, "Kaartnummer herkennen (" + (index + 1) + ")");
        number.passes.push(read);
      } catch (error) {
        number.passes.push({ text: "", confidence: null, error: error.message });
      } finally {
        numberCrop.width = 0;
        numberCrop.height = 0;
      }
      // Early stop once two crops agree on a catalog-valid fraction.
      if (knownTotals && number.passes.length >= 2 &&
          selectCollectorNumberRead(number.passes, { knownTotals }).confidence != null) break;
    }

    number = { ...selectCollectorNumberRead(number.passes, { knownTotals }), passes: number.passes };
  } catch (error) {
    number = { ...number, text: number.passes.map(read => read.text).filter(Boolean).join("\n"), error: error.message };
  }

  return {
    language,
    nameText: name.text,
    nameConfidence: name.confidence,
    namePasses,
    numberText: number.text,
    numberConfidence: number.confidence,
    numberPasses: number.passes,
    numberSingleRead: Boolean(number.singleRead),
    numberVotes: number.votes ?? [],
    numberDissent: number.dissent ?? 0,
    numberError: number.error ?? null
  };
}

/** Starts the OCR worker ahead of time (scanner screen opened). */
export async function warmUpOcr(language = "en") {
  await getWorker(language);
}

export async function terminateOcrWorkers() {
  const current = [...workers.values()];
  workers.clear();
  await Promise.all(current.map(worker => worker.terminate().catch(() => undefined)));
}
