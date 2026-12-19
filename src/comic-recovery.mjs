import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { atomicJson } from "./comic-stages.mjs";
import { reconcileReview } from "./comic-match.mjs";

const flatten = panels => panels.flatMap(panel => panel.regions);

// Keep the structured backend response BEFORE page/region validation. Exclude CLI stdout/stderr.
export async function archiveReview(directory, page, stage, result, recovery) {
  if (!directory) return;
  const file = `logs/review/page-${page}/${stage}-${Date.now()}-${randomUUID()}.json`;
  const output = path.join(directory, file);
  await mkdir(path.dirname(output), { recursive: true });
  const { _raw, ...payload } = result ?? {};
  await atomicJson(output, payload);
  recovery.responses.push(file);
}

// Find the panel by surviving neighbours first, then by the original panel's geometry.
function restore(panels, prior, recovered) {
  const current = new Map(flatten(panels).map(row => [row.id, row]));
  for (const original of prior) {
    for (const [index, row] of original.regions.entries()) {
      const replacement = recovered.get(row.id);
      if (!replacement) continue;
      const after = original.regions.slice(index + 1).find(r => current.has(r.id));
      const before = original.regions.slice(0, index).reverse().find(r => current.has(r.id));
      const anchor = current.get((after ?? before)?.id);
      if (anchor) {
        const list = panels.find(p => p.regions.includes(anchor)).regions;
        list.splice(list.indexOf(anchor) + (after ? 0 : 1), 0, replacement);
      } else {
        const distance = panel => panel.box.reduce((s, v, i) => s + Math.abs(v - original.box[i]), 0);
        const nearest = panels.reduce((a, b) => distance(a) <= distance(b) ? a : b);
        nearest.regions.push(replacement);
      }
      current.set(row.id, replacement);
    }
  }
}

export async function recoverReview({ prior, reviewed, retry, validate, recovery, batchSize }) {
  const { panels, missing, events } = reconcileReview(prior, reviewed);
  recovery.events.push(...events);
  if (!missing.length) return panels;
  const byId = new Map(flatten(prior).map(row => [row.id, row]));
  const restored = new Map();
  for (let start = 0; start < missing.length; start += batchSize) {
    const ids = missing.slice(start, start + batchSize);
    const rows = ids.map(id => byId.get(id));
    recovery.events.push({ action: "retry", ids });
    let response;
    try {
      response = await retry(rows);
    } catch (error) {
      // A bad structured answer is recoverable. Do not mask storage, authorization or launch errors.
      if (error.code || /401|403|429|Failed to launch|permission denied|unauthorized/i.test(error.message)) throw error;
      recovery.events.push({ action: "retry-error", ids, reason: error.message.slice(0, 300) });
    }
    const candidates = Array.isArray(response?.regions) ? response.regions : [];
    for (const row of rows) {
      const matches = candidates.filter(candidate => candidate?.id === row.id);
      if (matches.length === 1) {
        try {
          const result = validate(matches[0], row);
          if (result.source && !result.uncertain) {
            restored.set(row.id, result);
            recovery.events.push({ action: "recovered", id: row.id });
            continue;
          }
        } catch (error) {
          recovery.events.push({ action: "invalid-retry", id: row.id, reason: error.message });
        }
      }
      // Do not replace a high-resolution draft with an uncertain guess, or erase it in typesetting.
      restored.set(row.id, { ...row, uncertain: true });
      recovery.events.push({ action: "fallback", id: row.id, reason: "复核缺失，补读未确认，保留精读原文" });
    }
  }
  restore(panels, prior, restored);
  return panels;
}
