import { duplicateRegion } from "./comic-match.mjs";

const tiles = [[0, 0, 600, 600], [400, 0, 1000, 600], [0, 400, 600, 1000], [400, 400, 1000, 1000]];
const kinds = ["dialogue", "thought", "caption", "handwriting", "sfx", "other"];
const object = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const regionSchema = object({
  tile: { type: "integer", minimum: 1, maximum: tiles.length },
  box: { type: "array", items: { type: "number", minimum: 0, maximum: 1000 }, minItems: 4, maxItems: 4 },
  kind: { type: "string", enum: kinds },
  source: { type: "string" }, translation: { type: "string" }, uncertain: { type: "boolean" },
});

function tileSchema(page) {
  return object({ pages: {
    type: "array", minItems: 1, maxItems: 1,
    items: object({ page: { type: "integer", enum: [page] }, regions: { type: "array", items: regionSchema } }),
  } });
}

function tilePrompt(page, targetLang) {
  const example = { tile: 1, box: [100, 120, 180, 240], kind: "dialogue", source: "…", translation: targetLang ? "…" : "", uncertain: false };
  return [
    `独立逐图搜寻所有可见文字，特别检查小字、边角和背景。四张图是同一物理页 page=${page} 的重叠局部，依次为 tile=1 左上、2 右上、3 左下、4 右下。只能返回这一页，不要每张图返回一页。`,
    "每个气泡或独立字组一条，重叠处选看得最完整的一张，不要猜测被裁掉的内容。没有文字返回 regions:[]。",
    "每个 box 以其 tile 图片左上角为原点，局部宽高各归一到 1000，格式 [左,上,右,下]，紧贴文字笔画。禁止使用整页坐标或像素。",
    `本轮仅返回简化区域，不输出 panels、id、lines、words、writingMode 或 angle。kind 取 ${kinds.join("|")}。结构：${JSON.stringify({ pages: [{ page, regions: [example] }] })}`,
  ].join("\n");
}

function validBox(box) {
  return Array.isArray(box) && box.length === 4 && box.every(n => Number.isFinite(n) && n >= 0 && n <= 1000)
    && box[0] < box[2] && box[1] < box[3];
}

function detection(row, targetLang) {
  if (!Number.isInteger(row?.tile) || row.tile < 1 || row.tile > tiles.length || !validBox(row.box)) {
    throw new Error("漫画分块 tile 编号或坐标无效");
  }
  if (!kinds.includes(row.kind) || typeof row.source !== "string" || typeof row.translation !== "string" || typeof row.uncertain !== "boolean") {
    throw new Error("漫画分块文字区域无效");
  }
  const source = row.source.trim();
  const translation = targetLang ? row.translation.trim() : "";
  if (!row.uncertain && (!source || (targetLang && !translation))) throw new Error("漫画分块缺少文字");
  const tile = tiles[row.tile - 1];
  const box = row.box.map((n, i) => {
    const axis = i % 2;
    return tile[axis] + (tile[axis + 2] - tile[axis]) * n / 1000;
  });
  if (!validBox(box)) throw new Error("漫画分块转换后坐标无效");
  return { box, source, translation, uncertain: row.uncertain, kind: row.kind };
}

const area = box => (box[2] - box[0]) * (box[3] - box[1]);
const overlap = (a, b, i) => Math.max(0, Math.min(a[i + 2], b[i + 2]) - Math.max(a[i], b[i]));
const intersection = (a, b) => overlap(a, b, 0) * overlap(a, b, 1);
const center = (box, i) => (box[i] + box[i + 2]) / 2;

function textKey(source) {
  const compact = source.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
  return compact.replace(/\p{P}/gu, "") || compact;
}

function duplicate(a, b) {
  const shared = intersection(a.box, b.box);
  if (!shared) return false;
  const small = Math.min(area(a.box), area(b.box));
  const large = Math.max(area(a.box), area(b.box));
  // Two OCR passes may disagree completely about the same glyphs. A tiny
  // inscription inside a much larger box, however, can be independent text.
  if (shared >= small * 0.65 && shared >= large * 0.4) return true;
  const x = textKey(a.source);
  const y = textKey(b.source);
  if (x === y) return shared >= small * 0.2;
  return (shared >= small * 0.5 && x && y && (x.includes(y) || y.includes(x))) || duplicateRegion(a, b);
}

function nearestPanel(panels, box) {
  const x = center(box, 0), y = center(box, 1);
  let best, bestOverlap = -1, bestDistance = Infinity;
  for (const panel of panels) {
    const [left, top, right, bottom] = panel.box;
    const shared = intersection(panel.box, box);
    // Measure to the rectangle, not its center: panels can be very unequal.
    const distance = Math.hypot(Math.max(0, left - x, x - right), Math.max(0, top - y, y - bottom));
    if (shared > bestOverlap || (shared === bestOverlap && distance < bestDistance)) {
      best = panel;
      bestOverlap = shared;
      bestDistance = distance;
    }
  }
  return best;
}

function precedes(a, b, rtl) {
  const sameRow = overlap(a, b, 1) >= Math.min(a[3] - a[1], b[3] - b[1]) / 2;
  const dx = center(a, 0) - center(b, 0);
  if (sameRow && dx) return rtl ? dx > 0 : dx < 0;
  return center(a, 1) < center(b, 1);
}

export async function scanComicTiles({ page, panels, targetLang, image, request, readingDirection }) {
  if (!Number.isSafeInteger(page) || page < 1 || !Array.isArray(panels) || !panels.length) throw new Error("漫画分块缺少有效页面或分镜");
  const ids = new Set();
  const known = [];
  let last = 0;
  for (const panel of panels) {
    if (!validBox(panel?.box) || !Array.isArray(panel.regions)) throw new Error("漫画分镜无效");
    for (const row of panel.regions) {
      if (!Number.isSafeInteger(row?.id) || row.id < 1 || ids.has(row.id) || !validBox(row.box) || typeof row.source !== "string") {
        throw new Error("漫画原区域 ID、坐标或原文无效");
      }
      ids.add(row.id);
      last = Math.max(last, row.id);
      known.push(row);
    }
  }

  const paths = [];
  for (const [i, box] of tiles.entries()) paths.push(await image(`-tile-${i + 1}`, box, 2048));
  const result = await request("tiles", tilePrompt(page, targetLang), paths, tileSchema(page));
  if (result?.page !== page || !Array.isArray(result.regions)) throw new Error("漫画分块返回页码或区域列表无效");
  // Validate the entire batch before mutation. Prefer complete readings over
  // clipped fragments; never replace an existing layout region or its ID.
  const candidates = result.regions.map(row => detection(row, targetLang)).filter(row => row.source);
  candidates.sort((a, b) => b.source.length - a.source.length || a.uncertain - b.uncertain || area(b.box) - area(a.box));
  const added = [];
  for (const row of candidates) {
    if (known.some(other => duplicate(row, other))) continue;
    do { last = last === Number.MAX_SAFE_INTEGER ? 1 : last + 1; } while (ids.has(last));
    const region = { id: last, ...row };
    ids.add(last);
    added.push(last);
    known.push(region);
    // Preserve the relative order of the layout pass, even on irregular pages.
    const { regions } = nearestPanel(panels, region.box);
    const index = regions.findIndex(other => precedes(region.box, other.box, readingDirection === "rtl"));
    regions.splice(index < 0 ? regions.length : index, 0, region);
  }
  return added;
}
