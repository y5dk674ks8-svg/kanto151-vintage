# Scanner rebuild — audit, changes and measurements (2026-11-29)

Branch: `catalog-first-rebuild`. The legacy scanner (`index.html` legacy
paths, `src/visual-match.mjs`, `src/card-vision.js`) is kept; nothing was
deleted. Production (`main`) was not touched.

## 1. Audit of the starting point (`d5ccb43`)

| Area | Finding | Severity |
|---|---|---|
| Catalog loading | `KantoCatalog` stored the native `fetch` as a method and called `this.fetchImpl(...)`. Browsers throw `TypeError: Illegal invocation`, so the scanner could not load the local catalog at all in Chromium (reproduced with Playwright). | Blocking |
| OCR confidence | With a character whitelist, Tesseract's LSTM engine reports confidence **0** for every read (same image: 96 without whitelist, 0 with). The consensus rules reject zero-confidence reads, so correct names were thrown away and numbers survived only via the "three zero-confidence crops" exception. | High |
| Name crop | `[0.035, 0.06, 0.34, 0.16]` cuts the top of the name and the right of long names. 7/40 names correct on 40 card scans. | High |
| Footer crops | 4 of the 8 footer crops read almost nothing on correctly rectified cards (one: 0/40). They were tuned on a single photo. | Medium |
| Slash repair | A 5-digit read was always split as "slash dropped": `11102` → 11/102 even though 1/102 (slash read as "1") is equally possible; `41102` → 41/102 instead of possibly 4/102. | High (silent wrong number) |
| Set total unused | Only the numerator was compared; the printed total ("102") — the only signal separating Base Set from Base Set 2 Diglett, which share artwork — was ignored. | High |
| Candidate retrieval | Candidates came only from OCR text. When OCR failed, the correct card was not in the list at all; visual comparison only re-ranked ≤12 OCR candidates per language using remote TCGdex images (needs network + CORS). | High (recall) |
| Visual-first sort | `applyVisualRanking` sorted purely by visual score before text score, so a reprint with identical art could outrank the card on the photo. | High |
| Duplicate work | In automatic language mode all 8 footer passes ran twice (once per language). | Performance |
| Name OCR "Evolves from" | Stage 1/2 cards print "Evolves from <pre-evolution>" above the name; a name crop that includes it can yield the pre-evolution. | Safety |

## 2. New recognition architecture

```
photo ─► OpenCV card detection + perspective (card-vision.js, unchanged)
          ├─► visual worker: descriptors ─► offline index (all EN records)   [parallel]
          ├─► name OCR: 3 crops ─► catalog vocabulary (name-resolver.mjs)
          └─► number OCR: 6 crops, once ─► fraction votes, catalog totals
                         ▼
          evidence fusion (evidence-fusion.mjs)
            name / number / printed total / visual — each can SUPPORT or CONTRADICT
                         ▼
          decideIdentity: Pokémon · set · number · identity
            status: confirmed | ambiguous | conflict | unknown
                         ▼
          user confirms card + printing (never automatic)
```

* **Visual** (`visual-features.mjs`, `visual-index.mjs`, `visual-worker.mjs`):
  DOM-free, deterministic descriptors — artwork grey thumbnail (NCC), HOG
  gradient histogram, illumination-invariant chroma, full-card layout,
  64-bit pHash — computed with exact box averaging so a reference scan and
  a rectified photo are reduced identically. Query side tries 8 framing
  hypotheses (detector jitter, sleeve inset). Scores are converted to a
  per-photo z-score against the whole catalog. Reprints that share artwork
  are grouped (`artGroup`, calibrated: art ≥ 0.92 and hash ≥ 0.78) — the
  fusion never lets visual similarity choose between them.
* **Name OCR**: three crops without whitelist; each pass is matched to the
  closed catalog vocabulary after removing "Evolves from …", "STAGE",
  "Basic Pokémon" and HP text. ≥ 2 passes must agree → *consensus*; one
  clean pass → weak *single* evidence.
* **Number OCR**: six measured crops; digit-only reads enumerate both
  slash hypotheses and must be unique; fractions must use a printed set
  total from `catalog/set-metadata.json` (derived offline from the committed
  TCGdex snapshots). Agreement of ≥ 2 crops is required.
* **Fusion**: points per signal; contradictions cost points (a read number
  or name that does not fit, a decisive visual match to a different
  artwork). *confirmed* requires two independent signal families, no
  contradiction and a margin ≥ 2 over the runner-up.

## 3. Measurements

All numbers below were produced in this session by the scripts in
`tools/benchmark/`. Photos are **generated** from real card scans; they are
not iPhone photographs. See §4.

MEASUREMENTS_PLACEHOLDER

## 4. Limitations and open work

* **No real phone photos were available.** All accuracy numbers come from
  real card scans with synthetic photo conditions. Real iPhone photos
  (motion blur, JPEG/HEIC compression, curved cards, holo foil glare,
  fingers) must be collected and measured with the same harness.
* **Visual index source.** TCGdex image hosting answered HTTP 503 during
  this session, so `catalog/visual/en.json` was built from pokemontcg.io
  scans (descriptors only; no images committed). Benchmark queries come
  from the same scans, so the visual numbers are optimistic. Rebuild with
  `node tools/build-visual-index.mjs --sharp <path-to-sharp>` once TCGdex
  images are reachable, then re-run the benchmarks.
* **Japanese**: no reference images → no visual index; the Japanese name
  crop (one pass) was not re-measured; most vintage Japanese cards print no
  collector number, so Japanese identity relies on the name and user
  confirmation. Personal visual references (legacy feature) still work.
* **Printing / edition** (1st Edition, Shadowless, Unlimited) is not
  recognised automatically; it is still chosen by the user.
* OCR crop tables were chosen on 40 English scans; 5 of those cards
  (the Diglett family) are also in the end-to-end set.
* iPhone memory/time were not measured on a device: OpenCV (13 MB) and the
  Japanese model (16 MB) remain the dominant costs.
