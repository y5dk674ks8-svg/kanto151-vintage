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
// Gym symbols are printed lighter (often "unknown" in the presence check), so
// they take part only once a template decisively identified a symbol.
export const IDENTIFY_SETS = new Set([...SYMBOL_SETS, "gym1", "gym2"]);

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
  if (!symbol) return false;
  // "Unknown" from dirt or wear: few dark pixels and nothing in the area
  // that looks like any set symbol (no blob, or best template < 0.35;
  // measured: worn Base Set Pokédex 0.025/no blob, Potion 0.024/0.29; real
  // symbols that came out "unknown" scored 0.8-0.98). Treat as absent.
  if (symbol.state === "unknown") {
    const looksAbsent = symbol.darkFraction != null && symbol.darkFraction < 0.04 && (!symbol.identity || symbol.identity.score < 0.35);
    if (!looksAbsent) return false;
    symbol = { ...symbol, state: "absent" };
  }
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
      if (others.length === 1 && SYMBOL_SETS.has(others[0].record.set?.setId) && others[0].support.some(signal => signal === "visual" || signal === "name")) {
        others[0].score += weight; others[0].support.push("symbol"); others[0].evidence?.push("Setsymbool gezien; deze afbeelding bestaat buiten Base Set alleen in deze set"); changed = true;
      }
    }
  }
  return changed;
}

// ---- Which symbol: template match (catalog/trainer-symbols.json, built by
// tools/build-symbol-templates.py with the SAME preprocessing as below).
// Measured on real photos: Team Rocket 0.99, Base Set 2 0.99/0.98, Fossil
// 1st Edition 0.97 (runner-up <= 0.43); a worn Fossil photo 0.40 (no
// decision). A set counts only at >= 0.85 with a margin of >= 0.3.
export const MATCH_MIN = 0.85;
export const MATCH_MARGIN = 0.3;

function boxResize(values, h, w, n) {
  const out = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const y0 = Math.floor(i * h / n), y1 = Math.max(y0 + 1, Math.ceil((i + 1) * h / n));
    for (let j = 0; j < n; j++) {
      const x0 = Math.floor(j * w / n), x1 = Math.max(x0 + 1, Math.ceil((j + 1) * w / n));
      let sum = 0, count = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += values[y * w + x]; count++; }
      out[i * n + j] = sum / count;
    }
  }
  return out;
}

/** Normalised 24x24 symbol patch of a 744x1039 card, or null (largest blob). */
export function extractSymbol(img, region = [0.68, 0.87, 0.85, 0.94], n = 24) {
  return extractSymbolCandidates(img, region, n, true)[0] ?? null;
}

/**
 * All symbol-like blobs in the region as normalised patches (largest first).
 * A blob touching the region edge is skipped: it is cut off, or the text box
 * frame / text above.
 */
