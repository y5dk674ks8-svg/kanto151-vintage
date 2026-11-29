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

### 3.1 End-to-end in the real app (headless Chromium)

`tools/benchmark/e2e-browser.mjs` uploads a generated photo through the
app's own file input; OpenCV detection, Tesseract OCR (local assets), the
visual worker and fusion all run as in the browser. 30 English cards
(including the 5 Diglett-family regression cards) × 5 photo conditions
(straight, angled ±9 %, penny sleeve + glare, dark background, wood
background) = 150 scans, language mode *automatic*, seed 3.

"Before" is commit `d5ccb43` with only the `fetch` fix applied (without it
the old code loads no catalog at all, i.e. 0 %) plus a one-line hook to
read the result.

| Metric | Before (`d5ccb43` + fetch fix) | After |
|---|---:|---:|
| Card detected | 86.7 % | **100 %** |
| Top-1 exact card | 9.3 % | **96.0 %** |
| Top-5 | 21.3 % | **100 %** |
| Recall@30 | 38.7 % | **100 %** |
| Shown as confirmed | 0 % (no such status) | 83.3 % |
| Confirmed but wrong (false accept) | – | **0 %** |
| Shown as uncertain / conflict | – | 16.7 % |
| English name OCR correct | 6.0 % | **98.0 %** |
| Footer number correct | 32.7 % | **74.0 %** |
| Footer number accepted but wrong | 0 % | 1.3 % (2 scans; both surfaced as *conflict*) |
| Scan time median / p95 (desktop CPU) | 4.5 s / 5.7 s | 3.0 s / 3.9 s |
| Peak JS heap | 75 MB | 123 MB |

Diglett Base Set 47/102: before — not in the candidate list for the
straight and sleeve photos (only Japanese Digletts were listed); after —
top-1 and *confirmed* in all 5 conditions.

All 6 non-top-1 cases after the change are reprints or holo/non-holo pairs
with identical artwork whose number was not read (Base Set 2 Diglett,
Legendary Collection Zapdos, Expedition Ninetales): the correct card is at
rank 1–2 and the status is *uncertain*, which is the intended behaviour.

### 3.2 Visual retrieval + fusion at scale (Node, synthetic conditions)

`tools/benchmark/run-benchmark.mjs`: 300 English cards × 8 conditions
(clean, dim/warm, bright/cool, uneven light, residual perspective, sleeve
+ glare, blur + noise, all combined) × 5 simulated OCR outcomes = 12 000
decisions. OCR outcomes are **simulated** here.

| OCR scenario | Top-1 | Top-5 | Recall@30 | Artwork top-1 | Confirmed | False confirm |
|---|---:|---:|---:|---:|---:|---:|
| no OCR (visual only) | 87.7 % | 100 % | 100 % | 99.8 % | 0 % | 0 % |
| name only | 87.8 % | 100 % | 100 % | 100 % | 58.8 % | 0 % |
| number only | 100 % | 100 % | 100 % | 100 % | 97.6 % | 0 % |
| name + number | 100 % | 100 % | 100 % | 100 % | 100 % | 0 % |
| name + WRONG number | 97.2 % | 100 % | 100 % | 99.5 % | 3.3 %¹ | 0 % |

¹ only cards whose set prints no fraction (Black Star promos), where a
number cannot contradict. 96 % of wrong-number cases are reported as
*conflict*.

Hardest condition (all degradations combined), visual only: artwork top-1
98.7 %, top-5 99.7 %, recall@30 100 %.

Timing (Node, desktop CPU, median / p95): descriptors 57 / 97 ms, catalog
search 45 / 78 ms, fusion 10 / 21 ms; process RSS 194 MB including image
decoding. The visual index is 1.3 MB (0.95 MB gzip).

### 3.3 OCR crop selection (40 scans, real Tesseract in Chromium)

| | Correct | Wrong | None |
|---|---:|---:|---:|
| Old name crop + whitelist + old consensus | 7 | 1 | 32 |
| New 3 name crops + catalog vocabulary | **40** | 0 | 0 |
| Old footer logic on old crops | 11 | 0 | 29 |
| New 6 footer crops + catalog totals | **32** | 0 | 8 |

