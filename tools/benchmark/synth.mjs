// Deterministic photo-condition simulator for scanner benchmarks.
// Pure JS on RGBA images ({width, height, data}). These are SYNTHETIC
// degradations of real card scans; they approximate, but do not replace,
// real iPhone photographs.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cloneImage(image) {
  return { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
}

function homography(src, dst) {
  // Solves dst = H * src for 4 point pairs (8x8 linear system).
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let col = 0; col < 8; col++) {
    let pivot = col;
    for (let row = col + 1; row < 8; row++) if (Math.abs(A[row][col]) > Math.abs(A[pivot][col])) pivot = row;
    [A[col], A[pivot]] = [A[pivot], A[col]]; [b[col], b[pivot]] = [b[pivot], b[col]];
    for (let row = 0; row < 8; row++) {
      if (row === col) continue;
      const factor = A[row][col] / A[col][col];
      for (let k = col; k < 8; k++) A[row][k] -= factor * A[col][k];
      b[row] -= factor * b[col];
    }
  }
  const h = b.map((value, i) => value / A[i][i]);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function sampleBilinear(image, x, y, out, o) {
  const { width, height, data } = image;
  x = Math.max(0, Math.min(width - 1.001, x)); y = Math.max(0, Math.min(height - 1.001, y));
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  for (let c = 0; c < 4; c++) {
    const p00 = data[(y0 * width + x0) * 4 + c], p10 = data[(y0 * width + x0 + 1) * 4 + c];
    const p01 = data[((y0 + 1) * width + x0) * 4 + c], p11 = data[((y0 + 1) * width + x0 + 1) * 4 + c];
    out[o + c] = (p00 * (1 - fx) + p10 * fx) * (1 - fy) + (p01 * (1 - fx) + p11 * fx) * fy;
  }
}

/**
 * Residual perspective error after card detection: the rectified card's
 * corners are off by up to `amount` of the card size (detector jitter, a
 * curved card, the quad snapping to a sleeve edge).
 */
export function residualPerspective(image, amount, random) {
  const { width: w, height: h } = image;
  const jitter = () => (random() * 2 - 1) * amount;
  const dstCorners = [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]];
  const srcCorners = dstCorners.map(([x, y]) => [x + jitter() * w, y + jitter() * h]);
  const H = homography(dstCorners, srcCorners); // output pixel -> source pixel
  const out = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = H[6] * x + H[7] * y + 1;
      sampleBilinear(image, (H[0] * x + H[1] * y + H[2]) / d, (H[3] * x + H[4] * y + H[5]) / d, out.data, (y * w + x) * 4);
    }
  }
  return out;
}

export function lighting(image, { gain = 1, gamma = 1, tint = [1, 1, 1] }) {
  const out = cloneImage(image), d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    for (let c = 0; c < 3; c++) d[i + c] = 255 * Math.pow(Math.min(1, d[i + c] / 255 * gain * tint[c]), gamma);
  }
  return out;
}

/** Uneven illumination: a linear brightness ramp across the card. */
export function gradientLight(image, strength, random) {
  const out = cloneImage(image), d = out.data;
  const angle = random() * Math.PI * 2, cx = Math.cos(angle), cy = Math.sin(angle);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const t = ((x / image.width - 0.5) * cx + (y / image.height - 0.5) * cy);
      const factor = 1 + strength * t * 2;
      const o = (y * image.width + x) * 4;
      for (let c = 0; c < 3; c++) d[o + c] = d[o + c] * factor;
    }
  }
  return out;
}

export function boxBlur(image, radius) {
  if (radius < 1) return cloneImage(image);
  const { width: w, height: h } = image;
  const pass = (src, horizontal) => {
    const out = new Uint8ClampedArray(src.length);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, n = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = horizontal ? Math.max(0, Math.min(w - 1, x + k)) : x;
          const yy = horizontal ? y : Math.max(0, Math.min(h - 1, y + k));
          const p = (yy * w + xx) * 4;
          r += src[p]; g += src[p + 1]; b += src[p + 2]; n++;
        }
        const o = (y * w + x) * 4;
        out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
      }
    }
    return out;
  };
  return { width: w, height: h, data: pass(pass(image.data, true), false) };
}

export function noise(image, sigma, random) {
  const out = cloneImage(image), d = out.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (random() + random() + random() - 1.5) * 2 * sigma;
    d[i] += n; d[i + 1] += n; d[i + 2] += n;
  }
  return out;
}

/**
 * Penny sleeve: low-contrast haze, slight blue-grey cast and a diagonal
 * specular glare band, plus the card sitting a little inside the detected
 * quadrilateral (detector locked onto the sleeve edge).
 */
export function sleeve(image, random, { glare = 0.55, inset = 0.03 } = {}) {
  const { width: w, height: h } = image;
  const out = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  const ix = inset * w, iy = inset * h * 0.8;
  const angle = 0.5 + random() * 0.8, offset = (random() - 0.5) * 0.6, band = 0.06 + random() * 0.06;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const sx = (x - ix) / (w - 2 * ix) * (w - 1), sy = (y - iy) / (h - 2 * iy) * (h - 1);
      if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) {
        out.data[o] = 205; out.data[o + 1] = 210; out.data[o + 2] = 218; out.data[o + 3] = 255;
      } else {
        sampleBilinear(image, sx, sy, out.data, o);
      }
      // haze + cast
      out.data[o] = out.data[o] * 0.88 + 22;
      out.data[o + 1] = out.data[o + 1] * 0.88 + 24;
      out.data[o + 2] = out.data[o + 2] * 0.88 + 30;
      // glare band
      const t = (x / w - 0.5) * Math.cos(angle) + (y / h - 0.5) * Math.sin(angle) - offset;
      const g = glare * Math.exp(-(t * t) / (2 * band * band));
      for (let c = 0; c < 3; c++) out.data[o + c] = out.data[o + c] * (1 - g) + 255 * g;
    }
  }
  return out;
}

