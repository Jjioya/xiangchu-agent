// @ts-check

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { validateImageBuffer } from "./image-utils.mjs";
import { ensureStickerLibrary, resolveSticker } from "./sticker-store.mjs";

/** 单份入站文档默认大小上限（15MB） */
export const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;

/** 允许的入站文档扩展名白名单 */
export const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".pdf",
  ".epub",
  ".json",
  ".csv",
]);

/** 常见扩展名到 MIME 类型映射 */
export const EXTENSION_TO_MIME = {
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".epub": "application/epub+zip",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const STICKER_IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];
const IMG_TAG_RE = /`?\[(?:sticker|img)\s*[:：]\s*([^\]]*)\]`?/gi;

/**
 * 检查文件名或路径片段是否包含路径穿越或非法路径字符
 * @param {string} rawName
 * @returns {boolean}
 */
export function hasPathTraversal(rawName) {
  const s = String(rawName ?? "");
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
 * 清理安全展示文件名（在通过路径穿越检查后调用）
 * @param {string} rawName
 * @param {string} [fallback]
 * @returns {string}
 */
export function sanitizeSafeFileName(rawName, fallback = "file.txt") {
  const cleaned = String(rawName || "")
    .replace(/[\r\n\0<>:"/\\|?*]+/g, "_")
    .trim();
  return cleaned.slice(0, 100) || fallback;
}

/**
 * 根据扩展名推导 MIME 类型
 * @param {string} fileNameOrExt
 * @returns {string}
 */
export function getMimeTypeForFile(fileNameOrExt) {
  const ext = fileNameOrExt.startsWith(".")
    ? fileNameOrExt.toLowerCase()
    : path.extname(String(fileNameOrExt || "")).toLowerCase();
  return /** @type {Record<string, string>} */ (EXTENSION_TO_MIME)[ext] || "application/octet-stream";
}

/**
 * 校验入站文档上传：防路径穿越、限制大小（默认 <= 15MB）、校验扩展名白名单及基础容器魔数
 *
 * @param {Buffer} buf
 * @param {string} rawFileName
 * @param {number} [maxBytes]
 * @returns {{
 *   ok: true,
 *   ext: string,
 *   mimeType: string,
 *   fileName: string,
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function validateDocumentUpload(buf, rawFileName, maxBytes = MAX_DOCUMENT_BYTES) {
  const nameStr = String(rawFileName || "").trim();
  if (hasPathTraversal(nameStr)) {
    return {
      ok: false,
      statusCode: 400,
      error: "非法文件名或检测到路径穿越字符",
    };
  }

  const ext = path.extname(nameStr).toLowerCase();
  if (!ext || !ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      statusCode: 400,
      error: `不支持的文档扩展名 "${ext || "(无)"}"（仅支持 .txt / .md / .pdf / .epub / .json / .csv）`,
    };
  }

  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: "文件内容为空",
    };
  }

  if (buf.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      error: `文件大小超过上限（最大允许 ${limitMb}MB）`,
    };
  }

  if (ext === ".pdf") {
    const head = buf.subarray(0, Math.min(buf.length, 1024)).toString("latin1");
    if (!head.includes("%PDF-")) {
      return {
        ok: false,
        statusCode: 400,
        error: "PDF 文件头校验失败（缺少 %PDF- 标识）",
      };
    }
  } else if (ext === ".epub") {
    const isZip =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      (buf[2] === 0x03 || buf[2] === 0x05) &&
      (buf[3] === 0x04 || buf[3] === 0x06);
    if (!isZip) {
      return {
        ok: false,
        statusCode: 400,
        error: "EPUB 文件头校验失败（非有效 ZIP/EPUB 容器）",
      };
    }
  }

  return {
    ok: true,
    ext,
    mimeType: getMimeTypeForFile(ext),
    fileName: sanitizeSafeFileName(nameStr, `document${ext}`),
    size: buf.length,
  };
}

/**
 * 解码 HTML 常见实体并清理 HTML/XHTML 标签
 * @param {string} html
 * @returns {string}
 */
function stripHtmlToText(html) {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(?:p|div|h[1-6]|li|tr|br|section|article|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * 纯原生零依赖解析 ZIP 中央目录并读取指定条目（支持 Stored=0 与 Deflate=8）
 * @param {Buffer} zipBuf
 * @param {{ maxEntries?: number, maxTotalDecompressedBytes?: number }} [opts]
 * @returns {Map<string, Buffer>}
 */
export function readZipEntries(zipBuf, opts = {}) {
  const maxEntries = opts.maxEntries ?? 200;
  const maxTotalBytes = opts.maxTotalDecompressedBytes ?? 8 * 1024 * 1024;
  /** @type {Map<string, Buffer>} */
  const entries = new Map();

  // 查找 End of Central Directory (0x06054b50)
  const minOffset = Math.max(0, zipBuf.length - 65557);
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (
      zipBuf[i] === 0x50 &&
      zipBuf[i + 1] === 0x4b &&
      zipBuf[i + 2] === 0x05 &&
      zipBuf[i + 3] === 0x06
    ) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP/EPUB: EOCD signature not found");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  let pos = cdOffset;
  const cdEnd = Math.min(zipBuf.length, cdOffset + cdSize);
  let totalDecompressed = 0;

  for (let idx = 0; idx < totalEntries && idx < maxEntries && pos + 46 <= cdEnd; idx += 1) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      break;
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    const entryName = zipBuf
      .subarray(pos + 46, pos + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!entryName || entryName.endsWith("/")) continue;
    if (totalDecompressed + uncompressedSize > maxTotalBytes) {
      continue;
    }

    if (localHeaderOffset + 30 > zipBuf.length) continue;
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) continue;

    const rawSlice = zipBuf.subarray(dataStart, dataEnd);
    /** @type {Buffer | null} */
    let decoded = null;
    if (method === 0) {
      decoded = rawSlice;
    } else if (method === 8) {
      try {
        decoded = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxTotalBytes });
      } catch {
        decoded = null;
      }
    }

    if (decoded) {
      totalDecompressed += decoded.length;
      entries.set(entryName, decoded);
    }
  }

  return entries;
}

/**
 * 纯原生提取 EPUB 文本内容（按 OPF spine 顺序或 XHTML 路径顺序）
 * @param {Buffer} epubBuf
 * @returns {string}
 */
export function extractTextFromEpubBuffer(epubBuf) {
  const entries = readZipEntries(epubBuf);

  /** @type {string[]} */
  let orderedHtmlPaths = [];

  // 尝试定位 OPF 文件以按阅读顺序提取章节
  const opfEntry = Array.from(entries.keys()).find((k) => k.toLowerCase().endsWith(".opf"));
  if (opfEntry) {
    const opfXml = entries.get(opfEntry)?.toString("utf8") || "";
    const opfDir = path.posix.dirname(opfEntry);
    /** @type {Map<string, string>} */
    const idToHref = new Map();
    const itemRe = /<item\b([^>]+)>/gi;
    let m;
    while ((m = itemRe.exec(opfXml)) !== null) {
      const attrs = m[1];
      const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
      const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (idMatch && hrefMatch) {
        const resolved =
          opfDir && opfDir !== "."
            ? path.posix.normalize(path.posix.join(opfDir, decodeURIComponent(hrefMatch[1])))
            : path.posix.normalize(decodeURIComponent(hrefMatch[1]));
        idToHref.set(idMatch[1], resolved);
      }
    }

    const itemrefRe = /<itemref\b[^>]*\bidref\s*=\s*["']([^"']+)["'][^>]*>/gi;
    while ((m = itemrefRe.exec(opfXml)) !== null) {
      const href = idToHref.get(m[1]);
      if (href && entries.has(href)) {
        orderedHtmlPaths.push(href);
      }
    }
  }

  if (orderedHtmlPaths.length === 0) {
    orderedHtmlPaths = Array.from(entries.keys())
      .filter((k) => /\.(?:xhtml|html|htm)$/i.test(k))
      .sort();
  }

  /** @type {string[]} */
  const chunks = [];
  for (const htmlPath of orderedHtmlPaths) {
    const buf = entries.get(htmlPath);
    if (!buf) continue;
    const text = stripHtmlToText(buf.toString("utf8"));
    if (text) chunks.push(text);
  }

  return chunks.join("\n\n").trim();
}

/**
 * 解码 PDF 字面量字符串 (...) 中的转义序列
 * @param {string} raw
 * @returns {string}
 */
function decodePdfLiteralString(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    if (i + 1 >= raw.length) break;
    const next = raw[i + 1];
    if (next === "n") {
      out += "\n";
      i += 1;
    } else if (next === "r") {
      out += "\r";
      i += 1;
    } else if (next === "t") {
      out += "\t";
      i += 1;
    } else if (next === "b") {
      out += "\b";
      i += 1;
    } else if (next === "f") {
      out += "\f";
      i += 1;
    } else if (next === "(" || next === ")" || next === "\\") {
      out += next;
      i += 1;
    } else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 2] === "\n") i += 2;
      else i += 1;
    } else if (/[0-7]/.test(next)) {
      const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
      if (oct) {
        out += String.fromCharCode(Number.parseInt(oct[0], 8));
        i += oct[0].length;
      }
    } else {
      out += next;
      i += 1;
    }
  }
  return out;
}

