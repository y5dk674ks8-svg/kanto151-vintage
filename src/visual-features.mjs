/**
 * Deterministic, DOM-free visual card descriptors.
 *
 * The same code runs in the browser main thread, in a Web Worker and in Node
 * (tests and the offline reference-index builder). Input is any ImageData-like
 * object: { width, height, data: RGBA bytes }. All resampling is done here
 * with exact box averaging, so a reference image and a perspective-corrected
 * photo of the same card are reduced identically regardless of the browser's
 * drawImage smoothing implementation.
 *
 * Descriptors (all computed on a card that fills the whole input):
 *  - art      24x16 grey thumbnail of the illustration window, zero-mean / unit-var
 *  - hog      4x4 cells x 8 orientations gradient histogram of the illustration
 *  - color    12x8 illumination-invariant chroma (2 channels) of the illustration
 *  - full     16x22 grey thumbnail of the whole card face (layout / holo / text box)
 *  - hash     64-bit DCT perceptual hash of the illustration
 *
 * A similarity is a ranking signal, never a probability. Reprints with
 * identical artwork (Base Set vs Base Set 2) are NOT separable by these
 * descriptors; the catalog's artGroup field and the collector number decide.
 */

export const DESCRIPTOR_VERSION = 1;

// Fractions of the card face. WotC-era and Japanese 1996–2002 cards keep the
// illustration window in roughly the same place; the inset avoids the frame.
export const LAYOUT = Object.freeze({
  art: [0.11, 0.12, 0.89, 0.45],
  full: [0.035, 0.03, 0.965, 0.97]
});

const ART_W = 24, ART_H = 16;
const COLOR_W = 12, COLOR_H = 8;
const FULL_W = 16, FULL_H = 22;
const HOG_W = 64, HOG_H = 44, HOG_CELLS = 4, HOG_BINS = 8;
const QUANT = 32; // int8 scale for unit-variance values

/** Exact box-average resample of a fractional region into an RGB float grid. */
export function resampleRegion(image, [left, top, right, bottom], outW, outH, gains = [1, 1, 1]) {
  const { width, height, data } = image;
  const x0 = left * width, y0 = top * height;
  const bw = (right - left) * width / outW, bh = (bottom - top) * height / outH;
  const out = new Float32Array(outW * outH * 3);
  for (let j = 0; j < outH; j++) {
    const ys = Math.max(0, Math.min(height - 1, Math.floor(y0 + j * bh)));
    const ye = Math.max(ys + 1, Math.min(height, Math.floor(y0 + (j + 1) * bh)));
    for (let i = 0; i < outW; i++) {
      const xs = Math.max(0, Math.min(width - 1, Math.floor(x0 + i * bw)));
      const xe = Math.max(xs + 1, Math.min(width, Math.floor(x0 + (i + 1) * bw)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = ys; y < ye; y++) {
        let p = (y * width + xs) * 4;
        for (let x = xs; x < xe; x++, p += 4) {
          r += data[p]; g += data[p + 1]; b += data[p + 2]; n++;
        }
      }
      const o = (j * outW + i) * 3;
      out[o] = Math.min(255, r / n * gains[0]);
      out[o + 1] = Math.min(255, g / n * gains[1]);
      out[o + 2] = Math.min(255, b / n * gains[2]);
    }
  }
  return out;
}

function toGray(rgb) {
  const gray = new Float32Array(rgb.length / 3);
  for (let i = 0; i < gray.length; i++) gray[i] = 0.299 * rgb[i * 3] + 0.587 * rgb[i * 3 + 1] + 0.114 * rgb[i * 3 + 2];
  return gray;
}

/** Zero-mean / unit-variance, clipped at ±2.5σ so a glare blob cannot dominate. */
function standardize(values) {
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  let variance = 0;
  for (const v of values) variance += (v - mean) ** 2;
  const std = Math.sqrt(variance / values.length) || 1;
  const out = new Int8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const z = Math.max(-2.5, Math.min(2.5, (values[i] - mean) / std));
    out[i] = Math.round(z * QUANT);
  }
  return out;
}

/** Grey-world white balance computed over the full card face. */
function whiteBalanceGains(image) {
  const sample = resampleRegion(image, LAYOUT.full, 16, 22);
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < sample.length; i += 3) { r += sample[i]; g += sample[i + 1]; b += sample[i + 2]; }
  const grey = (r + g + b) / 3;
  return [grey / Math.max(1, r), grey / Math.max(1, g), grey / Math.max(1, b)];
}

