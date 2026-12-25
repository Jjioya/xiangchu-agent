// @ts-check
/**
 * 受控压缩包解析、解压与打包模块（v0.3.6）
 * - 100% 纯 Node 24 原生 node:zlib 实现，严禁引入 child_process 调用外部 zip/unzip/tar 命令；
 * - 支持 .zip（Store/Deflate、UTF-8 文件名、CRC32 校验）与 .tar.gz / .tgz（USTAR/PAX）；
 * - 内置防 Zip Bomb（单包 50MB / 解压总大小 150MB / 文件数 500 / 异常压缩比拦截）、
 *   防路径穿越（拒绝 ../、绝对路径、盘符、NUL、符号链接/设备文件）与 realpathSync 落盘强校验；
 * - 统一受控目录落在 dataDir/workspace-io/{inbound,unpacked,packed}，支持 TTL(24h)+数量(20) 滚动清理。
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { hasPathTraversal, sanitizeSafeFileName } from "../core/file-utils.mjs";

/** 单进站压缩包大小上限（50 MB） */
export const MAX_INBOUND_ARCHIVE_BYTES = 50 * 1024 * 1024;
/** 单次解压总大小上限（150 MB） */
export const MAX_UNPACK_TOTAL_BYTES = 150 * 1024 * 1024;
/** 单次解压最大文件数 */
export const MAX_UNPACK_FILE_COUNT = 500;
/** 单次打包产物大小上限（80 MB） */
export const MAX_PACK_OUTPUT_BYTES = 80 * 1024 * 1024;
/** 防 Zip Bomb 异常压缩比阈值（解压超过 1MB 且压缩比超过 100 倍即拦截） */
export const MAX_COMPRESSION_RATIO = 100;
export const COMPRESSION_RATIO_MIN_DECOMPRESSED_BYTES = 1 * 1024 * 1024;
/** 飞书 /im/v1/files 单文件上传上限（30 MB） */
export const FEISHU_MAX_UPLOAD_FILE_BYTES = 30 * 1024 * 1024;

/** 默认滚动清理 TTL 与每区最大保留数 */
export const DEFAULT_WORKSPACE_IO_TTL_HOURS = 24;
export const DEFAULT_WORKSPACE_IO_MAX_COUNT = 20;

const INBOUND_INDEX_FILE = ".inbound-index.json";
const UNPACKED_INDEX_FILE = ".unpacked-index.json";
const PACKED_INDEX_FILE = ".packed-index.json";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** 严禁打包或读取的敏感目录/路径片段 */
export const FORBIDDEN_ARCHIVE_PATH_SEGMENTS = Object.freeze([
  "本子",
  "剪贴本",
  "日记",
  "此刻",
  "presence.json",
  "cleared-backups",
]);

/** 严禁打包的敏感文件名正则 */
const FORBIDDEN_SENSITIVE_FILE_RE =
  /^(?:\.env(?:\..*)?|browser\.env|.*\.token|.*\.sqlite(?:3)?(?:-wal|-shm|-journal)?|.*\.db(?:-wal|-shm)?)$/i;

// ── IEEE 802.3 CRC32 查找表 ──────────────────────────────────────────────────
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * 计算 Buffer 的标准 IEEE 802.3 CRC32 校验和（无符号 32 位整数）
 * @param {Buffer} buf
 * @returns {number}
 */
export function computeCrc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 跨平台路径包含校验（严格位于目录内部）
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
function isStrictlyInsideDir(targetPath, baseDir) {
  const cmpTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const cmpBase = process.platform === "win32" ? baseDir.toLowerCase() : baseDir;
  return cmpTarget.startsWith(`${cmpBase}${path.sep}`);
}

/**
 * 跨平台路径相等或包含校验
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
function isSameOrInsideDir(targetPath, baseDir) {
  const cmpTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const cmpBase = process.platform === "win32" ? baseDir.toLowerCase() : baseDir;
  return cmpTarget === cmpBase || cmpTarget.startsWith(`${cmpBase}${path.sep}`);
}

/**
 * 确保受控目录存在并尽可能收敛为 0700 权限
 * @param {string} dirPath
 * @returns {string}
 */
function ensureRestrictedDir(dirPath) {
  const abs = path.resolve(dirPath);
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(abs, 0o700);
  } catch {
    // Windows NTFS ignore
  }
  return abs;
}

/**
 * 以 0600 权限原子写文件
 * @param {string} filePath
 * @param {Buffer | string} content
 */
