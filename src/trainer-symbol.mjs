// Set symbol on Base-era Trainer cards.
//
// Trainer cards print their set symbol in the lower right of the text box
// (Base Set 2, Fossil, Team Rocket, Legendary Collection). Base Set prints
// none there. Base Set and its reprints share artwork and name, so when the
// footer number is unreadable this is the only thing that tells them apart.
//
// Measured on the perspective-corrected card (dark-pixel fraction in the
// region below): Base Set trainers on 9 real photos and 2 reference scans
// 0.000-0.003; with a symbol 0.083-0.142 (Base Set 2, Fossil 1st Edition,
// Team Rocket). A worn Base Set card with dirt reached 0.025, one Fossil
// photo 0.028: everything between the two thresholds stays "unknown".
export const SYMBOL_REGION = Object.freeze({ x0: 0.74, x1: 0.86, y0: 0.855, y1: 0.93 });
export const ABSENT_MAX = 0.008;
export const PRESENT_MIN = 0.06;
// Base-era sets whose trainers share artwork with Base Set.
export const SYMBOL_SETS = new Set(["base1", "base2", "base3", "base4", "base5", "lc"]);

export function measureTrainerSymbol(img) {
  const { width: W, height: H, data } = img;
  const x0 = Math.round(W * SYMBOL_REGION.x0), x1 = Math.round(W * SYMBOL_REGION.x1);
  const y0 = Math.round(H * SYMBOL_REGION.y0), y1 = Math.round(H * SYMBOL_REGION.y1);
  const values = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * W + x) * 4;
    values.push(Math.max(data[i], data[i + 1], data[i + 2]));
  }
  if (!values.length) return { darkFraction: null, state: "unknown" };
  const sorted = [...values].sort((a, b) => a - b);
  const reference = sorted[sorted.length >> 1];
  const dark = values.filter(v => v < reference * 0.6).length / values.length;
  const state = dark <= ABSENT_MAX ? "absent" : dark >= PRESENT_MIN ? "present" : "unknown";
  return { darkFraction: Math.round(dark * 1000) / 1000, state };
}

/**
 * Adjusts fused trainer candidates in place. "absent" supports Base Set and
 * contradicts its reprints; "present" only contradicts Base Set (the symbol
 * shape itself is not identified).
 */
export function applyTrainerSymbol(fused, symbol, weight = 2) {
  if (!symbol || symbol.state === "unknown") return false;
  let changed = false;
  for (const candidate of fused) {
    const record = candidate.record;
    if (record.cardIdentity?.category !== "Trainer" || !SYMBOL_SETS.has(record.set?.setId)) continue;
    const isBase = record.set.setId === "base1";
    if (symbol.state === "absent") {
      if (isBase) { candidate.score += weight; candidate.support.push("symbol"); candidate.evidence?.push("Geen setsymbool in het tekstvak (Base Set)"); }
      else { candidate.score -= weight; candidate.contradict.push("symbol"); candidate.evidence?.push("Geen setsymbool gezien; deze set heeft er wel een"); }
      changed = true;
    } else if (isBase) {
      candidate.score -= weight; candidate.contradict.push("symbol"); candidate.evidence?.push("Setsymbool gezien; Base Set heeft er geen"); changed = true;
    }
  }
  // Symbol present and the artwork exists in exactly one set besides Base
  // Set (e.g. Switch: Base Set 95 / Base Set 2 123): that printing is
  // determined, so the symbol supports it.
  if (symbol.state === "present") {
    const baseArt = new Set(fused.filter(c => c.record.set?.setId === "base1" && c.record.cardIdentity?.category === "Trainer" && c.artGroup).map(c => c.artGroup));
    for (const group of baseArt) {
      const others = fused.filter(c => c.artGroup === group && c.record.set?.setId !== "base1" && c.record.language !== "ja" && !String(c.record.recordId).startsWith("ja:"));
      if (others.length === 1 && SYMBOL_SETS.has(others[0].record.set?.setId)) {
        others[0].score += weight; others[0].support.push("symbol"); others[0].evidence?.push("Setsymbool gezien; deze afbeelding bestaat buiten Base Set alleen in deze set"); changed = true;
      }
    }
  }
  return changed;
}