/** Named benchmark conditions. Each returns a degraded copy. */
export const CONDITIONS = {
  clean: (image) => cloneImage(image),
  dim_warm: (image) => lighting(image, { gain: 0.62, gamma: 1.15, tint: [1.12, 1.0, 0.78] }),
  bright_cool: (image) => lighting(image, { gain: 1.25, gamma: 0.8, tint: [0.9, 1.0, 1.15] }),
  uneven_light: (image, random) => gradientLight(image, 0.35, random),
  angle_residual: (image, random) => residualPerspective(image, 0.025, random),
  sleeve_glare: (image, random) => sleeve(image, random),
  blur_noise: (image, random) => noise(boxBlur(image, Math.max(2, Math.round(image.width / 160))), 9, random),
  hard: (image, random) => noise(boxBlur(sleeve(residualPerspective(lighting(image, { gain: 0.75, gamma: 1.1, tint: [1.08, 1, 0.85] }), 0.02, random), random, { glare: 0.4 }), Math.max(1, Math.round(image.width / 250))), 7, random)
};

/**
 * Places a card scan into a larger "photo": textured background, perspective
 * (tilted phone), optional sleeve margin and glare. Returns the photo and the
 * card corners. Used by the browser end-to-end benchmark so that OpenCV card
 * detection and perspective correction are exercised for real.
 */
export function placeOnBackground(card, random, {
  width = 1500, height = 2000, tilt = 0.08, coverage = 0.62,
  background = "grey", withSleeve = false, glare = 0
} = {}) {
  const out = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const bg = {
    grey: [176, 178, 182], white: [232, 232, 228], dark: [48, 50, 56], wood: [150, 104, 62]
  }[background] ?? [176, 178, 182];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const grain = background === "wood" ? 18 * Math.sin(y / 9 + Math.sin(x / 60) * 3) : 0;
      const shade = 1 - 0.18 * ((x / width - 0.3) ** 2 + (y / height - 0.4) ** 2);
      const n = (random() - 0.5) * 10;
      out.data[o] = (bg[0] + grain) * shade + n; out.data[o + 1] = (bg[1] + grain * 0.7) * shade + n;
      out.data[o + 2] = (bg[2] + grain * 0.4) * shade + n; out.data[o + 3] = 255;
    }
  }
  const cardH = height * coverage, cardW = cardH * 0.716;
  const cx = width / 2 + (random() - 0.5) * width * 0.1, cy = height / 2 + (random() - 0.5) * height * 0.08;
  const j = () => (random() * 2 - 1) * tilt;
  const quad = [
    [cx - cardW / 2 + j() * cardW, cy - cardH / 2 + j() * cardH],
    [cx + cardW / 2 + j() * cardW, cy - cardH / 2 + j() * cardH],
    [cx + cardW / 2 + j() * cardW, cy + cardH / 2 + j() * cardH],
    [cx - cardW / 2 + j() * cardW, cy + cardH / 2 + j() * cardH]
  ];
  const sleeveMargin = withSleeve ? 0.045 : 0;
  // Map photo pixels -> card pixels (inverse homography over the outer quad).
  const outer = quad;
  const H = homography(outer, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  const minX = Math.max(0, Math.floor(Math.min(...outer.map(p => p[0])))), maxX = Math.min(width - 1, Math.ceil(Math.max(...outer.map(p => p[0]))));
  const minY = Math.max(0, Math.floor(Math.min(...outer.map(p => p[1])))), maxY = Math.min(height - 1, Math.ceil(Math.max(...outer.map(p => p[1]))));
  const pixel = new Float32Array(4);
  const angle = 0.6 + random() * 0.6, offset = (random() - 0.5) * 0.5;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const d = H[6] * x + H[7] * y + 1;
      const u = (H[0] * x + H[1] * y + H[2]) / d, v = (H[3] * x + H[4] * y + H[5]) / d;
      if (u < 0 || v < 0 || u > 1 || v > 1) continue;
      const o = (y * width + x) * 4;
      const cu = (u - sleeveMargin) / (1 - 2 * sleeveMargin), cv = (v - sleeveMargin * 0.75) / (1 - 1.5 * sleeveMargin);
      if (cu < 0 || cv < 0 || cu > 1 || cv > 1) {
        // empty sleeve border: background seen through slightly hazy plastic
        for (let c = 0; c < 3; c++) out.data[o + c] = out.data[o + c] * 0.85 + 34;
        continue;
      }
      sampleBilinear(card, cu * (card.width - 1), cv * (card.height - 1), pixel, 0);
      for (let c = 0; c < 3; c++) {
        let value = pixel[c];
        if (withSleeve) value = value * 0.9 + 20;
        if (glare) {
          const t = (u - 0.5) * Math.cos(angle) + (v - 0.5) * Math.sin(angle) - offset;
          const g = glare * Math.exp(-(t * t) / (2 * 0.07 * 0.07));
          value = value * (1 - g) + 255 * g;
        }
        out.data[o + c] = value;
      }
    }
  }
  return { image: out, quad };
}
