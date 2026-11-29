// Module Web Worker: computes the query descriptor and searches the offline
// visual index off the main thread. The index is loaded once per worker.
import { computeQueryDescriptors } from "./visual-features.mjs";
import { VisualIndex } from "./visual-index.mjs";

const indexes = new Map();

async function getIndex(language, baseUrl) {
  if (!indexes.has(language)) indexes.set(language, VisualIndex.load(language, { baseUrl }));
  try {
    return await indexes.get(language);
  } catch (error) {
    indexes.delete(language);
    throw error;
  }
}

self.onmessage = async event => {
  const { id, language, baseUrl, image } = event.data;
  try {
    const started = performance.now();
    const index = await getIndex(language, baseUrl);
    const queries = computeQueryDescriptors(image);
    const search = index.search(queries);
    // Only the top of the list is needed by the ranker; keep the message small.
    self.postMessage({
      id, ok: true,
      result: { ...search, results: search.results.slice(0, 200) },
      timingMs: performance.now() - started
    });
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error?.message ?? error) });
  }
};
