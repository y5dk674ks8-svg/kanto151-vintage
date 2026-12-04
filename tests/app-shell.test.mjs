import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const html = fs.readFileSync("index.html", "utf8");
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
assert.ok(scriptMatch, "index.html must contain the application script");
const script = scriptMatch[1];
const pipeline = fs.readFileSync("src/recognition-pipeline.mjs", "utf8");
const ocr = fs.readFileSync("src/ocr-adapter.mjs", "utf8");
const vision = fs.readFileSync("src/card-vision.js", "utf8");
const serviceWorker = fs.readFileSync("sw.js", "utf8");
const visual = fs.readFileSync("src/visual-match.mjs", "utf8");

test("isolated scanner UI is visibly labeled as a non-production preview", () => {
  assert.match(html, /ONTWIKKELPREVIEW · NIET PRODUCTIE/);
});

test("application script parses without syntax errors", () => {
  assert.doesNotThrow(() => new vm.Script(script, { filename: "index.html inline script" }));
});

test("scanner has an explicit search action and does not silently choose Bulbasaur", () => {
  assert.match(script, /function runFreeMatch\(/);
  assert.match(script, /Bevestig de Pokémon/);
  assert.match(script, /Selecteer de Pokémon of vul een kaartnummer in/);
});

test("scanner searches the local catalog in both supported languages", () => {
  assert.match(script, /loadLanguage\('en'\)/);
  assert.match(script, /loadLanguage\('ja'\)/);
  assert.match(script, /import\('\.\/src\/catalog-loader\.mjs'\)/);
});

test("scanner uses local OpenCV and the bilingual recognition pipeline", () => {
  assert.match(html, /<script src="\.\/src\/card-vision\.js"><\/script>/);
  assert.match(script, /import\('\.\/src\/recognition-pipeline\.mjs'\)/);
  assert.match(pipeline, /language === "auto" \? \["en", "ja"\]/);
  assert.match(vision, /\.\.\/assets\/opencv\.js/);
});

test("OCR assets are loaded locally and no OCR CDN is used", () => {
  assert.match(ocr, /\.\.\/assets\/tesseract\.min\.js/);
  assert.match(ocr, /\.\.\/assets\/tessdata\//);
  // Measured crop tables replace the single-photo-tuned footer crops.
  assert.match(ocr, /export const ENGLISH_NAME_PASSES/);
  assert.match(ocr, /export const NUMBER_PASSES/);
  assert.match(ocr, /tessedit_char_whitelist: attempt\.whitelist \? "0123456789\/\|" : ""/);
  // English names are read without a whitelist (it forces confidence 0).
  assert.doesNotMatch(ocr, /ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz/);
  assert.match(ocr, /slash-read-as-one/);
  assert.match(ocr, /zeroConfidenceConsensus = allMeasuredZero && winner\[1\]\.count >= 3/);
  assert.match(ocr, /hasIndependentConsensus = winner\?\.\[1\]\.count >= 2/);
  assert.match(pipeline, /resolveNameFromReads\(ocr\.namePasses/);
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net\/npm\/tesseract/);
});

test("candidate choice retains the language and set/card identifiers", () => {
  assert.match(script, /scanChooseCard\(setId,cardId,lang='en'\)/);
  assert.match(script, /scanChooseCard\(\\'/);
  assert.match(script, /c\.pokemonNames/);
});

test("service worker caches same-origin scanner assets and catalog files", () => {
  assert.match(serviceWorker, /cache\.put\(request, response\.clone\(\)\)/);
  assert.match(serviceWorker, /url\.origin !== self\.location\.origin/);
  assert.match(serviceWorker, /Offline: dit onderdeel is nog niet lokaal opgeslagen/);
});

test("scanner registration resolves candidates from the local catalog without a network lookup", () => {
  assert.match(script, /async function chooseCard\(id,localCard=null\)/);
  assert.match(script, /const records=await window\.kanto151Catalog\.loadSet\(lang,setId\)/);
  assert.match(script, /await chooseCard\(cardId,localCard\)/);
});

test("registration preserves source printing identity and variant metadata", () => {
  assert.match(script, /printingId:selectedVariant\?\.id/);
  assert.match(script, /variantData:selectedVariant\?\.data/);
  assert.match(script, /window\.pendingCardVariants=sourceVariants\.map/);
});

test("manual retry keeps English and Japanese OCR names separate", () => {
  assert.match(script, /window\.scanNameTextByLanguage\?\.en/);
  assert.match(script, /window\.scanNameTextByLanguage\?\.ja/);
});

test("candidate list displays canonical species names alongside the source card name", () => {
  assert.match(script, /const speciesNames=/);
  assert.match(script, /Pokémon: /);
  assert.match(script, /c\.pokemonNames/);
});

test("an OCR crop failure does not abort the remaining independent passes", () => {
  assert.match(ocr, /namePasses\.push\(\{ text: "", confidence: null, error: error\.message \}\)/);
  assert.match(ocr, /number\.passes\.push\(\{ text: "", confidence: null, error: error\.message \}\)/);
});

test("visual comparison is bounded to the strongest 12 candidates per language", () => {
  assert.match(script, /if\(count>=12\)continue/);
  assert.match(script, /perLanguage\.set\(language,count\+1\)/);
});

test("scanner visually ranks English candidates without pretending Japanese images exist", () => {
  assert.match(script, /rankVisualCandidates/);
  assert.match(script, /candidate\.record\?\.images\?\.sourceBaseUrl/);
  assert.match(script, /Japanse bronafbeeldingen ontbreken grotendeels/);
  assert.match(pipeline, /visualCanvas: detection\.canvas/);
});

test("user-confirmed scans can save only local visual fingerprints", () => {
  assert.match(script, /id="savevisualref" type="checkbox"/);
  assert.doesNotMatch(script, /id="savevisualref" type="checkbox" checked/);
  assert.match(script, /recordId:record\.recordId/);
  assert.match(script, /storeUserReference\(c\.recordId,variantId,window\.lastScanVisualCanvas\)/);
  assert.match(visual, /export async function storeUserReference/);
  assert.match(visual, /writeCachedFeature\(key, entries\.slice\(-8\)\)/);
  assert.doesNotMatch(visual, /localStorage/);
});

test("registration requires an explicit Pokémon choice when the source record is ambiguous", () => {
  assert.match(script, /Selecteer de juiste Pokémon/);
  assert.match(script, /Selecteer eerst de juiste Pokémon/);
});

test("locally learned visual references can rank Japanese cards on later scans", () => {
  assert.match(script, /hasUserReference\(candidate\.record\?\.recordId\)/);
  assert.match(visual, /export async function hasUserReference/);
  assert.match(visual, /visualSource: "personal"/);
});

test("personal visual matches retain the matched printing identity", () => {
  assert.match(script, /visualPrintingIds:visual\?\.visualPrintingIds/);
  assert.match(script, /const matchedPrinting=x\.visualPrintingIds/);
  assert.match(script, /const ja=enriched\.filter\(x=>x\.language==='ja'\)\.sort\(byTextThenVisual\)/);
});

test("fused scans keep the evidence-fusion order and show field-level status", () => {
  assert.match(script, /result\.rankingMethod==='evidence-fusion'\?result\.candidates:await applyVisualRanking/);
  assert.match(script, /renderIdentification\(result\.identification\)/);
  assert.match(script, /Kaartidentiteit: /);
  // Legacy visual re-ranking may no longer let visual similarity beat text evidence.
  assert.match(script, /const byTextThenVisual=\(a,b\)=>b\.score-a\.score\|\|/);
  assert.doesNotMatch(script, /byVisualThenText/);
});

test("yellow-border detection uses a real HSV conversion and full-size bounds", () => {
  // OpenCV.js has no COLOR_RGBA2HSV; with it (and 1x1 inRange bounds) the
  // yellow mask was always empty and the sleeve-safe path never ran.
  assert.doesNotMatch(vision, /cv\.COLOR_RGBA2HSV/);
  assert.match(vision, /cv\.cvtColor\(rgb,hsv,cv\.COLOR_RGB2HSV\)/);
  assert.match(vision, /new cv\.Mat\(hsv\.rows,hsv\.cols,hsv\.type\(\),low\)/);
  assert.match(vision, /\[\[8,35,55,0\],\[48,255,255,0\],2\]/);
  assert.match(vision, /cv\.convexHull\(contour,hull,false,true\)/);
});

test("a scan prefills the identified card; the user only checks and saves", () => {
  assert.match(script, /async function applyScanIdentification\(result,candidates\)/);
  assert.match(script, /await applyScanIdentification\(result,scanCandidates\)/);
  // Only a confirmed identity opens the registration form automatically.
  assert.match(script, /if\(id\.status!=='confirmed'\)return;/);
  assert.match(script, /stempel herkend/);
  assert.match(script, /regvariant\.value=pick/);
  // Saving still requires the explicit button; nothing is stored automatically.
  assert.doesNotMatch(script, /applyScanIdentification[\s\S]{0,1500}commitCard\(/);
});

test("printings are named explicitly so Unlimited is never shown as bare 'normal'", () => {
  assert.match(script, /function printingVariantLabel\(record,p\)/);
  assert.match(script, /v\.edition='Unlimited'/);
  assert.match(script, /normalizedVariant:printingVariantLabel\(record,p\)/);
  assert.match(script, /Herkende druk: /);
  assert.match(script, /Bestaande drukken: /);
});

test("service worker revalidates so a new build is used on the next load", () => {
  assert.match(serviceWorker, /fetch\(request, \{ cache: "no-cache" \}\)/);
});

test("visible build number matches version.json so testers can see which build they run", () => {
  const version = JSON.parse(fs.readFileSync("version.json", "utf8"));
  const embedded = script.match(/const SCANNER_BUILD='([^']+)'/);
  assert.ok(embedded, "SCANNER_BUILD constant missing");
  assert.equal(embedded[1], version.build, "bump SCANNER_BUILD and version.json together");
  assert.match(html, /id="buildid"/);
  assert.match(script, /fetch\('\.\/version\.json',\{cache:'no-store'\}\)/);
  assert.match(script, /function reloadToLatest\(\)/);
});

test("batch scan: several photos, one review list, only checked cards are added", () => {
  assert.match(html, /id="uploadbatch" type="file" accept="image\/\*" multiple/);
  assert.match(script, /async function batchScan\(files\)/);
  assert.match(script, /row\.include=row\.status==='confirmed'/);
  assert.match(script, /function commitBatch\(\)/);
  assert.match(script, /if\(!row\.include\|\|!rec\)continue;/);
});

test("collection: per-set owned/missing overview with a Cardmarket value indication", () => {
  assert.match(html, /id="setview"/);
  assert.match(html, /<option value="missing">Mis ik<\/option>/);
  assert.match(script, /async function renderSetView\(\)/);
  assert.match(script, /cm\.avg30\?\?cm\.avg7\?\?cm\.avg\?\?cm\.trend/);
  assert.match(script, /prijs geldt voor meerdere drukken/);
});

test("back-up: reminder, dated export via share sheet, merging import", () => {
  assert.match(html, /id="backupreminder"/);
  assert.match(script, /function renderBackupReminder\(\)/);
  assert.match(script, /navigator\.share\(\{files:\[file\]/);
  assert.match(script, /'kanto151-backup-'\+stamp/);
  assert.match(script, /samenvoegen/);
  assert.match(script, /navigator\.storage\?\.persist/);
});

test("Pokédex theme is applied and the dex-art feature is removed", () => {
  assert.match(html, /class="dexlens"/);
  assert.match(html, /---- Pokédex theme ----/);
  assert.doesNotMatch(script, /pixelArtFrom|saveDexArt/);
});

test("help page: reachable from Meer, offered once on first launch", () => {
  assert.match(html, /<section id="help" class="hidden">/);
  assert.match(html, /Hoe werkt het\?/);
  assert.match(script, /'settings','help'\]/);
  assert.match(script, /kanto151_seenhelp/);
});

test("home shows progress per set and trainers are saved without a dex number", () => {
  assert.match(script, /async function renderHomeProgress\(\)/);
  assert.match(script, /\['base1','Base Set'\]/);
  assert.match(script, /dex:trainer\?null:dex/);
  assert.match(script, /dex:isTrainer\?null:dex/);
});

test("Pokédex: copyable list with sets and per-Pokémon set overview", () => {
  assert.match(script, /async function copyDexList\(\)/);
  assert.match(script, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(script, /async function toggleDexSets\(dex\)/);
  assert.match(script, /checklist-knop/);
});

test("Mijn kaarten shows a value indication per owned card", () => {
  assert.match(script, /function fillInventoryPrices\(byKey\)/);
  assert.match(script, /class=\\"cardvalue\\"|class="cardvalue"/);
});

test("friends via share link, wishlist, trade list, condition and value history", () => {
  assert.match(script, /async function packCollection\(\)/);
  assert.match(script, /async function addFriendFromCode\(code\)/);
  assert.match(script, /window\.addEventListener\('hashchange',handleFriendHash\)/);
  assert.match(script, /function toggleWish\(key\)/);
  assert.match(script, /async function copyTradeList\(\)/);
  assert.match(script, /const CONDITIONS=\[/);
  assert.match(script, /async function renderFriendCards\(id\)/);
  assert.match(script, /function recordValueSnapshot\(avg,trend\)/);
  assert.match(html, /<option value="friends">Mis ik, vriend heeft<\/option>/);
});

test("condition is chosen by hand, also per row in batch mode", () => {
  assert.match(script, /batchRows\['\+i\+'\]\.condition=this\.value/);
  assert.doesNotMatch(script, /conditionhint/);
});

test("trainer cards: name read below the TRAINER banner", async () => {
  const { TRAINER_NAME_PASSES } = await import("../src/ocr-adapter.mjs");
  assert.ok(TRAINER_NAME_PASSES.length >= 1);
});

test("scan thumbnails open a full-screen, full-resolution view", () => {
  assert.match(script, /function zoomImage\(src\)/);
  assert.match(script, /zoomImage\(batchRows\['\+i\+'\]\.big/);
  assert.match(script, /window\.lastScanBig=/);
});

test("redesign: LCD home with value, per-set list, tiles, ball Pokédex with friend filter, batch tabs, sort", () => {
  assert.match(html, /id="homevalue"/);
  assert.match(html, /class="hometiles"/);
  assert.match(script, /async function renderHomeProgress\(\)/);
  assert.match(html, /data-f="friends"/);
  assert.match(script, /function signalChips\(sig\)/);
  assert.match(script, /function setBatchTab\(t\)/);
  assert.match(html, /id="invsort"/);
  assert.match(html, /<span>Vrienden<\/span>/);
});

test("own scan photo is stored per card and opens from Mijn kaarten and the Pokédex", () => {
  assert.match(script, /async function savePhoto\(uid,dataUrl\)/);
  assert.match(script, /async function showCardPhotos\(uids\)/);
  assert.match(script, /savePhoto\(state\.cards\[state\.cards\.length-1\]\.uid,row\.big\|\|row\.thumb\)/);
  assert.match(script, /window\.pendingScanPhoto=\{cardId,big:window\.lastScanBig\|\|null\}/);
  assert.match(script, /showDexPhotos\(/);
});

test("card detail with edit, backup with photos, learned name aliases, live camera, welcome", () => {
  assert.match(script, /async function openCardDetail\(uid\)/);
  assert.match(script, /function editCardRecord\(uid,recordId\)/);
  assert.match(script, /async function exportData\(withPhotos=false\)/);
  assert.match(script, /function learnAlias\(info,cardName\)/);
  assert.match(script, /async function openLiveCamera\(\)/);
  assert.match(html, /Welkom bij Kanto 151/);
  assert.match(html, /niet verbonden aan Nintendo/);
});

test("printing dropdown is wide and prominent (single and batch)", () => {
  assert.match(html, /#regvariant,select\.bprint\{width:100%;min-height:56px;font:800 18px/);
  assert.doesNotMatch(script, /enhancePrintSelect/);
});

test("short printing labels put the distinguishing part first", () => {
  assert.match(script, /function shortPrintLabel\(edition,finish,extra\)/);
  assert.match(script, /'1999-2000 ©'/);
});