function writeRestrictedFileAtomic(filePath, content) {
  const abs = path.resolve(filePath);
  const dir = path.dirname(abs);
  ensureRestrictedDir(dir);
  const tmp = path.join(
    dir,
    `.${path.basename(abs)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
  );
  try {
    if (typeof content === "string") {
      fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    } else {
      fs.writeFileSync(tmp, content, { mode: 0o600 });
    }
    fs.renameSync(tmp, abs);
    try {
      fs.chmodSync(abs, 0o600);
    } catch {
      // Windows NTFS ignore
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * 解析受控工作区目录集合（dataDir/workspace-io/{inbound,unpacked,packed}）
 * @param {string} projectRoot
 * @param {string} [explicitRoot]
 * @returns {{ rootDir: string, inboundDir: string, unpackedDir: string, packedDir: string }}
 */
export function resolveWorkspaceIoDirs(projectRoot, explicitRoot = "") {
  const root = path.resolve(projectRoot || process.cwd());
  const rootDir = explicitRoot
    ? path.isAbsolute(explicitRoot)
      ? path.resolve(explicitRoot)
      : path.resolve(root, explicitRoot)
    : path.resolve(root, "./data/workspace-io");
  return {
    rootDir,
    inboundDir: path.join(rootDir, "inbound"),
    unpackedDir: path.join(rootDir, "unpacked"),
    packedDir: path.join(rootDir, "packed"),
  };
}

/**
 * 按文件名识别支持的压缩包格式（.zip / .tar.gz / .tgz）
 * @param {string} rawFileName
 * @returns {'zip' | 'tar.gz' | null}
 */
export function detectArchiveFormatByName(rawFileName) {
  const lower = String(rawFileName || "").trim().toLowerCase();
  if (!lower) return null;
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  return null;
}

/**
 * 判断文件名是否属于支持的压缩包格式
 * @param {string} rawFileName
 * @returns {boolean}
 */
export function isSupportedArchiveFileName(rawFileName) {
  return detectArchiveFormatByName(rawFileName) !== null;
}

/**
 * 按魔数判断压缩包类型
 * @param {Buffer} buf
 * @returns {'zip' | 'gzip' | null}
 */
export function detectArchiveMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // ZIP local file header PK\x03\x04 或 empty archive EOCD PK\x05\x06
  if (
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06))
  ) {
    return "zip";
  }
  // GZIP magic \x1f\x8b
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    return "gzip";
  }
  return null;
}

/**
 * 校验进站压缩包上传：扩展名白名单（.zip / .tar.gz / .tgz）、大小 <= 50MB、防路径穿越、魔数校验
 * @param {Buffer} buf
 * @param {string} rawFileName
 * @param {number} [maxBytes]
 * @returns {{
 *   ok: true,
 *   format: 'zip' | 'tar.gz',
 *   ext: '.zip' | '.tar.gz' | '.tgz',
 *   mimeType: 'application/zip' | 'application/gzip',
 *   fileName: string,
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function validateArchiveUpload(buf, rawFileName, maxBytes = MAX_INBOUND_ARCHIVE_BYTES) {
  const nameStr = String(rawFileName || "").trim();
  if (hasPathTraversal(nameStr)) {
    return {
      ok: false,
      statusCode: 400,
      error: "非法压缩包文件名或检测到路径穿越字符",
    };
  }

  const format = detectArchiveFormatByName(nameStr);
  if (!format) {
    return {
      ok: false,
      statusCode: 400,
      error: "不支持的压缩包格式（仅支持 .zip / .tar.gz / .tgz）",
    };
  }

  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: "压缩包内容为空",
    };
  }

  if (buf.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      error: `压缩包大小超过上限（最大允许 ${limitMb}MB）`,
    };
  }

  const magic = detectArchiveMagic(buf);
  if (format === "zip" && magic !== "zip") {
    return {
      ok: false,
      statusCode: 400,
      error: "ZIP 文件头魔数校验失败（缺少 PK\\x03\\x04 标识）",
    };
  }
  if (format === "tar.gz" && magic !== "gzip") {
    return {
      ok: false,
      statusCode: 400,
      error: "TAR.GZ 文件头魔数校验失败（缺少 GZIP \\x1f\\x8b 标识）",
    };
  }

  const lower = nameStr.toLowerCase();
  /** @type {'.zip' | '.tar.gz' | '.tgz'} */
  const ext = lower.endsWith(".tar.gz") ? ".tar.gz" : lower.endsWith(".tgz") ? ".tgz" : ".zip";
  const mimeType = format === "zip" ? "application/zip" : "application/gzip";

  return {
    ok: true,
    format,
    ext,
    mimeType,
    fileName: sanitizeSafeFileName(nameStr, `archive${ext}`),
    size: buf.length,
  };
}

/**
 * 严格校验并归一化压缩包内部条目相对路径（拒绝 ../、绝对路径、盘符、NUL、控制字符）
 * @param {string} rawEntryPath
 * @returns {{ ok: true, relPath: string, isDir: boolean } | { ok: false, error: string }}
 */
export function sanitizeArchiveEntryPath(rawEntryPath) {
  const raw = String(rawEntryPath ?? "");
  if (!raw || raw.includes("\0") || CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, error: "压缩包内包含非法空路径或控制字符" };
  }
  if (raw.startsWith("/") || raw.startsWith("\\")) {
    return { ok: false, error: `压缩包内包含非法绝对路径「${raw.slice(0, 60)}」` };
  }
  if (/^[a-zA-Z]:/.test(raw)) {
    return { ok: false, error: `压缩包内包含非法盘符路径「${raw.slice(0, 60)}」` };
  }

  const normalizedSlash = raw.replace(/\\/g, "/");
  const isDir = normalizedSlash.endsWith("/");
  const trimmed = normalizedSlash.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!trimmed) {
    return { ok: true, relPath: "", isDir: true };
  }

  const segments = trimmed.split("/");
  /** @type {string[]} */
  const cleanSegments = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      return { ok: false, error: `检测到非法路径穿越条目「${raw.slice(0, 60)}」` };
    }
    if (seg.includes(":") || seg.includes("\0")) {
      return { ok: false, error: `压缩包条目名包含非法字符「${seg.slice(0, 40)}」` };
    }
    cleanSegments.push(seg);
  }

  if (cleanSegments.length === 0) {
    return { ok: true, relPath: "", isDir: true };
  }
  return {
    ok: true,
    relPath: cleanSegments.join("/"),
    isDir,
  };
}

/**
 * 判断路径是否命中严禁读取/打包的受保护私有目录或敏感文件
 * @param {string} candidatePath
 * @param {{ stickersDir?: string, privateDirs?: string[] }} [opts]
 * @returns {boolean}
 */
export function isForbiddenWorkspacePath(candidatePath, opts = {}) {
  const raw = String(candidatePath || "").trim();
  if (!raw) return true;
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    for (const forbidden of FORBIDDEN_ARCHIVE_PATH_SEGMENTS) {
      if (lower === forbidden.toLowerCase()) {
        return true;
      }
    }
  }
  const baseName = segments[segments.length - 1] || "";
  if (FORBIDDEN_SENSITIVE_FILE_RE.test(baseName)) {
    return true;
  }
  // 检查 config/stickers 组合片段
  const lowerNorm = raw.replace(/\\/g, "/").toLowerCase();
  if (/(?:^|\/)config\/stickers(?:\/|$)/.test(lowerNorm)) {
    return true;
  }

  const absCand = path.resolve(raw);
  /** @type {string[]} */
  const protectedDirs = [];
  if (opts.stickersDir) protectedDirs.push(opts.stickersDir);
  if (Array.isArray(opts.privateDirs)) {
    for (const d of opts.privateDirs) {
      if (d) protectedDirs.push(d);
    }
  }

  for (const dir of protectedDirs) {
    const absDir = path.resolve(dir);
    if (isSameOrInsideDir(absCand, absDir)) return true;
    try {
      if (fs.existsSync(absDir)) {
        const realDir = fs.realpathSync(absDir);
        if (isSameOrInsideDir(absCand, realDir)) return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

/**
 * 校验异常压缩比（防 Zip/Gzip Bomb）
 * @param {number} compressedBytes
 * @param {number} decompressedBytes
 * @param {number} maxRatio
 * @returns {boolean}
 */
function isSuspiciousCompressionRatio(compressedBytes, decompressedBytes, maxRatio = MAX_COMPRESSION_RATIO) {
  if (decompressedBytes < COMPRESSION_RATIO_MIN_DECOMPRESSED_BYTES) return false;
  const denom = Math.max(1, compressedBytes);
  return decompressedBytes / denom > maxRatio;
}

// ── 纯 JS ZIP 解析与打包（零外部命令） ───────────────────────────────────────

/**
 * 解析 ZIP 缓冲区（支持 Store=0 / Deflate=8、UTF-8、CRC32 校验、防炸弹、拒绝符号链接）
 * @param {Buffer} zipBuf
 * @param {{ maxFiles?: number, maxTotalBytes?: number, maxRatio?: number }} [limits]
 * @returns {{
 *   ok: true,
 *   entries: Array<{ relPath: string, isDir: boolean, data: Buffer, size: number }>
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function parseZipBuffer(zipBuf, limits = {}) {
  const maxFiles = limits.maxFiles ?? MAX_UNPACK_FILE_COUNT;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_UNPACK_TOTAL_BYTES;
  const maxRatio = limits.maxRatio ?? MAX_COMPRESSION_RATIO;

  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 22) {
    return { ok: false, error: "ZIP 文件损坏或不完整" };
  }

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
    return { ok: false, error: "无效的 ZIP 归档（未找到中央目录结束标记）" };
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > zipBuf.length) {
    return { ok: false, error: "ZIP 中央目录偏移越界，文件可能已损坏" };
  }

  /** @type {Array<{ relPath: string, isDir: boolean, data: Buffer, size: number }>} */
  const entries = [];
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let totalDecompressed = 0;
  let fileCount = 0;

  for (let idx = 0; idx < totalEntries && pos + 46 <= cdEnd; idx += 1) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      return { ok: false, error: "ZIP 中央目录条目签名无效" };
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const externalAttr = zipBuf.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    if (pos + 46 + nameLen + extraLen + commentLen > cdEnd) {
      return { ok: false, error: "ZIP 中央目录条目长度越界" };
    }

    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    // 加密条目拒绝
    if ((flags & 0x0001) !== 0) {
      return { ok: false, error: "暂不支持解密带密码保护的 ZIP 压缩包" };
    }

    // 检查 Unix 文件类型，严格拒绝符号链接、设备文件、FIFO、socket
    const creatorOs = versionMadeBy >>> 8;
    if (creatorOs === 3) {
      const unixMode = (externalAttr >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        return { ok: false, error: `压缩包内包含禁止的符号链接「${rawName.slice(0, 60)}」` };
      }
      if (
        unixMode === 0o020000 ||
        unixMode === 0o060000 ||
        unixMode === 0o010000 ||
        unixMode === 0o140000
      ) {
        return { ok: false, error: `压缩包内包含禁止的特殊设备文件「${rawName.slice(0, 60)}」` };
      }
    }

    const pathCheck = sanitizeArchiveEntryPath(rawName);
    if (!pathCheck.ok) {
      return { ok: false, error: pathCheck.error };
    }
    if (!pathCheck.relPath) continue;

    if (pathCheck.isDir) {
      entries.push({
        relPath: pathCheck.relPath,
        isDir: true,
        data: Buffer.alloc(0),
        size: 0,
      });
      continue;
    }

    fileCount += 1;
    if (fileCount > maxFiles) {
      return { ok: false, error: `压缩包内文件总数超过上限（最多 ${maxFiles} 个文件）` };
    }

    if (totalDecompressed + uncompressedSize > maxTotalBytes) {
      return {
        ok: false,
        error: `解压总大小超过上限（最大允许 ${Math.round(maxTotalBytes / (1024 * 1024))}MB）`,
      };
    }

    if (isSuspiciousCompressionRatio(compressedSize, uncompressedSize, maxRatio)) {
      return { ok: false, error: "检测到异常高压缩比（疑似压缩炸弹），已拒绝解压" };
    }

    if (localHeaderOffset + 30 > zipBuf.length) {
      return { ok: false, error: "ZIP 本地文件头偏移越界" };
    }
    if (zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      return { ok: false, error: "ZIP 本地文件头签名无效" };
    }

    const localNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > zipBuf.length) {
      return { ok: false, error: "ZIP 条目数据区越界" };
    }

    const rawSlice = zipBuf.subarray(dataStart, dataEnd);
    const remainingBudget = maxTotalBytes - totalDecompressed;

    /** @type {Buffer} */
    let decoded;
    if (method === 0) {
      decoded = Buffer.from(rawSlice);
    } else if (method === 8) {
      try {
        decoded = zlib.inflateRawSync(rawSlice, {
          maxOutputLength: remainingBudget + 1,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/maxOutputLength|Cannot create a Buffer/i.test(msg)) {
          return {
            ok: false,
            error: `解压总大小超过上限（最大允许 ${Math.round(maxTotalBytes / (1024 * 1024))}MB）`,
          };
        }
        return { ok: false, error: `ZIP 条目「${pathCheck.relPath}」Deflate 解压失败` };
      }
    } else {
      return { ok: false, error: `暂不支持的 ZIP 压缩算法（method=${method}）` };
    }

    if (decoded.length > remainingBudget) {
      return {
        ok: false,
        error: `解压总大小超过上限（最大允许 ${Math.round(maxTotalBytes / (1024 * 1024))}MB）`,
      };
    }
    if (isSuspiciousCompressionRatio(rawSlice.length, decoded.length, maxRatio)) {
      return { ok: false, error: "检测到异常高压缩比（疑似压缩炸弹），已拒绝解压" };
    }

    const actualCrc = computeCrc32(decoded);
    if (actualCrc !== expectedCrc) {
      return { ok: false, error: `ZIP 条目「${pathCheck.relPath}」CRC32 校验失败，文件可能已损坏` };
    }

    totalDecompressed += decoded.length;
    entries.push({
      relPath: pathCheck.relPath,
      isDir: false,
      data: decoded,
      size: decoded.length,
    });
  }

  return { ok: true, entries };
}

/**
 * 将条目列表打包为标准 ZIP Buffer（UTF-8 + Deflate/Store + CRC32）
 * @param {Array<{ relPath: string, data: Buffer, mtime?: Date }>} files
 * @param {{ maxOutputBytes?: number }} [opts]
 * @returns {{ ok: true, buffer: Buffer } | { ok: false, error: string }}
 */
export function buildZipBuffer(files, opts = {}) {
  const maxOutputBytes = opts.maxOutputBytes ?? MAX_PACK_OUTPUT_BYTES;
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const pathCheck = sanitizeArchiveEntryPath(file.relPath);
    if (!pathCheck.ok || !pathCheck.relPath || pathCheck.isDir) {
      return { ok: false, error: pathCheck.ok ? "非法打包条目路径" : pathCheck.error };
    }
    const nameBuf = Buffer.from(pathCheck.relPath, "utf8");
    const rawData = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || "");
    const crc = computeCrc32(rawData);

    // 小于 64 字节或已压缩格式直接 Store，其余 Deflate
    const deflated = rawData.length >= 64 ? zlib.deflateRawSync(rawData, { level: 6 }) : rawData;
    const useDeflate = rawData.length >= 64 && deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;

    // DOS date/time
    const dt = file.mtime instanceof Date ? file.mtime : new Date();
    const dosTime =
      ((dt.getHours() & 0x1f) << 11) |
      ((dt.getMinutes() & 0x3f) << 5) |
      ((dt.getSeconds() >> 1) & 0x1f);
    const dosDate =
      (((Math.max(1980, dt.getFullYear()) - 1980) & 0x7f) << 9) |
      (((dt.getMonth() + 1) & 0x0f) << 5) |
      (dt.getDate() & 0x1f);

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localRecordLen = lfh.length + nameBuf.length + payload.length;
    if (offset + localRecordLen > maxOutputBytes) {
      return {
        ok: false,
        error: `打包产物大小超过上限（最大允许 ${Math.round(maxOutputBytes / (1024 * 1024))}MB）`,
      };
    }

    localParts.push(lfh, nameBuf, payload);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix + 2.0
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8); // UTF-8
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file rw-r--r--
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += localRecordLen;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const totalSize = offset + cdBuf.length + eocd.length;
  if (totalSize > maxOutputBytes) {
    return {
      ok: false,
      error: `打包产物大小超过上限（最大允许 ${Math.round(maxOutputBytes / (1024 * 1024))}MB）`,
    };
  }

  return {
    ok: true,
    buffer: Buffer.concat([...localParts, cdBuf, eocd]),
  };
}

// ── 纯 JS TAR.GZ 解析与打包（零外部命令） ────────────────────────────────────

/**
 * 解析 TAR 八进制字段
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} length
 * @returns {number}
 */
function parseTarOctal(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  // 兼容 GNU base-256 二进制编码
  if (slice.length > 0 && (slice[0] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < slice.length; i += 1) {
      val = val * 256 + slice[i];
    }
    return val;
  }
  const str = slice.toString("ascii").replace(/\0.*$/, "").trim();
  if (!str) return 0;
  const parsed = Number.parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * 解析 PAX 扩展头（格式：<length> <key>=<value>\n）
 * @param {Buffer} buf
 * @returns {Record<string, string>}
 */
function parsePaxHeaders(buf) {
  /** @type {Record<string, string>} */
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const spaceIdx = buf.indexOf(0x20, pos);
    if (spaceIdx === -1) break;
    const lenStr = buf.subarray(pos, spaceIdx).toString("ascii").trim();
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || pos + recLen > buf.length) break;
    const record = buf.subarray(spaceIdx + 1, pos + recLen).toString("utf8");
    const trimmed = record.endsWith("\n") ? record.slice(0, -1) : record;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      out[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
    pos += recLen;
  }
  return out;
}

/**
 * 解析 .tar.gz / .tgz 缓冲区（防 Gzip Bomb、拒绝符号链接/硬链接/设备文件、防路径穿越）
 * @param {Buffer} gzBuf
 * @param {{ maxFiles?: number, maxTotalBytes?: number, maxRatio?: number }} [limits]
 * @returns {{
 *   ok: true,
 *   entries: Array<{ relPath: string, isDir: boolean, data: Buffer, size: number }>
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function parseTarGzBuffer(gzBuf, limits = {}) {
  const maxFiles = limits.maxFiles ?? MAX_UNPACK_FILE_COUNT;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_UNPACK_TOTAL_BYTES;
  const maxRatio = limits.maxRatio ?? MAX_COMPRESSION_RATIO;

  if (!Buffer.isBuffer(gzBuf) || gzBuf.length < 18 || gzBuf[0] !== 0x1f || gzBuf[1] !== 0x8b) {
    return { ok: false, error: "无效的 GZIP / TAR.GZ 归档" };
  }

  // 允许 tar 头开销（每文件约 512~1024 字节，封顶 +16MB）
  const maxTarBytes = maxTotalBytes + 16 * 1024 * 1024;
  /** @type {Buffer} */
  let tarBuf;
  try {
    tarBuf = zlib.gunzipSync(gzBuf, { maxOutputLength: maxTarBytes });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/maxOutputLength|Cannot create a Buffer/i.test(msg)) {
      return {
        ok: false,
        error: `解压总大小超过上限（最大允许 ${Math.round(maxTotalBytes / (1024 * 1024))}MB）`,
      };
    }
    return { ok: false, error: "TAR.GZ 解压失败，文件可能已损坏" };
  }

  if (isSuspiciousCompressionRatio(gzBuf.length, tarBuf.length, maxRatio)) {
    return { ok: false, error: "检测到异常高压缩比（疑似压缩炸弹），已拒绝解压" };
  }

  /** @type {Array<{ relPath: string, isDir: boolean, data: Buffer, size: number }>} */
  const entries = [];
  let pos = 0;
  let totalDecompressed = 0;
  let fileCount = 0;
  /** @type {Record<string, string> | null} */
  let nextPax = null;
  /** @type {string | null} */
  let nextLongName = null;

  while (pos + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(pos, pos + 512);
    // 检查全零结束块
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const typeFlag = String.fromCharCode(header[156]);
    let fileSize = parseTarOctal(header, 124, 12);

    pos += 512;
    const paddedSize = Math.ceil(fileSize / 512) * 512;
    if (pos + fileSize > tarBuf.length) {
      return { ok: false, error: "TAR 归档条目数据区截断" };
    }
    const dataSlice = tarBuf.subarray(pos, pos + fileSize);
    pos += paddedSize;

    // PAX 扩展头（仅作用于下一条）
    if (typeFlag === "x") {
      nextPax = parsePaxHeaders(dataSlice);
      continue;
    }
    // PAX 全局头
    if (typeFlag === "g") {
      continue;
    }
    // GNU LongLink 路径
    if (typeFlag === "L") {
      nextLongName = dataSlice.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    let fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    if (nextLongName) {
      fullName = nextLongName;
      nextLongName = null;
    }
    if (nextPax) {
      if (nextPax.path) fullName = nextPax.path;
      if (nextPax.size) {
        const paxSize = Number.parseInt(nextPax.size, 10);
        if (Number.isFinite(paxSize) && paxSize >= 0) fileSize = paxSize;
      }
      nextPax = null;
    }

    // 严格拒绝符号链接、硬链接、字符/块设备、FIFO
    if (typeFlag === "2" || typeFlag === "1") {
      return { ok: false, error: `压缩包内包含禁止的链接条目「${fullName.slice(0, 60)}」` };
    }
    if (typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
      return { ok: false, error: `压缩包内包含禁止的特殊设备条目「${fullName.slice(0, 60)}」` };
    }
    if (typeFlag !== "0" && typeFlag !== "\0" && typeFlag !== "5") {
      continue;
    }

    const pathCheck = sanitizeArchiveEntryPath(typeFlag === "5" ? `${fullName}/` : fullName);
    if (!pathCheck.ok) {
      return { ok: false, error: pathCheck.error };
    }
    if (!pathCheck.relPath) continue;

    if (typeFlag === "5" || pathCheck.isDir) {
      entries.push({
        relPath: pathCheck.relPath,
        isDir: true,
        data: Buffer.alloc(0),
        size: 0,
      });
      continue;
    }

    fileCount += 1;
    if (fileCount > maxFiles) {
      return { ok: false, error: `压缩包内文件总数超过上限（最多 ${maxFiles} 个文件）` };
    }
    if (totalDecompressed + dataSlice.length > maxTotalBytes) {
      return {
        ok: false,
        error: `解压总大小超过上限（最大允许 ${Math.round(maxTotalBytes / (1024 * 1024))}MB）`,
      };
    }

    totalDecompressed += dataSlice.length;
    entries.push({
      relPath: pathCheck.relPath,
      isDir: false,
      data: Buffer.from(dataSlice),
      size: dataSlice.length,
    });
  }

  return { ok: true, entries };
}

/**
 * 构造单个 USTAR 512 字节头块
 * @param {string} name
 * @param {number} size
 * @param {string} typeFlag
 * @param {number} mtimeSec
 * @returns {Buffer}
 */
function buildUstarHeaderBlock(name, size, typeFlag, mtimeSec) {
  const header = Buffer.alloc(512, 0);
  const nameBytes = Buffer.from(name, "utf8");
  nameBytes.subarray(0, Math.min(100, nameBytes.length)).copy(header, 0);
  Buffer.from("0000644\0", "ascii").copy(header, 100); // mode
  Buffer.from("0000000\0", "ascii").copy(header, 108); // uid
  Buffer.from("0000000\0", "ascii").copy(header, 116); // gid
  Buffer.from(`${size.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
  Buffer.from(`${Math.max(0, Math.floor(mtimeSec)).toString(8).padStart(11, "0")}\0`, "ascii").copy(
    header,
    136
  );
  // checksum 字段先填 8 个空格
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i];
  }
  Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);
  return header;
}

