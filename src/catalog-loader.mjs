const CACHE_DB = "kanto151-catalog-v1";
const CACHE_STORE = "sets";

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function openCatalogDb() {
  if (typeof indexedDB === "undefined") return null;
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(CACHE_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function cacheGet(key) {
  const db = await openCatalogDb();
  if (!db) return null;
  try {
    return await requestToPromise(db.transaction(CACHE_STORE, "readonly").objectStore(CACHE_STORE).get(key));
  } finally {
    db.close();
  }
}

async function cachePut(key, value) {
  const db = await openCatalogDb();
  if (!db) return;
  try {
    await requestToPromise(db.transaction(CACHE_STORE, "readwrite").objectStore(CACHE_STORE).put(value, key));
  } finally {
    db.close();
  }
}

export function normalizeCardText(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

export function normalizeCollectorNumber(value) {
  let raw = String(value ?? "").trim().toLocaleLowerCase();
  if (!raw) return "";
  raw = raw.split("/")[0].trim();
  if (/^\d+$/.test(raw)) return String(Number(raw));
  return raw.replace(/\s+/g, "");
}

export function textSimilarity(left, right) {
  const a = normalizeCardText(left);
  const b = normalizeCardText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = previous[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      previous[j] = Math.min(previous[j] + 1, previous[j - 1] + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

export function rankCatalogCandidates(records, query = {}) {
  const queryNumber = normalizeCollectorNumber(query.collectorNumber ?? query.number);
  const queryName = String(query.name ?? "");
  const queryDex = Number.isInteger(Number(query.dexId)) ? Number(query.dexId) : null;
  const querySet = normalizeCardText(query.setName ?? query.setId ?? "");
  return records.map(record => {
    const dexMatch = queryDex !== null && record.pokemonDexIds?.includes(queryDex);
    const numberMatch = Boolean(queryNumber) && normalizeCollectorNumber(record.collectorNumber?.raw) === queryNumber;
    const cardNameScore = queryName ? textSimilarity(queryName, record.cardIdentity?.name) : 0;
    const canonicalNameScore = queryName
      ? Math.max(0, ...(record.pokemonNames ?? []).flatMap(names => [
          textSimilarity(queryName, names.en),
          textSimilarity(queryName, names.ja)
        ]))
      : 0;
    const nameScore = Math.max(cardNameScore, canonicalNameScore);
    const nameEvidence = canonicalNameScore > cardNameScore
      ? "Canonieke Pokémonnaam komt overeen"
      : "Kaartnaam komt overeen";
    const setScore = querySet && (
      normalizeCardText(record.set?.name).includes(querySet) ||
      normalizeCardText(record.set?.setId) === querySet
    ) ? 1 : 0;
    const score =
      (dexMatch ? 0.38 : 0) +
      (numberMatch ? 0.34 : 0) +
      (nameScore * 0.22) +
      (setScore * 0.06);
    const evidence = [];
    if (dexMatch) evidence.push("Pokédexnummer komt overeen");
    if (numberMatch) evidence.push("Kaartnummer komt overeen");
    if (nameScore >= 0.8) evidence.push(nameEvidence + " (sterk)");
    else if (nameScore >= 0.45) evidence.push(nameEvidence + " (gedeeltelijk)");
    if (setScore) evidence.push("Set komt overeen");
    return { record, score, evidence };
  }).filter(candidate => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.record.recordId.localeCompare(b.record.recordId));
}

// Known source-data errors, corrected at load time (source files untouched).
// Jungle (base2) was never printed with reverse holos; TCGdex labels the
// regular Unlimited printing of Jungle 45 and 61 as "reverse".
const NO_REVERSE_SETS = new Set(["base2"]);
export function correctKnownSourceErrors(records) {
  for (const record of records) {
    if (!NO_REVERSE_SETS.has(record.set?.setId)) continue;
    for (const printing of record.printings ?? []) {
      if (printing.variant?.finish !== "reverse") continue;
      printing.variant = { ...printing.variant, finish: "normal", edition: printing.variant.edition ?? "Unlimited", other: printing.variant.other ?? null };
      printing.sourceCorrection = "TCGdex 'reverse' corrected: Jungle had no reverse holo printing";
    }
  }
  return records;
}

export class KantoCatalog {
  constructor({ baseUrl = "./catalog/", fetchImpl = null, onProgress = null } = {}) {
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    // Never store the native fetch as a method: calling it as
    // this.fetchImpl(...) makes `this` the catalog, and browsers reject that
    // with "TypeError: Illegal invocation" (the catalog never loaded).
    this.fetchImpl = fetchImpl ?? ((...args) => globalThis.fetch(...args));
    this.onProgress = onProgress;
    this.index = null;
    this.loadedSets = new Map();
  }

  async loadIndex() {
    if (this.index) return this.index;
    const cached = await cacheGet("index").catch(() => null);
    try {
      // Refresh the tiny manifest on every new app session so a deployed catalog
      // update cannot be hidden forever by an old IndexedDB/service-worker cache.
      const response = await this.fetchImpl(this.baseUrl + "index.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("Catalogusindex kon niet worden geladen: HTTP " + response.status);
      this.index = await response.json();
      await cachePut("index", this.index).catch(() => undefined);
      return this.index;
    } catch (error) {
      if (cached) {
        this.index = cached;
        return cached;
      }
      throw error;
    }
  }

  async loadSet(language, setId) {
    const key = language + "/" + setId;
    if (this.loadedSets.has(key)) return this.loadedSets.get(key);
    const index = await this.loadIndex();
    const entry = (index.languages?.[language] ?? []).find(item => item.setId === setId);
    if (!entry) throw new Error("Set niet gevonden in catalogusindex: " + key);
    const version = index.generatedAt ?? "unversioned";
    const cached = await cacheGet(key).catch(() => null);
    if (cached?.version === version && Array.isArray(cached.records)) {
      const records = correctKnownSourceErrors(cached.records);
      this.loadedSets.set(key, records);
      return records;
    }
    const response = await this.fetchImpl(this.baseUrl + entry.path, { cache: "no-cache" });
    if (!response.ok) {
      // An old cached set is better than no offline result, but never silently
      // use it when the network is available and a newer index is known.
      if (cached?.records && Array.isArray(cached.records)) {
        this.loadedSets.set(key, cached.records);
        return cached.records;
      }
      throw new Error("Setbestand kon niet worden geladen: " + entry.path + " (HTTP " + response.status + ")");
    }
    const records = correctKnownSourceErrors(await response.json());
    this.loadedSets.set(key, records);
    await cachePut(key, { version, records }).catch(() => undefined);
    return records;
  }

  async loadLanguage(language, { concurrency = 4 } = {}) {
    const index = await this.loadIndex();
    const sets = index.languages?.[language];
    if (!sets) throw new Error("Niet-ondersteunde catalogustaal: " + language);
    const results = new Array(sets.length);
    let next = 0;
    let completed = 0;
    const worker = async () => {
      while (true) {
        const position = next++;
        if (position >= sets.length) return;
        results[position] = await this.loadSet(language, sets[position].setId);
        completed++;
        this.onProgress?.({ language, completed, total: sets.length, setId: sets[position].setId });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, sets.length) }, worker));
    return results.flat().concat(await this.loadTrainers(language));
  }

  async search(language, query, { limit = 30 } = {}) {
    const records = await this.loadLanguage(language);
    return rankCatalogCandidates(records, query).slice(0, limit);
  }

  /**
   * Trainer cards (catalog/trainers/<language>/*.json). Optional: a missing
   * trainer index simply yields no trainer records.
   */
  async loadTrainers(language) {
    const key = "trainers/" + language;
    if (this.loadedSets.has(key)) return this.loadedSets.get(key);
    let records = [];
    try {
      const response = await this.fetchImpl(this.baseUrl + "trainers/index.json", { cache: "no-cache" });
      if (response.ok) {
        const index = await response.json();
        for (const entry of index.languages?.[language] ?? []) {
          const file = await this.fetchImpl(this.baseUrl + entry.path, { cache: "no-cache" });
          if (file.ok) records = records.concat(await file.json());
        }
      }
    } catch { records = []; }
    this.loadedSets.set(key, records);
    return records;
  }

  /** Printed set totals / numbering style (catalog/set-metadata.json); null when absent. */
  async loadSetMetadata() {
    if (this.setMetadata !== undefined) return this.setMetadata;
    const cached = await cacheGet("set-metadata").catch(() => null);
    try {
      const response = await this.fetchImpl(this.baseUrl + "set-metadata.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      this.setMetadata = await response.json();
      await cachePut("set-metadata", this.setMetadata).catch(() => undefined);
    } catch {
      this.setMetadata = cached ?? null;
    }
    return this.setMetadata;
  }

  /** Pokémon symbol-area patches for reprinted artwork; optional. */
  async loadSymbolPatches() {
    if (this.symbolPatches !== undefined) return this.symbolPatches;
    try {
      const response = await this.fetchImpl(this.baseUrl + "visual/symbol-patches-en.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      this.symbolPatches = await response.json();
    } catch { this.symbolPatches = null; }
    return this.symbolPatches;
  }

  /** Trainer set-symbol templates (catalog/trainer-symbols.json); optional. */
  async loadTrainerSymbols() {
    if (this.trainerSymbols !== undefined) return this.trainerSymbols;
    const cached = await cacheGet("trainer-symbols").catch(() => null);
    try {
      const response = await this.fetchImpl(this.baseUrl + "trainer-symbols.json", { cache: "no-cache" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      this.trainerSymbols = await response.json();
      await cachePut("trainer-symbols", this.trainerSymbols).catch(() => undefined);
    } catch {
      this.trainerSymbols = cached ?? null;
    }
    return this.trainerSymbols;
  }

  async clearMemoryCache() {
    this.setMetadata = undefined;
    this.loadedSets.clear();
    this.index = null;
  }
}
