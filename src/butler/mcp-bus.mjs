// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import {
  extractDocumentText,
  hasPathTraversal,
  sanitizeSafeFileName,
  resolveControlledOutputPath,
  getMimeTypeForFile,
} from "../core/file-utils.mjs";
import { isPathInsidePrivateWorkspace } from "../core/private-workspace.mjs";
import { sanitizeLogText, formatStructuredLog } from "../core/log-sanitizer.mjs";
import { redactArchiveText } from "../core/archive-redactor.mjs";
import {
  editImageToControlledDir,
  generateImageToControlledDir,
  resolveGeneratedImagesDir,
  resolveImageGenLedgerPath,
  resolveInboundImageRefsDir,
} from "./image-gen.mjs";
import {
  packFilesToControlledArchive,
  resolveWorkspaceIoDirs,
  unpackControlledArchive,
} from "./archive-io.mjs";
import {
  detectImageMimeFromMagicBytes,
  MAX_IMAGE_BYTES,
} from "../core/image-utils.mjs";
import {
  assertSafeBrowserUrl,
  DEFAULT_MAX_PAGE_IMAGES,
  HARD_MAX_PAGE_IMAGES,
  normalizeBrowserOpenKey,
  RISK_CONTROL_HARD_STOP_NOTICE,
} from "./cdp-browser.mjs";

/**
 * 脱敏网页 URL 供日志记录（仅保留 origin + pathname，剥离查询串与锚点）
 * @param {unknown} rawUrl
 * @returns {string}
 */
function sanitizeBrowserLogUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    return sanitizeLogText(`${parsed.origin}${parsed.pathname}`, 160);
  } catch {
    return sanitizeLogText(s.split(/[?#]/)[0], 120);
  }
}

export const BROWSER_IMAGE_MAX_SINGLE_BYTES = MAX_IMAGE_BYTES;
export const BROWSER_IMAGE_MAX_BATCH_BYTES = 20 * 1024 * 1024;
export const BROWSER_IMAGE_FETCH_TIMEOUT_MS = 10_000;
export const BROWSER_IMAGE_FETCH_CONCURRENCY = 3;
export const BROWSER_IMAGE_MAX_REDIRECTS = 5;

const REDIRECT_STATUS_SET = new Set([301, 302, 303, 307, 308]);

/**
 * 解析 PNG IHDR 块，提取宽高、位深（bitDepth）与色彩类型（colorType）
 * @param {Buffer | Uint8Array} buf
 * @returns {{ width: number, height: number, bitDepth: number, colorType: number } | null}
 */
export function inspectPngIhdr(buf) {
  if (!buf || buf.length < 26) return null;
  // PNG 签名 8 字节 + 4 字节长度 + 4 字节 "IHDR" (0x49 0x48 0x44 0x52)
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[12] !== 0x49 ||
    buf[13] !== 0x48 ||
    buf[14] !== 0x44 ||
    buf[15] !== 0x52
  ) {
    return null;
  }
  const nodeBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return {
    width: nodeBuf.readUInt32BE(16),
    height: nodeBuf.readUInt32BE(20),
    bitDepth: nodeBuf[24],
    colorType: nodeBuf[25],
  };
}

/**
 * 受控读取响应体字节（严格限制单张上限，防止超大响应打爆内存）
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, buffer: Buffer } | { ok: false, reason: string }>}
 */
async function readResponseBufferBounded(res, maxBytes) {
  const rawContentLen =
    res?.headers && typeof res.headers.get === "function"
      ? res.headers.get("content-length")
      : "";
  const declaredLen = rawContentLen ? Number(rawContentLen) : NaN;
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    return {
      ok: false,
      reason: `图片大小超过单张上限（${Math.round(maxBytes / (1024 * 1024))}MB）`,
    };
  }

  if (res?.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const chunk = Buffer.from(value);
          total += chunk.length;
          if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return {
              ok: false,
              reason: `图片大小超过单张上限（${Math.round(maxBytes / (1024 * 1024))}MB）`,
            };
          }
          chunks.push(chunk);
        }
      }
      return { ok: true, buffer: Buffer.concat(chunks, total) };
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }
  }

  if (typeof res?.arrayBuffer === "function") {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > maxBytes) {
      return {
        ok: false,
        reason: `图片大小超过单张上限（${Math.round(maxBytes / (1024 * 1024))}MB）`,
      };
    }
    return { ok: true, buffer: buf };
  }

  return { ok: false, reason: "响应体不可读" };
}

/**
 * 脱敏提取网页图片 URL 的纯主机名（严禁含路径、查询串、xsec_token 或签名参数）
 * @param {unknown} rawUrl
 * @returns {string}
 */
function extractBrowserImageHost(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "unknown";
  try {
    const parsed = new URL(s);
    const host = String(parsed.hostname || "").trim().toLowerCase();
    return host ? sanitizeLogText(host, 80) : "unknown";
  } catch {
    return "invalid-url";
  }
}

/**
 * 紧凑格式化单张图片字节数（如 118KB / 512B）
 * @param {number} bytes
 * @returns {string}
 */
function formatCompactImageBytes(bytes) {
  const n = Math.max(0, Math.trunc(Number(bytes) || 0));
  if (n >= 1024) {
    return `${Math.max(1, Math.round(n / 1024))}KB`;
  }
  return `${n}B`;
}

/**
 * 将逐图脱敏状态数组按域名紧凑分组格式化为单行汇总
 * （如 `sns-webpic-qc.xhscdn.com: #1=200(109KB) #2=200(236KB); other.example.com: #3=403(skip)`）
 * @param {Array<{ index: number, host: string, status: number, bytes: number, ok: boolean, reason: string }>} statuses
 * @returns {string}
 */
export function formatBrowserImageStatusSummary(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return "";
  /** @type {Map<string, string[]>} */
  const byHost = new Map();
  for (const s of statuses) {
    const host = sanitizeLogText(s.host || "unknown", 80) || "unknown";
    let token;
    if (s.ok) {
      token = `#${s.index}=${s.status || 200}(${formatCompactImageBytes(s.bytes)})`;
    } else {
      const codePart =
        Number.isFinite(s.status) && s.status > 0
          ? String(s.status)
          : sanitizeLogText(s.reason || "err", 24) || "err";
      token = `#${s.index}=${codePart}(skip)`;
    }
    const list = byHost.get(host);
    if (list) list.push(token);
    else byHost.set(host, [token]);
  }
  /** @type {string[]} */
  const parts = [];
  for (const [host, tokens] of byHost.entries()) {
    parts.push(`${host}: ${tokens.join(" ")}`);
  }
  return parts.join("; ");
}

/**
 * 受控内存下载单张网页图片（协议白名单 + SSRF/DNS 逐跳复检 + 超时 + 大小上限 + 魔数 + PNG IHDR 低位/索引防护）
 * @param {string} rawUrl
 * @param {number} index
 * @param {number} pageIndex
 * @param {{
 *   maxSingleBytes: number,
 *   timeoutMs: number,
 *   maxRedirects: number,
 *   allowPrivateHosts: boolean,
 *   dnsLookup?: (hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   fetchImpl: typeof fetch,
 *   referer?: string
 * }} opts
 * @returns {Promise<
 *   | { ok: true, index: number, pageIndex: number, host: string, status: number, bytes: number, image: ButlerEphemeralImage }
 *   | { ok: false, index: number, pageIndex: number, host: string, status: number, bytes: number, url: string, reason: string, shortReason: string }
 * >}
 */
async function fetchSingleControlledBrowserImage(rawUrl, index, pageIndex, opts) {
  const safeDisplayUrl = sanitizeBrowserLogUrl(rawUrl);
  let lastHost = extractBrowserImageHost(rawUrl);
  let lastStatus = 0;
  let currentUrl = String(rawUrl || "").trim();
  if (!currentUrl) {
    return {
      ok: false,
      index,
      pageIndex,
      host: lastHost,
      status: 0,
      bytes: 0,
      url: safeDisplayUrl,
      reason: "图片地址为空",
      shortReason: "empty_url",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    for (let hop = 0; hop <= opts.maxRedirects; hop += 1) {
      let checked;
      try {
        checked = await assertSafeBrowserUrl(currentUrl, {
          allowPrivateHosts: opts.allowPrivateHosts,
          dnsLookup: opts.dnsLookup,
        });
        lastHost = checked.hostname || extractBrowserImageHost(currentUrl);
      } catch (ssrfErr) {
        return {
          ok: false,
          index,
          pageIndex,
          host: extractBrowserImageHost(currentUrl),
          status: 0,
          bytes: 0,
          url: safeDisplayUrl,
          reason: ssrfErr instanceof Error ? ssrfErr.message : String(ssrfErr),
          shortReason: "ssrf",
        };
      }

      /** @type {Record<string, string>} */
      const headers = {
        Accept: "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8",
      };
      if (opts.referer && hop === 0) {
        headers.Referer = opts.referer;
      }

      const res = await opts.fetchImpl(checked.url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers,
      });

      const status = Number(res?.status || 0);
      lastStatus = status;
      if (REDIRECT_STATUS_SET.has(status)) {
        const location =
          res?.headers && typeof res.headers.get === "function"
            ? String(res.headers.get("location") || "").trim()
            : "";
        if (!location) {
          return {
            ok: false,
            index,
            pageIndex,
            host: lastHost,
            status,
            bytes: 0,
            url: safeDisplayUrl,
            reason: `HTTP ${status} 重定向缺少 Location`,
            shortReason: "bad_redirect",
          };
        }
        if (hop >= opts.maxRedirects) {
          return {
            ok: false,
            index,
            pageIndex,
            host: lastHost,
            status,
            bytes: 0,
            url: safeDisplayUrl,
            reason: `重定向次数超过上限（${opts.maxRedirects} 次）`,
            shortReason: "too_many_redirects",
          };
        }
        try {
          currentUrl = new URL(location, checked.url).toString();
        } catch {
          return {
            ok: false,
            index,
            pageIndex,
            host: lastHost,
            status,
            bytes: 0,
            url: safeDisplayUrl,
            reason: "重定向目标 URL 无效",
            shortReason: "invalid_redirect",
          };
        }
        continue;
      }

      if (!res?.ok) {
        return {
          ok: false,
          index,
          pageIndex,
          host: lastHost,
          status,
          bytes: 0,
          url: safeDisplayUrl,
          reason: `下载失败（HTTP ${status || "error"}）`,
          shortReason: status > 0 ? `http_${status}` : "http_err",
        };
      }

      const readRes = await readResponseBufferBounded(res, opts.maxSingleBytes);
      if (!readRes.ok) {
        return {
          ok: false,
          index,
          pageIndex,
          host: lastHost,
          status,
          bytes: 0,
          url: safeDisplayUrl,
          reason: readRes.reason,
          shortReason: "too_large",
        };
      }

      const buf = readRes.buffer;
      if (buf.length === 0) {
        return {
          ok: false,
          index,
          pageIndex,
          host: lastHost,
          status,
          bytes: 0,
          url: safeDisplayUrl,
          reason: "图片响应体为空",
          shortReason: "empty_body",
        };
      }

      const mimeType = detectImageMimeFromMagicBytes(buf);
      if (!mimeType) {
        return {
          ok: false,
          index,
          pageIndex,
          host: lastHost,
          status,
          bytes: buf.length,
          url: safeDisplayUrl,
          reason: "魔数校验失败（非 PNG / JPEG / WebP / GIF，可能为 HTML 或伪装资源）",
          shortReason: "magic_mismatch",
        };
      }

      if (mimeType === "image/png") {
        const ihdr = inspectPngIhdr(buf);
        if (ihdr && (ihdr.bitDepth < 8 || ihdr.colorType === 3)) {
          return {
            ok: false,
            index,
            pageIndex,
            host: lastHost,
            status,
            bytes: buf.length,
            url: safeDisplayUrl,
            reason: `跳过低位或调色板索引 PNG（bitDepth=${ihdr.bitDepth}, colorType=${ihdr.colorType}），避免上游视觉接口报错`,
            shortReason: "low_bit_png",
          };
        }
      }

      return {
        ok: true,
        index,
        pageIndex,
        host: lastHost,
        status: status || 200,
        bytes: buf.length,
        image: {
          dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
          mimeType,
          size: buf.length,
          source: "browser_read_images",
          label: `网页图片 #${pageIndex} (${safeDisplayUrl})`,
        },
      };
    }

    return {
      ok: false,
      index,
      pageIndex,
      host: lastHost,
      status: lastStatus,
      bytes: 0,
      url: safeDisplayUrl,
      reason: "重定向次数超限",
      shortReason: "too_many_redirects",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = (err instanceof Error && err.name === "AbortError") || /abort|timeout/i.test(msg);
    return {
      ok: false,
      index,
      pageIndex,
      host: lastHost,
      status: lastStatus,
      bytes: 0,
      url: safeDisplayUrl,
      reason: isTimeout
        ? `下载超时（>${Math.round(opts.timeoutMs / 1000)}s）`
        : sanitizeLogText(msg, 120),
      shortReason: isTimeout ? "timeout" : "fetch_err",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 批量受控内存下载网页图片（SSRF/DNS 逐跳复检、单张 5MB、单批总字节 20MB、并发 3、魔数与低位 PNG 防护）
 * 全程在内存编码 dataUrl，绝不落盘、绝不写 SQLite、绝不混入 generatedImages。
 * @param {string[]} imageUrls
 * @param {{
 *   startIndex?: number,
 *   maxSingleBytes?: number,
 *   maxBatchBytes?: number,
 *   timeoutMs?: number,
 *   concurrency?: number,
 *   maxRedirects?: number,
 *   allowPrivateHosts?: boolean,
 *   dnsLookup?: (hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   fetchImpl?: typeof fetch,
 *   referer?: string
 * }} [opts]
 * @returns {Promise<{
 *   images: ButlerEphemeralImage[],
 *   skipped: Array<{ index: number, pageIndex: number, url: string, reason: string }>,
 *   statuses: Array<{ index: number, host: string, status: number, bytes: number, ok: boolean, reason: string }>,
 *   totalBytes: number
 * }>}
 */
export async function fetchControlledBrowserImages(imageUrls, opts = {}) {
  const list = Array.isArray(imageUrls) ? imageUrls : [];
  const startIndex =
    opts.startIndex !== undefined && Number.isFinite(Number(opts.startIndex))
      ? Math.max(1, Math.trunc(Number(opts.startIndex)))
      : 1;
  const maxSingleBytes = Math.max(
    1024,
    Math.min(BROWSER_IMAGE_MAX_SINGLE_BYTES, Math.trunc(Number(opts.maxSingleBytes) || BROWSER_IMAGE_MAX_SINGLE_BYTES))
  );
  const maxBatchBytes = Math.max(
    maxSingleBytes,
    Math.min(BROWSER_IMAGE_MAX_BATCH_BYTES, Math.trunc(Number(opts.maxBatchBytes) || BROWSER_IMAGE_MAX_BATCH_BYTES))
  );
  const timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(Number(opts.timeoutMs) || BROWSER_IMAGE_FETCH_TIMEOUT_MS)));
  const concurrency = Math.max(1, Math.min(5, Math.trunc(Number(opts.concurrency) || BROWSER_IMAGE_FETCH_CONCURRENCY)));
  const maxRedirects = Math.max(0, Math.min(10, Math.trunc(Number(opts.maxRedirects ?? BROWSER_IMAGE_MAX_REDIRECTS))));
  const allowPrivateHosts = opts.allowPrivateHosts === true;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  /** @type {Array<Awaited<ReturnType<typeof fetchSingleControlledBrowserImage>>>} */
  const rawResults = new Array(list.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < list.length) {
      const idx = cursor;
      cursor += 1;
      rawResults[idx] = await fetchSingleControlledBrowserImage(list[idx], idx, startIndex + idx, {
        maxSingleBytes,
        timeoutMs,
        maxRedirects,
        allowPrivateHosts,
        dnsLookup: opts.dnsLookup,
        fetchImpl,
        referer: opts.referer,
      });
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, list.length) }, () => worker())
  );

  /** @type {ButlerEphemeralImage[]} */
  const images = [];
  /** @type {Array<{ index: number, pageIndex: number, url: string, reason: string }>} */
  const skipped = [];
  /** @type {Array<{ index: number, host: string, status: number, bytes: number, ok: boolean, reason: string }>} */
  const statuses = [];
  let totalBytes = 0;

  for (let i = 0; i < rawResults.length; i += 1) {
    const item = rawResults[i];
    if (!item) continue;
    if (!item.ok) {
      skipped.push({
        index: item.index,
        pageIndex: item.pageIndex,
        url: item.url,
        reason: item.reason,
      });
      statuses.push({
        index: item.pageIndex,
        host: item.host,
        status: item.status,
        bytes: item.bytes,
        ok: false,
        reason: item.shortReason || "skip",
      });
      continue;
    }
    if (totalBytes + item.image.size > maxBatchBytes) {
      const reason = `超出单批总大小上限（${Math.round(maxBatchBytes / (1024 * 1024))}MB），已截断跳过`;
      skipped.push({
        index: item.index,
        pageIndex: item.pageIndex,
        url: sanitizeBrowserLogUrl(list[item.index]),
        reason,
      });
      statuses.push({
        index: item.pageIndex,
        host: item.host,
        status: item.status,
        bytes: item.bytes,
        ok: false,
        reason: "batch_cap",
      });
      continue;
    }
    totalBytes += item.image.size;
    images.push(item.image);
    statuses.push({
      index: item.pageIndex,
      host: item.host,
      status: item.status,
      bytes: item.bytes,
      ok: true,
      reason: "",
    });
  }

  return { images, skipped, statuses, totalBytes };
}

const ALLOWED_OUTPUT_EXTENSIONS = new Set([".txt", ".md", ".csv", ".json"]);

export const DEFAULT_ARCHIVE_MAX_SCAN_BYTES = 32 * 1024 * 1024;
export const MIN_ARCHIVE_MAX_SCAN_BYTES = 1024;
export const MAX_ARCHIVE_MAX_SCAN_BYTES = 512 * 1024 * 1024;
const ARCHIVE_MAX_OUTPUT_CHARS = 12000;
const LEGACY_PARSE_DOC_WARN_BYTES = 50 * 1024;
const LEGACY_PARSE_DOC_WARN_LINES = 500;
const MAX_SKIPPED_FILES_LIST = 50;

/**
 * 判断目录名是否属于 legacy-* 对话归档子目录（大小写不敏感）
 * @param {string} name
 * @returns {boolean}
 */
export function isLegacyArchiveSubDirName(name) {
  return /^legacy-/i.test(String(name || "").trim());
}

/**
 * 校验并规范化归档单次扫描字节上限（非法值回落默认 32 MiB）
 * @param {unknown} rawVal
 * @returns {number}
 */
export function resolveArchiveMaxScanBytesValue(rawVal) {
  if (typeof rawVal === "number" && Number.isFinite(rawVal) && Number.isInteger(rawVal)) {
    if (rawVal >= MIN_ARCHIVE_MAX_SCAN_BYTES && rawVal <= MAX_ARCHIVE_MAX_SCAN_BYTES) {
      return rawVal;
    }
  }
  return DEFAULT_ARCHIVE_MAX_SCAN_BYTES;
}

/**
 * 解析 search_archives 日期筛选边界（支持 YYYY-MM 或 YYYY-MM-DD，严格校验合法日历日期）
 * @param {unknown} rawVal
 * @param {boolean} isEnd
 * @returns {{ ok: true, value: string, ms: number } | { ok: true, value: '', ms: null } | { ok: false, error: string }}
 */
export function parseArchiveDateBound(rawVal, isEnd) {
  if (rawVal === undefined || rawVal === null) {
    return { ok: true, value: "", ms: null };
  }
  if (typeof rawVal !== "string") {
    return { ok: false, error: "日期参数必须为 YYYY-MM 或 YYYY-MM-DD 字符串" };
  }
  const s = rawVal.trim();
  if (!s) {
    return { ok: true, value: "", ms: null };
  }
  const m = s.match(/^(\d{4})-(\d{2})(?:-(\d{2}))?$/);
  if (!m) {
    return { ok: false, error: `非法日期格式 "${s}"，仅支持 YYYY-MM 或 YYYY-MM-DD` };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isInteger(year) || year < 1970 || year > 2100 || month < 1 || month > 12) {
    return { ok: false, error: `非法日期 "${s}"，年份/月份超出有效范围` };
  }
  let day;
  if (m[3] !== undefined) {
    day = Number(m[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      return { ok: false, error: `非法日历日期 "${s}"` };
    }
  } else {
    day = isEnd ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 1;
  }
  const ms = isEnd
    ? Date.UTC(year, month - 1, day, 23, 59, 59, 999)
    : Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  return { ok: true, value: s, ms };
}

/**
 * 解析归档小节元数据注释行：<!-- src:... session:... ts_start:... ts_end:... -->
 * @param {string} rawLine
 * @returns {{ raw: string, src: string, session: string, tsStart: string, tsEnd: string, tsStartMs: number | null, tsEndMs: number | null } | null}
 */
export function parseArchiveSectionMeta(rawLine) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed.startsWith("<!--") || !trimmed.endsWith("-->")) return null;
  if (!/(?:^|\s)(?:ts_start|src|session):/i.test(trimmed)) return null;
  const raw = trimmed.replace(/^<!--\s*|\s*-->$/g, "").trim();
  const srcMatch = raw.match(/(?:^|\s)src:(\S+)/i);
  const sessMatch = raw.match(/(?:^|\s)session:(\S+)/i);
  const startMatch = raw.match(/(?:^|\s)ts_start:(\S+)/i);
  const endMatch = raw.match(/(?:^|\s)ts_end:(\S+)/i);
  const tsStart = startMatch ? startMatch[1] : "";
  const tsEnd = endMatch ? endMatch[1] : "";
  const parseTsMs = (/** @type {string} */ str, /** @type {boolean} */ endOfRange) => {
    if (!str) return null;
    if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(str)) {
      const bound = parseArchiveDateBound(str, endOfRange);
      return bound.ok ? bound.ms : null;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : null;
  };
  let tsStartMs = parseTsMs(tsStart, false);
  let tsEndMs = parseTsMs(tsEnd, true);
  if (tsStartMs !== null && tsEndMs === null) tsEndMs = tsStartMs;
  if (tsEndMs !== null && tsStartMs === null) tsStartMs = tsEndMs;
  return {
    raw,
    src: srcMatch ? srcMatch[1] : "",
    session: sessMatch ? sessMatch[1] : "",
    tsStart,
    tsEnd,
    tsStartMs,
    tsEndMs,
  };
}

/**
 * 检查归档小节时间范围与 [fromMs, toMs] 是否存在交集
 * @param {{ tsStartMs: number | null, tsEndMs: number | null } | null} meta
 * @param {number | null} fromMs
 * @param {number | null} toMs
 * @returns {'match' | 'no_timestamp' | 'out_of_range'}
 */
function matchSectionDateRange(meta, fromMs, toMs) {
  if (fromMs === null && toMs === null) return "match";
  if (!meta || meta.tsStartMs === null || meta.tsEndMs === null) return "no_timestamp";
  if (fromMs !== null && meta.tsEndMs < fromMs) return "out_of_range";
  if (toMs !== null && meta.tsStartMs > toMs) return "out_of_range";
  return "match";
}

/**
 * 判断小节 session ID 是否匹配用户查询（支持完整 ID、8 位短前缀、剥离 session- 前缀）
 * @param {string} metaSession
 * @param {string} querySession
 * @returns {boolean}
 */