/**
 * 构造 PAX 记录（`<len> path=<value>\n`）
 * @param {string} key
 * @param {string} value
 * @returns {Buffer}
 */
function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const rec = `${len}${body}`;
    const actual = Buffer.byteLength(rec, "utf8");
    if (actual === len) return Buffer.from(rec, "utf8");
    len = actual;
  }
}

/**
 * 将条目列表打包为标准 .tar.gz Buffer（支持 UTF-8 中文/长路径 PAX 扩展头）
 * @param {Array<{ relPath: string, data: Buffer, mtime?: Date }>} files
 * @param {{ maxOutputBytes?: number }} [opts]
 * @returns {{ ok: true, buffer: Buffer } | { ok: false, error: string }}
 */
export function buildTarGzBuffer(files, opts = {}) {
  const maxOutputBytes = opts.maxOutputBytes ?? MAX_PACK_OUTPUT_BYTES;
  /** @type {Buffer[]} */
  const chunks = [];
  let rawTotal = 0;

  for (let idx = 0; idx < files.length; idx += 1) {
    const file = files[idx];
    const pathCheck = sanitizeArchiveEntryPath(file.relPath);
    if (!pathCheck.ok || !pathCheck.relPath || pathCheck.isDir) {
      return { ok: false, error: pathCheck.ok ? "非法打包条目路径" : pathCheck.error };
    }
    const rawData = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data || "");
    const mtimeSec = Math.floor(((file.mtime instanceof Date ? file.mtime : new Date()).getTime()) / 1000);

    const nameBuf = Buffer.from(pathCheck.relPath, "utf8");
    const needsPax = nameBuf.length > 99 || /[^\x20-\x7e]/.test(pathCheck.relPath);

    if (needsPax) {
      const paxData = buildPaxRecord("path", pathCheck.relPath);
      const paxHeader = buildUstarHeaderBlock(`PaxHeader/${idx}`, paxData.length, "x", mtimeSec);
      const paxPad = (512 - (paxData.length % 512)) % 512;
      chunks.push(paxHeader, paxData);
      if (paxPad > 0) chunks.push(Buffer.alloc(paxPad, 0));
    }

    const fallbackName = needsPax ? `file_${idx}${path.extname(pathCheck.relPath).replace(/[^\x20-\x7e]/g, "")}` : pathCheck.relPath;
    const header = buildUstarHeaderBlock(fallbackName, rawData.length, "0", mtimeSec);
    const pad = (512 - (rawData.length % 512)) % 512;
    chunks.push(header, rawData);
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));

    rawTotal += rawData.length;
    if (rawTotal > maxOutputBytes * 4) {
      return {
        ok: false,
        error: `待打包原始数据过大，超出限制`,
      };
    }
  }

  // 结束标记：两个 512 字节零块
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 6 });

  if (gzBuf.length > maxOutputBytes) {
    return {
      ok: false,
      error: `打包产物大小超过上限（最大允许 ${Math.round(maxOutputBytes / (1024 * 1024))}MB）`,
    };
  }
  return { ok: true, buffer: gzBuf };
}

