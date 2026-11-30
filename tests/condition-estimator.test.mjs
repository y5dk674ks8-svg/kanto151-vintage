import test from "node:test";
import assert from "node:assert/strict";
import { estimateCondition } from "../src/condition-estimator.mjs";

// Synthetic 744x1039 card: yellow border of given widths around a purple face.
function card({ left = 45, right = 45, top = 45, bottom = 45, paint } = {}) {
  const W = 744, H = 1039, data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const inFace = x >= left && x < W - right && y >= top && y < H - bottom;
    const i = (y * W + x) * 4;
    const c = inFace ? [150, 100, 160] : [235, 200, 60];
    data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
  }
  paint?.(W, H, (x, y) => { const i = (y * W + x) * 4; data[i] = 245; data[i + 1] = 240; data[i + 2] = 225; });
  return { width: W, height: H, data };
}

test("clean, centred card: no suggestion (absence of visible flaws is not Near Mint), 50/50", () => {
  const r = estimateCondition(card(), { detectionMethod: "yellow-border-hsv" });
  assert.equal(r.suggestion, null);
  assert.match(r.limits[0], /bewijst geen Near Mint/);
  assert.deepEqual(r.centering.leftRight, [50, 50]);
});

test("off-centre card is measured and lowers the suggestion", () => {
  const r = estimateCondition(card({ left: 70, right: 22 }), { detectionMethod: "yellow-border-hsv" });
  assert.ok(r.centering.leftRight[0] >= 75);
  assert.equal(r.suggestion, "Excellent");
});

test("white specks along an edge are reported as wear", () => {
  const r = estimateCondition(card({ paint: (W, H, set) => { for (let y = 100; y < H - 100; y += 60) for (let k = 0; k < 25; k++) for (let x = 0; x < 5; x++) set(x, y + k); } }), { detectionMethod: "yellow-border-hsv" });
  assert.ok(r.reasons.some(t => /linkerrand/.test(t)));
  assert.notEqual(r.suggestion, "Near Mint");
});

test("no suggestion when the outer card edge was not found", () => {
  const r = estimateCondition(card(), { detectionMethod: "yellow-border-inner" });
  assert.equal(r.suggestion, null);
  assert.ok(r.limits.length >= 2);
});
