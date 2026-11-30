// Condition hints from a perspective-corrected card front (744x1039 canvas).
//
// What a phone photo can show, and what this module measures:
// - Centering: width of the yellow border on each side (left/right, top/bottom).
// - Edge and corner wear: white specks right at the card edge that are NOT
//   also present a little further inside (so glare, which covers both, is
//   not counted as wear).
// What it cannot see (and never claims): surface scratches, dents, creases,
// holo scratches, print lines. The result is a suggestion with reasons; the
// user always decides.
//
// Input: { width, height, data } RGBA (ImageData or equivalent).

const CORNER_RADIUS = 0.051; // of card width (3.2 mm of 63 mm)

function hsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return { h, s: max ? d / max : 0, v: max / 255 };
}

const isYellow = (r, g, b) => { const c = hsv(r, g, b); return c.h >= 30 && c.h <= 72 && c.s >= 0.28 && c.v >= 0.38; };
const isWhite = (r, g, b) => { const c = hsv(r, g, b); return c.s < 0.16 && c.v > 0.72; };

const median = values => { if (!values.length) return null; const s = [...values].sort((a, b) => a - b); return s[s.length >> 1]; };

// Width of the yellow border measured from one side, along many scanlines.
function borderWidths(img, side) {
  const { width: W, height: H, data } = img;
  const horizontal = side === "left" || side === "right";
  const length = horizontal ? H : W, depth = horizontal ? W : H;
  const maxDepth = Math.round(depth * 0.14);
  const widths = [];
  for (let t = Math.round(length * 0.2); t < length * 0.8; t += 3) {
    let firstYellow = -1, end = -1, miss = 0;
    for (let k = 0; k < maxDepth; k++) {
      const x = horizontal ? (side === "left" ? k : W - 1 - k) : t;
      const y = horizontal ? t : (side === "top" ? k : H - 1 - k);
      const i = (y * W + x) * 4;
      const yellow = isYellow(data[i], data[i + 1], data[i + 2]);
      if (firstYellow < 0) { if (yellow) firstYellow = k; else if (k > maxDepth * 0.4) break; continue; }
      if (yellow) { miss = 0; end = k; } else if (++miss >= 4) break;
    }
    if (firstYellow >= 0 && end > firstYellow + 4) widths.push(end + 1);
  }
  return widths;
}

export function measureCentering(img) {
  const sides = {};
  for (const side of ["left", "right", "top", "bottom"]) {
    const w = borderWidths(img, side);
    const m = median(w);
    // spread: how consistent the scanlines are (a tilted or mis-detected card is not)
    const spread = m ? median(w.map(v => Math.abs(v - m))) / m : 1;
    sides[side] = { width: m, samples: w.length, spread };
  }
  const ok = Object.values(sides).every(s => s.width && s.samples >= 20 && s.spread < 0.18);
  if (!ok) return { reliable: false, sides };
  const lr = sides.left.width / (sides.left.width + sides.right.width);
  const tb = sides.top.width / (sides.top.width + sides.bottom.width);
  const worst = Math.max(Math.abs(lr - 0.5), Math.abs(tb - 0.5)) + 0.5; // e.g. 0.62 -> 62/38
  return {
    reliable: true, sides,
    leftRight: [Math.round(lr * 100), 100 - Math.round(lr * 100)],
    topBottom: [Math.round(tb * 100), 100 - Math.round(tb * 100)],
    worstRatio: Math.round(worst * 100)
  };
}

// Fraction of edge segments with white at the very edge but not slightly inside.
export function measureWear(img) {
  const { width: W, height: H, data } = img;
  const r = Math.round(W * CORNER_RADIUS);
  const px = (x, y) => { const i = (Math.min(H - 1, Math.max(0, y)) * W + Math.min(W - 1, Math.max(0, x))) * 4; return [data[i], data[i + 1], data[i + 2]]; };
  // "Pale" relative to this card's own border colour: aged borders and warm
  // light make whitening look pale yellow rather than pure white.
  const refs = {};
  const sample = (x, y) => hsv(...px(x, y));
  const refFor = pts => { const c = pts.map(([x, y]) => sample(x, y)).filter(c => c.h >= 30 && c.h <= 72); return c.length > pts.length * 0.5 ? { s: median(c.map(v => v.s)), v: median(c.map(v => v.v)) } : null; };
  const ys = [], xs = [];
  for (let t = 0.2; t < 0.8; t += 0.02) { ys.push(Math.round(H * t)); xs.push(Math.round(W * t)); }
  refs.left = refFor(ys.map(y => [20, y])); refs.right = refFor(ys.map(y => [W - 21, y]));
  refs.top = refFor(xs.map(x => [x, 20])); refs.bottom = refFor(xs.map(x => [x, H - 21]));
  let currentRef = null;
  const white = (x, y) => { if (!currentRef) return false; const c = sample(x, y); return c.s < currentRef.s * 0.5 && c.v > currentRef.v * 0.92; };
  const OUT = [2, 7], IN = [16, 22];
  const edgeHits = { left: 0, right: 0, top: 0, bottom: 0 }, edgeTotal = { left: 0, right: 0, top: 0, bottom: 0 };
  const scan = (side, t) => {
    currentRef = refs[side];
    const at = d => side === "left" ? [d, t] : side === "right" ? [W - 1 - d, t] : side === "top" ? [t, d] : [t, H - 1 - d];
    let outW = 0, inW = 0;
    for (let d = OUT[0]; d <= OUT[1]; d++) if (white(...at(d))) outW++;
    for (let d = IN[0]; d <= IN[1]; d++) if (white(...at(d))) inW++;
    edgeTotal[side]++;
    if (outW >= 2 && inW === 0) edgeHits[side]++;
  };
  for (let y = r + 6; y < H - r - 6; y += 2) { scan("left", y); scan("right", y); }
  for (let x = r + 6; x < W - r - 6; x += 2) { scan("top", x); scan("bottom", x); }
  const edges = Object.fromEntries(Object.keys(edgeHits).map(s => [s, edgeHits[s] / edgeTotal[s]]));

  // Corners: sample along the rounded edge, a few pixels inside the arc.
  const corners = {};
  const centers = { topLeft: [r, r, -1, -1], topRight: [W - 1 - r, r, 1, -1], bottomLeft: [r, H - 1 - r, -1, 1], bottomRight: [W - 1 - r, H - 1 - r, 1, 1] };
  for (const [name, [cx, cy, sx, sy]] of Object.entries(centers)) {
    currentRef = refs[sy < 0 ? "top" : "bottom"];
    let hits = 0, total = 0;
    for (let a = 0.08; a < Math.PI / 2 - 0.08; a += 0.04) {
      const dx = Math.cos(a) * sx, dy = Math.sin(a) * sy;
      let outW = 0, inW = 0;
      for (let d = r - OUT[1]; d <= r - OUT[0]; d++) if (white(Math.round(cx + dx * d), Math.round(cy + dy * d))) outW++;
      for (let d = r - IN[1]; d <= r - IN[0]; d++) if (white(Math.round(cx + dx * d), Math.round(cy + dy * d))) inW++;
      total++;
      if (outW >= 2 && inW === 0) hits++;
    }
    corners[name] = hits / total;
  }
  // Glare check: white in the inner band all along means a reflection, not wear.
  let glare = 0, glareTotal = 0;
  for (let y = r; y < H - r; y += 6) for (const x of [IN[1] + 6, W - 1 - IN[1] - 6]) { glareTotal++; if (isWhite(...px(x, y))) glare++; }
  const missingRef = Object.values(refs).some(v => !v);
  return { edges, corners, glare: glare / glareTotal, missingRef };
}