// ── 索引读写辅助 ──────────────────────────────────────────────────────────────

/**
 * @param {string} dirPath
 * @param {string} indexFileName
 * @returns {Array<Record<string, any>>}
 */
function readJsonIndex(dirPath, indexFileName) {
  const full = path.join(dirPath, indexFileName);
  if (!fs.existsSync(full)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * @param {string} dirPath
 * @param {string} indexFileName
 * @param {Array<Record<string, any>>} items
 */
function writeJsonIndex(dirPath, indexFileName, items) {
  writeRestrictedFileAtomic(
    path.join(dirPath, indexFileName),
    `${JSON.stringify(items, null, 2)}\n`
  );
}

// ── 进站压缩包暂存 ────────────────────────────────────────────────────────────

/**
 * 将校验通过的进站压缩包落盘至 workspace-io/inbound/（0600 权限）并写入轻量元数据索引
 * @param {{
 *   buffer: Buffer,
 *   fileName: string,
 *   source?: string,
 *   projectRoot: string,
 *   workspaceIoDir?: string,
 *   now?: number
 * }} opts
 * @returns {{
 *   ok: true,
 *   record: {
 *     archiveId: string,
 *     storedName: string,
 *     fileName: string,
 *     format: 'zip' | 'tar.gz',
 *     mimeType: 'application/zip' | 'application/gzip',
 *     sizeBytes: number,
 *     source: string,
 *     createdAt: number
 *   },
 *   filePath: string
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function stageInboundArchive(opts) {
  const check = validateArchiveUpload(opts.buffer, opts.fileName);
  if (!check.ok) {
    return check;
  }

  const dirs = resolveWorkspaceIoDirs(opts.projectRoot, opts.workspaceIoDir);
  const inboundDir = ensureRestrictedDir(dirs.inboundDir);
  const realInboundDir = fs.realpathSync(inboundDir);

  const now = Math.trunc(Number(opts.now || Date.now()));
  const archiveId = `arc_${now}_${crypto.randomBytes(4).toString("hex")}`;
  const storedName = `${archiveId}${check.ext}`;
  const targetPath = path.join(realInboundDir, storedName);

  writeRestrictedFileAtomic(targetPath, opts.buffer);

  const record = {
    archiveId,
    storedName,
    fileName: check.fileName,
    format: check.format,
    mimeType: check.mimeType,
    sizeBytes: check.size,
    source: String(opts.source || "inbound").trim() || "inbound",
    createdAt: now,
  };

  const existing = readJsonIndex(realInboundDir, INBOUND_INDEX_FILE);
  existing.unshift(record);
  writeJsonIndex(realInboundDir, INBOUND_INDEX_FILE, existing);

  cleanupWorkspaceIo(dirs.rootDir, { now });

  return {
    ok: true,
    record,
    filePath: targetPath,
  };
}

// ── 受控解压（unpack_archive） ────────────────────────────────────────────────

/**
 * 定位待解压压缩包文件（支持 inbound archiveId / fileName / storedName 或白名单只读目录内路径）
 * @param {string} archiveRef
 * @param {{
 *   inboundDir: string,
 *   allowedReadDirs?: string[],
 *   privateDirs?: string[],
 *   stickersDir?: string
 * }} opts
 * @returns {{ ok: true, resolvedPath: string, displayName: string, format: 'zip' | 'tar.gz' } | { ok: false, error: string }}
 */
function resolveArchiveSourceFile(archiveRef, opts) {
  const ref = String(archiveRef || "").trim();
  if (!ref || ref.includes("\0")) {
    return { ok: false, error: "缺少有效的压缩包标识或路径" };
  }
  if (ref.split(/[\\/]+/).some((seg) => seg === "..")) {
    return { ok: false, error: "已拦截非法路径穿越的压缩包请求" };
  }
  if (isForbiddenWorkspacePath(ref, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })) {
    return { ok: false, error: "目标位于受保护目录，已拒绝读取" };
  }

  // 1. 优先查 workspace-io/inbound/
  if (opts.inboundDir && fs.existsSync(opts.inboundDir)) {
    try {
      const realInbound = fs.realpathSync(opts.inboundDir);
      const records = readJsonIndex(realInbound, INBOUND_INDEX_FILE);
      const matched = records.find(
        (r) => r.archiveId === ref || r.storedName === ref || r.fileName === ref
      );
      if (matched && matched.storedName) {
        const cand = path.join(realInbound, path.basename(matched.storedName));
        if (fs.existsSync(cand)) {
          const realCand = fs.realpathSync(cand);
          if (isStrictlyInsideDir(realCand, realInbound) && fs.statSync(realCand).isFile()) {
            const fmt = matched.format || detectArchiveFormatByName(matched.fileName || matched.storedName);
            if (fmt) {
              return {
                ok: true,
                resolvedPath: realCand,
                displayName: matched.fileName || matched.storedName,
                format: fmt,
              };
            }
          }
        }
      }
      // 直接按 basename 匹配 inbound 内文件
      const base = path.basename(ref);
      if (base === ref && !base.startsWith(".")) {
        const cand = path.join(realInbound, base);
        if (fs.existsSync(cand)) {
          const realCand = fs.realpathSync(cand);
          if (isStrictlyInsideDir(realCand, realInbound) && fs.statSync(realCand).isFile()) {
            const fmt = detectArchiveFormatByName(base);
            if (fmt) {
              return { ok: true, resolvedPath: realCand, displayName: base, format: fmt };
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. 查白名单只读目录
  const allowedDirs = Array.isArray(opts.allowedReadDirs) ? opts.allowedReadDirs : [];
  for (const dir of allowedDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    let realDir;
    try {
      realDir = fs.realpathSync(path.resolve(dir));
    } catch {
      continue;
    }
    const cand = path.isAbsolute(ref) ? path.resolve(ref) : path.resolve(realDir, ref.replace(/^\/+/, ""));
    if (!fs.existsSync(cand)) continue;
    try {
      const realCand = fs.realpathSync(cand);
      if (
        !isStrictlyInsideDir(realCand, realDir) ||
        isForbiddenWorkspacePath(realCand, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })
      ) {
        continue;
      }
      if (!fs.statSync(realCand).isFile()) continue;
      const fmt = detectArchiveFormatByName(realCand);
      if (!fmt) {
        return { ok: false, error: "仅支持解压 .zip / .tar.gz / .tgz 压缩包" };
      }
      return {
        ok: true,
        resolvedPath: realCand,
        displayName: path.basename(realCand),
        format: fmt,
      };
    } catch {
      continue;
    }
  }

  return { ok: false, error: `未找到可用的压缩包「${path.basename(ref)}」，请确认已上传或仍在有效期内` };
}

/**
 * 受控解压 .zip / .tar.gz / .tgz 到 workspace-io/unpacked/<taskId>/
 * @param {{
 *   archiveRef: string,
 *   projectRoot: string,
 *   workspaceIoDir?: string,
 *   allowedReadDirs?: string[],
 *   privateDirs?: string[],
 *   stickersDir?: string,
 *   now?: number,
 *   limits?: { maxFiles?: number, maxTotalBytes?: number, maxRatio?: number }
 * }} opts
 * @returns {{
 *   ok: true,
 *   taskId: string,
 *   unpackedDir: string,
 *   archiveName: string,
 *   format: 'zip' | 'tar.gz',
 *   fileCount: number,
 *   totalBytes: number,
 *   files: Array<{ relPath: string, sizeBytes: number, kind: string }>
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function unpackControlledArchive(opts) {
  const dirs = resolveWorkspaceIoDirs(opts.projectRoot, opts.workspaceIoDir);
  const located = resolveArchiveSourceFile(opts.archiveRef, {
    inboundDir: dirs.inboundDir,
    allowedReadDirs: opts.allowedReadDirs,
    privateDirs: opts.privateDirs,
    stickersDir: opts.stickersDir,
  });
  if (!located.ok) {
    return located;
  }

  let stat;
  try {
    stat = fs.statSync(located.resolvedPath);
  } catch {
    return { ok: false, error: "无法读取压缩包文件状态" };
  }
  if (stat.size <= 0 || stat.size > MAX_INBOUND_ARCHIVE_BYTES) {
    return {
      ok: false,
      error: `压缩包大小超出上限（最大允许 ${Math.round(MAX_INBOUND_ARCHIVE_BYTES / (1024 * 1024))}MB）`,
    };
  }

  let rawBuf;
  try {
    rawBuf = fs.readFileSync(located.resolvedPath);
  } catch {
    return { ok: false, error: "读取压缩包内容失败" };
  }

  const magic = detectArchiveMagic(rawBuf);
  if (located.format === "zip" && magic !== "zip") {
    return { ok: false, error: "ZIP 魔数校验失败，文件可能已损坏或伪装" };
  }
  if (located.format === "tar.gz" && magic !== "gzip") {
    return { ok: false, error: "TAR.GZ 魔数校验失败，文件可能已损坏或伪装" };
  }

  const parsed =
    located.format === "zip"
      ? parseZipBuffer(rawBuf, opts.limits)
      : parseTarGzBuffer(rawBuf, opts.limits);
  if (!parsed.ok) {
    return parsed;
  }

  const unpackedRoot = ensureRestrictedDir(dirs.unpackedDir);
  const realUnpackedRoot = fs.realpathSync(unpackedRoot);
  const now = Math.trunc(Number(opts.now || Date.now()));
  const taskId = `unp_${now}_${crypto.randomBytes(4).toString("hex")}`;
  const taskDir = ensureRestrictedDir(path.join(realUnpackedRoot, taskId));
  const realTaskDir = fs.realpathSync(taskDir);

  if (!isStrictlyInsideDir(realTaskDir, realUnpackedRoot)) {
    return { ok: false, error: "解压目录路径校验失败" };
  }

  /** @type {Array<{ relPath: string, sizeBytes: number, kind: string }>} */
  const extractedFiles = [];
  let totalBytes = 0;

  try {
    for (const entry of parsed.entries) {
      const targetPath = path.resolve(realTaskDir, ...entry.relPath.split("/"));
      if (!isStrictlyInsideDir(targetPath, realTaskDir)) {
        throw new Error(`解压路径逃逸受控目录：${entry.relPath}`);
      }
      if (entry.isDir) {
        ensureRestrictedDir(targetPath);
        const realSub = fs.realpathSync(targetPath);
        if (!isStrictlyInsideDir(realSub, realTaskDir)) {
          throw new Error(`解压子目录逃逸受控目录：${entry.relPath}`);
        }
        continue;
      }

      const parentDir = path.dirname(targetPath);
      ensureRestrictedDir(parentDir);
      const realParent = fs.realpathSync(parentDir);
      if (!isSameOrInsideDir(realParent, realTaskDir)) {
        throw new Error(`解压父目录逃逸受控目录：${entry.relPath}`);
      }

      fs.writeFileSync(targetPath, entry.data, { mode: 0o600 });
      const realFile = fs.realpathSync(targetPath);
      if (!isStrictlyInsideDir(realFile, realTaskDir)) {
        throw new Error(`解压落盘文件逃逸受控目录：${entry.relPath}`);
      }
      try {
        fs.chmodSync(realFile, 0o600);
      } catch {
        // Windows ignore
      }

      const ext = path.extname(entry.relPath).toLowerCase();
      const kind = /\.(png|jpe?g|webp|gif)$/i.test(ext)
        ? "image"
        : /\.(txt|md|json|csv|pdf|epub)$/i.test(ext)
          ? "document"
          : ext
            ? ext.slice(1)
            : "file";

      totalBytes += entry.size;
      extractedFiles.push({
        relPath: entry.relPath,
        sizeBytes: entry.size,
        kind,
      });
    }
  } catch (err) {
    // 任一文件校验失败，整体回滚清理该解压目录
    try {
      fs.rmSync(realTaskDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : "解压落盘失败",
    };
  }

  const indexList = readJsonIndex(realUnpackedRoot, UNPACKED_INDEX_FILE);
  indexList.unshift({
    taskId,
    archiveName: located.displayName,
    format: located.format,
    fileCount: extractedFiles.length,
    totalBytes,
    createdAt: now,
    sampleFiles: extractedFiles.slice(0, 12).map((f) => f.relPath),
  });
  writeJsonIndex(realUnpackedRoot, UNPACKED_INDEX_FILE, indexList);

  cleanupWorkspaceIo(dirs.rootDir, { now });

  return {
    ok: true,
    taskId,
    unpackedDir: realTaskDir,
    archiveName: located.displayName,
    format: located.format,
    fileCount: extractedFiles.length,
    totalBytes,
    files: extractedFiles,
  };
}

// ── 受控打包（pack_files） ────────────────────────────────────────────────────

/**
 * 校验并解析单个待打包来源（文件或目录），严格 realpathSync 锁定在允许根目录集合内且硬排除私密/敏感文件
 * @param {string} rawSource
 * @param {{
 *   allowedRoots: Array<{ label: string, dir: string }>,
 *   stickersDir?: string,
 *   privateDirs?: string[]
 * }} opts
 * @returns {{ ok: true, resolvedPath: string, isDir: boolean, baseName: string } | { ok: false, error: string }}
 */
function resolveControlledPackSource(rawSource, opts) {
  const ref = String(rawSource || "").trim();
  if (!ref || ref.includes("\0")) {
    return { ok: false, error: "打包来源路径为空或包含非法字符" };
  }
  if (ref.split(/[\\/]+/).some((seg) => seg === "..")) {
    return { ok: false, error: `已拦截非法路径穿越的打包来源「${ref.slice(0, 60)}」` };
  }
  if (isForbiddenWorkspacePath(ref, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })) {
    return { ok: false, error: `已拒绝打包受保护私密或敏感路径「${path.basename(ref)}」` };
  }

  const normRel = ref.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "");
  /** @type {Array<{ rootReal: string, candidate: string }>} */
  const candidates = [];

  for (const root of opts.allowedRoots) {
    if (!root.dir || !fs.existsSync(root.dir)) continue;
    let realRoot;
    try {
      realRoot = fs.realpathSync(path.resolve(root.dir));
    } catch {
      continue;
    }
    if (path.isAbsolute(ref)) {
      candidates.push({ rootReal: realRoot, candidate: path.resolve(ref) });
    } else {
      candidates.push({ rootReal: realRoot, candidate: path.resolve(realRoot, normRel) });
      // 支持带目录前缀，如 unpacked/<taskId>/a.png 或 generated-images/gen_xxx.png
      const prefix = `${root.label}/`;
      if (normRel.toLowerCase().startsWith(prefix.toLowerCase())) {
        const sub = normRel.slice(prefix.length);
        if (sub) {
          candidates.push({ rootReal: realRoot, candidate: path.resolve(realRoot, sub) });
        }
      }
      // 也支持按 basename 在单层目录匹配（如 generated-images / image-refs/inbound / butler-out / inbound）
      const base = path.basename(normRel);
      if (base === normRel && !base.startsWith(".")) {
        candidates.push({ rootReal: realRoot, candidate: path.join(realRoot, base) });
      }
    }
  }

  let sawForbidden = false;
  for (const { rootReal, candidate } of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let realTarget;
    let stat;
    try {
      realTarget = fs.realpathSync(candidate);
      stat = fs.statSync(realTarget);
    } catch {
      continue;
    }
    if (
      !isSameOrInsideDir(realTarget, rootReal) ||
      isForbiddenWorkspacePath(realTarget, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })
    ) {
      sawForbidden = true;
      continue;
    }
    if (stat.isFile() || stat.isDirectory()) {
      return {
        ok: true,
        resolvedPath: realTarget,
        isDir: stat.isDirectory(),
        baseName: path.basename(realTarget),
      };
    }
  }

  if (sawForbidden) {
    return { ok: false, error: `已拦截越权或受保护路径「${path.basename(ref)}」` };
  }
  return { ok: false, error: `未找到可打包的受控来源「${path.basename(ref)}」` };
}

/**
 * 将多个受控文件或子目录打包为 .zip 或 .tar.gz，落盘至 workspace-io/packed/（0600 权限）
 * @param {{
 *   sources: string[],
 *   archiveName?: string,
 *   format?: 'zip' | 'tar.gz',
 *   projectRoot: string,
 *   workspaceIoDir?: string,
 *   generatedImagesDir?: string,
 *   inboundImageRefsDir?: string,
 *   butlerOutputDir?: string,
 *   allowedReadDirs?: string[],
 *   privateDirs?: string[],
 *   stickersDir?: string,
 *   now?: number,
 *   maxOutputBytes?: number
 * }} opts
 * @returns {{
 *   ok: true,
 *   archiveId: string,
 *   fileName: string,
 *   filePath: string,
 *   fileUrl: string,
 *   mimeType: 'application/zip' | 'application/gzip',
 *   size: number,
 *   format: 'zip' | 'tar.gz',
 *   fileCount: number,
 *   entries: string[]
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function packFilesToControlledArchive(opts) {
  const rawSources = Array.isArray(opts.sources)
    ? opts.sources.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  if (rawSources.length === 0) {
    return { ok: false, error: "请至少提供一个待打包的文件或目录来源" };
  }

  const rawFormat = String(opts.format || "zip").trim().toLowerCase();
  /** @type {'zip' | 'tar.gz'} */
  let format;
  if (rawFormat === "zip" || rawFormat === "") {
    format = "zip";
  } else if (rawFormat === "tar.gz" || rawFormat === "tgz") {
    format = "tar.gz";
  } else {
    return { ok: false, error: '不支持的打包格式，仅支持 "zip" 或 "tar.gz"' };
  }

  const dirs = resolveWorkspaceIoDirs(opts.projectRoot, opts.workspaceIoDir);
  /** @type {Array<{ label: string, dir: string }>} */
  const allowedRoots = [];
  if (opts.generatedImagesDir) {
    allowedRoots.push({ label: "generated-images", dir: opts.generatedImagesDir });
  }
  if (opts.inboundImageRefsDir) {
    allowedRoots.push({ label: "image-refs/inbound", dir: opts.inboundImageRefsDir });
  }
  allowedRoots.push({ label: "workspace-io/unpacked", dir: dirs.unpackedDir });
  allowedRoots.push({ label: "unpacked", dir: dirs.unpackedDir });
  allowedRoots.push({ label: "workspace-io/inbound", dir: dirs.inboundDir });
  if (opts.butlerOutputDir) {
    allowedRoots.push({ label: "butler-out", dir: opts.butlerOutputDir });
  }
  if (Array.isArray(opts.allowedReadDirs)) {
    for (const d of opts.allowedReadDirs) {
      if (d) allowedRoots.push({ label: path.basename(d), dir: d });
    }
  }

  /** @type {Array<{ relPath: string, data: Buffer, mtime: Date }>} */
  const filesToPack = [];
  /** @type {Set<string>} */
  const usedRelPaths = new Set();
  const maxOutputBytes = opts.maxOutputBytes ?? MAX_PACK_OUTPUT_BYTES;
  let totalRawBytes = 0;

  /**
   * 避免重名条目冲突
   * @param {string} desired
   */
  const dedupeRelPath = (desired) => {
    if (!usedRelPaths.has(desired)) {
      usedRelPaths.add(desired);
      return desired;
    }
    const ext = path.posix.extname(desired);
    const stem = desired.slice(0, desired.length - ext.length);
    for (let n = 2; n < 1000; n += 1) {
      const next = `${stem}_${n}${ext}`;
      if (!usedRelPaths.has(next)) {
        usedRelPaths.add(next);
        return next;
      }
    }
    const fallback = `${stem}_${crypto.randomBytes(2).toString("hex")}${ext}`;
    usedRelPaths.add(fallback);
    return fallback;
  };

  /**
   * @param {string} absFile
   * @param {string} relPosix
   * @param {string} rootBoundary
   */
  const addSingleFile = (absFile, relPosix, rootBoundary) => {
    const realFile = fs.realpathSync(absFile);
    if (
      !isSameOrInsideDir(realFile, rootBoundary) ||
      isForbiddenWorkspacePath(realFile, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })
    ) {
      throw new Error(`已拒绝打包受保护或越权文件「${path.basename(absFile)}」`);
    }
    const stat = fs.statSync(realFile);
    if (!stat.isFile()) return;
    if (filesToPack.length >= MAX_UNPACK_FILE_COUNT) {
      throw new Error(`打包文件数量超过上限（最多 ${MAX_UNPACK_FILE_COUNT} 个文件）`);
    }
    totalRawBytes += stat.size;
    if (totalRawBytes > maxOutputBytes * 3) {
      throw new Error(`待打包文件总大小过大，超出上限`);
    }
    const data = fs.readFileSync(realFile);
    filesToPack.push({
      relPath: dedupeRelPath(relPosix),
      data,
      mtime: stat.mtime,
    });
  };

  /**
   * @param {string} dirPath
   * @param {string} relPrefix
   * @param {string} rootBoundary
   * @param {number} depth
   */
  const walkDir = (dirPath, relPrefix, rootBoundary, depth) => {
    if (depth > 10) return;
    const entries = fs
      .readdirSync(dirPath, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      const full = path.join(dirPath, entry.name);
      if (isForbiddenWorkspacePath(full, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })) {
        continue;
      }
      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }
      if (
        !isSameOrInsideDir(realFull, rootBoundary) ||
        isForbiddenWorkspacePath(realFull, { stickersDir: opts.stickersDir, privateDirs: opts.privateDirs })
      ) {
        continue;
      }
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (stat.isDirectory()) {
        walkDir(realFull, nextRel, rootBoundary, depth + 1);
      } else if (stat.isFile()) {
        addSingleFile(realFull, nextRel, rootBoundary);
      }
    }
  };

  try {
    for (const src of rawSources) {
      const resolved = resolveControlledPackSource(src, {
        allowedRoots,
        stickersDir: opts.stickersDir,
        privateDirs: opts.privateDirs,
      });
      if (!resolved.ok) {
        return resolved;
      }
      if (resolved.isDir) {
        walkDir(resolved.resolvedPath, resolved.baseName, resolved.resolvedPath, 0);
      } else {
        addSingleFile(resolved.resolvedPath, resolved.baseName, path.dirname(resolved.resolvedPath));
      }
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "收集待打包文件失败",
    };
  }

  if (filesToPack.length === 0) {
    return { ok: false, error: "未收集到任何可打包的合法文件" };
  }

  const built =
    format === "zip"
      ? buildZipBuffer(filesToPack, { maxOutputBytes })
      : buildTarGzBuffer(filesToPack, { maxOutputBytes });
  if (!built.ok) {
    return built;
  }

  const packedDir = ensureRestrictedDir(dirs.packedDir);
  const realPackedDir = fs.realpathSync(packedDir);
  const now = Math.trunc(Number(opts.now || Date.now()));
  const ext = format === "zip" ? ".zip" : ".tar.gz";
  const mimeType = format === "zip" ? "application/zip" : "application/gzip";

  // 严格净化 archiveName（只取 basename）
  let desiredBase = String(opts.archiveName || "").trim();
  if (desiredBase) {
    desiredBase = path.basename(desiredBase);
    desiredBase = sanitizeSafeFileName(desiredBase, `bundle${ext}`);
    // 剥离重复或不匹配后缀后补齐正确扩展名
    desiredBase = desiredBase.replace(/\.(?:zip|tar\.gz|tgz)$/i, "");
    if (!desiredBase || desiredBase.startsWith(".")) desiredBase = "bundle";
  } else {
    desiredBase = `bundle_${now}`;
  }
  const suffix = crypto.randomBytes(3).toString("hex");
  const fileName = `${desiredBase}_${suffix}${ext}`;
  const targetPath = path.join(realPackedDir, fileName);

  writeRestrictedFileAtomic(targetPath, built.buffer);
  const realTarget = fs.realpathSync(targetPath);
  if (!isStrictlyInsideDir(realTarget, realPackedDir)) {
    try {
      fs.rmSync(targetPath, { force: true });
    } catch {
      // ignore
    }
    return { ok: false, error: "打包产物落盘路径校验失败" };
  }

  const indexList = readJsonIndex(realPackedDir, PACKED_INDEX_FILE);
  indexList.unshift({
    archiveId: fileName,
    fileName,
    format,
    mimeType,
    sizeBytes: built.buffer.length,
    fileCount: filesToPack.length,
    entries: filesToPack.slice(0, 20).map((f) => f.relPath),
    createdAt: now,
  });
  writeJsonIndex(realPackedDir, PACKED_INDEX_FILE, indexList);

  cleanupWorkspaceIo(dirs.rootDir, { now });

  return {
    ok: true,
    archiveId: fileName,
    fileName,
    filePath: realTarget,
    fileUrl: `/api/attachments/packed/${encodeURIComponent(fileName)}`,
    mimeType,
    size: built.buffer.length,
    format,
    fileCount: filesToPack.length,
    entries: filesToPack.map((f) => f.relPath),
  };
}

