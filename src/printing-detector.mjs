/**
 * Printing / edition evidence from a perspective-corrected card face.
 * DOM-free: input is ImageData-like { width, height, data } of the whole card.
 *
 *  - 1st Edition stamp: a solid black disc with a white "1" and "EDITION"
 *    text, left of the info bar under the illustration on Base Set, Jungle,
 *    Fossil, Team Rocket, Gym and Neo cards (same place on all of them).
 *  - Shadowless is NOT detected automatically: a drop-shadow measurement
 *    could not be validated (type-background textures are as dark as the
 *    shadow and no labelled Unlimited-shadowless photos were available).
 *    A 1st Edition Base Set card is shadowless by definition.
 *
 * Every result carries a confidence; callers must treat a negative result as
 * "not seen", never as proof of the opposite, and the user confirms.
 */

// Sets that were printed with a 1st Edition stamp (WotC era).
export const FIRST_EDITION_SETS = new Set(["base1", "base2", "base3", "base5", "gym1", "gym2", "neo1", "neo2", "neo3", "neo4"]);

// Search window for the stamp (fractions of the card face). Measured on scans
// of all stamped sets and on a real photo: centre x≈0.04, y≈0.55–0.58.
const STAMP_REGION = [0.0, 0.47, 0.15, 0.66];

function luminance(data, i) {
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
}

// Mean appearance of the stamp (20x20, standardised luminance x40), averaged
// over 68 Base Set 1st Edition scans by tools/build-stamp-template (see
// docs/SCANNER-REBUILD.md). Dark disc with a light "1" in the centre.
const STAMP_TEMPLATE = Int8Array.from([-3, -30, 10, 47, 30, -28, -17, 39, 42, 1, 9, 42, 27, -27, -9, 43, 35, -13, -35, 14, 45, -1, -27, 28, 44, 12, 7, 39, 43, 28, 26, 38, 35, 12, 27, 43, 13, -34, 2, 39, 20, 34, -24, 19, 51, 46, 32, 12, -4, -21, -30, -19, 0, 21, 41, 46, 7, -39, 1, 3, -28, -4, -14, 32, 47, 20, -17, -44, -53, -52, -40, -36, -47, -37, -2, 33, 26, -19, -32, -29, -13, -35, 8, 42, 11, -32, -51, -46, -30, -5, 26, 17, -37, -51, -44, -19, 23, 29, 6, 18, 35, 16, 40, 20, -33, -49, -45, -1, 36, 43, 48, 29, -34, -49, -48, -47, -15, 36, 42, 35, 29, 45, 35, -20, -49, -47, -41, 1, 30, 41, 43, 26, -34, -50, -47, -48, -44, -2, 36, -4, -13, 38, 12, -43, -50, -48, -47, -44, -23, 33, 45, 26, -35, -52, -49, -47, -49, -32, 24, 6, -18, 38, -4, -47, -50, -50, -47, -51, -32, 34, 46, 25, -36, -52, -51, -48, -47, -43, 14, 40, -10, 36, -20, -49, -49, -50, -48, -50, -31, 32, 45, 24, -36, -53, -51, -48, -45, -48, 0, 29, 18, 32, -26, -50, -48, -49, -48, -50, -31, 32, 44, 23, -37, -52, -50, -46, -44, -49, -4, 30, 40, 36, -15, -48, -48, -49, -49, -50, -30, 33, 44, 23, -37, -52, -50, -46, -44, -45, 7, 43, 43, 42, 1, -45, -49, -50, -49, -50, -31, 33, 45, 24, -38, -52, -50, -47, -47, -38, 18, 46, 44, 44, 18, -36, -52, -49, -50, -51, -29, 33, 44, 24, -37, -54, -49, -46, -48, -23, 32, 46, 43, 44, 37, -5, -46, -51, -47, -20, 14, 42, 44, 38, 7, -27, -47, -48, -34, 15, 44, 47, 44, 43, 44, 27, -19, -48, -46, 6, 41, 36, 34, 39, 38, -6, -49, -42, 1, 43, 47, 47, 44, 43, 44, 42, 23, -13, -44, -37, -25, -26, -25, -24, -25, -41, -35, 0, 35, 47, 46, 47, 44, 43, 43, 44, 46, 34, -1, -33, -47, -53, -56, -52, -45, -26, 15, 42, 47, 45, 46, 47, 44, 43, 43, 44, 44, 44, 39, 27, 15, 3, -2, 8, 19, 32, 43, 46, 45, 46, 46, 46, 44, 44, 44, 44, 43, 43, 44, 45, 45, 45, 44, 46, 46, 45, 44, 44, 45, 46, 46, 44]);
const TEMPLATE_N = 20;
const TEMPLATE_SPAN = 1.24; // template covers 1.24 x the disc diameter
// Disc diameter as a fraction of card width: median 0.034 (0.030–0.056).
const STAMP_SCALES = [0.026, 0.03, 0.034, 0.039, 0.045, 0.052];
export const STAMP_THRESHOLD = 0.62;

