// @ts-check

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { SCHEMA_VERSION } from "../core/session-store.mjs";
import { resolveSessionUserKey } from "../core/chat-engine.mjs";
import {
  isQuietHours,
  formatLocalDateKey,
  mapActionToWakeOutcome,
  sanitizeWakeReason,
  evaluateWakeWatchdog,
  resolveActiveChatSkipMinutes,
  DEFAULT_QUIET_START_HOUR,
  DEFAULT_QUIET_END_HOUR,
  DEFAULT_MAX_PROACTIVE_PER_DAY,
} from "../worker/wake-loop.mjs";
import {
  MAX_IMAGE_BYTES,
  ALLOWED_IMAGE_MIMES,
  validateImageBuffer,
} from "../core/image-utils.mjs";
import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_UNSUPPORTED_AUDIO_FALLBACK,
  validateAudioBuffer,
  detectAudioDurationSec,
  normalizeDurationSec,
} from "../audio/stt-pipeline.mjs";
import {
  FishAudioTtsPipeline,
  DEFAULT_FISH_TTS_CONFIG,
  DEFAULT_MIN_SPEED,
  DEFAULT_MAX_SPEED,
  FISH_SPEED_HARD_MIN,
  FISH_SPEED_HARD_MAX,
  resolveDynamicTtsSpeed,
} from "../audio/tts-pipeline.mjs";
import {
  MAX_DOCUMENT_BYTES,
  hasPathTraversal,
  validateDocumentUpload,
  resolveControlledOutputPath,
  persistFileToInboxDedup,
} from "../core/file-utils.mjs";
import {
  MAX_STICKER_BYTES,
  ensureStickerLibrary,
  listStickers,
  resolveSticker,
  saveStickerToLibrary,
} from "../core/sticker-store.mjs";
import {
  BookLibrary,
  DEFAULT_MAX_BOOK_BYTES,
} from "../core/book-library.mjs";
import { renderWebChatHtml } from "./webchat-ui.mjs";
import { sanitizeLogText } from "../core/log-sanitizer.mjs";
import {
  verifyDeviceToken,
  timingSafeEqualStr,
} from "./webchat-devices.mjs";
import {
  DEFAULT_IMAGE_GEN_TIMEOUT_MS,
  maskApiKey,
  redactImageGenSecret,
  normalizeImageGenBaseUrl,
  validateImageGenModel,
  validateImageGenSize,
  validateImageGenQuality,
  validateImageGenOutputFormat,
  validateImageGenOutputCompression,
  validateImageGenTimeoutMs,
  resolveGeneratedImagesDir,
  resolveGeneratedImageById,
  resolveImageGenLedgerPath,
  readImageGenLedger,
  upsertEnvVarAtomic,
  writeJsonAtomicPreserveSymlink,
  testImageGenConnection,
} from "../butler/image-gen.mjs";
import {
  MAX_INBOUND_ARCHIVE_BYTES,
  cleanupWorkspaceIo,
  getWorkspaceIoSummary,
  isSupportedArchiveFileName,
  resolvePackedArchiveById,
  resolveWorkspaceIoDirs,
  stageInboundArchive,
} from "../butler/archive-io.mjs";

export const WEBCHAT_SESSION_COOKIE = "xiangchu_webchat_session";
export const WEBCHAT_SESSION_MAX_AGE_SEC = 90 * 24 * 60 * 60;
export const CLEARED_BACKUP_ID_RE = /^bk_[a-zA-Z0-9_-]{6,64}$/;

/**
 * 严格校验并锁定清空留念备份文件路径在 cleared-backups/ 隔离目录内：
 * - 拒绝 ..、/、\、%2f、%5c、空字节与非法字符；
 * - 强制要求 id 匹配白名单正则 CLEARED_BACKUP_ID_RE；
 * - 拒绝符号链接并用 fs.realpathSync 二次锁定真实目录边界。
 *
 * @param {string} rawId
 * @param {string} backupsDir
 * @returns {{ ok: true, id: string, fileName: string, resolvedPath: string } | { ok: false, statusCode: number, error: string }}
 */
export function resolveIsolatedBackupPath(rawId, backupsDir) {
  const raw = String(rawId || "");
  if (
    !raw ||
    raw.includes("\0") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    /%2f|%5c|%2e/i.test(raw)
  ) {
    return { ok: false, statusCode: 400, error: "Invalid backup id" };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { ok: false, statusCode: 400, error: "Invalid backup id" };
  }

  if (
    !decoded ||
    decoded.includes("\0") ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("..") ||
    !CLEARED_BACKUP_ID_RE.test(decoded)
  ) {
    return { ok: false, statusCode: 400, error: "Invalid backup id" };
  }

  const baseDir = path.resolve(backupsDir);
  if (!fs.existsSync(baseDir)) {
    return { ok: false, statusCode: 404, error: "Backup not found" };
  }

  let realBase;
  try {
    realBase = fs.realpathSync(baseDir);
  } catch {
    return { ok: false, statusCode: 404, error: "Backup not found" };
  }

  const fileName = `${decoded}.json`;
  const candidate = path.resolve(realBase, fileName);
  const cmpBase = process.platform === "win32" ? realBase.toLowerCase() : realBase;
  const cmpCand = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  if (!cmpCand.startsWith(`${cmpBase}${path.sep}`)) {
    return { ok: false, statusCode: 400, error: "Invalid backup path" };
  }

  if (!fs.existsSync(candidate)) {
    return { ok: false, statusCode: 404, error: "Backup not found" };
  }

  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      return { ok: false, statusCode: 400, error: "Symbolic link backup rejected" };
    }
    const realCand = fs.realpathSync(candidate);
    const cmpRealCand = process.platform === "win32" ? realCand.toLowerCase() : realCand;
    if (!cmpRealCand.startsWith(`${cmpBase}${path.sep}`)) {
      return { ok: false, statusCode: 400, error: "Backup path escaped isolated directory" };
    }
    if (!fs.statSync(realCand).isFile()) {
      return { ok: false, statusCode: 404, error: "Backup not found" };
    }
    return { ok: true, id: decoded, fileName, resolvedPath: realCand };
  } catch {
    return { ok: false, statusCode: 404, error: "Backup not found" };
  }
}

/**
 * 判断监听地址是否为全网卡通配绑定（0.0.0.0 / ::）
 * @param {string} host
 * @returns {boolean}
 */
export function isWildcardBindHost(host) {
  const h = String(host || "").trim().toLowerCase();
  return h === "0.0.0.0" || h === "::" || h === "[::]" || h === "::0" || h === "0:0:0:0:0:0:0:0";
}

/**
 * 解析 HTTP Cookie 请求头
 * @param {string | undefined} cookieHeader
 * @returns {Record<string, string>}
 */
export function parseCookies(cookieHeader) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/**
 * 规范化 host:port（补全默认端口以便同源比对）
 * @param {string} rawHost
 * @param {'http:'|'https:'} protocol
 * @returns {string}
 */
function normalizeHostPort(rawHost, protocol) {
  const trimmed = String(rawHost || "").trim().toLowerCase();
  if (!trimmed) return "";
  try {
    const u = new URL(`${protocol}//${trimmed}`);
    const port = u.port || (protocol === "https:" ? "443" : "80");
    return `${u.hostname.toLowerCase()}:${port}`;
  } catch {
    return "";
  }
}

/**
 * 校验修改状态类请求（POST/PUT/DELETE/PATCH）的同源边界：
 * - 无 Origin 头（如 curl / 脚本携带 Bearer 调用）照常放行；
 * - 携带 Origin 时必须与 Host 同源，同时拦截 Sec-Fetch-Site: cross-site。
 * @param {http.IncomingMessage} req
 * @returns {{ ok: boolean, reason?: string }}
 */
export function isSameOriginMutationAllowed(req) {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "Cross-site Sec-Fetch-Site request blocked" };
  }

  const rawOrigin = req.headers.origin;
  if (!rawOrigin || typeof rawOrigin !== "string" || !rawOrigin.trim()) {
    return { ok: true };
  }

  let originUrl;
  try {
    originUrl = new URL(rawOrigin.trim());
  } catch {
    return { ok: false, reason: "Invalid Origin header" };
  }
  if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
    return { ok: false, reason: "Unsupported Origin protocol" };
  }

  const hostHeader = String(req.headers.host || "").trim();
  if (!hostHeader) {
    return { ok: false, reason: "Missing Host header for Origin check" };
  }

  const protocol = /** @type {'http:'|'https:'} */ (originUrl.protocol);
  const originKey = normalizeHostPort(originUrl.host, protocol);
  const hostKey = normalizeHostPort(hostHeader, protocol);
  if (!originKey || !hostKey || originKey !== hostKey) {
    return { ok: false, reason: `Origin (${originUrl.host}) does not match Host (${hostHeader})` };
  }
  return { ok: true };
}

/**
 * 判断当前请求是否经由 HTTPS 传输（仅 HTTPS 下启用 Secure Cookie 属性，保障局域网 HTTP 正常保存）
 * @param {http.IncomingMessage} req
 * @returns {boolean}
 */
function isHttpsRequest(req) {
  const socketEncrypted = Boolean(/** @type {any} */ (req.socket)?.encrypted);
  if (socketEncrypted) return true;
  const xfp = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return xfp === "https";
}

/**
 * 构造持久化会话 Cookie（HttpOnly; SameSite=Lax; 90天；仅 HTTPS 加 Secure）
 * @param {string} value
 * @param {boolean} isHttps
 * @param {number} maxAgeSec
 * @returns {string}
 */
