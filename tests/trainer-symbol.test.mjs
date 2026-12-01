import test from "node:test";
import assert from "node:assert/strict";
import { measureTrainerSymbol, applyTrainerSymbol } from "../src/trainer-symbol.mjs";

function card(withSymbol) {
  const W = 744, H = 1039, data = new Uint8ClampedArray(W * H * 4).fill(200);
  if (withSymbol) for (let y = Math.round(H * 0.87); y < Math.round(H * 0.91); y++) for (let x = Math.round(W * 0.77); x < Math.round(W * 0.82); x++) { const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 30; }
  return { width: W, height: H, data };
}
const cand = (setId, score) => ({ record: { recordId: "en:" + setId, set: { setId }, cardIdentity: { category: "Trainer" } }, score, support: ["name", "visual"], contradict: [], evidence: [] });

test("no symbol in the text box: Base Set gains, its reprints are contradicted", () => {
  const symbol = measureTrainerSymbol(card(false));
  assert.equal(symbol.state, "absent");
  const fused = [cand("base4", 5), cand("base1", 5), cand("lc", 5)];
  applyTrainerSymbol(fused, symbol);
  assert.equal(fused.find(c => c.record.set.setId === "base1").score, 7);
  assert.ok(fused.find(c => c.record.set.setId === "base4").contradict.includes("symbol"));
});

test("a symbol in the text box contradicts Base Set only", () => {
  const symbol = measureTrainerSymbol(card(true));
  assert.equal(symbol.state, "present");
  const fused = [cand("base1", 5), cand("base4", 5)];
  applyTrainerSymbol(fused, symbol);
  assert.ok(fused[0].contradict.includes("symbol"));
  assert.equal(fused[1].score, 5);
});

test("Pokémon cards are never touched", () => {
  const fused = [{ record: { set: { setId: "base1" }, cardIdentity: { category: "Pokemon" } }, score: 5, support: [], contradict: [] }];
  applyTrainerSymbol(fused, { state: "absent" });
  assert.equal(fused[0].score, 5);
});

test("symbol present and the artwork has one non-Base-Set printing: that printing gets the symbol signal", () => {
  const a = cand("base1", 5), b = cand("base4", 5), c = cand("base3", 5);
  a.artGroup = b.artGroup = "g1"; c.artGroup = "g2";
  applyTrainerSymbol([a, b, c], { state: "present" });
  assert.ok(b.support.includes("symbol"));
  assert.ok(!c.support.includes("symbol"));
});

test("symbol present but two reprints share the artwork: no printing is singled out", () => {
  const a = cand("base1", 5), b = cand("base4", 5), c = cand("lc", 5);
  a.artGroup = b.artGroup = c.artGroup = "g1";
  applyTrainerSymbol([a, b, c], { state: "present" });
  assert.ok(!b.support.includes("symbol") && !c.support.includes("symbol"));
});

test("committed symbol templates: a template matches itself decisively", async () => {
  const fs = await import("node:fs");
  const { identifySymbol } = await import("../src/trainer-symbol.mjs");
  const templates = JSON.parse(fs.readFileSync(new URL("../catalog/trainer-symbols.json", import.meta.url)));
  assert.deepEqual(Object.keys(templates.templates).sort(), ["base2", "base3", "base4", "base5", "gym1", "gym2", "lc"]);
  // Paint the Team Rocket template as dark ink into an otherwise light card.
  const W = 744, H = 1039, data = new Uint8ClampedArray(W * H * 4).fill(210);
  const t = templates.templates.base5.values, n = templates.size, max = Math.max(...t);
  const x0 = Math.floor(W * 0.75), y0 = Math.floor(H * 0.87), cell = 2;
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const ink = Math.max(0, t[i * n + j]) / max;
    for (let dy = 0; dy < cell; dy++) for (let dx = 0; dx < cell; dx++) {
      const k = ((y0 + i * cell + dy) * W + x0 + j * cell + dx) * 4;
      data[k] = data[k + 1] = data[k + 2] = 210 - ink * 190;
    }
  }
  const identity = identifySymbol({ width: W, height: H, data }, templates);
  assert.equal(identity.setId, "base5");
});

test("identified symbol supports its own set and contradicts the reprint", async () => {
  const { applySymbolIdentity } = await import("../src/trainer-symbol.mjs");
  const a = cand("base5", 5), b = cand("lc", 5);
  applySymbolIdentity([a, b], { setId: "base5" });
  assert.ok(a.support.includes("symbol") && b.contradict.includes("symbol"));
});

test("'one other printing' needs the candidate to be supported by artwork or name already", () => {
  const a = cand("base1", 5), b = cand("base4", 2);
  a.artGroup = b.artGroup = "g1"; b.support = [];
  applyTrainerSymbol([a, b], { state: "present" });
  assert.ok(!b.support.includes("symbol"));
});

test("'unknown' from dirt (few dark pixels, nothing symbol-like) counts as no symbol", () => {
  const a = cand("base1", 5), b = cand("base4", 5);
  applyTrainerSymbol([a, b], { state: "unknown", darkFraction: 0.025, identity: null });
  assert.ok(a.support.includes("symbol") && b.contradict.includes("symbol"));
});

test("'unknown' with a symbol-like shape stays undecided", () => {
  const a = cand("base1", 5), b = cand("base4", 5);
  assert.equal(applyTrainerSymbol([a, b], { state: "unknown", darkFraction: 0.05, identity: { setId: null, score: 0.8 } }), false);
});

test("Pokémon symbol patches: committed data covers reprint groups without Base Set", async () => {
  const fs = await import("node:fs");
  const data = JSON.parse(fs.readFileSync(new URL("../catalog/visual/symbol-patches-en.json", import.meta.url)));
  assert.ok(Object.keys(data.patches).length > 100);
  assert.ok(data.patches["en:base2-40"] && data.patches["en:base4-53"] && data.patches["en:lc-55"]);
  assert.ok(!Object.keys(data.patches).some(id => id.startsWith("en:base1-")));
});