/**
 * 解码 PDF 十六进制字符串 <...>（支持 UTF-16BE BOM 与 UTF-8/ASCII）
 * @param {string} hexRaw
 * @returns {string}
 */
function decodePdfHexString(hexRaw) {
  const clean = hexRaw.replace(/\s+/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE -> UTF-16LE
    const swapped = Buffer.alloc(bytes.length - 2);
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      swapped[i - 2] = bytes[i + 1];
      swapped[i - 1] = bytes[i];
    }
    return swapped.toString("utf16le");
  }
  return bytes.toString("utf8");
}

/**
 * 从单个 PDF 内容流（已解压文本）中提取 BT...ET 文本操作符内容
 * @param {string} content
 * @returns {string[]}
 */
function extractTextFromPdfContentStream(content) {
  /** @type {string[]} */
  const parts = [];
  const btRe = /BT\b([\s\S]*?)ET\b/g;
  let blockMatch;
  while ((blockMatch = btRe.exec(content)) !== null) {
    const block = blockMatch[1];
    /** @type {string[]} */
    const blockParts = [];

    // 匹配 Tj / ' / " 单字符串操作符与 TJ 数组操作符
    const opRe =
      /\((?:\\.|[^\\()])*\)\s*(?:Tj|'|")|\[((?:[^\[\]]|\((?:\\.|[^\\()])*\))*)\]\s*TJ|<([0-9a-fA-F\s]+)>\s*(?:Tj|'|")/g;
    let m;
    while ((m = opRe.exec(block)) !== null) {
      if (m[1] !== undefined) {
        // TJ 数组
        const arr = m[1];
        const elemRe = /\(((?:\\.|[^\\()])*)\)|<([0-9a-fA-F\s]+)>/g;
        let em;
        let joined = "";
        while ((em = elemRe.exec(arr)) !== null) {
          if (em[1] !== undefined) joined += decodePdfLiteralString(em[1]);
          else if (em[2] !== undefined) joined += decodePdfHexString(em[2]);
        }
        if (joined) blockParts.push(joined);
      } else if (m[2] !== undefined) {
        const hexText = decodePdfHexString(m[2]);
        if (hexText) blockParts.push(hexText);
      } else {
        const litMatch = m[0].match(/^\(((?:\\.|[^\\()])*)\)/);
        if (litMatch) {
          const decoded = decodePdfLiteralString(litMatch[1]);
          if (decoded) blockParts.push(decoded);
        }
      }
    }
    if (blockParts.length > 0) {
      parts.push(blockParts.join(""));
    }
  }
  return parts;
}

/**
 * 纯原生零依赖提取 PDF 文本内容（支持未压缩与 FlateDecode 内容流）
 * @param {Buffer} pdfBuf
 * @returns {string}
 */
export function extractTextFromPdfBuffer(pdfBuf) {
  const latin = pdfBuf.toString("latin1");
  /** @type {string[]} */
  const extracted = [];

  const streamRe = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let match;
  while ((match = streamRe.exec(latin)) !== null) {
    const dict = match[1];
    const dataStart = match.index + match[0].length;
    const endIdx = latin.indexOf("endstream", dataStart);
    if (endIdx === -1) break;

    let dataEnd = endIdx;
    if (dataEnd > dataStart && pdfBuf[dataEnd - 1] === 0x0a) dataEnd -= 1;
    if (dataEnd > dataStart && pdfBuf[dataEnd - 1] === 0x0d) dataEnd -= 1;

    const rawStream = pdfBuf.subarray(dataStart, dataEnd);
    let streamText = "";
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        streamText = zlib
          .inflateSync(rawStream, { maxOutputLength: 8 * 1024 * 1024 })
          .toString("latin1");
      } catch {
        try {
          streamText = zlib
            .inflateRawSync(rawStream, { maxOutputLength: 8 * 1024 * 1024 })
            .toString("latin1");
        } catch {
          streamText = "";
        }
      }
    } else {
      streamText = rawStream.toString("latin1");
    }

    if (streamText) {
      extracted.push(...extractTextFromPdfContentStream(streamText));
    }
    streamRe.lastIndex = endIdx + 9;
  }

  // 若未命中任何 stream 块，尝试直接扫描文档顶层 BT...ET
  if (extracted.length === 0) {
    extracted.push(...extractTextFromPdfContentStream(latin));
  }

  return extracted
    .map((s) => s.replace(/\0/g, "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * 安全只读文档解析器：支持 .txt / .md / .json / .csv / .pdf / .epub
 * @param {string | Buffer} input
 * @param {string} fileName
 * @param {{ maxChars?: number }} [opts]
 * @returns {{ text: string, truncated: boolean, totalChars: number }}
 */
export function extractDocumentText(input, fileName, opts = {}) {
  const maxChars = Math.max(200, opts.maxChars ?? 12000);
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  const ext = path.extname(String(fileName || "")).toLowerCase();

  let fullText = "";
  if (ext === ".txt" || ext === ".md" || ext === ".json" || ext === ".csv") {
    fullText = buf.toString("utf8").replace(/^\uFEFF/, "").trim();
  } else if (ext === ".epub") {
    fullText = extractTextFromEpubBuffer(buf);
  } else if (ext === ".pdf") {
    fullText = extractTextFromPdfBuffer(buf);
  } else {
    throw new Error(`Unsupported document extension for parsing: ${ext || "(none)"}`);
  }

  const totalChars = fullText.length;
  if (totalChars <= maxChars) {
    return { text: fullText, truncated: false, totalChars };
  }
  return {
    text: `${fullText.slice(0, maxChars)}\n...[已截断，原文共 ${totalChars} 字符]`,
    truncated: true,
    totalChars,
  };
}

/**
 * 将入站文档按内容 SHA-256 去重持久化落盘至白名单 inboxDir：
 * - 若 inboxDir 中已存在相同字节大小且 SHA-256 一致的文件，直接复用既有路径，绝不生成带随机后缀的重复副本；
 * - 若同名文件存在但内容不同，则附加内容哈希前 6 位作为稳定后缀避免覆盖。
 *
 * @param {string} inboxDir
 * @param {string} safeFileName
 * @param {Buffer} buf
 * @returns {{ filePath: string, deduplicated: boolean, sha256: string }}
 */
export function persistFileToInboxDedup(inboxDir, safeFileName, buf) {
  const absDir = path.resolve(inboxDir);
  fs.mkdirSync(absDir, { recursive: true });
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

  try {
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(absDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size !== buf.length) continue;
        const existingHash = crypto
          .createHash("sha256")
          .update(fs.readFileSync(fullPath))
          .digest("hex");
        if (existingHash === sha256) {
          return { filePath: fullPath, deduplicated: true, sha256 };
        }
      } catch {
        // ignore unreadable sibling file
      }
    }
  } catch {
    // ignore scan error and proceed to write
  }

  const ext = path.extname(safeFileName);
  const stem = safeFileName.slice(0, safeFileName.length - ext.length) || "file";
  let candidate = path.join(absDir, safeFileName);
  if (fs.existsSync(candidate)) {
    candidate = path.join(absDir, `${stem}_${sha256.slice(0, 6)}${ext}`);
  }
  fs.writeFileSync(candidate, buf, { mode: 0o600 });
  return { filePath: candidate, deduplicated: false, sha256 };
}