export function extractSymbolCandidates(img, region = [0.68, 0.87, 0.85, 0.94], n = 24, largestOnly = false) {
  const { width: W, height: H, data } = img;
  const rx0 = Math.floor(W * region[0]), rx1 = Math.floor(W * region[1]);
  const ry0 = Math.floor(H * region[2]), ry1 = Math.floor(H * region[3]);
  const w = rx1 - rx0, h = ry1 - ry0;
  const v = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((ry0 + y) * W + rx0 + x) * 4;
    v[y * w + x] = Math.max(data[i], data[i + 1], data[i + 2]);
  }
  const sorted = Float64Array.from(v).sort();
  const ref = sorted.length % 2 ? sorted[sorted.length >> 1] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const d = new Uint8Array(w * h);
  for (let k = 0; k < v.length; k++) d[k] = v[k] < ref * 0.6 ? 1 : 0;
  const dd = Uint8Array.from(d);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!d[y * w + x]) continue;
    for (let s = 1; s <= 3; s++) {
      if (y + s < h) dd[(y + s) * w + x] = 1; if (y - s >= 0) dd[(y - s) * w + x] = 1;
      if (x + s < w) dd[y * w + x + s] = 1; if (x - s >= 0) dd[y * w + x - s] = 1;
    }
  }
  const seen = new Uint8Array(w * h);
  const blobs = [];
  for (let start = 0; start < w * h; start++) {
    if (!dd[start] || seen[start]) continue;
    const queue = [start]; seen[start] = 1;
    let y0 = h, y1 = 0, x0 = w, x1 = 0;
    for (let q = 0; q < queue.length; q++) {
      const p = queue[q], py = (p / w) | 0, px = p % w;
      if (py < y0) y0 = py; if (py > y1) y1 = py; if (px < x0) x0 = px; if (px > x1) x1 = px;
      for (const [ny, nx] of [[py + 1, px], [py - 1, px], [py, px + 1], [py, px - 1]]) {
        if (ny < 0 || ny >= h || nx < 0 || nx >= w) continue;
        const k = ny * w + nx;
        if (dd[k] && !seen[k]) { seen[k] = 1; queue.push(k); }
      }
    }
    y1++; x1++;
    if (y1 >= h - 1 || y0 <= 1 || x1 - x0 > w * 0.8) continue;
    let area = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) area += d[y * w + x];
    if (area < 25) continue;
    blobs.push({ area, y0, y1, x0, x1 });
  }
  blobs.sort((a, b) => b.area - a.area);
  return (largestOnly ? blobs.slice(0, 1) : blobs.slice(0, 6)).map(best => toPatch(best)).filter(Boolean);
  function toPatch(best) {
  const bw = best.x1 - best.x0, bh = best.y1 - best.y0;
  const crop = new Float64Array(bw * bh);
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    crop[y * bw + x] = Math.min(1, Math.max(0, (ref - v[(best.y0 + y) * w + best.x0 + x]) / ref));
  }
  const t = boxResize(crop, bh, bw, n);
  const mean = t.reduce((a, b) => a + b, 0) / t.length;
  let norm = 0;
  for (let k = 0; k < t.length; k++) { t[k] -= mean; norm += t[k] * t[k]; }
  norm = Math.sqrt(norm);
  if (!norm) return null;
  for (let k = 0; k < t.length; k++) t[k] /= norm;
  return t;
  }
}

/** Best-matching set symbol, or null when not decisive. */
// Wider than the template region: a slightly shifted perspective correction
// put real symbols partly outside it (Jungle Poké Ball, worn Base Set 2
// Energy Retrieval). Every blob is matched; the best match counts.
export const SEARCH_REGION = Object.freeze([0.62, 0.93, 0.80, 0.955]);

export function identifySymbol(img, templates) {
  if (!templates?.templates) return null;
  const patches = extractSymbolCandidates(img, SEARCH_REGION, templates.size);
  if (!patches.length) return null;
  const scoreOf = patch => Object.entries(templates.templates).map(([setId, t]) => {
    let dot = 0, norm = 0;
    for (let k = 0; k < patch.length; k++) { const v = t.values[k] / templates.scale; dot += patch[k] * v; norm += v * v; }
    return { setId, score: dot / Math.sqrt(norm || 1) };
  }).sort((a, b) => b.score - a.score);
  const scores = patches.map(scoreOf).sort((a, b) => b[0].score - a[0].score)[0];
  const [top, second] = scores;
  const decisive = top.score >= MATCH_MIN && top.score - (second?.score ?? 0) >= MATCH_MARGIN;
  return { setId: decisive ? top.setId : null, score: Math.round(top.score * 100) / 100, runnerUp: second ? { setId: second.setId, score: Math.round(second.score * 100) / 100 } : null };
}

/** A decisively identified symbol supports that set and contradicts the others. */
export function applySymbolIdentity(fused, identity, weight = 2) {
  if (!identity?.setId) return false;
  let changed = false;
  for (const candidate of fused) {
    const record = candidate.record;
    if (record.cardIdentity?.category !== "Trainer" || !IDENTIFY_SETS.has(record.set?.setId) || String(record.recordId).startsWith("ja:")) continue;
    if (record.set.setId === identity.setId) { candidate.score += weight; candidate.support.push("symbol"); candidate.evidence?.push("Setsymbool herkend"); }
    else { candidate.score -= weight; candidate.contradict.push("symbol"); candidate.evidence?.push("Setsymbool hoort bij een andere set"); }
    changed = true;
  }
  return changed;
}