// ── 受控打包产物二次校验与按 ID 解析 ──────────────────────────────────────────

/**
 * 校验打包产物绝对路径是否严格位于 workspace-io/packed/ 目录内（防软链逃逸）
 * @param {string} filePath
 * @param {string} packedDir
 * @returns {{
 *   ok: true,
 *   resolvedPath: string,
 *   fileId: string,
 *   fileName: string,
 *   mimeType: 'application/zip' | 'application/gzip',
 *   size: number
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function verifyPackedArchivePath(filePath, packedDir) {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) {
    return { ok: false, error: "打包产物路径无效" };
  }
  if (!packedDir || !fs.existsSync(packedDir)) {
    return { ok: false, error: "受控打包目录不存在" };
  }
  let realDir;
  try {
    realDir = fs.realpathSync(path.resolve(packedDir));
    if (!fs.statSync(realDir).isDirectory()) {
      return { ok: false, error: "受控打包目录无效" };
    }
  } catch {
    return { ok: false, error: "受控打包目录不可访问" };
  }

  const candidate = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(realDir, filePath);
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: "打包产物文件不存在" };
  }

  let realTarget;
  let stat;
  try {
    realTarget = fs.realpathSync(candidate);
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, error: "无法读取打包产物文件" };
  }

  if (!stat.isFile()) {
    return { ok: false, error: "打包产物目标不是普通文件" };
  }
  if (!isStrictlyInsideDir(realTarget, realDir)) {
    return { ok: false, error: "打包产物路径超出受控目录边界" };
  }
  const fileName = path.basename(realTarget);
  const fmt = detectArchiveFormatByName(fileName);
  if (!fmt) {
    return { ok: false, error: "打包产物扩展名不合法" };
  }
  if (stat.size <= 0 || stat.size > MAX_PACK_OUTPUT_BYTES) {
    return { ok: false, error: "打包产物大小超出允许范围" };
  }

  return {
    ok: true,
    resolvedPath: realTarget,
    fileId: fileName,
    fileName,
    mimeType: fmt === "zip" ? "application/zip" : "application/gzip",
    size: stat.size,
  };
}

/**
 * 按 ID 严格解析受控打包产物（用于 WebChat GET /api/attachments/packed/:id）
 * @param {string} rawId
 * @param {string} packedDir
 * @returns {{
 *   ok: true,
 *   resolvedPath: string,
 *   fileId: string,
 *   fileName: string,
 *   mimeType: 'application/zip' | 'application/gzip',
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 404,
 *   error: string
 * }}
 */