function buildSessionCookieHeader(value, isHttps, maxAgeSec) {
  const parts = [
    `${WEBCHAT_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
  ];
  if (maxAgeSec <= 0) {
    parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  }
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

/**
 * 确保 WebChat Bearer Token 存在（首次启动自动生成 0600 权限随机密钥）
 * @param {string} tokenFilePath
 * @returns {string}
 */
export function ensureWebChatToken(tokenFilePath) {
  const absPath = path.resolve(tokenFilePath);
  if (fs.existsSync(absPath)) {
    const existing = fs.readFileSync(absPath, "utf8").trim();
    if (existing.length >= 16) {
      return existing;
    }
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(absPath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(absPath, 0o600);
  } catch {
    // Windows NTFS 上 chmod 仅部分生效，忽略非 POSIX 错误
  }
  return token;
}

/**
 * 常量时间校验 Authorization: Bearer <token>
 * @param {string | undefined} authHeader
 * @param {string} expectedToken
 * @returns {boolean}
 */
export function verifyBearerToken(authHeader, expectedToken) {
  if (!authHeader || !expectedToken) return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const provided = match[1].trim();
  const bufA = Buffer.from(provided, "utf8");
  const bufB = Buffer.from(expectedToken, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 读取 HTTP JSON 请求体（带大小上限保护）
 * @param {http.IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Record<string, unknown>>}
 */
function readJsonBody(req, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * 读取 HTTP 原始二进制请求体（带大小上限保护，超限抛出 statusCode=413 错误）
 * @param {http.IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        const err = /** @type {Error & { statusCode?: number }} */ (
          new Error(`Payload too large (max ${maxBytes} bytes)`)
        );
        err.statusCode = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * 从 multipart/form-data 二进制请求体中提取全部文件分片及文本字段（支持单条消息原子多附件混发）
 * @param {Buffer} rawBody
 * @param {string} boundary
 * @returns {{ files: Array<{ fieldName: string, buffer: Buffer, fileName: string, contentType: string }>, fields: Record<string, string> }}
 */
function parseMultipartFormMulti(rawBody, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");
  /** @type {Array<{ fieldName: string, buffer: Buffer, fileName: string, contentType: string }>} */
  const files = [];
  /** @type {Record<string, string>} */
  const fields = {};

  let offset = rawBody.indexOf(delimiter);
  while (offset !== -1) {
    offset += delimiter.length;
    if (rawBody.subarray(offset, offset + 2).toString("utf8") === "--") {
      break;
    }
    if (rawBody.subarray(offset, offset + 2).toString("utf8") === "\r\n") {
      offset += 2;
    }
    const headerEnd = rawBody.indexOf(headerSep, offset);
    if (headerEnd === -1) break;
    const headerText = rawBody.subarray(offset, headerEnd).toString("utf8");
    const contentStart = headerEnd + headerSep.length;
    const nextBoundary = rawBody.indexOf(delimiter, contentStart);
    if (nextBoundary === -1) break;
    let contentEnd = nextBoundary;
    if (
      contentEnd >= contentStart + 2 &&
      rawBody[contentEnd - 2] === 0x0d &&
      rawBody[contentEnd - 1] === 0x0a
    ) {
      contentEnd -= 2;
    }

    const nameMatch = headerText.match(/\bname="([^"]+)"/i);
    const fileNameStarMatch = headerText.match(/\bfilename\*=UTF-8''([^\r\n;]+)/i);
    const fileNameMatch = headerText.match(/\bfilename="([^"]+)"/i);
    const ctMatch = headerText.match(/content-type:\s*([^\r\n;]+)/i);
    if (fileNameStarMatch || fileNameMatch || ctMatch) {
      let decodedName = "file";
      if (fileNameStarMatch) {
        try {
          decodedName = decodeURIComponent(fileNameStarMatch[1].trim());
        } catch {
          decodedName = fileNameStarMatch[1].trim();
        }
      } else if (fileNameMatch) {
        decodedName = fileNameMatch[1];
      }
      files.push({
        fieldName: nameMatch ? nameMatch[1] : "file",
        buffer: rawBody.subarray(contentStart, contentEnd),
        fileName: decodedName,
        contentType: ctMatch ? ctMatch[1].trim().toLowerCase() : "",
      });
    } else if (nameMatch) {
      fields[nameMatch[1]] = rawBody.subarray(contentStart, contentEnd).toString("utf8").trim();
    }

    offset = nextBoundary;
  }
  return { files, fields };
}

/**
 * 从 multipart/form-data 二进制请求体中提取首个文件分片及文本字段
 * @param {Buffer} rawBody
 * @param {string} boundary
 * @returns {{ file: { buffer: Buffer, fileName: string, contentType: string } | null, fields: Record<string, string> }}
 */
function parseMultipartForm(rawBody, boundary) {
  const { files, fields } = parseMultipartFormMulti(rawBody, boundary);
  return { file: files[0] ?? null, fields };
}

/**
 * 轻量 TCP 端口可达性探测（用于 SenseVoice 健康灯，严禁泄露敏感配置或长超时阻塞）
 * @param {string} rawUrl
 * @param {number} [timeoutMs]
 * @returns {Promise<{ ok: boolean, reason: string }>}
 */
function probeTcpReachable(rawUrl, timeoutMs = 800) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return Promise.resolve({ ok: false, reason: "语音识别地址格式无效" });
  }
  const host = parsed.hostname;
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (!host || !Number.isFinite(port) || port <= 0) {
    return Promise.resolve({ ok: false, reason: "语音识别地址缺少主机或端口" });
  }
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (ok, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // ignore
      }
      resolve({ ok, reason });
    };
    const timer = setTimeout(() => {
      done(false, "语音识别服务连接超时");
    }, timeoutMs);
    timer.unref?.();
    sock.once("connect", () => done(true, "本机识别服务可达"));
    sock.once("error", () => done(false, "识别服务不可达，将降级为提示"));
  });
}

/**
 * 校验并清洗可配置的独立浏览器（noVNC）入口地址（严禁写死外网地址或允许 javascript: 协议）
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
function sanitizeBrowserUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return u.toString();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 将入站文档持久化落盘至白名单 inboxDir（保留可读原始文件名，避免冲突覆盖，严防路径穿越）
 * @param {string} inboxDir
 * @param {string} safeFileName
 * @param {Buffer} buf
 * @returns {string}
 */
function persistFileToInbox(inboxDir, safeFileName, buf) {
  return persistFileToInboxDedup(inboxDir, safeFileName, buf).filePath;
}

/**
 * 从 multipart/form-data 二进制请求体中提取首个文件分片
 * @param {Buffer} rawBody
 * @param {string} boundary
 * @returns {{ buffer: Buffer, fileName: string, contentType: string } | null}
 */
function parseMultipartSingleFile(rawBody, boundary) {
  return parseMultipartForm(rawBody, boundary).file;
}

/**
 * 清理上传文件名，去除路径分隔符与控制字符
 * @param {string} rawName
 * @returns {string}
 */
function sanitizeFileName(rawName) {
  const base = path.basename(String(rawName || "image")).replace(/[\r\n\0<>:"/\\|?*]+/g, "_").trim();
  return base.slice(0, 80) || "image";
}

/**
 * @param {http.ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string | string[]>} [extraHeaders]
 */
function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

const __webchatDir = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__webchatDir, "..", "..");

/**
 * 读取 package.json 中的软件版本号
 * @param {string} projectRoot
 * @returns {string}
 */
export function readPackageVersion(projectRoot) {
  try {
    const pkgPath = path.join(path.resolve(projectRoot), "package.json");
    if (!fs.existsSync(pkgPath)) return "0.0.0";
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    return typeof parsed?.version === "string" && parsed.version.trim()
      ? parsed.version.trim()
      : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * 脱敏内部错误信息，严禁对外 HTTP 响应暴露内部报错堆栈原文
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizeErrorForHttp(raw) {
  if (raw == null) return null;
  const text = sanitizeLogText(String(raw), 400).trim();
  if (!text) return null;
  // 剥离多行堆栈帧（\n    at ...），仅保留首行简要摘要
  const firstLine = text.split(/\r?\n/)[0].replace(/\s+at\s+\S+.*$/i, "").trim();
  if (!firstLine) return "Internal error";
  return firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine;
}

/**
 * 读取最近一次升级/回滚状态摘要（严格只读，支持双槽位 logs/upgrade-state.json）
 * @param {string} projectRoot
 * @param {string} [explicitStateFile]
 * @returns {{
 *   status: string,
 *   lastAction: string | null,
 *   fromVersion: string | null,
 *   toVersion: string | null,
 *   previousRelease: string | null,
 *   currentRelease: string | null,
 *   backupPath: string | null,
 *   updatedAt: string | null,
 *   error: string | null
 * }}
 */
export function readLatestUpgradeSummary(projectRoot, explicitStateFile) {
  const candidates = [
    explicitStateFile,
    process.env.UPGRADE_STATE_FILE,
    path.resolve(projectRoot, "..", "logs", "upgrade-state.json"),
    path.resolve(projectRoot, "..", "..", "logs", "upgrade-state.json"),
    path.resolve(projectRoot, "logs", "upgrade-state.json"),
  ].filter((p) => typeof p === "string" && p.trim().length > 0);

  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && typeof raw === "object") {
        return {
          status: typeof raw.status === "string" ? raw.status : "unknown",
          lastAction: typeof raw.lastAction === "string" ? raw.lastAction : null,
          fromVersion: typeof raw.fromVersion === "string" ? raw.fromVersion : null,
          toVersion: typeof raw.toVersion === "string" ? raw.toVersion : null,
          previousRelease: typeof raw.previousRelease === "string" ? raw.previousRelease : null,
          currentRelease: typeof raw.currentRelease === "string" ? raw.currentRelease : null,
          backupPath: typeof raw.backupPath === "string" ? raw.backupPath : null,
          updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
          error: typeof raw.error === "string" ? raw.error : null,
        };
      }
    } catch {
      // ignore unreadable or corrupted state file
    }
  }

  return {
    status: "none",
    lastAction: null,
    fromVersion: null,
    toVersion: null,
    previousRelease: null,
    currentRelease: null,
    backupPath: null,
    updatedAt: null,
    error: null,
  };
}

/**
 * WebChat 本地通道（默认仅绑定 127.0.0.1:18090 + 0600 自动生成 Bearer Token 鉴权）
 */
export class WebChatChannel {
  /**
   * @param {{
   *   host?: string,
   *   port?: number,
   *   tokenFile: string,
   *   deviceTokensFile?: string,
   *   audioDir?: string,
   *   uploadDir?: string,
   *   inboxDir?: string | (() => string),
   *   butlerOutputDir?: string | (() => string),
   *   generatedImagesDir?: string | (() => string),
   *   stickerWhitelistDir?: string | (() => string),
   *   envFilePath?: string,
   *   runtimeConfigPath?: string,
   *   imageGenFetchImpl?: typeof fetch,
   *   maxImageBytes?: number,
   *   maxStickerBytes?: number,
   *   maxFileBytes?: number,
   *   maxAudioBytes?: number,
   *   agentId: string,
   *   userId: string,
   *   store: import('../core/session-store.mjs').SessionStore,
   *   chatEngine?: import('../core/chat-engine.mjs').ChatEngine,
   *   memoryClient?: import('../core/memory-client.mjs').ReadOnlyMemoryClient,
   *   sttPipeline?: import('../audio/stt-pipeline.mjs').SenseVoiceSttPipeline,
   *   bookLibrary?: import('../core/book-library.mjs').BookLibrary,
   *   wakeLoop?: import('../worker/wake-loop.mjs').WakeLoopWorker,
   *   getFeishuStatus?: () => { enabled: boolean, mode?: string, connected: boolean, reason?: string },
   *   sttHealthProbe?: (url: string) => Promise<{ ok: boolean, reason?: string }>,
   *   cdpBrowser?: import('../butler/cdp-browser.mjs').CdpBrowserClient | null,
   *   cdpHealthProbe?: () => Promise<{ ok: boolean, enabled?: boolean, browserVersion?: string, tabCount?: number, lastConnectedAt?: number, reason?: string, error?: string }>,
   *   browserNoVncUrl?: string,
   *   runtimeConfigManager?: { get: () => import('../types.mjs').RuntimeConfig, getStatus?: () => Record<string, unknown> },
   *   projectRoot?: string,
   *   upgradeStateFile?: string,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    /** @type {'webchat'} */
    this.name = "webchat";
    this.host = opts.host || "127.0.0.1";
    this.port = opts.port ?? 18090;
    this.tokenFile = opts.tokenFile;
    this.deviceTokensFile = path.resolve(
      opts.deviceTokensFile ||
        path.join(path.dirname(path.resolve(opts.tokenFile)), "webchat-devices.json")
    );
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : DEFAULT_PROJECT_ROOT;
    this.upgradeStateFile = opts.upgradeStateFile;
    this.runtimeConfigManager = opts.runtimeConfigManager ?? null;
    this.appVersion = readPackageVersion(this.projectRoot);
    this.startedAt = Date.now();
    this.audioDir = path.resolve(
      opts.audioDir || path.join(path.dirname(path.resolve(opts.tokenFile)), "audio")
    );
    this.uploadDir = path.resolve(
      opts.uploadDir || path.join(path.dirname(path.resolve(opts.tokenFile)), "uploads")
    );
    const dbDir =
      opts.store?.dbPath && opts.store.dbPath !== ":memory:"
        ? path.dirname(path.resolve(opts.store.dbPath))
        : path.dirname(path.resolve(opts.tokenFile));
    this.clearedBackupsDir = path.resolve(
      opts.clearedBackupsDir || path.join(dbDir, "cleared-backups")
    );
    /** @type {{ fingerprint: string, backup: { id: string, createdAt: string, createdAtMs: number, messageCount: number, fileName: string, relativePath: string } } | null} */
    this._lastManualBackup = null;
    this._inboxDirOpt = opts.inboxDir || null;
    this._butlerOutputDirOpt =
      opts.butlerOutputDir ||
      path.join(path.dirname(path.resolve(opts.tokenFile)), "butler-out");
    this._generatedImagesDirOpt = opts.generatedImagesDir || null;
    this._workspaceIoDirOpt = opts.workspaceIoDir || null;
    this._stickerWhitelistDirOpt =
      opts.stickerWhitelistDir || path.resolve("config/stickers");
    this.envFilePath = opts.envFilePath ? path.resolve(opts.envFilePath) : "";
    this.runtimeConfigPath = opts.runtimeConfigPath ? path.resolve(opts.runtimeConfigPath) : "";
    this.imageGenFetchImpl = opts.imageGenFetchImpl ?? globalThis.fetch;
    this.ttsPipeline = opts.ttsPipeline ?? opts.chatEngine?.ttsPipeline ?? null;
    this.ttsFetchImpl =
      opts.ttsFetchImpl ?? this.ttsPipeline?.fetchImpl ?? globalThis.fetch;
    this.maxImageBytes = opts.maxImageBytes ?? MAX_IMAGE_BYTES;
    this.maxStickerBytes = opts.maxStickerBytes ?? MAX_STICKER_BYTES;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_DOCUMENT_BYTES;
    this.sttPipeline = opts.sttPipeline ?? opts.chatEngine?.sttPipeline ?? null;
    this.memoryClient = opts.memoryClient ?? opts.chatEngine?.memoryClient ?? null;
    this.getFeishuStatus = opts.getFeishuStatus ?? null;
    this.sttHealthProbe = opts.sttHealthProbe ?? probeTcpReachable;
    this.cdpBrowser = opts.cdpBrowser ?? null;
    this.cdpHealthProbe =
      opts.cdpHealthProbe ??
      (this.cdpBrowser ? () => this.cdpBrowser.probeCdpHealth() : null);
    this._browserNoVncUrlOpt = opts.browserNoVncUrl ?? "";
    this._channelProbeCache = {
      /** @type {{ checkedAt: number, value: { status: string, statusLabel: string, reason: string } } | null} */
      memory: null,
      /** @type {{ checkedAt: number, value: { status: string, statusLabel: string, reason: string } } | null} */
      stt: null,
      /** @type {{ checkedAt: number, value: { status: string, statusLabel: string, reason: string, browserVersion: string, tabCount: number, lastConnectedAt: number } } | null} */
      cdp: null,
    };
    this.maxAudioBytes =
      opts.maxAudioBytes ??
      this.sttPipeline?.getMaxAudioBytes() ??
      DEFAULT_MAX_AUDIO_BYTES;
    this.agentId = opts.agentId;
    this.userId = opts.userId;
    this.store = opts.store;
    this.chatEngine = opts.chatEngine;
    this.wakeLoop = opts.wakeLoop ?? opts.chatEngine?.wakeLoop ?? null;
    this.bookLibrary =
      opts.bookLibrary ??
      new BookLibrary({
        store: opts.store,
        getBooksConfig: () => opts.chatEngine?.getRuntimeConfig?.()?.books,
        getTimeZone: () => opts.chatEngine?.getRuntimeConfig?.()?.wakeLoop?.timezone,
        projectRoot: path.dirname(path.resolve(opts.tokenFile)),
        logger: opts.logger ?? console,
      });
    this.broadcastQueueMaxLength =
      typeof opts.broadcastQueueMaxLength === "number" && opts.broadcastQueueMaxLength > 0
        ? Math.floor(opts.broadcastQueueMaxLength)
        : 50;
    this.broadcastQueueTtlMs =
      typeof opts.broadcastQueueTtlMs === "number" && opts.broadcastQueueTtlMs > 0
        ? opts.broadcastQueueTtlMs
        : 30 * 60 * 1000;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.logger = opts.logger ?? console;

    /** @type {string} */
    this.token = ensureWebChatToken(this.tokenFile);
    /** @type {http.Server | null} */
    this.server = null;
    /** @type {((ev: import('../types.mjs').InboundEvent) => Promise<void>) | null} */
    this._onEvent = null;
    /** @type {Map<string, import('../types.mjs').OutboundAction[]>} */
    this._pendingReplies = new Map();
    /** @type {Array<{ action: import('../types.mjs').OutboundAction, createdAt: number }>} */
    this._broadcastQueue = [];
    /** @type {ReturnType<typeof setInterval> | null} */
    this._broadcastCleanupTimer = null;
    /** @type {Set<http.ServerResponse>} */
    this._eventClients = new Set();
    /** @type {number} */
    this.sseKeepaliveMs =
      typeof opts.sseKeepaliveMs === "number" && opts.sseKeepaliveMs >= 100
        ? Math.floor(opts.sseKeepaliveMs)
        : 25_000;
    /** @type {ReturnType<typeof setInterval> | null} */
    this._sseKeepaliveTimer = null;
    /** @type {Array<() => void>} */
    this._unsubRealtime = [];
  }

  /**
   * @param {(ev: import('../types.mjs').InboundEvent) => Promise<void>} [onEvent]
   * @returns {Promise<void>}
   */
  async start(onEvent) {
    this._onEvent = onEvent ?? null;
    if (this.server) return;
    try {
      ensureStickerLibrary(this._getStickerWhitelistDir());
    } catch (err) {
      this.logger.warn(
        `[webchat] Failed to initialize sticker library: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (isWildcardBindHost(this.host)) {
      this.logger.warn(
        `[webchat] SECURITY WARNING: WebChat is bound to wildcard host "${this.host}". ` +
          `This exposes WebChat on ALL network interfaces (including VPN / virtual NICs). ` +
          `Bind to "127.0.0.1" or a specific LAN IP instead.`
      );
    }

    this.server = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        const safeErr =
          sanitizeErrorForHttp(err instanceof Error ? err.message : String(err)) ||
          "Internal server error";
        this.logger.error(`[webchat] Unhandled request error: ${sanitizeLogText(safeErr)}`);
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: safeErr,
          });
        } else {
          res.end();
        }
      });
    });

    await new Promise((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.port, this.host, () => {
        this.server?.removeListener("error", reject);
        resolve(undefined);
      });
    });

    const addr = this.server.address();
    if (addr && typeof addr === "object") {
      this.port = addr.port;
    }

    if (!this._broadcastCleanupTimer) {
      const intervalMs = Math.max(1000, Math.min(5 * 60 * 1000, Math.floor(this.broadcastQueueTtlMs / 2) || 60_000));
      this._broadcastCleanupTimer = setInterval(() => {
        this.pruneBroadcastQueue();
      }, intervalMs);
      this._broadcastCleanupTimer.unref();
    }

    // 订阅跨通道实时事件（飞书入站/出站、会话切窗/清空、诊断回执与自唤醒状态）
    this._attachRealtimeListeners();

    if (!this._sseKeepaliveTimer) {
      this._sseKeepaliveTimer = setInterval(() => {
        if (this._eventClients.size === 0) return;
        for (const client of this._eventClients) {
          try {
            if (client.writableEnded || client.destroyed) {
              this._eventClients.delete(client);
            } else {
              client.write(": keepalive\n\n");
            }
          } catch {
            this._eventClients.delete(client);
          }
        }
      }, this.sseKeepaliveMs);
      this._sseKeepaliveTimer.unref();
    }
  }

  /**
   * 绑定 SessionStore 与 ChatEngine 的跨通道实时事件监听（stop 时完整注销防泄漏）
   */
  _attachRealtimeListeners() {
    this._detachRealtimeListeners();
    if (typeof this.store?.onChange === "function") {
      const unsubStore = this.store.onChange((ev) => {
        if (!ev || this._eventClients.size === 0) return;
        const sessionUserId = this.resolveSessionUserId();
        if (ev.type === "message" && ev.message) {
          const current = this.store.getCurrentSession(sessionUserId);
          if (current && ev.sessionId && ev.sessionId !== current.session_id) {
            return;
          }
          let diagnostics = null;
          if (
            ev.message.role === "assistant" &&
            ev.message.event_id &&
            typeof this.chatEngine?.getRecentDiagnostics === "function"
          ) {
            const recent = this.chatEngine.getRecentDiagnostics(20);
            diagnostics = recent.find((d) => d && d.eventId === ev.message.event_id) ?? null;
          }
          this.broadcastEvent({
            type: "message",
            sessionId: ev.sessionId,
            latestMessageId: ev.message.id,
            message: ev.message,
            ...(diagnostics ? { diagnostics } : {}),
          });
        } else if (ev.type === "session_rollover") {
          if (ev.userId && ev.userId !== sessionUserId) return;
          this.broadcastEvent({
            type: "session_rollover",
            oldSessionId: ev.oldSessionId,
            sessionId: ev.sessionId,
            session: ev.session,
            inheritedCount: ev.inheritedCount ?? 0,
          });
        } else if (ev.type === "session_clear") {
          const current = this.store.getCurrentSession(sessionUserId);
          if (current && ev.sessionId && ev.sessionId !== current.session_id) return;
          this.broadcastEvent({
            type: "session_clear",
            sessionId: ev.sessionId,
            deletedCount: ev.deletedCount ?? 0,
            session: ev.session ?? null,
          });
        } else if (ev.type === "wake_state" || ev.type === "presence_state") {
          if (ev.userId && ev.userId !== sessionUserId) return;
          this.broadcastEvent({
            type: "telemetry_updated",
            reason: ev.type,
            timestamp: ev.updatedAt || this.nowFn(),
          });
        }
      });
      this._unsubRealtime.push(unsubStore);
    }

    if (typeof this.chatEngine?.onDiagnostics === "function") {
      const unsubDiag = this.chatEngine.onDiagnostics((diag) => {
        if (!diag || this._eventClients.size === 0) return;
        this.broadcastEvent({
          type: "diagnostics",
          sessionId: diag.sessionId || null,
          eventId: diag.eventId || null,
          diagnostics: diag,
        });
      });
      this._unsubRealtime.push(unsubDiag);
    }
  }

  /**
   * 注销所有实时监听器，防止重复绑定或内存泄漏
   */
  _detachRealtimeListeners() {
    for (const unsub of this._unsubRealtime) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this._unsubRealtime = [];
  }

  /**
   * 向所有在线 SSE 客户端广播结构化实时事件
   * @param {Record<string, unknown>} payload
   * @returns {number} 成功推送的客户端数量
   */
  broadcastEvent(payload) {
    if (this._eventClients.size === 0) return 0;
    const frame = `data: ${JSON.stringify(payload)}\n\n`;
    let delivered = 0;
    for (const client of this._eventClients) {
      try {
        if (client.writableEnded || client.destroyed) {
          this._eventClients.delete(client);
          continue;
        }
        client.write(frame);
        delivered += 1;
      } catch {
        this._eventClients.delete(client);
      }
    }
    return delivered;
  }

  /**
   * 清理过期的广播缓存并强制裁剪至最大队列上限，防止无浏览器连接长期挂机导致内存累积
   * @param {number} [now]
   * @returns {number} 清理后剩余条目数
   */
  pruneBroadcastQueue(now = this.nowFn()) {
    if (this._broadcastQueue.length === 0) {
      this._pendingReplies.delete("webchat:broadcast");
      return 0;
    }
    const ttlMs = this.broadcastQueueTtlMs;
    const maxLen = this.broadcastQueueMaxLength;
    let filtered = this._broadcastQueue.filter(
      (entry) => now - entry.createdAt <= ttlMs
    );
    if (filtered.length > maxLen) {
      filtered = filtered.slice(-maxLen);
    }
    this._broadcastQueue = filtered;
    if (filtered.length === 0) {
      this._pendingReplies.delete("webchat:broadcast");
    } else {
      this._pendingReplies.set(
        "webchat:broadcast",
        filtered.map((entry) => entry.action)
      );
    }
    return filtered.length;
  }

  /**
   * @param {string} chatId
   * @param {import('../types.mjs').OutboundAction} action
   * @returns {Promise<void>}
   */
  async send(chatId, action) {
    if (chatId === "webchat:broadcast") {
      const now = this.nowFn();
      this._broadcastQueue.push({ action, createdAt: now });
      this.pruneBroadcastQueue(now);
      return;
    }
    const queue = this._pendingReplies.get(chatId) ?? [];
    queue.push(action);
    this._pendingReplies.set(chatId, queue);
  }

  /**
   * 统一解析当前 WebChat 对应的主会话键（与 ChatEngine / WakeLoopWorker 保持一致）
   * @returns {string}
   */
  resolveSessionUserId() {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    if (this.chatEngine && typeof this.chatEngine.resolveSessionUserId === "function" && runtime) {
      return this.chatEngine.resolveSessionUserId(
        /** @type {any} */ ({ channel: "webchat", userId: this.userId }),
        runtime
      );
    }
    return resolveSessionUserKey({
      channel: "webchat",
      userId: this.userId,
      defaultUserId: this.userId,
      unifiedConversation: runtime ? runtime.session?.unifiedConversation !== false : true,
    });
  }

  /**
   * 主动消息广播至 WebChat 活跃会话与已连接的 SSE 客户端
   * @param {import('../types.mjs').OutboundAction} action
   * @param {{ persist?: boolean }} [opts]
   * @returns {Promise<boolean>}
   */
  async broadcastProactive(action, opts = {}) {
    const hasGeneratedImage = Boolean(action && action.isGeneratedImage && action.imageUrl);
    if (!action || action.type === "silent" || (!action.text && !hasGeneratedImage)) {
      return false;
    }
    const persist = opts.persist !== false;
    const now = this.nowFn();
    const sessionUserId = this.resolveSessionUserId();
    const session =
      this.store.getCurrentSession(sessionUserId) ??
      this.store.createSession(sessionUserId, now);
    let messageId = null;
    if (persist) {
      const persistedContent = hasGeneratedImage
        ? action.text
          ? `${action.text}\n[生成图片：${action.imageUrl}]`
          : `[生成图片：${action.imageUrl}]`
        : action.text || "";
      messageId = this.store.appendMessage(session.session_id, "assistant", persistedContent, now);
    }
    await this.send("webchat:broadcast", action);

    this.broadcastEvent({
      type: "proactive",
      action,
      session,
      created_at: now,
      ...(messageId ? { messageId } : {}),
    });
    return true;
  }

  /**
   * @returns {Promise<void>}
   */
  async stop() {
    this._detachRealtimeListeners();
    if (this._sseKeepaliveTimer) {
      clearInterval(this._sseKeepaliveTimer);
      this._sseKeepaliveTimer = null;
    }
    if (this._broadcastCleanupTimer) {
      clearInterval(this._broadcastCleanupTimer);
      this._broadcastCleanupTimer = null;
    }
    for (const client of this._eventClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this._eventClients.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }

  /**
   * @returns {string}
   */
  getBaseUrl() {
    return `http://${this.host}:${this.port}`;
  }

  /**
   * 校验候选令牌（优先比对主 WEBCHAT_TOKEN，其次校验未吊销的独立设备长期令牌）
   * @param {string} rawToken
   * @returns {{ ok: boolean, authType: 'master'|'device'|null, device: import('./webchat-devices.mjs').PublicDeviceRecord | null }}
   */
  _verifyCandidateToken(rawToken) {
    const candidate = String(rawToken || "").trim();
    if (!candidate) {
      return { ok: false, authType: null, device: null };
    }
    if (timingSafeEqualStr(candidate, this.token)) {
      return { ok: true, authType: "master", device: null };
    }
    const devCheck = verifyDeviceToken(this.deviceTokensFile, candidate, {
      now: this.nowFn(),
    });
    if (devCheck.valid && devCheck.device) {
      return { ok: true, authType: "device", device: devCheck.device };
    }
    return { ok: false, authType: null, device: null };
  }

  /**
   * 鉴权 HTTP 请求（同时支持 Authorization: Bearer 与持久化 HttpOnly Cookie）
   * @param {http.IncomingMessage} req
   * @returns {{ ok: boolean, authType: 'master'|'device'|null, device: import('./webchat-devices.mjs').PublicDeviceRecord | null }}
   */
  _authenticateRequest(req) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && authHeader.trim()) {
      const match = authHeader.match(/^Bearer\s+(.+)$/i);
      if (match) {
        return this._verifyCandidateToken(match[1].trim());
      }
      return { ok: false, authType: null, device: null };
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[WEBCHAT_SESSION_COOKIE];
    if (cookieToken) {
      return this._verifyCandidateToken(cookieToken);
    }
    return { ok: false, authType: null, device: null };
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://${this.host}:${this.port}`);
    const method = (req.method || "GET").toUpperCase();

    // 极简未鉴权存活探针（零泄露内部版本/路径/堆栈，供 upgrade.mjs 与容器健康检查使用）
    if (method === "GET" && url.pathname === "/healthz") {
      const sqliteOk =
        typeof this.store.ping === "function" ? Boolean(this.store.ping().ok) : true;
      sendJson(res, sqliteOk ? 200 : 503, { ok: sqliteOk });
      return;
    }

    if (method === "GET" && url.pathname === "/") {
      const html = renderWebChatHtml(this.agentId);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": Buffer.byteLength(html),
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    // 所有 /api/* 路由：先校验修改状态类请求的同源边界，再执行鉴权（支持主 Token、设备长期令牌、HttpOnly Cookie）
    if (url.pathname.startsWith("/api/")) {
      if (method === "POST" || method === "PUT" || method === "DELETE" || method === "PATCH") {
        const originCheck = isSameOriginMutationAllowed(req);
        if (!originCheck.ok) {
          sendJson(res, 403, {
            error: "Forbidden: cross-origin state-changing request blocked",
          });
          return;
        }
      }

      // 退出登录：清除持久化会话 Cookie
      if (method === "POST" && url.pathname === "/api/auth/logout") {
        const clearCookie = buildSessionCookieHeader("", isHttpsRequest(req), 0);
        sendJson(res, 200, { ok: true }, { "Set-Cookie": clearCookie });
        return;
      }

      // 登录换取 90 天持久化 HttpOnly Cookie（兼容主 WEBCHAT_TOKEN 与独立设备长期令牌）
      if (method === "POST" && url.pathname === "/api/auth/login") {
        let candidate = "";
        const bearerMatch = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
        if (bearerMatch) {
          candidate = bearerMatch[1].trim();
        } else {
          try {
            const body = await readJsonBody(req, 16 * 1024);
            if (typeof body.token === "string") candidate = body.token.trim();
          } catch {
            sendJson(res, 400, { error: "Invalid JSON body" });
            return;
          }
        }
        const verified = this._verifyCandidateToken(candidate);
        if (!verified.ok) {
          sendJson(res, 401, { error: "Unauthorized: invalid master or device token" });
          return;
        }
        const cookieHeader = buildSessionCookieHeader(
          candidate,
          isHttpsRequest(req),
          WEBCHAT_SESSION_MAX_AGE_SEC
        );
        sendJson(
          res,
          200,
          {
            ok: true,
            authType: verified.authType,
            device: verified.device,
          },
          { "Set-Cookie": cookieHeader }
        );
        return;
      }

      const auth = this._authenticateRequest(req);
      if (!auth.ok) {
        sendJson(res, 401, { error: "Unauthorized: valid Bearer token required" });
        return;
      }

      if (method === "GET" && url.pathname === "/api/auth/me") {
        sendJson(res, 200, {
          ok: true,
          authType: auth.authType,
          device: auth.device,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/health") {
        const health = this._getHealthSnapshot();
        sendJson(res, health.ok ? 200 : 503, health);
        return;
      }

      if (method === "GET" && url.pathname === "/api/telemetry") {
        const telemetry = await this._getTelemetrySnapshot();
        sendJson(res, 200, telemetry);
        return;
      }

      if (method === "GET" && url.pathname === "/api/diagnostics") {
        const rawLimit = Number(url.searchParams.get("limit") || 50);
        const limit = Math.max(1, Math.min(50, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50));
        const filterEventId = String(url.searchParams.get("eventId") || "").trim();
        const allItems =
          typeof this.chatEngine?.getRecentDiagnostics === "function"
            ? this.chatEngine.getRecentDiagnostics(limit)
            : [];
        const items = filterEventId
          ? allItems.filter((item) => item && item.eventId === filterEventId)
          : allItems;
        sendJson(res, 200, {
          ok: true,
          count: items.length,
          items,
          latest: items.length > 0 ? items[items.length - 1] : null,
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/history") {
        const sessionUserId = this.resolveSessionUserId();
        const session = this.store.getCurrentSession(sessionUserId);
        const allMessages = session
          ? this.store.getSessionMessages(session.session_id)
          : [];
        const rawAfterId = Number(url.searchParams.get("afterId") || 0);
        const afterId = Number.isFinite(rawAfterId) && rawAfterId > 0 ? Math.trunc(rawAfterId) : 0;
        const reqSessionId = String(url.searchParams.get("sessionId") || "").trim();
        const sameSession = !reqSessionId || (session && session.session_id === reqSessionId);
        const incremental = afterId > 0 && sameSession;
        const messages = incremental
          ? allMessages.filter((m) => Number(m.id || 0) > afterId)
          : allMessages;
        const latestMessageId =
          allMessages.length > 0 ? Number(allMessages[allMessages.length - 1].id || 0) : 0;
        sendJson(res, 200, {
          session,
          messages,
          incremental,
          latestMessageId,
          wakeStatus: this._getWakeStatusSnapshot(),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/status") {
        const sessionUserId = this.resolveSessionUserId();
        const session = this.store.getCurrentSession(sessionUserId);
        const pendingCandidates = this.store.listMemoryCandidates({
          status: "pending",
          limit: 100,
        }).length;
        const health = this._getHealthSnapshot();
        sendJson(res, 200, {
          agentId: this.agentId,
          userId: sessionUserId,
          version: health.version,
          schemaVersion: health.schemaVersion,
          activeTurns: health.activeTurns,
          sqlite: health.sqlite,
          config: health.config,
          upgrade: health.upgrade,
          session,
          openLoops: this.store.listActiveOpenLoops(Date.now(), 5),
          verbalHabits: this.store.listActiveVerbalHabits(Date.now(), 5),
          pendingMemoryCandidates: pendingCandidates,
          wakeStatus: this._getWakeStatusSnapshot(),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/books") {
        await this._handleBooksList(res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/books") {
        await this._handleBookUpload(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/chat") {
        await this._handleChatPost(req, res, url.searchParams.get("stream") === "1");
        return;
      }

      if (method === "POST" && url.pathname === "/api/attachments/image") {
        await this._handleImageUpload(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/attachments/file") {
        await this._handleFileUpload(req, res);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/attachments/out/")) {
        const rawId = url.pathname.slice("/api/attachments/out/".length);
        await this._handleOutputFileGet(rawId, res);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/attachments/generated/")) {
        const rawId = url.pathname.slice("/api/attachments/generated/".length);
        await this._handleGeneratedImageGet(rawId, res);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/attachments/packed/")) {
        const rawId = url.pathname.slice("/api/attachments/packed/".length);
        await this._handlePackedArchiveGet(rawId, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/workspace-io") {
        this._handleWorkspaceIoGet(res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/workspace-io/cleanup") {
        this._handleWorkspaceIoCleanup(res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/settings/image-gen/ledger") {
        this._handleImageGenLedgerGet(url, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/settings/image-gen") {
        this._handleImageGenSettingsGet(res);
        return;
      }

      if (method === "PUT" && url.pathname === "/api/settings/image-gen") {
        await this._handleImageGenSettingsPut(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/settings/image-gen/test") {
        await this._handleImageGenSettingsTest(req, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/settings/tts") {
        this._handleTtsSettingsGet(res);
        return;
      }

      if (method === "PUT" && url.pathname === "/api/settings/tts") {
        await this._handleTtsSettingsPut(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/settings/tts/test") {
        await this._handleTtsSettingsTest(req, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/stickers") {
        await this._handleStickersList(res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/stickers") {
        await this._handleStickerUpload(req, res);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/stickers/")) {
        const rawName = url.pathname.slice("/api/stickers/".length);
        await this._handleStickerGet(rawName, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/audio/in") {
        await this._handleAudioIn(
          req,
          res,
          url.searchParams.get("stream") === "1",
          url.searchParams
        );
        return;
      }

      if (method === "POST" && url.pathname === "/api/session/new") {
        await this._handleSessionNew(req, res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/session/clear") {
        await this._handleSessionClear(res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/history/backups") {
        await this._handleHistoryBackupCreate(res);
        return;
      }

      if (
        method === "GET" &&
        url.pathname.startsWith("/api/history/backups/") &&
        url.pathname.endsWith("/download")
      ) {
        const rawId = url.pathname.slice(
          "/api/history/backups/".length,
          url.pathname.length - "/download".length
        );
        await this._handleHistoryBackupDownload(rawId, res);
        return;
      }

      if (method === "DELETE" && url.pathname.startsWith("/api/history/backups/")) {
        const rawId = url.pathname.slice("/api/history/backups/".length);
        await this._handleHistoryBackupDelete(rawId, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/verbal-habits") {
        this._handleVerbalHabitsList(res);
        return;
      }

      if (method === "POST" && url.pathname === "/api/verbal-habits") {
        await this._handleVerbalHabitCreate(req, res);
        return;
      }

      if (method === "DELETE" && url.pathname.startsWith("/api/verbal-habits/")) {
        const rawId = url.pathname.slice("/api/verbal-habits/".length);
        this._handleVerbalHabitDelete(rawId, res);
        return;
      }

      if (method === "GET" && url.pathname === "/api/events") {
        const sessionUserId = this.resolveSessionUserId();
        const currentSession = this.store.getCurrentSession(sessionUserId);
        const existingMsgs = currentSession
          ? this.store.getSessionMessages(currentSession.session_id)
          : [];
        const latestMessageId =
          existingMsgs.length > 0 ? Number(existingMsgs[existingMsgs.length - 1].id || 0) : 0;

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(
          `data: ${JSON.stringify({
            type: "connected",
            sessionId: currentSession?.session_id || null,
            latestMessageId,
          })}\n\n`
        );
        this._eventClients.add(res);
        const cleanup = () => {
          this._eventClients.delete(res);
        };
        req.once("close", cleanup);
        res.once("close", cleanup);
        res.once("error", cleanup);
        return;
      }

      if (method === "GET" && url.pathname.startsWith("/api/audio/")) {
        const rawId = url.pathname.slice("/api/audio/".length);
        await this._handleAudioGet(rawId, res);
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  }

  /**
   * 汇总运行态健康探测与版本/数据库/配置/升级摘要（严格只读、需 Bearer 鉴权，不泄露密钥与内部堆栈）
   */
  _getHealthSnapshot() {
    const rawSqlite =
      typeof this.store.ping === "function"
        ? this.store.ping()
        : { ok: true, schemaVersion: SCHEMA_VERSION, journalMode: "unknown" };
    const sqlite = {
      ok: Boolean(rawSqlite.ok),
      schemaVersion: rawSqlite.schemaVersion || SCHEMA_VERSION,
      journalMode: rawSqlite.journalMode || "unknown",
      ...(rawSqlite.error ? { error: sanitizeErrorForHttp(rawSqlite.error) } : {}),
    };
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const cfgStatus = this.runtimeConfigManager?.getStatus?.() ?? null;
    const rawUpgrade = readLatestUpgradeSummary(this.projectRoot, this.upgradeStateFile);
    const upgrade = {
      ...rawUpgrade,
      error: sanitizeErrorForHttp(rawUpgrade.error),
    };
    const activeTurns = this.chatEngine?.activeTurns ?? 0;

    return {
      ok: Boolean(sqlite.ok),
      channel: "webchat",
      version: this.appVersion,
      schemaVersion: sqlite.schemaVersion || SCHEMA_VERSION,
      expectedSchemaVersion: SCHEMA_VERSION,
      pid: process.pid,
      uptimeSec: Math.max(0, Math.floor((Date.now() - this.startedAt) / 1000)),
      activeTurns,
      sqlite,
      config: {
        ok: cfgStatus ? Boolean(cfgStatus.ok) : true,
        lastReloadAt: cfgStatus?.lastReloadAt ?? null,
        lastReloadError: sanitizeErrorForHttp(cfgStatus?.lastReloadError),
        unifiedConversation: runtime ? runtime.session?.unifiedConversation !== false : true,
        wakeLoopEnabled: Boolean(runtime?.wakeLoop?.enabled),
        butlerEnabled: Boolean(runtime?.butler?.enabled),
        inboundSttEnabled: Boolean(runtime?.audio?.inboundSttEnabled),
        outboundTtsEnabled: Boolean(runtime?.audio?.outboundTtsEnabled),
      },
      upgrade,
    };
  }

  /**
   * 获取持久化入站文件目录（与 mcpBus.getInboxDir() 对齐，供文档原子混发落盘）
   * @returns {string}
   */
  _getInboxDir() {
    if (typeof this._inboxDirOpt === "function") {
      return path.resolve(this._inboxDirOpt());
    }
    if (typeof this._inboxDirOpt === "string" && this._inboxDirOpt.trim()) {
      return path.resolve(this._inboxDirOpt.trim());
    }
    if (typeof this.chatEngine?.mcpBus?.getInboxDir === "function") {
      return path.resolve(this.chatEngine.mcpBus.getInboxDir());
    }
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const raw = runtime?.butler?.inboxDir;
    if (typeof raw === "string" && raw.trim()) {
      return path.isAbsolute(raw.trim())
        ? path.resolve(raw.trim())
        : path.resolve(this.projectRoot, raw.trim());
    }
    return path.resolve(path.dirname(path.resolve(this.tokenFile)), "inbox");
  }

  /**
   * 获取可配置的独立浏览器（noVNC）入口地址（未配置返回 null，绝不写死外网地址）
   * @returns {string | null}
   */
  _getBrowserNoVncUrl() {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const candidates = [
      this._browserNoVncUrlOpt,
      /** @type {any} */ (runtime)?.browser?.noVncUrl,
      /** @type {any} */ (runtime)?.webchat?.browserUrl,
      process.env.BROWSER_NOVNC_URL,
    ];
    for (const c of candidates) {
      const cleaned = sanitizeBrowserUrl(c);
      if (cleaned) return cleaned;
    }
    return null;
  }

  /**
   * 汇总「聊诊一体」右侧状态台所需的全部人类可读只读遥测数据（Bearer 鉴权，零密钥/零写能力）
   * @param {number} [now]
   */
  async _getTelemetrySnapshot(now = this.nowFn()) {
    const sessionUserId = this.resolveSessionUserId();
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const wakeCfg = runtime?.wakeLoop ?? {};
    const wakeEnabled = wakeCfg.enabled === true;
    const quietStart = wakeCfg.quietStartHour ?? DEFAULT_QUIET_START_HOUR;
    const quietEnd = wakeCfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR;
    const quietWakeMinute = wakeCfg.quietWakeMinute ?? 0;
    const activeChatSkipMin = resolveActiveChatSkipMinutes(wakeCfg);
    const proactiveCapToday =
      wakeCfg.maxProactivePerDay ?? wakeCfg.dailyProactiveCap ?? DEFAULT_MAX_PROACTIVE_PER_DAY;

    const wakeStatus = this._getWakeStatusSnapshot(now);
    const rawWakeState = this.store.getWakeState(sessionUserId);
    const presence = this.store.getPresenceState(sessionUserId);
    const todayKey = formatLocalDateKey(now);
    const proactiveCountToday =
      rawWakeState && rawWakeState.proactive_date === todayKey
        ? Math.max(0, Number(rawWakeState.proactive_count_today || 0))
        : 0;
    const sleepLockUntil = rawWakeState?.sleep_lock_until || 0;
    const sleepLocked = sleepLockUntil > now;
    const inQuietHours = isQuietHours(now, quietStart, quietEnd, quietWakeMinute);
    const unreadLocked = Boolean(rawWakeState?.last_proactive_unread);
    const hitDailyCap = proactiveCountToday >= proactiveCapToday;
    const nextWakeSource = wakeStatus.nextWakeSource === "self" ? "self" : "auto";
    const queuedWakeCount = wakeStatus.queuedWakeCount ? 1 : 0;
    const customWake = wakeStatus.customWake || null;
    const lastAction = wakeStatus.lastAction || rawWakeState?.last_action || "";
    const lastWakeOutcome =
      wakeStatus.lastWakeOutcome || mapActionToWakeOutcome(lastAction);
    const lastWakeReason =
      wakeStatus.lastWakeReason ||
      sanitizeWakeReason(wakeStatus.lastReason || rawWakeState?.last_reason || "");
    const lastWakeToolCalls = Array.isArray(wakeStatus.lastWakeToolCalls)
      ? wakeStatus.lastWakeToolCalls
      : [];

    const pad2 = (n) => String(Math.max(0, Math.trunc(Number(n) || 0))).padStart(2, "0");
    const quietWindowLabel = `${pad2(quietStart)}:00–${pad2(quietEnd)}:${pad2(quietWakeMinute)} 夜间静默`;
    const quietRespectsSelf = wakeCfg.quietHoursRespectSelfSchedule !== false;

    let interceptReason = "无";
    if (!wakeEnabled) {
      interceptReason = "自唤醒已关闭";
    } else if (nextWakeSource === "self" && customWake) {
      if (quietRespectsSelf && inQuietHours) {
        interceptReason = quietWindowLabel;
      }
    } else if (sleepLocked) {
      interceptReason = "晚安睡眠锁";
    } else if (inQuietHours) {
      interceptReason = quietWindowLabel;
    } else if (unreadLocked) {
      interceptReason = "上一条未读防连发";
    } else if (hitDailyCap) {
      interceptReason = `已达今日主动上限（${proactiveCapToday} 次）`;
    }

    const wdStatus =
      wakeStatus.watchdogStatus || wakeStatus.watchdog?.status || "healthy";
    const wdReason = sanitizeWakeReason(
      wakeStatus.watchdogReason || wakeStatus.watchdog?.reason || ""
    );
    const consecutiveErrors = Math.max(
      0,
      Math.trunc(
        Number(
          wakeStatus.consecutiveErrors ??
            wakeStatus.watchdog?.consecutiveErrors ??
            0
        )
      )
    );

    /** @type {'running'|'quiet_cooldown'|'disabled'|'error'} */
    let schedulerState = "running";
    let schedulerLabel = nextWakeSource === "self" ? "她自排" : "运行中";
    if (!wakeEnabled) {
      schedulerState = "disabled";
      schedulerLabel = "已关闭";
    } else if (wdStatus === "error") {
      schedulerState = "error";
      schedulerLabel = "异常（连续报错）";
    } else if (wdStatus === "stale") {
      schedulerState = "error";
      schedulerLabel = "异常（心跳停滞）";
    } else if (wakeStatus.watchdog?.overdue) {
      schedulerState = "error";
      schedulerLabel = "异常（超时未醒）";
    } else if (interceptReason !== "无") {
      schedulerState = "quiet_cooldown";
      schedulerLabel = "静默冷却";
    }

    const nextWakeAt = wakeStatus.nextWakeAt || 0;
    const countdownSec = nextWakeAt > now ? Math.max(0, Math.floor((nextWakeAt - now) / 1000)) : 0;

    // 1. 飞书长连接状态灯
    let feishuLight;
    if (typeof this.getFeishuStatus === "function") {
      const fsStat = this.getFeishuStatus();
      if (!fsStat || !fsStat.enabled) {
        feishuLight = {
          label: "飞书长连接",
          status: "disabled",
          statusLabel: "未启用",
          reason: fsStat?.reason || "飞书通道未开启",
        };
      } else if (fsStat.connected) {
        feishuLight = {
          label: "飞书长连接",
          status: "online",
          statusLabel: "在线",
          reason: fsStat.reason || "长连接运行中",
        };
      } else {
        feishuLight = {
          label: "飞书长连接",
          status: "offline",
          statusLabel: "异常",
          reason: sanitizeErrorForHttp(fsStat.reason) || "连接未建立",
        };
      }
    } else {
      const fsEnabled = Boolean(this.chatEngine?.staticConfig?.channels?.feishu?.enabled);
      feishuLight = fsEnabled
        ? {
            label: "飞书长连接",
            status: "degraded",
            statusLabel: "未知",
            reason: "未注入飞书实时探针",
          }
        : {
            label: "飞书长连接",
            status: "disabled",
            statusLabel: "未启用",
            reason: "飞书通道未开启",
          };
    }

    // 2. 记忆库（xiangchu-mem）状态灯（5s 轻量缓存）
    let memLight;
    const cacheTtlMs = 5000;
    if (
      this._channelProbeCache.memory &&
      now - this._channelProbeCache.memory.checkedAt < cacheTtlMs
    ) {
      memLight = { label: "记忆库（xiangchu-mem）", ...this._channelProbeCache.memory.value };
    } else if (!this.memoryClient || typeof this.memoryClient.status !== "function") {
      memLight = {
        label: "记忆库（xiangchu-mem）",
        status: "disabled",
        statusLabel: "未配置",
        reason: "未挂载只读记忆客户端",
      };
    } else {
      try {
        const ms = await this.memoryClient.status();
        let val;
        if (!ms.configured) {
          val = { status: "disabled", statusLabel: "未配置", reason: "记忆库未启用或未配置" };
        } else if (ms.ok) {
          val = { status: "online", statusLabel: "在线", reason: "只读召回就绪" };
        } else {
          val = {
            status: "degraded",
            statusLabel: "降级",
            reason: "记忆库暂不可达，已降级为本地会话",
          };
        }
        this._channelProbeCache.memory = { checkedAt: now, value: val };
        memLight = { label: "记忆库（xiangchu-mem）", ...val };
      } catch {
        const val = {
          status: "offline",
          statusLabel: "异常",
          reason: "记忆库状态探测失败",
        };
        this._channelProbeCache.memory = { checkedAt: now, value: val };
        memLight = { label: "记忆库（xiangchu-mem）", ...val };
      }
    }

    // 3. 语音识别（SenseVoice）状态灯（5s 轻量缓存）
    let sttLight;
    const sttEnabled = Boolean(runtime?.audio?.inboundSttEnabled);
    const sttUrl = String(runtime?.audio?.senseVoice?.url || "").trim();
    if (!sttEnabled) {
      sttLight = {
        label: "语音识别（SenseVoice）",
        status: "disabled",
        statusLabel: "未启用",
        reason: "入站语音识别已关闭",
      };
    } else if (!sttUrl) {
      sttLight = {
        label: "语音识别（SenseVoice）",
        status: "degraded",
        statusLabel: "降级",
        reason: "未配置 SenseVoice 地址",
      };
    } else if (
      this._channelProbeCache.stt &&
      now - this._channelProbeCache.stt.checkedAt < cacheTtlMs
    ) {
      sttLight = { label: "语音识别（SenseVoice）", ...this._channelProbeCache.stt.value };
    } else {
      try {
        const probe = await this.sttHealthProbe(sttUrl);
        const val = probe?.ok
          ? {
              status: "online",
              statusLabel: "在线",
              reason: probe.reason || "本机识别服务可达",
            }
          : {
              status: "offline",
              statusLabel: "异常",
              reason: sanitizeErrorForHttp(probe?.reason) || "识别服务不可达，将降级为提示",
            };
        this._channelProbeCache.stt = { checkedAt: now, value: val };
        sttLight = { label: "语音识别（SenseVoice）", ...val };
      } catch {
        const val = {
          status: "offline",
          statusLabel: "异常",
          reason: "识别服务探测异常",
        };
        this._channelProbeCache.stt = { checkedAt: now, value: val };
        sttLight = { label: "语音识别（SenseVoice）", ...val };
      }
    }

    // 4. 语音合成（Fish Audio）状态灯（绝不暴露 apiKey）
    const ttsEnabled = Boolean(runtime?.audio?.outboundTtsEnabled);
    const hasFishKey = Boolean(String(runtime?.audio?.fishTts?.apiKey || "").trim());
    const fishModel = String(runtime?.audio?.fishTts?.model || "s3-pro-free").trim();
    let ttsLight;
    if (!ttsEnabled) {
      ttsLight = {
        label: "语音合成（Fish Audio）",
        status: "disabled",
        statusLabel: "未启用",
        reason: "出站语音合成已关闭",
      };
    } else if (!hasFishKey) {
      ttsLight = {
        label: "语音合成（Fish Audio）",
        status: "degraded",
        statusLabel: "降级",
        reason: "未配置 Fish Audio 凭证，语音将降级为文字",
      };
    } else {
      ttsLight = {
        label: "语音合成（Fish Audio）",
        status: "online",
        statusLabel: "在线",
        reason: `模型 ${fishModel} 已就绪`,
      };
    }

    // 5. CDP 浏览器只读探活状态灯（5s 轻量缓存，严禁暴露 Cookie / WS 敏感路径 / 堆栈）
    let cdpLight;
    const cdpEnabled = runtime?.browser?.enabled !== false;
    if (!cdpEnabled) {
      cdpLight = {
        label: "CDP 浏览器",
        status: "disabled",
        statusLabel: "未启用",
        reason: "CDP 浏览器只读能力已关闭",
        browserVersion: "",
        tabCount: 0,
        lastConnectedAt: this._channelProbeCache.cdp?.value?.lastConnectedAt || 0,
      };
    } else if (!this.cdpHealthProbe) {
      cdpLight = {
        label: "CDP 浏览器",
        status: "disabled",
        statusLabel: "未挂载",
        reason: "未挂载 CDP 浏览器探针",
        browserVersion: "",
        tabCount: 0,
        lastConnectedAt: 0,
      };
    } else if (
      this._channelProbeCache.cdp &&
      now - this._channelProbeCache.cdp.checkedAt < cacheTtlMs
    ) {
      cdpLight = { label: "CDP 浏览器", ...this._channelProbeCache.cdp.value };
    } else {
      const prevLastConnected = this._channelProbeCache.cdp?.value?.lastConnectedAt || 0;
      try {
        const probe = await this.cdpHealthProbe();
        const lastConnectedAt = Number(probe?.lastConnectedAt || 0) || prevLastConnected;
        const val =
          probe?.enabled === false
            ? {
                status: "disabled",
                statusLabel: "未启用",
                reason: sanitizeErrorForHttp(probe?.reason) || "CDP 浏览器只读能力已关闭",
                browserVersion: "",
                tabCount: 0,
                lastConnectedAt,
              }
            : probe?.ok
              ? {
                  status: "online",
                  statusLabel: "在线",
                  reason:
                    sanitizeErrorForHttp(probe?.reason) ||
                    `${probe.browserVersion || "Chrome"} · ${Number(probe.tabCount || 0)} 个标签页`,
                  browserVersion: String(probe.browserVersion || "").trim(),
                  tabCount: Math.max(0, Math.trunc(Number(probe.tabCount || 0))),
                  lastConnectedAt: lastConnectedAt || now,
                }
              : {
                  status: "offline",
                  statusLabel: "离线",
                  reason: sanitizeErrorForHttp(probe?.reason) || "CDP 浏览器未连接",
                  browserVersion: "",
                  tabCount: 0,
                  lastConnectedAt,
                };
        this._channelProbeCache.cdp = { checkedAt: now, value: val };
        cdpLight = { label: "CDP 浏览器", ...val };
      } catch {
        const val = {
          status: "offline",
          statusLabel: "离线",
          reason: "CDP 浏览器探活失败",
          browserVersion: "",
          tabCount: 0,
          lastConnectedAt: prevLastConnected,
        };
        this._channelProbeCache.cdp = { checkedAt: now, value: val };
        cdpLight = { label: "CDP 浏览器", ...val };
      }
    }

    // 6. 书库统计与当前书签进度
    const books = this.bookLibrary ? this.bookLibrary.listBooks({ scanExternal: false }) : [];
    const sortedBooks = [...books].sort(
      (a, b) => (b.bookmark?.updated_at || b.updated_at || 0) - (a.bookmark?.updated_at || a.updated_at || 0)
    );
    const activeBook = sortedBooks[0] ?? null;
    let currentBook = null;
    if (activeBook) {
      const chCount = Math.max(1, Number(activeBook.chapter_count || 1));
      const chIdx = Math.max(0, Number(activeBook.bookmark?.chapter_index || 0));
      const paraIdx = Math.max(0, Number(activeBook.bookmark?.paragraph_index || 0));
      const progressPercent = Math.min(100, Math.round(((chIdx + 1) / chCount) * 100));
      currentBook = {
        id: activeBook.id,
        title: activeBook.title,
        format: activeBook.format,
        chapterCount: chCount,
        chapterIndex: chIdx,
        paragraphIndex: paraIdx,
        progressPercent,
      };
    }

    const activeLingeringNotesCount =
      typeof this.store.countActiveLingeringNotes === "function"
        ? this.store.countActiveLingeringNotes(now)
        : 0;
    const activeOpenLoopsCount = this.store.listActiveOpenLoops(now, 50).length;
    const browserUrl = this._getBrowserNoVncUrl();

    const activeSessionForLore = this.store.getCurrentSession(sessionUserId);
    const lorebookState =
      typeof this.chatEngine?.getActiveLorebookState === "function"
        ? this.chatEngine.getActiveLorebookState(
            activeSessionForLore?.session_id || sessionUserId
          )
        : { active: [], updatedAt: 0, loadedCount: 0 };

    return {
      ok: true,
      timestamp: now,
      version: this.appVersion,
      wake: {
        enabled: wakeEnabled,
        schedulerState,
        schedulerLabel,
        lastWakeAt: wakeStatus.lastWakeAt || 0,
        lastEventAt: wakeStatus.lastEventAt || 0,
        lastHeartbeatAt:
          wakeStatus.lastHeartbeatAt ?? wakeStatus.watchdog?.lastHeartbeatAt ?? 0,
        nextWakeAt,
        nextWakeSource,
        countdownSec,
        lastAction,
        lastReason: lastWakeReason,
        lastWakeOutcome,
        lastWakeReason,
        lastWakeToolCalls,
        lastWakeDelivery: wakeStatus.lastWakeDelivery || null,
        lastWakeDeliverySummary: wakeStatus.lastWakeDeliverySummary || "",
        lastWakeSource: wakeStatus.lastWakeSource || "",
        activeChatSkipMinutes: activeChatSkipMin,
        queuedWakeCount,
        customWake,
        proactiveCountToday,
        proactiveCapToday,
        proactiveSummary: `${proactiveCountToday} / ${proactiveCapToday}`,
        interceptReason,
        sleepLocked,
        sleepLockUntil: sleepLocked ? sleepLockUntil : 0,
        consecutiveErrors,
        watchdogStatus: wdStatus,
        watchdogReason: wdReason,
        watchdog: wakeStatus.watchdog ?? {
          status: wdStatus,
          reason: wdReason,
          consecutiveErrors,
          staleMinutes: 0,
          thresholdMinutes: 180,
          overdue: false,
          overdueMs: 0,
          missedCount: 0,
        },
        recentEvents: Array.isArray(wakeStatus.recentEvents)
          ? wakeStatus.recentEvents.slice(-5)
          : [],
        recentErrors: Array.isArray(wakeStatus.recentErrors)
          ? wakeStatus.recentErrors.slice(-3)
          : [],
      },
      companion: {
        readOnly: true,
        presence: {
          activity: presence?.activity || "",
          detail: presence?.detail || "",
          source: presence?.source || "",
          updatedAt: presence?.updated_at || 0,
        },
        activeLingeringNotesCount,
        activeOpenLoopsCount,
      },
      lorebook: {
        active: Array.isArray(lorebookState.active) ? lorebookState.active : [],
        updatedAt: Number(lorebookState.updatedAt || 0),
        loadedCount: Number(lorebookState.loadedCount || 0),
      },
      channels: {
        feishu: feishuLight,
        memory: memLight,
        stt: sttLight,
        tts: ttsLight,
        cdp: cdpLight,
      },
      tools: {
        books: {
          count: books.length,
          currentBook,
        },
        browser: {
          configured: Boolean(browserUrl),
          url: browserUrl,
        },
        workspaceIo: getWorkspaceIoSummary(this._getWorkspaceIoDir(), { limit: 20 }).counts,
      },
    };
  }

  /**
   * 汇总唤醒状态（上次唤醒时间、下次唤醒时间、此刻状态、动态睡眠锁与 Watchdog 检测）
   * @param {number} [now]
   */
  _getWakeStatusSnapshot(now = Date.now()) {
    const sessionUserId = this.resolveSessionUserId();
    if (this.wakeLoop && typeof this.wakeLoop.getWakeStatus === "function") {
      return this.wakeLoop.getWakeStatus(now, sessionUserId);
    }
    const state = this.store.getWakeState(sessionUserId);
    const presence = this.store.getPresenceState(sessionUserId);
    const wakeCfg = this.chatEngine?.getRuntimeConfig?.()?.wakeLoop ?? {};
    const nextWakeAt = state?.next_wake_at || 0;
    const lastWakeAt = state?.last_wake_at || 0;
    const sleepLockUntil = state?.sleep_lock_until || 0;
    const lastAction = state?.last_action || "";
    const lastWakeOutcome = mapActionToWakeOutcome(lastAction);
    const lastWakeReason = sanitizeWakeReason(state?.last_reason || "");
    const wd = evaluateWakeWatchdog({
      enabled: Boolean(wakeCfg.enabled),
      now,
      quietStartHour: wakeCfg.quietStartHour ?? DEFAULT_QUIET_START_HOUR,
      quietEndHour: wakeCfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR,
      quietWakeMinute: wakeCfg.quietWakeMinute ?? 0,
      sleepLockUntil,
      lastWakeAt,
      stateUpdatedAt: state?.updated_at || 0,
      consecutiveErrors: 0,
      nextWakeAt,
      watchdogGraceMinutes: wakeCfg.watchdogGraceMinutes ?? 10,
      missedCount: state?.watchdog_missed_count || 0,
    });
    return {
      enabled: Boolean(wakeCfg.enabled),
      activity: presence?.activity || state?.activity || "",
      lastWakeAt,
      lastEventAt: lastWakeAt,
      nextWakeAt,
      nextWakeSource: /** @type {'auto'|'self'} */ ("auto"),
      lastAction,
      lastReason: lastWakeReason,
      lastWakeOutcome,
      lastWakeReason,
      lastWakeToolCalls: [],
      lastWakeDelivery: null,
      lastWakeDeliverySummary: "",
      queuedWakeCount: 0,
      customWake: null,
      sleepLockUntil: sleepLockUntil > now ? sleepLockUntil : 0,
      sleepLocked: sleepLockUntil > now,
      consecutiveErrors: wd.consecutiveErrors,
      watchdogStatus: wd.status,
      watchdogReason: wd.watchdogReason,
      watchdog: {
        status: wd.status,
        reason: wd.watchdogReason,
        consecutiveErrors: wd.consecutiveErrors,
        staleMinutes: wd.staleMinutes,
        thresholdMinutes: wd.thresholdMinutes,
        overdue: wd.overdue,
        overdueMs: wd.overdueMs,
        missedCount: wd.missedCount,
      },
      recentEvents: [],
      recentErrors: [],
    };
  }

  /**
   * 列举本地原生书库（含 externalDir 扫描与当前「章 + 段」书签）
   * @param {http.ServerResponse} res
   */
  async _handleBooksList(res) {
    const books = this.bookLibrary.listBooks();
    sendJson(res, 200, { ok: true, books });
  }

  /**
   * 上传电子书入库接口（POST /api/books，强制 Bearer Token 鉴权）：
   * - 优先支持 .epub，兼容 .txt；
   * - 入库前计算 SHA-256 哈希严格去重，重复上传直接返回已有书籍记录，绝不重复拆章；
   * - 首次入库即完成一次拆章拆段缓存入 agent.sqlite。
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleBookUpload(req, res) {
    const maxBytes = this.bookLibrary.getMaxBookBytes() || DEFAULT_MAX_BOOK_BYTES;
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    /** @type {Buffer} */
    let bookBuf;
    let rawFileName = "";
    let customTitle = "";

    try {
      if (lowerCt.startsWith("multipart/form-data")) {
        const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
        if (!boundary) {
          sendJson(res, 400, { error: "Missing multipart boundary" });
          return;
        }
        const rawBody = await readRawBody(req, maxBytes + 64 * 1024);
        const parsed = parseMultipartForm(rawBody, boundary);
        if (!parsed.file) {
          sendJson(res, 400, { error: "No book file found in multipart payload" });
          return;
        }
        bookBuf = parsed.file.buffer;
        rawFileName = parsed.file.fileName;
        customTitle = parsed.fields.title || "";
      } else if (lowerCt.startsWith("application/json")) {
        const maxJsonBytes = Math.ceil(maxBytes * 1.45) + 64 * 1024;
        const rawBody = await readRawBody(req, maxJsonBytes);
        /** @type {Record<string, unknown>} */
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (typeof parsed.fileName === "string") rawFileName = parsed.fileName.trim();
        if (typeof parsed.title === "string") customTitle = parsed.title.trim();
        if (typeof parsed.base64 === "string") {
          bookBuf = Buffer.from(parsed.base64, "base64");
        } else if (typeof parsed.content === "string") {
          bookBuf = Buffer.from(parsed.content, "utf8");
        } else {
          sendJson(res, 400, { error: "Missing book payload" });
          return;
        }
      } else {
        const decodeHeader = (h) => {
          if (typeof h !== "string" || !h.trim()) return "";
          try {
            return decodeURIComponent(h.trim());
          } catch {
            return h.trim();
          }
        };
        rawFileName = decodeHeader(req.headers["x-file-name"]);
        customTitle = decodeHeader(req.headers["x-book-title"]);
        bookBuf = await readRawBody(req, maxBytes);
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
      sendJson(res, status, {
        error:
          status === 413
            ? `电子书文件大小超过上限（最大允许 ${limitMb}MB）`
            : err instanceof Error
              ? err.message
              : "Invalid book upload",
      });
      return;
    }

    const ingested = this.bookLibrary.ingestUpload(bookBuf, rawFileName, {
      title: customTitle || undefined,
    });
    if (!ingested.ok) {
      sendJson(res, ingested.statusCode, { error: ingested.error });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      deduplicated: ingested.deduplicated,
      book: ingested.book,
      bookmark: ingested.bookmark,
    });
  }

  /**
   * 封存当前会话并开启新会话（inheritTail=true 继承 8 轮尾窗，false 开启空白新会话）
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleSessionNew(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Bad request",
      });
      return;
    }

    const inheritTail = body.inheritTail !== false;
    const sessionUserId = this.resolveSessionUserId();

    if (this.chatEngine) {
      const result = await this.chatEngine.manualRollover(sessionUserId, {
        inheritTail,
      });
      sendJson(res, 200, {
        ok: true,
        mode: inheritTail ? "tail" : "blank",
        rolledOver: result.rolledOver,
        reason: result.reason,
        previousSessionId: result.previousSessionId ?? null,
        inheritedCount: result.inheritedCount,
        session: result.session,
        messages: result.messages,
      });
      return;
    }

    const current = this.store.getCurrentSession(sessionUserId);
    if (!current) {
      const created = this.store.createSession(sessionUserId);
      sendJson(res, 200, {
        ok: true,
        mode: inheritTail ? "tail" : "blank",
        rolledOver: false,
        reason: "created_initial",
        previousSessionId: null,
        inheritedCount: 0,
        session: created,
        messages: [],
      });
      return;
    }

    const rolled = this.store.atomicRollover(
      current.session_id,
      sessionUserId,
      inheritTail ? 8 : 0
    );
    sendJson(res, 200, {
      ok: true,
      mode: inheritTail ? "tail" : "blank",
      rolledOver: true,
      reason: inheritTail ? "manual_rollover_tail" : "manual_rollover_blank",
      previousSessionId: rolled.oldSessionId,
      inheritedCount: rolled.inheritedMessages.length,
      session: rolled.newSession,
      messages: this.store.getSessionMessages(rolled.newSession.session_id),
    });
  }

  /**
   * 获取清空前留念备份的物理隔离目录（严禁加入 butler.allowedReadDirs / inboxDir / 时光机）
   * @returns {string}
   */
  _getClearedBackupsDir() {
    return path.resolve(this.clearedBackupsDir);
  }

  /**
   * 计算当前会话消息列表的稳定指纹（用于在「先存一份」后立即清空时复用同一份快照，避免无谓重复）
   * @param {string | null | undefined} sessionId
   * @param {import('../types.mjs').MessageRecord[]} messages
   * @returns {string}
   */
  _computeSessionSnapshotFingerprint(sessionId, messages) {
    const payload = JSON.stringify([
      sessionId || "",
      messages.map((m) => [
        Number(m.id || 0),
        String(m.role || ""),
        String(m.content || ""),
        Number(m.created_at || 0),
      ]),
    ]);
    return crypto.createHash("sha256").update(payload).digest("hex");
  }

  /**
   * 原子导出当前会话完整记录快照至隔离目录 cleared-backups/（目录 0700，文件 0600，不含密钥或系统提示词）
   * @param {import('../types.mjs').SessionRecord | null} session
   * @param {import('../types.mjs').MessageRecord[]} messages
   * @param {'manual_before_clear'|'auto_before_clear'} reason
   * @returns {{ id: string, createdAt: string, createdAtMs: number, messageCount: number, fileName: string, relativePath: string }}
   */
  _exportSessionBackupSnapshot(session, messages, reason) {
    const backupsDir = this._getClearedBackupsDir();
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(backupsDir, 0o700);
    } catch {
      // Windows NTFS 上 chmod 仅部分生效，忽略非 POSIX 错误
    }

    const now = this.nowFn();
    const d = new Date(now);
    const pad2 = (n) => String(n).padStart(2, "0");
    const stamp =
      `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}_` +
      `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
    const id = `bk_${stamp}_${crypto.randomBytes(4).toString("hex")}`;
    const fileName = `${id}.json`;
    const targetPath = path.join(backupsDir, fileName);

    const cleanMessages = messages.map((m) => ({
      id: Number(m.id || 0),
      role: m.role === "user" ? "user" : "assistant",
      content: String(m.content || ""),
      createdAt: Number(m.created_at || 0),
      createdAtIso: m.created_at ? new Date(Number(m.created_at)).toISOString() : "",
    }));

    const speakerName = this.agentId || "助手";
    const transcript = cleanMessages
      .map((m) => {
        const dt = m.createdAt
          ? new Date(m.createdAt).toLocaleString("zh-CN", { hour12: false })
          : "";
        const who = m.role === "user" ? "我" : speakerName;
        return `[${dt}] ${who}：${m.content}`;
      })
      .join("\n\n");

    const snapshot = {
      version: 1,
      id,
      createdAt: new Date(now).toISOString(),
      createdAtMs: now,
      reason,
      agentId: this.agentId,
      sessionId: session?.session_id || null,
      messageCount: cleanMessages.length,
      note: "此文件为清空当前对话前自动留存的隔离快照，仅供人工留念或本地查阅，不会被新对话读取或引用。",
      messages: cleanMessages,
      transcript,
    };

    const tmpPath = path.join(
      backupsDir,
      `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
    );
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, targetPath);
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // ignore non-POSIX chmod errors
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    const relToRoot = path.relative(this.projectRoot, targetPath).replace(/\\/g, "/");
    const relativePath =
      relToRoot && !relToRoot.startsWith("..") && !path.isAbsolute(relToRoot)
        ? relToRoot
        : `cleared-backups/${fileName}`;

    return {
      id,
      createdAt: snapshot.createdAt,
      createdAtMs: now,
      messageCount: cleanMessages.length,
      fileName,
      relativePath,
    };
  }

  /**
   * 列出当前活跃的口头约定 / 手动口癖退热项（GET /api/verbal-habits）
   * @param {http.ServerResponse} res
   */
  _handleVerbalHabitsList(res) {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const maxVerbalHabits = Math.max(
      1,
      Math.trunc(Number(runtime?.depthInjection?.maxVerbalHabits ?? 2))
    );
    const items = this.store.listActiveVerbalHabits(this.nowFn(), 50);
    sendJson(res, 200, {
      ok: true,
      maxVerbalHabits,
      items,
    });
  }

  /**
   * 手动添加一条口癖退热项（POST /api/verbal-habits，严格仅手动入口，写入 verbal_habits 表）
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleVerbalHabitCreate(req, res) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "Bad request",
      });
      return;
    }

    const content = String(body?.content ?? body?.phrase ?? "").trim();
    if (!content) {
      sendJson(res, 400, { error: "请填写需要退热的口癖词句" });
      return;
    }
    if (content.length > 80) {
      sendJson(res, 400, { error: "词句过长（最多 80 字）" });
      return;
    }

    const replacement = String(body?.replacement ?? "").trim().slice(0, 80);
    const rawTtl = Number(body?.ttlDays ?? 10);
    const ttlDays =
      Number.isFinite(rawTtl) && rawTtl >= 1
        ? Math.min(30, Math.max(1, Math.round(rawTtl)))
        : 10;

    const added = this.store.addVerbalHabit(content, this.nowFn(), ttlDays, {
      kind: "cooldown",
      source: "manual",
      replacement,
    });
    sendJson(res, added.inserted ? 201 : 200, {
      ok: true,
      inserted: added.inserted,
      item: added.record,
    });
  }

  /**
   * 手动移除单条口癖退热项或口头约定（DELETE /api/verbal-habits/:id）
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  _handleVerbalHabitDelete(rawId, res) {
    let decodedId = "";
    try {
      decodedId = decodeURIComponent(String(rawId || "")).trim();
    } catch {
      sendJson(res, 400, { error: "Invalid verbal habit id" });
      return;
    }
    if (!decodedId || decodedId.length > 128) {
      sendJson(res, 400, { error: "Invalid verbal habit id" });
      return;
    }
    const deleted = this.store.deleteVerbalHabit(decodedId);
    if (!deleted) {
      sendJson(res, 404, { error: "Verbal habit not found" });
      return;
    }
    sendJson(res, 200, { ok: true, id: decodedId });
  }

  /**
   * 主动导出当前会话留念快照（POST /api/history/backups，供第一层「先存一份再继续」使用）
   * @param {http.ServerResponse} res
   */
  async _handleHistoryBackupCreate(res) {
    const sessionUserId = this.resolveSessionUserId();
    const current = this.store.getCurrentSession(sessionUserId);
    const messages = current ? this.store.getSessionMessages(current.session_id) : [];
    const backup = this._exportSessionBackupSnapshot(current, messages, "manual_before_clear");
    const fingerprint = this._computeSessionSnapshotFingerprint(current?.session_id, messages);
    this._lastManualBackup = { fingerprint, backup };

    sendJson(res, 200, {
      ok: true,
      backupId: backup.id,
      createdAt: backup.createdAt,
      createdAtMs: backup.createdAtMs,
      messageCount: backup.messageCount,
      fileName: backup.fileName,
      relativePath: backup.relativePath,
      backup,
    });
  }

  /**
   * 下载隔离留念备份（GET /api/history/backups/:id/download，严格白名单正则 + realpathSync 防穿越）
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handleHistoryBackupDownload(rawId, res) {
    const check = resolveIsolatedBackupPath(rawId, this._getClearedBackupsDir());
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }

    const buf = fs.readFileSync(check.resolvedPath);
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": buf.length,
      "Content-Disposition": `attachment; filename="${check.fileName}"; filename*=UTF-8''${encodeURIComponent(check.fileName)}`,
      "Cache-Control": "private, no-store",
    });
    res.end(buf);
  }

  /**
   * 彻底物理删除指定留念备份（DELETE /api/history/backups/:id，供「连备份一起删掉」使用）
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handleHistoryBackupDelete(rawId, res) {
    const check = resolveIsolatedBackupPath(rawId, this._getClearedBackupsDir());
    if (!check.ok) {
      sendJson(res, check.statusCode, { ok: false, deleted: false, error: check.error });
      return;
    }

    fs.unlinkSync(check.resolvedPath);
    if (this._lastManualBackup?.backup?.id === check.id) {
      this._lastManualBackup = null;
    }

    sendJson(res, 200, {
      ok: true,
      deleted: true,
      id: check.id,
      fileName: check.fileName,
    });
  }

  /**
   * 清空当前活跃会话的历史消息（保留当前会话 ID 不变）：
   * - 执行删除前自动原子导出隔离留念快照至 data/cleared-backups/（若刚通过「先存一份」存过完全一致的快照则复用）；
   * - 严禁将备份路径写入聊天消息或 diagnostics。
   * @param {http.ServerResponse} res
   */
  async _handleSessionClear(res) {
    const sessionUserId = this.resolveSessionUserId();
    const currentBeforeClear = this.store.getCurrentSession(sessionUserId);
    const messagesBeforeClear = currentBeforeClear
      ? this.store.getSessionMessages(currentBeforeClear.session_id)
      : [];

    /** @type {({ id: string, createdAt: string, createdAtMs: number, messageCount: number, fileName: string, relativePath: string, reused: boolean }) | null} */
    let backupMeta = null;
    if (currentBeforeClear && messagesBeforeClear.length > 0) {
      const fingerprint = this._computeSessionSnapshotFingerprint(
        currentBeforeClear.session_id,
        messagesBeforeClear
      );
      if (this._lastManualBackup && this._lastManualBackup.fingerprint === fingerprint) {
        const verified = resolveIsolatedBackupPath(
          this._lastManualBackup.backup.id,
          this._getClearedBackupsDir()
        );
        if (verified.ok) {
          backupMeta = { ...this._lastManualBackup.backup, reused: true };
        }
      }
      if (!backupMeta) {
        const exported = this._exportSessionBackupSnapshot(
          currentBeforeClear,
          messagesBeforeClear,
          "auto_before_clear"
        );
        backupMeta = { ...exported, reused: false };
      }
    }
    this._lastManualBackup = null;

    if (this.chatEngine) {
      const result = await this.chatEngine.clearCurrentSessionMessages(sessionUserId);
      sendJson(res, 200, {
        ok: true,
        cleared: result.cleared,
        deletedCount: result.deletedCount,
        session: result.session,
        messages: result.messages,
        backup: backupMeta,
      });
      return;
    }

    if (!currentBeforeClear) {
      sendJson(res, 200, {
        ok: true,
        cleared: false,
        deletedCount: 0,
        session: null,
        messages: [],
        backup: null,
      });
      return;
    }

    const { deletedCount, session } = this.store.clearSessionMessages(
      currentBeforeClear.session_id
    );
    sendJson(res, 200, {
      ok: true,
      cleared: true,
      deletedCount,
      session,
      messages: [],
      backup: backupMeta,
    });
  }

  /**
   * 音频下载/播放接口（已由 /api/* 强制 Bearer Token 鉴权，此处严防路径穿越）
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handleAudioGet(rawId, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawId);
    } catch {
      sendJson(res, 400, { error: "Invalid audio id" });
      return;
    }

    if (
      !decoded ||
      decoded.includes("..") ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      !/^[a-zA-Z0-9._-]+$/.test(decoded)
    ) {
      sendJson(res, 400, { error: "Invalid audio id" });
      return;
    }

    const baseDir = path.resolve(this.audioDir);
    const resolved = path.resolve(baseDir, decoded);
    if (!resolved.startsWith(`${baseDir}${path.sep}`)) {
      sendJson(res, 400, { error: "Invalid audio path" });
      return;
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      sendJson(res, 404, { error: "Audio not found" });
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mimeType =
      ext === ".opus" || ext === ".ogg"
        ? "audio/ogg"
        : ext === ".wav"
          ? "audio/wav"
          : "audio/mpeg";
    const buf = fs.readFileSync(resolved);
    res.writeHead(200, {
      "Content-Type": mimeType,
      "Content-Length": buf.length,
      "Cache-Control": "private, max-age=3600",
    });
    res.end(buf);
  }

  /**
   * 入站语音上传、识别与推理接口（已由 /api/* 强制 Bearer Token 鉴权）：
   * - 限制单条音频大小 <= maxAudioBytes（默认 10MB，超限返回 413）；
   * - 校验合法音频格式与文件头魔数（非法返回 400）；
   * - 调用本地 SenseVoiceSmall 管线识别并提取情绪/语气提示，组装统一 InboundEvent 送入 chatEngine；
   * - 若 inboundSttEnabled=false、服务离线、超时或识别为空，优雅返回 unsupportedFallbackText，不崩溃。
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {boolean} wantStream
   */
  async _handleAudioIn(req, res, wantStream, searchParams) {
    const maxBytes = this.maxAudioBytes || DEFAULT_MAX_AUDIO_BYTES;
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    /** @type {Buffer} */
    let audioBuf;
    let fileName = "voice.webm";
    let declaredMime = "";
    let eventId = `wc_audio_${crypto.randomUUID()}`;
    let chatId = "webchat:default";
    /** @type {unknown} */
    let clientDurationSec =
      searchParams?.get("durationSec") ?? searchParams?.get("duration") ?? undefined;
    /** @type {unknown} */
    let clientDurationMs = searchParams?.get("durationMs") ?? undefined;

    try {
      if (lowerCt.startsWith("multipart/form-data")) {
        const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
        if (!boundary) {
          sendJson(res, 400, { error: "Missing multipart boundary" });
          return;
        }
        const rawBody = await readRawBody(req, maxBytes + 64 * 1024);
        const parsed = parseMultipartForm(rawBody, boundary);
        if (!parsed.file) {
          sendJson(res, 400, { error: "No audio file found in multipart payload" });
          return;
        }
        audioBuf = parsed.file.buffer;
        fileName = parsed.file.fileName || fileName;
        declaredMime = parsed.file.contentType;
        if (parsed.fields.eventId) eventId = parsed.fields.eventId;
        if (parsed.fields.chatId) chatId = parsed.fields.chatId;
        if (parsed.fields.durationSec !== undefined || parsed.fields.duration !== undefined) {
          clientDurationSec = parsed.fields.durationSec ?? parsed.fields.duration;
        }
        if (parsed.fields.durationMs !== undefined) {
          clientDurationMs = parsed.fields.durationMs;
        }
      } else if (lowerCt.startsWith("application/json")) {
        const maxJsonBytes = Math.ceil(maxBytes * 1.45) + 64 * 1024;
        const rawBody = await readRawBody(req, maxJsonBytes);
        /** @type {Record<string, unknown>} */
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (typeof parsed.fileName === "string" && parsed.fileName.trim()) {
          fileName = parsed.fileName.trim();
        }
        if (typeof parsed.eventId === "string" && parsed.eventId.trim()) {
          eventId = parsed.eventId.trim();
        }
        if (typeof parsed.chatId === "string" && parsed.chatId.trim()) {
          chatId = parsed.chatId.trim();
        }
        if (parsed.durationSec !== undefined || parsed.duration !== undefined) {
          clientDurationSec = parsed.durationSec ?? parsed.duration;
        }
        if (parsed.durationMs !== undefined) {
          clientDurationMs = parsed.durationMs;
        }
        let b64 = "";
        if (typeof parsed.dataUrl === "string") {
          const match = parsed.dataUrl.match(/^data:([^;]+)(?:;[^,]+)*;base64,(.+)$/i);
          if (!match) {
            sendJson(res, 400, { error: "Invalid audio dataUrl format" });
            return;
          }
          declaredMime = match[1].trim().toLowerCase();
          b64 = match[2];
        } else if (typeof parsed.base64 === "string") {
          b64 = parsed.base64;
          if (typeof parsed.mimeType === "string") {
            declaredMime = parsed.mimeType.trim().toLowerCase();
          }
        } else {
          sendJson(res, 400, { error: "Missing audio payload" });
          return;
        }
        audioBuf = Buffer.from(b64, "base64");
      } else {
        declaredMime = lowerCt.split(";")[0].trim();
        const rawNameHeader = req.headers["x-file-name"];
        if (typeof rawNameHeader === "string" && rawNameHeader.trim()) {
          try {
            fileName = decodeURIComponent(rawNameHeader.trim());
          } catch {
            fileName = rawNameHeader.trim();
          }
        }
        const rawEventIdHeader = req.headers["x-event-id"];
        if (typeof rawEventIdHeader === "string" && rawEventIdHeader.trim()) {
          eventId = rawEventIdHeader.trim();
        }
        const rawChatIdHeader = req.headers["x-chat-id"];
        if (typeof rawChatIdHeader === "string" && rawChatIdHeader.trim()) {
          chatId = rawChatIdHeader.trim();
        }
        const rawDurationSecHeader =
          req.headers["x-audio-duration-sec"] ?? req.headers["x-audio-duration"];
        if (typeof rawDurationSecHeader === "string" && rawDurationSecHeader.trim()) {
          clientDurationSec = rawDurationSecHeader.trim();
        }
        const rawDurationMsHeader = req.headers["x-audio-duration-ms"];
        if (typeof rawDurationMsHeader === "string" && rawDurationMsHeader.trim()) {
          clientDurationMs = rawDurationMsHeader.trim();
        }
        audioBuf = await readRawBody(req, maxBytes);
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
      sendJson(res, status, {
        error:
          status === 413
            ? `音频大小超过上限（最大允许 ${limitMb}MB）`
            : err instanceof Error
              ? err.message
              : "Invalid audio upload",
      });
      return;
    }

    const check = validateAudioBuffer(audioBuf, declaredMime, maxBytes);
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }

    const safeFileName = sanitizeFileName(fileName || `voice${check.ext}`);
    const detectedDurationSec = await detectAudioDurationSec(audioBuf, {
      clientDurationSec,
      clientDurationMs,
      mimeType: check.mimeType,
      ext: check.ext,
    });
    const stt = this.sttPipeline ?? this.chatEngine?.sttPipeline ?? null;

    /** @type {{ ok: true, text: string, acousticNote: string, durationSec?: number } | { ok: false, reason: string, fallbackText: string }} */
    let sttOutcome;
    if (!stt) {
      const fallbackText =
        this.chatEngine?.getRuntimeConfig?.()?.audio?.unsupportedFallbackText ||
        DEFAULT_UNSUPPORTED_AUDIO_FALLBACK;
      sttOutcome = {
        ok: false,
        reason: "disabled",
        fallbackText,
      };
    } else {
      const resStt = await stt.transcribe(audioBuf, {
        fileName: safeFileName,
        mimeType: check.mimeType,
        durationSec: detectedDurationSec ?? undefined,
        enableFfprobe: false,
      });
      if (resStt.ok) {
        sttOutcome = {
          ok: true,
          text: resStt.text,
          acousticNote: resStt.acousticNote,
          acousticFeatures: resStt.acousticFeatures,
          durationSec: resStt.durationSec ?? resStt.duration,
        };
      } else {
        sttOutcome = {
          ok: false,
          reason: resStt.reason,
          fallbackText: resStt.fallbackText,
        };
      }
    }

    const resolvedDurationSec =
      normalizeDurationSec(detectedDurationSec) ??
      (sttOutcome.ok ? normalizeDurationSec(sttOutcome.durationSec) : null) ??
      0;

    if (!sttOutcome.ok) {
      /** @type {import('../types.mjs').OutboundAction} */
      const fallbackAction = {
        type: "system",
        text: sttOutcome.fallbackText,
      };
      const session = this.store.getCurrentSession(this.userId);
      if (wantStream) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });
        res.write(
          `data: ${JSON.stringify({
            type: "done",
            status: "audio_fallback",
            reason: sttOutcome.reason,
            transcript: "",
            acousticNote: "",
            durationSec: resolvedDurationSec,
            duration: resolvedDurationSec,
            action: fallbackAction,
            session,
          })}\n\n`
        );
        res.end();
        return;
      }
      sendJson(res, 200, {
        ok: true,
        eventId,
        status: "audio_fallback",
        reason: sttOutcome.reason,
        transcript: "",
        acousticNote: "",
        durationSec: resolvedDurationSec,
        duration: resolvedDurationSec,
        action: fallbackAction,
        session,
      });
      return;
    }

    /** @type {import('../types.mjs').MediaAttachment[]} */
    const audioAttachments = [
      {
        kind: "audio",
        type: "audio",
        fileName: safeFileName,
        mimeType: check.mimeType,
        size: check.size,
        ...(resolvedDurationSec > 0
          ? { durationSec: resolvedDurationSec, duration: resolvedDurationSec }
          : {}),
      },
    ];

    /** @type {import('../types.mjs').InboundEvent} */
    const event = {
      eventId,
      channel: "webchat",
      channelChatId: chatId,
      userId: this.userId,
      text: sttOutcome.text,
      acousticNote: sttOutcome.acousticNote || undefined,
      acousticFeatures:
        Array.isArray(/** @type {any} */ (sttOutcome).acousticFeatures) &&
        /** @type {any} */ (sttOutcome).acousticFeatures.length > 0
          ? /** @type {any} */ (sttOutcome).acousticFeatures
          : undefined,
      attachments: audioAttachments,
      timestamp: Date.now(),
    };

    if (wantStream && this.chatEngine) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });

      res.write(
        `data: ${JSON.stringify({
          type: "transcript",
          text: sttOutcome.text,
          acousticNote: sttOutcome.acousticNote,
          durationSec: resolvedDurationSec,
          duration: resolvedDurationSec,
        })}\n\n`
      );

      try {
        const result = await this.chatEngine.handleInbound(event, {
          onTyping: () => {
            res.write(`data: ${JSON.stringify({ type: "typing" })}\n\n`);
          },
          onCleanChunk: (chunk) => {
            res.write(`data: ${JSON.stringify({ type: "chunk", text: chunk })}\n\n`);
          },
          send: async () => {},
        });
        const session = this.store.getCurrentSession(this.resolveSessionUserId());
        res.write(
          `data: ${JSON.stringify({
            type: "done",
            status: result.status,
            transcript: sttOutcome.text,
            acousticNote: sttOutcome.acousticNote,
            durationSec: resolvedDurationSec,
            duration: resolvedDurationSec,
            action: result.action,
            rolledOver: result.rolledOver,
            diagnostics: result.diagnostics ?? null,
            created_at: session?.last_message_at || this.nowFn(),
            user_created_at: event.timestamp,
            session,
          })}\n\n`
        );
      } catch (err) {
        res.write(
          `data: ${JSON.stringify({
            type: "error",
            error: sanitizeErrorForHttp(err instanceof Error ? err.message : String(err)),
          })}\n\n`
        );
      } finally {
        res.end();
      }
      return;
    }

    if (this.chatEngine) {
      const result = await this.chatEngine.handleInbound(event, {
        send: async () => {},
      });
      const session = this.store.getCurrentSession(this.resolveSessionUserId());
      sendJson(res, 200, {
        ok: true,
        eventId,
        status: result.status,
        transcript: sttOutcome.text,
        acousticNote: sttOutcome.acousticNote,
        durationSec: resolvedDurationSec,
        duration: resolvedDurationSec,
        attachments: audioAttachments,
        action: result.action ?? null,
        rolledOver: Boolean(result.rolledOver),
        rolloverReason: result.rolloverReason ?? "none",
        promptTokens: result.promptTokens ?? null,
        diagnostics: result.diagnostics ?? null,
        session,
      });
      return;
    }

    if (this._onEvent) {
      await this._onEvent(event);
      const replies = this._pendingReplies.get(chatId) ?? [];
      this._pendingReplies.delete(chatId);
      sendJson(res, 200, {
        ok: true,
        eventId,
        transcript: sttOutcome.text,
        acousticNote: sttOutcome.acousticNote,
        durationSec: resolvedDurationSec,
        duration: resolvedDurationSec,
        attachments: audioAttachments,
        replies,
      });
      return;
    }

    sendJson(res, 503, { error: "WebChat handler not attached" });
  }

  /**
   * 图片附件上传接口（已由 /api/* 强制 Bearer Token 鉴权）：
   * 限制单张大小 <= maxImageBytes（默认 5MB），严格校验真实文件魔数（PNG/JPEG/WEBP/GIF），
   * 仅暂存本地临时目录供当轮 ephemeralImage 推理使用，不写库不常驻。
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleImageUpload(req, res) {
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    /** @type {Buffer} */
    let imageBuf;
    let fileName = "image";
    let declaredMime = "";

    try {
      if (lowerCt.startsWith("multipart/form-data")) {
        const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : "";
        if (!boundary) {
          sendJson(res, 400, { error: "Missing multipart boundary" });
          return;
        }
        const rawBody = await readRawBody(req, this.maxImageBytes + 64 * 1024);
        const parsed = parseMultipartSingleFile(rawBody, boundary);
        if (!parsed) {
          sendJson(res, 400, { error: "No image file found in multipart payload" });
          return;
        }
        imageBuf = parsed.buffer;
        fileName = parsed.fileName;
        declaredMime = parsed.contentType;
      } else if (lowerCt.startsWith("application/json")) {
        const maxJsonBytes = Math.ceil(this.maxImageBytes * 1.45) + 64 * 1024;
        const rawBody = await readRawBody(req, maxJsonBytes);
        /** @type {Record<string, unknown>} */
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (typeof parsed.fileName === "string" && parsed.fileName.trim()) {
          fileName = parsed.fileName.trim();
        }
        let b64 = "";
        if (typeof parsed.dataUrl === "string") {
          const match = parsed.dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
          if (!match) {
            sendJson(res, 400, { error: "Invalid dataUrl format" });
            return;
          }
          declaredMime = match[1].trim().toLowerCase();
          b64 = match[2];
        } else if (typeof parsed.base64 === "string") {
          b64 = parsed.base64;
          if (typeof parsed.mimeType === "string") {
            declaredMime = parsed.mimeType.trim().toLowerCase();
          }
        } else {
          sendJson(res, 400, { error: "Missing image payload" });
          return;
        }
        imageBuf = Buffer.from(b64, "base64");
      } else {
        declaredMime = lowerCt.split(";")[0].trim();
        const rawNameHeader = req.headers["x-file-name"];
        if (typeof rawNameHeader === "string" && rawNameHeader.trim()) {
          try {
            fileName = decodeURIComponent(rawNameHeader.trim());
          } catch {
            fileName = rawNameHeader.trim();
          }
        }
        imageBuf = await readRawBody(req, this.maxImageBytes);
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      sendJson(res, status, {
        error:
          status === 413
            ? `图片大小超过上限（最大允许 ${Math.round((this.maxImageBytes / (1024 * 1024)) * 10) / 10}MB）`
            : err instanceof Error
              ? err.message
              : "Invalid image upload",
      });
      return;
    }

    if (
      declaredMime &&
      declaredMime.startsWith("image/") &&
      !ALLOWED_IMAGE_MIMES.has(declaredMime)
    ) {
      sendJson(res, 400, {
        error: `不支持的图片类型 ${declaredMime}（仅支持 PNG / JPEG / WEBP / GIF）`,
      });
      return;
    }

    const check = validateImageBuffer(imageBuf, this.maxImageBytes);
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }

    fs.mkdirSync(this.uploadDir, { recursive: true });
    this._cleanupStaleUploads();

    const attachmentId = `img_${crypto.randomUUID()}${check.ext}`;
    const targetPath = path.join(this.uploadDir, attachmentId);
    fs.writeFileSync(targetPath, imageBuf, { mode: 0o600 });

    sendJson(res, 200, {
      ok: true,
      attachmentId,
      kind: "image",
      mimeType: check.mimeType,
      fileName: sanitizeFileName(fileName),
      size: check.size,
      ephemeralImage: true,
    });
  }

  /**
   * 获取受控输出目录绝对路径
   * @returns {string}
   */
  _getButlerOutputDir() {
    const raw =
      typeof this._butlerOutputDirOpt === "function"
        ? this._butlerOutputDirOpt()
        : this._butlerOutputDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取白名单表情包目录绝对路径
   * @returns {string}
   */
  _getStickerWhitelistDir() {
    const raw =
      typeof this._stickerWhitelistDirOpt === "function"
        ? this._stickerWhitelistDirOpt()
        : this._stickerWhitelistDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取受控生成图片目录绝对路径（绝不指向 config/stickers）
   * @returns {string}
   */
  _getGeneratedImagesDir() {
    if (this._generatedImagesDirOpt) {
      const raw =
        typeof this._generatedImagesDirOpt === "function"
          ? this._generatedImagesDirOpt()
          : this._generatedImagesDirOpt;
      return path.resolve(raw);
    }
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    return resolveGeneratedImagesDir(
      runtime?.models?.imageGen,
      this.projectRoot,
      this._getStickerWhitelistDir()
    );
  }

  /**
   * 获取服务端 .env 文件路径（用于只写不回显的 IMAGE_GEN_API_KEY 存储）
   * @returns {string}
   */
  _getEnvFilePath() {
    if (this.envFilePath) return this.envFilePath;
    return path.join(this.projectRoot, ".env");
  }

  /**
   * 获取服务端 runtime.json 路径
   * @returns {string}
   */
  _getRuntimeConfigPath() {
    if (this.runtimeConfigPath) return this.runtimeConfigPath;
    const statusPath = this.runtimeConfigManager?.getStatus?.()?.configPath;
    if (typeof statusPath === "string" && statusPath.trim()) {
      return path.resolve(statusPath.trim());
    }
    return path.join(this.projectRoot, "config", "runtime.json");
  }

  /**
   * 只读解析当前已保存的生图 API Key（仅服务端内部使用，严禁回传前端或日志）
   * @returns {string}
   */
  _readSavedImageGenApiKey() {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const fromRuntime =
      typeof runtime?.models?.imageGen?.apiKey === "string"
        ? runtime.models.imageGen.apiKey.trim()
        : "";
    if (fromRuntime && !/^\$\{[A-Za-z0-9_:-]+\}$/.test(fromRuntime)) {
      return fromRuntime;
    }
    const fromEnv =
      typeof process.env.IMAGE_GEN_API_KEY === "string"
        ? process.env.IMAGE_GEN_API_KEY.trim()
        : "";
    if (fromEnv) return fromEnv;

    const envPath = this._getEnvFilePath();
    if (fs.existsSync(envPath)) {
      try {
        const raw = fs.readFileSync(envPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx <= 0) continue;
          const k = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/i, "");
          if (k !== "IMAGE_GEN_API_KEY") continue;
          let v = trimmed.slice(eqIdx + 1).trim();
          if (
            (v.startsWith('"') && v.endsWith('"')) ||
            (v.startsWith("'") && v.endsWith("'"))
          ) {
            v = v.slice(1, -1);
          }
          if (v.trim()) return v.trim();
        }
      } catch {
        // ignore read error
      }
    }
    return "";
  }

  /**
   * 构造生图模型配置的脱敏公开视图（严禁包含明文 API Key）
   */
  _buildSanitizedImageGenSettings() {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const ig = runtime?.models?.imageGen ?? {};
    const savedKey = this._readSavedImageGenApiKey();
    return {
      ok: true,
      enabled: Boolean(ig.enabled === true),
      provider: typeof ig.provider === "string" && ig.provider.trim() ? ig.provider.trim() : "openai-compatible",
      baseUrl: typeof ig.baseUrl === "string" ? ig.baseUrl.trim() : "",
      model: typeof ig.model === "string" ? ig.model.trim() : "",
      size: typeof ig.size === "string" ? ig.size.trim() : "",
      quality: typeof ig.quality === "string" ? ig.quality.trim().toLowerCase() : "",
      outputFormat: typeof ig.outputFormat === "string" ? ig.outputFormat.trim().toLowerCase() : "",
      outputCompression:
        (ig.outputFormat === "jpeg" || ig.outputFormat === "webp") &&
        typeof ig.outputCompression === "number" &&
        Number.isInteger(ig.outputCompression) &&
        ig.outputCompression >= 0 &&
        ig.outputCompression <= 100
          ? ig.outputCompression
          : null,
      timeoutMs:
        typeof ig.timeoutMs === "number" && Number.isFinite(ig.timeoutMs)
          ? Math.trunc(ig.timeoutMs)
          : DEFAULT_IMAGE_GEN_TIMEOUT_MS,
      hasApiKey: Boolean(savedKey),
      apiKeyMasked: maskApiKey(savedKey),
    };
  }

  /**
   * 解析生图留痕 JSONL 账本路径（与 generated-images 同级 dataDir/image-gen-ledger.jsonl）
   * @returns {string}
   */
  _getImageGenLedgerPath() {
    const genDir = this._getGeneratedImagesDir();
    if (genDir) {
      return path.resolve(path.dirname(genDir), "image-gen-ledger.jsonl");
    }
    return resolveImageGenLedgerPath(
      this._getRuntimeConfig()?.models?.imageGen,
      this.projectRoot,
      this._getStickerWhitelistDir()
    );
  }

  /**
   * GET /api/settings/image-gen/ledger（已由 /api/* 鉴权，只读返回最近生图留痕摘要与统计，严禁返回明文 Key 或全盘敏感绝对路径）
   * @param {URL} url
   * @param {http.ServerResponse} res
   */
  _handleImageGenLedgerGet(url, res) {
    const rawLimit = Number(url.searchParams.get("limit") || 20);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(50, Math.trunc(rawLimit)))
        : 20;
    const rawOffset = Number(url.searchParams.get("offset") || 0);
    const offset =
      Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.trunc(rawOffset) : 0;
    const ledger = readImageGenLedger(this._getImageGenLedgerPath(), { limit, offset });
    sendJson(res, 200, {
      ok: true,
      total: ledger.total,
      okCount: ledger.okCount,
      failedCount: ledger.failedCount,
      byMode: ledger.byMode,
      offset,
      limit,
      hasMore: offset + ledger.items.length < ledger.total,
      items: ledger.items,
    });
  }

  /**
   * GET /api/settings/image-gen（已由 /api/* 鉴权，只返回脱敏视图，严禁返回明文 Key）
   * @param {http.ServerResponse} res
   */
  _handleImageGenSettingsGet(res) {
    sendJson(res, 200, this._buildSanitizedImageGenSettings());
  }

  /**
   * PUT /api/settings/image-gen（已由 /api/* 同源与鉴权校验）
   * - 仅当传入非空 apiKey 时更新 .env 的 IMAGE_GEN_API_KEY（留空保留原 Key，支持 clearApiKey: true）
   * - 同步原子更新 runtime.json 的 models.imageGen 并立即刷新内存配置
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleImageGenSettingsPut(req, res) {
    let body;
    try {
      body = await readJsonBody(req, 32 * 1024);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "请求体 JSON 格式错误",
      });
      return;
    }

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      sendJson(res, 400, { error: "enabled 必须为布尔值" });
      return;
    }
    const enabled = Boolean(body.enabled);

    const rawBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl : "";
    let normalizedBaseUrl = "";
    if (rawBaseUrl.trim() || enabled) {
      const baseCheck = normalizeImageGenBaseUrl(rawBaseUrl);
      if (!baseCheck.ok) {
        sendJson(res, 400, { error: baseCheck.error });
        return;
      }
      normalizedBaseUrl = baseCheck.baseUrl;
    } else if (/[\r\n\0]/.test(rawBaseUrl)) {
      sendJson(res, 400, { error: "接口地址包含非法控制字符或换行符" });
      return;
    }

    const modelCheck = validateImageGenModel(typeof body.model === "string" ? body.model : "");
    if (!modelCheck.ok) {
      sendJson(res, 400, { error: modelCheck.error });
      return;
    }
    if (enabled && !modelCheck.model) {
      sendJson(res, 400, { error: "开启生图时必须填写模型名" });
      return;
    }

    const sizeCheck = validateImageGenSize(body.size);
    if (!sizeCheck.ok) {
      sendJson(res, 400, { error: sizeCheck.error });
      return;
    }

    const qualityCheck = validateImageGenQuality(body.quality);
    if (!qualityCheck.ok) {
      sendJson(res, 400, { error: qualityCheck.error });
      return;
    }

    const formatCheck = validateImageGenOutputFormat(body.outputFormat);
    if (!formatCheck.ok) {
      sendJson(res, 400, { error: formatCheck.error });
      return;
    }

    const compressionCheck = validateImageGenOutputCompression(
      body.outputCompression,
      formatCheck.outputFormat
    );
    if (!compressionCheck.ok) {
      sendJson(res, 400, { error: compressionCheck.error });
      return;
    }

    const timeoutCheck = validateImageGenTimeoutMs(body.timeoutMs);
    if (!timeoutCheck.ok) {
      sendJson(res, 400, { error: timeoutCheck.error });
      return;
    }

    const clearApiKey = body.clearApiKey === true;
    const rawApiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    if (rawApiKey && /[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawApiKey)) {
      sendJson(res, 400, { error: "API Key 不允许包含换行符或控制字符" });
      return;
    }
    const incomingApiKey = rawApiKey.trim();

    const envPath = this._getEnvFilePath();
    try {
      if (clearApiKey) {
        upsertEnvVarAtomic(envPath, "IMAGE_GEN_API_KEY", null);
        delete process.env.IMAGE_GEN_API_KEY;
      } else if (incomingApiKey) {
        upsertEnvVarAtomic(envPath, "IMAGE_GEN_API_KEY", incomingApiKey);
        process.env.IMAGE_GEN_API_KEY = incomingApiKey;
      }
    } catch (err) {
      sendJson(res, 400, {
        error: redactImageGenSecret(
          err instanceof Error ? err.message : "写入 API Key 失败",
          incomingApiKey
        ),
      });
      return;
    }

    const runtimePath = this._getRuntimeConfigPath();
    try {
      /** @type {Record<string, any>} */
      let rawRuntime = {};
      if (fs.existsSync(runtimePath)) {
        rawRuntime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
      }
      if (!rawRuntime || typeof rawRuntime !== "object" || Array.isArray(rawRuntime)) {
        throw new Error("runtime.json 格式无效");
      }
      if (!rawRuntime.models || typeof rawRuntime.models !== "object" || Array.isArray(rawRuntime.models)) {
        rawRuntime.models = {};
      }
      const prevIg =
        rawRuntime.models.imageGen && typeof rawRuntime.models.imageGen === "object"
          ? rawRuntime.models.imageGen
          : {};
      const existingOutputDir =
        typeof prevIg.outputDir === "string" && prevIg.outputDir.trim()
          ? prevIg.outputDir.trim()
          : "./data/generated-images";

      rawRuntime.models.imageGen = {
        enabled,
        provider: "openai-compatible",
        baseUrl: normalizedBaseUrl,
        apiKey: "${IMAGE_GEN_API_KEY}",
        model: modelCheck.model,
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
        ...(compressionCheck.outputCompression !== null
          ? { outputCompression: compressionCheck.outputCompression }
          : {}),
        timeoutMs: timeoutCheck.timeoutMs,
        outputDir: existingOutputDir,
        ...(typeof prevIg.inboundRefDir === "string" && prevIg.inboundRefDir.trim()
          ? { inboundRefDir: prevIg.inboundRefDir.trim() }
          : {}),
        ...(typeof prevIg.inboundRefTtlHours === "number"
          ? { inboundRefTtlHours: prevIg.inboundRefTtlHours }
          : {}),
        ...(typeof prevIg.inboundRefMaxCount === "number"
          ? { inboundRefMaxCount: prevIg.inboundRefMaxCount }
          : {}),
        ...(Array.isArray(prevIg.referenceDirs)
          ? { referenceDirs: prevIg.referenceDirs }
          : {}),
        ...(typeof prevIg.visualSelfReview === "boolean"
          ? { visualSelfReview: prevIg.visualSelfReview }
          : {}),
      };

      writeJsonAtomicPreserveSymlink(runtimePath, rawRuntime);
      if (typeof this.runtimeConfigManager?.reload === "function") {
        this.runtimeConfigManager.reload();
      }
    } catch (err) {
      sendJson(res, 500, {
        error: redactImageGenSecret(
          err instanceof Error ? `保存配置失败：${err.message}` : "保存配置失败",
          incomingApiKey
        ),
      });
      return;
    }

    sendJson(res, 200, this._buildSanitizedImageGenSettings());
  }

  /**
   * 仅在服务端内部读取当前已保存的 FISH_API_KEY（严禁直接回显给前端）
   * @returns {string}
   */
  _readSavedFishApiKey() {
    const runtimeKey = String(
      this.runtimeConfigManager?.get?.()?.audio?.fishTts?.apiKey ||
        this.chatEngine?.getRuntimeConfig?.()?.audio?.fishTts?.apiKey ||
        ""
    ).trim();
    if (runtimeKey) return runtimeKey;
    const envVal = String(process.env.FISH_API_KEY || "").trim();
    if (envVal) return envVal;
    const envPath = this._getEnvFilePath();
    if (fs.existsSync(envPath)) {
      try {
        const raw = fs.readFileSync(envPath, "utf8");
        for (const line of raw.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx <= 0) continue;
          const k = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/i, "");
          if (k !== "FISH_API_KEY") continue;
          let v = trimmed.slice(eqIdx + 1).trim();
          if (
            (v.startsWith('"') && v.endsWith('"')) ||
            (v.startsWith("'") && v.endsWith("'"))
          ) {
            v = v.slice(1, -1);
          }
          if (v.trim()) return v.trim();
        }
      } catch {
        // ignore read error
      }
    }
    return "";
  }

  /**
   * 构造语音与音色（Fish Audio TTS）配置的脱敏公开视图（严禁包含明文 API Key）
   */
  _buildSanitizedTtsSettings() {
    const runtime =
      this.runtimeConfigManager?.get?.() ?? this.chatEngine?.getRuntimeConfig?.() ?? null;
    const audio = runtime?.audio ?? {};
    const fish = audio.fishTts ?? {};
    const savedKey = this._readSavedFishApiKey();
    const speedInfo = resolveDynamicTtsSpeed(fish);
    const model =
      typeof fish.model === "string" && fish.model.trim()
        ? fish.model.trim()
        : DEFAULT_FISH_TTS_CONFIG.model;
    const referenceId =
      typeof fish.referenceId === "string" && fish.referenceId.trim()
        ? fish.referenceId.trim()
        : DEFAULT_FISH_TTS_CONFIG.referenceId;
    return {
      ok: true,
      enabled: Boolean(audio.outboundTtsEnabled === true),
      provider: "fish-audio",
      model,
      referenceId,
      baseSpeed: speedInfo.baseSpeed,
      dynamicSpeedEnabled: speedInfo.dynamicSpeedEnabled,
      styleOffsetEnabled: speedInfo.styleOffsetEnabled,
      minSpeed: speedInfo.minSpeed,
      maxSpeed: speedInfo.maxSpeed,
      hasApiKey: Boolean(savedKey),
      apiKeyMasked: maskApiKey(savedKey),
    };
  }

  /**
   * GET /api/settings/tts（已由 /api/* 鉴权，只返回脱敏视图，严禁返回明文 Key）
   * @param {http.ServerResponse} res
   */
  _handleTtsSettingsGet(res) {
    sendJson(res, 200, this._buildSanitizedTtsSettings());
  }

  /**
   * PUT /api/settings/tts（已由 /api/* 同源与鉴权校验）
   * - 仅当传入非空 apiKey 时更新 .env 的 FISH_API_KEY（留空保留，支持 clearApiKey: true）
   * - 同步原子更新 .env（FISH_REFERENCE_ID / FISH_SPEED / FISH_MODEL）与 runtime.json，并立即热刷新内存配置
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleTtsSettingsPut(req, res) {
    let body;
    try {
      body = await readJsonBody(req, 32 * 1024);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "请求体 JSON 格式错误",
      });
      return;
    }

    const current = this._buildSanitizedTtsSettings();

    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      sendJson(res, 400, { error: "enabled 必须为布尔值" });
      return;
    }
    const enabled = body.enabled !== undefined ? body.enabled : current.enabled;

    if (
      body.dynamicSpeedEnabled !== undefined &&
      typeof body.dynamicSpeedEnabled !== "boolean"
    ) {
      sendJson(res, 400, { error: "dynamicSpeedEnabled 必须为布尔值" });
      return;
    }
    const dynamicSpeedEnabled =
      body.dynamicSpeedEnabled !== undefined
        ? body.dynamicSpeedEnabled
        : current.dynamicSpeedEnabled;

    if (
      body.styleOffsetEnabled !== undefined &&
      typeof body.styleOffsetEnabled !== "boolean"
    ) {
      sendJson(res, 400, { error: "styleOffsetEnabled 必须为布尔值" });
      return;
    }
    const styleOffsetEnabled =
      body.styleOffsetEnabled !== undefined
        ? body.styleOffsetEnabled
        : current.styleOffsetEnabled;

    const rawRefId =
      typeof body.referenceId === "string" ? body.referenceId : current.referenceId;
    if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawRefId)) {
      sendJson(res, 400, { error: "音色 ID 不允许包含换行符或控制字符" });
      return;
    }
    const referenceId = rawRefId.trim();
    if (!referenceId || referenceId.length > 128 || !/^[a-zA-Z0-9_-]+$/.test(referenceId)) {
      sendJson(res, 400, { error: "音色 ID 不能为空，且仅允许字母、数字、下划线或连字符" });
      return;
    }

    const rawModel = typeof body.model === "string" ? body.model : current.model;
    if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawModel)) {
      sendJson(res, 400, { error: "模型名不允许包含换行符或控制字符" });
      return;
    }
    const model = rawModel.trim();
    if (!model || model.length > 128 || !/^[a-zA-Z0-9._:/-]+$/.test(model)) {
      sendJson(res, 400, { error: "模型名不能为空，且仅允许安全字符" });
      return;
    }

    const rawBaseSpeed =
      body.baseSpeed !== undefined
        ? body.baseSpeed
        : body.speed !== undefined
          ? body.speed
          : current.baseSpeed;
    const rawMinSpeed =
      body.minSpeed !== undefined ? body.minSpeed : current.minSpeed;
    const rawMaxSpeed =
      body.maxSpeed !== undefined ? body.maxSpeed : current.maxSpeed;

    const baseSpeed = Number(rawBaseSpeed);
    const minSpeed = Number(rawMinSpeed);
    const maxSpeed = Number(rawMaxSpeed);
    if (
      !Number.isFinite(baseSpeed) ||
      baseSpeed < FISH_SPEED_HARD_MIN ||
      baseSpeed > FISH_SPEED_HARD_MAX
    ) {
      sendJson(res, 400, {
        error: `基准语速必须在 ${FISH_SPEED_HARD_MIN} 至 ${FISH_SPEED_HARD_MAX} 之间`,
      });
      return;
    }
    if (
      !Number.isFinite(minSpeed) ||
      minSpeed < FISH_SPEED_HARD_MIN ||
      minSpeed > FISH_SPEED_HARD_MAX
    ) {
      sendJson(res, 400, {
        error: `最低语速必须在 ${FISH_SPEED_HARD_MIN} 至 ${FISH_SPEED_HARD_MAX} 之间`,
      });
      return;
    }
    if (
      !Number.isFinite(maxSpeed) ||
      maxSpeed < FISH_SPEED_HARD_MIN ||
      maxSpeed > FISH_SPEED_HARD_MAX
    ) {
      sendJson(res, 400, {
        error: `最高语速必须在 ${FISH_SPEED_HARD_MIN} 至 ${FISH_SPEED_HARD_MAX} 之间`,
      });
      return;
    }

    const rBase = Math.round(baseSpeed * 100) / 100;
    const rMin = Math.round(minSpeed * 100) / 100;
    const rMax = Math.round(maxSpeed * 100) / 100;
    if (rMin > rMax) {
      sendJson(res, 400, { error: "最低语速不能大于最高语速" });
      return;
    }
    if (rBase < rMin || rBase > rMax) {
      sendJson(res, 400, { error: "基准语速必须落在最低语速与最高语速范围内" });
      return;
    }

    const clearApiKey = body.clearApiKey === true;
    const rawApiKey = typeof body.apiKey === "string" ? body.apiKey : "";
    if (rawApiKey && /[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(rawApiKey)) {
      sendJson(res, 400, { error: "API Key 不允许包含换行符或控制字符" });
      return;
    }
    const incomingApiKey = rawApiKey.trim();

    const envPath = this._getEnvFilePath();
    try {
      if (clearApiKey) {
        upsertEnvVarAtomic(envPath, "FISH_API_KEY", null);
        delete process.env.FISH_API_KEY;
      } else if (incomingApiKey) {
        upsertEnvVarAtomic(envPath, "FISH_API_KEY", incomingApiKey);
        process.env.FISH_API_KEY = incomingApiKey;
      }
      upsertEnvVarAtomic(envPath, "FISH_REFERENCE_ID", referenceId);
      process.env.FISH_REFERENCE_ID = referenceId;
      upsertEnvVarAtomic(envPath, "FISH_SPEED", String(rBase));
      process.env.FISH_SPEED = String(rBase);
      upsertEnvVarAtomic(envPath, "FISH_MODEL", model);
      process.env.FISH_MODEL = model;
    } catch (err) {
      sendJson(res, 400, {
        error: redactImageGenSecret(
          err instanceof Error ? err.message : "写入语音配置环境变量失败",
          incomingApiKey
        ),
      });
      return;
    }

    const runtimePath = this._getRuntimeConfigPath();
    try {
      /** @type {Record<string, any>} */
      let rawRuntime = {};
      if (fs.existsSync(runtimePath)) {
        rawRuntime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
      }
      if (!rawRuntime || typeof rawRuntime !== "object" || Array.isArray(rawRuntime)) {
        throw new Error("runtime.json 格式无效");
      }
      if (!rawRuntime.audio || typeof rawRuntime.audio !== "object" || Array.isArray(rawRuntime.audio)) {
        rawRuntime.audio = {};
      }
      const prevFish =
        rawRuntime.audio.fishTts && typeof rawRuntime.audio.fishTts === "object"
          ? rawRuntime.audio.fishTts
          : {};

      rawRuntime.audio.outboundTtsEnabled = enabled;
      rawRuntime.audio.fishTts = {
        ...prevFish,
        baseUrl:
          typeof prevFish.baseUrl === "string" && prevFish.baseUrl.trim()
            ? prevFish.baseUrl.trim()
            : DEFAULT_FISH_TTS_CONFIG.baseUrl,
        apiKey: "${FISH_API_KEY}",
        model,
        referenceId,
        speed: rBase,
        dynamicSpeedEnabled,
        styleOffsetEnabled,
        minSpeed: rMin,
        maxSpeed: rMax,
        format:
          typeof prevFish.format === "string" && prevFish.format.trim()
            ? prevFish.format.trim()
            : DEFAULT_FISH_TTS_CONFIG.format,
      };

      writeJsonAtomicPreserveSymlink(runtimePath, rawRuntime);
      if (typeof this.runtimeConfigManager?.reload === "function") {
        this.runtimeConfigManager.reload();
      }
    } catch (err) {
      sendJson(res, 500, {
        error: redactImageGenSecret(
          err instanceof Error ? `保存配置失败：${err.message}` : "保存配置失败",
          incomingApiKey
        ),
      });
      return;
    }

    sendJson(res, 200, this._buildSanitizedTtsSettings());
  }

  /**
   * POST /api/settings/tts/test（已由 /api/* 同源与鉴权校验）
   * 接受已保存配置或表单临时参数（不落盘、不落库），显式调用 1 次 Fish Audio 合成试听
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleTtsSettingsTest(req, res) {
    let body = {};
    try {
      body = await readJsonBody(req, 32 * 1024);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "请求体 JSON 格式错误",
      });
      return;
    }

    const saved = this._buildSanitizedTtsSettings();
    const referenceId =
      typeof body.referenceId === "string" && body.referenceId.trim()
        ? body.referenceId.trim()
        : saved.referenceId;
    const model =
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : saved.model;
    const baseSpeed =
      body.baseSpeed !== undefined && body.baseSpeed !== ""
        ? Number(body.baseSpeed)
        : body.speed !== undefined && body.speed !== ""
          ? Number(body.speed)
          : saved.baseSpeed;
    const minSpeed =
      body.minSpeed !== undefined && body.minSpeed !== ""
        ? Number(body.minSpeed)
        : saved.minSpeed;
    const maxSpeed =
      body.maxSpeed !== undefined && body.maxSpeed !== ""
        ? Number(body.maxSpeed)
        : saved.maxSpeed;
    const dynamicSpeedEnabled =
      typeof body.dynamicSpeedEnabled === "boolean"
        ? body.dynamicSpeedEnabled
        : saved.dynamicSpeedEnabled;
    const styleOffsetEnabled =
      typeof body.styleOffsetEnabled === "boolean"
        ? body.styleOffsetEnabled
        : saved.styleOffsetEnabled;
    const tempApiKey =
      typeof body.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : this._readSavedFishApiKey();

    if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(referenceId) || !/^[a-zA-Z0-9_-]{1,128}$/.test(referenceId)) {
      sendJson(res, 400, { error: "音色 ID 格式无效" });
      return;
    }
    if (/[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(model) || !/^[a-zA-Z0-9._:/-]{1,128}$/.test(model)) {
      sendJson(res, 400, { error: "模型名格式无效" });
      return;
    }
    if (
      !Number.isFinite(baseSpeed) ||
      baseSpeed < FISH_SPEED_HARD_MIN ||
      baseSpeed > FISH_SPEED_HARD_MAX ||
      !Number.isFinite(minSpeed) ||
      minSpeed < FISH_SPEED_HARD_MIN ||
      minSpeed > FISH_SPEED_HARD_MAX ||
      !Number.isFinite(maxSpeed) ||
      maxSpeed < FISH_SPEED_HARD_MIN ||
      maxSpeed > FISH_SPEED_HARD_MAX ||
      minSpeed > maxSpeed ||
      baseSpeed < minSpeed ||
      baseSpeed > maxSpeed
    ) {
      sendJson(res, 400, { error: "语速参数越界或区间无效（需满足 0.50 ≤ 最低 ≤ 基准 ≤ 最高 ≤ 2.00）" });
      return;
    }
    if (!tempApiKey) {
      sendJson(res, 400, { error: "请先填写或保存 Fish Audio API Key" });
      return;
    }

    const sampleText =
      typeof body.text === "string" && body.text.trim()
        ? body.text.trim().slice(0, 120)
        : "声音和语速都按现在的设置试一下。";
    const voiceStyle =
      typeof body.voiceStyle === "string" && body.voiceStyle.trim()
        ? body.voiceStyle.trim().slice(0, 24)
        : "natural";

    const runtimeAudio =
      this.runtimeConfigManager?.get?.()?.audio ??
      this.chatEngine?.getRuntimeConfig?.()?.audio ??
      {};
    const baseFishCfg = runtimeAudio?.fishTts ?? {};

    const tempPipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: {
          ...baseFishCfg,
          apiKey: tempApiKey,
          model,
          referenceId,
          speed: Math.round(baseSpeed * 100) / 100,
          dynamicSpeedEnabled,
          styleOffsetEnabled,
          minSpeed: Math.round(minSpeed * 100) / 100,
          maxSpeed: Math.round(maxSpeed * 100) / 100,
        },
      }),
      audioDir: this.audioDir,
      fetchImpl: this.ttsFetchImpl,
      logger: this.logger,
    });

    try {
      const synth = await tempPipeline.synthesizeWithStatus(sampleText, voiceStyle, {
        bypassEnabledCheck: true,
        persistFile: false,
      });
      if (!synth.ok || !synth.result.audioBuffer) {
        sendJson(res, 502, {
          ok: false,
          error: redactImageGenSecret(
            synth.ok ? "未收到音频数据" : synth.reason || "试听合成失败",
            tempApiKey
          ),
        });
        return;
      }
      const { audioBuffer, mimeType, speed, speedSource, durationMs } = synth.result;
      const audioDataUrl = `data:${mimeType};base64,${audioBuffer.toString("base64")}`;
      const durText =
        typeof durationMs === "number" && durationMs > 0
          ? ` · ${(durationMs / 1000).toFixed(1)}s`
          : "";
      sendJson(res, 200, {
        ok: true,
        audioDataUrl,
        mimeType,
        speed,
        speedSource,
        durationMs: durationMs ?? null,
        message: `试听合成成功（${speed.toFixed(2)}x${durText}）`,
      });
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: redactImageGenSecret(
          err instanceof Error ? `试听失败：${err.message}` : "试听失败",
          tempApiKey
        ),
      });
    }
  }

  /**
   * POST /api/settings/image-gen/test（已由 /api/* 同源与鉴权校验）
   * 支持使用当前表单临时参数（不落盘）或已保存配置做最小连通性探测
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleImageGenSettingsTest(req, res) {
    let body = {};
    try {
      body = await readJsonBody(req, 32 * 1024);
    } catch (err) {
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : "请求体 JSON 格式错误",
      });
      return;
    }

    const saved = this._buildSanitizedImageGenSettings();
    const baseUrl =
      typeof body.baseUrl === "string" && body.baseUrl.trim()
        ? body.baseUrl.trim()
        : saved.baseUrl;
    const model =
      typeof body.model === "string" && body.model.trim()
        ? body.model.trim()
        : saved.model;
    const size =
      typeof body.size === "string"
        ? body.size.trim()
        : saved.size;
    const quality =
      typeof body.quality === "string"
        ? body.quality.trim()
        : saved.quality;
    const outputFormat =
      typeof body.outputFormat === "string"
        ? body.outputFormat.trim()
        : saved.outputFormat;
    const outputCompression =
      body.outputCompression !== undefined
        ? body.outputCompression
        : saved.outputCompression;
    const timeoutMs =
      body.timeoutMs !== undefined && body.timeoutMs !== ""
        ? Number(body.timeoutMs)
        : saved.timeoutMs;
    const tempApiKey =
      typeof body.apiKey === "string" && body.apiKey.trim()
        ? body.apiKey.trim()
        : this._readSavedImageGenApiKey();
    const generateSample = body.generateSample === true;

    const result = await testImageGenConnection({
      baseUrl,
      model,
      apiKey: tempApiKey,
      size,
      quality,
      outputFormat,
      outputCompression,
      timeoutMs,
      generateSample,
      ledgerPath: this._getImageGenLedgerPath(),
      fetchImpl: this.imageGenFetchImpl,
    });

    sendJson(res, 200, {
      ok: result.ok,
      mode: result.mode,
      message: redactImageGenSecret(result.message, tempApiKey),
    });
  }

  /**
   * 受控生成图片鉴权读取接口（GET /api/attachments/generated/:id）
   * 严格 basename + realpathSync 目录边界校验，输出正确 Content-Type 与 nosniff
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handleGeneratedImageGet(rawId, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawId);
    } catch {
      sendJson(res, 400, { error: "非法的图片标识" });
      return;
    }
    const genDir = this._getGeneratedImagesDir();
    const check = resolveGeneratedImageById(decoded, genDir);
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }
    const buf = fs.readFileSync(check.resolvedPath);
    res.writeHead(200, {
      "Content-Type": check.mime,
      "Content-Length": buf.length,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=3600",
    });
    res.end(buf);
  }

  /**
   * 受控产物文件下载接口（GET /api/attachments/out/:id，已由 /api/* 强制 Bearer Token 鉴权，严防路径穿越）
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handleOutputFileGet(rawId, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawId);
    } catch {
      sendJson(res, 400, { error: "Invalid output file id" });
      return;
    }
    if (!decoded || hasPathTraversal(decoded)) {
      sendJson(res, 400, { error: "Invalid output file id" });
      return;
    }

    const outDir = this._getButlerOutputDir();
    const check = resolveControlledOutputPath(decoded, outDir);
    if (!check.ok) {
      const isMissing = check.error.includes("does not exist");
      sendJson(res, isMissing ? 404 : 400, { error: check.error });
      return;
    }

    const buf = fs.readFileSync(check.resolvedPath);
    res.writeHead(200, {
      "Content-Type": check.mimeType,
      "Content-Length": buf.length,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(check.fileName)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    res.end(buf);
  }

  /**
   * 获取受控工作区目录（workspace-io）绝对路径
   * @returns {string}
   */
  _getWorkspaceIoDir() {
    if (this._workspaceIoDirOpt) {
      const raw =
        typeof this._workspaceIoDirOpt === "function"
          ? this._workspaceIoDirOpt()
          : this._workspaceIoDirOpt;
      if (raw) return path.resolve(raw);
    }
    if (typeof this.chatEngine?.mcpBus?.getWorkspaceIoDir === "function") {
      return this.chatEngine.mcpBus.getWorkspaceIoDir();
    }
    return resolveWorkspaceIoDirs(this.projectRoot).rootDir;
  }

  /**
   * 受控打包产物鉴权下载接口（GET /api/attachments/packed/:id）
   * 严格 basename + realpathSync 防穿越，输出 application/zip 或 application/gzip、attachment 与 nosniff
   * @param {string} rawId
   * @param {http.ServerResponse} res
   */
  async _handlePackedArchiveGet(rawId, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawId);
    } catch {
      sendJson(res, 400, { error: "非法的压缩包标识" });
      return;
    }
    const packedDir = path.join(this._getWorkspaceIoDir(), "packed");
    const check = resolvePackedArchiveById(decoded, packedDir);
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }
    const buf = fs.readFileSync(check.resolvedPath);
    res.writeHead(200, {
      "Content-Type": check.mimeType,
      "Content-Length": buf.length,
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(check.fileName)}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    res.end(buf);
  }

  /**
   * GET /api/workspace-io（只读返回近期进站压缩包、解压目录与打包产物脱敏清单，绝不暴露服务器绝对路径）
   * @param {http.ServerResponse} res
   */
  _handleWorkspaceIoGet(res) {
    const summary = getWorkspaceIoSummary(this._getWorkspaceIoDir(), { limit: 20 });
    sendJson(res, 200, {
      ok: true,
      ...summary,
    });
  }

  /**
   * POST /api/workspace-io/cleanup（手动清理过期暂存并返回清理结果与最新摘要）
   * @param {http.ServerResponse} res
   */
  _handleWorkspaceIoCleanup(res) {
    const wsDir = this._getWorkspaceIoDir();
    const cleaned = cleanupWorkspaceIo(wsDir, { now: Date.now() });
    const summary = getWorkspaceIoSummary(wsDir, { limit: 20 });
    sendJson(res, 200, {
      ok: true,
      cleaned,
      ...summary,
    });
  }

  /**
   * 获取可用白名单表情包列表与情绪备注（GET /api/stickers，已由 /api/* 强制 Bearer Token 鉴权）
   * @param {http.ServerResponse} res
   */
  async _handleStickersList(res) {
    const dir = ensureStickerLibrary(this._getStickerWhitelistDir());
    const stickers = listStickers(dir);
    sendJson(res, 200, { ok: true, stickers });
  }

  /**
   * 上传并收藏新表情包至白名单库（POST /api/stickers，已由 /api/* 强制 Bearer Token 鉴权）：
   * 校验图片/GIF 文件魔数与大小限制 <= 2MB（超限 413，非法格式/路径 400）
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleStickerUpload(req, res) {
    const maxBytes = this.maxStickerBytes || MAX_STICKER_BYTES;
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    /** @type {Buffer} */
    let imageBuf;
    let fileName = "sticker";
    let stickerName = "";
    let meaning = "";
    let declaredMime = "";

    try {
      if (lowerCt.startsWith("multipart/form-data")) {
        const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
        if (!boundary) {
          sendJson(res, 400, { error: "Missing multipart boundary" });
          return;
        }
        const rawBody = await readRawBody(req, maxBytes + 64 * 1024);
        const parsed = parseMultipartForm(rawBody, boundary);
        if (!parsed.file) {
          sendJson(res, 400, { error: "No sticker image found in multipart payload" });
          return;
        }
        imageBuf = parsed.file.buffer;
        fileName = parsed.file.fileName;
        declaredMime = parsed.file.contentType;
        stickerName = parsed.fields.name || parsed.fields.stickerName || "";
        meaning = parsed.fields.meaning || "";
      } else if (lowerCt.startsWith("application/json")) {
        const maxJsonBytes = Math.ceil(maxBytes * 1.45) + 64 * 1024;
        const rawBody = await readRawBody(req, maxJsonBytes);
        /** @type {Record<string, unknown>} */
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (typeof parsed.fileName === "string" && parsed.fileName.trim()) {
          fileName = parsed.fileName.trim();
        }
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          stickerName = parsed.name.trim();
        } else if (typeof parsed.stickerName === "string" && parsed.stickerName.trim()) {
          stickerName = parsed.stickerName.trim();
        }
        if (typeof parsed.meaning === "string") {
          meaning = parsed.meaning.trim();
        }
        let b64 = "";
        if (typeof parsed.dataUrl === "string") {
          const match = parsed.dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
          if (!match) {
            sendJson(res, 400, { error: "Invalid dataUrl format" });
            return;
          }
          declaredMime = match[1].trim().toLowerCase();
          b64 = match[2];
        } else if (typeof parsed.base64 === "string") {
          b64 = parsed.base64;
          if (typeof parsed.mimeType === "string") {
            declaredMime = parsed.mimeType.trim().toLowerCase();
          }
        } else {
          sendJson(res, 400, { error: "Missing sticker image payload" });
          return;
        }
        imageBuf = Buffer.from(b64, "base64");
      } else {
        declaredMime = lowerCt.split(";")[0].trim();
        const decodeHeader = (h) => {
          if (typeof h !== "string" || !h.trim()) return "";
          try {
            return decodeURIComponent(h.trim());
          } catch {
            return h.trim();
          }
        };
        fileName = decodeHeader(req.headers["x-file-name"]) || fileName;
        stickerName = decodeHeader(req.headers["x-sticker-name"]);
        meaning = decodeHeader(req.headers["x-sticker-meaning"]);
        imageBuf = await readRawBody(req, maxBytes);
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
      sendJson(res, status, {
        error:
          status === 413
            ? `表情包大小超过上限（最大允许 ${limitMb}MB）`
            : err instanceof Error
              ? err.message
              : "Invalid sticker upload",
      });
      return;
    }

    if (
      declaredMime &&
      declaredMime.startsWith("image/") &&
      !ALLOWED_IMAGE_MIMES.has(declaredMime)
    ) {
      sendJson(res, 400, {
        error: `不支持的表情图片类型 ${declaredMime}（仅支持 PNG / JPEG / WEBP / GIF）`,
      });
      return;
    }

    const saved = saveStickerToLibrary(this._getStickerWhitelistDir(), {
      buffer: imageBuf,
      name: stickerName,
      meaning,
      originalFileName: fileName,
      maxBytes,
    });
    if (!saved.ok) {
      sendJson(res, saved.statusCode, { error: saved.error });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      sticker: saved.sticker,
    });
  }

  /**
   * 白名单表情包/配图读取接口（GET /api/stickers/:id，已由 /api/* 强制 Bearer Token 鉴权，严防越权读取）
   * @param {string} rawName
   * @param {http.ServerResponse} res
   */
  async _handleStickerGet(rawName, res) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawName);
    } catch {
      sendJson(res, 400, { error: "Invalid sticker name" });
      return;
    }
    if (!decoded || hasPathTraversal(decoded) || decoded.startsWith(".")) {
      sendJson(res, 400, { error: "Invalid sticker name" });
      return;
    }

    const sticker = resolveSticker(
      decoded,
      this._getStickerWhitelistDir()
    );
    if (!sticker) {
      sendJson(res, 404, { error: "Sticker not found" });
      return;
    }

    const buf = fs.readFileSync(sticker.filePath);
    res.writeHead(200, {
      "Content-Type": sticker.mimeType,
      "Content-Length": buf.length,
      "Cache-Control": "private, max-age=3600",
    });
    res.end(buf);
  }

  /**
   * 入站文档上传接口（POST /api/attachments/file，已由 /api/* 强制 Bearer Token 鉴权）：
   * - 限制单文件大小 <= maxFileBytes（默认 15MB，超限返回 413）；
   * - 校验扩展名白名单（.txt/.md/.pdf/.epub/.json/.csv）并严防路径穿越（非法返回 400）；
   * - 仅暂存至本地临时目录供当轮 ask_butler 按需读取，不直接塞进主聊上下文。
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   */
  async _handleFileUpload(req, res) {
    const maxDocBytes = this.maxFileBytes || MAX_DOCUMENT_BYTES;
    const maxBodyBytes = Math.max(maxDocBytes, MAX_INBOUND_ARCHIVE_BYTES);
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    /** @type {Buffer} */
    let fileBuf;
    let rawFileName = "";

    try {
      if (lowerCt.startsWith("multipart/form-data")) {
        const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
        const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
        if (!boundary) {
          sendJson(res, 400, { error: "Missing multipart boundary" });
          return;
        }
        const rawBody = await readRawBody(req, maxBodyBytes + 64 * 1024);
        const parsed = parseMultipartSingleFile(rawBody, boundary);
        if (!parsed) {
          sendJson(res, 400, { error: "No file found in multipart payload" });
          return;
        }
        fileBuf = parsed.buffer;
        rawFileName = parsed.fileName;
      } else if (lowerCt.startsWith("application/json")) {
        const maxJsonBytes = Math.ceil(maxBodyBytes * 1.45) + 64 * 1024;
        const rawBody = await readRawBody(req, maxJsonBytes);
        /** @type {Record<string, unknown>} */
        let parsed;
        try {
          parsed = JSON.parse(rawBody.toString("utf8") || "{}");
        } catch {
          sendJson(res, 400, { error: "Invalid JSON body" });
          return;
        }
        if (typeof parsed.fileName === "string") {
          rawFileName = parsed.fileName.trim();
        }
        if (typeof parsed.base64 === "string") {
          fileBuf = Buffer.from(parsed.base64, "base64");
        } else if (typeof parsed.content === "string") {
          fileBuf = Buffer.from(parsed.content, "utf8");
        } else {
          sendJson(res, 400, { error: "Missing file payload" });
          return;
        }
      } else {
        const rawNameHeader = req.headers["x-file-name"];
        if (typeof rawNameHeader === "string" && rawNameHeader.trim()) {
          try {
            rawFileName = decodeURIComponent(rawNameHeader.trim());
          } catch {
            rawFileName = rawNameHeader.trim();
          }
        }
        fileBuf = await readRawBody(req, maxBodyBytes);
      }
    } catch (err) {
      const status =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      const limitMb = Math.round((maxBodyBytes / (1024 * 1024)) * 10) / 10;
      sendJson(res, status, {
        error:
          status === 413
            ? `文件大小超过上限（最大允许 ${limitMb}MB）`
            : err instanceof Error
              ? err.message
              : "Invalid file upload",
      });
      return;
    }

    // 若为压缩包（.zip / .tar.gz / .tgz），按魔数校验并受控落盘至 workspace-io/inbound/（0600，上限 50MB）
    if (isSupportedArchiveFileName(rawFileName)) {
      const wsIoDir = this._getWorkspaceIoDir();
      const staged = stageInboundArchive({
        buffer: fileBuf,
        fileName: rawFileName,
        source: "webchat",
        projectRoot: this.projectRoot,
        workspaceIoDir: wsIoDir,
      });
      if (!staged.ok) {
        sendJson(res, staged.statusCode, { error: staged.error });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        attachmentId: staged.record.storedName,
        archiveId: staged.record.archiveId,
        isArchive: true,
        kind: "file",
        mimeType: staged.record.mimeType,
        fileName: staged.record.fileName,
        size: staged.record.sizeBytes,
      });
      return;
    }

    const check = validateDocumentUpload(fileBuf, rawFileName, maxDocBytes);
    if (!check.ok) {
      sendJson(res, check.statusCode, { error: check.error });
      return;
    }

    fs.mkdirSync(this.uploadDir, { recursive: true });
    this._cleanupStaleUploads();

    const attachmentId = `doc_${crypto.randomUUID()}${check.ext}`;
    const targetPath = path.join(this.uploadDir, attachmentId);
    fs.writeFileSync(targetPath, fileBuf, { mode: 0o600 });

    sendJson(res, 200, {
      ok: true,
      attachmentId,
      kind: "file",
      mimeType: check.mimeType,
      fileName: check.fileName,
      size: check.size,
    });
  }

  /**
   * 清理超过 1 小时未被消费的临时上传图片（尽力而为，不阻塞上传）
   * @param {number} [ttlMs]
   */
  _cleanupStaleUploads(ttlMs = 60 * 60 * 1000) {
    try {
      if (!fs.existsSync(this.uploadDir)) return;
      const cutoff = Date.now() - ttlMs;
      for (const entry of fs.readdirSync(this.uploadDir)) {
        const full = path.join(this.uploadDir, entry);
        try {
          const stat = fs.statSync(full);
          if (stat.isFile() && stat.mtimeMs < cutoff) {
            fs.unlinkSync(full);
          }
        } catch {
          // ignore per-file error
        }
      }
    } catch {
      // ignore cleanup error
    }
  }

  /**
   * 将客户端传入的 attachmentId 安全解析为服务端本地临时路径（严防路径穿越与任意文件读取）
   * @param {unknown} rawAttachments
   * @returns {{
   *   ok: true,
   *   attachments: import('../types.mjs').MediaAttachment[] | undefined,
   *   ephemeralPathsToClean: string[]
   * } | {
   *   ok: false,
   *   error: string
   * }}
   */
  _resolveChatAttachments(rawAttachments) {
    if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
      return { ok: true, attachments: undefined, ephemeralPathsToClean: [] };
    }

    const baseDir = path.resolve(this.uploadDir);
    /** @type {import('../types.mjs').MediaAttachment[]} */
    const resolvedList = [];
    /** @type {string[]} */
    const ephemeralPathsToClean = [];

    for (const item of rawAttachments) {
      if (!item || typeof item !== "object") continue;
      const att = /** @type {Record<string, unknown>} */ (item);
      const attType =
        typeof att.type === "string" && att.type
          ? att.type
          : typeof att.kind === "string"
            ? att.kind
            : "";

      if (attType === "image") {
        const attachmentId = typeof att.attachmentId === "string" ? att.attachmentId.trim() : "";
        if (
          !attachmentId ||
          attachmentId.includes("..") ||
          attachmentId.includes("/") ||
          attachmentId.includes("\\") ||
          !/^[a-zA-Z0-9._-]+$/.test(attachmentId)
        ) {
          return { ok: false, error: "Invalid image attachmentId" };
        }
        const resolvedPath = path.resolve(baseDir, attachmentId);
        if (!resolvedPath.startsWith(`${baseDir}${path.sep}`)) {
          return { ok: false, error: "Invalid image attachment path" };
        }
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
          return { ok: false, error: "Image attachment not found or expired" };
        }
        resolvedList.push({
          kind: "image",
          type: "image",
          localPath: resolvedPath,
          mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
          fileName:
            typeof att.fileName === "string" ? sanitizeFileName(att.fileName) : attachmentId,
          ephemeralImage: true,
        });
        ephemeralPathsToClean.push(resolvedPath);
      } else if (attType === "sticker") {
        const attachmentId = typeof att.attachmentId === "string" ? att.attachmentId.trim() : "";
        const stickerId = typeof att.stickerId === "string" ? att.stickerId.trim() : "";
        const stickerName = typeof att.stickerName === "string" ? att.stickerName.trim() : "";
        const meaning = typeof att.meaning === "string" ? att.meaning.trim() : "";

        if (attachmentId) {
          if (
            hasPathTraversal(attachmentId) ||
            !/^[a-zA-Z0-9._-]+$/.test(attachmentId)
          ) {
            return { ok: false, error: "Invalid sticker attachmentId" };
          }
          const resolvedPath = path.resolve(baseDir, attachmentId);
          if (!resolvedPath.startsWith(`${baseDir}${path.sep}`)) {
            return { ok: false, error: "Invalid sticker attachment path" };
          }
          if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
            return { ok: false, error: "Sticker attachment not found or expired" };
          }
          resolvedList.push({
            kind: "sticker",
            type: "sticker",
            localPath: resolvedPath,
            attachmentId,
            mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
            fileName:
              typeof att.fileName === "string" ? sanitizeFileName(att.fileName) : attachmentId,
            ephemeralImage: true,
          });
          ephemeralPathsToClean.push(resolvedPath);
        } else if (stickerId) {
          if (hasPathTraversal(stickerId) || stickerId.startsWith(".")) {
            return { ok: false, error: "Invalid stickerId" };
          }
          const found = resolveSticker(stickerId, this._getStickerWhitelistDir());
          if (!found) {
            return { ok: false, error: "Sticker not found in library" };
          }
          resolvedList.push({
            kind: "sticker",
            type: "sticker",
            stickerId: found.id,
            stickerName: stickerName || found.name,
            meaning: meaning || found.meaning || undefined,
            mimeType: found.mimeType,
            fileName: found.fileName,
            ephemeralImage: false,
          });
        } else if (stickerName || meaning) {
          resolvedList.push({
            kind: "sticker",
            type: "sticker",
            stickerName: stickerName || undefined,
            meaning: meaning || undefined,
            ephemeralImage: false,
          });
        } else {
          return { ok: false, error: "Invalid sticker attachment" };
        }
      } else if (attType === "file") {
        const attachmentId = typeof att.attachmentId === "string" ? att.attachmentId.trim() : "";
        if (attachmentId) {
          if (
            hasPathTraversal(attachmentId) ||
            !/^[a-zA-Z0-9._-]+$/.test(attachmentId)
          ) {
            return { ok: false, error: "Invalid file attachmentId" };
          }
          // 优先识别已受控落盘至 workspace-io/inbound/ 的进站压缩包（arc_...）
          if (attachmentId.startsWith("arc_") && isSupportedArchiveFileName(attachmentId)) {
            const inboundDir = path.join(this._getWorkspaceIoDir(), "inbound");
            if (fs.existsSync(inboundDir)) {
              const realInbound = fs.realpathSync(inboundDir);
              const arcCand = path.resolve(realInbound, attachmentId);
              if (
                arcCand.startsWith(`${realInbound}${path.sep}`) &&
                fs.existsSync(arcCand) &&
                fs.statSync(arcCand).isFile()
              ) {
                const realArc = fs.realpathSync(arcCand);
                if (realArc.startsWith(`${realInbound}${path.sep}`)) {
                  const safeDisplayName =
                    typeof att.fileName === "string" && att.fileName.trim()
                      ? sanitizeFileName(att.fileName)
                      : attachmentId;
                  resolvedList.push({
                    kind: "file",
                    type: "file",
                    localPath: realArc,
                    inboxPath: realArc,
                    attachmentId,
                    mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
                    fileName: safeDisplayName,
                    size: fs.statSync(realArc).size,
                  });
                  continue;
                }
              }
            }
          }
          const resolvedPath = path.resolve(baseDir, attachmentId);
          if (!resolvedPath.startsWith(`${baseDir}${path.sep}`)) {
            return { ok: false, error: "Invalid file attachment path" };
          }
          if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
            return { ok: false, error: "File attachment not found or expired" };
          }
          const safeDisplayName =
            typeof att.fileName === "string" && att.fileName.trim()
              ? sanitizeFileName(att.fileName)
              : attachmentId;
          const fileBuf = fs.readFileSync(resolvedPath);
          const persistedPath = persistFileToInbox(
            this._getInboxDir(),
            safeDisplayName,
            fileBuf
          );
          if (path.extname(safeDisplayName).toLowerCase() === ".epub") {
            try {
              this.bookLibrary?.ingestUpload(fileBuf, safeDisplayName);
            } catch {
              // best-effort book indexing
            }
          }
          resolvedList.push({
            kind: "file",
            type: "file",
            localPath: persistedPath,
            attachmentId,
            mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
            fileName: safeDisplayName,
            size: fileBuf.length,
          });
          ephemeralPathsToClean.push(resolvedPath);
        } else {
          resolvedList.push({
            kind: "file",
            type: "file",
            localPath: "",
            mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
            fileName:
              typeof att.fileName === "string" ? sanitizeFileName(att.fileName) : undefined,
          });
        }
      } else if (attType === "audio") {
        resolvedList.push({
          kind: "audio",
          type: "audio",
          localPath: "",
          mimeType: typeof att.mimeType === "string" ? att.mimeType : undefined,
          fileName:
            typeof att.fileName === "string" ? sanitizeFileName(att.fileName) : undefined,
        });
      }
    }

    return {
      ok: true,
      attachments: resolvedList.length > 0 ? resolvedList : undefined,
      ephemeralPathsToClean,
    };
  }

  /**
   * 原子解析 multipart/form-data 混发请求（文字说明 + 单个或多个图片/表情包/文档/电子书）
   * @param {http.IncomingMessage} req
   * @param {string} contentTypeHeader
   * @returns {Promise<{
   *   ok: true,
   *   text: string,
   *   eventId: string,
   *   chatId: string,
   *   acousticNote?: string,
   *   attachments?: import('../types.mjs').MediaAttachment[],
   *   ephemeralPathsToClean: string[]
   * } | {
   *   ok: false,
   *   statusCode: number,
   *   error: string
   * }>}
   */
  async _parseMultipartChatPost(req, contentTypeHeader) {
    const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
    if (!boundary) {
      return { ok: false, statusCode: 400, error: "Missing multipart boundary" };
    }

    const maxTotalBytes = Math.min(
      64 * 1024 * 1024,
      Math.max(this.maxFileBytes, this.maxImageBytes) * 6 + 256 * 1024
    );
    /** @type {Buffer} */
    let rawBody;
    try {
      rawBody = await readRawBody(req, maxTotalBytes);
    } catch (err) {
      const statusCode =
        err && typeof err === "object" && "statusCode" in err && err.statusCode === 413
          ? 413
          : 400;
      return {
        ok: false,
        statusCode,
        error:
          statusCode === 413
            ? "单次混发附件总大小超过上限"
            : err instanceof Error
              ? err.message
              : "Invalid multipart chat payload",
      };
    }

    const { files, fields } = parseMultipartFormMulti(rawBody, boundary);
    if (files.length > 10) {
      return { ok: false, statusCode: 400, error: "单条消息最多同时携带 10 个附件" };
    }

    const text = String(fields.text || "");
    const eventId =
      typeof fields.eventId === "string" && fields.eventId.trim()
        ? fields.eventId.trim()
        : `wc_${crypto.randomUUID()}`;
    const chatId =
      typeof fields.chatId === "string" && fields.chatId.trim()
        ? fields.chatId.trim()
        : "webchat:default";
    const acousticNote =
      typeof fields.acousticNote === "string" && fields.acousticNote.trim()
        ? fields.acousticNote.trim()
        : undefined;

    /** @type {Array<{ asSticker?: boolean }>} */
    let fileMetaList = [];
    if (fields.fileMeta) {
      try {
        const parsedMeta = JSON.parse(fields.fileMeta);
        if (Array.isArray(parsedMeta)) fileMetaList = parsedMeta;
      } catch {
        // ignore malformed optional meta
      }
    }
    const globalAsSticker = fields.asSticker === "true" || fields.asSticker === "1";

    /** @type {import('../types.mjs').MediaAttachment[]} */
    const attachments = [];
    /** @type {string[]} */
    const ephemeralPathsToClean = [];
    const cleanupOnAbort = () => {
      for (const p of ephemeralPathsToClean) {
        try {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    };

    // 兼容同时附带已有 JSON attachments（例如白名单库 stickerId）
    if (fields.attachments) {
      try {
        const parsedJsonAtts = JSON.parse(fields.attachments);
        const resolved = this._resolveChatAttachments(parsedJsonAtts);
        if (!resolved.ok) {
          cleanupOnAbort();
          return { ok: false, statusCode: 400, error: resolved.error };
        }
        if (resolved.attachments) attachments.push(...resolved.attachments);
        ephemeralPathsToClean.push(...resolved.ephemeralPathsToClean);
      } catch {
        cleanupOnAbort();
        return { ok: false, statusCode: 400, error: "Invalid attachments JSON field" };
      }
    }

    const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
    for (let i = 0; i < files.length; i += 1) {
      const f = files[i];
      const rawName = String(f.fileName || "").trim();
      if (hasPathTraversal(rawName)) {
        cleanupOnAbort();
        return { ok: false, statusCode: 400, error: "非法附件文件名或检测到路径穿越字符" };
      }
      const ext = path.extname(rawName).toLowerCase();
      const isImageCandidate =
        f.contentType.startsWith("image/") || IMAGE_EXTS.has(ext);

      if (isImageCandidate) {
        if (
          f.contentType &&
          f.contentType.startsWith("image/") &&
          !ALLOWED_IMAGE_MIMES.has(f.contentType)
        ) {
          cleanupOnAbort();
          return {
            ok: false,
            statusCode: 400,
            error: `不支持的图片类型 ${f.contentType}（仅支持 PNG / JPEG / WEBP / GIF）`,
          };
        }
        const imgCheck = validateImageBuffer(f.buffer, this.maxImageBytes);
        if (!imgCheck.ok) {
          cleanupOnAbort();
          return { ok: false, statusCode: imgCheck.statusCode, error: imgCheck.error };
        }
        fs.mkdirSync(this.uploadDir, { recursive: true });
        this._cleanupStaleUploads();
        const tempId = `img_${crypto.randomUUID()}${imgCheck.ext}`;
        const tempPath = path.join(this.uploadDir, tempId);
        fs.writeFileSync(tempPath, f.buffer, { mode: 0o600 });
        ephemeralPathsToClean.push(tempPath);

        const meta = fileMetaList[i] ?? {};
        const isSticker = Boolean(meta.asSticker) || globalAsSticker;
        const kind = isSticker ? "sticker" : "image";
        attachments.push({
          kind,
          type: kind,
          localPath: tempPath,
          mimeType: imgCheck.mimeType,
          fileName: sanitizeFileName(rawName || tempId),
          size: imgCheck.size,
          ephemeralImage: true,
        });
      } else {
        const docCheck = validateDocumentUpload(f.buffer, rawName, this.maxFileBytes);
        if (!docCheck.ok) {
          cleanupOnAbort();
          return { ok: false, statusCode: docCheck.statusCode, error: docCheck.error };
        }
        const persistedPath = persistFileToInbox(
          this._getInboxDir(),
          docCheck.fileName,
          f.buffer
        );
        if (docCheck.ext === ".epub" && fields.ingestBooks !== "false") {
          try {
            this.bookLibrary?.ingestUpload(f.buffer, docCheck.fileName);
          } catch {
            // best-effort book indexing
          }
        }
        attachments.push({
          kind: "file",
          type: "file",
          localPath: persistedPath,
          mimeType: docCheck.mimeType,
          fileName: docCheck.fileName,
          size: docCheck.size,
        });
      }
    }

    return {
      ok: true,
      text,
      eventId,
      chatId,
      acousticNote,
      attachments: attachments.length > 0 ? attachments : undefined,
      ephemeralPathsToClean,
    };
  }

  /**
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse} res
   * @param {boolean} wantStream
   */
  async _handleChatPost(req, res, wantStream) {
    const contentTypeHeader = String(req.headers["content-type"] || "").trim();
    const lowerCt = contentTypeHeader.toLowerCase();

    let text = "";
    let eventId = `wc_${crypto.randomUUID()}`;
    let chatId = "webchat:default";
    /** @type {string | undefined} */
    let acousticNote;
    /** @type {import('../types.mjs').MediaAttachment[] | undefined} */
    let attachments;
    /** @type {string[]} */
    let ephemeralPathsToClean = [];

    if (lowerCt.startsWith("multipart/form-data")) {
      const parsedMp = await this._parseMultipartChatPost(req, contentTypeHeader);
      if (!parsedMp.ok) {
        sendJson(res, parsedMp.statusCode, { error: parsedMp.error });
        return;
      }
      text = parsedMp.text;
      eventId = parsedMp.eventId;
      chatId = parsedMp.chatId;
      acousticNote = parsedMp.acousticNote;
      attachments = parsedMp.attachments;
      ephemeralPathsToClean = parsedMp.ephemeralPathsToClean;
    } else {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : "Bad request",
        });
        return;
      }

      text = String(body.text || "");
      eventId =
        typeof body.eventId === "string" && body.eventId.trim()
          ? body.eventId.trim()
          : `wc_${crypto.randomUUID()}`;
      chatId =
        typeof body.chatId === "string" && body.chatId.trim()
          ? body.chatId.trim()
          : "webchat:default";
      acousticNote =
        typeof body.acousticNote === "string" && body.acousticNote.trim()
          ? body.acousticNote.trim()
          : undefined;

      const resolvedAtts = this._resolveChatAttachments(body.attachments);
      if (!resolvedAtts.ok) {
        sendJson(res, 400, { error: resolvedAtts.error });
        return;
      }
      attachments = resolvedAtts.attachments;
      ephemeralPathsToClean = resolvedAtts.ephemeralPathsToClean;
    }

    const cleanupUploadedFiles = () => {
      for (const filePath of ephemeralPathsToClean) {
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {
          // ignore cleanup failure
        }
      }
    };

    /** @type {import('../types.mjs').InboundEvent} */
    const event = {
      eventId,
      channel: "webchat",
      channelChatId: chatId,
      userId: this.userId,
      text,
      acousticNote,
      attachments,
      timestamp: Date.now(),
    };

    if (wantStream && this.chatEngine) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });

      try {
        const result = await this.chatEngine.handleInbound(event, {
          onTyping: () => {
            res.write(`data: ${JSON.stringify({ type: "typing" })}\n\n`);
          },
          onCleanChunk: (chunk) => {
            res.write(`data: ${JSON.stringify({ type: "chunk", text: chunk })}\n\n`);
          },
          send: async () => {},
        });
        const session = this.store.getCurrentSession(this.resolveSessionUserId());
        res.write(
          `data: ${JSON.stringify({
            type: "done",
            eventId,
            status: result.status,
            action: result.action,
            rolledOver: result.rolledOver,
            diagnostics: result.diagnostics ?? null,
            created_at: session?.last_message_at || this.nowFn(),
            user_created_at: event.timestamp,
            session,
            wakeStatus: this._getWakeStatusSnapshot(),
          })}\n\n`
        );
      } catch (err) {
        res.write(
          `data: ${JSON.stringify({
            type: "error",
            error: sanitizeErrorForHttp(err instanceof Error ? err.message : String(err)),
          })}\n\n`
        );
      } finally {
        cleanupUploadedFiles();
        res.end();
      }
      return;
    }

    if (this.chatEngine) {
      try {
        const result = await this.chatEngine.handleInbound(event, {
          send: async () => {},
        });
        const session = this.store.getCurrentSession(this.resolveSessionUserId());
        sendJson(res, 200, {
          eventId,
          status: result.status,
          action: result.action ?? null,
          rolledOver: Boolean(result.rolledOver),
          rolloverReason: result.rolloverReason ?? "none",
          promptTokens: result.promptTokens ?? null,
          diagnostics: result.diagnostics ?? null,
          created_at: session?.last_message_at || this.nowFn(),
          user_created_at: event.timestamp,
          session,
          wakeStatus: this._getWakeStatusSnapshot(),
        });
      } catch (err) {
        const safeErr =
          sanitizeErrorForHttp(err instanceof Error ? err.message : String(err)) ||
          "对话请求处理失败，请稍后重试。";
        this.logger.warn(`[webchat] POST /api/chat failed: ${sanitizeLogText(safeErr)}`);
        sendJson(res, 500, {
          eventId,
          error: safeErr,
        });
      } finally {
        cleanupUploadedFiles();
      }
      return;
    }

    if (this._onEvent) {
      try {
        await this._onEvent(event);
        const replies = this._pendingReplies.get(chatId) ?? [];
        this._pendingReplies.delete(chatId);
        sendJson(res, 200, { eventId, replies });
      } catch (err) {
        const safeErr =
          sanitizeErrorForHttp(err instanceof Error ? err.message : String(err)) ||
          "消息处理失败，请稍后重试。";
        this.logger.warn(`[webchat] POST /api/chat onEvent failed: ${sanitizeLogText(safeErr)}`);
        sendJson(res, 500, {
          eventId,
          error: safeErr,
        });
      } finally {
        cleanupUploadedFiles();
      }
      return;
    }

    cleanupUploadedFiles();
    sendJson(res, 503, { error: "WebChat handler not attached" });
  }
}