const EDGE_NAMES = { left: "linkerrand", right: "rechterrand", top: "bovenrand", bottom: "onderrand" };
const CORNER_NAMES = { topLeft: "linksboven", topRight: "rechtsboven", bottomLeft: "linksonder", bottomRight: "rechtsonder" };

// Thresholds: an edge counts as worn when >= 8 % of its segments show white
// right at the edge; heavily worn from 25 %. A corner counts from 40 % (single-corner glare reached 36 % on real photos).
export function estimateCondition(img, { detectionMethod } = {}) {
  const centering = measureCentering(img);
  const wear = measureWear(img);
  const reasons = [], limits = ["Krassen, deukjes en vouwen kan de scanner niet zien: controleer die zelf."];
  // Only a detection on the card's OUTER edge gives true border widths.
  const outerEdge = !detectionMethod || detectionMethod === "yellow-border-hsv" || detectionMethod === "multi-pass-contour-ratio-validated";
  let penalty = 0, measured = 0;

  if (centering.reliable && outerEdge) {
    measured++;
    const w = centering.worstRatio;
    reasons.push("Centrering " + centering.leftRight.join("/") + " (links/rechts), " + centering.topBottom.join("/") + " (boven/onder).");
    if (w > 80) penalty += 2; else if (w > 70) penalty += 1;
  } else {
    limits.push("Centrering niet betrouwbaar te meten (kaartrand niet scherp gevonden of foto scheef).");
  }

  if (wear.missingRef) {
    limits.push("Randkleur niet goed te meten; slijtage niet beoordeeld.");
  } else if (wear.glare > 0.25) {
    limits.push("Te veel lichtreflectie op de rand om slijtage te beoordelen.");
  } else if (outerEdge) {
    measured++;
    const wornEdges = Object.entries(wear.edges).filter(([, v]) => v >= 0.08);
    const heavyEdges = wornEdges.filter(([, v]) => v >= 0.25);
    const wornCorners = Object.entries(wear.corners).filter(([, v]) => v >= 0.4);
    if (wornEdges.length) reasons.push("Wit zichtbaar op " + wornEdges.map(([s]) => EDGE_NAMES[s]).join(", ") + ".");
    if (wornCorners.length) reasons.push("Witte hoek" + (wornCorners.length > 1 ? "en" : "") + ": " + wornCorners.map(([s]) => CORNER_NAMES[s]).join(", ") + ".");
    if (!wornEdges.length && !wornCorners.length) reasons.push("Geen witte randen of hoeken gezien.");
    const wearScore = wornEdges.length + heavyEdges.length + wornCorners.length;
    penalty += wearScore >= 6 ? 4 : wearScore >= 4 ? 3 : wearScore >= 2 ? 2 : wearScore >= 1 ? 1 : 0;
  } else {
    limits.push("Randen niet te beoordelen: de buitenrand van de kaart is niet goed gevonden.");
  }

  if (!measured) return { suggestion: null, reasons, limits, centering, wear };
  // Nothing found is NOT evidence of Near Mint: worn vintage cards often
  // show no measurable flaw on a phone photo (real Pokédex 87/102: clearly
  // played, yet centering 61/39 and no white edges detectable). Only flaws
  // the scanner can see lead to a suggestion; otherwise the user decides.
  if (penalty === 0) {
    limits.unshift("Geen gebreken gezien aan centrering en randen, maar dat bewijst geen Near Mint: vlekjes, witte plekjes en slijtage zijn op een foto vaak niet te zien. Kies de conditie zelf.");
    return { suggestion: null, reasons, limits, centering, wear };
  }
  const scale = ["Near Mint", "Excellent", "Good", "Light Played", "Played", "Poor"];
  const suggestion = scale[Math.min(penalty, 4)];
  return { suggestion, confidence: measured === 2 ? "redelijk" : "laag", reasons, limits, centering, wear };
}
