import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { Font, Matrix, PDFDocument } from "mupdf";
import { originalTextRuns } from "./epub-page.mjs";
import { validBox } from "./comic-coordinates.mjs";

const hex = n => n.toString(16).padStart(4, "0");
const number = n => Number(n.toFixed(6)).toString();
const compact = s => s.normalize("NFC").replace(/\s+/gu, "");

// Assign CIDs by Unicode scalar, not glyph. Different characters can share a
// glyph (including .notdef) and must still copy/search as distinct text.
function makeFont(pdf) {
  const font = new Font("zh-Hans");
  const chars = new Map();
  function encode(text) {
    let bytes = "", advance = 0;
    for (const char of text) {
      if (!chars.has(char)) {
        if (chars.size >= 65535) throw new Error("OCR font CID capacity exceeded");
        const gid = font.encodeCharacter(char.codePointAt(0)) || font.encodeCharacter(0x3f);
        const width = Math.round(1000 * font.advanceGlyph(gid)) || 500;
        chars.set(char, { cid: chars.size + 1, gid, width });
      }
      const glyph = chars.get(char);
      bytes += hex(glyph.cid);
      advance += glyph.width / 1000;
    }
    return { bytes, advance };
  }
  const ref = pdf.addFont(font);
  function finish() {
    const mapping = Buffer.alloc(2 * (chars.size + 1));
    const widths = [], pairs = [];
    for (const [char, { cid, gid, width }] of chars) {
      mapping.writeUInt16BE(gid, cid * 2);
      widths.push(width);
      const utf16 = Buffer.from(char, "utf16le").swap16().toString("hex");
      pairs.push(`<${hex(cid)}> <${utf16}>`);
    }
    const cmap = ["/CIDInit /ProcSet findresource begin 12 dict begin begincmap",
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /ComicOCR-UCS def /CMapType 2 def", "1 begincodespacerange <0000> <ffff> endcodespacerange"];
    for (let i = 0; i < pairs.length; i += 100) {
      const group = pairs.slice(i, i + 100);
      cmap.push(`${group.length} beginbfchar`, ...group, "endbfchar");
    }
    cmap.push("endcmap CMapName currentdict /CMap defineresource pop end end");
    const descendant = ref.get("DescendantFonts", 0);
    descendant.put("CIDToGIDMap", pdf.addStream(mapping, {}));
    descendant.put("W", [1, widths]);
    ref.put("ToUnicode", pdf.addStream(cmap.join("\n"), {}));
    descendant.destroy();
  }
  return { ref, encode, finish, destroy() { ref.destroy(); font.destroy(); } };
}

// OCR coordinates are in the displayed crop box, Y down. Transform the text
// baseline back to PDF user space, including /Rotate, /UserUnit and offsets.
function emitRun(run, geometry, font, commands) {
  const { width, height, x0, y0, inverse } = geometry;
  const [l, t, r, b] = run.box;
  const w = (r - l) * width / 1000, h = (b - t) * height / 1000;
  const cx = x0 + (l + r) * width / 2000, cy = y0 + (t + b) * height / 2000;
  const vertical = run.direction.mode?.startsWith("vertical");
  const angle = (run.direction.angle + (vertical ? 90 : 0)) * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const lines = run.text.trim().split(/\r\n?|\n/).map(s => s.replace(/\s+/gu, " ").trim()).filter(Boolean);
  const encoded = lines.map(font.encode);
  if (!encoded.length) return;
  let inline = w, block = h;
  if (Math.abs(cos) < 1e-6) [inline, block] = [h, w];
  else if (Math.abs(sin) > 1e-6) {
    const ratio = encoded.reduce((max, line) => Math.max(max, line.advance), 0) / (1.308 * lines.length);
    block = Math.min(w / (ratio * Math.abs(cos) + Math.abs(sin)), h / (ratio * Math.abs(sin) + Math.abs(cos)));
    inline = ratio * block;
  }
  const lineHeight = block / lines.length;
  for (const [i, { bytes, advance }] of encoded.entries()) {
    const sx = inline / advance, sy = lineHeight / 1.308;
    const index = run.direction.mode === "vertical-lr" ? lines.length - 1 - i : i;
    const offset = (index - lines.length / 2) * lineHeight + 1.042 * sy;
    const tm = Matrix.concat([cos * sx, sin * sx, sin * sy, -cos * sy,
      cx - cos * inline / 2 - sin * offset, cy - sin * inline / 2 + cos * offset], inverse);
    commands.push(`${tm.map(number).join(" ")} Tm <${bytes}> Tj`);
  }
}

function copyDictionary(pdf, source) {
  const copy = pdf.newDictionary();
  source.forEach((value, key) => { copy.put(key, value); value.destroy(); });
  source.destroy();
  return copy;
}

function attach(pdf, page, font, commands) {
  const object = page.getObject();
  // Inherited/shared dictionaries must not be changed in place.
  const resources = copyDictionary(pdf, object.getInheritable("Resources"));
  const fonts = copyDictionary(pdf, resources.get("Font"));
  let name = "ComicOCR";
  while (!fonts.get(name).isNull()) name += "_";
  fonts.put(name, font.ref);
  resources.put("Font", fonts);
  object.put("Resources", resources);
  const original = object.get("Contents");
  const streams = pdf.newArray();
  // Put the invisible text first: its graphics state is independent of any
  // transforms, clipping or unbalanced q/Q in the original drawing stream.
  const layer = pdf.addStream(`q\nBT\n/${name} 1 Tf\n3 Tr\n${commands.join("\n")}\nET\nQ\n`, {});
  streams.push(layer);
  if (original.isArray()) original.forEach(value => { streams.push(value); value.destroy(); });
  else if (!original.isNull()) streams.push(original);
  object.put("Contents", streams);
  for (const resource of [layer, streams, original, fonts, resources, object]) resource.destroy();
}

function overlay(pdf, item, font, summary) {
  const page = pdf.loadPage(item.page - 1);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const width = x1 - x0, height = y1 - y0;
    const geometry = { x0, y0, width, height, inverse: Matrix.invert(page.getTransform()) };
    const commands = [];
    const existing = page.toStructuredText("");
    let originalText;
    try { originalText = compact(existing.asText()); } finally { existing.destroy(); }
    const regions = item.comic.panels.flatMap(panel => panel.regions);
    const source = regions.map(region => compact(region.source)).join("");
    if (source && originalText.includes(source)) {
      summary.existingTextPages++;
      return;
    }
    for (const region of regions) {
      if (!region.source.trim()) { summary.counts.unreadable++; continue; }
      if (!validBox(region.box)) throw new Error(`Invalid OCR box on page ${item.page}, region ${region.id}`);
      const runs = originalTextRuns(region, summary.coordinateLevel, width, height);
      for (const run of runs) {
        emitRun(run, geometry, font, commands);
        summary.counts[`${run.level}s`]++;
      }
    }
    if (commands.length) {
      attach(pdf, page, font, commands);
      summary.textPages++;
    }
  } finally {
    page.destroy();
  }
}

