import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { containsBlocked } from "./blocked-output.mjs";

const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export async function atomicJson(file, value) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2), { flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

// A checkpoint contains validated, plain OCR data only. Neither credentials nor raw CLI logs belong here.
export function pageCheckpoints({ directory, page, identity, legacyIdentities = [], execution, enabled, force }) {
  const root = path.join(directory, ".comic-cache", `page-${page}`);
  const version = hash([1, identity]);
  const oldVersions = legacyIdentities.map(old => hash([1, old]));
  const stats = { requests: 0, cacheHits: 0 };
  const sources = {};
  async function run(stage, input, perform) {
    if (!enabled) return perform();
    const file = path.join(root, `${stage}.json`);
    const key = hash([version, stage, input]);
    if (!force) {
      try {
        const record = JSON.parse(await readFile(file, "utf8"));
        const legacyIndex = record?.key === key ? -1 : oldVersions.findIndex(old => record?.key === hash([old, stage, input]));
        if ((record?.key === key || legacyIndex >= 0) && record.data && record.checksum === hash(record.data) && !containsBlocked(record.data)) {
          if (legacyIndex >= 0) {
            const { backend, model = null } = JSON.parse(legacyIdentities[legacyIndex][1]);
            sources[stage] = { backend, model };
          } else if (record.execution) sources[stage] = record.execution;
          stats.cacheHits++;
          return record.data;
        }
      } catch (err) {
        if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
      }
    }
    const data = await perform();
    await mkdir(root, { recursive: true });
    const source = typeof execution === "function" ? execution(stage) : execution;
    await atomicJson(file, { key, data, checksum: hash(data), execution: source });
    return data;
  }
  return { run, stats, sources, clear: () => rm(root, { recursive: true, force: true }) };
}

// Stop dispatching after failure, but let in-flight work checkpoint before temporary PNGs are deleted.
export async function runBatches(batches, concurrency, perform) {
  let next = 0, failure;
  async function worker() {
    while (!failure && next < batches.length) {
      const index = next++;
      try {
        await perform(batches[index], index);
      } catch (error) {
        failure ??= error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
  if (failure) throw failure;
}

export function needsRefinement(row, level, item, maxEdge) {
  if (row.uncertain || !row.source || ["handwriting", "sfx"].includes(row.kind)) return true;
  if (level !== "region" && !row.lines?.length) return true;
  if (level === "word" && row.lines.some(line => !line.words?.length)) return true;
  // Estimate legibility at the model's overview resolution, not at the magnified crop resolution.
  const scale = Math.min(maxEdge, 2048) / Math.max(item.width, item.height) / 1000;
  const lines = row.lines?.length ? row.lines : [row];
  return lines.some(line => {
    const [x, y, right, bottom] = line.box;
    const width = (right - x) * item.width * scale, height = (bottom - y) * item.height * scale;
    const count = Math.max(1, [...(line.text ?? row.source).replace(/\s/gu, "")].length);
    return Math.min(width, height) < 28 || width * height / count < 400;
  });
}
