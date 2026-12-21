import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { normalizeUmiOcr } from "./umi-ocr.mjs";
import { normalizePageDetection } from "./page-detection.mjs";

async function fileExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * 加载配置文件。
 * 查找顺序：显式 --config > cwd/config.json > 项目根目录/config.json
 */
export async function loadConfigFile(explicitConfigPath = null, projectRoot = process.cwd()) {
  if (explicitConfigPath) {
    const resolved = path.resolve(explicitConfigPath);
    const raw = await readFile(resolved, "utf8");
    return { path: resolved, data: JSON.parse(raw) };
  }

  const candidates = [
    path.resolve(process.cwd(), "config.json"),
    path.resolve(projectRoot, "config.json"),
  ];
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (await fileExists(candidate)) {
      const raw = await readFile(candidate, "utf8");
      return { path: candidate, data: JSON.parse(raw) };
    }
  }
  return { path: null, data: {} };
}

function pick(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return null;
}

export function resolveContentFilterFallback(backend, config, fallbackModel) {
  if (config == null || config === false) return null;
  if (typeof config !== "object" || Array.isArray(config) ||
      (config.enabled !== undefined && typeof config.enabled !== "boolean")) {
    throw new Error("Invalid contentFilterFallback configuration");
  }
  if (config.enabled === false) return null;
  const { cooldownMinutes = 15, backends = { pi: "agy", agy: "pi", api: "pi" } } = config;
  if (!Number.isSafeInteger(cooldownMinutes) || cooldownMinutes < 1 || cooldownMinutes > 1440) {
    throw new Error("contentFilterFallback.cooldownMinutes must be 1..1440");
  }
  const names = ["api", "pi", "agy"];
  if (!backends || typeof backends !== "object" || Array.isArray(backends) ||
      Object.entries(backends).some(([from, to]) => !names.includes(from) || !names.includes(to) || to === from)) {
    throw new Error("contentFilterFallback.backends must map distinct api, pi or agy backends");
  }
  const target = backends[backend];
  if (!target) return null;
  const envKey = target === "api" ? "OPENAI_MODEL" : target.toUpperCase() + "_MODEL";
  return { backend: target, cooldownMinutes, model: pick(fallbackModel?.[target], process.env[envKey], target === "api" ? "gpt-4o" : null) };
}

const comicToggles = [
  "detectHandwriting",
  "detectOutsideBubbleText",
  "detectSoundEffects",
  "regionRecognition",
  "tileScan",
  "refineReviewAdditions",
  "pixelCalibration",
  "stageCache",
  "secondPassReview",
  "markUncertainText",
];

export function normalizeComicOptions(comic = {}) {
  const readingDirection = String(comic.readingDirection ?? "auto").toLowerCase();
  if (!["auto", "rtl", "ltr"].includes(readingDirection)) {
    throw new Error("Invalid comic.readingDirection (--reading-direction): expected auto, rtl or ltr");
  }
  const refineStrategy = comic.refineStrategy ?? "auto";
  if (typeof refineStrategy !== "string" || !["auto", "all"].includes(refineStrategy.toLowerCase())) {
    throw new Error("Invalid comic.refineStrategy (--refine-strategy): expected auto or all");
  }
  const regionBatchSize = comic.regionBatchSize ?? 6;
  if (!Number.isInteger(regionBatchSize) || regionBatchSize < 1 || regionBatchSize > 12) {
    throw new Error("comic.regionBatchSize (--region-batch-size) must be an integer from 1 to 12");
  }
  const concurrency = comic.concurrency ?? 2;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("comic.concurrency (--concurrency) must be an integer from 1 to 8");
  }
  const options = { readingDirection, refineStrategy: refineStrategy.toLowerCase(), regionBatchSize, concurrency };
  for (const key of comicToggles) {
    const value = comic[key] ?? true;
    if (typeof value !== "boolean") throw new Error(`comic.${key} must be a boolean`);
    options[key] = value;
  }
  return options;
}

// Execution policy only: changes must not invalidate already validated OCR.
export function normalizeJsonRecovery(options = {}) {
  const { retries = 1, modelRepair = true, reviewFallback = true } = options;
  if (!Number.isInteger(retries) || retries < 0 || retries > 3) throw new Error("jsonRecovery.retries must be an integer from 0 to 3");
  if (typeof modelRepair !== "boolean" || typeof reviewFallback !== "boolean") {
    throw new Error("jsonRecovery.modelRepair and reviewFallback must be booleans");
  }
  return { retries, modelRepair, reviewFallback };
}