// ---- Pokémon cards: set symbol right of the length/weight strip.
// Reprints share artwork and background, so a small grayscale patch of that
// area differs exactly by the symbol. Compared with per-record reference
// patches (catalog/visual/symbol-patches-en.json, tools/build-symbol-patches.py)
// for groups without a Base Set card. Real photos: 6/6 correct, margin
// 0.10-0.24; decision only at score >= 0.8 with margin >= 0.08.
export const PATCH_MIN = 0.8;
export const PATCH_MARGIN = 0.08;

export function symbolPatch(img, region, pw, ph, dx = 0, dy = 0) {
  const { width: W, height: H, data } = img;
  const x0 = Math.floor(W * (region[0] + dx)), x1 = Math.floor(W * (region[1] + dx));
  const y0 = Math.floor(H * (region[2] + dy)), y1 = Math.floor(H * (region[3] + dy));
  const w = x1 - x0, h = y1 - y0;
  if (x0 < 0 || y0 < 0 || x1 > W || y1 > H || w < pw || h < ph) return null;
  const g = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((y0 + y) * W + x0 + x) * 4;
    g[y * w + x] = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
  }
  const out = new Float64Array(pw * ph);
  for (let i = 0; i < ph; i++) {
    const ya = Math.floor(i * h / ph), yb = Math.max(ya + 1, Math.ceil((i + 1) * h / ph));
    for (let j = 0; j < pw; j++) {
      const xa = Math.floor(j * w / pw), xb = Math.max(xa + 1, Math.ceil((j + 1) * w / pw));
      let s = 0, n = 0;
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) { s += g[y * w + x]; n++; }
      out[i * pw + j] = s / n;
    }
  }
  const mean = out.reduce((a, b) => a + b, 0) / out.length;
  let norm = 0;
  for (let k = 0; k < out.length; k++) { out[k] -= mean; norm += out[k] * out[k]; }
  norm = Math.sqrt(norm);
  if (!norm) return null;
  for (let k = 0; k < out.length; k++) out[k] /= norm;
  return out;
}

/** Best NCC of the scan against one reference patch, over small shifts. */
function patchScore(img, data, ref) {
  let best = -1;
  const step = 0.006;
  for (let sx = -2; sx <= 2; sx++) for (let sy = -2; sy <= 2; sy++) {
    const p = symbolPatch(img, data.region, data.width, data.height, sx * step, sy * step);
    if (!p) continue;
    let dot = 0, rn = 0;
    for (let k = 0; k < p.length; k++) { const v = ref[k] / data.scale; dot += p[k] * v; rn += v * v; }
    best = Math.max(best, dot / Math.sqrt(rn || 1));
  }
  return best;
}

/**
 * Among Pokémon candidates that share the top candidate's artwork, pick the
 * printing whose symbol area matches the scan; supports it and contradicts
 * the others. Returns the scores, or null when not applicable.
 */
export function applyPokemonSymbol(fused, img, data, weight = 2) {
  const top = fused[0];
  if (!data?.patches || !top || top.record.cardIdentity?.category === "Trainer" || !top.artGroup) return null;
  const group = fused.filter(c => c.artGroup === top.artGroup && data.patches[c.record.recordId]);
  const sets = new Set(group.map(c => c.record.set?.setId));
  if (group.length < 2 || sets.size < 2) return null;
  const scores = group.map(c => ({ c, s: patchScore(img, data, data.patches[c.record.recordId]) })).sort((a, b) => b.s - a.s);
  const [first, second] = scores;
  const result = { scores: scores.map(x => ({ recordId: x.c.record.recordId, score: Math.round(x.s * 100) / 100 })), decided: null };
  if (first.s >= PATCH_MIN && first.s - second.s >= PATCH_MARGIN) {
    const winSet = first.c.record.set.setId;
    for (const { c } of scores) {
      if (c.record.set.setId === winSet) { c.score += weight; c.support.push("symbol"); c.evidence?.push("Setsymbool past bij deze set"); }
      else { c.score -= weight; c.contradict.push("symbol"); c.evidence?.push("Setsymbool past bij een andere set"); }
    }
    result.decided = first.c.record.recordId;
  }
  return result;
}
