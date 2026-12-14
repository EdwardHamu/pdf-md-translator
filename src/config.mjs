import { readFile, stat } from "node:fs/promises";
import path from "node:path";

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

/**
 * 按优先级合并配置：CLI flags > config.json > .env > 默认值
 */
export function resolveRuntimeOptions(flags = {}, fileConfig = {}) {
  const backend = String(
    pick(flags.backend, fileConfig.backend, process.env.DEFAULT_BACKEND, "api"),
  ).toLowerCase();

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
    input: pick(flags.input, fileConfig.input),
    workdir: pick(flags.workdir, fileConfig.workdir),
    out: pick(flags.out, fileConfig.out),
    pages: pick(flags.pages, fileConfig.pages),
    batchSize: Number(pick(flags["batch-size"], fileConfig.batchSize, process.env.BATCH_SIZE, 5)),
    maxEdge: Number(pick(flags["max-edge"], fileConfig.maxEdge, process.env.RENDER_MAX_EDGE, 1920)),
    overwrite: Boolean(flags.overwrite ?? fileConfig.overwrite ?? false),
    force: Boolean(flags.force ?? fileConfig.force ?? false),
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