function standardisedTemplate() {
  const t = Float64Array.from(STAMP_TEMPLATE);
  const mean = t.reduce((a, b) => a + b, 0) / t.length;
  let norm = 0;
  for (let i = 0; i < t.length; i++) { t[i] -= mean; norm += t[i] * t[i]; }
  norm = Math.sqrt(norm);
  for (let i = 0; i < t.length; i++) t[i] /= norm;
  return t;
}
const TEMPLATE = standardisedTemplate();

/** Box-averaged luminance grid of a region, cell size in pixels (fractional). */
function luminanceGrid(image, x0, y0, cols, rows, cell) {
  const { width, height, data } = image;
  const grid = new Float32Array(cols * rows);
  for (let j = 0; j < rows; j++) {
    const ys = Math.max(0, Math.floor(y0 + j * cell)), ye = Math.min(height, Math.max(ys + 1, Math.floor(y0 + (j + 1) * cell)));
    for (let i = 0; i < cols; i++) {
      const xs = Math.max(0, Math.floor(x0 + i * cell)), xe = Math.min(width, Math.max(xs + 1, Math.floor(x0 + (i + 1) * cell)));
      let sum = 0, n = 0;
      for (let y = ys; y < ye; y++) for (let x = xs; x < xe; x++) { sum += luminance(data, (y * width + x) * 4); n++; }
      grid[j * cols + i] = n ? sum / n : 0;
    }
  }
  return grid;
}

/**
 * Looks for the 1st Edition stamp by normalised cross-correlation with the
 * measured stamp template over several scales and half-cell offsets.
 * Returns { found, confidence (correlation), box: [x0,y0,x1,y1] | null, reason }.
 */
export function detectFirstEditionStamp(image) {
  const { width, height } = image;
  const rx0 = STAMP_REGION[0] * width, ry0 = STAMP_REGION[1] * height;
  const rw = (STAMP_REGION[2] - STAMP_REGION[0]) * width, rh = (STAMP_REGION[3] - STAMP_REGION[1]) * height;
  let best = { score: -1 };
  for (const diameter of STAMP_SCALES) {
    const cell = diameter * width * TEMPLATE_SPAN / TEMPLATE_N;
    for (const [ox, oy] of [[0, 0], [0.5, 0], [0, 0.5], [0.5, 0.5]]) {
      const cols = Math.floor(rw / cell - ox), rows = Math.floor(rh / cell - oy);
      if (cols < TEMPLATE_N || rows < TEMPLATE_N) continue;
      const gx = rx0 + ox * cell, gy = ry0 + oy * cell;
      const grid = luminanceGrid(image, gx, gy, cols, rows, cell);
      for (let wy = 0; wy + TEMPLATE_N <= rows; wy++) {
        for (let wx = 0; wx + TEMPLATE_N <= cols; wx++) {
          let sum = 0, sumSq = 0, dot = 0;
          for (let j = 0; j < TEMPLATE_N; j++) {
            const row = (wy + j) * cols + wx, trow = j * TEMPLATE_N;
            for (let i = 0; i < TEMPLATE_N; i++) {
              const v = grid[row + i];
              sum += v; sumSq += v * v; dot += v * TEMPLATE[trow + i];
            }
          }
          const n = TEMPLATE_N * TEMPLATE_N;
          const variance = sumSq - sum * sum / n;
          if (variance < n * 25) continue; // flat area (std < 5 levels)
          // Template is zero-mean, so dot / ||window - mean|| is the NCC.
          const score = dot / Math.sqrt(variance);
          if (score > best.score) best = { score, x: gx + wx * cell, y: gy + wy * cell, size: TEMPLATE_N * cell };
        }
      }
    }
  }
  if (best.score < 0) return { found: false, confidence: 0, box: null, reason: "Geen stempelvorm gevonden" };
  const found = best.score >= STAMP_THRESHOLD;
  return {
    found,
    confidence: Math.max(0, best.score),
    box: [best.x / width, best.y / height, (best.x + best.size) / width, (best.y + best.size) / height],
    reason: found ? "1st Edition-stempel herkend" : "Geen 1st Edition-stempel herkend"
  };
}

