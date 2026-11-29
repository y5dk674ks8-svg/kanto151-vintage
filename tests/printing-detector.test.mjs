import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { detectFirstEditionStamp, suggestPrinting, FIRST_EDITION_SETS } from "../src/printing-detector.mjs";

// Synthetic 744x1039 card face: tan background with light texture, optional
// stamp (black disc with a white "1") where WotC printed it, x≈0.07 y≈0.57.
function card({ stamp = false, darkBlob = false } = {}) {
  const width = 744, height = 1039, data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4, n = ((x * 7 + y * 13) % 11) - 5;
    data[o] = 214 + n; data[o + 1] = 186 + n; data[o + 2] = 150 + n; data[o + 3] = 255;
  }
  const disc = (cx, cy, r, withOne) => {
    for (let y = Math.floor(cy - r); y <= cy + r; y++) for (let x = Math.floor(cx - r); x <= cx + r; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
      const o = (y * width + x) * 4;
      const one = withOne && Math.abs(x - cx) < r * 0.16 && Math.abs(y - cy) < r * 0.55;
      const v = one ? 235 : 18;
      data[o] = data[o + 1] = data[o + 2] = v;
    }
  };
  if (stamp) disc(0.068 * width, 0.575 * height, 0.017 * width, true);
  if (darkBlob) disc(0.068 * width, 0.575 * height, 0.017 * width, false); // energy-symbol-like solid disc
  return { width, height, data };
}

test("a drawn 1st Edition stamp is found at the WotC position", () => {
  const result = detectFirstEditionStamp(card({ stamp: true }));
  assert.equal(result.found, true, "confidence " + result.confidence);
  const [x0, y0, x1, y1] = result.box;
  assert.ok(x0 < 0.068 && x1 > 0.068 && y0 < 0.575 && y1 > 0.575);
});

test("a plain card face has no stamp", () => {
  assert.equal(detectFirstEditionStamp(card()).found, false);
});

test("printing suggestion selects the unique 1st Edition printing of a real catalog record", () => {
  const machamp = JSON.parse(fs.readFileSync("catalog/cards/en/base1.json", "utf8")).find(r => r.recordId === "en:base1-8");
  const stamped = suggestPrinting(machamp, card({ stamp: true }));
  assert.equal(stamped.firstEdition, true);
  const chosen = machamp.printings.find(p => p.printingId === stamped.printingId);
  assert.equal(chosen.variant.edition, "1st Edition");
  // Without a stamp, 1st Edition is excluded but Unlimited vs Shadowless stays a user choice.
  const plain = suggestPrinting(machamp, card());
  assert.equal(plain.firstEdition, false);
  assert.equal(plain.printingId, null);
  assert.ok(plain.candidates.length >= 2);
  assert.ok(plain.candidates.every(id => machamp.printings.find(p => p.printingId === id).variant.edition !== "1st Edition"));
});

test("on Jungle/Gym/Neo the absence of a stamp selects the single Unlimited printing", () => {
  const record = JSON.parse(fs.readFileSync("catalog/cards/en/gym1.json", "utf8"))
    .find(r => r.printings.length === 2 && r.printings.some(p => p.variant.edition === "1st Edition"));
  const plain = suggestPrinting(record, card());
  assert.ok(plain.printingId);
  assert.notEqual(record.printings.find(p => p.printingId === plain.printingId).variant.edition, "1st Edition");
});

test("sets without a 1st Edition run are never checked for a stamp", () => {
  assert.equal(FIRST_EDITION_SETS.has("base4"), false);
  assert.equal(FIRST_EDITION_SETS.has("lc"), false);
  const record = JSON.parse(fs.readFileSync("catalog/cards/en/base4.json", "utf8"))[0];
  const result = suggestPrinting(record, card({ stamp: true }));
  assert.equal(result.firstEdition, null);
  // No stamp check, but the regular (non-reverse, non-special) printing may be preselected.
  if (result.printingId) {
    const chosen = record.printings.find(p => p.printingId === result.printingId);
    assert.notEqual(chosen.variant.finish, "reverse");
    assert.ok(!chosen.variant.other);
  }
});

test("a rare misprint never displaces the standard printing", () => {
  const kangaskhan = JSON.parse(fs.readFileSync("catalog/cards/en/base2.json", "utf8")).find(r => r.recordId === "en:base2-5");
  const result = suggestPrinting(kangaskhan, card());
  const chosen = kangaskhan.printings.find(p => p.printingId === result.printingId);
  assert.equal(chosen.variant.edition, null);
  assert.equal(chosen.variant.other, null);
  assert.equal(result.misprintAlternatives.length, 1);
  assert.equal(kangaskhan.printings.find(p => p.printingId === result.misprintAlternatives[0]).variant.other, "missing-expansion-symbol");
});