function chroma(rgb) {
  const n = rgb.length / 3, c1 = new Float32Array(n), c2 = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2], s = r + g + b + 30;
    c1[i] = (r - g) / s;
    c2[i] = (r + g - 2 * b) / s;
  }
  const out = new Int8Array(n * 2);
  // Fixed scale (not standardized): absolute hue matters, e.g. Charmander
  // orange vs Squirtle blue on otherwise similar layouts.
  for (let i = 0; i < n; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round(c1[i] * 160)));
    out[n + i] = Math.max(-127, Math.min(127, Math.round(c2[i] * 160)));
  }
  return out;
}

function hog(gray, w, h) {
  const hist = new Float32Array(HOG_CELLS * HOG_CELLS * HOG_BINS);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = gray[y * w + x + 1] - gray[y * w + x - 1];
      const gy = gray[(y + 1) * w + x] - gray[(y - 1) * w + x];
      const magnitude = Math.hypot(gx, gy);
      if (!magnitude) continue;
      let angle = Math.atan2(gy, gx);
      if (angle < 0) angle += Math.PI; // unsigned orientation
      const bin = Math.min(HOG_BINS - 1, Math.floor(angle / Math.PI * HOG_BINS));
      const cx = Math.min(HOG_CELLS - 1, Math.floor(x / w * HOG_CELLS));
      const cy = Math.min(HOG_CELLS - 1, Math.floor(y / h * HOG_CELLS));
      hist[(cy * HOG_CELLS + cx) * HOG_BINS + bin] += magnitude;
    }
  }
  // Per-cell L2 normalisation (lighting / contrast invariance), then clip.
  const out = new Uint8Array(hist.length);
  for (let c = 0; c < HOG_CELLS * HOG_CELLS; c++) {
    let norm = 0;
    for (let b = 0; b < HOG_BINS; b++) norm += hist[c * HOG_BINS + b] ** 2;
    norm = Math.sqrt(norm) || 1;
    for (let b = 0; b < HOG_BINS; b++) out[c * HOG_BINS + b] = Math.round(Math.min(1, hist[c * HOG_BINS + b] / norm) * 255);
  }
  return out;
}

const DCT_SIZE = 32, DCT_LOW = 8;
const COSINES = Array.from({ length: DCT_LOW }, (_, u) =>
  Float64Array.from({ length: DCT_SIZE }, (_, x) => Math.cos((2 * x + 1) * u * Math.PI / (2 * DCT_SIZE))));

function perceptualHash(gray32) {
  const horizontal = new Float64Array(DCT_SIZE * DCT_LOW);
  for (let y = 0; y < DCT_SIZE; y++) {
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      for (let x = 0; x < DCT_SIZE; x++) sum += gray32[y * DCT_SIZE + x] * COSINES[u][x];
      horizontal[y * DCT_LOW + u] = sum;
    }
  }
  const coefficients = new Float64Array(DCT_LOW * DCT_LOW);
  for (let v = 0; v < DCT_LOW; v++) {
    for (let u = 0; u < DCT_LOW; u++) {
      let sum = 0;
      for (let y = 0; y < DCT_SIZE; y++) sum += horizontal[y * DCT_LOW + u] * COSINES[v][y];
      coefficients[v * DCT_LOW + u] = sum;
    }
  }
  const ac = Array.from(coefficients.slice(1));
  const median = ac.slice().sort((a, b) => a - b)[Math.floor(ac.length / 2)];
  let hex = "";
  for (let nibble = 0; nibble < 16; nibble++) {
    let value = 0;
    for (let bit = 0; bit < 4; bit++) {
      const index = nibble * 4 + bit;
      // 63 AC coefficients; the 64th bit is fixed at 0.
      if (index < 63 && ac[index] > median) value |= 1 << bit;
    }
    hex += value.toString(16);
  }
  return hex;
}

/** Translates/scales a fractional region inside the card frame. */
function adjust([l, t, r, b], frame) {
  const fw = frame[2] - frame[0], fh = frame[3] - frame[1];
  return [frame[0] + l * fw, frame[1] + t * fh, frame[0] + r * fw, frame[1] + b * fh];
}

/**
 * Computes the descriptor of one card face. `frame` selects where the card
 * sits inside the image (default: the image is exactly the card).
 */
