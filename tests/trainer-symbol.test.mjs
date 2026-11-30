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