/**
 * 校验出站文件路径是否严格位于受控输出目录内（严防路径穿越与符号链接逃逸）
 * @param {string} targetPath
 * @param {string} allowedOutputDir
 * @returns {{ ok: true, resolvedPath: string, fileId: string, fileName: string, mimeType: string, size: number } | { ok: false, error: string }}
 */
export function resolveControlledOutputPath(targetPath, allowedOutputDir) {
  if (!targetPath || !allowedOutputDir) {
    return { ok: false, error: "Missing targetPath or allowedOutputDir" };
  }
  const baseDir = path.resolve(allowedOutputDir);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir, targetPath);

  if (!candidate.startsWith(`${baseDir}${path.sep}`)) {
    return { ok: false, error: "Output file path escapes controlled outputDir" };
  }

  if (!fs.existsSync(candidate)) {
    return { ok: false, error: "Output file does not exist" };
  }

  let realBase;
  let realTarget;
  try {
    realBase = fs.realpathSync(baseDir);
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: "Failed to resolve real output path" };
  }

  if (!realTarget.startsWith(`${realBase}${path.sep}`)) {
    return { ok: false, error: "Output file symlink escapes controlled outputDir" };
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    return { ok: false, error: "Output path is not a regular file" };
  }

  const fileId = path.basename(realTarget);
  return {
    ok: true,
    resolvedPath: realTarget,
    fileId,
    fileName: fileId,
    mimeType: getMimeTypeForFile(fileId),
    size: stat.size,
  };
}

