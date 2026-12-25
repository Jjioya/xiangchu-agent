// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { validateImageBuffer } from "./image-utils.mjs";

/** 单张表情包上传默认大小上限（2MB） */
export const MAX_STICKER_BYTES = 2 * 1024 * 1024;

export const STICKER_MANIFEST_FILE = "stickers.json";

const STICKER_IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];

/**
 * @typedef {Object} StickerManifestEntry
 * @property {string} id
 * @property {string} name
 * @property {string} fileName
 * @property {string} meaning
 * @property {string} mimeType
 * @property {number} size
 * @property {number} createdAt
 */

/**
 * @typedef {Object} ResolvedSticker
 * @property {string} id
 * @property {string} name
 * @property {string} fileName
 * @property {string} meaning
 * @property {string} filePath
 * @property {string} mimeType
 * @property {number} size
 */

/**
 * 检查名称或 ID 是否包含路径穿越或非法路径字符
 * @param {string} raw
 * @returns {boolean}
 */
function hasUnsafePathChars(raw) {
  const s = String(raw ?? "");
  if (!s || !s.trim()) return true;
  if (s.includes("..") || s.includes("/") || s.includes("\\") || s.includes("\0")) {
    return true;
  }
  if (/^[a-zA-Z]:/.test(s) || s.includes(":")) {
    return true;
  }
  return false;
}

/**
 * 清理表情包展示名与备注文本
 * @param {string} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function cleanStickerLabel(raw, maxLen = 60) {
  return String(raw || "")
    .replace(/[\r\n\0]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * 从配置中解析表情包目录（优先 stickers.dir，兼容 images.whitelistDir）
 * @param {import('../types.mjs').RuntimeConfig | null | undefined} runtimeConfig
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveStickersDirFromConfig(runtimeConfig, projectRoot = process.cwd()) {
  const raw =
    runtimeConfig?.stickers?.dir ||
    runtimeConfig?.images?.whitelistDir ||
    "config/stickers";
  return path.isAbsolute(raw) ? raw : path.resolve(projectRoot, raw);
}

/**
 * 确保表情包白名单目录与 stickers.json 元数据清单存在
 * @param {string} stickersDir
 * @returns {string}
 */
export function ensureStickerLibrary(stickersDir) {
  const absDir = path.resolve(stickersDir);
  if (!fs.existsSync(absDir)) {
    fs.mkdirSync(absDir, { recursive: true });
  }
  const manifestPath = path.join(absDir, STICKER_MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) {
    const initial = { version: 1, stickers: [] };
    fs.writeFileSync(manifestPath, `${JSON.stringify(initial, null, 2)}\n`, "utf8");
  }
  return absDir;
}

/**
 * 读取 stickers.json 清单（容错处理损坏或缺失文件）
 * @param {string} stickersDir
 * @returns {StickerManifestEntry[]}
 */
export function readStickerManifest(stickersDir) {
  const absDir = path.resolve(stickersDir);
  const manifestPath = path.join(absDir, STICKER_MANIFEST_FILE);
  if (!fs.existsSync(manifestPath)) {
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.stickers)
        ? parsed.stickers
        : [];
    /** @type {StickerManifestEntry[]} */
    const result = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const fileName = String(item.fileName || "").trim();
      if (!fileName || fileName.startsWith(".") || hasUnsafePathChars(fileName)) {
        continue;
      }
      const id = String(item.id || fileName).trim();
      if (!id || id.startsWith(".") || hasUnsafePathChars(id)) {
        continue;
      }
      const name = cleanStickerLabel(
        String(item.name || path.basename(fileName, path.extname(fileName))),
        40
      );
      result.push({
        id,
        name: name || id,
        fileName,
        meaning: cleanStickerLabel(String(item.meaning || ""), 120),
        mimeType: String(item.mimeType || ""),
        size: Number(item.size || 0),
        createdAt: Number(item.createdAt || 0),
      });
    }
    return result;
  } catch {
    return [];
  }
}

/**
 * 写入 stickers.json 清单
 * @param {string} stickersDir
 * @param {StickerManifestEntry[]} entries
 */