/** Add selectable, invisible original-language OCR without rendering the source PDF to images. */
export async function exportOcrPdf(packageDir, outputPath, { coordinateLevel = "word" } = {}) {
  if (!["word", "line", "region"].includes(coordinateLevel)) throw new Error("Invalid OCR coordinateLevel");
  if (!/\.pdf$/i.test(outputPath)) throw new Error("Expected a new .pdf path");
  const output = path.resolve(outputPath);
  const source = await readFile(path.join(packageDir, "source.pdf"));
  const items = JSON.parse(await readFile(path.join(packageDir, "items.json"), "utf8"));
  const meta = JSON.parse(await readFile(path.join(packageDir, "pdf.json"), "utf8"));
  if (meta.digest && createHash("sha256").update(source).digest("hex") !== meta.digest) throw new Error("OCR package and source PDF do not match");
  const pdf = new PDFDocument(source);
  let font, data;
  try {
    if (pdf.needsPassword()) throw new Error("The source PDF needs a password");
    const pages = pdf.countPages();
    if (!Array.isArray(items) || !pages || pages !== items.length) throw new Error("Incomplete OCR page list");
    items.sort((a, b) => a.page - b.page);
    for (const [i, item] of items.entries()) {
      if (item.page !== i + 1 || item.status !== "PROCESSED" || !Array.isArray(item.comic?.panels) || !item.comic.panels.length ||
          !item.comic.panels.every(p => Array.isArray(p?.regions) && p.regions.every(r => typeof r?.source === "string"))) {
        throw new Error(`Missing completed comic OCR for page ${i + 1}`);
      }
    }
    const summary = { outputPath: output, pages, coordinateLevel, textPages: 0, existingTextPages: 0,
      counts: { words: 0, lines: 0, regions: 0, unreadable: 0 } };
    font = makeFont(pdf);
    for (const item of items) overlay(pdf, item, font, summary);
    if (summary.textPages) {
      font.finish();
      data = pdf.saveToBuffer(pdf.canBeSavedIncrementally() ? "incremental,compress" : "compress");
    }
    await mkdir(path.dirname(output), { recursive: true });
    const handle = await open(output, "wx");
    try {
      try { await handle.writeFile(data ? Buffer.from(data.asUint8Array()) : source); }
      finally { await handle.close(); }
    } catch (err) {
      await rm(output, { force: true });
      throw err;
    }
    return summary;
  } finally {
    data?.destroy();
    font?.destroy();
    pdf.destroy();
  }
}
