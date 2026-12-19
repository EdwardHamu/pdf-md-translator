import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import JSZip from "jszip";
import { DOMParser } from "@xmldom/xmldom";
import { ColorSpace, PDFDocument } from "mupdf";
import { normalizeEpubOptions } from "./config.mjs";
import { renderEpubPage } from "./epub-page.mjs";

const mime = "application/epub+zip";
const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
const container = `${declaration}
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`;

function escapeXml(value) {
  return value.replace(/[^\x09\x0A\x0D\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function metadata(pdf, items, options, originalName) {
  const title = options.title || pdf.getMetaData("info:Title")?.trim() || options.sourceTitle || path.parse(originalName || "comic.pdf").name;
  const author = options.author || pdf.getMetaData("info:Author")?.trim() || "";
  let direction = options.readingDirection;
  if (direction === "auto") {
    const votes = items.reduce((score, { comic }) => score + ({ rtl: 1, ltr: -1 }[comic.readingDirection] ?? 0), 0);
    direction = votes > 0 || (!votes && /^(ar|fa|he|ur)(-|$)/i.test(options.language)) ? "rtl" : "ltr";
  }
  return { title, author, language: options.language, direction };
}

function publication(pages, { title, author, direction, language }, options) {
  const manifest = pages.map(({ id, href, image }, i) => {
    const cover = !i && options.generateCover ? ' properties="cover-image"' : "";
    return `    <item id="${id}" href="${href}" media-type="application/xhtml+xml"/>
    <item id="img-${id}" href="${image}" media-type="image/${options.imageFormat}"${cover}/>`;
  }).join("\n");
  const modified = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const opf = `${declaration}
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:${randomUUID()}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:language>${escapeXml(language)}</dc:language>
    ${author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : ""}
    <meta property="dcterms:modified">${modified}</meta>
    <meta property="rendition:layout">pre-paginated</meta>
    <meta property="rendition:orientation">auto</meta>
    <meta property="rendition:spread">none</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${manifest}
  </manifest>
  <spine page-progression-direction="${direction}">
${pages.map(({ id }) => `    <itemref idref="${id}"/>`).join("\n")}
  </spine>
</package>`;
  // EPUB 3 always requires a navigation document, even when the detailed TOC is disabled.
  const entries = options.generateToc ? pages : pages.slice(0, 1);
  const nav = `${declaration}
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeXml(language)}">
  <head><title>${escapeXml(title)}</title></head>
  <body><nav epub:type="toc"><h1>${escapeXml(title)}</h1><ol>
${entries.map(({ href, item }) => `    <li><a href="${href}">${options.generateToc ? item.page : escapeXml(title)}</a></li>`).join("\n")}
  </ol></nav></body>
</html>`;
  return { opf, nav };
}

function check(condition, message) {
  if (!condition) throw new Error(`EPUB: ${message}`);
}

function parseXml(source, name) {
  const parser = new DOMParser({ onError: (_level, message) => { throw new Error(`${name}: ${message}`); } });
  return parser.parseFromString(source, "application/xml");
}

function validateBook(zip, opf, nav, pages) {
  const root = parseXml(container, "container.xml").getElementsByTagName("rootfile")[0];
  check(zip.file(root.getAttribute("full-path")), "missing package document");
  const doc = parseXml(opf, "package.opf");
  const ids = new Set();
  for (const node of Array.from(doc.getElementsByTagName("item"))) {
    const id = node.getAttribute("id"), href = node.getAttribute("href");
    check(id && !ids.has(id) && zip.file(`EPUB/${href}`), `invalid manifest item ${id}: ${href}`);
    ids.add(id);
  }
  const spine = Array.from(doc.getElementsByTagName("itemref"), el => el.getAttribute("idref"));
  check(spine.length === pages.length && spine.every((id, i) => ids.has(id) && id === pages[i].id), "invalid spine order");
  const links = Array.from(parseXml(nav, "nav.xhtml").getElementsByTagName("a"));
  check(links.length > 0 && links.every((a, i) => a.getAttribute("href") === pages[i]?.href), "invalid navigation");
}

function validatePage(page, xhtml, width, height) {
  const doc = parseXml(xhtml, page.href);
  const image = doc.getElementsByTagName("img")[0]?.getAttribute("src");
  const viewport = Array.from(doc.getElementsByTagName("meta")).find(el => el.getAttribute("name") === "viewport");
  const size = viewport?.getAttribute("content")?.replace(/\s/g, "").split(",");
  check(doc.documentElement.namespaceURI === "http://www.w3.org/1999/xhtml" && image === `../${page.image}`, `invalid page image: ${page.href}`);
  check(size?.includes(`width=${width}`) && size.includes(`height=${height}`), `invalid viewport: ${page.href}`);
}

async function validateArchive(file, count) {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(58), end = Buffer.alloc(22);
    await handle.read(head, 0, head.length, 0);
    await handle.read(end, 0, end.length, size - end.length);
    check(head.readUInt32LE() === 0x04034b50 && head.readUInt16LE(8) === 0 && head.readUInt16LE(28) === 0 &&
      head.subarray(30).toString() === `mimetype${mime}`, "mimetype must be first, uncompressed and without extra fields");
    check(size < 2 ** 32 && end.readUInt32LE() === 0x06054b50 && end.readUInt16LE(10) === count &&
      end.readUInt32LE(12) + end.readUInt32LE(16) === size - 22, "invalid ZIP directory or ZIP32 size exceeded");
  } finally {
    await handle.close();
  }
}

function render(pdf, page, options, counts) {
  const source = pdf.loadPage(page.item.page - 1);
  let pixmap;
  try {
    const [x0, y0, x1, y1] = source.getBounds();
    const w = x1 - x0, h = y1 - y0, scale = options.maxEdge / Math.max(w, h);
    check(w > 0 && h > 0 && Math.ceil(w * scale) * Math.ceil(h * scale) <= 32_000_000, "invalid page size or more than 32M pixels");
    pixmap = source.toPixmap([scale, 0, 0, scale, -x0 * scale, -y0 * scale], ColorSpace.DeviceRGB, false);
    const width = pixmap.getWidth(), height = pixmap.getHeight();
    const result = renderEpubPage({ ...options, item: page.item, width, height, imageHref: `../${page.image}`,
      pixmap: options.textMode === "replace" ? pixmap : undefined });
    if (options.validate) validatePage(page, result.xhtml, width, height);
    for (const key of Object.keys(counts)) counts[key] += result.counts[key] ?? 0;
    const bytes = options.imageFormat === "jpeg" ? pixmap.asJPEG(options.imageQuality) : pixmap.asPNG();
    return { xhtml: Buffer.from(result.xhtml), image: Buffer.from(bytes) };
  } finally {
    pixmap?.destroy();
    source.destroy();
  }
}

// JSZip consumes adjacent members sequentially. Render lazily to avoid keeping an entire book of PNGs in RAM.
function addPage(zip, pdf, page, options, counts) {
  let parts;
  function* part(key) {
    parts ??= render(pdf, page, options, counts);
    const data = parts[key];
    delete parts[key];
    yield data;
  }
  zip.file(`EPUB/${page.href}`, Readable.from(part("xhtml")), { createFolders: false, compression: "DEFLATE" });
  zip.file(`EPUB/${page.image}`, Readable.from(part("image")), { createFolders: false, compression: "STORE" });
}

/** Rebuild a fixed-layout EPUB from the original PDF and completed OCR, without any model calls. */
export async function exportComicEpub(packageDir, outputPath, options = {}) {
  const opts = normalizeEpubOptions(options);
  const file = path.resolve(outputPath);
  check(/\.epub$/i.test(file), "expected a new .epub path");
  const items = JSON.parse(await readFile(path.join(packageDir, "items.json"), "utf8"));
  const info = await readFile(path.join(packageDir, "pdf.json"), "utf8").then(JSON.parse, err => {
    if (err.code !== "ENOENT") throw err;
    return {};
  });
  const source = await readFile(path.join(packageDir, "source.pdf"));
  if (info.digest) check(createHash("sha256").update(source).digest("hex") === info.digest, "OCR package and source PDF do not match");
  const pdf = new PDFDocument(source);
  let created = false;
  try {
    check(Array.isArray(items) && items.length > 0 && items.length === pdf.countPages(), "incomplete page list");
    check(items.length * 2 + 4 < 65535, "too many pages for ZIP32");
    items.sort((a, b) => a.page - b.page);
    const pages = items.map((item, i) => {
      check(item.page === i + 1 && item.status === "PROCESSED" && Array.isArray(item.comic?.panels) && item.comic.panels.length,
        `missing completed comic OCR for page ${i + 1}`);
      for (const panel of item.comic.panels) {
        check(Array.isArray(panel?.regions) && panel.regions.every(row => typeof row?.source === "string"), `invalid original text on page ${item.page}`);
      }
      const id = `p${String(item.page).padStart(5, "0")}`;
      return { id, item, href: `pages/${id}.xhtml`, image: `images/${id}.${opts.imageFormat === "jpeg" ? "jpg" : "png"}` };
    });
    const book = metadata(pdf, items, opts, info.original_file_name);
    const { opf, nav } = publication(pages, book, opts);
    const zip = new JSZip();
    zip.file("mimetype", mime, { compression: "STORE" });
    zip.file("META-INF/container.xml", container, { createFolders: false });
    zip.file("EPUB/package.opf", opf, { createFolders: false });
    zip.file("EPUB/nav.xhtml", nav, { createFolders: false });
    const counts = { regions: 0, lines: 0, words: 0, skipped: 0 };
    for (const page of pages) addPage(zip, pdf, page, opts, counts);
    if (opts.validate) validateBook(zip, opf, nav, pages);
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(file, "wx");
    created = true;
    await pipeline(zip.generateNodeStream({ streamFiles: false }), handle.createWriteStream());
    check((await stat(file)).size < 2 ** 32, "ZIP32 limit exceeded; reduce maxEdge or use JPEG");
    if (opts.validate) await validateArchive(file, Object.keys(zip.files).length);
    return { outputPath: file, ...book, pages: pages.length, textMode: opts.textMode, counts, validated: opts.validate };
  } catch (error) {
    if (created) await rm(file, { force: true });
    throw error;
  } finally {
    pdf.destroy();
  }
}