function writeStickerManifest(stickersDir, entries) {
  const absDir = ensureStickerLibrary(stickersDir);
  const manifestPath = path.join(absDir, STICKER_MANIFEST_FILE);
  const payload = {
    version: 1,
    stickers: entries,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

/**
 * 校验目录内具体文件名并读取合法图片信息（严防路径穿越与符号链接逃逸）
 * @param {string} baseDir
 * @param {string} fileName
 * @returns {{ filePath: string, fileName: string, mimeType: string, size: number } | null}
 */
function verifyStickerFileInDir(baseDir, fileName) {
  if (!fileName || fileName.startsWith(".") || hasUnsafePathChars(fileName)) {
    return null;
  }
  const absBase = path.resolve(baseDir);
  if (!fs.existsSync(absBase)) return null;

  const candidatePath = path.resolve(absBase, fileName);
  if (!candidatePath.startsWith(`${absBase}${path.sep}`)) {
    return null;
  }

  let realBase;
  let realCandidate;
  try {
    realBase = fs.realpathSync(absBase);
    realCandidate = fs.realpathSync(candidatePath);
  } catch {
    return null;
  }
  if (!realCandidate.startsWith(`${realBase}${path.sep}`)) {
    return null;
  }

  let buf;
  try {
    const stat = fs.statSync(realCandidate);
    if (!stat.isFile()) return null;
    buf = fs.readFileSync(realCandidate);
  } catch {
    return null;
  }

  const check = validateImageBuffer(buf);
  if (!check.ok) return null;

  return {
    filePath: realCandidate,
    fileName,
    mimeType: check.mimeType,
    size: check.size,
  };
}

/**
 * 列出当前白名单目录中所有可用表情包（合并 stickers.json 元数据与目录内直接放置的图片）
 * @param {string} stickersDir
 * @returns {Array<StickerManifestEntry & { url: string }>}
 */
export function listStickers(stickersDir) {
  const absDir = path.resolve(stickersDir);
  if (!fs.existsSync(absDir)) {
    return [];
  }

  const manifestEntries = readStickerManifest(absDir);
  /** @type {Set<string>} */
  const seenFiles = new Set();
  /** @type {Array<StickerManifestEntry & { url: string }>} */
  const items = [];

  for (const entry of manifestEntries) {
    const verified = verifyStickerFileInDir(absDir, entry.fileName);
    if (!verified) continue;
    seenFiles.add(verified.fileName.toLowerCase());
    items.push({
      id: entry.id,
      name: entry.name,
      fileName: verified.fileName,
      meaning: entry.meaning,
      mimeType: verified.mimeType,
      size: verified.size,
      createdAt: entry.createdAt || 0,
      url: `/api/stickers/${encodeURIComponent(entry.id)}`,
    });
  }

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(absDir);
  } catch {
    dirEntries = [];
  }

  for (const fileName of dirEntries) {
    if (fileName.startsWith(".") || fileName.toLowerCase() === STICKER_MANIFEST_FILE) {
      continue;
    }
    const ext = path.extname(fileName).toLowerCase();
    if (!STICKER_IMAGE_EXTS.includes(ext)) continue;
    if (seenFiles.has(fileName.toLowerCase())) continue;

    const verified = verifyStickerFileInDir(absDir, fileName);
    if (!verified) continue;
    seenFiles.add(fileName.toLowerCase());
    const stem = path.basename(fileName, ext);
    items.push({
      id: fileName,
      name: stem,
      fileName: verified.fileName,
      meaning: "",
      mimeType: verified.mimeType,
      size: verified.size,
      createdAt: 0,
      url: `/api/stickers/${encodeURIComponent(fileName)}`,
    });
  }

  return items;
}

/**
 * 按 ID、表情名称或白名单文件名安全查找表情包（严防路径穿越）
 * @param {string} rawQuery
 * @param {string} stickersDir
 * @returns {ResolvedSticker | null}
 */
export function resolveSticker(rawQuery, stickersDir) {
  if (!stickersDir || !rawQuery) return null;
  const trimmed = String(rawQuery).trim();
  if (!trimmed || trimmed.startsWith(".") || hasUnsafePathChars(trimmed)) {
    return null;
  }

  const absDir = path.resolve(stickersDir);
  if (!fs.existsSync(absDir)) return null;

  const lowerQuery = trimmed.toLowerCase();
  const manifestEntries = readStickerManifest(absDir);

  // 1. 优先匹配 stickers.json 清单中的 id / name / fileName
  const manifestMatch =
    manifestEntries.find((e) => e.id === trimmed) ??
    manifestEntries.find((e) => e.name === trimmed) ??
    manifestEntries.find((e) => e.fileName === trimmed) ??
    manifestEntries.find(
      (e) =>
        e.id.toLowerCase() === lowerQuery ||
        e.name.toLowerCase() === lowerQuery ||
        e.fileName.toLowerCase() === lowerQuery
    );

  if (manifestMatch) {
    const verified = verifyStickerFileInDir(absDir, manifestMatch.fileName);
    if (verified) {
      return {
        id: manifestMatch.id,
        name: manifestMatch.name,
        fileName: verified.fileName,
        meaning: manifestMatch.meaning,
        filePath: verified.filePath,
        mimeType: verified.mimeType,
        size: verified.size,
      };
    }
  }

  // 2. 兼容目录内直接放置的裸图片文件（带或不带扩展名）
  let dirEntries;
  try {
    dirEntries = fs.readdirSync(absDir);
  } catch {
    return null;
  }

  const hasKnownExt = STICKER_IMAGE_EXTS.includes(path.extname(trimmed).toLowerCase());
  /** @type {string | null} */
  let matchedFile = null;

  if (hasKnownExt) {
    if (dirEntries.includes(trimmed)) {
      matchedFile = trimmed;
    } else {
      matchedFile = dirEntries.find((e) => e.toLowerCase() === lowerQuery) ?? null;
    }
  } else {
    for (const ext of STICKER_IMAGE_EXTS) {
      const exactCandidate = `${trimmed}${ext}`;
      if (dirEntries.includes(exactCandidate)) {
        matchedFile = exactCandidate;
        break;
      }
      const ciMatch = dirEntries.find(
        (e) => e.toLowerCase() === exactCandidate.toLowerCase()
      );
      if (ciMatch) {
        matchedFile = ciMatch;
        break;
      }
    }
  }

  if (!matchedFile) return null;
  const verified = verifyStickerFileInDir(absDir, matchedFile);
  if (!verified) return null;

  const stem = path.basename(verified.fileName, path.extname(verified.fileName));
  return {
    id: verified.fileName,
    name: stem,
    fileName: verified.fileName,
    meaning: "",
    filePath: verified.filePath,
    mimeType: verified.mimeType,
    size: verified.size,
  };
}

/**
 * 上传并收藏新表情包至白名单目录，校验图片/GIF 魔数与 <= 2MB 大小上限
 * @param {string} stickersDir
 * @param {{
 *   buffer: Buffer,
 *   name?: string,
 *   meaning?: string,
 *   originalFileName?: string,
 *   maxBytes?: number
 * }} input
 * @returns {{
 *   ok: true,
 *   sticker: StickerManifestEntry & { url: string }
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function saveStickerToLibrary(stickersDir, input) {
  const maxBytes = input.maxBytes ?? MAX_STICKER_BYTES;
  const check = validateImageBuffer(input.buffer, maxBytes);
  if (!check.ok) {
    return {
      ok: false,
      statusCode: check.statusCode,
      error: check.error,
    };
  }

  const rawName = String(input.name || "").trim();
  if (rawName && hasUnsafePathChars(rawName)) {
    return {
      ok: false,
      statusCode: 400,
      error: "非法表情名称（禁止包含路径字符）",
    };
  }

  const fallbackStem = input.originalFileName
    ? path.basename(
        String(input.originalFileName).replace(/[\r\n\0<>:"/\\|?*]+/g, "_"),
        path.extname(String(input.originalFileName))
      )
    : "";
  const id = `stk_${crypto.randomBytes(6).toString("hex")}`;
  const displayName =
    cleanStickerLabel(rawName || fallbackStem, 40) || `表情_${id.slice(-4)}`;
  const meaning = cleanStickerLabel(String(input.meaning || ""), 120);
  const fileName = `${id}${check.ext}`;

  const absDir = ensureStickerLibrary(stickersDir);
  const targetPath = path.join(absDir, fileName);
  fs.writeFileSync(targetPath, input.buffer, { mode: 0o644 });

  /** @type {StickerManifestEntry} */
  const entry = {
    id,
    name: displayName,
    fileName,
    meaning,
    mimeType: check.mimeType,
    size: check.size,
    createdAt: Date.now(),
  };

  const existing = readStickerManifest(absDir);
  existing.push(entry);
  writeStickerManifest(absDir, existing);

  return {
    ok: true,
    sticker: {
      ...entry,
      url: `/api/stickers/${encodeURIComponent(entry.id)}`,
    },
  };
}
