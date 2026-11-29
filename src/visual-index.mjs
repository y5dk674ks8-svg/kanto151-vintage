import {
  DESCRIPTOR_VERSION,
  compareQueryToReference,
  deserializeDescriptor
} from "./visual-features.mjs";

/**
 * Offline visual reference index: precomputed descriptors for every catalog
 * record with a reference image (catalog/visual/<language>.json).
 *
 * Unlike the legacy visual-match.mjs (which fetches remote images for at
 * most 12 OCR-selected candidates), this searches the WHOLE language catalog,
 * so the correct card can enter the candidate list even when OCR fails.
 */
export class VisualIndex {
  constructor(payload) {
    if (payload?.descriptorVersion !== DESCRIPTOR_VERSION) {
      throw new Error("Visuele index heeft een andere descriptorversie (" + payload?.descriptorVersion + " ≠ " + DESCRIPTOR_VERSION + ").");
    }
    this.language = payload.language;
    this.generatedAt = payload.generatedAt ?? null;
    this.entries = payload.records.map(entry => ({
      recordId: entry.recordId,
      artGroup: entry.artGroup ?? entry.recordId,
      descriptor: deserializeDescriptor(entry.descriptor)
    }));
    this.byRecordId = new Map(this.entries.map(entry => [entry.recordId, entry]));
    const counts = new Map();
    for (const entry of this.entries) counts.set(entry.artGroup, (counts.get(entry.artGroup) ?? 0) + 1);
    this.sharedGroups = new Set([...counts].filter(([, count]) => count > 1).map(([group]) => group));
    // recordId -> artGroup, only for artworks shared by several records.
    this.groupOf = Object.fromEntries(this.entries.filter(entry => this.sharedGroups.has(entry.artGroup)).map(entry => [entry.recordId, entry.artGroup]));
  }

  static async load(language, { baseUrl = "./catalog/", fetchImpl = (...args) => globalThis.fetch(...args) } = {}) {
    const response = await fetchImpl(baseUrl.replace(/\/?$/, "/") + "visual/" + language + ".json");
    if (!response.ok) throw new Error("Visuele index niet beschikbaar (HTTP " + response.status + ").");
    return new VisualIndex(await response.json());
  }

  has(recordId) {
    return this.byRecordId.has(recordId);
  }

  artGroupOf(recordId) {
    return this.byRecordId.get(recordId)?.artGroup ?? null;
  }

  /**
   * Scores every reference. Returns entries sorted by score with their rank
   * and a per-query normalised margin (z-score against the whole catalog):
   * a raw similarity of 0.8 means nothing on its own, but being 4σ above the
   * catalog distribution is meaningful for this particular photo.
   */
  search(queryDescriptors, { weights } = {}) {
    const scored = this.entries.map(entry => {
      const match = compareQueryToReference(queryDescriptors, entry.descriptor, weights);
      return { recordId: entry.recordId, artGroup: entry.artGroup, score: match.score, components: match.components, frameIndex: match.frameIndex };
    });
    scored.sort((a, b) => b.score - a.score || a.recordId.localeCompare(b.recordId));
    let mean = 0;
    for (const item of scored) mean += item.score;
    mean /= Math.max(1, scored.length);
    let variance = 0;
    for (const item of scored) variance += (item.score - mean) ** 2;
    const std = Math.sqrt(variance / Math.max(1, scored.length)) || 1;
    scored.forEach((item, index) => {
      item.rank = index + 1;
      item.z = (item.score - mean) / std;
    });
    // Best result per shared artwork: reprints / holo+non-holo pairs get the
    // same visual evidence, even if one reference scan ranks lower.
    const groupBest = {};
    for (const item of scored) {
      if (!this.sharedGroups.has(item.artGroup)) continue;
      if (!groupBest[item.artGroup]) groupBest[item.artGroup] = { score: item.score, z: item.z, rank: item.rank, recordId: item.recordId };
    }
    // Best score achieved by a DIFFERENT artwork: the real visual margin.
    const top = scored[0];
    const otherArt = scored.find(item => item.artGroup !== top?.artGroup);
    return {
      results: scored,
      groupOf: this.groupOf,
      groupBest,
      top: top ?? null,
      artMargin: top && otherArt ? top.score - otherArt.score : null,
      artMarginZ: top && otherArt ? top.z - otherArt.z : null
    };
  }
}
