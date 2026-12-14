import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";

function isPortableRelativePath(member) {
  if (!member || member.startsWith("/") || member.includes("\\") || member.includes("\0")) {
    return false;
  }
  const parts = member.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

async function collectFiles(root, directory = root) {
  const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(root, fullPath)));
    } else if (entry.isFile()) {
      const member = path.relative(root, fullPath).split(path.sep).join("/");
      if (!isPortableRelativePath(member)) {
        throw new Error(`Invalid package path: ${member}`);
      }
      files.push({ member, path: fullPath });
    } else {
      throw new Error(`Unsupported package member: ${entry.name}`);
    }
  }
  return files;
}

/**
 * 将目录封装为 .generic 通用包（ZIP STORE 模式）。
 */
export async function packGeneric(directory, output, { overwrite = false } = {}) {
  const resolvedDir = path.resolve(directory);
  const resolvedOutput = path.resolve(output);

  if (!overwrite) {
    try {
      await stat(resolvedOutput);
      throw new Error(`Package output already exists: ${resolvedOutput}`);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  const files = await collectFiles(resolvedDir);
  const zip = new JSZip();
  for (const file of files) {
    const content = await readFile(file.path);
    zip.file(file.member, content, { compression: "STORE" });
  }

  await mkdir(path.dirname(resolvedOutput), { recursive: true });
  const tempPath = `${resolvedOutput}.${randomUUID()}.tmp`;
  try {
    const buffer = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
    await writeFile(tempPath, buffer);
    await rename(tempPath, resolvedOutput);
    return { output_path: resolvedOutput, members: files.length };
  } finally {
    await rm(tempPath, { force: true });
  }
}

/**
 * 解包 .generic 通用包到目标目录（原子展开，防止半成品）。
 */
export async function unpackGeneric(source, directory, { overwrite = false } = {}) {
  const resolvedSource = path.resolve(source);
  const resolvedDir = path.resolve(directory);

  if (!overwrite) {
    try {
      await stat(resolvedDir);
      throw new Error(`Package output directory already exists: ${resolvedDir}`);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  } else {
    await rm(resolvedDir, { recursive: true, force: true });
  }

  await mkdir(path.dirname(resolvedDir), { recursive: true });
  const tempDir = `${resolvedDir}.${randomUUID()}.tmp`;
  try {
    await mkdir(tempDir, { recursive: true });
    const zipData = await readFile(resolvedSource);
    const zip = await JSZip.loadAsync(zipData);
    const members = [];

    for (const [name, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      if (!isPortableRelativePath(name)) {
        throw new Error(`Unsafe zip member path: ${name}`);
      }
      const targetPath = path.join(tempDir, name);
      await mkdir(path.dirname(targetPath), { recursive: true });
      const content = await entry.async("nodebuffer");
      await writeFile(targetPath, content);
      members.push(name);
    }

    await rename(tempDir, resolvedDir);
    return { directory: resolvedDir, members };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