/**
 * Combines the evidence for one catalog record into a printing suggestion.
 * Returns { printingId|null, edition, shadowless, confidence, evidence[] }.
 */
// TCGdex "other" tags that mark error/misprint variants of a printing.
export const MISPRINTS = new Set(["missing-expansion-symbol", "aoki-error", "no-holo-error", "energy-symbol-error",
  "missing-hp", "shifted-energy-cost", "d-ink-dot-error", "evolution-box-error"]);

export function suggestPrinting(record, image, { copyright2000 = null } = {}) {
  const setId = record?.set?.setId;
  const printings = record?.printings ?? [];
  const evidence = [];
  if (!image || !printings.length || !FIRST_EDITION_SETS.has(setId)) {
    // No stamp check for this set: still prefer the one regular printing
    // (not reverse holo, not a special/misprint variant) when unique.
    const regular = printings.filter(p => p.variant?.finish !== "reverse" && !p.variant?.other);
    return { printingId: regular.length === 1 ? regular[0].printingId : null, candidates: printings.map(p => p.printingId), firstEdition: null, stamp: null, evidence };
  }
  const stamp = detectFirstEditionStamp(image);
  // Between "found" and clearly absent the result stays undecided.
  const firstEdition = stamp.found ? true : stamp.confidence < STAMP_THRESHOLD - 0.1 ? false : null;
  evidence.push(firstEdition === true ? "1st Edition-stempel herkend"
    : firstEdition === false ? "Geen 1st Edition-stempel gezien" : "1st Edition-stempel onzeker");
  const isFirst = printing => printing.variant?.edition === "1st Edition" ||
    (printing.sourceDetailedVariants?.stamp ?? []).some(value => /1st[ -]?edition/i.test(value));
  const candidates = firstEdition === null ? printings
    : printings.filter(printing => isFirst(printing) === firstEdition);
  // Rare misprints (no set symbol, Aoki error, ...) are not visually checked
  // yet: when exactly one standard printing remains, preselect that one and
  // leave the misprint as an explicit user choice.
  // Copyright line read from the footer: "©1999-2000" marks the later run.
  let pool = candidates;
  if (copyright2000 !== null) {
    const matching = pool.filter(p => (p.variant?.other === "1999-2000-copyright") === copyright2000);
    if (matching.length) { pool = matching; evidence.push(copyright2000 ? "©1999-2000 gelezen" : "©1999 gelezen"); }
  }
  const standard = pool.filter(printing => !MISPRINTS.has(printing.variant?.other) && printing.variant?.other !== "1999-2000-copyright" || copyright2000 === true && printing.variant?.other === "1999-2000-copyright");
  // Prefer the regular finish over reverse-holo variants.
  const regular = standard.filter(printing => printing.variant?.finish !== "reverse");
  const preferred = pool.length === 1 ? pool[0] : regular.length === 1 ? regular[0] : standard.length === 1 ? standard[0] : null;
  return {
    printingId: preferred ? preferred.printingId : null,
    misprintAlternatives: preferred && candidates.length > 1 ? candidates.filter(p => p !== preferred).map(p => p.printingId) : [],
    candidates: candidates.map(printing => printing.printingId),
    firstEdition,
    stamp: { confidence: Math.round(stamp.confidence * 100) / 100, box: stamp.box },
    evidence
  };
}
