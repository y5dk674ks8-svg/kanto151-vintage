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

function cropRegion(source, [left, top, right, bottom], scale = 3) {
  const x = Math.max(0, Math.floor(source.width * left));
  const y = Math.max(0, Math.floor(source.height * top));
  const width = Math.max(1, Math.min(source.width - x, Math.ceil(source.width * (right - left))));
  const height = Math.max(1, Math.min(source.height - y, Math.ceil(source.height * (bottom - top))));
  const crop = document.createElement("canvas");
  crop.width = Math.max(1, width * scale);
  crop.height = Math.max(1, height * scale);
  const context = crop.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("OCR-uitsnede kon niet worden aangemaakt.");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, x, y, width, height, 0, 0, crop.width, crop.height);
  return crop;
}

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

export function selectCollectorNumberRead(reads) {
  const isValidFraction = fraction => {
    const [number, total] = fraction.split("/").map(Number);
    return number > 0 && number <= 250 && total > number && total <= 250;
  };

  // Each crop gets one vote. Multiple distinct patterns inside one crop are
  // ambiguous and must not inflate that crop's influence.
  const votes = reads.map(read => {
    const raw = String(read.text ?? "").trim();
    const explicit = [...new Set([...raw.matchAll(/(\d{1,3})\s*[\/|]\s*(\d{1,3})/g)]
      .map(match => match[1] + "/" + match[2]))];
    if (explicit.length) {
      return explicit.length === 1 && isValidFraction(explicit[0]) ? explicit[0] : null;
    }
    if (!/^\d{4,6}$/.test(raw)) return null;

    // Slash-less reads are repaired only when there is exactly one valid
    // vintage fraction split, e.g. 47102 -> 47/102.
    const splits = [];
    for (let i = 1; i < raw.length; i++) {
      const fraction = Number(raw.slice(0, i)) + "/" + Number(raw.slice(i));
      if (isValidFraction(fraction)) splits.push(fraction);
    }
    const unique = [...new Set(splits)];
    if (unique.length === 1) return unique[0];

    // On the tiny Base Set footer, Tesseract can read the printed slash as
    // "1", turning 47/102 into 471102. Only repair a six-digit read when
    // removing one character from an adjacent "11" pair produces exactly
    // one valid vintage fraction. Other digit-only strings remain ambiguous.
    if (raw.length === 6) {
      const slashConfusions = [];
      for (let i = 1; i < raw.length; i++) {
        if (raw[i] !== "1" || raw[i - 1] !== "1") continue;
        const shortened = raw.slice(0, i) + raw.slice(i + 1);
        for (let split = 1; split < shortened.length; split++) {
          const fraction = Number(shortened.slice(0, split)) + "/" + Number(shortened.slice(split));
          if (isValidFraction(fraction)) slashConfusions.push(fraction);
        }
      }
      const repaired = [...new Set(slashConfusions)];
      return repaired.length === 1 ? repaired[0] : null;
    }
    return null;
  });

  const counts = new Map();
  votes.forEach((vote, index) => {
    if (!vote) return;
    const entry = counts.get(vote) || { count: 0, supporters: [] };
    entry.count++;
    entry.supporters.push(reads[index]);
    counts.set(vote, entry);
  });
  const ranked = [...counts.entries()].sort((a, b) => b[1].count - a[1].count);
  const winner = ranked[0];
  const hasIndependentConsensus = winner?.[1].count >= 2;
  const clearWinner = ranked.length === 1 ||
    (ranked.length > 1 && winner[1].count > ranked[1][1].count);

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
    return {
      text: winner[0],
      confidence: confidenceValues.length
        ? Math.max(...confidenceValues)
        : (zeroConfidenceConsensus ? 0 : null)
    };
  }
  return {
    text: reads.map(read => read.text).filter(Boolean).join("\n"),
    confidence: null
  };
}

/**
 * OCR on a perspective-corrected card canvas.
 * Japanese early-era cards often have no printed collector number; an empty
 * number result is therefore valid and must not hard-exclude candidates.
 */
export async function recognizeCardText(cardCanvas, language = "en", numberCanvas = cardCanvas) {
  if (!cardCanvas || !cardCanvas.width || !cardCanvas.height) {
    throw new Error("Geen geldige, rechtgezette kaartafbeelding ontvangen.");
  }
  const nameWorker = await getWorker(language);
  // English vintage name sits below "Basic Pokémon". The old crop clipped
  // the bottom half of the name on Base Set cards, causing "Diglett" to fail.
  // Keep Japanese on its existing wider crop until Japanese fixtures validate
  // a tighter language-specific region.
  const nameBounds = language === "ja"
    ? [0.07, 0.055, 0.46, 0.115]
    : [0.035, 0.06, 0.34, 0.16];
  const nameAttempts = language === "ja"
    ? [{ mode: "7", scale: 4 }]
    : [{ mode: "6", scale: 4 }, { mode: "11", scale: 4 }];
  const namePasses = [];
  for (const [index, attempt] of nameAttempts.entries()) {
    const nameCrop = cropRegion(cardCanvas, nameBounds, attempt.scale);
    try {
      const params = language === "ja"
        ? { tessedit_pageseg_mode: attempt.mode, preserve_interword_spaces: "0" }
        : {
            tessedit_char_whitelist: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'- ",
            tessedit_pageseg_mode: attempt.mode,
            preserve_interword_spaces: "0"
          };
      namePasses.push(await recognize(nameWorker, nameCrop, params, "Pokémonnaam herkennen (" + (index + 1) + ")"));
    } catch (error) {
      namePasses.push({ text: "", confidence: null, error: error.message });
    } finally {
      nameCrop.width = 0;
      nameCrop.height = 0;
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
  try {
    const numberWorker = await getWorker("en");
    const attempts = [
      { bounds: [0.73, 0.925, 0.985, 0.998], mode: "7" },
      { bounds: [0.62, 0.90, 0.998, 0.998], mode: "6" },
      { bounds: [0.78, 0.90, 0.998, 0.985], mode: "7" },
      // Tight Base/Jungle/Fossil footer crop: avoids copyright text and
      // often preserves a five-digit number even when OCR drops the slash.
      { bounds: [0.84, 0.965, 0.998, 0.995], mode: "7" },
      // The footer number is tiny. This isolated crop excludes the copyright
      // line; two independent segmentation modes must agree before acceptance.
      { bounds: [0.82, 0.942, 0.94, 0.968], mode: "7", scale: 3 },
      { bounds: [0.82, 0.942, 0.94, 0.968], mode: "8", scale: 3 },
      // Slightly different overlapping footer crops: this photo's slash is
      // read as an extra "1" by some segmentation modes.
      { bounds: [0.78, 0.94, 0.98, 0.98], mode: "6", scale: 6 },
      { bounds: [0.78, 0.945, 0.96, 0.975], mode: "11", scale: 6 }
    ];
    for (const [index, attempt] of attempts.entries()) {
      const numberCrop = cropRegion(numberCanvas, attempt.bounds, attempt.scale ?? 5);
      try {
        const read = await recognize(numberWorker, numberCrop, {
          tessedit_char_whitelist: "0123456789/|",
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
    }

    number = { ...selectCollectorNumberRead(number.passes), passes: number.passes };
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
    numberError: number.error ?? null
  };
}

export async function terminateOcrWorkers() {
  const current = [...workers.values()];
  workers.clear();
  await Promise.all(current.map(worker => worker.terminate().catch(() => undefined)));
}
