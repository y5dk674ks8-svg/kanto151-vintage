/**
 * EXPERIMENTAL — NOT USED by the scanner. Measured 2026-11-29: 188/194
 * held-out scans correct, but only 4/17 real iPhone photos (all 8 Base Set
 * photos misread as Legendary Collection). Kept for a later attempt that
 * aligns the symbol to the info bar and uses photo-based templates.
 *
 * Set-symbol evidence for WotC reprints. Base Set prints NO set symbol;
 * Jungle (flower), Fossil (claw), Base Set 2 ("2" poké ball) and Legendary
 * Collection (medal) print one right of the info bar under the artwork.
 * Used only to separate cards that share artwork (Base Set vs Base Set 2 vs
 * Legendary Collection, Jungle/Fossil vs reprints). DOM-free.
 */
export const SYMBOL_REGION = [0.85, 0.495, 0.995, 0.615];
const GRID_W = 30, GRID_H = 26;

function grid(image, [l, t, r, b]) {
  const { width, height, data } = image;
  const out = new Float32Array(GRID_W * GRID_H);
  const cw = (r - l) * width / GRID_W, ch = (b - t) * height / GRID_H;
  for (let j = 0; j < GRID_H; j++) for (let i = 0; i < GRID_W; i++) {
    const xs = Math.max(0, Math.floor(l * width + i * cw)), xe = Math.min(width, Math.max(xs + 1, Math.floor(l * width + (i + 1) * cw)));
    const ys = Math.max(0, Math.floor(t * height + j * ch)), ye = Math.min(height, Math.max(ys + 1, Math.floor(t * height + (j + 1) * ch)));
    let s = 0, n = 0;
    for (let y = ys; y < ye; y++) for (let x = xs; x < xe; x++) {
      const p = (y * width + x) * 4;
      s += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]; n++;
    }
    out[j * GRID_W + i] = n ? s / n : 0;
  }
  return out;
}

/** "Ink" grid: how much darker than the local paper each cell is (0..1). */
export function symbolGrid(image, offset = [0, 0]) {
  const [dx, dy] = offset;
  const g = grid(image, [SYMBOL_REGION[0] + dx, SYMBOL_REGION[1] + dy, SYMBOL_REGION[2] + dx, SYMBOL_REGION[3] + dy]);
  const sorted = Array.from(g).sort((a, b) => a - b);
  const paper = sorted[Math.floor(sorted.length * 0.8)] || 1;
  return Float32Array.from(g, v => Math.max(0, Math.min(1, (paper - v) / paper)));
}

function ncc(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { const x = a[i] - ma, y = b[i] - mb; dot += x * y; na += x * x; nb += y * y; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const OFFSETS = [[0, 0], [-0.012, 0], [0.012, 0], [0, -0.012], [0, 0.012], [-0.012, -0.012], [0.012, 0.012], [0.012, -0.012], [-0.012, 0.012]];

/**
 * templates: { setId: Float32Array|number[] } (mean ink grids; "base1" = no symbol).
 * Returns { setId|null, score, margin, scores }.
 */
export function classifySetSymbol(image, templates, { candidates = Object.keys(templates) } = {}) {
  const queries = OFFSETS.map(offset => symbolGrid(image, offset));
  const scores = {};
  for (const setId of candidates) {
    const t = templates[setId];
    if (!t) continue;
    scores[setId] = Math.max(...queries.map(q => ncc(q, t)));
  }
  const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { setId: null, score: 0, margin: 0, scores };
  const [best, second] = ranked;
  return { setId: best[0], score: best[1], margin: best[1] - (second?.[1] ?? 0), scores };
}