export function resolvePackedArchiveById(rawId, packedDir) {
  const id = String(rawId || "").trim();
  if (!id || hasPathTraversal(id)) {
    return { ok: false, statusCode: 400, error: "非法的压缩包标识" };
  }
  const baseName = path.basename(id);
  if (baseName !== id || baseName.startsWith(".")) {
    return { ok: false, statusCode: 400, error: "非法的压缩包文件名" };
  }
  if (!packedDir || !fs.existsSync(packedDir)) {
    return { ok: false, statusCode: 404, error: "压缩包不存在或已过期" };
  }
  const fullPath = path.join(path.resolve(packedDir), baseName);
  if (!fs.existsSync(fullPath)) {
    return { ok: false, statusCode: 404, error: "压缩包不存在或已过期" };
  }
  const verified = verifyPackedArchivePath(fullPath, packedDir);
  if (!verified.ok) {
    return { ok: false, statusCode: 400, error: verified.error };
  }
  return verified;
}

// ── 自动滚动清理与只读状态摘要（绝不暴露服务器绝对路径） ────────────────────

/**
 * 清理 workspace-io/{inbound,unpacked,packed} 中过期（TTL）或超数量上限（maxCount）的条目
 * @param {string} workspaceIoRoot
 * @param {{ now?: number, ttlHours?: number, maxCount?: number }} [opts]
 * @returns {{ removedInbound: number, removedUnpacked: number, removedPacked: number, totalRemoved: number }}
 */