function matchesArchiveSessionId(metaSession, querySession) {
  const hay = String(metaSession || "").trim().toLowerCase();
  const needle = String(querySession || "").trim().toLowerCase();
  if (!hay || !needle) return false;
  if (hay === needle) return true;
  const hayStripped = hay.replace(/^session-/, "");
  const needleStripped = needle.replace(/^session-/, "");
  if (hayStripped === needleStripped) return true;
  if (needle.length >= 6 && hay.startsWith(needle)) return true;
  if (needleStripped.length >= 6 && hayStripped.startsWith(needleStripped)) return true;
  if (needle.startsWith("session-") && needleStripped.length >= 4 && hayStripped.startsWith(needleStripped)) {
    return true;
  }
  return false;
}

/**
 * 生成安全的 archives/... 相对展示路径
 * @param {string} filePath
 * @returns {string}
 */
function formatArchiveDisplayPath(filePath) {
  const normDisplay = filePath.replace(/\\/g, "/");
  const arcIdx = normDisplay.toLowerCase().lastIndexOf("/archives/");
  return arcIdx >= 0 ? normDisplay.slice(arcIdx + 1) : path.basename(filePath);
}

/**
 * 将候选行窗口先拼接再执行读时二次脱敏，并在不超过 maxChars 预算处按完整行边界收尾；支持超长单行按 charOffset 续读
 * @param {string[]} allLines
 * @param {number} startIdx
 * @param {number} endExclusive
 * @param {number} maxContentChars
 * @param {number} [charOffset]
 * @returns {{ content: string, endIdx: number, charTruncated: boolean, singleLineTruncated: boolean, nextCharOffset: number | null }}
 */
function buildRedactedBoundedLines(allLines, startIdx, endExclusive, maxContentChars, charOffset = 0) {
  const limit = Math.max(200, maxContentChars);
  const lastIdx = Math.min(endExclusive, allLines.length);
  const safeCharOffset = Math.max(0, Math.trunc(Number(charOffset) || 0));

  if (safeCharOffset > 0) {
    if (startIdx >= lastIdx) {
      return {
        content: "",
        endIdx: startIdx,
        charTruncated: false,
        singleLineTruncated: false,
        nextCharOffset: null,
      };
    }
    const fullLineRed = redactArchiveText(allLines[startIdx]).text;
    const chunk = fullLineRed.slice(safeCharOffset, safeCharOffset + limit);
    const moreInLine = safeCharOffset + limit < fullLineRed.length;
    return {
      content: chunk,
      endIdx: startIdx + 1,
      charTruncated: moreInLine,
      singleLineTruncated: moreInLine,
      nextCharOffset: moreInLine ? safeCharOffset + chunk.length : null,
    };
  }

  const rawJoined = allLines.slice(startIdx, lastIdx).join("\n");
  const fullRedacted = redactArchiveText(rawJoined).text;
  if (fullRedacted.length <= limit) {
    return {
      content: fullRedacted,
      endIdx: lastIdx,
      charTruncated: false,
      singleLineTruncated: false,
      nextCharOffset: null,
    };
  }
  // 逐行累加，确保跨行脱敏同时严格落在字符上限内
  const selected = [];
  let actualEnd = startIdx;
  for (let i = startIdx; i < lastIdx; i += 1) {
    const lineText = allLines[i];
    const nextRaw = selected.length === 0 ? lineText : `${selected.join("\n")}\n${lineText}`;
    const candidateRed = redactArchiveText(nextRaw).text;
    if (selected.length > 0 && candidateRed.length > limit) {
      break;
    }
    if (selected.length === 0 && candidateRed.length > limit) {
      return {
        content: candidateRed.slice(0, limit),
        endIdx: startIdx + 1,
        charTruncated: true,
        singleLineTruncated: true,
        nextCharOffset: limit,
      };
    }
    selected.push(lineText);
    actualEnd = i + 1;
    if (candidateRed.length >= limit) break;
  }
  return {
    content: redactArchiveText(selected.join("\n")).text,
    endIdx: actualEnd,
    charTruncated: actualEnd < lastIdx,
    singleLineTruncated: false,
    nextCharOffset: null,
  };
}

/**
 * @typedef {Object} ButlerToolTelemetryMeta
 * @property {'ok'|'empty'|'out_of_range'|'truncated'|'error'|'raw_markup_stripped'} status
 * @property {number} [hitCount]
 * @property {boolean} [scanTruncated]
 * @property {number} [skippedFileCount]
 * @property {string} [path]
 * @property {string} [subDir]
 * @property {number} [startLine]
 * @property {number} [maxLines]
 * @property {string} [sessionId]
 * @property {number} [offset]
 * @property {number} [queryLength]
 * @property {string} [dateFrom]
 * @property {string} [dateTo]
 */

/**
 * @typedef {Object} ButlerBrowserImageTranscribeResult
 * @property {boolean} ok
 * @property {string} text
 * @property {number} durationMs
 * @property {string} [error]
 * @property {boolean} [degraded]
 * @property {boolean} [timedOut]
 */

/**
 * @typedef {Object} ButlerToolContext
 * @property {import('../types.mjs').MediaAttachment[]} attachments
 * @property {string} outputDir
 * @property {string[]} allowedReadDirs
 * @property {(opts: {
 *   ephemeralImages: ButlerEphemeralImage[],
 *   rangeLabel: string,
 *   totalCount: number,
 *   signal?: AbortSignal,
 *   timeoutMs?: number
 * }) => Promise<ButlerBrowserImageTranscribeResult>} [transcribeBrowserImages]
 * @property {number} [visionTimeoutMs]
 * @property {{ openKey?: string, originPathname?: string, tabId?: string, title?: string }} [browserOpenState]
 */

/**
 * 仅限当轮推理临时使用的网页视觉图片（绝不落盘 SQLite，绝不混入 generatedImages 外发）
 * @typedef {Object} ButlerEphemeralImage
 * @property {string} [filePath]
 * @property {string} [dataUrl]
 * @property {string} mimeType
 * @property {number} size
 * @property {'browser_screenshot'|'browser_read_images'} source
 * @property {string} [label]
 */

/**
 * @typedef {Object} ButlerToolCallResult
 * @property {boolean} ok
 * @property {string} content
 * @property {import('../types.mjs').ButlerOutputFile} [outputFile]
 * @property {import('../types.mjs').ButlerGeneratedImage} [generatedImage]
 * @property {ButlerEphemeralImage[]} [ephemeralImages]
 * @property {{ filePath: string, mimeType: string, size: number, source: 'browser_screenshot' }} [screenshotMeta]
 * @property {boolean} [visionTranscribed]
 * @property {boolean} [riskControlBlocked]
 * @property {boolean} [skippedDuplicateOpen]
 * @property {{
 *   filePath: string,
 *   displayName: string,
 *   totalChars: number,
 *   isEpub: boolean,
 *   isBook?: boolean,
 *   bookId?: string,
 *   bookTitle?: string,
 *   bookChapterCount?: number
 * }} [parsedDocMeta]
 * @property {ButlerToolTelemetryMeta} [telemetryMeta]
 */

/**
 * 将外部 MCP 工具名规范化为合法 OpenAI tool function name
 * @param {string} serverName
 * @param {string} toolName
 * @returns {string}
 */
function formatMcpToolName(serverName, toolName) {
  const safeServer = String(serverName || "mcp").replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeTool = String(toolName || "tool").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `mcp_${safeServer}__${safeTool}`.slice(0, 64);
}

/**
 * 跨平台路径前缀包含校验（Windows 忽略盘符与目录大小写差异）
 * @param {string} targetPath
 * @param {string} baseDir
 * @returns {boolean}
 */
function isPathStrictlyInsideDir(targetPath, baseDir) {
  const cmpTarget = process.platform === "win32" ? targetPath.toLowerCase() : targetPath;
  const cmpBase = process.platform === "win32" ? baseDir.toLowerCase() : baseDir;
  return cmpTarget.startsWith(`${cmpBase}${path.sep}`);
}

/**
 * 判断原始路径字符串是否包含 `..` 路径穿越段或 NUL 字节
 * @param {string} rawPath
 * @returns {boolean}
 */
export function hasRelativeTraversalSegment(rawPath) {
  const s = String(rawPath || "");
  if (!s || s.includes("\0")) return true;
  return s.split(/[\\/]+/).some((seg) => seg === "..");
}

/**
 * 将合法相对路径（如 `shared/butler-read/archives/...`、`butler-read/archives/...`、`archives/...`、`workspace/...`）
 * 按目录段重叠规则归一化映射到白名单目录下的候选绝对路径。
 * 严守安全红线：若原始输入包含 `..` 或 `\0`，立即返回空字符串，不做归一化放行。
 *
 * @param {string} rawPath
 * @param {string[]} allowedReadDirs
 * @param {{ workspaceRoot?: string, projectRoot?: string }} [opts]
 * @returns {string}
 */
