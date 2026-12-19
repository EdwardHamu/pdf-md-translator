import { isDeepStrictEqual } from "node:util";

const precision = { region: 0, line: 1, word: 2 };

// Execution and scheduling are not attributes of the OCR result. Keep all
// other settings by default so a future recognition option invalidates safely.
function recognitionOptions({ concurrency, regionBatchSize, stageCache, ...settings }) {
  return Object.fromEntries(Object.entries(settings).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function decode(signature) {
  if (typeof signature !== "string") return null;
  try {
    const saved = JSON.parse(signature);
    if (!saved?.settings || typeof saved.settings !== "object" || Array.isArray(saved.settings)) return null;
    if (saved.version === undefined && !["agy", "pi", "api"].includes(saved.backend)) return null;
    if (saved.version !== undefined && saved.version !== 2) return null;
    return saved;
  } catch {
    return null;
  }
}

export function executionOf(comic) {
  if (comic?.execution) return comic.execution;
  const legacy = decode(comic?.signature);
  if (!legacy?.backend) return null;
  const { backend, model = null, provider, effort, thinking } = legacy;
  return { backend, model, provider, effort, thinking };
}

export function comicResumePlan(items, { digest, settings, maxEdge, targetLang, coordinateLevel, execution, baseUrl, force }) {
  const options = recognitionOptions(settings);
  const signature = JSON.stringify({ version: 2, digest, settings: options, maxEdge, targetLang, coordinateLevel });
  const compatible = new Set();
  // V1 checkpoint files contain only a hash. Reconstruct possible keys from
  // the exact serialized signatures in this package, never by skipping checks.
  const legacy = new Map();
  function remember(raw, backend) {
    legacy.set(raw, [raw, backend === "api" ? baseUrl : null]);
  }
  const { backend, model, provider, effort, thinking } = execution;
  const oldSettings = { ...settings, concurrency: undefined, stageCache: undefined };
  remember(JSON.stringify({ settings: oldSettings, maxEdge, targetLang, backend, model: model || undefined,
    provider: backend === "pi" ? provider : null, effort, thinking,
    coordinateLevel: coordinateLevel === "region" ? undefined : coordinateLevel }), backend);

  for (const raw of new Set(items.map(item => item.comic?.signature))) {
    const saved = decode(raw);
    if (!saved || (saved.version === 2 && saved.digest !== digest) || saved.maxEdge !== maxEdge ||
        saved.targetLang !== targetLang || !isDeepStrictEqual(recognitionOptions(saved.settings), options)) continue;
    const level = saved.coordinateLevel ?? "region";
    if (!Object.hasOwn(precision, level) || precision[level] < precision[coordinateLevel]) continue;
    compatible.add(raw);
    if (!saved.version && level === coordinateLevel) remember(raw, saved.backend);
  }
  compatible.add(signature);
  function reusable(item) {
    return item?.status === "PROCESSED" && compatible.has(item.comic?.signature) &&
      item.comic.targetLang === targetLang && item.comic.panels?.length > 0 &&
      Array.isArray(item.comic.panels) && item.comic.panels.every(panel => Array.isArray(panel?.regions)) &&
      typeof item.dst === "string";
  }
  function checkpointKeys(item) {
    const identity = [digest, signature, item.width, item.height];
    const legacyIdentities = Array.from(legacy.values(), ([raw, url]) => [digest, raw, item.width, item.height, url]);
    return { identity, legacyIdentities };
  }
  return { signature, reusable, checkpointKeys, pendingItems: items.filter(item => force || !reusable(item)) };
}
