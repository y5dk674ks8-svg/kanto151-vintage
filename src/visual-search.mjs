import { computeQueryDescriptors } from "./visual-features.mjs";
import { VisualIndex } from "./visual-index.mjs";

/**
 * Searches the offline visual index for a perspective-corrected card canvas.
 * Runs in a module Web Worker when available (keeps Safari's UI responsive),
 * otherwise on the main thread. Resolves to null when no index exists for
 * the language (e.g. Japanese: no reference images), never throws for that.
 */
let worker = null, workerBroken = false, nextId = 1;
const pending = new Map();
const mainThreadIndexes = new Map();

function getWorker() {
  if (workerBroken || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL("./visual-worker.mjs", import.meta.url), { type: "module" });
    worker.onmessage = event => {
      const entry = pending.get(event.data.id);
      if (!entry) return;
      pending.delete(event.data.id);
      if (event.data.ok) entry.resolve({ ...event.data.result, timingMs: event.data.timingMs, ranIn: "worker" });
      else entry.reject(new Error(event.data.error));
    };
    worker.onerror = event => {
      workerBroken = true;
      for (const entry of pending.values()) entry.reject(new Error(event.message || "Visuele worker faalde."));
      pending.clear();
      worker = null;
    };
    return worker;
  } catch {
    workerBroken = true;
    return null;
  }
}

function canvasImageData(canvas) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function searchOnMainThread(image, language, baseUrl) {
  if (!mainThreadIndexes.has(language)) mainThreadIndexes.set(language, VisualIndex.load(language, { baseUrl }));
  let index;
  try {
    index = await mainThreadIndexes.get(language);
  } catch (error) {
    mainThreadIndexes.delete(language);
    throw error;
  }
  const started = performance.now();
  const result = index.search(computeQueryDescriptors(image));
  return { ...result, timingMs: performance.now() - started, ranIn: "main-thread" };
}

export async function visualSearch(cardCanvas, language, { baseUrl = new URL("../catalog/", import.meta.url).href } = {}) {
  if (!cardCanvas?.width) return null;
  const image = canvasImageData(cardCanvas);
  const activeWorker = getWorker();
  try {
    if (activeWorker) {
      const id = nextId++;
      const copy = { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) };
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        activeWorker.postMessage({ id, language, baseUrl, image: copy }, [copy.data.buffer]);
      });
    }
    return await searchOnMainThread(image, language, baseUrl);
  } catch (error) {
    if (/HTTP 404|niet beschikbaar/.test(String(error.message))) return null;
    if (activeWorker) {
      // Worker-specific failure (e.g. module workers unsupported): retry once inline.
      workerBroken = true;
      try { return await searchOnMainThread(image, language, baseUrl); } catch (inner) {
        if (/HTTP 404|niet beschikbaar/.test(String(inner.message))) return null;
        throw inner;
      }
    }
    throw error;
  }
}
