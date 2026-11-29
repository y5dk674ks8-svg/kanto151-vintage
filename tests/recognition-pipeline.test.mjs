import test from "node:test";
import assert from "node:assert/strict";
import { parseCollectorNumber, parseTrustedCollectorNumber } from "../src/recognition-pipeline.mjs";
import { selectCollectorNumberRead, selectNameRead } from "../src/ocr-adapter.mjs";

test("parses ordinary vintage collector numbers including the Diglett acceptance card", () => {
  assert.deepEqual(parseCollectorNumber("4/102"), {
    number: "4", total: "102", repaired: false
  });
  assert.deepEqual(parseCollectorNumber("47/102"), {
    number: "47", total: "102", repaired: false
  });
});

test("accepts collector-number totals from Japanese and English vintage sets", () => {
  assert.deepEqual(parseCollectorNumber("12/48"), {
    number: "12", total: "48", repaired: false
  });
  assert.deepEqual(parseCollectorNumber("24/96"), {
    number: "24", total: "96", repaired: false
  });
});

test("repairs only an impossible prefixed OCR numerator", () => {
  assert.deepEqual(parseCollectorNumber("563/64"), {
    number: "63", total: "64", repaired: true
  });
});

test("does not invent a collector number from invalid or ambiguous OCR", () => {
  assert.equal(parseCollectorNumber("0/102"), null);
  assert.equal(parseCollectorNumber("63/64 or 12/102"), null);
  assert.equal(parseCollectorNumber(""), null);
});

test("requires two independent OCR crops to agree on a collector number", () => {
  assert.equal(selectCollectorNumberRead([
    { text: "47/102", confidence: 81 },
    { text: "47/102", confidence: 77 }
  ]).text, "47/102");
  const loneRead = selectCollectorNumberRead([{ text: "47/102", confidence: 91 }]);
  assert.equal(loneRead.confidence, null);
});

test("uses the majority when OCR passes disagree", () => {
  assert.equal(selectCollectorNumberRead([
    { text: "47/102", confidence: 80 },
    { text: "47/102", confidence: 76 },
    { text: "41/102", confidence: 72 }
  ]).text, "47/102");
});

test("keeps conflicting OCR fractions ambiguous instead of guessing", () => {
  const result = selectCollectorNumberRead([
    { text: "47/102", confidence: 80 },
    { text: "41/102", confidence: 79 }
  ]);
  assert.equal(result.confidence, null);
  assert.equal(parseCollectorNumber(result.text), null);
});

test("recovers a slash misread as an extra 1 only with one unique fraction", () => {
  const result = selectCollectorNumberRead([
    { text: "47/102", confidence: 81 },
    { text: "471102", confidence: 82 },
    { text: "471102", confidence: 79 },
    { text: "471102", confidence: 80 }
  ]);
  assert.equal(result.text, "47/102");
  assert.equal(result.confidence, 82);
  const loneRead = selectCollectorNumberRead([
    { text: "471102", confidence: 82 }
  ]);
  assert.equal(loneRead.confidence, null);
  assert.equal(selectCollectorNumberRead([
    { text: "999999", confidence: 90 },
    { text: "999999", confidence: 88 }
  ]).confidence, null);
});

test("recovers a missing slash only from one unique valid split", () => {
  assert.equal(selectCollectorNumberRead([
    { text: "47102", confidence: 83 },
    { text: "47/102", confidence: 79 }
  ]).text, "47/102");
  const ambiguousDigits = selectCollectorNumberRead([
    { text: "1248", confidence: 80 },
    { text: "12/48", confidence: 75 }
  ]);
  assert.equal(ambiguousDigits.confidence, null);
  assert.equal(parseTrustedCollectorNumber({
    numberText: ambiguousDigits.text,
    numberConfidence: ambiguousDigits.confidence
  }), null);
  assert.deepEqual(parseTrustedCollectorNumber({
    numberText: "47/102",
    numberConfidence: 79
  }), { number: "47", total: "102", repaired: false });
});

test("rejects impossible fractions and zero-confidence OCR consensus", () => {
  const result = selectCollectorNumberRead([
    { text: "199/102", confidence: 90 },
    { text: "47/102", confidence: 78 },
    { text: "47/102", confidence: 76 }
  ]);
  assert.equal(result.text, "47/102");
  assert.equal(selectCollectorNumberRead([
    { text: "47/102", confidence: 0 },
    { text: "47/102", confidence: 0 }
  ]).confidence, null);
  const threeCropZero = selectCollectorNumberRead([
    { text: "47/102", confidence: 0 },
    { text: "471102", confidence: 0 },
    { text: "471102", confidence: 0 }
  ]);
  assert.equal(threeCropZero.text, "47/102");
  assert.equal(threeCropZero.confidence, 0);
  assert.deepEqual(parseTrustedCollectorNumber({
    numberText: threeCropZero.text,
    numberConfidence: threeCropZero.confidence
  }), { number: "47", total: "102", repaired: false });
  assert.equal(parseTrustedCollectorNumber({
    numberText: "47/102",
    numberConfidence: null
  }), null);
});

test("does not let a digit-only read override a conflicting fraction", () => {
  const result = selectCollectorNumberRead([
    { text: "47/102", confidence: 80 },
    { text: "41102", confidence: 78 }
  ]);
  assert.equal(result.confidence, null);
});


test("requires two independent English name OCR passes to agree", () => {
  assert.equal(selectNameRead([
    { text: "Diglett", confidence: 84 },
    { text: "DIGLETT", confidence: 79 }
  ]).text, "Diglett");
  assert.equal(selectNameRead([
    { text: "Diglett", confidence: 84 },
    { text: "Diglet", confidence: 79 }
  ]).text, "Diglett");
  assert.equal(selectNameRead([
    { text: "Diglett", confidence: 84 },
    { text: "Dugtrio", confidence: 79 }
  ]).text, "");
  assert.equal(selectNameRead([
    { text: "Diglett", confidence: 0 },
    { text: "Diglett", confidence: 0 }
  ]).confidence, null);
  assert.equal(selectNameRead([
    { text: "Diglett", confidence: 84 },
    { text: "", confidence: null }
  ]).text, "");
});