/**
 * 确保白名单表情包目录与 stickers.json 清单存在
 * @param {string} whitelistDir
 * @returns {string}
 */
export function ensureStickerWhitelistDir(whitelistDir) {
  return ensureStickerLibrary(whitelistDir);
}

/**
 * 在白名单表情目录中按精确文件名安全解析图片（严禁任何 ../ 或路径分隔符）
 * @param {string} rawName
 * @param {string} whitelistDir
 * @returns {{ filePath: string, fileName: string, mimeType: string, size: number } | null}
 */
export function resolveWhitelistStickerByFileName(rawName, whitelistDir) {
  if (!whitelistDir || !rawName) return null;
  const trimmed = String(rawName).trim();
  if (
    !trimmed ||
    trimmed.startsWith(".") ||
    hasPathTraversal(trimmed)
  ) {
    return null;
  }

  const baseDir = path.resolve(whitelistDir);
  if (!fs.existsSync(baseDir)) return null;

  let entries;
  try {
    entries = fs.readdirSync(baseDir);
  } catch {
    return null;
  }

  const hasKnownExt = STICKER_IMAGE_EXTS.includes(path.extname(trimmed).toLowerCase());
  /** @type {string | null} */
  let matchedName = null;

  if (hasKnownExt) {
    if (entries.includes(trimmed)) {
      matchedName = trimmed;
    } else {
      const lower = trimmed.toLowerCase();
      matchedName = entries.find((e) => e.toLowerCase() === lower) ?? null;
    }
  } else {
    for (const ext of STICKER_IMAGE_EXTS) {
      const exactCandidate = `${trimmed}${ext}`;
      if (entries.includes(exactCandidate)) {
        matchedName = exactCandidate;
        break;
      }
      const lowerCandidate = exactCandidate.toLowerCase();
      const ciMatch = entries.find((e) => e.toLowerCase() === lowerCandidate);
      if (ciMatch) {
        matchedName = ciMatch;
        break;
      }
    }
  }

  if (!matchedName) return null;

  const candidatePath = path.resolve(baseDir, matchedName);
  if (!candidatePath.startsWith(`${baseDir}${path.sep}`)) {
    return null;
  }

  let realBase;
  let realCandidate;
  try {
    realBase = fs.realpathSync(baseDir);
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
    fileName: matchedName,
    mimeType: check.mimeType,
    size: check.size,
  };
}