export function cleanupWorkspaceIo(workspaceIoRoot, opts = {}) {
  const result = { removedInbound: 0, removedUnpacked: 0, removedPacked: 0, totalRemoved: 0 };
  if (!workspaceIoRoot || !fs.existsSync(workspaceIoRoot)) {
    return result;
  }

  const now = Number(opts.now || Date.now());
  const ttlHours =
    Number.isFinite(Number(opts.ttlHours)) && Number(opts.ttlHours) > 0
      ? Number(opts.ttlHours)
      : DEFAULT_WORKSPACE_IO_TTL_HOURS;
  const maxCount =
    Number.isFinite(Number(opts.maxCount)) && Number(opts.maxCount) >= 1
      ? Math.trunc(Number(opts.maxCount))
      : DEFAULT_WORKSPACE_IO_MAX_COUNT;
  const cutoff = now - ttlHours * 60 * 60 * 1000;

  // 1. inbound/
  const inboundDir = path.join(workspaceIoRoot, "inbound");
  if (fs.existsSync(inboundDir)) {
    try {
      const realDir = fs.realpathSync(inboundDir);
      const indexed = readJsonIndex(realDir, INBOUND_INDEX_FILE);
      /** @type {Map<string, Record<string, any>>} */
      const byFile = new Map();
      for (const rec of indexed) {
        const name = path.basename(String(rec.storedName || ""));
        if (!name || name.startsWith(".")) continue;
        const full = path.join(realDir, name);
        if (!fs.existsSync(full)) continue;
        byFile.set(name, rec);
      }
      for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        if (byFile.has(entry.name)) continue;
        try {
          const st = fs.statSync(path.join(realDir, entry.name));
          byFile.set(entry.name, {
            archiveId: path.parse(entry.name).name,
            storedName: entry.name,
            fileName: entry.name,
            format: detectArchiveFormatByName(entry.name) || "zip",
            sizeBytes: st.size,
            source: "inbound",
            createdAt: Math.trunc(st.mtimeMs),
          });
        } catch {
          // ignore
        }
      }
      const sorted = Array.from(byFile.values()).sort(
        (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
      );
      /** @type {Record<string, any>[]} */
      const kept = [];
      for (const rec of sorted) {
        const expired = Number(rec.createdAt || 0) < cutoff;
        const overLimit = kept.length >= maxCount;
        if (expired || overLimit) {
          try {
            fs.rmSync(path.join(realDir, path.basename(rec.storedName)), { force: true });
          } catch {
            // ignore
          }
          result.removedInbound += 1;
        } else {
          kept.push(rec);
        }
      }
      if (result.removedInbound > 0 || kept.length !== indexed.length) {
        writeJsonIndex(realDir, INBOUND_INDEX_FILE, kept);
      }
    } catch {
      // ignore
    }
  }

  // 2. unpacked/
  const unpackedDir = path.join(workspaceIoRoot, "unpacked");
  if (fs.existsSync(unpackedDir)) {
    try {
      const realDir = fs.realpathSync(unpackedDir);
      const indexed = readJsonIndex(realDir, UNPACKED_INDEX_FILE);
      /** @type {Map<string, Record<string, any>>} */
      const byTask = new Map();
      for (const rec of indexed) {
        const id = path.basename(String(rec.taskId || ""));
        if (!id || id.startsWith(".")) continue;
        const full = path.join(realDir, id);
        if (!fs.existsSync(full)) continue;
        byTask.set(id, rec);
      }
      for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
        if (byTask.has(entry.name)) continue;
        try {
          const st = fs.statSync(path.join(realDir, entry.name));
          byTask.set(entry.name, {
            taskId: entry.name,
            archiveName: entry.name,
            format: "zip",
            fileCount: 0,
            totalBytes: 0,
            createdAt: Math.trunc(st.mtimeMs),
            sampleFiles: [],
          });
        } catch {
          // ignore
        }
      }
      const sorted = Array.from(byTask.values()).sort(
        (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
      );
      /** @type {Record<string, any>[]} */
      const kept = [];
      for (const rec of sorted) {
        const expired = Number(rec.createdAt || 0) < cutoff;
        const overLimit = kept.length >= maxCount;
        if (expired || overLimit) {
          try {
            fs.rmSync(path.join(realDir, path.basename(rec.taskId)), {
              recursive: true,
              force: true,
            });
          } catch {
            // ignore
          }
          result.removedUnpacked += 1;
        } else {
          kept.push(rec);
        }
      }
      if (result.removedUnpacked > 0 || kept.length !== indexed.length) {
        writeJsonIndex(realDir, UNPACKED_INDEX_FILE, kept);
      }
    } catch {
      // ignore
    }
  }

  // 3. packed/
  const packedDir = path.join(workspaceIoRoot, "packed");
  if (fs.existsSync(packedDir)) {
    try {
      const realDir = fs.realpathSync(packedDir);
      const indexed = readJsonIndex(realDir, PACKED_INDEX_FILE);
      /** @type {Map<string, Record<string, any>>} */
      const byFile = new Map();
      for (const rec of indexed) {
        const name = path.basename(String(rec.fileName || rec.archiveId || ""));
        if (!name || name.startsWith(".")) continue;
        const full = path.join(realDir, name);
        if (!fs.existsSync(full)) continue;
        byFile.set(name, rec);
      }
      for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        if (byFile.has(entry.name)) continue;
        try {
          const st = fs.statSync(path.join(realDir, entry.name));
          byFile.set(entry.name, {
            archiveId: entry.name,
            fileName: entry.name,
            format: detectArchiveFormatByName(entry.name) || "zip",
            sizeBytes: st.size,
            fileCount: 0,
            createdAt: Math.trunc(st.mtimeMs),
          });
        } catch {
          // ignore
        }
      }
      const sorted = Array.from(byFile.values()).sort(
        (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
      );
      /** @type {Record<string, any>[]} */
      const kept = [];
      for (const rec of sorted) {
        const expired = Number(rec.createdAt || 0) < cutoff;
        const overLimit = kept.length >= maxCount;
        if (expired || overLimit) {
          try {
            fs.rmSync(path.join(realDir, path.basename(rec.fileName || rec.archiveId)), {
              force: true,
            });
          } catch {
            // ignore
          }
          result.removedPacked += 1;
        } else {
          kept.push(rec);
        }
      }
      if (result.removedPacked > 0 || kept.length !== indexed.length) {
        writeJsonIndex(realDir, PACKED_INDEX_FILE, kept);
      }
    } catch {
      // ignore
    }
  }

  result.totalRemoved =
    result.removedInbound + result.removedUnpacked + result.removedPacked;
  return result;
}