export function resolveRelativeCandidateAgainstWhitelist(rawPath, allowedReadDirs, opts = {}) {
  const clean = String(rawPath || "").trim();
  if (!clean || hasRelativeTraversalSegment(clean)) return "";
  if (path.isAbsolute(clean)) return path.resolve(clean);

  const normalizedRel = clean
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  if (!normalizedRel || hasRelativeTraversalSegment(normalizedRel)) return "";

  const wsRoot = opts.workspaceRoot ? path.resolve(opts.workspaceRoot) : "";
  const wsRootBase = wsRoot ? path.basename(wsRoot).toLowerCase() : "";
  const firstSlashIdx = normalizedRel.indexOf("/");
  if (firstSlashIdx > 0) {
    const firstSegLower = normalizedRel.slice(0, firstSlashIdx).toLowerCase();
    const subPath = normalizedRel.slice(firstSlashIdx + 1);
    if (subPath && (firstSegLower === "workspace" || (wsRootBase && firstSegLower === wsRootBase))) {
      if (wsRoot) {
        return path.resolve(wsRoot, subPath);
      }
      const matchedDir = allowedReadDirs.find((d) => {
        const b = path.basename(d).toLowerCase();
        return b === "workspace" || (wsRootBase && b === wsRootBase);
      });
      if (matchedDir) {
        return path.resolve(matchedDir, subPath);
      }
    }
  }

  const relSegments = normalizedRel.split("/").filter(Boolean);
  if (relSegments.length === 0) return "";

  // 1. 直接拼接白名单目录（如 archives/xxx.md 拼接到 /opt/xiangchu-agent/shared/butler-read）
  for (const dir of allowedReadDirs) {
    if (!dir) continue;
    const candidate = path.resolve(dir, normalizedRel);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // 2. 段重叠归一化匹配：处理 shared/butler-read/archives/... 或 butler-read/archives/... 等相对路径
  for (const dir of allowedReadDirs) {
    if (!dir) continue;
    const resolvedDir = path.resolve(dir);
    const dirSegments = resolvedDir
      .replace(/\\/g, "/")
      .split("/")
      .filter(Boolean);
    const maxOverlap = Math.min(dirSegments.length, relSegments.length - 1, 4);
    for (let k = maxOverlap; k >= 1; k -= 1) {
      let matched = true;
      for (let idx = 0; idx < k; idx += 1) {
        const dirSeg = dirSegments[dirSegments.length - k + idx].toLowerCase();
        const relSeg = relSegments[idx].toLowerCase();
        if (dirSeg !== relSeg) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      const subRel = relSegments.slice(k).join("/");
      const candidate = path.resolve(resolvedDir, subRel);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  // 3. 回落 projectRoot（最终仍必须经过 resolveWhitelistedReadPath 白名单与 realpath 校验）
  const fallbackRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
  return path.resolve(fallbackRoot, normalizedRel);
}

/**
 * 校验只读本地路径是否严格落在 allowedReadDirs 白名单目录内，且严禁命中 excludedDirs（如私有三件套目录）
 * 硬拒绝 `..` 路径穿越段、逃出白名单的软链接、cleared-backups/ 及受保护私密目录。
 * @param {string} targetPath
 * @param {string[]} allowedReadDirs
 * @param {string[]} [excludedDirs]
 * @returns {string | null}
 */
export function resolveWhitelistedReadPath(targetPath, allowedReadDirs, excludedDirs = []) {
  if (!targetPath || !Array.isArray(allowedReadDirs) || allowedReadDirs.length === 0) {
    return null;
  }
  const rawStr = String(targetPath);
  if (hasRelativeTraversalSegment(rawStr)) {
    return null;
  }
  const rawSegments = rawStr.split(/[\\/]+/).map((s) => s.toLowerCase());
  if (rawSegments.includes("cleared-backups")) {
    return null;
  }

  const normalizedTarget = path.resolve(rawStr);
  if (!fs.existsSync(normalizedTarget)) return null;

  let realTarget;
  try {
    realTarget = fs.realpathSync(normalizedTarget);
    if (!fs.statSync(realTarget).isFile()) return null;
  } catch {
    return null;
  }

  // 物理隔离红线：严禁 butler 读取清空留念隔离备份目录（cleared-backups）
  const targetSegments = realTarget.split(/[\\/]+/).map((s) => s.toLowerCase());
  if (targetSegments.includes("cleared-backups")) {
    return null;
  }

  // 硬排除私有目录（即使运维误将父目录或私有目录本身配进 allowedReadDirs 也必须拦截）
  for (const exDir of excludedDirs) {
    if (!exDir) continue;
    try {
      const resolvedEx = fs.existsSync(path.resolve(exDir))
        ? fs.realpathSync(path.resolve(exDir))
        : path.resolve(exDir);
      const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
      const cmpEx = process.platform === "win32" ? resolvedEx.toLowerCase() : resolvedEx;
      if (cmpTarget === cmpEx || cmpTarget.startsWith(`${cmpEx}${path.sep}`)) {
        return null;
      }
    } catch {
      const resolvedEx = path.resolve(exDir);
      const cmpTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
      const cmpEx = process.platform === "win32" ? resolvedEx.toLowerCase() : resolvedEx;
      if (cmpTarget === cmpEx || cmpTarget.startsWith(`${cmpEx}${path.sep}`)) {
        return null;
      }
    }
  }

  for (const dir of allowedReadDirs) {
    if (!dir) continue;
    try {
      const realDir = fs.realpathSync(path.resolve(dir));
      if (isPathStrictlyInsideDir(realTarget, realDir)) {
        return realTarget;
      }
    } catch {
      // ignore missing whitelist dir
    }
  }
  return null;
}

/**
 * 递归安全列举白名单目录下的可读文件（默认递归遍历 archives/ 等子目录），
 * 严禁跟随逃逸出白名单的软链接、严禁进入 cleared-backups/ 或 excludedDirs。
 * @param {string[]} allowedReadDirs
 * @param {string[]} [excludedDirs]
 * @param {{ subDir?: string, maxFiles?: number, maxDepth?: number, onTruncated?: () => void }} [opts]
 * @returns {string[]}
 */
export function listWhitelistedFilesRecursive(allowedReadDirs, excludedDirs = [], opts = {}) {
  const maxFiles = Math.max(1, Math.min(2000, Math.trunc(Number(opts.maxFiles) || 200)));
  const maxDepth = Math.max(1, Math.min(12, Math.trunc(Number(opts.maxDepth) || 8)));
  const rawSubDir = typeof opts.subDir === "string" ? opts.subDir.trim() : "";
  if (rawSubDir && hasRelativeTraversalSegment(rawSubDir)) {
    return [];
  }
  const normSubDir = rawSubDir
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();

  /** @type {string[]} */
  const realExcluded = [];
  for (const exDir of excludedDirs) {
    if (!exDir) continue;
    try {
      const absEx = path.resolve(exDir);
      realExcluded.push(fs.existsSync(absEx) ? fs.realpathSync(absEx) : absEx);
    } catch {
      realExcluded.push(path.resolve(exDir));
    }
  }

  const isExcluded = (/** @type {string} */ candidatePath) => {
    const segs = candidatePath.split(/[\\/]+/).map((s) => s.toLowerCase());
    if (segs.includes("cleared-backups")) return true;
    const cmpCand = process.platform === "win32" ? candidatePath.toLowerCase() : candidatePath;
    for (const ex of realExcluded) {
      const cmpEx = process.platform === "win32" ? ex.toLowerCase() : ex;
      if (cmpCand === cmpEx || cmpCand.startsWith(`${cmpEx}${path.sep}`)) {
        return true;
      }
    }
    return false;
  };

  /** @type {string[]} */
  const found = [];
  /** @type {Set<string>} */
  const seenFiles = new Set();
  /** @type {Set<string>} */
  const seenDirs = new Set();

  /**
   * @param {string} curDir
   * @param {string} rootReal
   * @param {number} depth
   */
  const walk = (curDir, rootReal, depth) => {
    if (depth > maxDepth) return;
    if (found.length >= maxFiles) {
      opts.onTruncated?.();
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      if (entry.name.toLowerCase() === "cleared-backups") continue;
      if (found.length >= maxFiles) {
        opts.onTruncated?.();
        return;
      }

      const full = path.join(curDir, entry.name);
      if (isExcluded(full)) continue;

      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }

      if (isExcluded(realFull)) continue;
      if (!isPathStrictlyInsideDir(realFull, rootReal)) continue;

      if (stat.isDirectory()) {
        const dirKey = process.platform === "win32" ? realFull.toLowerCase() : realFull;
        if (seenDirs.has(dirKey)) continue;
        seenDirs.add(dirKey);
        walk(realFull, rootReal, depth + 1);
      } else if (stat.isFile()) {
        const fileKey = process.platform === "win32" ? realFull.toLowerCase() : realFull;
        if (seenFiles.has(fileKey)) continue;
        seenFiles.add(fileKey);
        found.push(realFull);
      }
    }
  };

  for (const dir of allowedReadDirs) {
    if (!dir || found.length >= maxFiles) continue;
    let realRoot;
    try {
      const absDir = path.resolve(dir);
      if (!fs.existsSync(absDir)) continue;
      realRoot = fs.realpathSync(absDir);
      if (!fs.statSync(realRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    if (isExcluded(realRoot)) continue;

    let startDir = realRoot;
    if (normSubDir) {
      const candidateSub = resolveRelativeCandidateAgainstWhitelist(normSubDir, [realRoot], {
        projectRoot: realRoot,
      });
      if (
        !candidateSub ||
        !fs.existsSync(candidateSub) ||
        isExcluded(candidateSub)
      ) {
        continue;
      }
      try {
        const realSub = fs.realpathSync(candidateSub);
        if (
          !fs.statSync(realSub).isDirectory() ||
          isExcluded(realSub) ||
          (realSub !== realRoot && !isPathStrictlyInsideDir(realSub, realRoot))
        ) {
          continue;
        }
        startDir = realSub;
      } catch {
        continue;
      }
    }

    const startKey = process.platform === "win32" ? startDir.toLowerCase() : startDir;
    if (seenDirs.has(startKey)) continue;
    seenDirs.add(startKey);
    walk(startDir, realRoot, 0);
  }

  found.sort((a, b) => a.localeCompare(b));
  return found.slice(0, maxFiles);
}

/**
 * 原生轻量 Stdio MCP 客户端（零外部 SDK 依赖，基于 JSON-RPC 2.0 newline-delimited 协议）
 */
class StdioMcpConnection {
  /**
   * @param {import('../types.mjs').McpServerConfig} cfg
   * @param {Pick<Console, 'warn'>} logger
   */
  constructor(cfg, logger) {
    this.cfg = cfg;
    this.logger = logger;
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
    this.proc = null;
    this.nextId = 1;
    this.initialized = false;
    this.buffer = "";
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pending = new Map();
  }

  async ensureConnected() {
    if (this.proc && !this.proc.killed && this.initialized) {
      return;
    }
    if (!this.cfg.command) {
      throw new Error(`MCP stdio server "${this.cfg.name}" missing command`);
    }

    this.close();
    const proc = spawn(this.cfg.command, this.cfg.args || [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(this.cfg.env || {}) },
      windowsHide: true,
    });
    this.proc = proc;
    this.buffer = "";

    proc.stdout.on("data", (chunk) => {
      this.buffer += Buffer.from(chunk).toString("utf8");
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const msg = JSON.parse(trimmed);
          if (typeof msg.id === "number" && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (entry) {
              clearTimeout(entry.timer);
              if (msg.error) {
                entry.reject(
                  new Error(msg.error.message || JSON.stringify(msg.error))
                );
              } else {
                entry.resolve(msg.result);
              }
            }
          }
        } catch {
          // ignore non-JSON log lines on stdout
        }
      }
    });

    proc.on("exit", () => {
      this._rejectAllPending(new Error(`MCP stdio server "${this.cfg.name}" exited`));
      this.proc = null;
      this.initialized = false;
    });

    proc.on("error", (err) => {
      this._rejectAllPending(err);
      this.proc = null;
      this.initialized = false;
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "xiangchu-butler", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});
    this.initialized = true;
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   */
  notify(method, params) {
    if (!this.proc || this.proc.killed) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.proc.stdin.write(`${payload}\n`);
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<any>}
   */
  request(method, params) {
    if (!this.proc || this.proc.killed) {
      return Promise.reject(new Error(`MCP stdio server "${this.cfg.name}" not running`));
    }
    const id = this.nextId++;
    const timeoutMs = this.cfg.timeoutMs ?? 15_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP stdio "${this.cfg.name}" ${method} timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      this.proc?.stdin.write(`${payload}\n`);
    });
  }

  /**
   * @param {Error} err
   */
  _rejectAllPending(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  close() {
    this._rejectAllPending(new Error("MCP stdio connection closed"));
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
    }
    this.proc = null;
    this.initialized = false;
  }
}

/**
 * 原生轻量 MCP 总线（零重型外部 SDK 依赖）：
 * - 内置安全只读文档解析器（.txt/.md/.pdf/.epub/.json/.csv）与受控输出文件写入工具；
 * - 按配置白名单挂载本地 stdio / HTTP MCP 工具；
 * - 严禁向主聊暴露，仅供无状态隔离后台查阅执行器 ButlerRunner 调用。
 */
export class LightweightMcpBus {
  /**
   * @param {{
   *   getButlerConfig: () => import('../types.mjs').ButlerConfig | undefined,
   *   getImageGenConfig?: () => import('../types.mjs').ImageGenModelConfig | undefined,
   *   getStickersDir?: () => string,
   *   bookLibrary?: import('../core/book-library.mjs').BookLibrary | null,
   *   memoryClient?: import('../core/memory-client.mjs').ReadOnlyMemoryClient | null,
   *   store?: import('../core/session-store.mjs').SessionStore | null,
   *   privateWorkspace?: import('../core/private-workspace.mjs').PrivateWorkspace | null,
   *   cdpBrowser?: import('./cdp-browser.mjs').CdpBrowserClient | null,
   *   ncmClient?: import('./ncm-client.mjs').NcmPlaylistClient | null,
   *   projectRoot?: string,
   *   fetchImpl?: typeof fetch,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.getButlerConfig = opts.getButlerConfig;
    this.getImageGenConfig = opts.getImageGenConfig ?? (() => undefined);
    this.getStickersDir = opts.getStickersDir ?? (() => path.resolve(this.projectRoot, "config/stickers"));
    this.bookLibrary = opts.bookLibrary ?? null;
    this.memoryClient = opts.memoryClient ?? null;
    this.store = opts.store ?? null;
    this.privateWorkspace = opts.privateWorkspace ?? null;
    this.cdpBrowser = opts.cdpBrowser ?? null;
    this.ncmClient = opts.ncmClient ?? null;
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.logger = opts.logger ?? console;

    /** @type {Map<string, StdioMcpConnection>} */
    this._stdioConns = new Map();
    /** @type {Map<string, { server: import('../types.mjs').McpServerConfig, remoteName: string }>} */
    this._mcpToolRoutes = new Map();
  }

  /**
   * 解析飞书/入站文件持久化白名单 inbox 目录（自动确保目录存在）
   * @returns {string}
   */
  getInboxDir() {
    const cfg = this.getButlerConfig();
    const raw = cfg?.inboxDir || "./data/inbox";
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(this.projectRoot, raw);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    return resolved;
  }

  /**
   * 解析受控生成图片目录（绝不指向 config/stickers）
   * @returns {string}
   */
  getGeneratedImagesDir() {
    const igCfg = this.getImageGenConfig?.();
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const resolved = resolveGeneratedImagesDir(igCfg, this.projectRoot, stickersDir);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    return resolved;
  }

  /**
   * 解析进站参考图受控暂存目录（绝不指向 config/stickers）
   * @returns {string}
   */
  getInboundImageRefsDir() {
    const igCfg = this.getImageGenConfig?.();
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    return resolveInboundImageRefsDir(igCfg, this.projectRoot, stickersDir);
  }

  /**
   * 解析生图留痕只追加 JSONL 账本路径
   * @returns {string}
   */
  getImageGenLedgerPath() {
    const igCfg = this.getImageGenConfig?.();
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    return resolveImageGenLedgerPath(igCfg, this.projectRoot, stickersDir);
  }

  /**
   * 解析受控工作区目录（workspace-io，用于进站压缩包、解压工作区与打包产物）
   * @returns {string}
   */
  getWorkspaceIoDir() {
    const dirs = resolveWorkspaceIoDirs(this.projectRoot);
    return dirs.rootDir;
  }

  /**
   * 解析受控输出目录（自动确保目录存在）
   * @returns {string}
   */
  getOutputDir() {
    const cfg = this.getButlerConfig();
    const raw = cfg?.outputDir || "./data/butler-out";
    const resolved = path.isAbsolute(raw) ? raw : path.resolve(this.projectRoot, raw);
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    return resolved;
  }

  /**
   * 解析白名单只读目录列表（自动合并配置 allowedReadDirs、飞书入站 inboxDir 与 workspace 普通目录，
   * 私密子目录由 resolveWhitelistedReadPath 的 excludedDirs 严格硬排除）
   * @returns {string[]}
   */
  getAllowedReadDirs() {
    const cfg = this.getButlerConfig();
    /** @type {string[]} */
    const dirs = [];
    if (Array.isArray(cfg?.allowedReadDirs)) {
      for (const d of cfg.allowedReadDirs) {
        if (typeof d === "string" && d.trim()) {
          dirs.push(path.isAbsolute(d) ? path.resolve(d) : path.resolve(this.projectRoot, d));
        }
      }
    }
    // 自动纳入入站 inbox 目录，使飞书发来的文档可直接被查阅
    const inboxRaw = cfg?.inboxDir || "./data/inbox";
    const inboxResolved = path.isAbsolute(inboxRaw)
      ? path.resolve(inboxRaw)
      : path.resolve(this.projectRoot, inboxRaw);
    dirs.push(inboxResolved);

    // 放开 workspace 下除私密子目录（本子/剪贴本/日记/此刻）外的其余普通子目录
    if (this.privateWorkspace && typeof this.privateWorkspace.getAllowedReadDirs === "function") {
      for (const wsDir of this.privateWorkspace.getAllowedReadDirs()) {
        if (wsDir) dirs.push(path.resolve(wsDir));
      }
    }
    return Array.from(new Set(dirs));
  }

  /**
   * 将相对路径（含 `shared/butler-read/...`、`butler-read/...`、`archives/...`、`workspace/...` 或 inbox 相对文件名）映射为候选绝对路径
   * @param {string} rawPath
   * @param {string[]} allowedReadDirs
   * @returns {string}
   */
  _resolveCandidateReadPath(rawPath, allowedReadDirs) {
    const wsRoot =
      this.privateWorkspace && typeof this.privateWorkspace.getWorkspaceRootDir === "function"
        ? this.privateWorkspace.getWorkspaceRootDir()
        : "";
    return resolveRelativeCandidateAgainstWhitelist(rawPath, allowedReadDirs, {
      workspaceRoot: wsRoot,
      projectRoot: this.projectRoot,
    });
  }

  /**
   * 发送 HTTP JSON-RPC 2.0 MCP 请求
   * @param {import('../types.mjs').McpServerConfig} server
   * @param {string} method
   * @param {Record<string, unknown>} params
   * @returns {Promise<any>}
   */
  async _httpMcpRequest(server, method, params) {
    if (!server.url) {
      throw new Error(`MCP http server "${server.name}" missing url`);
    }
    const timeoutMs = server.timeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(server.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(server.headers || {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: crypto.randomUUID(),
          method,
          params,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`MCP http "${server.name}" HTTP ${res.status}: ${text.slice(0, 160)}`);
      }
      const data = /** @type {any} */ (await res.json());
      if (data.error) {
        throw new Error(data.error.message || JSON.stringify(data.error));
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 获取指定 stdio MCP 服务器的连接（按需懒启动）
   * @param {import('../types.mjs').McpServerConfig} server
   * @returns {Promise<StdioMcpConnection>}
   */
  async _getStdioConn(server) {
    let conn = this._stdioConns.get(server.name);
    if (!conn) {
      conn = new StdioMcpConnection(server, this.logger);
      this._stdioConns.set(server.name, conn);
    }
    await conn.ensureConnected();
    return conn;
  }

  /**
   * 列出当前后台查阅可用的全部工具（内置安全只读解析器 + 受控输出写文件 + 白名单 MCP 工具）
   * @param {ButlerToolContext} context
   * @returns {Promise<import('../types.mjs').LlmToolDefinition[]>}
   */
  async listTools(context) {
    /** @type {import('../types.mjs').LlmToolDefinition[]} */
    const tools = [
      {
        type: "function",
        function: {
          name: "parse_document",
          description:
            "安全只读解析用户上传的文档（支持 .txt / .md / .pdf / .epub / .json / .csv）或白名单目录内的文件，提取纯文本内容。offset 为字符偏移而非行号；archives/legacy-* 大文件请改用 search_archives 或 read_archive_range。",
          parameters: {
            type: "object",
            properties: {
              attachmentId: {
                type: "string",
                description: "用户当前轮上传的附件 ID 或文件名",
              },
              path: {
                type: "string",
                description: "可选，白名单只读目录内的文件路径",
              },
              maxChars: {
                type: "number",
                description: "可选，最大返回字符数（默认 16000，上限 20000；可完整一次读完 8–15 KB 存档）",
              },
              offset: {
                type: "number",
                description:
                  "可选，分段续读起始字符偏移量（默认 0；本参数是字符偏移而非行号，展开 archives/legacy-* 大文件行号请改用 read_archive_range）",
              },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "write_output_file",
          description:
            "当用户需要可下载的结果文档（如摘要、笔记、表格）时，在受控输出目录中生成文件（仅支持 .txt/.md/.csv/.json）。",
          parameters: {
            type: "object",
            properties: {
              fileName: {
                type: "string",
                description: "文件名（含扩展名，如 summary.md 或 report.csv，严禁包含路径分隔符）",
              },
              content: {
                type: "string",
                description: "要写入的文件正文内容",
              },
            },
            required: ["fileName", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "generate_image",
          description:
            "按用户明确要求纯文生图：调用已配置的生图模型从文字描述生成图片并落盘至受控目录供随回复发出（与表情包无关；仅在用户明确要求画图且无需参考图时调用，未启用或失败时如实告知）。",
          parameters: {
            type: "object",
            properties: {
              prompt: {
                type: "string",
                description: "清晰具体的画面描述提示词（支持中英文）",
              },
              size: {
                type: "string",
                description: "可选，图片尺寸（如 auto / 1024x1024 / 1536x1024，留空使用配置默认尺寸）",
              },
              quality: {
                type: "string",
                enum: ["auto", "low", "medium", "high"],
                description: "可选，图片质量（auto / low / medium / high，留空使用配置默认质量）",
              },
            },
            required: ["prompt"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "edit_image",
          description:
            "多图融合 / 图生图 / 基于参考图改图：调用 /v1/images/edits，传入 1~10 张受控参考图（用户进站暂存图 refId/fileName、workspace-io/unpacked/ 解压图或近期生成图 fileName）与改图描述。若缺少参考图或找不到指定参考图，直接如实返回缺图原因，严禁退回纯文生图。",
          parameters: {
            type: "object",
            properties: {
              prompt: {
                type: "string",
                description: "清晰的改图、换装、融合或微调描述提示词（支持中英文）",
              },
              references: {
                type: "array",
                items: { type: "string" },
                description: "必填，1~10 张参考图的 refId、fileName 或解压工作区相对路径列表（来自可用参考图或解压清单）",
              },
              mask: {
                type: "string",
                description: "可选，受控目录内的局部编辑蒙版图 refId 或 fileName",
              },
              size: {
                type: "string",
                description: "可选，图片尺寸（如 auto / 1024x1024 / 1536x1024，留空使用配置默认尺寸）",
              },
              quality: {
                type: "string",
                enum: ["auto", "low", "medium", "high"],
                description: "可选，图片质量（auto / low / medium / high，留空使用配置默认质量）",
              },
            },
            required: ["prompt", "references"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "unpack_archive",
          description:
            "受控解压用户上传或白名单只读目录内的 .zip / .tar.gz / .tgz 压缩包到隔离工作区 workspace-io/unpacked/<taskId>/，返回解压目录 ID 与文件清单（内置防压缩炸弹、路径穿越与符号链接拦截）。解压后的图片可直接传入 edit_image.references 作为参考图。",
          parameters: {
            type: "object",
            properties: {
              archiveRef: {
                type: "string",
                description: "必填，进站压缩包的 archiveId / 文件名，或白名单只读目录内的相对路径",
              },
            },
            required: ["archiveRef"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "pack_files",
          description:
            "将受控目录内的非私密文件或子目录（如生成图 generated-images/、进站参考图、解压工作区、butler-out 或白名单只读资料）打包为 .zip（默认）或 .tar.gz，落盘至 workspace-io/packed/ 并随回复发给对方下载（严禁打包本子/剪贴本/日记/此刻/表情包/.env/token/数据库）。",
          parameters: {
            type: "object",
            properties: {
              sources: {
                type: "array",
                items: { type: "string" },
                description: "必填，待打包的受控文件名、ID 或相对路径数组",
              },
              archiveName: {
                type: "string",
                description: "可选，输出压缩包名（仅文件名，严禁路径分隔符，默认自动命名）",
              },
              format: {
                type: "string",
                enum: ["zip", "tar.gz"],
                description: '可选，打包格式（"zip" 默认或 "tar.gz"）',
              },
            },
            required: ["sources"],
          },
        },
      },
    ];

    if (context.allowedReadDirs.length > 0) {
      tools.push({
        type: "function",
        function: {
          name: "list_whitelist_files",
          description: "递归列出白名单只读目录（含 archives/ 等子目录）中可供查询的本地资料文件。",
          parameters: {
            type: "object",
            properties: {
              subDir: {
                type: "string",
                description: "可选，仅列指定子目录（如 archives 或 shared/butler-read/archives）",
              },
              limit: {
                type: "number",
                description: "可选，最大返回文件数（默认 100，上限 200）",
              },
              offset: {
                type: "number",
                description: "可选，分页起始偏移量（默认 0）",
              },
            },
          },
        },
      });
      tools.push({
        type: "function",
        function: {
          name: "search_archives",
          description:
            "只读检索 archives/ 冷原文归档（如早期 Honcho / DSH 历史对话原文）。按连续字面子串匹配（忽略大小写，不做分词或语义联想）；搜不到时可改用更短核心词（如「名字」而非「取名」）。支持 dateFrom / dateTo（YYYY-MM 或 YYYY-MM-DD）按小节时间戳筛选；每条命中强制附带所属小节来源与时间戳头，并在返回前再次执行脱敏清洗。若返回 scanTruncated=true 请缩小范围或改用 read_archive_range。",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "要检索的连续字面关键词或短核心词（忽略大小写，不做分词或语义联想）",
              },
              subDir: {
                type: "string",
                description: "可选，限定 archives/ 下的子目录（如 legacy-honcho、legacy-dsh）",
              },
              dateFrom: {
                type: "string",
                description: "可选，起始日期过滤（格式 YYYY-MM 或 YYYY-MM-DD，基于小节 ts_start/ts_end）",
              },
              dateTo: {
                type: "string",
                description: "可选，结束日期过滤（格式 YYYY-MM 或 YYYY-MM-DD，基于小节 ts_start/ts_end）",
              },
              limit: {
                type: "number",
                description: "可选，最大返回命中条数（默认 20，上限 50）",
              },
              contextLines: {
                type: "number",
                description: "可选，命中行前后附带的上下文行数（默认 1，上限 3）",
              },
            },
            required: ["query"],
          },
        },
      });
      tools.push({
        type: "function",
        function: {
          name: "read_archive_range",
          description:
            "只读精准跳读 archives/ 冷原文归档（尤其适合 legacy-dsh / legacy-honcho 大文件）。支持两种模式：(1) 按行号跳读（path + startLine + maxLines，默认 80 行上限 200 行）；(2) 按会话 ID 或 8 位短前缀分页读取（sessionId + 可选 path / offset 行偏移 / maxLines）。自动回溯并附上小节来源/时间头，且在返回前执行二次脱敏。",
          parameters: {
            type: "object",
            properties: {
              path: {
                type: "string",
                description: "archives/ 内的 .md/.txt 文件路径（按行号跳读必填；按 sessionId 读取可选）",
              },
              startLine: {
                type: "number",
                description: "可选，按行号跳读起始行号（1 起，默认 1）",
              },
              maxLines: {
                type: "number",
                description: "可选，单次返回最大行数（默认 80，上限 200，同时受输出字符上限保护）",
              },
              sessionId: {
                type: "string",
                description: "可选，按会话 ID 或 8 位短前缀（如 a1b2c3d4 或完整 session-...）定位并分页读取",
              },
              offset: {
                type: "number",
                description: "可选，sessionId 模式下的行偏移量（0 起，默认 0）",
              },
            },
          },
        },
      });
    }

    if (this.bookLibrary) {
      tools.push(
        {
          type: "function",
          function: {
            name: "list_books",
            description:
              "只读列举本地原生书库中的电子书及当前「章 + 段」书签进度（支持已上传与 externalDir 挂载书籍）。",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        },
        {
          type: "function",
          function: {
            name: "list_book_chapters",
            description:
              "只读查看书库中指定书籍的章节目录（chapterIndex、title、段数、字数）及当前书签位置，便于先看准目录再用 read_book_passage 精准跳章。",
            parameters: {
              type: "object",
              properties: {
                book: {
                  type: "string",
                  description: "可选，书名或书籍 ID（留空则查看最近一本）",
                },
                limit: {
                  type: "number",
                  description: "可选，返回章数上限（默认 100，最大 200）",
                },
                offset: {
                  type: "number",
                  description: "可选，起始章节偏移量（默认 0）",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "read_book_passage",
            description:
              "安全只读读书工具：默认从当前「章 + 段」书签顺序往后读，也支持按 chapterIndex / paragraphIndex / chapterTitle 跳章定位或 resetBookmark 重置回 (0, 0)；将完整自然段合并为 1~3 条充实段落（每条约 120~260 字，严禁切分成两三句的碎句，单次念书语音不超过 3 条）、附带推荐 [voice: 温柔/轻声] 提示并按需更新书签。",
            parameters: {
              type: "object",
              properties: {
                book: {
                  type: "string",
                  description: "可选，书名或书籍 ID（留空则续读最近一本）",
                },
                paragraphs: {
                  type: "number",
                  description: "可选，读取段落数（默认 2）",
                },
                advanceBookmark: {
                  type: "boolean",
                  description: "可选，是否自动推进/更新书签（默认 true）",
                },
                chapterIndex: {
                  type: "number",
                  description: "可选，0 起整数，直接跳转到指定章节（建议先用 list_book_chapters 看目录）",
                },
                paragraphIndex: {
                  type: "number",
                  description: "可选，0 起整数（默认 0），仅在指定 chapterIndex 或 chapterTitle 时生效",
                },
                chapterTitle: {
                  type: "string",
                  description: "可选，按章节标题子串匹配跳转（命中多章时取首个并注明）",
                },
                resetBookmark: {
                  type: "boolean",
                  description: "可选，为 true 时等同跳回 (0, 0) 从头开始读",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "import_inbox_book",
            description:
              "将白名单 inboxDir 中已有的 .epub 或 .txt 电子书经路径白名单校验与 SHA-256 哈希去重后收入应用书架。",
            parameters: {
              type: "object",
              properties: {
                fileName: {
                  type: "string",
                  description: "inboxDir 内的文件名（如 example-book.epub 或 sample-notes.txt）",
                },
                path: {
                  type: "string",
                  description: "可选，inboxDir 内文件的完整或相对路径（必须严格位于 inboxDir 白名单内）",
                },
                title: {
                  type: "string",
                  description: "可选，自定义书名",
                },
              },
            },
          },
        }
      );
    }

    if (this.cdpBrowser && this.cdpBrowser.isEnabled()) {
      tools.push(
        {
          type: "function",
          function: {
            name: "browser_status",
            description:
              "只读查看宿主机 CDP 浏览器连通状态、版本及当前打开的标签页列表。",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_open",
            description:
              "只读打开或导航至公开 http/https 网页（支持可选新标签；严禁访问内网或非 HTTP 协议，严禁在 URL 中夹带对话历史）。",
            parameters: {
              type: "object",
              properties: {
                url: {
                  type: "string",
                  description: "要打开的干净 http:// 或 https:// 网址",
                },
                newTab: {
                  type: "boolean",
                  description: "可选，是否在新标签页打开（默认 false）",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定要导航的标签页 ID",
                },
              },
              required: ["url"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_snapshot",
            description:
              "提取当前网页干净正文主文本（自动剔除脚本、导航与评论区噪声并截断）、可见链接精简列表（保留完整查询串供 browser_open 使用）及短期可交互元素引用清单 [ref=eN]。",
            parameters: {
              type: "object",
              properties: {
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
                maxChars: {
                  type: "number",
                  description: "可选，最大返回正文字符数（默认 6000）",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_navigate",
            description:
              "仅限只读导航动作：scroll（up/down/top/bottom）、back、forward、reload、switch_tab、close_tab；严禁任何点击或表单输入。",
            parameters: {
              type: "object",
              properties: {
                action: {
                  type: "string",
                  enum: ["scroll", "back", "forward", "reload", "switch_tab", "close_tab"],
                  description: "只读导航动作类型",
                },
                direction: {
                  type: "string",
                  enum: ["up", "down", "top", "bottom"],
                  description: "当 action=scroll 时的滚动方向（默认 down）",
                },
                tabId: {
                  type: "string",
                  description: "可选，目标标签页 ID（switch_tab 必填）",
                },
              },
              required: ["action"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_screenshot",
            description:
              "可选截取当前网页保存为临时 PNG 图片并在紧接着的下一轮推理中临时供视觉查看（严禁落盘入库或当成出站图片外发）。",
            parameters: {
              type: "object",
              properties: {
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_read_images",
            description:
              "只读提取并受控加载当前网页正文/轮播容器内的内容图片（单页最多 9 张，支持 startIndex + limit 分批续读，适配小红书/论坛九宫格图文帖），仅在下一轮推理中临时供视觉识别提炼文字要点（不写数据库、不外发）。",
            parameters: {
              type: "object",
              properties: {
                startIndex: {
                  type: "number",
                  description: "可选，起始图片序号（1-based 整数，默认 1，上限 9；多图帖续读时如第二批传 5）",
                },
                limit: {
                  type: "number",
                  description: "可选，本次最多读取的图片张数（1..9，默认 9；多图帖建议每批 3–4 张）",
                },
                maxImages: {
                  type: "number",
                  description: "可选，同 limit（向后兼容别名，1..9）",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_click",
            description:
              "受控点击网页可见元素（需 runtime.json 开启 browser.allowInteract=true；优先传 browser_snapshot 返回的 ref，如 e1，也可传 selector 或 text）。",
            parameters: {
              type: "object",
              properties: {
                ref: {
                  type: "string",
                  description: "优先使用：browser_snapshot 返回的短期元素引用（如 e1）",
                },
                selector: {
                  type: "string",
                  description: "可选，CSS 选择器",
                },
                text: {
                  type: "string",
                  description: "可选，可见元素的文本片段",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_type",
            description:
              "受控向普通搜索框/文本框输入内容（需 browser.allowInteract=true；硬拒绝 input[type=password] 密码框；支持中文与 Vue/React 受控输入，可选 submit=true 回车提交）。",
            parameters: {
              type: "object",
              properties: {
                ref: {
                  type: "string",
                  description: "优先使用：browser_snapshot 返回的短期元素引用（如 e2）",
                },
                selector: {
                  type: "string",
                  description: "可选，CSS 选择器",
                },
                text: {
                  type: "string",
                  description: "要输入的文本内容（严禁填入私聊原话或可识别用户的个人细节）",
                },
                clear: {
                  type: "boolean",
                  description: "可选，输入前是否清空原值（默认 true）",
                },
                submit: {
                  type: "boolean",
                  description: "可选，输入后是否紧接派发 Enter 回车提交（默认 false）",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
              required: ["text"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_press",
            description:
              "受控向当前焦点派发白名单按键（需 browser.allowInteract=true；仅支持 Enter / Escape / Tab / Backspace / ArrowDown / ArrowUp / PageDown / PageUp）。",
            parameters: {
              type: "object",
              properties: {
                key: {
                  type: "string",
                  enum: ["Enter", "Escape", "Tab", "Backspace", "ArrowDown", "ArrowUp", "PageDown", "PageUp"],
                  description: "白名单按键名",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
              required: ["key"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "browser_scroll",
            description:
              "受控滚轮滚动页面以加载无限滚动列表（需 browser.allowInteract=true；repeat 自动受 maxScrollRepeats 上限约束，返回滚动前后 scrollY/scrollHeight 变化与是否疑似到底）。",
            parameters: {
              type: "object",
              properties: {
                direction: {
                  type: "string",
                  enum: ["down", "up"],
                  description: "滚动方向（默认 down）",
                },
                deltaY: {
                  type: "number",
                  description: "可选，单次滚轮步长（像素，默认 800）",
                },
                repeat: {
                  type: "number",
                  description: "可选，连续滚动次数（默认 1，上限受 browser.maxScrollRepeats 约束）",
                },
                waitMs: {
                  type: "number",
                  description: "可选，每次滚动后基础等待毫秒数（默认 1200，附随机抖动）",
                },
                tabId: {
                  type: "string",
                  description: "可选，指定标签页 ID",
                },
              },
            },
          },
        }
      );
    }

    if (this.memoryClient) {
      tools.push(
        {
          type: "function",
          function: {
            name: "recall_memory",
            description:
              "只读检索长期记忆库（xiangchu-mem），按关键词召回相关历史记忆片段（若按记忆 ID 精确直查请传 id 或使用 get_memory；严禁写入）。",
            parameters: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "要检索的记忆关键词或问题（若直接传入纯数字 ID / #62 / ID:62 将自动按 ID 直查）",
                },
                id: {
                  type: "string",
                  description: "可选，按记忆 ID 精确直查（如 62）",
                },
                limit: {
                  type: "number",
                  description: "可选，最大返回条数（默认 4，上限 8）",
                },
                budgetTokens: {
                  type: "number",
                  description: "可选，单次召回 Token 预算（默认沿用 memoryClient 配置，如 2800）",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "get_memory",
            description:
              "只读按 ID 精确直查长期记忆库（xiangchu-mem）的单条记忆详情（若服务端暂不支持 get 将明确提示而非静默返回空）。",
            parameters: {
              type: "object",
              properties: {
                id: {
                  type: "string",
                  description: "要精确查询的记忆 ID（如 62 或 #62）",
                },
              },
              required: ["id"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "list_memories",
            description:
              "只读查看长期记忆库（xiangchu-mem）全部正式记忆的目录清单：返回总条数及每条记忆的 ID、日期、标题/主题名与来源锚点（不灌全文正文，严禁写入）。",
            parameters: {
              type: "object",
              properties: {
                limit: {
                  type: "number",
                  description: "可选，返回条数上限（默认 100，上限 100）",
                },
                offset: {
                  type: "number",
                  description: "可选，分页偏移量（默认 0）",
                },
              },
            },
          },
        }
      );
    }

    if (this.store) {
      tools.push({
        type: "function",
        function: {
          name: "search_past_conversations",
          description:
            "旧会话「时光机」SQLite FTS5 全文检索：仅在用户明确问及过往聊过的内容时按需检索历史消息与沉底惦记事项，日常聊天严禁主动翻旧账。",
          parameters: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description: "要检索的过往对话关键词",
              },
              limit: {
                type: "number",
                description: "可选，返回条数上限（默认 6）",
              },
            },
            required: ["query"],
          },
        },
      });
    }

    if (this.privateWorkspace && this.privateWorkspace.getProtectedDirs().length > 0) {
      tools.push(
        {
          type: "function",
          function: {
            name: "list_private_workspace",
            description:
              "列出私有三件套目录（本子/剪贴本/日记）内的文件，仅限内部查阅，严禁外发或上传至任何外部连接平台/通道。",
            parameters: {
              type: "object",
              properties: {
                section: {
                  type: "string",
                  enum: ["all", "notebook", "scrapbook", "diary"],
                  description: "可选，指定子目录",
                },
              },
            },
          },
        },
        {
          type: "function",
          function: {
            name: "read_private_note",
            description:
              "只读查阅私有三件套内的本子/日记文本（严禁外传或导出至任何外部连接平台/通道）。",
            parameters: {
              type: "object",
              properties: {
                relPath: {
                  type: "string",
                  description: "私有目录内的相对路径，如 本子/攒料盒-2026-W51.md",
                },
              },
              required: ["relPath"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "update_presence_status",
            description:
              "受限写入：按结构化字段更新「presence.json」（activity / note / updatedAt），严格受 sharedWorkspaceReadOnly 总开关门禁控制，严禁写入「在发呆」等敷衍空话，仅返回简短回执。",
            parameters: {
              type: "object",
              properties: {
                activity: {
                  type: "string",
                  description: "正在做的具体事情（不可为空，严禁写「在发呆」「空闲」等敷衍空话）",
                },
                note: {
                  type: "string",
                  description: "可选，简短补充备注",
                },
              },
              required: ["activity"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "append_private_note",
            description:
              "受限白名单追加写入：仅允许向 本子.md（notebook）、剪贴本.md（scrapbook）或当月日记（diary）追加新记录；严禁覆盖清空、严禁删除文件、严禁写入配置/代码/人设/表情包/数据库；受 sharedWorkspaceReadOnly 总开关门禁控制，仅返回简短回执，不回传历史正文。",
            parameters: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  enum: ["notebook", "scrapbook", "diary"],
                  description: "白名单写入目标：notebook（本子.md）、scrapbook（剪贴本.md）或 diary（当月日记）",
                },
                content: {
                  type: "string",
                  description: "要追加的新记录正文（仅追加到文末，不覆盖已有内容）",
                },
              },
              required: ["target", "content"],
            },
          },
        }
      );
    }

    if (this.ncmClient && this.ncmClient.isEnabled()) {
      tools.push(
        {
          type: "function",
          function: {
            name: "ncm_get_playlist",
            description:
              "只读查看已锁定的专属网易云歌单当前全部曲目（自动分页），用于去重与了解歌单已有曲目。",
            parameters: {
              type: "object",
              properties: {},
            },
          },
        },
        {
          type: "function",
          function: {
            name: "ncm_search_songs",
            description:
              "按歌名、歌手或关键词搜索网易云单曲（type=1），返回精简 id / name / artists / album。",
            parameters: {
              type: "object",
              properties: {
                keywords: {
                  type: "string",
                  description: "搜索关键词（如歌名、歌手名）",
                },
                limit: {
                  type: "number",
                  description: "可选，返回条数（默认 10，上限 30）",
                },
                offset: {
                  type: "number",
                  description: "可选，分页偏移（默认 0）",
                },
              },
              required: ["keywords"],
            },
          },
        },
        {
          type: "function",
          function: {
            name: "ncm_add_songs",
            description:
              "向已锁定的专属网易云歌单只增不删地追加推荐歌曲（单次最多 10 首；自动按当前歌单与历史推荐记录双重去重；严禁删除歌曲或写入其他歌单）。",
            parameters: {
              type: "object",
              properties: {
                songs: {
                  type: "array",
                  description: "待追加歌曲列表（建议附带 id、name 与 artists 便于去重记录）",
                  items: {
                    type: "object",
                    properties: {
                      id: { type: "string", description: "网易云数字歌曲 ID" },
                      name: { type: "string", description: "可选，歌名" },
                      artists: {
                        type: "array",
                        items: { type: "string" },
                        description: "可选，歌手列表",
                      },
                    },
                    required: ["id"],
                  },
                },
                songIds: {
                  type: "array",
                  items: { type: "string" },
                  description: "可选，纯歌曲 ID 列表（与 songs 至少提供一项，单次最多 10 首）",
                },
              },
            },
          },
        }
      );
    }

    this._mcpToolRoutes.clear();
    const cfg = this.getButlerConfig();
    const servers = Array.isArray(cfg?.mcpServers) ? cfg.mcpServers : [];

    for (const server of servers) {
      if (!server || !server.name) continue;
      const allowSet =
        Array.isArray(server.allowedTools) && server.allowedTools.length > 0
          ? new Set(server.allowedTools)
          : null;
      try {
        let result;
        if (server.transport === "http") {
          result = await this._httpMcpRequest(server, "tools/list", {});
        } else if (server.transport === "stdio") {
          const conn = await this._getStdioConn(server);
          result = await conn.request("tools/list", {});
        } else {
          continue;
        }

        const remoteTools = Array.isArray(result?.tools) ? result.tools : [];
        for (const rt of remoteTools) {
          if (!rt || typeof rt.name !== "string") continue;
          if (allowSet && !allowSet.has(rt.name)) continue;
          const mappedName = formatMcpToolName(server.name, rt.name);
          this._mcpToolRoutes.set(mappedName, { server, remoteName: rt.name });
          tools.push({
            type: "function",
            function: {
              name: mappedName,
              description: String(rt.description || `MCP tool ${server.name}/${rt.name}`),
              parameters:
                rt.inputSchema && typeof rt.inputSchema === "object"
                  ? rt.inputSchema
                  : { type: "object", properties: {} },
            },
          });
        }
      } catch (err) {
        this.logger.warn(
          `[butler/mcp-bus] Failed to list tools from MCP server "${server.name}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return tools;
  }

  /**
   * 执行单个工具调用（内置只读解析 / 受控文件生成 / 白名单 MCP 工具）
   * @param {string} toolName
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {Promise<ButlerToolCallResult>}
   */
  async callTool(toolName, args, context) {
    if (toolName === "parse_document") {
      return this._runParseDocument(args, context);
    }
    if (toolName === "list_whitelist_files") {
      return this._runListWhitelistFiles(context, args);
    }
    if (toolName === "search_archives") {
      return this._runSearchArchives(args, context);
    }
    if (toolName === "read_archive_range") {
      return this._runReadArchiveRange(args, context);
    }
    if (toolName === "write_output_file") {
      return this._runWriteOutputFile(args, context);
    }
    if (toolName === "generate_image") {
      return this._runGenerateImage(args);
    }
    if (toolName === "edit_image") {
      return this._runEditImage(args);
    }
    if (toolName === "unpack_archive") {
      return this._runUnpackArchive(args, context);
    }
    if (toolName === "pack_files") {
      return this._runPackFiles(args, context);
    }
    if (toolName === "list_books") {
      return this._runListBooks();
    }
    if (toolName === "list_book_chapters") {
      return this._runListBookChapters(args);
    }
    if (toolName === "read_book_passage") {
      return this._runReadBookPassage(args);
    }
    if (toolName === "import_inbox_book") {
      return this._runImportInboxBook(args);
    }
    if (toolName === "browser_status") {
      return this._runBrowserStatus();
    }
    if (toolName === "browser_open") {
      return this._runBrowserOpen(args, context);
    }
    if (toolName === "browser_snapshot") {
      return this._runBrowserSnapshot(args);
    }
    if (toolName === "browser_navigate") {
      if (context?.browserOpenState && String(args?.action || "").toLowerCase() !== "scroll") {
        context.browserOpenState.openKey = "";
        context.browserOpenState.originPathname = "";
        context.browserOpenState.tabId = "";
      }
      return this._runBrowserNavigate(args);
    }
    if (toolName === "browser_screenshot") {
      return this._runBrowserScreenshot(args);
    }
    if (toolName === "browser_read_images") {
      return this._runBrowserReadImages(args, context);
    }
    if (toolName === "browser_click") {
      if (context?.browserOpenState) {
        context.browserOpenState.openKey = "";
        context.browserOpenState.originPathname = "";
      }
      return this._runBrowserClick(args);
    }
    if (toolName === "browser_type") {
      if (context?.browserOpenState && args?.submit === true) {
        context.browserOpenState.openKey = "";
        context.browserOpenState.originPathname = "";
      }
      return this._runBrowserType(args);
    }
    if (toolName === "browser_press") {
      if (context?.browserOpenState && String(args?.key || "") === "Enter") {
        context.browserOpenState.openKey = "";
        context.browserOpenState.originPathname = "";
      }
      return this._runBrowserPress(args);
    }
    if (toolName === "browser_scroll") {
      return this._runBrowserScroll(args);
    }
    if (toolName === "recall_memory") {
      return this._runRecallMemory(args);
    }
    if (toolName === "get_memory") {
      return this._runGetMemory(args);
    }
    if (toolName === "list_memories") {
      return this._runListMemories(args);
    }
    if (toolName === "search_past_conversations") {
      return this._runSearchPastConversations(args);
    }
    if (toolName === "list_private_workspace") {
      return this._runListPrivateWorkspace(args);
    }
    if (toolName === "read_private_note") {
      return this._runReadPrivateNote(args);
    }
    if (toolName === "update_presence_status") {
      return this._runUpdatePresenceStatus(args);
    }
    if (toolName === "append_private_note") {
      return this._runAppendPrivateNote(args);
    }
    if (toolName === "ncm_get_playlist") {
      return this._runNcmGetPlaylist(args);
    }
    if (toolName === "ncm_search_songs") {
      return this._runNcmSearchSongs(args);
    }
    if (toolName === "ncm_add_songs") {
      return this._runNcmAddSongs(args);
    }

    const route = this._mcpToolRoutes.get(toolName);
    if (!route) {
      return {
        ok: false,
        content: `Tool "${toolName}" is not registered or not permitted by whitelist.`,
      };
    }

    try {
      let result;
      if (route.server.transport === "http") {
        result = await this._httpMcpRequest(route.server, "tools/call", {
          name: route.remoteName,
          arguments: args || {},
        });
      } else {
        const conn = await this._getStdioConn(route.server);
        result = await conn.request("tools/call", {
          name: route.remoteName,
          arguments: args || {},
        });
      }

      const contentBlocks = Array.isArray(result?.content) ? result.content : [];
      const textOut =
        contentBlocks
          .map((c) => (c && typeof c.text === "string" ? c.text : JSON.stringify(c)))
          .join("\n")
          .trim() || JSON.stringify(result ?? {});

      const truncatedOut =
        textOut.length > 12000
          ? `${textOut.slice(0, 12000)}\n...[输出已按 12000 字符上限截断]`
          : textOut;
      return {
        ok: !result?.isError,
        content: truncatedOut,
      };
    } catch (err) {
      return {
        ok: false,
        content: `MCP tool "${toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runParseDocument(args, context) {
    const maxChars = Math.min(20000, Math.max(200, Number(args?.maxChars) || 16000));
    const offsetChars = Math.max(0, Math.trunc(Number(args?.offset ?? args?.offsetChars ?? 0) || 0));
    const reqId = typeof args?.attachmentId === "string" ? args.attachmentId.trim() : "";
    const reqPath = typeof args?.path === "string" ? args.path.trim() : "";

    let targetFile = "";
    let displayName = "";

    if (reqId) {
      const matched = context.attachments.find(
        (att) =>
          att.kind === "file" &&
          (att.attachmentId === reqId ||
            att.fileName === reqId ||
            path.basename(att.localPath || "") === reqId)
      );
      if (!matched || !matched.localPath || !fs.existsSync(matched.localPath)) {
        return { ok: false, content: `Attachment "${reqId}" not found.` };
      }
      targetFile = matched.localPath;
      displayName = matched.fileName || path.basename(matched.localPath);
    } else if (reqPath) {
      const excludedDirs = [
        ...(this.privateWorkspace ? this.privateWorkspace.getProtectedDirs() : []),
        ...(this.store?.dbPath && this.store.dbPath !== ":memory:"
          ? [path.join(path.dirname(path.resolve(this.store.dbPath)), "cleared-backups")]
          : []),
      ];
      const candidatePath = this._resolveCandidateReadPath(reqPath, context.allowedReadDirs);
      if (!candidatePath) {
        return {
          ok: false,
          content: "Access denied: path traversal or invalid relative path rejected.",
        };
      }
      const safePath = resolveWhitelistedReadPath(
        candidatePath,
        context.allowedReadDirs,
        excludedDirs
      );
      if (!safePath) {
        return {
          ok: false,
          content: "Access denied: path is outside allowedReadDirs whitelist, inside private workspace, or does not exist.",
        };
      }
      targetFile = safePath;
      displayName = path.basename(safePath);
    } else if (context.attachments.length > 0) {
      const firstFile = context.attachments.find(
        (att) => att.kind === "file" && att.localPath && fs.existsSync(att.localPath)
      );
      if (!firstFile) {
        return { ok: false, content: "No readable file attachment available in this turn." };
      }
      targetFile = firstFile.localPath;
      displayName = firstFile.fileName || path.basename(firstFile.localPath);
    } else {
      return { ok: false, content: "Please specify attachmentId or a whitelisted path." };
    }

    try {
      const ext = path.extname(displayName || targetFile).toLowerCase();
      const isEpub = ext === ".epub";
      let matchedBook = null;
      if ((isEpub || ext === ".txt") && this.bookLibrary) {
        try {
          const buf = fs.readFileSync(targetFile);
          const hash = crypto.createHash("sha256").update(buf).digest("hex");
          matchedBook = this.bookLibrary.store?.getBookByHash?.(hash) ?? null;
          // 书本边界：.epub 若尚未入库则直接走原生书库秒级拆章缓存入 SQLite，严禁走大模型分块 Map-Reduce
          if (isEpub && !matchedBook) {
            const autoIngested = this.bookLibrary.ingestUpload(buf, displayName);
            if (autoIngested.ok) {
              matchedBook = autoIngested.book;
            }
          }
        } catch {
          // best-effort book lookup
        }
      }

      // 书架原生分章硬路由：.epub 或已入书架的 .txt 书籍直接引导改用 list_books / read_book_passage
      if (matchedBook) {
        const bm = this.bookLibrary?.store?.getBookBookmark?.(matchedBook.id);
        const bmText = bm
          ? `当前书签：第 ${bm.chapter_index + 1} 章 第 ${bm.paragraph_index + 1} 段`
          : "当前书签：第 1 章 第 1 段";
        return {
          ok: true,
          content: `[书架原生分章路由] 《${matchedBook.title}》（ID=${matchedBook.id}，${matchedBook.format}，共 ${matchedBook.chapter_count} 章 ${matchedBook.paragraph_count} 段，${bmText}）已由原生书库拆章缓存入 SQLite。请直接调用 list_books / read_book_passage 按章按段读取，严禁对书本整本灌入或做大模型分块汇总。`,
          parsedDocMeta: {
            filePath: targetFile,
            displayName,
            totalChars: 0,
            isEpub,
            isBook: true,
            bookId: matchedBook.id,
            bookTitle: matchedBook.title,
            bookChapterCount: matchedBook.chapter_count,
          },
        };
      }

      const parsed = extractDocumentText(targetFile, displayName, {
        maxChars: offsetChars > 0 ? offsetChars + maxChars : maxChars,
      });
      if (!parsed.text) {
        return { ok: true, content: `文件 "${displayName}" 未提取到可读文本内容。` };
      }

      const parsedDocMeta = {
        filePath: targetFile,
        displayName,
        totalChars: parsed.totalChars,
        isEpub,
        isBook: isEpub,
      };

      const epubGuide = isEpub
        ? `\n[书架提示：该文件为 .epub 电子书，应优先通过书架原生分章（list_books / read_book_passage）按章按段阅读，严禁做大模型分块摘要。]`
        : "";

      const isArchiveDoc = targetFile
        .split(/[\\/]+/)
        .some((seg) => seg.toLowerCase() === "archives");
      const isLegacyArchiveDoc =
        isArchiveDoc &&
        targetFile.split(/[\\/]+/).some((seg) => isLegacyArchiveSubDirName(seg));

      let fileSizeBytes = 0;
      let totalLines = 0;
      try {
        fileSizeBytes = fs.statSync(targetFile).size;
      } catch {
        fileSizeBytes = 0;
      }
      if (isLegacyArchiveDoc && (ext === ".md" || ext === ".txt") && fileSizeBytes <= 64 * 1024 * 1024) {
        try {
          totalLines = fs.readFileSync(targetFile, "utf8").split(/\r?\n/).length;
        } catch {
          totalLines = 0;
        }
      }

      // 防静默返空：字符偏移越界明确报错，杜绝把行号误传 offset 后误判为「会话为空」
      if (offsetChars > 0 && offsetChars >= parsed.totalChars) {
        return {
          ok: false,
          content: JSON.stringify({
            ok: false,
            outOfRange: true,
            file: isArchiveDoc ? formatArchiveDisplayPath(targetFile) : displayName,
            offsetChars,
            totalChars: parsed.totalChars,
            ...(totalLines > 0 ? { totalLines } : {}),
            error:
              "偏移量超出文件总字符数：本参数是字符偏移而非行号，展开归档行号请改用 read_archive_range（按 startLine 或 sessionId 读取）。",
          }),
          parsedDocMeta,
          telemetryMeta: {
            status: "out_of_range",
            path: isArchiveDoc ? formatArchiveDisplayPath(targetFile) : displayName,
            offset: offsetChars,
          },
        };
      }

      // 对 archives/legacy-* 超大文件（>50 KB 或 >500 行）显式引导改用 search_archives / read_archive_range
      if (
        isLegacyArchiveDoc &&
        (fileSizeBytes > LEGACY_PARSE_DOC_WARN_BYTES || totalLines > LEGACY_PARSE_DOC_WARN_LINES)
      ) {
        const displayFile = formatArchiveDisplayPath(targetFile);
        return {
          ok: false,
          content: JSON.stringify({
            ok: false,
            tooLargeForParseDocument: true,
            file: displayFile,
            fileSizeBytes,
            totalChars: parsed.totalChars,
            totalLines,
            recommendedTools: ["search_archives", "read_archive_range"],
            error: `该文件位于 archives/legacy-* 且体量较大（${fileSizeBytes} bytes，${totalLines} 行，${parsed.totalChars} 字符），不适合用 parse_document 整篇顺序读；请改用 search_archives 按关键词/日期检索，或用 read_archive_range 按 startLine / sessionId 精准跳读（绝非会话内容为空）。`,
          }),
          parsedDocMeta,
          telemetryMeta: {
            status: "truncated",
            path: displayFile,
            offset: offsetChars,
          },
        };
      }

      if (offsetChars > 0) {
        const rawFull = extractDocumentText(targetFile, displayName, {
          maxChars: Math.max(parsed.totalChars, offsetChars + maxChars),
        });
        const rawSlice = rawFull.text.slice(offsetChars, offsetChars + maxChars);
        const slice = isArchiveDoc ? redactArchiveText(rawSlice).text : rawSlice;
        const hasMore = offsetChars + maxChars < rawFull.totalChars;
        return {
          ok: true,
          content: `[文件: ${displayName} | 第 ${offsetChars + 1}~${Math.min(rawFull.totalChars, offsetChars + maxChars)} 字 / 共 ${rawFull.totalChars} 字${hasMore ? " | 还有后续可传 offset 续读" : " | 已到文末"}]${epubGuide}\n${slice}`,
          parsedDocMeta,
          telemetryMeta: {
            status: hasMore ? "truncated" : "ok",
            path: isArchiveDoc ? formatArchiveDisplayPath(targetFile) : displayName,
            offset: offsetChars,
          },
        };
      }
      const bodyText = isArchiveDoc ? redactArchiveText(parsed.text).text : parsed.text;
      return {
        ok: true,
        content: `[文件: ${displayName} | 共 ${parsed.totalChars} 字符${parsed.truncated ? ` | 本次返回前 ${maxChars} 字，可传 offset=${maxChars} 续读` : ""}]${epubGuide}\n${bodyText}`,
        parsedDocMeta,
        telemetryMeta: {
          status: parsed.truncated ? "truncated" : "ok",
          path: isArchiveDoc ? formatArchiveDisplayPath(targetFile) : displayName,
          offset: 0,
        },
      };
    } catch (err) {
      return {
        ok: false,
        content: `解析文件 "${displayName}" 失败: ${err instanceof Error ? err.message : String(err)}`,
        telemetryMeta: {
          status: "error",
          path: displayName,
          offset: offsetChars,
        },
      };
    }
  }

  /**
   * @param {ButlerToolContext} context
   * @param {Record<string, any>} [args]
   * @returns {ButlerToolCallResult}
   */
  _runListWhitelistFiles(context, args = {}) {
    const excludedDirs = [
      ...(this.privateWorkspace ? this.privateWorkspace.getProtectedDirs() : []),
      ...(this.store?.dbPath && this.store.dbPath !== ":memory:"
        ? [path.join(path.dirname(path.resolve(this.store.dbPath)), "cleared-backups")]
        : []),
    ];
    const subDir = typeof args?.subDir === "string" ? args.subDir.trim() : "";
    if (subDir && hasRelativeTraversalSegment(subDir)) {
      return { ok: false, content: "Access denied: path traversal rejected in subDir." };
    }
    const offset = Math.max(0, Math.trunc(Number(args?.offset) || 0));
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(args?.limit) || 100)));
    const found = listWhitelistedFilesRecursive(context.allowedReadDirs, excludedDirs, {
      subDir,
      maxFiles: 500,
    });
    const page = found.slice(offset, offset + limit);
    const header =
      found.length > page.length
        ? `白名单可读文件列表（共 ${found.length} 个，本次展示 ${offset + 1}~${offset + page.length}${offset + page.length < found.length ? `，可传 offset=${offset + page.length} 续查` : ""}）：`
        : `白名单可读文件列表（共 ${found.length} 个）：`;
    return {
      ok: true,
      content:
        page.length > 0
          ? `${header}\n${page.join("\n")}`
          : "白名单目录中暂无可读文件。",
    };
  }

  /**
   * 汇总读取硬排除目录（私有三件套目录 + cleared-backups）
   * @returns {string[]}
   */
  _getExcludedReadDirs() {
    return [
      ...(this.privateWorkspace ? this.privateWorkspace.getProtectedDirs() : []),
      ...(this.store?.dbPath && this.store.dbPath !== ":memory:"
        ? [path.join(path.dirname(path.resolve(this.store.dbPath)), "cleared-backups")]
        : []),
    ];
  }

  /**
   * 解析并校验 archives/ 下的单个可读 .md/.txt 文件（拒绝路径穿越、隐藏文件、*.tmp* 与非白名单路径）
   * @param {string} rawPath
   * @param {ButlerToolContext} context
   * @returns {{ ok: true, filePath: string, displayPath: string } | { ok: false, error: string }}
   */
  _resolveSafeArchiveFile(rawPath, context) {
    const clean = String(rawPath || "").trim();
    if (!clean) {
      return { ok: false, error: "请提供 archives/ 内的文件路径 path。" };
    }
    if (hasRelativeTraversalSegment(clean)) {
      return { ok: false, error: "Access denied: path traversal rejected." };
    }
    const excludedDirs = this._getExcludedReadDirs();
    const candidatePath = this._resolveCandidateReadPath(clean, context.allowedReadDirs);
    if (!candidatePath) {
      return { ok: false, error: "Access denied: path traversal or invalid relative path rejected." };
    }
    const safeReal = resolveWhitelistedReadPath(
      candidatePath,
      context.allowedReadDirs,
      excludedDirs
    );
    if (!safeReal) {
      return {
        ok: false,
        error: "Access denied: path is outside allowedReadDirs whitelist, inside private workspace, or does not exist.",
      };
    }
    const normLower = safeReal.replace(/\\/g, "/").toLowerCase();
    if (!normLower.includes("/archives/")) {
      return { ok: false, error: "Access denied: target file must be inside archives/." };
    }
    const base = path.basename(safeReal);
    if (!base || base.startsWith(".") || base.includes(".tmp.") || base.endsWith(".tmp") || /\.tmp/i.test(base)) {
      return { ok: false, error: "Access denied: hidden or temporary archive files are not readable." };
    }
    const ext = path.extname(base).toLowerCase();
    if (ext !== ".md" && ext !== ".txt") {
      return { ok: false, error: `Unsupported archive file extension "${ext}" (only .md / .txt allowed).` };
    }
    return {
      ok: true,
      filePath: safeReal,
      displayPath: formatArchiveDisplayPath(safeReal),
    };
  }

  /**
   * 收集 archives/ 下符合条件的可读 .md/.txt 文件列表（直接定位各白名单目录下的 archives 子目录，
   * 不与 inbox/workspace 争抢文件配额；触及文件上限时显式返回 fileLimitTruncated: true）
   * @param {ButlerToolContext} context
   * @param {{ normSubDir?: string, onlyLegacy?: boolean, maxFiles?: number }} [opts]
   * @returns {{ files: string[], fileLimitTruncated: boolean }}
   */
  _collectReadableArchiveFiles(context, opts = {}) {
    const excludedDirs = this._getExcludedReadDirs();
    const maxFiles = Math.max(1, Math.min(2000, Math.trunc(Number(opts.maxFiles) || 500)));

    /** @type {string[]} */
    const archiveRoots = [];
    for (const rawDir of context.allowedReadDirs || []) {
      if (!rawDir) continue;
      const absDir = path.resolve(rawDir);
      const normDir = absDir.replace(/\\/g, "/").toLowerCase();
      if (path.basename(absDir).toLowerCase() === "archives" || normDir.includes("/archives/")) {
        archiveRoots.push(absDir);
      } else {
        const subArch = path.join(absDir, "archives");
        try {
          if (fs.existsSync(subArch) && fs.statSync(subArch).isDirectory()) {
            archiveRoots.push(subArch);
          }
        } catch {
          // ignore unreadable dir
        }
      }
    }

    let fileLimitTruncated = false;
    const allWhitelisted =
      archiveRoots.length > 0
        ? listWhitelistedFilesRecursive(archiveRoots, excludedDirs, {
            maxFiles,
            maxDepth: 8,
            onTruncated: () => {
              fileLimitTruncated = true;
            },
          })
        : [];
    const normSubDir = opts.normSubDir || "";
    const onlyLegacy = opts.onlyLegacy === true;

    /** @type {string[]} */
    const candidateFiles = [];
    for (const filePath of allWhitelisted) {
      const safeReal = resolveWhitelistedReadPath(
        filePath,
        context.allowedReadDirs,
        excludedDirs
      );
      if (!safeReal) continue;

      const base = path.basename(safeReal);
      if (!base || base.startsWith(".") || base.includes(".tmp.") || base.endsWith(".tmp")) {
        continue;
      }
      const ext = path.extname(base).toLowerCase();
      if (ext !== ".md" && ext !== ".txt") {
        continue;
      }

      const normPath = safeReal.replace(/\\/g, "/");
      const lowerNorm = normPath.toLowerCase();
      const archivesIdx = lowerNorm.lastIndexOf("/archives/");
      if (archivesIdx === -1) continue;

      const relUnderArchives = lowerNorm.slice(archivesIdx + "/archives/".length);
      if (onlyLegacy) {
        const relSegs = relUnderArchives.split("/");
        if (relSegs.length < 2 || !relSegs.slice(0, -1).some((seg) => isLegacyArchiveSubDirName(seg))) {
          continue;
        }
      }
      if (normSubDir) {
        if (
          relUnderArchives !== normSubDir &&
          !relUnderArchives.startsWith(`${normSubDir}/`)
        ) {
          continue;
        }
      }
      candidateFiles.push(safeReal);
    }
    candidateFiles.sort((a, b) => a.localeCompare(b));
    return { files: candidateFiles, fileLimitTruncated };
  }

  /**
   * 获取当前热生效的归档扫描字节上限（默认 32 MiB）
   * @returns {number}
   */
  _getArchiveMaxScanBytes() {
    const cfg = typeof this.getButlerConfig === "function" ? this.getButlerConfig() : undefined;
    return resolveArchiveMaxScanBytesValue(cfg?.archiveMaxScanBytes);
  }

  /**
   * 只读检索 archives/ 冷原文归档（连续字面子串忽略大小写匹配 + 防静默截断 + 日期区间筛选 + 强制小节来源时间头 + 读时二次脱敏）
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runSearchArchives(args, context) {
    const query = typeof args?.query === "string" ? args.query.trim() : "";
    if (!query) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: "query 不能为空" }),
        telemetryMeta: { status: "error", queryLength: 0 },
      };
    }

    const fromParsed = parseArchiveDateBound(args?.dateFrom, false);
    if (!fromParsed.ok) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: `dateFrom 无效：${fromParsed.error}` }),
        telemetryMeta: { status: "error", queryLength: query.length },
      };
    }
    const toParsed = parseArchiveDateBound(args?.dateTo, true);
    if (!toParsed.ok) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: `dateTo 无效：${toParsed.error}` }),
        telemetryMeta: { status: "error", queryLength: query.length },
      };
    }
    if (fromParsed.ms !== null && toParsed.ms !== null && fromParsed.ms > toParsed.ms) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: "dateFrom 不能晚于 dateTo" }),
        telemetryMeta: {
          status: "error",
          queryLength: query.length,
          dateFrom: fromParsed.value,
          dateTo: toParsed.value,
        },
      };
    }
    const hasDateFilter = fromParsed.ms !== null || toParsed.ms !== null;

    const rawSubDir = typeof args?.subDir === "string" ? args.subDir.trim() : "";
    if (rawSubDir) {
      if (hasRelativeTraversalSegment(rawSubDir)) {
        return {
          ok: false,
          content: JSON.stringify({
            ok: false,
            error: "Access denied: path traversal rejected in subDir.",
          }),
          telemetryMeta: { status: "error", queryLength: query.length, subDir: rawSubDir },
        };
      }
      const segs = rawSubDir.split(/[\\/]+/).map((s) => s.toLowerCase());
      if (segs.includes("cleared-backups")) {
        return {
          ok: false,
          content: JSON.stringify({
            ok: false,
            error: "Access denied: cleared-backups is forbidden.",
          }),
          telemetryMeta: { status: "error", queryLength: query.length },
        };
      }
    }

    const limit = Math.max(1, Math.min(50, Math.trunc(Number(args?.limit) || 20)));
    const contextLines = Math.max(
      0,
      Math.min(
        3,
        args?.contextLines === undefined || args?.contextLines === null
          ? 1
          : Math.trunc(Number(args.contextLines))
      )
    );
    const maxScanBytes = this._getArchiveMaxScanBytes();
    const maxOutputChars = ARCHIVE_MAX_OUTPUT_CHARS;

    const normSubDir = rawSubDir
      .replace(/\\/g, "/")
      .replace(/\/+/g, "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/^\/+|\/+$/g, "")
      .replace(/^archives(?:\/|$)/i, "")
      .toLowerCase();

    const { files: candidateFiles, fileLimitTruncated } = this._collectReadableArchiveFiles(
      context,
      { normSubDir }
    );

    const queryLower = query.toLowerCase();
    /** @type {Array<{ file: string, line: number, sectionHeader: string, snippet: string }>} */
    const hits = [];
    /** @type {string[]} */
    const skippedFiles = [];
    /** @type {string[]} */
    const skippedNoTimestampFiles = [];
    let skippedNoTimestampLines = 0;
    let scannedFiles = 0;
    let scannedBytes = 0;
    let totalOutputChars = 0;
    let hitOrOutputTruncated = false;
    let scanTruncated = fileLimitTruncated;

    for (let fileIdx = 0; fileIdx < candidateFiles.length; fileIdx += 1) {
      const filePath = candidateFiles[fileIdx];
      const displayFile = formatArchiveDisplayPath(filePath);

      if (hits.length >= limit || totalOutputChars >= maxOutputChars) {
        hitOrOutputTruncated = true;
        break;
      }

      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;

      if (scannedBytes >= maxScanBytes || scannedBytes + stat.size > maxScanBytes) {
        scanTruncated = true;
        skippedFiles.push(displayFile);
        continue;
      }

      let rawText = "";
      try {
        rawText = fs.readFileSync(filePath, "utf8");
      } catch {
        continue;
      }
      scannedFiles += 1;
      scannedBytes += stat.size;

      const fileDateMatch = path.basename(filePath).match(/(\d{4}-\d{2}(?:-\d{2})?)/);
      const fallbackAnchor = fileDateMatch
        ? `file:${displayFile} | ts:${fileDateMatch[1]}`
        : `file:${displayFile}`;

      const lines = rawText.split(/\r?\n/);
      /** @type {ReturnType<typeof parseArchiveSectionMeta>} */
      let currentMeta = null;
      let pendingMetaForNextHeading = false;
      let currentHeading = "";
      let fileHasTimestampSection = false;
      let fileMatchedDateLine = false;

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const trimmed = line.trim();

        const metaParsed = parseArchiveSectionMeta(trimmed);
        if (metaParsed) {
          currentMeta = metaParsed;
          currentHeading = "";
          pendingMetaForNextHeading = true;
          if (metaParsed.tsStartMs !== null || metaParsed.tsEndMs !== null) {
            fileHasTimestampSection = true;
          }
          continue;
        }
        if (/^#{1,4}\s+/.test(line)) {
          currentHeading = trimmed.replace(/^#{1,4}\s+/, "").trim();
          if (pendingMetaForNextHeading) {
            pendingMetaForNextHeading = false;
          } else {
            // 新的无元数据标题小节：清空上一个小节的 ts_start/ts_end，防止串时间戳
            currentMeta = null;
          }
          continue;
        }
        if (trimmed) {
          pendingMetaForNextHeading = false;
        }

        if (!line.toLowerCase().includes(queryLower)) {
          continue;
        }

        if (hasDateFilter) {
          const dateCheck = matchSectionDateRange(currentMeta, fromParsed.ms, toParsed.ms);
          if (dateCheck === "no_timestamp") {
            skippedNoTimestampLines += 1;
            continue;
          }
          if (dateCheck === "out_of_range") {
            continue;
          }
          fileMatchedDateLine = true;
        }

        const startLine = Math.max(0, i - contextLines);
        const endLine = Math.min(lines.length - 1, i + contextLines);
        const rawSnippet = lines.slice(startLine, endLine + 1).join("\n");
        const redactedSnippet = redactArchiveText(rawSnippet).text;

        const headerParts = [];
        if (currentMeta?.raw) headerParts.push(currentMeta.raw);
        if (currentHeading) headerParts.push(currentHeading);
        if (headerParts.length === 0) headerParts.push(fallbackAnchor);
        const sectionHeader = redactArchiveText(headerParts.join(" | ")).text;

        let boundedSnippet = redactedSnippet;
        let entryCost = sectionHeader.length + boundedSnippet.length + displayFile.length + 64;
        if (hits.length === 0 && entryCost > maxOutputChars) {
          const allowedSnippetChars = Math.max(
            200,
            maxOutputChars - sectionHeader.length - displayFile.length - 96
          );
          boundedSnippet = `${boundedSnippet.slice(0, allowedSnippetChars)}...[单条命中已按上限截断]`;
          entryCost = sectionHeader.length + boundedSnippet.length + displayFile.length + 64;
          hitOrOutputTruncated = true;
        } else if (hits.length > 0 && totalOutputChars + entryCost > maxOutputChars) {
          hitOrOutputTruncated = true;
          break;
        }

        hits.push({
          file: displayFile,
          line: i + 1,
          sectionHeader,
          snippet: boundedSnippet,
        });
        totalOutputChars += entryCost;

        if (hits.length >= limit) {
          hitOrOutputTruncated = true;
          break;
        }
      }

      if (hasDateFilter && !fileHasTimestampSection && !fileMatchedDateLine) {
        skippedNoTimestampFiles.push(displayFile);
      }
    }

    const truncated = hitOrOutputTruncated || scanTruncated;
    const skippedFilesSlice = skippedFiles.slice(0, MAX_SKIPPED_FILES_LIST);
    const scanNotice = scanTruncated
      ? `扫描已触及字节上限（已扫 ${scannedBytes} / ${maxScanBytes} bytes），跳过 ${skippedFiles.length} 个文件；结果可能不完整，请缩小 subDir / dateFrom-dateTo 范围或调大 butler.archiveMaxScanBytes。`
      : undefined;
    const dateFilterNotice =
      hasDateFilter && (skippedNoTimestampFiles.length > 0 || skippedNoTimestampLines > 0)
        ? `日期筛选已跳过 ${skippedNoTimestampFiles.length} 个无小节时间戳（ts_start/ts_end）的策展/普通文档${skippedNoTimestampLines > 0 ? `（共忽略 ${skippedNoTimestampLines} 处无时间戳命中）` : ""}；不传日期参数时将照常扫描。`
        : undefined;
    const literalHint =
      "本工具按连续字面子串匹配（忽略大小写，不做分词或语义联想）；搜不到时可改用更短核心词（如「名字」而非「取名」）。";

    /** @type {ButlerToolTelemetryMeta} */
    const telemetryMeta = {
      status: truncated ? "truncated" : hits.length === 0 ? "empty" : "ok",
      queryLength: query.length,
      hitCount: hits.length,
      ...(scanTruncated ? { scanTruncated: true, skippedFileCount: skippedFiles.length } : {}),
      ...(rawSubDir ? { subDir: rawSubDir } : {}),
      ...(fromParsed.value ? { dateFrom: fromParsed.value } : {}),
      ...(toParsed.value ? { dateTo: toParsed.value } : {}),
    };

    if (hits.length === 0) {
      return {
        ok: true,
        content: JSON.stringify({
          hitCount: 0,
          truncated,
          scanTruncated,
          scannedFiles,
          scannedBytes,
          maxScanBytes,
          skippedFiles: skippedFilesSlice,
          ...(skippedFiles.length > skippedFilesSlice.length
            ? { skippedFileCount: skippedFiles.length }
            : {}),
          ...(scanNotice ? { scanNotice } : {}),
          ...(hasDateFilter
            ? {
                dateFilter: {
                  dateFrom: fromParsed.value || null,
                  dateTo: toParsed.value || null,
                },
                skippedNoTimestampFiles: skippedNoTimestampFiles.slice(0, MAX_SKIPPED_FILES_LIST),
                skippedNoTimestampLines,
                ...(dateFilterNotice ? { dateFilterNotice } : {}),
              }
            : {}),
          message: scanTruncated
            ? `扫描触及字节上限（已扫 ${scannedBytes} / ${maxScanBytes} bytes），跳过 ${skippedFiles.length} 个文件，未在已扫文件中找到匹配原文（不代表全文无命中）。`
            : "未在 archives/ 中找到匹配原文",
          hint: literalHint,
        }),
        telemetryMeta,
      };
    }

    return {
      ok: true,
      content: JSON.stringify(
        {
          hitCount: hits.length,
          truncated,
          scanTruncated,
          scannedFiles,
          scannedBytes,
          maxScanBytes,
          skippedFiles: skippedFilesSlice,
          ...(skippedFiles.length > skippedFilesSlice.length
            ? { skippedFileCount: skippedFiles.length }
            : {}),
          ...(scanNotice ? { scanNotice } : {}),
          ...(hasDateFilter
            ? {
                dateFilter: {
                  dateFrom: fromParsed.value || null,
                  dateTo: toParsed.value || null,
                },
                skippedNoTimestampFiles: skippedNoTimestampFiles.slice(0, MAX_SKIPPED_FILES_LIST),
                skippedNoTimestampLines,
                ...(dateFilterNotice ? { dateFilterNotice } : {}),
              }
            : {}),
          hits,
        },
        null,
        2
      ),
      telemetryMeta,
    };
  }

  /**
   * 只读精准跳读 archives/ 大文件行号区间或指定会话小节（带小节时间头 + 读时二次脱敏）
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runReadArchiveRange(args, context) {
    const rawPath = typeof args?.path === "string" ? args.path.trim() : "";
    const rawSessionId = typeof args?.sessionId === "string" ? args.sessionId.trim() : "";
    const maxLinesRaw = args?.maxLines;
    const maxLines = Math.max(
      1,
      Math.min(
        200,
        maxLinesRaw === undefined || maxLinesRaw === null
          ? 80
          : Math.trunc(Number(maxLinesRaw) || 80)
      )
    );
    const contentCharBudget = ARCHIVE_MAX_OUTPUT_CHARS - 500;
    const charOffsetRaw = args?.charOffset;
    const charOffset =
      charOffsetRaw === undefined || charOffsetRaw === null ? 0 : Math.trunc(Number(charOffsetRaw));
    if (!Number.isFinite(charOffset) || charOffset < 0) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: "charOffset 必须为 >= 0 的整数字符偏移" }),
        telemetryMeta: { status: "error", path: rawPath || undefined, sessionId: rawSessionId || undefined, maxLines },
      };
    }

    // 模式 B：按 sessionId / 8 位短前缀定位会话小节并分页返回
    if (rawSessionId) {
      const offsetRaw = args?.offset;
      const offset =
        offsetRaw === undefined || offsetRaw === null ? 0 : Math.trunc(Number(offsetRaw));
      if (!Number.isFinite(offset) || offset < 0) {
        return {
          ok: false,
          content: JSON.stringify({ ok: false, error: "offset 必须为 >= 0 的整数行偏移" }),
          telemetryMeta: { status: "error", sessionId: rawSessionId, maxLines },
        };
      }

      /** @type {string[]} */
      let targetFiles = [];
      let fileLimitTruncated = false;
      if (rawPath) {
        const resolved = this._resolveSafeArchiveFile(rawPath, context);
        if (!resolved.ok) {
          return {
            ok: false,
            content: JSON.stringify({ ok: false, error: resolved.error }),
            telemetryMeta: { status: "error", path: rawPath, sessionId: rawSessionId },
          };
        }
        targetFiles = [resolved.filePath];
      } else {
        const collected = this._collectReadableArchiveFiles(context, {});
        targetFiles = collected.files;
        fileLimitTruncated = collected.fileLimitTruncated;
      }

      const maxScanBytes = this._getArchiveMaxScanBytes();
      let scannedFiles = 0;
      let scannedBytes = 0;
      let scanTruncated = fileLimitTruncated;
      /** @type {string[]} */
      const skippedFiles = [];
      /** @type {Array<{ filePath: string, displayPath: string, totalLines: number, secStartIdx: number, secEndIdx: number, meta: NonNullable<ReturnType<typeof parseArchiveSectionMeta>>, heading: string, lines: string[] }>} */
      const matches = [];

      for (const filePath of targetFiles) {
        const displayPath = formatArchiveDisplayPath(filePath);
        let stat;
        try {
          stat = fs.statSync(filePath);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        if (scannedBytes >= maxScanBytes || scannedBytes + stat.size > maxScanBytes) {
          scanTruncated = true;
          skippedFiles.push(displayPath);
          continue;
        }
        let rawText = "";
        try {
          rawText = fs.readFileSync(filePath, "utf8");
        } catch {
          continue;
        }
        scannedFiles += 1;
        scannedBytes += stat.size;

        const lines = rawText.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          const meta = parseArchiveSectionMeta(lines[i]);
          if (!meta || !meta.session) continue;
          if (!matchesArchiveSessionId(meta.session, rawSessionId)) continue;

          // 定位当前会话小节终点：下一个 <!-- src:/session:/ts_start: --> 注释行前或 EOF
          let secEndIdx = lines.length;
          for (let j = i + 1; j < lines.length; j += 1) {
            if (parseArchiveSectionMeta(lines[j])) {
              secEndIdx = j;
              break;
            }
          }
          while (secEndIdx > i + 1 && !lines[secEndIdx - 1].trim()) {
            secEndIdx -= 1;
          }
          let heading = "";
          for (let k = i + 1; k < Math.min(secEndIdx, i + 4); k += 1) {
            if (/^#{1,4}\s+/.test(lines[k])) {
              heading = lines[k].trim().replace(/^#{1,4}\s+/, "").trim();
              break;
            }
            if (lines[k].trim()) break;
          }
          matches.push({
            filePath,
            displayPath,
            totalLines: lines.length,
            secStartIdx: i,
            secEndIdx,
            meta,
            heading,
            lines,
          });
        }
      }

      if (matches.length === 0) {
        const skippedFilesSlice = skippedFiles.slice(0, MAX_SKIPPED_FILES_LIST);
        const scanNotice = scanTruncated
          ? `扫描已触及字节上限（已扫 ${scannedBytes} / ${maxScanBytes} bytes），跳过 ${skippedFiles.length} 个文件；未命中不代表会话不存在。`
          : undefined;
        return {
          ok: true,
          content: JSON.stringify({
            ok: true,
            found: false,
            sessionId: rawSessionId,
            scannedFiles,
            scannedBytes,
            maxScanBytes,
            scanTruncated,
            skippedFiles: skippedFilesSlice,
            ...(skippedFiles.length > skippedFilesSlice.length
              ? { skippedFileCount: skippedFiles.length }
              : {}),
            ...(scanNotice ? { scanNotice } : {}),
            message: scanTruncated
              ? `扫描触及上限，跳过 ${skippedFiles.length} 个文件，未在已扫文件中找到匹配会话 "${rawSessionId}"。`
              : `未在 ${rawPath ? formatArchiveDisplayPath(targetFiles[0] || rawPath) : "archives/legacy-*/"} 中找到匹配会话 "${rawSessionId}"。`,
          }),
          telemetryMeta: {
            status: scanTruncated ? "truncated" : "empty",
            sessionId: rawSessionId,
            offset,
            maxLines,
            ...(rawPath ? { path: rawPath } : {}),
            ...(scanTruncated ? { scanTruncated: true, skippedFileCount: skippedFiles.length } : {}),
          },
        };
      }

      const match = matches[0];
      const sessionLines = match.lines.slice(match.secStartIdx, match.secEndIdx);
      const sessionTotalLines = sessionLines.length;
      if (offset >= sessionTotalLines) {
        return {
          ok: false,
          content: JSON.stringify({
            ok: false,
            outOfRange: true,
            sessionId: match.meta.session,
            path: match.displayPath,
            offset,
            sessionTotalLines,
            totalLines: match.totalLines,
            error: `offset (${offset}) 超出该会话小节总行数 (${sessionTotalLines})。`,
          }),
          telemetryMeta: {
            status: "out_of_range",
            path: match.displayPath,
            sessionId: match.meta.session,
            offset,
            maxLines,
          },
        };
      }

      const slice = buildRedactedBoundedLines(
        sessionLines,
        offset,
        Math.min(sessionTotalLines, offset + maxLines),
        contentCharBudget,
        charOffset
      );
      const hasMore = slice.singleLineTruncated || slice.endIdx < sessionTotalLines;
      const startLine = match.secStartIdx + offset + 1;
      const endLine = match.secStartIdx + slice.endIdx;
      const nextOffset = slice.singleLineTruncated ? offset : hasMore ? slice.endIdx : null;
      const nextStartLine = slice.singleLineTruncated ? startLine : hasMore ? endLine + 1 : null;
      const headerParts = [match.meta.raw];
      if (match.heading) headerParts.push(match.heading);
      const sectionHeader = redactArchiveText(headerParts.join(" | ")).text;
      const otherMatches =
        matches.length > 1
          ? matches.slice(1, 11).map((m) => ({
              sessionId: m.meta.session,
              path: m.displayPath,
              startLine: m.secStartIdx + 1,
              endLine: m.secEndIdx,
            }))
          : undefined;

      return {
        ok: true,
        content: JSON.stringify(
          {
            ok: true,
            found: true,
            sessionId: match.meta.session,
            path: match.displayPath,
            sectionHeader,
            startLine,
            endLine,
            totalLines: match.totalLines,
            offset,
            ...(charOffset > 0 ? { charOffset } : {}),
            sessionStartLine: match.secStartIdx + 1,
            sessionEndLine: match.secEndIdx,
            sessionTotalLines,
            hasMore,
            nextOffset,
            nextStartLine,
            ...(slice.nextCharOffset !== null ? { nextCharOffset: slice.nextCharOffset } : {}),
            ...(matches.length > 1
              ? { otherMatchCount: matches.length - 1, otherMatches }
              : {}),
            ...(slice.charTruncated ? { charTruncated: true } : {}),
            ...(scanTruncated ? { scanTruncated: true, skippedFiles: skippedFiles.slice(0, MAX_SKIPPED_FILES_LIST) } : {}),
            content: slice.content,
          },
          null,
          2
        ),
        telemetryMeta: {
          status: slice.charTruncated || scanTruncated ? "truncated" : "ok",
          path: match.displayPath,
          sessionId: match.meta.session,
          startLine,
          maxLines,
          offset,
          scanTruncated,
          skippedFileCount: skippedFiles.length,
        },
      };
    }

    // 模式 A：按 path + startLine + maxLines 跳读
    if (!rawPath) {
      return {
        ok: false,
        content: JSON.stringify({
          ok: false,
          error: "请提供 archives/ 内的文件路径 path（按行号跳读），或提供 sessionId（按会话 ID 定位）。",
        }),
        telemetryMeta: { status: "error", maxLines },
      };
    }
    const resolved = this._resolveSafeArchiveFile(rawPath, context);
    if (!resolved.ok) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: resolved.error }),
        telemetryMeta: { status: "error", path: rawPath, maxLines },
      };
    }
    const startLineRaw = args?.startLine;
    const startLine =
      startLineRaw === undefined || startLineRaw === null
        ? 1
        : Math.trunc(Number(startLineRaw));
    if (!Number.isFinite(startLine) || startLine < 1) {
      return {
        ok: false,
        content: JSON.stringify({ ok: false, error: "startLine 必须为 >= 1 的整数行号" }),
        telemetryMeta: { status: "error", path: resolved.displayPath, maxLines },
      };
    }

    let rawText = "";
    try {
      rawText = fs.readFileSync(resolved.filePath, "utf8");
    } catch (err) {
      return {
        ok: false,
        content: JSON.stringify({
          ok: false,
          error: `读取归档文件失败: ${err instanceof Error ? err.message : String(err)}`,
        }),
        telemetryMeta: { status: "error", path: resolved.displayPath, startLine, maxLines },
      };
    }

    const lines = rawText.split(/\r?\n/);
    const totalLines = lines.length;
    if (startLine > totalLines) {
      return {
        ok: false,
        content: JSON.stringify({
          ok: false,
          outOfRange: true,
          path: resolved.displayPath,
          startLine,
          totalLines,
          error: `startLine (${startLine}) 超出文件总行数 (${totalLines})。`,
        }),
        telemetryMeta: {
          status: "out_of_range",
          path: resolved.displayPath,
          startLine,
          maxLines,
        },
      };
    }

    // 回溯查找当前行所属小节的 <!-- src:... session:... ts_start:... ts_end:... --> 元数据头与标题
    const startIdx = startLine - 1;
    let foundMeta = "";
    let foundHeading = "";
    let headingsSeen = 0;
    for (let i = startIdx; i >= 0; i -= 1) {
      const parsedMeta = parseArchiveSectionMeta(lines[i]);
      if (parsedMeta) {
        foundMeta = parsedMeta.raw;
        break;
      }
      if (/^#{1,4}\s+/.test(lines[i])) {
        headingsSeen += 1;
        if (!foundHeading) {
          foundHeading = lines[i].trim().replace(/^#{1,4}\s+/, "").trim();
        }
        if (headingsSeen >= 2) {
          break;
        }
      }
    }
    const headerParts = [];
    if (foundMeta) headerParts.push(foundMeta);
    if (foundHeading) headerParts.push(foundHeading);
    const sectionHeader =
      headerParts.length > 0 ? redactArchiveText(headerParts.join(" | ")).text : "";

    const slice = buildRedactedBoundedLines(
      lines,
      startIdx,
      Math.min(totalLines, startIdx + maxLines),
      contentCharBudget,
      charOffset
    );
    const endLine = slice.endIdx;
    const hasMore = slice.singleLineTruncated || endLine < totalLines;
    const nextStartLine = slice.singleLineTruncated ? startLine : hasMore ? endLine + 1 : null;

    return {
      ok: true,
      content: JSON.stringify(
        {
          ok: true,
          path: resolved.displayPath,
          startLine,
          endLine,
          totalLines,
          sectionHeader,
          ...(charOffset > 0 ? { charOffset } : {}),
          hasMore,
          nextStartLine,
          ...(slice.nextCharOffset !== null ? { nextCharOffset: slice.nextCharOffset } : {}),
          ...(slice.charTruncated ? { charTruncated: true } : {}),
          content: slice.content,
        },
        null,
        2
      ),
      telemetryMeta: {
        status: slice.charTruncated ? "truncated" : "ok",
        path: resolved.displayPath,
        startLine,
        maxLines,
      },
    };
  }

  /**
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runWriteOutputFile(args, context) {
    const rawName = String(args?.fileName || "").trim();
    const content = String(args?.content ?? "");
    if (!rawName || hasPathTraversal(rawName)) {
      return { ok: false, content: "Invalid output fileName (path traversal rejected)." };
    }
    const ext = path.extname(rawName).toLowerCase();
    if (!ALLOWED_OUTPUT_EXTENSIONS.has(ext)) {
      return {
        ok: false,
        content: `Unsupported output extension "${ext}" (allowed: .txt, .md, .csv, .json).`,
      };
    }

    const safeName = sanitizeSafeFileName(rawName, `output${ext}`);
    const outDir = path.resolve(context.outputDir);
    const privDirs = this.privateWorkspace?.getProtectedDirs?.() || [];
    if (privDirs.length > 0 && isPathInsidePrivateWorkspace(outDir, privDirs)) {
      return {
        ok: false,
        content: "Access denied: butler outputDir must be isolated from privateWorkspace.",
      };
    }
    fs.mkdirSync(outDir, { recursive: true });

    const stem = safeName.slice(0, safeName.length - ext.length).replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, "_") || "output";
    const fileId = `out_${crypto.randomUUID().slice(0, 8)}_${stem.slice(0, 40)}${ext}`;
    const targetPath = path.join(outDir, fileId);
    fs.writeFileSync(targetPath, content, { encoding: "utf8", mode: 0o600 });

    const verified = resolveControlledOutputPath(targetPath, outDir);
    if (!verified.ok) {
      return { ok: false, content: verified.error };
    }

    /** @type {import('../types.mjs').ButlerOutputFile} */
    const outputFile = {
      filePath: verified.resolvedPath,
      fileName: safeName,
      fileId: verified.fileId,
      fileUrl: `/api/attachments/out/${encodeURIComponent(verified.fileId)}`,
      mimeType: getMimeTypeForFile(ext),
      size: verified.size,
    };

    return {
      ok: true,
      content: `已生成受控输出文件 "${safeName}"（${verified.size} bytes）。`,
      outputFile,
    };
  }

  /**
   * 只读列举原生书库书籍与书签
   * @returns {ButlerToolCallResult}
   */
  _runListBooks() {
    if (!this.bookLibrary) {
      return { ok: false, content: "书库模块未挂载。" };
    }
    const books = this.bookLibrary.listBooks();
    if (books.length === 0) {
      return { ok: true, content: "书库目前为空（支持通过 WebChat 上传 .epub / .txt 或挂载 externalDir）。" };
    }
    const lines = books.map(
      (b) =>
        `- [${b.id}] 《${b.title}》（${b.format}，共 ${b.chapter_count} 章 ${b.paragraph_count} 段，当前书签：第 ${b.bookmark.chapter_index + 1} 章 第 ${b.bookmark.paragraph_index + 1} 段）`
    );
    return { ok: true, content: `本地书库列表：\n${lines.join("\n")}` };
  }

  /**
   * 只读查看单本书章节目录（chapterIndex / title / 段数 / 字数）与当前书签
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runListBookChapters(args) {
    if (!this.bookLibrary) {
      return { ok: false, content: "书库模块未挂载。" };
    }
    const bookQuery = typeof args?.book === "string" ? args.book.trim() : "";
    const limit =
      typeof args?.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
        ? args.limit
        : undefined;
    const offset =
      typeof args?.offset === "number" && Number.isFinite(args.offset) && args.offset >= 0
        ? args.offset
        : undefined;

    const res = this.bookLibrary.listBookChapters(bookQuery, { limit, offset });
    if (!res.ok) {
      return { ok: false, content: res.error || "查询书籍目录失败。" };
    }

    const bm = res.bookmark;
    const bmChapter = res.chapters.find((c) => c.chapterIndex === bm.chapter_index);
    const bmTitleSuffix = bmChapter ? `「${bmChapter.title}」` : "";
    const chapterLines = res.chapters.map((c) => {
      const marker = c.chapterIndex === bm.chapter_index ? " ← 当前书签" : "";
      return `- [chapterIndex=${c.chapterIndex}] ${c.title}（${c.paragraphCount} 段，约 ${c.charCount} 字）${marker}`;
    });

    const lines = [
      `《${res.book.title}》目录（ID=${res.book.id}，共 ${res.totalChapters} 章 ${res.book.paragraph_count} 段，本次展示 ${res.returnedCount} 章，起始偏移 ${res.offset}）：`,
      `当前书签：chapterIndex=${bm.chapter_index}（第 ${bm.chapter_index + 1} 章${bmTitleSuffix}），paragraphIndex=${bm.paragraph_index}（第 ${bm.paragraph_index + 1} 段）`,
      ...(chapterLines.length > 0 ? chapterLines : ["（该书暂无章节记录）"]),
    ];
    if (res.truncated) {
      lines.push(
        `（目录未完，后续章节可传 offset=${res.offset + res.returnedCount} 继续查看）`
      );
    }
    return { ok: true, content: lines.join("\n") };
  }

  /**
   * 只读读书工具：按「章 + 段」书签提取下一小段，或按 chapterIndex / paragraphIndex / chapterTitle / resetBookmark 精准跳转
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runReadBookPassage(args) {
    if (!this.bookLibrary) {
      return { ok: false, content: "书库模块未挂载。" };
    }
    const bookQuery = typeof args?.book === "string" ? args.book.trim() : "";
    const paragraphs =
      typeof args?.paragraphs === "number" && Number.isFinite(args.paragraphs) && args.paragraphs > 0
        ? args.paragraphs
        : undefined;
    const advanceBookmark = args?.advanceBookmark !== false;
    const chapterIndex =
      args?.chapterIndex !== undefined && args?.chapterIndex !== null
        ? Number(args.chapterIndex)
        : undefined;
    const paragraphIndex =
      args?.paragraphIndex !== undefined && args?.paragraphIndex !== null
        ? Number(args.paragraphIndex)
        : undefined;
    const chapterTitle =
      typeof args?.chapterTitle === "string" && args.chapterTitle.trim()
        ? args.chapterTitle.trim()
        : undefined;
    const resetBookmark = args?.resetBookmark === true;

    const res = this.bookLibrary.readNextPassage(bookQuery, {
      paragraphs,
      advanceBookmark,
      ...(chapterIndex !== undefined ? { chapterIndex } : {}),
      ...(paragraphIndex !== undefined ? { paragraphIndex } : {}),
      ...(chapterTitle !== undefined ? { chapterTitle } : {}),
      ...(resetBookmark ? { resetBookmark: true } : {}),
    });
    if (!res.ok) {
      return { ok: false, content: res.error || "读取书库失败。" };
    }

    const totalChapters = res.totalChapters ?? res.book?.chapter_count ?? 0;
    const ci = res.chapterIndex ?? 0;
    const pi = res.startParagraphIndex ?? 0;

    if (res.finished) {
      return {
        ok: true,
        content: `《${res.book?.title}》已读至全书末尾（当前位置：chapterIndex=${ci}，paragraphIndex=${pi}，全书共 ${totalChapters} 章）。如需重读可传 resetBookmark=true，或先调 list_book_chapters 再传 chapterIndex 跳章。`,
      };
    }

    const segLines = (res.segments || []).map((s, idx) => `${idx + 1}. ${s}`).join("\n");
    const bmCi = res.bookmark?.chapter_index ?? 0;
    const bmPi = res.bookmark?.paragraph_index ?? 0;
    const bookmarkLine = advanceBookmark
      ? `最新书签已更新至：chapterIndex=${bmCi}（第 ${bmCi + 1} 章），paragraphIndex=${bmPi}（第 ${bmPi + 1} 段）`
      : `书签未更新（advanceBookmark=false），当前书签仍为：chapterIndex=${bmCi}（第 ${bmCi + 1} 章），paragraphIndex=${bmPi}（第 ${bmPi + 1} 段）`;

    const lines = [
      `书名：《${res.book?.title}》｜位置：chapterIndex=${ci}（第 ${ci + 1}/${totalChapters} 章）「${res.chapterTitle}」，paragraphIndex=${pi}（第 ${pi + 1} 段起）`,
      ...(res.matchedChapterNote ? [`章节匹配说明：${res.matchedChapterNote}`] : []),
      `推荐语音提示：${res.recommendedVoice}（可按氛围选 [voice: 温柔] 或 [voice: 轻声]；单次念书语音不超过 3 条，按整段朗读严禁切碎）`,
      `朗读充实段落（${(res.segments || []).length} 条）：`,
      segLines,
      bookmarkLine,
    ];
    return {
      ok: true,
      content: lines.join("\n"),
    };
  }

  /**
   * 将白名单 inboxDir 中已有的 .epub / .txt 按哈希去重收入应用书架
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runImportInboxBook(args) {
    if (!this.bookLibrary) {
      return { ok: false, content: "书库模块未挂载。" };
    }
    const rawTarget = String(args?.path || args?.fileName || "").trim();
    if (!rawTarget) {
      return { ok: false, content: "请指定 inboxDir 中的文件名（fileName）或路径（path）。" };
    }

    const inboxDir = this.getInboxDir();
    const candidate = path.isAbsolute(rawTarget)
      ? path.resolve(rawTarget)
      : path.resolve(inboxDir, rawTarget.replace(/\\/g, "/").replace(/^\.\//, ""));

    const excludedDirs = [
      ...(this.privateWorkspace ? this.privateWorkspace.getProtectedDirs() : []),
      ...(this.store?.dbPath && this.store.dbPath !== ":memory:"
        ? [path.join(path.dirname(path.resolve(this.store.dbPath)), "cleared-backups")]
        : []),
    ];

    const safePath = resolveWhitelistedReadPath(candidate, [inboxDir], excludedDirs);
    if (!safePath) {
      return {
        ok: false,
        content: "访问被拒绝：目标文件必须严格位于白名单 inboxDir 目录内且存在。",
      };
    }

    const displayName = path.basename(safePath);
    const ext = path.extname(displayName).toLowerCase();
    if (ext !== ".epub" && ext !== ".txt") {
      return {
        ok: false,
        content: `不支持收入书架的格式 "${ext || "(无)"}"（仅支持 .epub 或 .txt）。`,
      };
    }

    try {
      const buf = fs.readFileSync(safePath);
      const ingested = this.bookLibrary.ingestUpload(buf, displayName, {
        title: typeof args?.title === "string" && args.title.trim() ? args.title.trim() : undefined,
      });
      if (!ingested.ok) {
        return { ok: false, content: ingested.error || "收入书架失败。" };
      }
      const b = ingested.book;
      return {
        ok: true,
        content: ingested.deduplicated
          ? `《${b.title}》已在书架中（同内容去重复用，ID=${b.id}，共 ${b.chapter_count} 章）。`
          : `已收入书架：《${b.title}》（ID=${b.id}，${b.format}，共 ${b.chapter_count} 章 ${b.paragraph_count} 段）。`,
      };
    } catch (err) {
      return {
        ok: false,
        content: `收入书架失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserStatus() {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    try {
      const st = await this.cdpBrowser.getStatus();
      if (!st.ok) {
        return { ok: false, content: `CDP 浏览器当前不可用：${st.reason}` };
      }
      const tabLines =
        st.tabs.length > 0
          ? st.tabs
              .map(
                (t, i) =>
                  `${i + 1}. [${t.id}]${t.active ? " *" : ""} ${t.title} — ${t.hiddenPrivate ? t.url : sanitizeBrowserLogUrl(t.url)}`
              )
              .join("\n")
          : "（当前无打开的业务标签页）";
      return {
        ok: true,
        content: `CDP 浏览器在线：${st.browserVersion}（共 ${st.tabCount} 个标签页）\n${tabLines}`,
      };
    } catch (err) {
      return {
        ok: false,
        content: `查询浏览器状态失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} [context]
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserOpen(args, context) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    const rawUrl = String(args?.url || "");
    const requestedOpenKey = normalizeBrowserOpenKey(rawUrl);
    const openState = context?.browserOpenState;
    if (
      !args?.newTab &&
      requestedOpenKey &&
      openState?.openKey &&
      openState.openKey === requestedOpenKey &&
      (!args?.tabId || !openState.tabId || args.tabId === openState.tabId)
    ) {
      const safeUrl = sanitizeBrowserLogUrl(rawUrl);
      this.logger.info(
        formatStructuredLog("butler/browser-open", {
          ok: true,
          skippedDuplicateOpen: true,
          url: safeUrl,
          tabId: openState.tabId || "",
        })
      );
      return {
        ok: true,
        skippedDuplicateOpen: true,
        content: `当前标签页已停留在该页面（${safeUrl}），请直接调 browser_read_images 或 browser_snapshot，不要重复 open。`,
      };
    }

    try {
      const res = await this.cdpBrowser.openUrl({
        url: rawUrl,
        newTab: Boolean(args?.newTab),
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "打开网页失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-open", {
            ok: false,
            url: sanitizeBrowserLogUrl(rawUrl),
            reason: sanitizeLogText(errMsg, 100),
          })
        );
        return { ok: false, content: errMsg };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url || rawUrl);
      if (res.skippedDuplicateOpen) {
        this.logger.info(
          formatStructuredLog("butler/browser-open", {
            ok: true,
            skippedDuplicateOpen: true,
            url: safeUrl,
            tabId: res.tabId || "",
          })
        );
        return {
          ok: true,
          skippedDuplicateOpen: true,
          content:
            res.duplicateOpenNotice ||
            `当前标签页已停留在该页面（${safeUrl}），请直接调 browser_read_images 或 browser_snapshot，不要重复 open。`,
        };
      }
      if (res.riskControlBlocked) {
        if (openState && (!openState.tabId || !res.tabId || openState.tabId === res.tabId)) {
          openState.openKey = "";
        }
        this.logger.warn(
          formatStructuredLog("butler/browser-open", {
            ok: false,
            riskControlBlocked: true,
            signal: sanitizeLogText(res.riskControlSignal || "risk_control", 40),
            url: safeUrl,
            tabId: res.tabId || "",
          })
        );
        return {
          ok: false,
          riskControlBlocked: true,
          content: `【风控硬停】${res.riskControlNotice || RISK_CONTROL_HARD_STOP_NOTICE}\n命中信号：${res.riskControlSignal || "risk_control"}\nURL：${safeUrl}\n标签页 ID：${res.tabId}`,
        };
      }
      if (typeof res.bodyTextLength === "number" && res.bodyTextLength === 0) {
        this.logger.warn(
          formatStructuredLog("butler/browser-open", {
            ok: false,
            code: "EMPTY_BODY",
            url: sanitizeBrowserLogUrl(res.url || rawUrl),
            tabId: res.tabId || "",
            title: sanitizeLogText(res.title || "", 60),
            bodyTextLength: 0,
          })
        );
        return {
          ok: false,
          content: `打开网页后正文为空（可能为 SPA 未渲染完成、需要登录或被拦截），未返回有效内容。\nURL：${safeUrl}\n标签页 ID：${res.tabId}`,
        };
      }
      if (openState) {
        openState.openKey = normalizeBrowserOpenKey(res.url || rawUrl);
        openState.tabId = res.tabId || "";
        openState.title = res.title || "";
      }
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      const retries = typeof res.retries === "number" ? res.retries : 0;
      const footerStripped = Boolean(res.footerStripped);
      const lines = [
        `已打开网页：${res.title}`,
        `URL：${safeUrl}`,
        `标签页 ID：${res.tabId}`,
        `诊断：waitMs=${waitMs}, retries=${retries}, footerStripped=${footerStripped}`,
        "（页面已打开，返回地址已脱敏省略查询参数；续读/操作请直接调用 browser_read_images 等工具，严禁把脱敏后的无参数 URL 重新传给 browser_open）",
      ];
      if (res.authNotice) {
        lines.push(`登录态提示：${res.authNotice}`);
      }
      return { ok: true, content: lines.join("\n") };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-open", {
          ok: false,
          url: sanitizeBrowserLogUrl(rawUrl),
          reason: sanitizeLogText(errMsg, 100),
        })
      );
      return {
        ok: false,
        content: `打开网页被拦截或失败：${errMsg}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserSnapshot(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.snapshotPage({
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
        maxChars: typeof args?.maxChars === "number" ? args.maxChars : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "提取页面正文失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-snapshot", {
            ok: false,
            tabId: typeof args?.tabId === "string" ? args.tabId : "",
            reason: sanitizeLogText(errMsg, 100),
          })
        );
        return { ok: false, content: errMsg };
      }
      const bodyText = String(res.text || "").trim();
      const safeSnapUrl = sanitizeBrowserLogUrl(res.url || "");
      if (res.riskControlBlocked) {
        this.logger.warn(
          formatStructuredLog("butler/browser-snapshot", {
            ok: false,
            riskControlBlocked: true,
            signal: sanitizeLogText(res.riskControlSignal || "risk_control", 40),
            url: safeSnapUrl,
            tabId: res.tabId || "",
          })
        );
        return {
          ok: false,
          riskControlBlocked: true,
          content: `【风控硬停】${res.riskControlNotice || RISK_CONTROL_HARD_STOP_NOTICE}\n命中信号：${res.riskControlSignal || "risk_control"}\nURL：${safeSnapUrl}\n标签页 ID：${res.tabId}`,
        };
      }
      if (!bodyText) {
        this.logger.warn(
          formatStructuredLog("butler/browser-snapshot", {
            ok: false,
            code: "EMPTY_BODY",
            url: safeSnapUrl,
            tabId: res.tabId || "",
            title: sanitizeLogText(res.title || "", 60),
            totalChars: Number(res.totalChars || 0),
          })
        );
        return {
          ok: false,
          content: `提取页面正文为空（可能为 SPA 未渲染完成、需要登录或被拦截），未返回有效内容。\nURL：${safeSnapUrl}\n标签页 ID：${res.tabId}`,
        };
      }
      const linkLines =
        res.links.length > 0
          ? `\n\n[可见链接（如需翻页请用 browser_open 打开对应链接）]\n${res.links
              .slice(0, 15)
              .map((l, i) => `${i + 1}. ${l.text} -> ${l.href}`)
              .join("\n")}`
          : "";
      const refElements = Array.isArray(res.elements) ? res.elements.slice(0, 30) : [];
      const refLines =
        refElements.length > 0
          ? `\n\n[可交互元素引用（可供 browser_click / browser_type 使用）]\n${refElements
              .map((el) => {
                const tagDesc = el.type ? `<${el.tag} type="${el.type}">` : `<${el.tag}>`;
                const roleDesc = el.role ? ` role="${el.role}"` : "";
                const labelParts = [];
                if (el.text) labelParts.push(el.text);
                if (el.placeholder && el.placeholder !== el.text) {
                  labelParts.push(`placeholder="${el.placeholder}"`);
                }
                if (el.ariaLabel && el.ariaLabel !== el.text && el.ariaLabel !== el.placeholder) {
                  labelParts.push(`aria="${el.ariaLabel}"`);
                }
                if (el.isPassword) {
                  labelParts.push("(密码框，禁止自动输入)");
                }
                return `[ref=${el.ref}] ${tagDesc}${roleDesc}${labelParts.length > 0 ? ` ${labelParts.join(" · ")}` : ""}`;
              })
              .join("\n")}`
          : "";
      const safeUrl = sanitizeBrowserLogUrl(res.url || "");
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      const retries = typeof res.retries === "number" ? res.retries : 0;
      const footerStripped = Boolean(res.footerStripped);
      const fallbackSuffix = res.footerStripFallback
        ? `, footerStripFallback=${res.footerStripFallback}`
        : "";
      const diagLine = `\n[诊断: waitMs=${waitMs}, retries=${retries}, footerStripped=${footerStripped}${fallbackSuffix}]`;
      const authLine = res.authNotice ? `\n[登录态提示：${res.authNotice}]` : "";
      const truncLine = res.truncated
        ? `（已按上限截断，原文共 ${res.totalChars} 字）`
        : `（共 ${res.totalChars} 字）`;
      return {
        ok: true,
        content: `[网页正文 | ${res.title} | ${safeUrl} ${truncLine}]${diagLine}${authLine}\n${bodyText}${refLines}${linkLines}`,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-snapshot", {
          ok: false,
          tabId: typeof args?.tabId === "string" ? args.tabId : "",
          reason: sanitizeLogText(errMsg, 100),
        })
      );
      return {
        ok: false,
        content: `提取页面正文失败：${errMsg}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserNavigate(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.navigate({
        action: String(args?.action || ""),
        direction: typeof args?.direction === "string" ? /** @type {any} */ (args.direction) : undefined,
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        return { ok: false, content: res.error || "浏览器导航失败。" };
      }
      const safeUrl = res.url ? sanitizeBrowserLogUrl(res.url) : "";
      return {
        ok: true,
        content: `已完成只读导航动作 ${res.action}${safeUrl ? `（当前 URL：${safeUrl}）` : ""}${res.tabId ? `（标签页：${res.tabId}）` : ""}。`,
      };
    } catch (err) {
      return {
        ok: false,
        content: `浏览器导航失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserScreenshot(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.takeScreenshot({
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        return { ok: false, content: res.error || "页面截图失败。" };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url);
      const screenshotMeta = {
        filePath: String(res.filePath || ""),
        mimeType: "image/png",
        size: Number(res.size || 0),
        source: /** @type {'browser_screenshot'} */ ("browser_screenshot"),
      };
      return {
        ok: true,
        content: `已保存当前页面截图（仅临时路径，未落盘数据库）：${res.filePath}（${res.size} bytes，URL：${safeUrl}）。`,
        screenshotMeta,
        ephemeralImages: [
          {
            filePath: screenshotMeta.filePath,
            mimeType: screenshotMeta.mimeType,
            size: screenshotMeta.size,
            source: "browser_screenshot",
            label: `网页截图 (${safeUrl})`,
          },
        ],
      };
    } catch (err) {
      return {
        ok: false,
        content: `页面截图失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} [context]
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserReadImages(args, context) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器只读能力未启用或未挂载。" };
    }
    const rawStartIndex =
      args?.startIndex !== undefined && Number.isFinite(Number(args.startIndex))
        ? Math.trunc(Number(args.startIndex))
        : 1;
    const safeStartIndex = Math.max(1, rawStartIndex);
    const requestedLimitRaw =
      args?.limit !== undefined && Number.isFinite(Number(args.limit))
        ? Math.trunc(Number(args.limit))
        : args?.maxImages !== undefined && Number.isFinite(Number(args.maxImages))
          ? Math.trunc(Number(args.maxImages))
          : DEFAULT_MAX_PAGE_IMAGES;
    const safeLimit = Math.max(
      1,
      Math.min(HARD_MAX_PAGE_IMAGES, requestedLimitRaw || DEFAULT_MAX_PAGE_IMAGES)
    );

    try {
      const extracted = await this.cdpBrowser.extractPageImageUrls({
        startIndex: safeStartIndex,
        limit: safeLimit,
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!extracted.ok) {
        const errMsg = extracted.error || "提取页面图片地址失败。";
        this.logger.warn(
          formatStructuredLog("butler/read-images", {
            ok: false,
            reason: sanitizeLogText(errMsg, 120),
          })
        );
        return { ok: false, content: errMsg };
      }

      const safePageUrl = sanitizeBrowserLogUrl(extracted.url || extracted.rawUrl || "");
      if (extracted.riskControlBlocked) {
        this.logger.warn(
          formatStructuredLog("butler/read-images", {
            ok: false,
            riskControlBlocked: true,
            signal: sanitizeLogText(extracted.riskControlSignal || "risk_control", 40),
            url: safePageUrl,
          })
        );
        return {
          ok: false,
          riskControlBlocked: true,
          content: `【风控硬停】${extracted.riskControlNotice || RISK_CONTROL_HARD_STOP_NOTICE}\n命中信号：${extracted.riskControlSignal || "risk_control"}\n来源页面：${safePageUrl}`,
          ephemeralImages: [],
        };
      }

      const candidateUrls = Array.isArray(extracted.imageUrls) ? extracted.imageUrls : [];
      const totalFound = Math.max(0, Math.trunc(Number(extracted.totalFound) || 0));
      const effectiveTotal = Math.max(
        candidateUrls.length,
        Math.min(
          HARD_MAX_PAGE_IMAGES,
          Math.trunc(Number(extracted.effectiveTotal ?? totalFound) || 0)
        )
      );
      const cappedOverLimit =
        extracted.cappedOverLimit !== undefined && Number.isFinite(Number(extracted.cappedOverLimit))
          ? Math.max(0, Math.trunc(Number(extracted.cappedOverLimit)))
          : Math.max(0, totalFound - effectiveTotal);
      const skippedDuplicate = Math.max(0, Math.trunc(Number(extracted.skippedDuplicate) || 0));

      if (effectiveTotal === 0) {
        this.logger.info(
          formatStructuredLog("butler/read-images", {
            ok: true,
            url: safePageUrl,
            totalFound: 0,
            effectiveTotal: 0,
            cappedOverLimit: 0,
            skippedDuplicate,
            startIndex: safeStartIndex,
            limit: safeLimit,
            loaded: 0,
            skippedSmallOrMeta: extracted.skippedSmallOrMeta || 0,
          })
        );
        return {
          ok: true,
          content: `当前页面（${safePageUrl}）未发现可读取的正文内容图片（已过滤头像/图标/小图 ${extracted.skippedSmallOrMeta || 0} 处）。`,
          ephemeralImages: [],
        };
      }

      if (safeStartIndex > effectiveTotal || candidateUrls.length === 0) {
        const capNote =
          totalFound > effectiveTotal
            ? `（页面共发现 ${totalFound} 张，单页上限支持读取前 ${effectiveTotal} 张）`
            : "";
        this.logger.info(
          formatStructuredLog("butler/read-images", {
            ok: true,
            url: safePageUrl,
            totalFound,
            effectiveTotal,
            cappedOverLimit,
            skippedDuplicate,
            startIndex: safeStartIndex,
            limit: safeLimit,
            loaded: 0,
            outOfRange: true,
          })
        );
        return {
          ok: true,
          content: `当前页面（${safePageUrl}）共可读取 ${effectiveTotal} 张内容图${capNote}，请求的起始序号 startIndex=${safeStartIndex} 超出范围，本次读取 0 张。`,
          ephemeralImages: [],
        };
      }

      const browserCfg =
        typeof this.cdpBrowser.getEffectiveConfig === "function"
          ? this.cdpBrowser.getEffectiveConfig()
          : { allowPrivateHosts: false };

      const fetched = await fetchControlledBrowserImages(candidateUrls, {
        startIndex: safeStartIndex,
        allowPrivateHosts: browserCfg.allowPrivateHosts === true,
        dnsLookup: this.cdpBrowser.dnsLookup,
        fetchImpl: this.cdpBrowser.fetchImpl ?? globalThis.fetch,
        referer: extracted.rawUrl || undefined,
      });

      const rangeStart = safeStartIndex;
      const rangeEnd = safeStartIndex + candidateUrls.length - 1;
      const remaining = Math.max(0, effectiveTotal - rangeEnd);
      const statusSummary = formatBrowserImageStatusSummary(fetched.statuses);

      const rangeLabel = rangeStart === rangeEnd ? `第 ${rangeStart} 张` : `第 ${rangeStart}–${rangeEnd} 张`;
      const remainingHint =
        remaining > 0
          ? `，剩余第 ${rangeEnd + 1}${rangeEnd + 1 === effectiveTotal ? "" : `–${effectiveTotal}`} 张可传 startIndex=${rangeEnd + 1} 分批续读`
          : "，已读完本页全部可读内容图";
      const capSuffix =
        totalFound > effectiveTotal
          ? `（页面共发现 ${totalFound} 张，单页上限 ${HARD_MAX_PAGE_IMAGES} 张）`
          : "";

      const lines = [
        `本次读取${rangeLabel}（共 ${effectiveTotal} 张${capSuffix}）${remainingHint}。来源页面：${safePageUrl}（已过滤头像/图标/小图 ${extracted.skippedSmallOrMeta || 0} 处）。成功加载 ${fetched.images.length} 张（共 ${fetched.totalBytes} bytes，仅本轮临时供视觉识别，不落盘不外发），跳过 ${fetched.skipped.length} 张。`,
      ];
      if (statusSummary) {
        lines.push(`逐图状态：${statusSummary}`);
      }
      if (fetched.skipped.length > 0) {
        const skipLines = fetched.skipped
          .slice(0, 9)
          .map((s) => `- 第 ${s.pageIndex} 张（${s.url || "未知地址"}）：${s.reason}`);
        lines.push("跳过详情：\n" + skipLines.join("\n"));
      }

      if (fetched.images.length === 0) {
        this.logger.info(
          formatStructuredLog("butler/read-images", {
            ok: false,
            url: safePageUrl,
            totalFound,
            effectiveTotal,
            cappedOverLimit,
            skippedDuplicate,
            range: `${rangeStart}-${rangeEnd}`,
            remaining,
            loaded: 0,
            skippedFetch: fetched.skipped.length,
            skippedSmallOrMeta: extracted.skippedSmallOrMeta || 0,
            totalBytes: fetched.totalBytes,
            items: statusSummary,
          })
        );
        return {
          ok: false,
          content: lines.join("\n"),
          ephemeralImages: [],
        };
      }

      // 若注入了当批转录回调（由 ButlerRunner 提供），当场单次无工具视觉转录为纯文本并写回 tool 结果，
      // 不再向 pendingEphemeralImages 压入大图，从根源消除多批乒乓丢图。
      if (typeof context?.transcribeBrowserImages === "function") {
        const tr = await context.transcribeBrowserImages({
          ephemeralImages: fetched.images,
          rangeLabel,
          totalCount: effectiveTotal,
          timeoutMs: context.visionTimeoutMs,
        });
        const transcribedChars = tr?.ok ? String(tr.text || "").length : 0;
        const transcribeMs = Math.max(0, Math.round(Number(tr?.durationMs) || 0));

        this.logger.info(
          formatStructuredLog("butler/read-images", {
            ok: Boolean(tr?.ok),
            url: safePageUrl,
            totalFound,
            effectiveTotal,
            cappedOverLimit,
            skippedDuplicate,
            range: `${rangeStart}-${rangeEnd}`,
            remaining,
            loaded: fetched.images.length,
            skippedFetch: fetched.skipped.length,
            skippedSmallOrMeta: extracted.skippedSmallOrMeta || 0,
            totalBytes: fetched.totalBytes,
            transcribedChars,
            transcribeMs,
            items: statusSummary,
          })
        );

        if (tr?.ok) {
          lines.push(
            `\n【本批原图客观抄录（${rangeLabel}，已转为纯文本保留在当前上下文，严禁重复调用此区间）】\n${tr.text}`
          );
          return {
            ok: true,
            content: lines.join("\n"),
            ephemeralImages: [],
            visionTranscribed: true,
          };
        }

        const failReason = tr?.error || "上游视觉模型未能完成本批转录";
        lines.push(
          `\n【本批视觉转录失败（${rangeLabel}）】${failReason}（不影响其他已成功抄录批次；请如实告知用户本批未能读成，严禁编造图里没看到的配方或步骤。）`
        );
        return {
          ok: false,
          content: lines.join("\n"),
          ephemeralImages: [],
        };
      }

      this.logger.info(
        formatStructuredLog("butler/read-images", {
          ok: true,
          url: safePageUrl,
          totalFound,
          effectiveTotal,
          cappedOverLimit,
          skippedDuplicate,
          range: `${rangeStart}-${rangeEnd}`,
          remaining,
          loaded: fetched.images.length,
          skippedFetch: fetched.skipped.length,
          skippedSmallOrMeta: extracted.skippedSmallOrMeta || 0,
          totalBytes: fetched.totalBytes,
          items: statusSummary,
        })
      );

      return {
        ok: true,
        content: lines.join("\n"),
        ephemeralImages: fetched.images,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/read-images", {
          ok: false,
          reason: sanitizeLogText(errMsg, 120),
        })
      );
      return {
        ok: false,
        content: `批量读取页面图片失败：${sanitizeLogText(errMsg, 160)}`,
      };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserClick(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.clickElement({
        ref: typeof args?.ref === "string" ? args.ref : undefined,
        selector: typeof args?.selector === "string" ? args.selector : undefined,
        text: typeof args?.text === "string" ? args.text : undefined,
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "点击页面元素失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-click", {
            ok: false,
            action: "click",
            reason: sanitizeLogText(errMsg, 120),
          })
        );
        return { ok: false, content: errMsg };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url || "");
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      return {
        ok: true,
        content: [
          `已点击元素${res.targetLabel ? `「${res.targetLabel}」` : ""}${res.navigated ? "（页面已跳转）" : ""}。`,
          `页面标题：${res.title || "(无标题)"}`,
          `当前 URL：${safeUrl}`,
          `诊断：action=click, waitMs=${waitMs}, url=${safeUrl}`,
        ].join("\n"),
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-click", {
          ok: false,
          action: "click",
          reason: sanitizeLogText(errMsg, 120),
        })
      );
      return { ok: false, content: `点击页面元素被拦截或失败：${errMsg}` };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserType(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.typeText({
        ref: typeof args?.ref === "string" ? args.ref : undefined,
        selector: typeof args?.selector === "string" ? args.selector : undefined,
        text: typeof args?.text === "string" ? args.text : "",
        clear: args?.clear !== false,
        submit: args?.submit === true,
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "输入框填入文本失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-type", {
            ok: false,
            action: "type",
            reason: sanitizeLogText(errMsg, 120),
          })
        );
        return { ok: false, content: errMsg };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url || "");
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      return {
        ok: true,
        content: [
          `已输入 ${res.textLength} 个字符${res.submitted ? "并派发 Enter 提交" : ""}${res.navigated ? "（页面已跳转）" : ""}。`,
          ...(res.title ? [`页面标题：${res.title}`] : []),
          `当前 URL：${safeUrl}`,
          `诊断：action=type, waitMs=${waitMs}, submitted=${Boolean(res.submitted)}, url=${safeUrl}`,
        ].join("\n"),
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-type", {
          ok: false,
          action: "type",
          reason: sanitizeLogText(errMsg, 120),
        })
      );
      return { ok: false, content: `输入文本被拦截或失败：${errMsg}` };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserPress(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.pressKey({
        key: String(args?.key || ""),
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "派发按键失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-press", {
            ok: false,
            action: "press",
            reason: sanitizeLogText(errMsg, 120),
          })
        );
        return { ok: false, content: errMsg };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url || "");
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      return {
        ok: true,
        content: [
          `已派发按键 ${res.key}${res.navigated ? "（页面已跳转）" : ""}。`,
          `当前 URL：${safeUrl}`,
          `诊断：action=press, key=${res.key}, waitMs=${waitMs}, url=${safeUrl}`,
        ].join("\n"),
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-press", {
          ok: false,
          action: "press",
          reason: sanitizeLogText(errMsg, 120),
        })
      );
      return { ok: false, content: `派发按键被拦截或失败：${errMsg}` };
    }
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runBrowserScroll(args) {
    if (!this.cdpBrowser || !this.cdpBrowser.isEnabled()) {
      return { ok: false, content: "CDP 浏览器能力未启用或未挂载。" };
    }
    try {
      const res = await this.cdpBrowser.scrollPage({
        direction: typeof args?.direction === "string" ? /** @type {any} */ (args.direction) : undefined,
        deltaY: typeof args?.deltaY === "number" ? args.deltaY : undefined,
        repeat: typeof args?.repeat === "number" ? args.repeat : undefined,
        waitMs: typeof args?.waitMs === "number" ? args.waitMs : undefined,
        tabId: typeof args?.tabId === "string" ? args.tabId : undefined,
      });
      if (!res.ok) {
        const errMsg = res.error || "滚动页面失败。";
        this.logger.warn(
          formatStructuredLog("butler/browser-scroll", {
            ok: false,
            action: "scroll",
            reason: sanitizeLogText(errMsg, 120),
          })
        );
        return { ok: false, content: errMsg };
      }
      const safeUrl = sanitizeBrowserLogUrl(res.url || "");
      const waitMs = typeof res.waitMs === "number" ? res.waitMs : 0;
      return {
        ok: true,
        content: [
          `已完成向${res.direction === "up" ? "上" : "下"}滚动 ${res.repeat} 次（scrollY: ${res.before?.scrollY ?? 0} → ${res.after?.scrollY ?? 0}，scrollHeight: ${res.before?.scrollHeight ?? 0} → ${res.after?.scrollHeight ?? 0}${res.reachedBottom ? "，疑似已到底" : ""}）。`,
          `当前 URL：${safeUrl}`,
          `诊断：action=scroll, repeat=${res.repeat}, waitMs=${waitMs}, reachedBottom=${Boolean(res.reachedBottom)}, url=${safeUrl}`,
        ].join("\n"),
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        formatStructuredLog("butler/browser-scroll", {
          ok: false,
          action: "scroll",
          reason: sanitizeLogText(errMsg, 120),
        })
      );
      return { ok: false, content: `滚动页面被拦截或失败：${errMsg}` };
    }
  }

  /**
   * 经 butler 按记忆 ID 精确直查（xiangchu-mem）
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runGetMemory(args) {
    if (!this.memoryClient) {
      return { ok: false, content: "只读记忆客户端未挂载。" };
    }
    const rawId = args?.id ?? args?.memoryId ?? args?.memory_id ?? "";
    const idStr = String(rawId).trim();
    if (!idStr) {
      return { ok: false, content: "请提供要查询的记忆 ID（id）。" };
    }
    if (typeof this.memoryClient.getMemoryById !== "function") {
      return {
        ok: false,
        content: `当前只读记忆客户端暂不支持按 ID（${idStr}）精确直查，请改用 list_memories 查看目录或按关键词 recall_memory（切勿误判为库里没有这条）。`,
      };
    }
    const res = await this.memoryClient.getMemoryById(idStr);
    if (!res.configured) {
      return { ok: false, content: "长期记忆库未配置。" };
    }
    if (!res.ok) {
      return {
        ok: false,
        content: `按 ID（${res.id || idStr}）直查记忆失败：${res.reason || "服务不可用或不支持按 ID 查询"}`,
      };
    }
    if (!res.found || !res.record) {
      return {
        ok: true,
        content: `已向长期记忆库按 ID（${res.id || idStr}）精确核查，库中不存在该 ID 的记录。`,
      };
    }
    const r = res.record;
    const p0DetailLines = [
      ...(r.evidenceKind ? [`证据类型：${r.evidenceKind}`] : []),
      ...(r.timePrecision
        ? [
            `时间精度：${r.timePrecision}${r.canExpressExactDate === false ? "（不可直报精确日期）" : ""}`,
          ]
        : r.canExpressExactDate === false
          ? ["时间精度：不可直报精确日期"]
          : []),
      ...(r.evidenceRef ? [`证据锚点：${r.evidenceRef}`] : []),
      ...(r.isSuperseded === true || r.supersededBy !== undefined
        ? [
            `替代状态：已被替代${r.supersededBy !== undefined ? `（supersededBy=${r.supersededBy}）` : ""}`,
          ]
        : []),
      ...(r.isExpired === true ? ["时效状态：已过期"] : []),
    ];
    if (res.catalogOnly) {
      const catalogLines = [
        `[记忆目录元数据 ID:${r.id}（只读，服务端暂不支持 get 正文直查）]`,
        ...(r.canExpressExactDate === false
          ? []
          : [`日期：${r.date || r.shortDate || "未标"}`]),
        `标题：${r.title || r.snippet || "（无摘要）"}`,
        `来源：${r.source || "未标注"}`,
        ...p0DetailLines,
        `说明：${res.reason || "如需全文请按标题关键词调用 recall_memory 或读取对应存档文件。"}`,
      ];
      return {
        ok: true,
        content: catalogLines.join("\n").trim(),
      };
    }
    const lines = [
      `[长期记忆 ID:${r.id}（只读）]`,
      ...(r.canExpressExactDate === false ? [] : r.date ? [`日期：${r.date}`] : []),
      ...(r.title ? [`标题：${r.title}`] : []),
      ...(r.source ? [`来源：${r.source}`] : []),
      ...p0DetailLines,
      "",
      r.body || r.snippet || "（无正文）",
    ];
    return {
      ok: true,
      content: lines.join("\n").trim(),
    };
  }

  /**
   * 格式化 P0 字段为简洁内联标注（老 daemon 无 P0 字段时返回空串）
   * @param {Record<string, any>} rec
   * @returns {string}
   */
  _formatMemV2P0InlineTags(rec) {
    if (!rec || typeof rec !== "object") return "";
    const tags = [];
    if (rec.evidenceKind) tags.push(`证据:${rec.evidenceKind}`);
    if (rec.timePrecision) {
      tags.push(
        `精度:${rec.timePrecision}${rec.canExpressExactDate === false ? "(勿报精确日期)" : ""}`
      );
    } else if (rec.canExpressExactDate === false) {
      tags.push("勿报精确日期");
    }
    if (rec.evidenceRef) tags.push(`锚点:${rec.evidenceRef}`);
    if (rec.isSuperseded === true || rec.supersededBy !== undefined) {
      tags.push(
        `已被替代${rec.supersededBy !== undefined ? `(by=${rec.supersededBy})` : ""}`
      );
    }
    if (rec.isExpired === true) tags.push("已过期");
    return tags.length > 0 ? ` [${tags.join(" | ")}]` : "";
  }

  /**
   * 经 butler 主动发起只读长期记忆检索（xiangchu-mem）
   * 若显式传入 id 或 query 为纯 ID 引用（如 "62" / "#62" / "ID:62" / "第62条"），自动路由至 get_memory。
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runRecallMemory(args) {
    if (!this.memoryClient) {
      return { ok: false, content: "只读记忆客户端未挂载。" };
    }
    const explicitId = args?.id ?? args?.memoryId ?? args?.memory_id;
    if (explicitId !== undefined && explicitId !== null && String(explicitId).trim() !== "") {
      return this._runGetMemory({ id: explicitId });
    }
    const query = String(args?.query || "").trim();
    if (!query) {
      return { ok: false, content: "请提供要检索的记忆关键词 query（或按 ID 直查请传 id）。" };
    }
    const idQueryMatch = query.match(/^(?:id\s*[:：]\s*|#\s*|记忆\s*(?:id\s*[:：]?\s*)?|第\s*)?(\d+)(?:\s*条)?$/i);
    if (idQueryMatch && query.length <= 16) {
      return this._runGetMemory({ id: idQueryMatch[1] });
    }
    const limit = Math.min(8, Math.max(1, Number(args?.limit) || 4));
    const budgetTokens =
      args?.budgetTokens !== undefined && Number.isFinite(Number(args.budgetTokens))
        ? Math.max(100, Math.trunc(Number(args.budgetTokens)))
        : undefined;
    const recallOpts = {
      limit,
      ...(budgetTokens !== undefined ? { budgetTokens } : {}),
    };
    const status =
      typeof this.memoryClient.recallWithStatus === "function"
        ? await this.memoryClient.recallWithStatus(query, recallOpts)
        : {
            ok: true,
            configured: true,
            items: await this.memoryClient.recall(query, recallOpts),
          };
    if (!status.ok) {
      return {
        ok: false,
        content: `长期记忆库（xiangchu-mem）当前不可用：${status.reason || "连接失败"}`,
      };
    }
    const records = Array.isArray(status.records) && status.records.length > 0 ? status.records : null;
    if (!records && status.items.length === 0) {
      return { ok: true, content: `长期记忆库中暂未查到与“${query}”相关的记录。` };
    }
    const formattedLines = records
      ? records.map((rec, i) => `${i + 1}. ${rec.body}${this._formatMemV2P0InlineTags(rec)}`)
      : status.items.map((x, i) => `${i + 1}. ${x}`);
    return {
      ok: true,
      content: `长期记忆召回结果（只读）：\n${formattedLines.join("\n")}`,
    };
  }

  /**
   * 经 butler 主动查看长期记忆库（xiangchu-mem）条目清单（ID + 日期 + 标题/前30字 + 来源锚点）
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runListMemories(args) {
    if (!this.memoryClient || typeof this.memoryClient.listMemories !== "function") {
      return { ok: false, content: "只读记忆客户端未挂载或不支持清单查询。" };
    }
    const limit = Math.min(100, Math.max(1, Math.trunc(Number(args?.limit) || 100)));
    const offset = Math.max(0, Math.trunc(Number(args?.offset) || 0));
    const res = await this.memoryClient.listMemories({ limit, offset });
    if (!res.ok) {
      return {
        ok: false,
        content: `长期记忆库（xiangchu-mem）当前不可用：${res.reason || "连接失败"}`,
      };
    }
    if (!res.configured) {
      return { ok: true, content: "长期记忆库未配置。" };
    }
    if (res.items.length === 0) {
      return {
        ok: true,
        content: `长期记忆库当前共 ${res.total} 条记录，本次清单为空。`,
      };
    }
    const lines = res.items.map((item, idx) => {
      const idTag = item.id ? `ID:${item.id}` : `ID:#${offset + idx + 1}`;
      const dateTag =
        item.canExpressExactDate === false
          ? `时间:${item.timePrecision || "非精确"}(勿报精确日期)`
          : item.date || item.shortDate || "日期未标";
      const summary = item.title || item.snippet || "（无摘要）";
      const anchor = item.source ? `来源:${item.source}` : "来源:未标注";
      const p0Tags = this._formatMemV2P0InlineTags(item);
      return `${offset + idx + 1}. [${idTag}] ${dateTag} | ${summary} | ${anchor}${p0Tags}`;
    });
    return {
      ok: true,
      content: `长期记忆库条目清单（共 ${res.total} 条，本次展示 ${res.items.length} 条，只读）：\n${lines.join("\n")}`,
    };
  }

  /**
   * 旧会话「时光机」FTS5 全文检索（含沉底的惦记事项）
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runSearchPastConversations(args) {
    if (!this.store) {
      return { ok: false, content: "历史存储未挂载。" };
    }
    const query = String(args?.query || "").trim();
    if (!query) {
      return { ok: false, content: "请提供要检索的关键词 query。" };
    }
    const limit = Math.min(15, Math.max(1, Number(args?.limit) || 6));
    const hits = this.store.searchHistoryTimeMachine(query, { limit });
    const noteHits = this.store.searchLingeringNotes(query, 3);

    if (hits.length === 0 && noteHits.length === 0) {
      return { ok: true, content: `时光机未检索到包含“${query}”的历史对话或惦记记录。` };
    }

    /** @type {string[]} */
    const lines = [];
    if (hits.length > 0) {
      lines.push("历史对话命中：");
      for (const h of hits) {
        const dt = new Date(h.created_at).toISOString().slice(0, 16).replace("T", " ");
        const speaker = h.role === "user" ? "用户" : "助手";
        lines.push(`- [${dt}] ${speaker}：${h.content.slice(0, 140)}`);
      }
    }
    if (noteHits.length > 0) {
      const activeNotes = noteHits.filter(
        (n) => String(n.status || "").toLowerCase() === "active"
      );
      const archivedNotes = noteHits.filter(
        (n) => String(n.status || "").toLowerCase() !== "active"
      );
      if (activeNotes.length > 0) {
        lines.push("当前活跃惦记事项：");
        for (const n of activeNotes) {
          lines.push(`- [活跃待续] ${n.content}`);
        }
      }
      if (archivedNotes.length > 0) {
        lines.push("历史已归档记录（非当前待续，仅供参考）：");
        for (const n of archivedNotes) {
          const st = String(n.status || "archived").toLowerCase();
          const tag = st === "resolved" ? "已结束" : "已归档";
          lines.push(`- [${tag}] ${n.content}`);
        }
      }
    }
    return { ok: true, content: lines.join("\n") };
  }

  /**
   * 列出私有三件套目录内文件（严禁导出到外部通道）
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runListPrivateWorkspace(args) {
    if (!this.privateWorkspace) {
      return { ok: false, content: "私有三件套目录未挂载。" };
    }
    const rawSec = String(args?.section || "all").trim();
    const section =
      rawSec === "notebook" || rawSec === "scrapbook" || rawSec === "diary"
        ? rawSec
        : "all";
    const listed = this.privateWorkspace.listFiles(section);
    if (!listed.ok) {
      return { ok: false, content: listed.error };
    }
    return {
      ok: true,
      content:
        listed.files.length > 0
          ? `私有空间文件（仅内部参阅，严禁外发至任何外部连接平台/通道）：\n${listed.files.slice(0, 40).join("\n")}`
          : "私有空间目录当前暂无文件。",
    };
  }

  /**
   * 只读读取私有三件套文本文件
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runReadPrivateNote(args) {
    if (!this.privateWorkspace) {
      return { ok: false, content: "私有三件套目录未挂载。" };
    }
    const relPath = String(args?.relPath || "").trim();
    if (!relPath) {
      return { ok: false, content: "请指定私有目录内的相对路径 relPath。" };
    }
    const res = this.privateWorkspace.readTextFile(relPath, 4000);
    if (!res.ok) {
      return { ok: false, content: res.error };
    }
    return {
      ok: true,
      content: `[私有笔记 ${res.relPath}（严禁外发至任何外部连接平台/通道）]\n${res.content}`,
    };
  }

  /**
   * 受限更新「presence.json」（严格受 sharedWorkspaceReadOnly 门禁控制，拒绝敷衍空话与任意路径）
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runUpdatePresenceStatus(args) {
    if (!this.privateWorkspace) {
      return { ok: false, content: "写入失败：私有工作区未挂载。" };
    }
    if (args?.path || args?.filePath || args?.file_path || args?.delete || args?.overwrite) {
      return {
        ok: false,
        content:
          "写入被拒绝：update_presence_status 仅允许结构化更新白名单「presence.json」，严禁指定自定义路径或删除操作。",
      };
    }
    const activity = String(args?.activity || "").trim();
    const note = String(args?.note ?? args?.detail ?? "").trim();
    const res = this.privateWorkspace.writePresenceFile({
      activity,
      note,
      detail: note,
      source: "butler",
      updatedAt:
        typeof args?.updatedAt === "number" && Number.isFinite(args.updatedAt)
          ? args.updatedAt
          : Date.now(),
    });
    if (!res.ok) {
      return { ok: false, content: `写入被拒绝：${res.error}` };
    }
    return {
      ok: true,
      content: `已更新「presence.json」：${res.payload.activity}${res.payload.note ? `（${res.payload.note}）` : ""}。`,
    };
  }

  /**
   * 受限白名单追加写入私人记录（仅限 本子.md / 剪贴本.md / 当月日记 YYYY-MM.md）：
   * - 严格受 sharedWorkspaceReadOnly 门禁控制；
   * - 严禁覆盖清空、严禁删除、严禁路径穿越或写入配置/代码/人设/表情包/数据库；
   * - 仅返回简短回执，绝不回传历史正文。
   * @param {Record<string, any>} args
   * @returns {ButlerToolCallResult}
   */
  _runAppendPrivateNote(args) {
    if (!this.privateWorkspace) {
      return { ok: false, content: "写入失败：私有工作区未挂载。" };
    }
    if (args?.delete || args?.remove || args?.truncate || args?.overwrite === true) {
      return {
        ok: false,
        content: "写入被拒绝：仅允许追加写入，严禁覆盖清空或删除文件。",
      };
    }
    const rawCustomPath = String(args?.path || args?.filePath || args?.file_path || "").trim();
    if (rawCustomPath) {
      return {
        ok: false,
        content: `写入被拒绝：严禁指定任意路径（${rawCustomPath}），仅允许通过 target 白名单追加到 notebook（本子.md）/ scrapbook（剪贴本.md）/ diary（当月日记）。`,
      };
    }
    const target = String(args?.target || "").trim();
    const content = String(args?.content ?? "");
    const res = this.privateWorkspace.appendWhitelistEntry(target, content, {
      now: typeof args?.now === "number" && Number.isFinite(args.now) ? args.now : Date.now(),
    });
    if (!res.ok) {
      return { ok: false, content: `写入被拒绝：${res.error}` };
    }
    const targetLabel =
      res.target === "notebook"
        ? "本子"
        : res.target === "scrapbook"
          ? "剪贴本"
          : "当月日记";
    return {
      ok: true,
      content: `已追加写入${targetLabel}（${res.fileName}，新增 ${res.appendedBytes} 字节）。`,
    };
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runNcmGetPlaylist(args) {
    if (!this.ncmClient || !this.ncmClient.isEnabled()) {
      return { ok: false, content: "网易云歌单能力当前未启用。" };
    }
    const res = await this.ncmClient.getPlaylistTracks(args || {});
    if (!res.ok) {
      return { ok: false, content: res.error };
    }
    if (res.songs.length === 0) {
      return {
        ok: true,
        content: `专属歌单（ID=${res.playlistId}）当前为空（0 首）。`,
      };
    }
    const lines = res.songs.map((s, idx) => {
      const artistStr = s.artists.length > 0 ? ` - ${s.artists.join("/")}` : "";
      const albumStr = s.album ? ` [${s.album}]` : "";
      return `${idx + 1}. ${s.name}${artistStr}${albumStr} (id:${s.id})`;
    });
    const out = `专属歌单（ID=${res.playlistId}，共 ${res.total} 首）：\n${lines.join("\n")}`;
    return {
      ok: true,
      content:
        out.length > 12000
          ? `${out.slice(0, 12000)}\n...[输出已按 12000 字符上限截断]`
          : out,
    };
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runNcmSearchSongs(args) {
    if (!this.ncmClient || !this.ncmClient.isEnabled()) {
      return { ok: false, content: "网易云歌单能力当前未启用。" };
    }
    const res = await this.ncmClient.searchSongs(args || {});
    if (!res.ok) {
      return { ok: false, content: res.error };
    }
    if (res.songs.length === 0) {
      return {
        ok: true,
        content: `未搜到与「${res.keywords}」相关的歌曲。`,
      };
    }
    const lines = res.songs.map((s, idx) => {
      const artistStr = s.artists.length > 0 ? ` - ${s.artists.join("/")}` : "";
      const albumStr = s.album ? ` [${s.album}]` : "";
      return `${idx + 1}. ${s.name}${artistStr}${albumStr} (id:${s.id})`;
    });
    return {
      ok: true,
      content: `搜歌「${res.keywords}」结果（共返回 ${res.songs.length} 首）：\n${lines.join("\n")}`,
    };
  }

  /**
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runNcmAddSongs(args) {
    if (!this.ncmClient || !this.ncmClient.isEnabled()) {
      return { ok: false, content: "网易云歌单能力当前未启用。" };
    }
    const res = await this.ncmClient.addSongs(args || {});
    if (!res.ok) {
      return { ok: false, content: res.error };
    }
    const parts = [res.message];
    if (res.added.length > 0) {
      parts.push(
        `已追加：${res.added.map((s) => `${s.name || s.id}(id:${s.id})`).join("、")}`
      );
    }
    if (res.skipped.length > 0) {
      parts.push(
        `已跳过重复：${res.skipped
          .map(
            (s) =>
              `${s.name || s.id}(id:${s.id}, ${s.reason === "already_recommended" ? "历史已推" : "歌单已有"})`
          )
          .join("、")}`
      );
    }
    return {
      ok: true,
      content: parts.join("\n"),
    };
  }

  /**
   * 后台按需生图工具：调用受控生图模块，不设每日计数上限，严格魔数校验并落盘至 generated-images
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runGenerateImage(args) {
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    const size = typeof args?.size === "string" ? args.size.trim() : undefined;
    const quality = typeof args?.quality === "string" ? args.quality.trim() : undefined;
    const igCfg = this.getImageGenConfig?.();
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const res = await generateImageToControlledDir({
      prompt,
      size,
      quality,
      config: igCfg,
      projectRoot: this.projectRoot,
      stickersDir,
      fetchImpl: this.fetchImpl,
      logger: this.logger,
    });
    if (!res.ok) {
      return {
        ok: false,
        content: res.error,
        telemetryMeta: { status: "error" },
      };
    }
    return {
      ok: true,
      content: `图片已生成（${res.image.fileName}，${res.image.mime}，${res.image.sizeBytes} 字节），将随本轮回复直接发送给对方。`,
      generatedImage: res.image,
      telemetryMeta: { status: "ok" },
    };
  }

  /**
   * 后台多图融合 / 图生图工具（POST /v1/images/edits）：严格校验每张参考图位于受控目录且真实魔数合法
   * @param {Record<string, any>} args
   * @returns {Promise<ButlerToolCallResult>}
   */
  async _runEditImage(args) {
    const prompt = typeof args?.prompt === "string" ? args.prompt.trim() : "";
    const references = Array.isArray(args?.references)
      ? args.references.map((r) => String(r || "").trim()).filter(Boolean)
      : typeof args?.references === "string" && args.references.trim()
        ? [args.references.trim()]
        : [];
    const mask = typeof args?.mask === "string" && args.mask.trim() ? args.mask.trim() : undefined;
    const size = typeof args?.size === "string" ? args.size.trim() : undefined;
    const quality = typeof args?.quality === "string" ? args.quality.trim() : undefined;
    const igCfg = this.getImageGenConfig?.();
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const privateDirs =
      typeof this.privateWorkspace?.getProtectedDirs === "function"
        ? this.privateWorkspace.getProtectedDirs()
        : [];
    const res = await editImageToControlledDir({
      prompt,
      references,
      mask,
      size,
      quality,
      config: igCfg,
      projectRoot: this.projectRoot,
      stickersDir,
      privateDirs,
      workspaceIoDir: this.getWorkspaceIoDir(),
      fetchImpl: this.fetchImpl,
      logger: this.logger,
    });
    if (!res.ok) {
      return {
        ok: false,
        content: res.error,
        telemetryMeta: { status: "error" },
      };
    }
    return {
      ok: true,
      content: `图片已基于 ${res.refFiles.length} 张参考图融合/编辑完成（${res.image.fileName}，${res.image.mime}，${res.image.sizeBytes} 字节），将随本轮回复直接发送给对方。`,
      generatedImage: res.image,
      telemetryMeta: { status: "ok" },
    };
  }

  /**
   * 受控解压工具：仅注册给 butler，纯 Node zlib 解析 .zip / .tar.gz / .tgz 到 workspace-io/unpacked/<taskId>/
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runUnpackArchive(args, context) {
    const archiveRef = typeof args?.archiveRef === "string" ? args.archiveRef.trim() : "";
    if (!archiveRef) {
      return {
        ok: false,
        content: "缺少 archiveRef 参数，请提供要解压的压缩包 ID 或文件名。",
        telemetryMeta: { status: "error" },
      };
    }
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const privateDirs =
      typeof this.privateWorkspace?.getProtectedDirs === "function"
        ? this.privateWorkspace.getProtectedDirs()
        : [];
    const res = unpackControlledArchive({
      archiveRef,
      projectRoot: this.projectRoot,
      workspaceIoDir: this.getWorkspaceIoDir(),
      allowedReadDirs: context.allowedReadDirs,
      privateDirs,
      stickersDir,
    });
    if (!res.ok) {
      return {
        ok: false,
        content: res.error,
        telemetryMeta: { status: "error" },
      };
    }
    return {
      ok: true,
      content: JSON.stringify(
        {
          ok: true,
          taskId: res.taskId,
          archiveName: res.archiveName,
          format: res.format,
          fileCount: res.fileCount,
          totalBytes: res.totalBytes,
          files: res.files.slice(0, 100),
          ...(res.files.length > 100 ? { truncatedList: true } : {}),
          hint: "如需把其中图片作为 edit_image 参考图，可传 `<taskId>/<relPath>`；如需打包发回，可调用 pack_files。",
        },
        null,
        2
      ),
      telemetryMeta: { status: "ok", hitCount: res.fileCount },
    };
  }

  /**
   * 受控打包工具：仅注册给 butler，将允许目录内的非私密文件打包到 workspace-io/packed/ 并随本轮回复出站
   * @param {Record<string, any>} args
   * @param {ButlerToolContext} context
   * @returns {ButlerToolCallResult}
   */
  _runPackFiles(args, context) {
    const sources = Array.isArray(args?.sources)
      ? args.sources.map((s) => String(s || "").trim()).filter(Boolean)
      : typeof args?.sources === "string" && args.sources.trim()
        ? [args.sources.trim()]
        : [];
    const archiveName =
      typeof args?.archiveName === "string" ? args.archiveName.trim() : undefined;
    const rawFormat = typeof args?.format === "string" ? args.format.trim().toLowerCase() : "zip";
    const format = rawFormat === "tar.gz" || rawFormat === "tgz" ? "tar.gz" : "zip";

    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const privateDirs =
      typeof this.privateWorkspace?.getProtectedDirs === "function"
        ? this.privateWorkspace.getProtectedDirs()
        : [];
    const res = packFilesToControlledArchive({
      sources,
      archiveName,
      format,
      projectRoot: this.projectRoot,
      workspaceIoDir: this.getWorkspaceIoDir(),
      generatedImagesDir: this.getGeneratedImagesDir(),
      inboundImageRefsDir: this.getInboundImageRefsDir(),
      butlerOutputDir: context.outputDir,
      allowedReadDirs: context.allowedReadDirs,
      privateDirs,
      stickersDir,
    });
    if (!res.ok) {
      return {
        ok: false,
        content: res.error,
        telemetryMeta: { status: "error" },
      };
    }

    /** @type {import('../types.mjs').ButlerOutputFile} */
    const outputFile = {
      filePath: res.filePath,
      fileName: res.fileName,
      fileId: res.archiveId,
      fileUrl: res.fileUrl,
      mimeType: res.mimeType,
      size: res.size,
    };

    return {
      ok: true,
      content: `已打包生成受控压缩包「${res.fileName}」（${res.format}，共 ${res.fileCount} 个文件，${res.size} 字节），将随本轮回复发给对方下载。`,
      outputFile,
      telemetryMeta: { status: "ok", hitCount: res.fileCount },
    };
  }

  /**
   * 清理超过 TTL 天的受控输出文件
   * @param {number} [now]
   * @param {number} [ttlDays]
   * @returns {number}
   */
  cleanupExpiredOutputs(now = Date.now(), ttlDays = 7) {
    const outDir = this.getOutputDir();
    if (!fs.existsSync(outDir)) return 0;
    const cutoff = now - Math.max(1, ttlDays) * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const entry of fs.readdirSync(outDir)) {
      const full = path.join(outDir, entry);
      try {
        const stat = fs.statSync(full);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
    return removed;
  }

  /**
   * 关闭所有已启动的 stdio MCP 子进程
   */
  close() {
    for (const conn of this._stdioConns.values()) {
      conn.close();
    }
    this._stdioConns.clear();
  }
}