The 40 tuning scans and the 30 end-to-end cards overlap in the 5
Diglett-family cards only.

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

## 5. Update — printing (edition) detection and table photos (2026-11-29)

Triggered by a real iPhone photo of a 1st Edition Base Set Machamp on a
wooden table between other cards.

* **Detection on wood / between cards.** The wide yellow HSV range also
  matched the wood, so card and table merged. A strict range (measured: card
  yellow H 19–21, V 184–232; wood H 13–16, V 68–160) is tried first. When the
  card's outer edge still touches the photo border through a neighbouring
  card, the inner edge of the yellow border is used and the scanner walks
  outward along each side to the end of the yellow band, fitting robust lines
  (outliers rejected). Both real photos are rectified with the full border.
* **1st Edition stamp** (`src/printing-detector.mjs`): normalised
  cross-correlation with a stamp template averaged from 68 Base Set scans,
  6 scales, only for sets that had a 1st Edition run.

  | Scans | Stamp found |
  |---|---:|
  | Sets with 1st Edition prints (Base, Jungle, Fossil, Rocket, Gym, Neo) | 527/528 (p10 correlation 0.86) |
  | Sets without 1st Edition (Base Set 2, LC, Expedition, SI, BoG) | 0/318 (max 0.54) |
  | Real photo, 1st Edition Machamp | found (0.84) |
  | Real photo, Unlimited Diglett | not found (0.46) |
  | E2E generated photos, confirmed cards of 1st-Edition sets | 104/104 |

  Threshold 0.62. The template was built from Base Set scans, so the Base Set
  row is not independent; the other sets are.
* **Shadowless is not detected automatically.** A drop-shadow measurement was
  tried and rejected: type-background textures (e.g. Fighting) are as dark as
  the shadow, and no labelled Unlimited-shadowless photos were available. A
  stamped Base Set card is shadowless by definition; for an unstamped Base Set
  card the user chooses Unlimited or Shadowless.
* **UI.** A confirmed card opens the registration with the printing
  preselected when it is unique (1st Edition when stamped; Unlimited for
  unstamped Jungle/Fossil/Rocket/Gym/Neo).

## 6. Update — holo / non-holo pairs and misprints (2026-11-29)

Real photo: Dutch-language Jungle Kangaskhan holo 5/64 was identified but
not confirmed (margin 0.3 over the non-holo 21/64).

* Jungle / Fossil / Team Rocket print one artwork as holo and non-holo. Foil
  made the two reference scans differ, so they were in different art groups
  and only the non-holo received visual support. The index now also groups
  by a catalog rule (same set, name and illustrator; one holo, one non-holo):
  50 extra pairs. Shared artworks carry their group's best visual evidence;
  the record's own visual score only breaks ties.
* New safety rule: when only an uncorroborated number (no printed set total,
  e.g. Black Star promos) separates two cards with the same artwork, the
  card is not confirmed. This removed the one false confirmation (Mew 8 vs 9
  with a simulated misread) seen in the synthetic benchmark.
* Rare misprints (missing set symbol, Aoki error, ...) are no longer
  preselected over the standard printing; they stay in the list, named in
  Dutch.

| | Before | After |
|---|---:|---:|
| E2E top-1 (150 generated photos) | 96.7 % | **100 %** |
| E2E false confirmations | 0 | 0 |
| Synthetic visual-only top-1 (300 cards × 8 conditions) | 87.7 % | **96.3 %** |
| Synthetic false confirmations (12 000 decisions) | 0.3 % in one scenario (intermediate build) | **0** |
| Real photos confirmed with correct printing | 3/4 | **4/4** |

Language: the catalog has English and Japanese records only. A Dutch print
is identified as the English card (same set, number and artwork); the
language field is not detected yet.

## 7. Experiment — set-symbol detection (not shipped)

`src/set-symbol.mjs` classifies the symbol right of the info bar (none for
Base Set; flower, claw, "2" ball, medal). Held-out scans: 188/194 correct.
Real iPhone photos: 4/17 (Base Set 0/8, Jungle 4/5, Fossil 0/4); black-ink
amount overlaps between Base Set and Jungle. Not wired into the scanner.
Needed: align to the info bar, templates from real photos.