export function normalizeEpubOptions(epub = {}) {
  if (!epub || typeof epub !== "object" || Array.isArray(epub)) throw new Error("epub must be an object");
  function choice(key, allowed, flag = "") {
    const value = epub[key] ?? allowed[0];
    if (typeof value !== "string" || !allowed.includes(value.toLowerCase())) {
      throw new Error(`Invalid epub.${key}${flag}: expected ${allowed.join(" or ")}`);
    }
    return value.toLowerCase();
  }

  const options = {
    layout: choice("layout", ["fixed"]),
    textSource: choice("textSource", ["original"]),
    textMode: choice("textMode", ["transparent", "debug", "replace"], " (--text-mode)"),
    coordinateLevel: choice("coordinateLevel", ["word", "line", "region"], " (--coordinate-level)"),
    imageFormat: choice("imageFormat", ["png", "jpeg"]),
    readingDirection: choice("readingDirection", ["auto", "rtl", "ltr"]),
    imageQuality: epub.imageQuality ?? 95,
    maxEdge: epub.maxEdge ?? 4096,
  };
  if (!Number.isInteger(options.imageQuality) || options.imageQuality < 1 || options.imageQuality > 100) {
    throw new Error("epub.imageQuality must be an integer from 1 to 100");
  }
  if (!Number.isSafeInteger(options.maxEdge) || options.maxEdge <= 0) {
    throw new Error("epub.maxEdge must be a positive integer");
  }
  for (const key of ["enabled", "autoFontSize", "autoWritingMode", "generateCover", "generateToc", "validate"]) {
    const value = epub[key] ?? (key !== "enabled");
    if (typeof value !== "boolean") throw new Error(`epub.${key} must be a boolean`);
    options[key] = value;
  }
  for (const key of ["title", "author", "language", "out", "sourceTitle"]) {
    const value = epub[key] ?? "";
    if (typeof value !== "string") throw new Error(`epub.${key} must be a string`);
    options[key] = value.trim();
  }
  options.language ||= "und";
  try {
    Intl.getCanonicalLocales(options.language);
  } catch {
    throw new Error("Invalid epub.language (--language): expected a language tag such as ja or zh-Hans");
  }
  if (options.out && !/\.epub$/i.test(options.out)) throw new Error("Expected --epub-out <output.epub>");
  return options;
}

/**
 * 按优先级合并配置：CLI flags > config.json > .env > 默认值
 */
