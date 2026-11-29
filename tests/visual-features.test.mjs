import test from "node:test";
import assert from "node:assert/strict";
import {
  computeCardDescriptor, computeQueryDescriptors, compareDescriptors, compareQueryToReference,
  serializeDescriptor, deserializeDescriptor, DESCRIPTOR_VERSION
} from "../src/visual-features.mjs";
import { VisualIndex } from "../src/visual-index.mjs";
import { CONDITIONS, mulberry32 } from "../tools/benchmark/synth.mjs";

// Procedural "cards": yellow border, a distinct artwork of random blobs,
// a text box. Lets the descriptor be tested without copyrighted images.
function syntheticCard(seed, { width = 245, height = 342 } = {}) {
  const random = mulberry32(seed);
  const data = new Uint8ClampedArray(width * height * 4);
  const blobs = Array.from({ length: 7 }, () => ({
    x: random(), y: random(), r: 0.08 + random() * 0.2,
    color: [random() * 255, random() * 255, random() * 255]
  }));
  const background = [random() * 255, random() * 255, random() * 255];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4, u = x / width, v = y / height;
      let color = [236, 205, 60]; // border
      if (u > 0.06 && u < 0.94 && v > 0.04 && v < 0.96) color = [228, 226, 220];
      if (u > 0.09 && u < 0.91 && v > 0.1 && v < 0.47) {
        color = background;
        const ax = (u - 0.09) / 0.82, ay = (v - 0.1) / 0.37;
        for (const blob of blobs) if ((ax - blob.x) ** 2 + (ay - blob.y) ** 2 < blob.r ** 2) color = blob.color;
      }
      if (v > 0.55 && v < 0.85 && Math.floor(y / 6) % 3 === 0 && u > 0.12 && u < 0.6 + random() * 0.3) color = [40, 40, 40];
      data[o] = color[0]; data[o + 1] = color[1]; data[o + 2] = color[2]; data[o + 3] = 255;
    }
  }
  return { width, height, data };
}

const references = Array.from({ length: 40 }, (_, i) => ({ id: "card-" + i, image: syntheticCard(1000 + i) }));
const referenceDescriptors = references.map(item => ({ id: item.id, descriptor: computeCardDescriptor(item.image) }));

test("descriptor is deterministic and survives serialisation", () => {
  const a = computeCardDescriptor(references[0].image);
  const b = computeCardDescriptor(references[0].image);
  assert.deepEqual(serializeDescriptor(a), serializeDescriptor(b));
  const roundTrip = deserializeDescriptor(serializeDescriptor(a));
  assert.ok(Math.abs(compareDescriptors(a, roundTrip).score - 1) < 1e-9);
});

for (const condition of Object.keys(CONDITIONS)) {
  test("synthetic card under '" + condition + "' still ranks its own reference first", () => {
    let top1 = 0;
    for (let i = 0; i < 10; i++) {
      const degraded = CONDITIONS[condition](references[i].image, mulberry32(i + 7));
      const queries = computeQueryDescriptors(degraded);
      const ranked = referenceDescriptors
        .map(ref => ({ id: ref.id, score: compareQueryToReference(queries, ref.descriptor).score }))
        .sort((x, y) => y.score - x.score);
      if (ranked[0].id === references[i].id) top1++;
    }
    assert.ok(top1 >= 9, condition + ": top-1 " + top1 + "/10");
  });
}

test("VisualIndex reports z-scores and the margin to a different artwork", () => {
  const payload = {
    language: "en",
    descriptorVersion: DESCRIPTOR_VERSION,
    records: referenceDescriptors.map((ref, i) => ({
      recordId: ref.id,
      // card-0 and card-1 simulate reprints that share one artwork group
      artGroup: i <= 1 ? "card-0" : ref.id,
      descriptor: serializeDescriptor(ref.descriptor)
    }))
  };
  const index = new VisualIndex(payload);
  const search = index.search(computeQueryDescriptors(references[0].image));
  assert.equal(search.top.recordId, "card-0");
  assert.ok(search.top.z > 3);
  assert.ok(search.artMargin > 0);
  // The margin is measured against a DIFFERENT artwork, not the reprint.
  const otherArt = search.results.find(item => item.artGroup !== "card-0");
  assert.ok(Math.abs(search.artMargin - (search.top.score - otherArt.score)) < 1e-12);
  assert.throws(() => new VisualIndex({ ...payload, descriptorVersion: -1 }));
});