/**
 * 解析并清洗模型回复中的 [sticker: 名字] 与 [img: 名字] 标记：
 * - 严格仅在白名单目录按清单 ID/名称或精确文件名匹配，严禁 ../ 或任意路径读取；
 * - 未命中时仅清洗标记，绝不报错。
 *
 * @param {string} text
 * @param {string | null | undefined} whitelistDir
 * @returns {{
 *   cleanText: string,
 *   requestedName: string | null,
 *   sticker: { id: string, name: string, filePath: string, fileName: string, meaning: string, mimeType: string, size: number } | null
 * }}
 */
export function extractAndResolveStickerTag(text, whitelistDir) {
  const raw = String(text || "");
  if (!raw) {
    return { cleanText: "", requestedName: null, sticker: null };
  }

  /** @type {string | null} */
  let requestedName = null;
  /** @type {{ id: string, name: string, filePath: string, fileName: string, meaning: string, mimeType: string, size: number } | null} */
  let matchedSticker = null;

  const cleaned = raw
    .replace(IMG_TAG_RE, (_full, namePart) => {
      const candidate = String(namePart || "").trim();
      if (requestedName === null && candidate) {
        requestedName = candidate;
      }
      if (!matchedSticker && candidate && whitelistDir) {
        matchedSticker = resolveSticker(candidate, whitelistDir);
      }
      return "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    cleanText: cleaned,
    requestedName,
    sticker: matchedSticker,
  };
}