/**
 * 只读获取近期受控进站压缩包、解压工作区与打包产物摘要（绝不暴露服务器绝对路径）
 * @param {string} workspaceIoRoot
 * @param {{ limit?: number }} [opts]
 * @returns {{
 *   inbound: Array<{ archiveId: string, fileName: string, format: string, sizeBytes: number, source: string, createdAt: number }>,
 *   unpacked: Array<{ taskId: string, archiveName: string, format: string, fileCount: number, totalBytes: number, createdAt: number, sampleFiles: string[] }>,
 *   packed: Array<{ archiveId: string, fileName: string, format: string, sizeBytes: number, fileCount: number, createdAt: number, fileUrl: string }>,
 *   counts: { inbound: number, unpacked: number, packed: number, total: number }
 * }}
 */
export function getWorkspaceIoSummary(workspaceIoRoot, opts = {}) {
  const limit = Math.max(1, Math.min(50, Math.trunc(Number(opts.limit || 20))));
  const empty = {
    inbound: [],
    unpacked: [],
    packed: [],
    counts: { inbound: 0, unpacked: 0, packed: 0, total: 0 },
  };
  if (!workspaceIoRoot || !fs.existsSync(workspaceIoRoot)) {
    return empty;
  }

  const inboundDir = path.join(workspaceIoRoot, "inbound");
  const unpackedDir = path.join(workspaceIoRoot, "unpacked");
  const packedDir = path.join(workspaceIoRoot, "packed");

  const inbound = fs.existsSync(inboundDir)
    ? readJsonIndex(inboundDir, INBOUND_INDEX_FILE)
        .filter((r) => r?.storedName && fs.existsSync(path.join(inboundDir, path.basename(r.storedName))))
        .slice(0, limit)
        .map((r) => ({
          archiveId: String(r.archiveId || ""),
          fileName: path.basename(String(r.fileName || r.storedName || "")),
          format: String(r.format || "zip"),
          sizeBytes: Number(r.sizeBytes || 0),
          source: String(r.source || "inbound"),
          createdAt: Number(r.createdAt || 0),
        }))
    : [];

  const unpacked = fs.existsSync(unpackedDir)
    ? readJsonIndex(unpackedDir, UNPACKED_INDEX_FILE)
        .filter((r) => r?.taskId && fs.existsSync(path.join(unpackedDir, path.basename(r.taskId))))
        .slice(0, limit)
        .map((r) => ({
          taskId: path.basename(String(r.taskId || "")),
          archiveName: path.basename(String(r.archiveName || "")),
          format: String(r.format || "zip"),
          fileCount: Number(r.fileCount || 0),
          totalBytes: Number(r.totalBytes || 0),
          createdAt: Number(r.createdAt || 0),
          sampleFiles: Array.isArray(r.sampleFiles)
            ? r.sampleFiles.map((s) => String(s || "")).slice(0, 12)
            : [],
        }))
    : [];

  const packed = fs.existsSync(packedDir)
    ? readJsonIndex(packedDir, PACKED_INDEX_FILE)
        .filter((r) => r?.fileName && fs.existsSync(path.join(packedDir, path.basename(r.fileName))))
        .slice(0, limit)
        .map((r) => {
          const safeName = path.basename(String(r.fileName || r.archiveId || ""));
          return {
            archiveId: safeName,
            fileName: safeName,
            format: String(r.format || "zip"),
            sizeBytes: Number(r.sizeBytes || 0),
            fileCount: Number(r.fileCount || 0),
            createdAt: Number(r.createdAt || 0),
            fileUrl: `/api/attachments/packed/${encodeURIComponent(safeName)}`,
          };
        })
    : [];

  return {
    inbound,
    unpacked,
    packed,
    counts: {
      inbound: inbound.length,
      unpacked: unpacked.length,
      packed: packed.length,
      total: inbound.length + unpacked.length + packed.length,
    },
  };
}
