# iPhone test protocol — isolated scanner preview

This checklist applies only to the `catalog-first-rebuild` branch. The preview UI must display **ONTWIKKELPREVIEW · NIET PRODUCTIE**. Never replace or merge the legacy production app as part of this test.

## Before testing

- Open the preview in Safari on the iPhone, not inside an embedded browser.
- Allow camera access when prompted.
- Keep the phone online for the first run so OpenCV, Tesseract and the required catalog data can load.
- The scanner processes the photo locally in the browser. Do not upload test photos to the public repository.

## Required acceptance card

**English Base Set Diglett — 47/102**

1. Use the original full-card photo, with the entire yellow border visible.
2. Open **Scan kaart** and choose the photo from the library.
3. Confirm that card detection succeeds.
4. Inspect the English OCR name passes (three crops). At least two must resolve to the catalog name **Diglett**; raw OCR noise is allowed because each pass is matched against the catalog vocabulary. OCR confidence values are informational only (Tesseract reports 0 for whitelisted passes).
5. Inspect the collector-number passes (six crops). A number is trusted only when at least two crops agree on **47/102** and 102 is a printed set total in the catalog.
6. Confirm that the first candidate is **Diglett — Base Set — 47/102** and that the status panel shows *Pokémon: herkend*, *Set: herkend — Base Set*, *Kaartnummer: gelezen — 47/102* and *Kaartidentiteit: sterk ondersteund*.
6b. Cover the footer number with a finger and scan again: the panel must show *Set: niet eenduidig* with the reason that the same illustration exists in several sets (Base Set / Base Set 2). Diglett Base Set must stay in the top 5; nothing may be shown as *sterk ondersteund*.
7. Confirm that the scan is not automatically registered; the user must choose the correct printing and confirm it.

**Pass condition:** all identity fields match. A high score or a Diglett name alone is not a pass.

## Negative and robustness tests

- Photograph only part of a card: detection must ask for a better photo rather than guessing.
- Photograph a card at a mild angle: perspective correction should still find the card.
- Photograph a sleeved card on a light background: the yellow card border must be preferred over the sleeve edge.
- Use a photo with glare or blur over the footer: the scanner may leave the number unconfirmed, but must not invent one.
- Use a Japanese vintage card without a collector number: name-based candidates must remain available.
- Reload the app after the first successful run: previously fetched same-origin assets and catalog files should be served from cache where available.

## Record every result

For each photo, record:
- device and iOS version;
- source photo type (camera or photo library);
- lighting, angle and sleeve/glare conditions;
- OCR name text and confidence per pass;
- raw number text and confidence per pass;
- whether card detection succeeded;
- exact top-5 candidate identities and evidence scores;
- the status panel (Pokémon / set / number / identity) and its reasons;
- the visual timing shown in the diagnostics (worker or main thread);
- whether the correct card was within the top 30;
- whether the correct printing could be confirmed.

Do not mark a test as passed if the right card is absent from the candidates or only appears after manual correction.