export function computeCardDescriptor(image, frame = [0, 0, 1, 1]) {
  if (!image?.width || !image?.height || !image?.data) throw new Error("Ongeldige afbeelding voor visuele kenmerken.");
  const gains = whiteBalanceGains(image);
  const artBox = adjust(LAYOUT.art, frame);
  const artGray = toGray(resampleRegion(image, artBox, ART_W, ART_H, gains));
  const hogGray = toGray(resampleRegion(image, artBox, HOG_W, HOG_H, gains));
  const hashGray = toGray(resampleRegion(image, artBox, DCT_SIZE, DCT_SIZE, gains));
  const colorRgb = resampleRegion(image, artBox, COLOR_W, COLOR_H, gains);
  const fullGray = toGray(resampleRegion(image, adjust(LAYOUT.full, frame), FULL_W, FULL_H, gains));
  return {
    art: standardize(artGray),
    hog: hog(hogGray, HOG_W, HOG_H),
    color: chroma(colorRgb),
    full: standardize(fullGray),
    hash: perceptualHash(hashGray)
  };
}

/**
 * Query-side framing hypotheses. The detector's quadrilateral can be a few
 * percent off, and a sleeve or top-loader adds a margin; the reference side is
 * always a clean scan, so only the query is searched over frames.
 */
export const QUERY_FRAMES = Object.freeze([
  [0, 0, 1, 1],
  [0.02, 0.015, 0.98, 0.985],
  [0.04, 0.03, 0.96, 0.97],
  [-0.015, -0.01, 1.015, 1.01],
  [0.015, 0, 1.015, 1],
  [-0.015, 0, 0.985, 1],
  [0, 0.012, 1, 1.012],
  [0, -0.012, 1, 0.988]
]);

export function computeQueryDescriptors(image, frames = QUERY_FRAMES) {
  return frames.map(frame => computeCardDescriptor(image, frame));
}

function ncc(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

function colorSimilarity(a, b) {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
  return Math.exp(-(diff / a.length) / 14);
}

function hamming(left, right) {
  let count = 0;
  for (let i = 0; i < left.length; i++) {
    let x = parseInt(left[i], 16) ^ parseInt(right[i], 16);
    while (x) { count += x & 1; x >>= 1; }
  }
  return count;
}

export const SIMILARITY_WEIGHTS = Object.freeze({ art: 0.34, hog: 0.22, color: 0.16, full: 0.18, hash: 0.10 });

/** Component-wise similarity; `score` is in [0, 1] (higher = more similar). */
export function compareDescriptors(query, reference, weights = SIMILARITY_WEIGHTS) {
  const components = {
    art: (ncc(query.art, reference.art) + 1) / 2,
    hog: ncc(query.hog, reference.hog),
    color: colorSimilarity(query.color, reference.color),
    full: (ncc(query.full, reference.full) + 1) / 2,
    hash: 1 - hamming(query.hash, reference.hash) / 64
  };
  let score = 0;
  for (const key of Object.keys(weights)) score += weights[key] * components[key];
  return { score, components };
}

/** Best similarity over all query framing hypotheses. */
export function compareQueryToReference(queries, reference, weights) {
  let best = null;
  for (let index = 0; index < queries.length; index++) {
    const result = compareDescriptors(queries[index], reference, weights);
    if (!best || result.score > best.score) best = { ...result, frameIndex: index };
  }
  return best;
}

// ---- compact serialisation for the offline reference index --------------

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(text) {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(text, "base64"));
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function serializeDescriptor(descriptor) {
  return {
    art: bytesToBase64(new Uint8Array(descriptor.art.buffer, descriptor.art.byteOffset, descriptor.art.byteLength)),
    hog: bytesToBase64(descriptor.hog),
    color: bytesToBase64(new Uint8Array(descriptor.color.buffer, descriptor.color.byteOffset, descriptor.color.byteLength)),
    full: bytesToBase64(new Uint8Array(descriptor.full.buffer, descriptor.full.byteOffset, descriptor.full.byteLength)),
    hash: descriptor.hash
  };
}

export function deserializeDescriptor(serialized) {
  const asInt8 = text => { const bytes = base64ToBytes(text); return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength); };
  return {
    art: asInt8(serialized.art),
    hog: base64ToBytes(serialized.hog),
    color: asInt8(serialized.color),
    full: asInt8(serialized.full),
    hash: serialized.hash
  };
}