export function resolveRuntimeOptions(flags = {}, fileConfig = {}) {
  const backend = String(
    pick(flags.backend, fileConfig.backend, process.env.DEFAULT_BACKEND, "api"),
  ).toLowerCase();

  const recovery = fileConfig.jsonRecovery ?? {};
  const retries = flags["json-retries"] ?? recovery.retries;
  const jsonRecovery = normalizeJsonRecovery({
    retries: typeof retries === "string" && /^\d+$/.test(retries) ? Number(retries) : retries,
    modelRepair: flags["model-json-repair"] ?? recovery.modelRepair,
    reviewFallback: flags["review-fallback"] ?? recovery.reviewFallback,
  });
  const epubCfg = fileConfig.epub ?? {};
  if (typeof epubCfg !== "object" || Array.isArray(epubCfg)) throw new Error("epub must be an object");
  // Only the standalone export-epub command opts in; legacy config must not switch modes.
  const epubEnabled = flags.epub ?? false;
  const mode = String(pick(flags.mode, epubEnabled ? "comic" : fileConfig.mode, "document")).toLowerCase();
  if (!["document", "comic"].includes(mode)) {
    throw new Error("Invalid --mode: expected document or comic");
  }
  if (epubEnabled && mode !== "comic") throw new Error("--epub requires --mode comic");
  const ocrCfg = fileConfig.ocrPdf ?? {};
  if (typeof ocrCfg !== "object" || Array.isArray(ocrCfg)) throw new Error("ocrPdf must be an object");
  const enabled = flags["ocr-pdf"] ?? ocrCfg.enabled ?? true;
  if (typeof enabled !== "boolean") throw new Error("ocrPdf.enabled must be a boolean");
  const level = flags["coordinate-level"] ?? ocrCfg.coordinateLevel ?? "word";
  if (typeof level !== "string" || !["word", "line", "region"].includes(level.toLowerCase())) {
    throw new Error("Invalid ocrPdf.coordinateLevel (--coordinate-level): expected word, line or region");
  }
  const out = flags["ocr-out"] ?? ocrCfg.out ?? "";
  if (typeof out !== "string" || (out && !/\.pdf$/i.test(out.trim()))) throw new Error("Expected --ocr-out <output.pdf>");
  const ocrPdf = { enabled: mode === "comic" && enabled && !epubEnabled, coordinateLevel: level.toLowerCase(), out: out.trim() };
  const comicCfg = fileConfig.comic ?? {};
  const epubRender = epubEnabled ? epubCfg : {};
  const regionBatchSize = flags["region-batch-size"];
  const comic = normalizeComicOptions({
    ...comicCfg,
    readingDirection: flags["reading-direction"] ?? epubRender.readingDirection ?? comicCfg.readingDirection,
    refineStrategy: flags["refine-strategy"] ?? comicCfg.refineStrategy,
    regionBatchSize: typeof regionBatchSize === "string" ? Number(regionBatchSize) : regionBatchSize ?? comicCfg.regionBatchSize,
    concurrency: typeof flags.concurrency === "string" ? Number(flags.concurrency) : flags.concurrency ?? comicCfg.concurrency,
    tileScan: flags["tile-scan"] ?? comicCfg.tileScan,
    refineReviewAdditions: flags["refine-review-additions"] ?? comicCfg.refineReviewAdditions,
    pixelCalibration: flags["pixel-calibration"] ?? comicCfg.pixelCalibration,
    stageCache: flags["stage-cache"] ?? comicCfg.stageCache,
  });
  const typeset = flags.typeset ?? (!epubEnabled && mode === "comic" && (comicCfg.typeset ?? false));
  if (typeof typeset !== "boolean") throw new Error("comic.typeset must be a boolean");
  const edge = mode === "comic"
    ? pick(flags["max-edge"], epubRender.maxEdge, comicCfg.maxEdge, 4096)
    : pick(flags["max-edge"], fileConfig.maxEdge, process.env.RENDER_MAX_EDGE, 1920);
  const maxEdge = typeof edge === "string" ? Number(edge) : edge;
  if (!Number.isSafeInteger(maxEdge) || maxEdge <= 0) {
    throw new Error("Invalid maxEdge (--max-edge): expected a positive integer");
  }

  const epub = normalizeEpubOptions({
    ...epubCfg,
    enabled: epubEnabled,
    readingDirection: comic.readingDirection,
    maxEdge: mode === "comic" ? maxEdge : undefined,
    textMode: flags["text-mode"] ?? epubCfg.textMode,
    coordinateLevel: flags["coordinate-level"] ?? epubCfg.coordinateLevel,
    title: flags.title ?? epubCfg.title,
    author: flags.author ?? epubCfg.author,
    language: flags.language ?? epubCfg.language,
    out: flags["epub-out"] ?? epubCfg.out,
  });
  if (flags.target === true) throw new Error("Expected --target <language>");

  const apiCfg = fileConfig.api ?? {};
  const agyCfg = fileConfig.agy ?? {};
  const piCfg = fileConfig.pi ?? {};

  const backendModel =
    backend === "agy"
      ? pick(flags.model, agyCfg.model, fileConfig.model, process.env.AGY_MODEL)
      : backend === "pi"
        ? pick(flags.model, piCfg.model, fileConfig.model, process.env.PI_MODEL)
        : pick(flags.model, apiCfg.model, fileConfig.model, process.env.OPENAI_MODEL, "gpt-4o");

  return {
    backend,
    umiOcr: normalizeUmiOcr(fileConfig.umiOcr),
    pageDetection: normalizePageDetection(fileConfig.pageDetection),
    fallback: resolveContentFilterFallback(backend, fileConfig.contentFilterFallback,
      { api: apiCfg.model, pi: piCfg.model, agy: agyCfg.model }),
    input: pick(flags.input, fileConfig.input),
    workdir: pick(flags.workdir, fileConfig.workdir),
    out: pick(flags.out, fileConfig.out),
    pages: pick(flags.pages, fileConfig.pages),
    mode,
    comic,
    ocrPdf,
    epub,
    typeset,
    comicOut: pick(flags["comic-out"], comicCfg.out),
    batchSize: mode === "comic" ? 1 : Number(pick(flags["batch-size"], fileConfig.batchSize, process.env.BATCH_SIZE, 5)),
    maxEdge,
    overwrite: Boolean(flags.overwrite ?? fileConfig.overwrite ?? false),
    force: Boolean(flags.force ?? fileConfig.force ?? false),
    jsonRecovery,
    includePageMarkers: Boolean(flags["page-markers"] ?? fileConfig.pageMarkers ?? false),
    extractImages: Boolean(flags["extract-images"] ?? fileConfig.extractImages ?? true),
    targetLang: flags.target === false ? null : pick(flags.target, fileConfig.targetLang),
    model: backendModel,
    apiKey: pick(flags["api-key"], apiCfg.apiKey, process.env.OPENAI_API_KEY),
    baseUrl: pick(flags["base-url"], apiCfg.baseUrl, process.env.OPENAI_BASE_URL, "https://api.openai.com/v1"),
    agyBin: pick(flags["agy-bin"], agyCfg.bin, process.env.AGY_BIN, "agy"),
    effort: pick(flags.effort, agyCfg.effort),
    piBin: pick(
      flags["pi-bin"],
      piCfg.bin,
      process.env.PI_BIN,
      process.platform === "win32" ? "pi.cmd" : "pi",
    ),
    provider: pick(flags.provider, piCfg.provider, process.env.PI_PROVIDER),
    thinking: pick(flags.thinking, piCfg.thinking),
  };
}
