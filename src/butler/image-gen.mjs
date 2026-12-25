// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { detectImageMimeFromMagicBytes, mimeToImageExtension } from "../core/image-utils.mjs";
import { hasPathTraversal } from "../core/file-utils.mjs";

/** 单次生图请求默认超时（90 秒） */
export const DEFAULT_IMAGE_GEN_TIMEOUT_MS = 90_000;
export const MIN_IMAGE_GEN_TIMEOUT_MS = 1_000;
export const MAX_IMAGE_GEN_TIMEOUT_MS = 300_000;

/** 二次拉取生成图片的最大字节上限（15 MB） */
export const MAX_GENERATED_IMAGE_BYTES = 15 * 1024 * 1024;

/** 进站参考图受控暂存默认策略（TTL 24 小时、最多 20 张、单张 <= 15 MB） */
export const DEFAULT_INBOUND_REF_TTL_HOURS = 24;
export const DEFAULT_INBOUND_REF_MAX_COUNT = 20;
export const MAX_INBOUND_REF_BYTES = MAX_GENERATED_IMAGE_BYTES;

/** 单次 /images/edits 最多允许传入的参考图数量 */
export const MAX_EDIT_IMAGE_REFERENCES = 10;

/** 生图留痕账本默认最大保留条数 */
export const DEFAULT_IMAGE_GEN_LEDGER_MAX_ENTRIES = 200;

/** 参考图硬排除目录/文件名关键字（绝不放行私有三件套、此刻、清空备份与表情包目录） */
export const FORBIDDEN_IMAGE_REF_SEGMENTS = Object.freeze([
  "本子",
  "剪贴本",
  "日记",
  "此刻",
  "presence.json",
  "cleared-backups",
]);

/** 仅允许的生成图片真实魔数 MIME（严禁 HTML / SVG / 文本 / GIF 伪装） */
export const ALLOWED_GENERATED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

const CONTROL_CHAR_RE = /[\r\n\0\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const SIZE_WXH_RE = /^(\d{2,4})[xX](\d{2,4})$/;

/** 允许的图片质量档位（严禁传已弃用的 standard / hd） */
export const ALLOWED_IMAGE_GEN_QUALITIES = Object.freeze(["auto", "low", "medium", "high"]);
const ALLOWED_IMAGE_GEN_QUALITY_SET = new Set(ALLOWED_IMAGE_GEN_QUALITIES);

/** 允许的输出格式 */
export const ALLOWED_IMAGE_GEN_FORMATS = Object.freeze(["png", "jpeg", "webp"]);
const ALLOWED_IMAGE_GEN_FORMAT_SET = new Set(ALLOWED_IMAGE_GEN_FORMATS);

/** 常用预设尺寸清单 */
export const PRESET_IMAGE_GEN_SIZES = Object.freeze([
  "auto",
  "1024x1024",
  "1536x1024",
  "1024x1536",
  "2048x2048",
  "2048x1152",
  "1152x2048",
  "3840x2160",
  "2160x3840",
]);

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
 * 将 API Key 脱敏为末 4 位掩码（例如 ****abcd；空则返回空串）
 * @param {unknown} rawKey
 * @returns {string}
 */
export function maskApiKey(rawKey) {
  const s = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!s) return "";
  if (s.length <= 4) return "****";
  return `****${s.slice(-4)}`;
}

/**
 * 清洗可能包含 API Key / Bearer / sk-* 凭据的文本
 * @param {unknown} rawText
 * @param {string} [apiKey]
 * @returns {string}
 */
export function redactImageGenSecret(rawText, apiKey = "") {
  let out = String(rawText ?? "");
  if (apiKey && apiKey.length >= 4 && out.includes(apiKey)) {
    out = out.split(apiKey).join("[REDACTED]");
  }
  const envKey = process.env.IMAGE_GEN_API_KEY;
  if (envKey && envKey.length >= 4 && out.includes(envKey)) {
    out = out.split(envKey).join("[REDACTED]");
  }
  out = out
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
  return out;
}

/**
 * 校验并规范化生图接口 Base URL（统一算出 apiRoot）：
 * - 仅允许 http:// 或 https://，拒绝换行与控制字符；
 * - 去掉末尾斜杠与 query/hash；
 * - 若末尾误带 /images/generations、/images/edits、/chat/completions 或 /models 先剥离；
 * - 若末尾不含 /v1（及明确版本路径 /vN），自动补上 /v1，绝不出现 /v1/v1。
 * @param {unknown} rawUrl
 * @returns {{ ok: true, baseUrl: string, apiRoot: string, parsed: URL } | { ok: false, error: string }}
 */
export function normalizeImageGenBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "接口地址必须为字符串" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "接口地址不能为空" };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: "接口地址包含非法控制字符或换行符" };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "接口地址格式不合法（仅支持 http:// 或 https://）" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "接口地址协议仅支持 http:// 或 https://" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "接口地址缺少有效主机名" };
  }
  // 去掉 query/hash 与末尾斜杠
  let pathname = (parsed.pathname || "").replace(/\/+$/, "");
  // 剥离误粘贴的具体端点路径
  pathname = pathname
    .replace(/\/(?:images\/(?:generations|edits)|chat\/completions|models)$/i, "")
    .replace(/\/+$/, "");
  // 若末尾不含 /v1 或明确版本路径（如 /v2、/v1beta），补上 /v1
  if (!/\/v\d+(?:(?:alpha|beta)\d*)?$/i.test(pathname)) {
    pathname = `${pathname}/v1`;
  }
  const apiRoot = `${parsed.origin}${pathname}`;
  const normalizedParsed = new URL(apiRoot);
  return { ok: true, baseUrl: apiRoot, apiRoot, parsed: normalizedParsed };
}

/**
 * 校验模型名合法性（拒绝控制字符、限制长度）
 * @param {unknown} rawModel
 * @returns {{ ok: true, model: string } | { ok: false, error: string }}
 */
export function validateImageGenModel(rawModel) {
  if (typeof rawModel !== "string") {
    return { ok: false, error: "模型名必须为字符串" };
  }
  const trimmed = rawModel.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: "模型名包含非法控制字符" };
  }
  if (trimmed.length > 128) {
    return { ok: false, error: "模型名过长（最多 128 字符）" };
  }
  return { ok: true, model: trimmed };
}

/**
 * 校验可选尺寸参数（留空、auto 或合法 WIDTHxHEIGHT，如 1024x1024）
 * @param {unknown} rawSize
 * @returns {{ ok: true, size: string } | { ok: false, error: string }}
 */
export function validateImageGenSize(rawSize) {
  if (rawSize === undefined || rawSize === null) {
    return { ok: true, size: "" };
  }
  if (typeof rawSize !== "string") {
    return { ok: false, error: "图片尺寸必须为字符串" };
  }
  const trimmed = rawSize.trim();
  if (!trimmed) {
    return { ok: true, size: "" };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: "图片尺寸包含非法控制字符" };
  }
  if (trimmed.toLowerCase() === "auto") {
    return { ok: true, size: "auto" };
  }
  const m = trimmed.match(SIZE_WXH_RE);
  if (!m) {
    return { ok: false, error: "图片尺寸格式不合法（支持 auto 或合法 宽x高，如 1024x1024）" };
  }
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (w < 64 || w > 8192 || h < 64 || h > 8192) {
    return { ok: false, error: "图片尺寸宽高需在 64~8192 像素之间" };
  }
  return { ok: true, size: `${w}x${h}` };
}

/**
 * 校验可选质量参数（auto / low / medium / high，拒绝已弃用的 standard / hd）
 * @param {unknown} rawQuality
 * @returns {{ ok: true, quality: string } | { ok: false, error: string }}
 */
export function validateImageGenQuality(rawQuality) {
  if (rawQuality === undefined || rawQuality === null) {
    return { ok: true, quality: "" };
  }
  if (typeof rawQuality !== "string") {
    return { ok: false, error: "图片质量必须为字符串" };
  }
  const trimmed = rawQuality.trim().toLowerCase();
  if (!trimmed) {
    return { ok: true, quality: "" };
  }
  if (!ALLOWED_IMAGE_GEN_QUALITY_SET.has(trimmed)) {
    return {
      ok: false,
      error: "图片质量仅支持 auto / low / medium / high（不支持已弃用的 standard / hd）",
    };
  }
  return { ok: true, quality: trimmed };
}

/**
 * 校验可选输出格式（png / jpeg / webp）
 * @param {unknown} rawFormat
 * @returns {{ ok: true, outputFormat: string } | { ok: false, error: string }}
 */
export function validateImageGenOutputFormat(rawFormat) {
  if (rawFormat === undefined || rawFormat === null) {
    return { ok: true, outputFormat: "" };
  }
  if (typeof rawFormat !== "string") {
    return { ok: false, error: "输出格式必须为字符串" };
  }
  const trimmed = rawFormat.trim().toLowerCase();
  if (!trimmed) {
    return { ok: true, outputFormat: "" };
  }
  if (!ALLOWED_IMAGE_GEN_FORMAT_SET.has(trimmed)) {
    return { ok: false, error: "输出格式仅支持 png / jpeg / webp" };
  }
  return { ok: true, outputFormat: trimmed };
}

/**
 * 校验可选压缩率（0~100 整数，仅在 outputFormat 为 jpeg 或 webp 时允许有效值）
 * @param {unknown} rawCompression
 * @param {string} outputFormat
 * @returns {{ ok: true, outputCompression: number | null } | { ok: false, error: string }}
 */
export function validateImageGenOutputCompression(rawCompression, outputFormat) {
  if (rawCompression === undefined || rawCompression === null || rawCompression === "") {
    return { ok: true, outputCompression: null };
  }
  const n = Number(rawCompression);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 100) {
    return { ok: false, error: "输出压缩率必须为 0~100 的整数" };
  }
  const fmt = String(outputFormat || "").trim().toLowerCase();
  if (fmt !== "jpeg" && fmt !== "webp") {
    return { ok: false, error: "输出压缩率仅在选择 jpeg 或 webp 格式时允许设置" };
  }
  return { ok: true, outputCompression: n };
}

/**
 * 构造 OpenAI 兼容 /images/generations 请求体（严禁传 response_format 或已弃用的 standard/hd）
 * @param {{
 *   model: string,
 *   prompt: string,
 *   size?: string,
 *   quality?: string,
 *   outputFormat?: string,
 *   outputCompression?: number | null
 * }} params
 * @returns {Record<string, unknown>}
 */
export function buildImageGenRequestBody(params) {
  /** @type {Record<string, unknown>} */
  const body = {
    model: params.model,
    prompt: String(params.prompt || "").slice(0, 4000),
    n: 1,
  };
  if (params.size) {
    body.size = params.size;
  }
  if (params.quality && ALLOWED_IMAGE_GEN_QUALITY_SET.has(params.quality)) {
    body.quality = params.quality;
  }
  if (params.outputFormat && ALLOWED_IMAGE_GEN_FORMAT_SET.has(params.outputFormat)) {
    body.output_format = params.outputFormat;
    if (
      (params.outputFormat === "jpeg" || params.outputFormat === "webp") &&
      typeof params.outputCompression === "number" &&
      Number.isInteger(params.outputCompression) &&
      params.outputCompression >= 0 &&
      params.outputCompression <= 100
    ) {
      body.output_compression = params.outputCompression;
    }
  }
  return body;
}

/**
 * 校验单次超时时间（毫秒）
 * @param {unknown} rawTimeout
 * @returns {{ ok: true, timeoutMs: number } | { ok: false, error: string }}
 */
export function validateImageGenTimeoutMs(rawTimeout) {
  if (rawTimeout === undefined || rawTimeout === null || rawTimeout === "") {
    return { ok: true, timeoutMs: DEFAULT_IMAGE_GEN_TIMEOUT_MS };
  }
  const n = Number(rawTimeout);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return { ok: false, error: "超时时间必须为整数毫秒" };
  }
  if (n < MIN_IMAGE_GEN_TIMEOUT_MS || n > MAX_IMAGE_GEN_TIMEOUT_MS) {
    return {
      ok: false,
      error: `超时时间需在 ${MIN_IMAGE_GEN_TIMEOUT_MS}~${MAX_IMAGE_GEN_TIMEOUT_MS} 毫秒之间`,
    };
  }
  return { ok: true, timeoutMs: n };
}

/**
 * 判断主机名是否为本机、内网、链路本地或云元数据地址（防二次拉图 SSRF）
 * @param {string} rawHost
 * @returns {boolean}
 */
export function isPrivateOrMetadataHost(rawHost) {
  const host = String(rawHost || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "::1"
  ) {
    return true;
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
  const v4Mapped = host.startsWith("::ffff:") ? host.slice(7) : host;

  // IPv4 literal check
  const ipv4Match = v4Mapped.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (a > 255 || b > 255 || c > 255 || d > 255) return true;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
    return false;
  }

  // IPv6 private / link-local / loopback / multicast prefixes
  if (host.includes(":")) {
    if (
      /^fe[89ab][0-9a-f]:/i.test(host) || // fe80::/10 link-local
      host.startsWith("fc") || // fc00::/7 ULA
      host.startsWith("fd") ||
      host.startsWith("ff") || // ff00::/8 multicast
      host.startsWith("::ffff:") || // IPv4-mapped IPv6
      /^0*:0*:0*:0*:0*:0*:0*:[01]$/.test(host)
    ) {
      return true;
    }
  }

  return false;
}

/**
 * 校验二次拉图 URL 是否安全（同步字面校验：必须 http/https；若与 baseUrl 不同源，拦截内网与元数据地址防 SSRF）
 * @param {string} rawImageUrl
 * @param {URL} baseUrlParsed
 * @returns {{ ok: true, parsed: URL, isSameOrigin: boolean } | { ok: false, error: string }}
 */
export function validateSecondaryImageUrl(rawImageUrl, baseUrlParsed) {
  const s = String(rawImageUrl || "").trim();
  if (!s || CONTROL_CHAR_RE.test(s)) {
    return { ok: false, error: "接口返回的图片地址无效" };
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: "接口返回的图片地址格式不合法" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "接口返回的图片地址协议不受支持" };
  }
  const isSameOrigin = parsed.origin === baseUrlParsed.origin;
  if (!isSameOrigin && isPrivateOrMetadataHost(parsed.hostname)) {
    return { ok: false, error: "已拦截不安全的非同源内网图片地址" };
  }
  return { ok: true, parsed, isSameOrigin };
}

/**
 * 校验二次拉图 URL 是否安全（含 DNS 解析复检，严格拦截异源域名解析到回环/内网/链路本地/保留 IP）
 * 唯一例外：与用户显式配置的 baseUrl 严格同源时放行局域网地址。
 * @param {string} rawImageUrl
 * @param {URL} baseUrlParsed
 * @param {((hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>) | null} [lookupImpl]
 * @returns {Promise<{ ok: true, parsed: URL } | { ok: false, error: string }>}
 */
export async function validateSecondaryImageUrlWithDns(rawImageUrl, baseUrlParsed, lookupImpl) {
  const baseCheck = validateSecondaryImageUrl(rawImageUrl, baseUrlParsed);
  if (!baseCheck.ok) {
    return baseCheck;
  }
  if (baseCheck.isSameOrigin) {
    return { ok: true, parsed: baseCheck.parsed };
  }
  const host = baseCheck.parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) !== 0) {
    // 已在 validateSecondaryImageUrl 中校验过 IP 字面量
    return { ok: true, parsed: baseCheck.parsed };
  }
  const resolver = lookupImpl ?? ((h, o) => dns.lookup(h, o));
  let records;
  try {
    records = await resolver(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, error: "图片地址域名解析失败，已拦截下载" };
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: false, error: "图片地址域名未解析到有效公网 IP，已拦截下载" };
  }
  for (const rec of records) {
    const addr = rec && typeof rec.address === "string" ? rec.address : "";
    if (!addr || isPrivateOrMetadataHost(addr)) {
      return { ok: false, error: "已拦截解析到内网或保留 IP 的非同源图片地址" };
    }
  }
  return { ok: true, parsed: baseCheck.parsed };
}

/**
 * 解析受控生成图片目录（绝不指向 config/stickers）
 * @param {import('../types.mjs').ImageGenModelConfig | undefined} imageGenCfg
 * @param {string} projectRoot
 * @param {string} [stickersDir]
 * @returns {string}
 */
export function resolveGeneratedImagesDir(imageGenCfg, projectRoot, stickersDir = "") {
  const root = path.resolve(projectRoot || process.cwd());
  const defaultDir = path.resolve(root, "./data/generated-images");
  const raw = typeof imageGenCfg?.outputDir === "string" ? imageGenCfg.outputDir.trim() : "";
  const candidate = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)) : defaultDir;

  const resolvedStickers = stickersDir
    ? path.resolve(stickersDir)
    : path.resolve(root, "config/stickers");

  // 严禁指向表情包白名单目录或其子目录
  let realCandidate = candidate;
  let realStickers = resolvedStickers;
  try {
    if (fs.existsSync(candidate)) realCandidate = fs.realpathSync(candidate);
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(resolvedStickers)) realStickers = fs.realpathSync(resolvedStickers);
  } catch {
    // ignore
  }

  if (
    isSameOrInsideDir(candidate, resolvedStickers) ||
    isSameOrInsideDir(realCandidate, realStickers)
  ) {
    return defaultDir;
  }
  return candidate;
}

/**
 * 校验受控生成图片绝对路径是否严格位于 generated-images 目录内（拒绝软链逃逸，校验魔数为 PNG/JPEG/WebP）
 * @param {string} filePath
 * @param {string} generatedDir
 * @returns {{
 *   ok: true,
 *   resolvedPath: string,
 *   fileName: string,
 *   mime: 'image/png' | 'image/jpeg' | 'image/webp',
 *   sizeBytes: number
 * } | {
 *   ok: false,
 *   error: string
 * }}
 */
export function verifyGeneratedImagePath(filePath, generatedDir) {
  if (!filePath || typeof filePath !== "string" || filePath.includes("\0")) {
    return { ok: false, error: "生成图片路径无效" };
  }
  if (!generatedDir) {
    return { ok: false, error: "受控生成图片目录未配置" };
  }
  let realDir;
  try {
    if (!fs.existsSync(generatedDir)) {
      return { ok: false, error: "受控生成图片目录不存在" };
    }
    realDir = fs.realpathSync(path.resolve(generatedDir));
    if (!fs.statSync(realDir).isDirectory()) {
      return { ok: false, error: "受控生成图片目录无效" };
    }
  } catch {
    return { ok: false, error: "受控生成图片目录不可访问" };
  }

  const candidate = path.resolve(filePath);
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: "生成图片文件不存在" };
  }

  let realTarget;
  let stat;
  try {
    realTarget = fs.realpathSync(candidate);
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, error: "无法读取生成图片文件" };
  }

  if (!stat.isFile()) {
    return { ok: false, error: "目标不是普通文件" };
  }
  if (!isStrictlyInsideDir(realTarget, realDir)) {
    return { ok: false, error: "图片路径超出受控生成目录边界" };
  }
  if (stat.size <= 0 || stat.size > MAX_GENERATED_IMAGE_BYTES) {
    return { ok: false, error: "图片文件大小超出允许范围" };
  }

  let headBuf;
  try {
    const fd = fs.openSync(realTarget, "r");
    try {
      headBuf = Buffer.alloc(16);
      const bytesRead = fs.readSync(fd, headBuf, 0, 16, 0);
      headBuf = headBuf.subarray(0, bytesRead);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { ok: false, error: "读取图片文件头失败" };
  }

  const mime = detectImageMimeFromMagicBytes(headBuf);
  if (!mime || !ALLOWED_GENERATED_IMAGE_MIMES.has(mime)) {
    return { ok: false, error: "图片格式校验失败（仅允许 PNG / JPEG / WebP）" };
  }

  return {
    ok: true,
    resolvedPath: realTarget,
    fileName: path.basename(realTarget),
    mime: /** @type {'image/png' | 'image/jpeg' | 'image/webp'} */ (mime),
    sizeBytes: stat.size,
  };
}

/**
 * 按文件名 ID 严格解析受控生成图片（用于 WebChat GET /api/attachments/generated/:id）
 * @param {string} rawId
 * @param {string} generatedDir
 * @returns {{
 *   ok: true,
 *   resolvedPath: string,
 *   fileName: string,
 *   mime: 'image/png' | 'image/jpeg' | 'image/webp',
 *   sizeBytes: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 404,
 *   error: string
 * }}
 */
export function resolveGeneratedImageById(rawId, generatedDir) {
  const id = String(rawId || "").trim();
  if (!id || hasPathTraversal(id)) {
    return { ok: false, statusCode: 400, error: "非法的图片标识" };
  }
  const baseName = path.basename(id);
  if (baseName !== id || baseName.startsWith(".")) {
    return { ok: false, statusCode: 400, error: "非法的图片文件名" };
  }
  if (!generatedDir || !fs.existsSync(generatedDir)) {
    return { ok: false, statusCode: 404, error: "图片不存在" };
  }
  const fullPath = path.join(path.resolve(generatedDir), baseName);
  if (!fs.existsSync(fullPath)) {
    return { ok: false, statusCode: 404, error: "图片不存在" };
  }
  const verified = verifyGeneratedImagePath(fullPath, generatedDir);
  if (!verified.ok) {
    return { ok: false, statusCode: 400, error: verified.error };
  }
  return verified;
}

/**
 * 安全原子更新 .env 中的单个环境变量：
 * - 按行保留所有注释、空行与其他变量；
 * - 拒绝换行注入与控制字符；
 * - 若 .env 为软链接（如指向 shared/.env），解析真实目标后原子写回，保留软链结构；
 * - 写完后强制保持 0600 权限。
 *
 * @param {string} envFilePath
 * @param {string} key
 * @param {string | null} value - 传入 string 则 upsert，传入 null 则删除该键
 */
export function upsertEnvVarAtomic(envFilePath, key, value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid env var key: ${key}`);
  }
  if (value !== null) {
    if (typeof value !== "string") {
      throw new Error("环境变量值必须为字符串");
    }
    if (CONTROL_CHAR_RE.test(value)) {
      throw new Error("API Key 不允许包含换行符或控制字符");
    }
  }

  let targetPath = path.resolve(envFilePath);
  try {
    if (fs.existsSync(targetPath)) {
      targetPath = fs.realpathSync(targetPath);
    }
  } catch {
    // keep resolved path
  }

  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  const existing = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, "utf8") : "";
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing ? existing.split(/\r?\n/) : [];
  // 去掉尾部因末尾换行产生的空占位行，写回时统一补末尾换行
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const formatLine = (/** @type {string} */ k, /** @type {string} */ v) => {
    const needsQuotes = /[\s#"']/.test(v);
    if (!needsQuotes) return `${k}=${v}`;
    const escaped = v.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return `${k}="${escaped}"`;
  };

  /** @type {string[]} */
  const outLines = [];
  let updated = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      outLines.push(line);
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      outLines.push(line);
      continue;
    }
    const rawKey = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/i, "");
    if (rawKey === key) {
      if (value === null) {
        updated = true;
        continue;
      }
      if (!updated) {
        outLines.push(formatLine(key, value));
        updated = true;
      }
      continue;
    }
    outLines.push(line);
  }

  if (!updated && value !== null) {
    outLines.push(formatLine(key, value));
  }

  const content = outLines.length > 0 ? `${outLines.join(eol)}${eol}` : "";
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );

  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Windows NTFS 忽略非 POSIX chmod 报错
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * 原子写入 JSON 配置文件（若为软链接则解析真实路径，保留软链结构，并强制收敛 0600 权限）
 * @param {string} jsonFilePath
 * @param {unknown} data
 */
export function writeJsonAtomicPreserveSymlink(jsonFilePath, data) {
  let targetPath = path.resolve(jsonFilePath);
  try {
    if (fs.existsSync(targetPath)) {
      targetPath = fs.realpathSync(targetPath);
    }
  } catch {
    // keep resolved path
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Windows NTFS 忽略非 POSIX chmod 报错
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * 构造 OpenAI 兼容生图接口地址
 * @param {string} normalizedBaseUrl
 * @returns {string}
 */
function buildGenerationsEndpoint(normalizedBaseUrl) {
  if (/\/images\/generations$/i.test(normalizedBaseUrl)) {
    return normalizedBaseUrl;
  }
  return `${normalizedBaseUrl}/images/generations`;
}

/**
 * 构造 OpenAI 兼容图生图 / 多图融合接口地址
 * @param {string} normalizedBaseUrl
 * @returns {string}
 */
function buildEditsEndpoint(normalizedBaseUrl) {
  if (/\/images\/edits$/i.test(normalizedBaseUrl)) {
    return normalizedBaseUrl;
  }
  return `${normalizedBaseUrl}/images/edits`;
}

/**
 * 解析进站参考图受控暂存目录（与 generated-images 同级的 dataDir/image-refs/inbound，绝不混入 config/stickers）
 * @param {import('../types.mjs').ImageGenModelConfig | undefined} imageGenCfg
 * @param {string} projectRoot
 * @param {string} [stickersDir]
 * @returns {string}
 */
export function resolveInboundImageRefsDir(imageGenCfg, projectRoot, stickersDir = "") {
  const root = path.resolve(projectRoot || process.cwd());
  const generatedDir = resolveGeneratedImagesDir(imageGenCfg, root, stickersDir);
  const dataDir = path.dirname(generatedDir);
  const defaultDir = path.resolve(dataDir, "image-refs", "inbound");
  const raw = typeof imageGenCfg?.inboundRefDir === "string" ? imageGenCfg.inboundRefDir.trim() : "";
  const candidate = raw ? (path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw)) : defaultDir;

  const resolvedStickers = stickersDir
    ? path.resolve(stickersDir)
    : path.resolve(root, "config/stickers");

  let realCandidate = candidate;
  let realStickers = resolvedStickers;
  try {
    if (fs.existsSync(candidate)) realCandidate = fs.realpathSync(candidate);
  } catch {
    // ignore
  }
  try {
    if (fs.existsSync(resolvedStickers)) realStickers = fs.realpathSync(resolvedStickers);
  } catch {
    // ignore
  }

  if (
    isSameOrInsideDir(candidate, resolvedStickers) ||
    isSameOrInsideDir(realCandidate, realStickers)
  ) {
    return defaultDir;
  }
  return candidate;
}

/**
 * 解析生图留痕只追加 JSONL 账本路径（位于与 generated-images 同级的 dataDir/image-gen-ledger.jsonl）
 * @param {import('../types.mjs').ImageGenModelConfig | undefined} imageGenCfg
 * @param {string} projectRoot
 * @param {string} [stickersDir]
 * @returns {string}
 */
export function resolveImageGenLedgerPath(imageGenCfg, projectRoot, stickersDir = "") {
  const root = path.resolve(projectRoot || process.cwd());
  const generatedDir = resolveGeneratedImagesDir(imageGenCfg, root, stickersDir);
  return path.resolve(path.dirname(generatedDir), "image-gen-ledger.jsonl");
}

/**
 * 判断候选路径是否命中参考图硬排除红线（本子 / 剪贴本 / 日记 / 此刻 / cleared-backups / config/stickers / privateDirs）
 * @param {string} candidatePath
 * @param {string} [stickersDir]
 * @param {string[]} [privateDirs]
 * @returns {boolean}
 */
export function isForbiddenReferencePath(candidatePath, stickersDir = "", privateDirs = []) {
  if (!candidatePath || typeof candidatePath !== "string") return true;
  const rawSegments = candidatePath
    .split(/[\\/]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const seg of rawSegments) {
    for (const forbidden of FORBIDDEN_IMAGE_REF_SEGMENTS) {
      const lowForb = forbidden.toLowerCase();
      if (seg === lowForb || (lowForb === "此刻" && seg.includes("此刻"))) {
        return true;
      }
    }
  }
  for (let i = 0; i < rawSegments.length - 1; i += 1) {
    if (rawSegments[i] === "config" && rawSegments[i + 1] === "stickers") {
      return true;
    }
  }

  const absCand = path.resolve(candidatePath);
  let realCand = absCand;
  try {
    if (fs.existsSync(absCand)) {
      realCand = fs.realpathSync(absCand);
    }
  } catch {
    // ignore
  }

  const realSegments = realCand
    .split(/[\\/]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const seg of realSegments) {
    for (const forbidden of FORBIDDEN_IMAGE_REF_SEGMENTS) {
      const lowForb = forbidden.toLowerCase();
      if (seg === lowForb || (lowForb === "此刻" && seg.includes("此刻"))) {
        return true;
      }
    }
  }

  const checkDirs = [];
  if (stickersDir) checkDirs.push(stickersDir);
  if (Array.isArray(privateDirs)) {
    for (const d of privateDirs) {
      if (d && typeof d === "string") checkDirs.push(d);
    }
  }
  for (const dir of checkDirs) {
    const absDir = path.resolve(dir);
    let realDir = absDir;
    try {
      if (fs.existsSync(absDir)) realDir = fs.realpathSync(absDir);
    } catch {
      // ignore
    }
    if (
      isSameOrInsideDir(absCand, absDir) ||
      isSameOrInsideDir(realCand, absDir) ||
      isSameOrInsideDir(realCand, realDir)
    ) {
      return true;
    }
  }
  return false;
}

const INBOUND_INDEX_FILE = "index.json";

/**
 * 读取进站参考图暂存索引
 * @param {string} inboundDir
 * @returns {import('../types.mjs').StagedInboundImageRef[]}
 */
function readInboundRefIndex(inboundDir) {
  const indexPath = path.join(inboundDir, INBOUND_INDEX_FILE);
  try {
    if (!fs.existsSync(indexPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) =>
        item &&
        typeof item === "object" &&
        typeof item.refId === "string" &&
        typeof item.fileName === "string"
    );
  } catch {
    return [];
  }
}

/**
 * 原子写回进站参考图索引（0600 权限）
 * @param {string} inboundDir
 * @param {import('../types.mjs').StagedInboundImageRef[]} records
 */
function writeInboundRefIndex(inboundDir, records) {
  fs.mkdirSync(inboundDir, { recursive: true });
  const indexPath = path.join(inboundDir, INBOUND_INDEX_FILE);
  const tmpPath = path.join(
    inboundDir,
    `.${INBOUND_INDEX_FILE}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(records, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, indexPath);
    try {
      fs.chmodSync(indexPath, 0o600);
    } catch {
      // Windows ignore
    }
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * 自动滚动清理进站参考图暂存目录（按 TTL 小时与最大张数双向裁剪）
 * @param {string} inboundDir
 * @param {{ now?: number, ttlHours?: number, maxCount?: number }} [opts]
 * @returns {{ removed: number, kept: import('../types.mjs').StagedInboundImageRef[] }}
 */
export function cleanupInboundImageRefs(inboundDir, opts = {}) {
  if (!inboundDir || !fs.existsSync(inboundDir)) {
    return { removed: 0, kept: [] };
  }
  const now = Number(opts.now || Date.now());
  const rawTtl = Number(opts.ttlHours);
  const ttlHours =
    Number.isFinite(rawTtl) && rawTtl > 0 ? rawTtl : DEFAULT_INBOUND_REF_TTL_HOURS;
  const rawMax = Number(opts.maxCount);
  const maxCount =
    Number.isFinite(rawMax) && rawMax >= 1
      ? Math.trunc(rawMax)
      : DEFAULT_INBOUND_REF_MAX_COUNT;
  const cutoff = now - ttlHours * 60 * 60 * 1000;

  let realDir;
  try {
    realDir = fs.realpathSync(path.resolve(inboundDir));
  } catch {
    return { removed: 0, kept: [] };
  }

  const existingRecords = readInboundRefIndex(realDir);
  /** @type {Map<string, import('../types.mjs').StagedInboundImageRef>} */
  const byFile = new Map();
  for (const rec of existingRecords) {
    const base = path.basename(rec.fileName);
    if (base !== rec.fileName || base.startsWith(".")) continue;
    const full = path.join(realDir, base);
    if (!fs.existsSync(full)) continue;
    byFile.set(base, rec);
  }

  // 补扫目录内遗漏的受控图片文件
  try {
    for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".") || entry.name === INBOUND_INDEX_FILE) {
        continue;
      }
      if (byFile.has(entry.name)) continue;
      const full = path.join(realDir, entry.name);
      try {
        const st = fs.statSync(full);
        const verified = verifyGeneratedImagePath(full, realDir);
        if (!verified.ok) continue;
        byFile.set(entry.name, {
          refId: path.parse(entry.name).name,
          fileName: entry.name,
          mime: verified.mime,
          sizeBytes: verified.sizeBytes,
          source: "inbound",
          turnTs: Math.trunc(st.mtimeMs),
          orderIndex: 1,
        });
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  const all = Array.from(byFile.values()).sort((a, b) => {
    if ((b.turnTs || 0) !== (a.turnTs || 0)) return (b.turnTs || 0) - (a.turnTs || 0);
    return (b.orderIndex || 0) - (a.orderIndex || 0);
  });

  /** @type {import('../types.mjs').StagedInboundImageRef[]} */
  const kept = [];
  let removed = 0;

  for (const rec of all) {
    const expired = (rec.turnTs || 0) < cutoff;
    const overLimit = kept.length >= maxCount;
    if (expired || overLimit) {
      const full = path.join(realDir, path.basename(rec.fileName));
      try {
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // ignore
      }
      removed += 1;
    } else {
      kept.push(rec);
    }
  }

  if (removed > 0 || kept.length !== existingRecords.length) {
    writeInboundRefIndex(realDir, kept);
  }

  return { removed, kept };
}

/**
 * 将进站普通照片（排除 sticker）经魔数与大小校验后受控落盘至 image-refs/inbound/，并执行自动滚动清理
 * @param {{
 *   localPath?: string,
 *   buffer?: Buffer,
 *   source?: string,
 *   turnTs?: number,
 *   orderIndex?: number,
 *   config?: import('../types.mjs').ImageGenModelConfig,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   now?: number
 * }} opts
 * @returns {{ ok: true, ref: import('../types.mjs').StagedInboundImageRef, filePath: string } | { ok: false, error: string }}
 */
export function stageInboundImageRef(opts) {
  let buf = opts.buffer;
  if (!buf && opts.localPath) {
    try {
      const st = fs.statSync(opts.localPath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_INBOUND_REF_BYTES) {
        return { ok: false, error: "进站图片大小超出允许范围（需 <= 15 MB）" };
      }
      buf = fs.readFileSync(opts.localPath);
    } catch {
      return { ok: false, error: "读取进站图片失败" };
    }
  }
  if (!buf || buf.length === 0) {
    return { ok: false, error: "进站图片内容为空" };
  }
  if (buf.length > MAX_INBOUND_REF_BYTES) {
    return { ok: false, error: "进站图片超过 15 MB 上限" };
  }

  const mime = detectImageMimeFromMagicBytes(buf);
  if (!mime || !ALLOWED_GENERATED_IMAGE_MIMES.has(mime)) {
    return { ok: false, error: "进站图片格式校验失败（仅支持 PNG / JPEG / WebP）" };
  }

  const cfg = opts.config;
  const inboundDir = resolveInboundImageRefsDir(cfg, opts.projectRoot, opts.stickersDir);
  fs.mkdirSync(inboundDir, { recursive: true });
  const realDir = fs.realpathSync(inboundDir);

  const ext = mimeToImageExtension(mime);
  const turnTs = Math.trunc(Number(opts.turnTs || opts.now || Date.now()));
  const orderIndex = Math.max(1, Math.trunc(Number(opts.orderIndex || 1)));
  let refId = `in_${turnTs}_${orderIndex}`;
  let fileName = `${refId}${ext}`;
  let targetPath = path.join(realDir, fileName);
  if (fs.existsSync(targetPath)) {
    refId = `in_${turnTs}_${orderIndex}_${crypto.randomBytes(2).toString("hex")}`;
    fileName = `${refId}${ext}`;
    targetPath = path.join(realDir, fileName);
  }

  try {
    fs.writeFileSync(targetPath, buf, { mode: 0o600 });
    try {
      fs.chmodSync(targetPath, 0o600);
    } catch {
      // Windows ignore
    }
  } catch {
    return { ok: false, error: "进站参考图写入暂存目录失败" };
  }

  /** @type {import('../types.mjs').StagedInboundImageRef} */
  const record = {
    refId,
    fileName,
    mime: /** @type {'image/png'|'image/jpeg'|'image/webp'} */ (mime),
    sizeBytes: buf.length,
    source: String(opts.source || "inbound").trim() || "inbound",
    turnTs,
    orderIndex,
  };

  const existing = readInboundRefIndex(realDir);
  existing.unshift(record);
  writeInboundRefIndex(realDir, existing);

  cleanupInboundImageRefs(realDir, {
    now: Number(opts.now || turnTs || Date.now()),
    ttlHours: cfg?.inboundRefTtlHours,
    maxCount: cfg?.inboundRefMaxCount,
  });

  return { ok: true, ref: record, filePath: targetPath };
}

/**
 * 列举当前可供 butler 使用的参考图元信息清单（近期进站图 + 近期生成图，严禁含 base64）
 * @param {{
 *   config?: import('../types.mjs').ImageGenModelConfig,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   currentTurnRefIds?: string[],
 *   now?: number,
 *   maxGenerated?: number
 * }} opts
 * @returns {{
 *   inbound: import('../types.mjs').StagedInboundImageRef[],
 *   generated: import('../types.mjs').StagedInboundImageRef[]
 * }}
 */
export function listAvailableImageRefs(opts) {
  const cfg = opts.config;
  const now = Number(opts.now || Date.now());
  const currentSet = new Set(Array.isArray(opts.currentTurnRefIds) ? opts.currentTurnRefIds : []);

  const inboundDir = resolveInboundImageRefsDir(cfg, opts.projectRoot, opts.stickersDir);
  const { kept } = cleanupInboundImageRefs(inboundDir, {
    now,
    ttlHours: cfg?.inboundRefTtlHours,
    maxCount: cfg?.inboundRefMaxCount,
  });
  const inbound = kept.map((item) => ({
    ...item,
    isCurrentTurn: currentSet.has(item.refId) || currentSet.has(item.fileName),
  }));

  const maxGenerated = Math.max(1, Math.min(20, Math.trunc(Number(opts.maxGenerated || 10))));
  const generatedDir = resolveGeneratedImagesDir(cfg, opts.projectRoot, opts.stickersDir);
  /** @type {import('../types.mjs').StagedInboundImageRef[]} */
  const generated = [];
  if (fs.existsSync(generatedDir)) {
    try {
      const realGenDir = fs.realpathSync(generatedDir);
      const entries = fs
        .readdirSync(realGenDir, { withFileTypes: true })
        .filter((e) => e.isFile() && !e.name.startsWith("."))
        .map((e) => {
          const full = path.join(realGenDir, e.name);
          const st = fs.statSync(full);
          return { name: e.name, full, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);

      for (const entry of entries) {
        if (generated.length >= maxGenerated) break;
        const verified = verifyGeneratedImagePath(entry.full, realGenDir);
        if (!verified.ok) continue;
        generated.push({
          refId: path.parse(verified.fileName).name,
          fileName: verified.fileName,
          mime: verified.mime,
          sizeBytes: verified.sizeBytes,
          source: "generated",
          turnTs: Math.trunc(entry.mtimeMs),
          orderIndex: generated.length + 1,
          isCurrentTurn: false,
        });
      }
    } catch {
      // ignore
    }
  }

  return { inbound, generated };
}

/**
 * 校验并解析单张参考图或 mask 路径：
 * - 严格 realpathSync 校验位于受控目录（image-refs/inbound/、generated-images/、workspace-io/unpacked/ 或显式配置的 referenceDirs）内；
 * - 严防路径穿越与软链逃逸；
 * - 硬拒绝 本子 / 剪贴本 / 日记 / 此刻 / cleared-backups / config/stickers / privateDirs；
 * - 校验真实魔数为 PNG / JPEG / WebP 且 <= 15 MB。
 *
 * @param {string} rawRef
 * @param {{
 *   config?: import('../types.mjs').ImageGenModelConfig,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   privateDirs?: string[],
 *   workspaceIoDir?: string
 * }} opts
 * @returns {{
 *   ok: true,
 *   resolvedPath: string,
 *   fileName: string,
 *   mime: 'image/png'|'image/jpeg'|'image/webp',
 *   sizeBytes: number,
 *   buffer: Buffer,
 *   refLabel: string
 * } | {
 *   ok: false,
 *   error: string,
 *   blocked?: boolean
 * }}
 */
export function resolveControlledReferenceImagePath(rawRef, opts) {
  const ref = String(rawRef || "").trim();
  if (!ref || ref.includes("\0") || CONTROL_CHAR_RE.test(ref)) {
    return { ok: false, error: "参考图标识为空或包含非法字符", blocked: true };
  }
  // 严格拒绝任何 .. 路径穿越段
  if (ref.split(/[\\/]+/).some((seg) => seg === "..")) {
    return { ok: false, error: "已拦截非法路径穿越的参考图请求", blocked: true };
  }

  const root = path.resolve(opts.projectRoot || process.cwd());
  const cfg = opts.config;
  const stickersDir = opts.stickersDir || path.resolve(root, "config/stickers");
  const privateDirs = Array.isArray(opts.privateDirs) ? opts.privateDirs : [];

  if (isForbiddenReferencePath(ref, stickersDir, privateDirs)) {
    return {
      ok: false,
      error: "参考图位于受保护目录（私有空间、表情包或隔离备份），已拒绝读取",
      blocked: true,
    };
  }

  const inboundDir = resolveInboundImageRefsDir(cfg, root, stickersDir);
  const generatedDir = resolveGeneratedImagesDir(cfg, root, stickersDir);
  const workspaceIoRoot = opts.workspaceIoDir
    ? path.isAbsolute(opts.workspaceIoDir)
      ? path.resolve(opts.workspaceIoDir)
      : path.resolve(root, opts.workspaceIoDir)
    : path.resolve(root, "./data/workspace-io");
  const unpackedDir = path.join(workspaceIoRoot, "unpacked");
  const rawRefDirs = Array.isArray(cfg?.referenceDirs) ? cfg.referenceDirs : [];
  /** @type {string[]} */
  const allowedRefDirs = [];
  for (const d of rawRefDirs) {
    if (typeof d !== "string" || !d.trim()) continue;
    const absD = path.isAbsolute(d.trim()) ? path.resolve(d.trim()) : path.resolve(root, d.trim());
    if (isForbiddenReferencePath(absD, stickersDir, privateDirs)) continue;
    if (fs.existsSync(absD)) {
      try {
        const realD = fs.realpathSync(absD);
        if (fs.statSync(realD).isDirectory() && !isForbiddenReferencePath(realD, stickersDir, privateDirs)) {
          allowedRefDirs.push(realD);
        }
      } catch {
        // ignore
      }
    }
  }

  /** @type {Array<{ dir: string, candidate: string }>} */
  const candidates = [];

  // 1. 优先查 image-refs/inbound/（支持 refId、带扩展名 fileName 或相对/绝对路径）
  if (fs.existsSync(inboundDir)) {
    try {
      const realInbound = fs.realpathSync(inboundDir);
      const indexRecs = readInboundRefIndex(realInbound);
      const matchedRec = indexRecs.find((r) => r.refId === ref || r.fileName === ref);
      if (matchedRec) {
        candidates.push({ dir: realInbound, candidate: path.join(realInbound, matchedRec.fileName) });
      }
      const base = path.basename(ref);
      if (base === ref && !base.startsWith(".")) {
        candidates.push({ dir: realInbound, candidate: path.join(realInbound, base) });
        for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
          candidates.push({ dir: realInbound, candidate: path.join(realInbound, `${base}${ext}`) });
        }
      } else if (path.isAbsolute(ref)) {
        candidates.push({ dir: realInbound, candidate: path.resolve(ref) });
      }
    } catch {
      // ignore
    }
  }

  // 2. 查 generated-images/
  if (fs.existsSync(generatedDir)) {
    try {
      const realGen = fs.realpathSync(generatedDir);
      const base = path.basename(ref);
      if (base === ref && !base.startsWith(".")) {
        candidates.push({ dir: realGen, candidate: path.join(realGen, base) });
        for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
          candidates.push({ dir: realGen, candidate: path.join(realGen, `${base}${ext}`) });
        }
      } else if (path.isAbsolute(ref)) {
        candidates.push({ dir: realGen, candidate: path.resolve(ref) });
      }
    } catch {
      // ignore
    }
  }

  // 2.5 查 workspace-io/unpacked/（打通受控解压工作区内的 PNG / JPEG / WebP 参考图）
  if (fs.existsSync(unpackedDir)) {
    try {
      const realUnpacked = fs.realpathSync(unpackedDir);
      if (
        fs.statSync(realUnpacked).isDirectory() &&
        !isForbiddenReferencePath(realUnpacked, stickersDir, privateDirs)
      ) {
        if (path.isAbsolute(ref)) {
          candidates.push({ dir: realUnpacked, candidate: path.resolve(ref) });
        } else {
          const normRel = ref
            .replace(/\\/g, "/")
            .replace(/^(\.\/)+/, "")
            .replace(/^\/+/, "");
          const stripped = normRel
            .replace(/^workspace-io\/unpacked\//i, "")
            .replace(/^unpacked\//i, "");
          if (stripped) {
            candidates.push({ dir: realUnpacked, candidate: path.resolve(realUnpacked, stripped) });
          }
          if (normRel && normRel !== stripped) {
            candidates.push({ dir: realUnpacked, candidate: path.resolve(realUnpacked, normRel) });
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 3. 查显式配置的只读 referenceDirs
  for (const realRefDir of allowedRefDirs) {
    if (path.isAbsolute(ref)) {
      candidates.push({ dir: realRefDir, candidate: path.resolve(ref) });
    } else {
      const cleanRel = ref.replace(/^\/+/, "");
      candidates.push({ dir: realRefDir, candidate: path.resolve(realRefDir, cleanRel) });
    }
  }

  let sawBoundaryViolation = false;
  let sawInvalidFormat = false;

  for (const { dir, candidate } of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let realTarget;
    let stat;
    try {
      realTarget = fs.realpathSync(candidate);
      stat = fs.statSync(realTarget);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    if (
      !isStrictlyInsideDir(realTarget, dir) ||
      isForbiddenReferencePath(realTarget, stickersDir, privateDirs)
    ) {
      sawBoundaryViolation = true;
      continue;
    }
    if (stat.size <= 0 || stat.size > MAX_GENERATED_IMAGE_BYTES) {
      return { ok: false, error: `参考图「${path.basename(realTarget)}」大小超出 15 MB 上限` };
    }
    let buffer;
    try {
      buffer = fs.readFileSync(realTarget);
    } catch {
      return { ok: false, error: `无法读取参考图「${path.basename(realTarget)}」` };
    }
    const mime = detectImageMimeFromMagicBytes(buffer);
    if (!mime || !ALLOWED_GENERATED_IMAGE_MIMES.has(mime)) {
      sawInvalidFormat = true;
      continue;
    }
    return {
      ok: true,
      resolvedPath: realTarget,
      fileName: path.basename(realTarget),
      mime: /** @type {'image/png'|'image/jpeg'|'image/webp'} */ (mime),
      sizeBytes: buffer.length,
      buffer,
      refLabel: path.basename(realTarget),
    };
  }

  if (sawBoundaryViolation) {
    return {
      ok: false,
      error: "参考图路径超出受控允许目录或命中受保护目录（已拦截软链逃逸/越权读取）",
      blocked: true,
    };
  }
  if (sawInvalidFormat) {
    return {
      ok: false,
      error: "参考图格式校验失败（仅支持 PNG / JPEG / WebP）",
    };
  }
  return {
    ok: false,
    error: `未找到可用的参考图「${path.basename(ref)}」，请先发送图片或确认参考图仍在有效期内`,
  };
}

/**
 * 构造 /v1/images/edits 的 Node 24 原生 FormData（严禁手写 Content-Type、严禁传 response_format 或 standard/hd）
 * @param {{
 *   model: string,
 *   prompt: string,
 *   images: Array<{ buffer: Buffer, mime: string, fileName: string }>,
 *   mask?: { buffer: Buffer, mime: string, fileName: string } | null,
 *   size?: string,
 *   quality?: string,
 *   outputFormat?: string,
 *   outputCompression?: number | null
 * }} params
 * @returns {FormData}
 */
export function buildImageEditFormData(params) {
  const formData = new FormData();
  formData.append("model", params.model);
  formData.append("prompt", String(params.prompt || "").slice(0, 4000));
  formData.append("n", "1");

  for (const img of params.images) {
    const blob = new Blob([img.buffer], { type: img.mime });
    formData.append("image[]", blob, img.fileName);
  }

  if (params.mask) {
    const maskBlob = new Blob([params.mask.buffer], { type: params.mask.mime });
    formData.append("mask", maskBlob, params.mask.fileName);
  }

  if (params.size) {
    formData.append("size", params.size);
  }
  if (params.quality && ALLOWED_IMAGE_GEN_QUALITY_SET.has(params.quality)) {
    formData.append("quality", params.quality);
  }
  if (params.outputFormat && ALLOWED_IMAGE_GEN_FORMAT_SET.has(params.outputFormat)) {
    formData.append("output_format", params.outputFormat);
    if (
      (params.outputFormat === "jpeg" || params.outputFormat === "webp") &&
      typeof params.outputCompression === "number" &&
      Number.isInteger(params.outputCompression) &&
      params.outputCompression >= 0 &&
      params.outputCompression <= 100
    ) {
      formData.append("output_compression", String(params.outputCompression));
    }
  }

  return formData;
}

/**
 * 清洗并截断生图账本的提示词预览（不写密钥与 base64，截断前 120 字）
 * @param {unknown} rawPrompt
 * @param {string} [apiKey]
 * @returns {string}
 */
function sanitizeLedgerPromptPreview(rawPrompt, apiKey = "") {
  const cleaned = redactImageGenSecret(String(rawPrompt || ""), apiKey)
    .replace(/data:image\/[^;\s]+;base64,[A-Za-z0-9+/=]+/gi, "[BASE64_OMITTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= 120) return cleaned;
  return `${cleaned.slice(0, 119)}…`;
}

/**
 * 读取并折叠生图留痕 JSONL 账本（支持只追加 outbound_update 事件折叠，绝不含明文 Key 或敏感绝对路径）
 * @param {string} ledgerPath
 * @param {{ limit?: number, offset?: number }} [opts]
 * @returns {{
 *   total: number,
 *   okCount: number,
 *   failedCount: number,
 *   byMode: { generate: number, edit: number, test_sample: number },
 *   items: Array<Record<string, any>>
 * }}
 */
export function readImageGenLedger(ledgerPath, opts = {}) {
  const empty = {
    total: 0,
    okCount: 0,
    failedCount: 0,
    byMode: { generate: 0, edit: 0, test_sample: 0 },
    items: [],
  };
  if (!ledgerPath || !fs.existsSync(ledgerPath)) {
    return empty;
  }
  let raw = "";
  try {
    raw = fs.readFileSync(ledgerPath, "utf8");
  } catch {
    return empty;
  }

  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  /** @type {string[]} */
  const order = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || typeof obj.id !== "string" || !obj.id) continue;

    if (obj.type === "outbound_update") {
      const target = byId.get(obj.id);
      if (target && typeof obj.channel === "string" && obj.channel) {
        if (!target.outbound || typeof target.outbound !== "object") {
          target.outbound = {};
        }
        target.outbound[obj.channel] = {
          status: String(obj.status || "skipped"),
          ...(obj.reason ? { reason: redactImageGenSecret(String(obj.reason)).slice(0, 120) } : {}),
          ...(obj.at ? { at: Number(obj.at) } : {}),
        };
      }
      continue;
    }

    if (!byId.has(obj.id)) {
      order.push(obj.id);
    }
    byId.set(obj.id, {
      id: obj.id,
      ts: Number(obj.ts || 0),
      mode: obj.mode === "edit" || obj.mode === "test_sample" ? obj.mode : "generate",
      model: String(obj.model || ""),
      count: Number(obj.count || 0),
      size: String(obj.size || ""),
      quality: String(obj.quality || ""),
      outputFormat: String(obj.outputFormat || ""),
      promptPreview: sanitizeLedgerPromptPreview(obj.promptPreview || ""),
      refCount: Number(obj.refCount || 0),
      refFiles: Array.isArray(obj.refFiles)
        ? obj.refFiles.map((f) => path.basename(String(f || ""))).filter(Boolean)
        : [],
      outputFile: obj.outputFile ? path.basename(String(obj.outputFile)) : "",
      sizeBytes: Number(obj.sizeBytes || 0),
      mime: String(obj.mime || ""),
      status: obj.status === "ok" ? "ok" : "failed",
      errorReason: obj.errorReason ? redactImageGenSecret(String(obj.errorReason)).slice(0, 160) : "",
      outbound: obj.outbound && typeof obj.outbound === "object" ? { ...obj.outbound } : {},
    });
  }

  const all = order.map((id) => byId.get(id)).filter(Boolean);
  let okCount = 0;
  let failedCount = 0;
  const byMode = { generate: 0, edit: 0, test_sample: 0 };
  for (const item of all) {
    if (item.status === "ok") okCount += 1;
    else failedCount += 1;
    if (item.mode === "edit") byMode.edit += 1;
    else if (item.mode === "test_sample") byMode.test_sample += 1;
    else byMode.generate += 1;
  }

  const reversed = all.slice().reverse();
  const offset = Math.max(0, Math.trunc(Number(opts.offset || 0)));
  const rawLimit = Number(opts.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
      : 20;

  return {
    total: all.length,
    okCount,
    failedCount,
    byMode,
    items: reversed.slice(offset, offset + limit),
  };
}

/**
 * 当 JSONL 行数超过阈值时轻量压缩裁剪至最近 maxEntries 条（原子替换并保持 0600 权限）
 * @param {string} ledgerPath
 * @param {number} [maxEntries]
 */
function compactImageGenLedgerIfNeeded(
  ledgerPath,
  maxEntries = DEFAULT_IMAGE_GEN_LEDGER_MAX_ENTRIES
) {
  try {
    if (!fs.existsSync(ledgerPath)) return;
    const raw = fs.readFileSync(ledgerPath, "utf8");
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length <= maxEntries + 40) return;

    const folded = readImageGenLedger(ledgerPath, { limit: maxEntries, offset: 0 });
    const chronological = folded.items.slice().reverse();
    const content =
      chronological.map((item) => JSON.stringify(item)).join("\n") +
      (chronological.length > 0 ? "\n" : "");
    const dir = path.dirname(ledgerPath);
    const tmpPath = path.join(
      dir,
      `.${path.basename(ledgerPath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
    );
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, ledgerPath);
    try {
      fs.chmodSync(ledgerPath, 0o600);
    } catch {
      // Windows ignore
    }
  } catch {
    // ignore compaction errors
  }
}

/**
 * 向生图留痕 JSONL 账本追加一条记录（0600 权限，自动脱敏，不写密钥与 base64）
 * @param {string} ledgerPath
 * @param {{
 *   id?: string,
 *   ts?: number,
 *   mode: 'generate'|'edit'|'test_sample',
 *   model?: string,
 *   size?: string,
 *   quality?: string,
 *   outputFormat?: string,
 *   prompt?: string,
 *   refCount?: number,
 *   refFiles?: string[],
 *   outputFile?: string,
 *   sizeBytes?: number,
 *   mime?: string,
 *   status: 'ok'|'failed',
 *   errorReason?: string,
 *   outbound?: Record<string, { status: 'sent'|'failed'|'blocked'|'skipped', reason?: string, at?: number }>,
 *   apiKeyForRedact?: string
 * }} entry
 * @param {{ maxEntries?: number }} [opts]
 * @returns {string} record id
 */
export function appendImageGenLedgerEntry(ledgerPath, entry, opts = {}) {
  const id =
    typeof entry?.id === "string" && entry.id.trim()
      ? entry.id.trim()
      : `ig_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
  if (!ledgerPath) return id;
  try {
    const dir = path.dirname(ledgerPath);
    fs.mkdirSync(dir, { recursive: true });
    const status = entry.status === "ok" ? "ok" : "failed";
    const record = {
      id,
      ts: Math.trunc(Number(entry.ts || Date.now())),
      mode: entry.mode === "edit" || entry.mode === "test_sample" ? entry.mode : "generate",
      model: String(entry.model || ""),
      count: status === "ok" ? 1 : 0,
      size: String(entry.size || ""),
      quality: String(entry.quality || ""),
      outputFormat: String(entry.outputFormat || ""),
      promptPreview: sanitizeLedgerPromptPreview(entry.prompt || "", entry.apiKeyForRedact || ""),
      refCount: Math.max(0, Math.trunc(Number(entry.refCount || 0))),
      refFiles: Array.isArray(entry.refFiles)
        ? entry.refFiles.map((f) => path.basename(String(f || ""))).filter(Boolean).slice(0, 12)
        : [],
      outputFile: entry.outputFile ? path.basename(String(entry.outputFile)) : "",
      sizeBytes: Math.max(0, Math.trunc(Number(entry.sizeBytes || 0))),
      mime: String(entry.mime || ""),
      status,
      errorReason: entry.errorReason
        ? redactImageGenSecret(String(entry.errorReason), entry.apiKeyForRedact || "").slice(0, 160)
        : "",
      outbound: entry.outbound && typeof entry.outbound === "object" ? entry.outbound : {},
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(ledgerPath, 0o600);
    } catch {
      // Windows ignore
    }
    compactImageGenLedgerIfNeeded(ledgerPath, opts.maxEntries);
  } catch {
    // 绝不因写账本异常影响主流程
  }
  return id;
}

/**
 * 以只追加状态事件方式回写某条生图记录的出站通道投递状态（webchat / feishu）
 * @param {string} ledgerPath
 * @param {string | undefined} id
 * @param {'webchat'|'feishu'|string} channel
 * @param {{ status: 'sent'|'failed'|'blocked'|'skipped', reason?: string, at?: number }} statusObj
 */
export function updateImageGenLedgerOutbound(ledgerPath, id, channel, statusObj) {
  if (!ledgerPath || !id || !channel || !statusObj) return;
  try {
    const dir = path.dirname(ledgerPath);
    fs.mkdirSync(dir, { recursive: true });
    const ev = {
      type: "outbound_update",
      id: String(id),
      channel: String(channel),
      status: String(statusObj.status || "skipped"),
      ...(statusObj.reason
        ? { reason: redactImageGenSecret(String(statusObj.reason)).slice(0, 120) }
        : {}),
      at: Math.trunc(Number(statusObj.at || Date.now())),
    };
    fs.appendFileSync(ledgerPath, `${JSON.stringify(ev)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    try {
      fs.chmodSync(ledgerPath, 0o600);
    } catch {
      // Windows ignore
    }
  } catch {
    // ignore
  }
}

/**
 * 将 HTTP 状态码映射为简短中文失败原因（绝不回传 Key 或大段原始 JSON）
 * @param {number} status
 * @returns {string}
 */
function mapHttpStatusToZhReason(status) {
  if (status === 401 || status === 403) {
    return `鉴权失败（HTTP ${status}），请检查 API Key 或权限`;
  }
  if (status === 402 || status === 429) {
    return `接口额度不足或触发限流（HTTP ${status}）`;
  }
  if (status === 400 || status === 404 || status === 422) {
    return `接口或模型参数被拒绝（HTTP ${status}），请检查模型名与尺寸配置`;
  }
  if (status >= 500) {
    return `生图服务端异常（HTTP ${status}），请稍后重试`;
  }
  return `生图接口请求失败（HTTP ${status}）`;
}

/**
 * 带大小上限与防 SSRF 重定向 DNS 复检的二次图片拉取
 * @param {URL} initialUrl
 * @param {URL} baseUrlParsed
 * @param {number} timeoutMs
 * @param {typeof fetch} fetchImpl
 * @param {((hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>) | null} [lookupImpl]
 * @returns {Promise<{ ok: true, buffer: Buffer } | { ok: false, error: string }>}
 */
async function fetchSecondaryImageBuffer(initialUrl, baseUrlParsed, timeoutMs, fetchImpl, lookupImpl) {
  let currentUrl = initialUrl;
  const maxRedirects = 2;
  const startedAt = Date.now();

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const remainingMs = Math.max(1000, timeoutMs - (Date.now() - startedAt));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);
    let res;
    try {
      res = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
      });
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "AbortError";
      return {
        ok: false,
        error: isTimeout ? "拉取生成图片超时" : "拉取生成图片网络失败",
      };
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.("location");
      if (!loc || hop === maxRedirects) {
        return { ok: false, error: "图片地址重定向异常" };
      }
      let nextUrlStr;
      try {
        nextUrlStr = new URL(loc, currentUrl).toString();
      } catch {
        return { ok: false, error: "图片重定向地址无效" };
      }
      const nextCheck = await validateSecondaryImageUrlWithDns(nextUrlStr, baseUrlParsed, lookupImpl);
      if (!nextCheck.ok) {
        return { ok: false, error: nextCheck.error };
      }
      currentUrl = nextCheck.parsed;
      continue;
    }

    if (!res.ok) {
      return { ok: false, error: `拉取生成图片失败（HTTP ${res.status}）` };
    }

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_GENERATED_IMAGE_BYTES) {
      return { ok: false, error: "生成的图片体积超过 15 MB 上限" };
    }

    let buf;
    try {
      buf = Buffer.from(await res.arrayBuffer());
    } catch {
      return { ok: false, error: "读取生成图片内容失败" };
    }
    if (buf.length === 0) {
      return { ok: false, error: "接口返回的图片内容为空" };
    }
    if (buf.length > MAX_GENERATED_IMAGE_BYTES) {
      return { ok: false, error: "生成的图片体积超过 15 MB 上限" };
    }
    return { ok: true, buffer: buf };
  }

  return { ok: false, error: "拉取生成图片失败" };
}

/**
 * 解析 OpenAI 兼容生图 / 改图接口响应，并按魔数校验后落盘至受控 generated-images 目录
 * @param {{
 *   res: Response,
 *   baseUrlParsed: URL,
 *   timeoutMs: number,
 *   startedAt: number,
 *   config: import('../types.mjs').ImageGenModelConfig,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   fetchImpl: typeof fetch,
 *   lookupImpl?: ((hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>) | null,
 *   apiKey: string,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>,
 *   filePrefix?: string
 * }} opts
 * @returns {Promise<{
 *   ok: true,
 *   image: import('../types.mjs').ButlerGeneratedImage
 * } | {
 *   ok: false,
 *   error: string
 * }>}
 */
async function parseAndSaveImageApiResponse(opts) {
  const { res, baseUrlParsed, timeoutMs, startedAt, config, fetchImpl, apiKey } = opts;

  if (!res.ok) {
    return {
      ok: false,
      error: mapHttpStatusToZhReason(res.status),
    };
  }

  let payload;
  try {
    payload = /** @type {any} */ (await res.json());
  } catch {
    return { ok: false, error: "生图接口返回数据格式异常（非有效 JSON）。" };
  }

  const firstItem = Array.isArray(payload?.data) ? payload.data[0] : null;
  if (!firstItem || typeof firstItem !== "object") {
    return { ok: false, error: "生图接口未返回有效图片结果。" };
  }

  /** @type {Buffer | null} */
  let imageBuf = null;
  if (typeof firstItem.b64_json === "string" && firstItem.b64_json.trim()) {
    try {
      const cleanedB64 = firstItem.b64_json.replace(/^data:[^;]+;base64,/i, "").trim();
      imageBuf = Buffer.from(cleanedB64, "base64");
    } catch {
      return { ok: false, error: "生图返回的 Base64 图片数据解码失败。" };
    }
  } else if (typeof firstItem.url === "string" && firstItem.url.trim()) {
    const urlCheck = await validateSecondaryImageUrlWithDns(
      firstItem.url,
      baseUrlParsed,
      opts.lookupImpl
    );
    if (!urlCheck.ok) {
      return { ok: false, error: urlCheck.error };
    }
    const elapsed = Date.now() - startedAt;
    const remainingTimeout = Math.max(5000, timeoutMs - elapsed);
    const fetched = await fetchSecondaryImageBuffer(
      urlCheck.parsed,
      baseUrlParsed,
      remainingTimeout,
      fetchImpl,
      opts.lookupImpl
    );
    if (!fetched.ok) {
      return { ok: false, error: fetched.error };
    }
    imageBuf = fetched.buffer;
  } else {
    return { ok: false, error: "生图接口未返回 b64_json 或 url 图片字段。" };
  }

  if (!imageBuf || imageBuf.length === 0) {
    return { ok: false, error: "生成的图片内容为空。" };
  }
  if (imageBuf.length > MAX_GENERATED_IMAGE_BYTES) {
    return { ok: false, error: "生成的图片超过 15 MB 大小上限。" };
  }

  const mime = detectImageMimeFromMagicBytes(imageBuf);
  if (!mime || !ALLOWED_GENERATED_IMAGE_MIMES.has(mime)) {
    return {
      ok: false,
      error: "生图返回的内容不是合法图片格式（仅接受 PNG / JPEG / WebP，已拦截伪装内容）。",
    };
  }

  const ext = mimeToImageExtension(mime);
  const generatedDir = resolveGeneratedImagesDir(config, opts.projectRoot, opts.stickersDir);
  fs.mkdirSync(generatedDir, { recursive: true });
  const realDir = fs.realpathSync(generatedDir);

  const prefix = opts.filePrefix || "gen";
  const fileName = `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}${ext}`;
  const targetPath = path.join(realDir, fileName);

  try {
    fs.writeFileSync(targetPath, imageBuf, { mode: 0o600 });
    const realTarget = fs.realpathSync(targetPath);
    if (!isStrictlyInsideDir(realTarget, realDir)) {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        // ignore
      }
      return { ok: false, error: "图片落盘路径安全校验失败。" };
    }
    return {
      ok: true,
      image: {
        path: realTarget,
        mime: /** @type {'image/png' | 'image/jpeg' | 'image/webp'} */ (mime),
        sizeBytes: imageBuf.length,
        fileName,
        imageUrl: `/api/attachments/generated/${encodeURIComponent(fileName)}`,
      },
    };
  } catch (err) {
    opts.logger?.warn?.(
      `[image-gen] Failed to save generated image: ${redactImageGenSecret(err instanceof Error ? err.message : String(err), apiKey)}`
    );
    return { ok: false, error: "生成图片写入受控目录失败。" };
  }
}

/**
 * 调用 OpenAI 兼容生图接口并将图片安全落盘至受控 generated-images 目录
 * 硬边界：无每日张数计数或配额限制，仅受总开关 enabled、单次 timeoutMs 与不无限重试约束。
 *
 * @param {{
 *   prompt: string,
 *   size?: string,
 *   quality?: string,
 *   config: import('../types.mjs').ImageGenModelConfig | undefined,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   ledgerPath?: string,
 *   fetchImpl?: typeof fetch,
 *   lookupImpl?: ((hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>) | null,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 * @returns {Promise<{
 *   ok: true,
 *   image: import('../types.mjs').ButlerGeneratedImage,
 *   ledgerId: string
 * } | {
 *   ok: false,
 *   error: string,
 *   ledgerId: string
 * }>}
 */
export async function generateImageToControlledDir(opts) {
  const cfg = opts.config;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const ledgerPath =
    opts.ledgerPath || resolveImageGenLedgerPath(cfg, opts.projectRoot, opts.stickersDir);
  const rawPrompt = String(opts.prompt || "").trim();
  const apiKeyForRedact = typeof cfg?.apiKey === "string" ? cfg.apiKey.trim() : "";

  /**
   * @param {string} error
   * @param {{ model?: string, size?: string, quality?: string, outputFormat?: string }} [meta]
   */
  const failWithLedger = (error, meta = {}) => {
    const ledgerId = appendImageGenLedgerEntry(ledgerPath, {
      mode: "generate",
      model: meta.model ?? String(cfg?.model || ""),
      size: meta.size ?? String(opts.size || cfg?.size || ""),
      quality: meta.quality ?? String(opts.quality || cfg?.quality || ""),
      outputFormat: meta.outputFormat ?? String(cfg?.outputFormat || ""),
      prompt: rawPrompt,
      refCount: 0,
      refFiles: [],
      status: "failed",
      errorReason: error,
      apiKeyForRedact,
    });
    return { ok: /** @type {const} */ (false), error, ledgerId };
  };

  if (!cfg || cfg.enabled !== true) {
    return failWithLedger("生图功能当前未启用，可在控制面板「生图模型」卡片中配置并开启。");
  }

  const baseCheck = normalizeImageGenBaseUrl(cfg.baseUrl || "");
  if (!baseCheck.ok) {
    return failWithLedger(`生图接口配置不完整：${baseCheck.error}。`);
  }

  const modelCheck = validateImageGenModel(cfg.model || "");
  if (!modelCheck.ok || !modelCheck.model) {
    return failWithLedger("生图模型名未配置，请在控制面板填写模型名。");
  }

  const apiKey = apiKeyForRedact;
  if (!apiKey) {
    return failWithLedger("生图 API Key 未配置，请在控制面板保存 API Key。", {
      model: modelCheck.model,
    });
  }

  if (!rawPrompt) {
    return failWithLedger("缺少画面描述（prompt），无法生成图片。", {
      model: modelCheck.model,
    });
  }

  const sizeCandidate =
    typeof opts.size === "string" && opts.size.trim() ? opts.size.trim() : cfg.size || "";
  const sizeCheck = validateImageGenSize(sizeCandidate);
  if (!sizeCheck.ok) {
    return failWithLedger(sizeCheck.error, { model: modelCheck.model });
  }

  const qualityCandidate =
    typeof opts.quality === "string" && opts.quality.trim()
      ? opts.quality.trim()
      : cfg.quality || "";
  const qualityCheck = validateImageGenQuality(qualityCandidate);
  if (!qualityCheck.ok) {
    return failWithLedger(qualityCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
    });
  }

  const formatCheck = validateImageGenOutputFormat(cfg.outputFormat);
  if (!formatCheck.ok) {
    return failWithLedger(formatCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
    });
  }

  const compressionCheck =
    formatCheck.outputFormat === "jpeg" || formatCheck.outputFormat === "webp"
      ? validateImageGenOutputCompression(cfg.outputCompression, formatCheck.outputFormat)
      : { ok: true, outputCompression: null };
  if (!compressionCheck.ok) {
    return failWithLedger(compressionCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
    });
  }

  const timeoutCheck = validateImageGenTimeoutMs(cfg.timeoutMs);
  const timeoutMs = timeoutCheck.ok ? timeoutCheck.timeoutMs : DEFAULT_IMAGE_GEN_TIMEOUT_MS;

  const endpoint = buildGenerationsEndpoint(baseCheck.apiRoot);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    const reqBody = buildImageGenRequestBody({
      model: modelCheck.model,
      prompt: rawPrompt,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
      outputCompression: compressionCheck.outputCompression,
    });
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(reqBody),
      signal: controller.signal,
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return failWithLedger(
      isTimeout
        ? `生图请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请稍后重试。`
        : "连接生图接口失败，请检查网络或接口地址。",
      {
        model: modelCheck.model,
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
      }
    );
  } finally {
    clearTimeout(timer);
  }

  const saved = await parseAndSaveImageApiResponse({
    res,
    baseUrlParsed: baseCheck.parsed,
    timeoutMs,
    startedAt,
    config: cfg,
    projectRoot: opts.projectRoot,
    stickersDir: opts.stickersDir,
    fetchImpl,
    lookupImpl: opts.lookupImpl,
    apiKey,
    logger: opts.logger,
    filePrefix: "gen",
  });
  if (!saved.ok) {
    return failWithLedger(saved.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
    });
  }

  const ledgerId = appendImageGenLedgerEntry(ledgerPath, {
    mode: "generate",
    model: modelCheck.model,
    size: sizeCheck.size,
    quality: qualityCheck.quality,
    outputFormat: formatCheck.outputFormat,
    prompt: rawPrompt,
    refCount: 0,
    refFiles: [],
    outputFile: saved.image.fileName,
    sizeBytes: saved.image.sizeBytes,
    mime: saved.image.mime,
    status: "ok",
    apiKeyForRedact: apiKey,
  });

  return {
    ok: true,
    ledgerId,
    image: {
      ...saved.image,
      ledgerId,
      mode: "generate",
    },
  };
}

/**
 * 调用 OpenAI 兼容多图融合 / 图生图接口（POST {apiRoot}/images/edits）：
 * - 使用 Node 24 原生 FormData + Blob（严禁手写 Content-Type，交由 fetch 自动附带 boundary）；
 * - 每一张参考图及可选 mask 均经 fs.realpathSync 严格校验位于受控目录且真实魔数为 PNG/JPEG/WebP；
 * - 缺图或校验失败时直接返回简短中文原因，绝不退回纯文生图假装融合。
 *
 * @param {{
 *   prompt: string,
 *   references: string[],
 *   mask?: string,
 *   size?: string,
 *   quality?: string,
 *   config: import('../types.mjs').ImageGenModelConfig | undefined,
 *   projectRoot: string,
 *   stickersDir?: string,
 *   privateDirs?: string[],
 *   ledgerPath?: string,
 *   fetchImpl?: typeof fetch,
 *   lookupImpl?: ((hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family?: number }>>) | null,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 * @returns {Promise<{
 *   ok: true,
 *   image: import('../types.mjs').ButlerGeneratedImage,
 *   ledgerId: string,
 *   refFiles: string[]
 * } | {
 *   ok: false,
 *   error: string,
 *   ledgerId: string
 * }>}
 */
export async function editImageToControlledDir(opts) {
  const cfg = opts.config;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const ledgerPath =
    opts.ledgerPath || resolveImageGenLedgerPath(cfg, opts.projectRoot, opts.stickersDir);
  const rawPrompt = String(opts.prompt || "").trim();
  const apiKeyForRedact = typeof cfg?.apiKey === "string" ? cfg.apiKey.trim() : "";
  const rawRefs = Array.isArray(opts.references)
    ? opts.references.map((r) => String(r || "").trim()).filter(Boolean)
    : [];

  /**
   * @param {string} error
   * @param {{ model?: string, size?: string, quality?: string, outputFormat?: string, refFiles?: string[] }} [meta]
   */
  const failWithLedger = (error, meta = {}) => {
    const refFiles = meta.refFiles ?? rawRefs.map((r) => path.basename(r));
    const ledgerId = appendImageGenLedgerEntry(ledgerPath, {
      mode: "edit",
      model: meta.model ?? String(cfg?.model || ""),
      size: meta.size ?? String(opts.size || cfg?.size || ""),
      quality: meta.quality ?? String(opts.quality || cfg?.quality || ""),
      outputFormat: meta.outputFormat ?? String(cfg?.outputFormat || ""),
      prompt: rawPrompt,
      refCount: refFiles.length,
      refFiles,
      status: "failed",
      errorReason: error,
      apiKeyForRedact,
    });
    return { ok: /** @type {const} */ (false), error, ledgerId };
  };

  if (!cfg || cfg.enabled !== true) {
    return failWithLedger("生图功能当前未启用，可在控制面板「生图模型」卡片中配置并开启。");
  }

  const baseCheck = normalizeImageGenBaseUrl(cfg.baseUrl || "");
  if (!baseCheck.ok) {
    return failWithLedger(`生图接口配置不完整：${baseCheck.error}。`);
  }

  const modelCheck = validateImageGenModel(cfg.model || "");
  if (!modelCheck.ok || !modelCheck.model) {
    return failWithLedger("生图模型名未配置，请在控制面板填写模型名。");
  }

  const apiKey = apiKeyForRedact;
  if (!apiKey) {
    return failWithLedger("生图 API Key 未配置，请在控制面板保存 API Key。", {
      model: modelCheck.model,
    });
  }

  if (!rawPrompt) {
    return failWithLedger("缺少改图或融合描述（prompt），无法执行图生图。", {
      model: modelCheck.model,
    });
  }

  if (rawRefs.length === 0) {
    return failWithLedger("缺少参考图，请先发送图片或指定近期可用的参考图编号，不能退回纯文生图。", {
      model: modelCheck.model,
      refFiles: [],
    });
  }

  if (rawRefs.length > MAX_EDIT_IMAGE_REFERENCES) {
    return failWithLedger(`单次最多支持 ${MAX_EDIT_IMAGE_REFERENCES} 张参考图，请精简后再试。`, {
      model: modelCheck.model,
    });
  }

  const sizeCandidate =
    typeof opts.size === "string" && opts.size.trim() ? opts.size.trim() : cfg.size || "";
  const sizeCheck = validateImageGenSize(sizeCandidate);
  if (!sizeCheck.ok) {
    return failWithLedger(sizeCheck.error, { model: modelCheck.model });
  }

  const qualityCandidate =
    typeof opts.quality === "string" && opts.quality.trim()
      ? opts.quality.trim()
      : cfg.quality || "";
  const qualityCheck = validateImageGenQuality(qualityCandidate);
  if (!qualityCheck.ok) {
    return failWithLedger(qualityCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
    });
  }

  const formatCheck = validateImageGenOutputFormat(cfg.outputFormat);
  if (!formatCheck.ok) {
    return failWithLedger(formatCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
    });
  }

  const compressionCheck =
    formatCheck.outputFormat === "jpeg" || formatCheck.outputFormat === "webp"
      ? validateImageGenOutputCompression(cfg.outputCompression, formatCheck.outputFormat)
      : { ok: true, outputCompression: null };
  if (!compressionCheck.ok) {
    return failWithLedger(compressionCheck.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
    });
  }

  // 严格校验每一张输入参考图（realpathSync + 受控目录 + 魔数）
  /** @type {Array<{ buffer: Buffer, mime: string, fileName: string }>} */
  const resolvedImages = [];
  /** @type {string[]} */
  const resolvedRefFiles = [];
  for (const rawRef of rawRefs) {
    const refCheck = resolveControlledReferenceImagePath(rawRef, {
      config: cfg,
      projectRoot: opts.projectRoot,
      stickersDir: opts.stickersDir,
      privateDirs: opts.privateDirs,
      workspaceIoDir: opts.workspaceIoDir,
    });
    if (!refCheck.ok) {
      return failWithLedger(refCheck.error, {
        model: modelCheck.model,
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
        refFiles: resolvedRefFiles.length > 0 ? resolvedRefFiles : rawRefs.map((r) => path.basename(r)),
      });
    }
    resolvedImages.push({
      buffer: refCheck.buffer,
      mime: refCheck.mime,
      fileName: refCheck.fileName,
    });
    resolvedRefFiles.push(refCheck.fileName);
  }

  /** @type {{ buffer: Buffer, mime: string, fileName: string } | null} */
  let resolvedMask = null;
  if (typeof opts.mask === "string" && opts.mask.trim()) {
    const maskCheck = resolveControlledReferenceImagePath(opts.mask.trim(), {
      config: cfg,
      projectRoot: opts.projectRoot,
      stickersDir: opts.stickersDir,
      privateDirs: opts.privateDirs,
      workspaceIoDir: opts.workspaceIoDir,
    });
    if (!maskCheck.ok) {
      return failWithLedger(`蒙版图校验失败：${maskCheck.error}`, {
        model: modelCheck.model,
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
        refFiles: resolvedRefFiles,
      });
    }
    resolvedMask = {
      buffer: maskCheck.buffer,
      mime: maskCheck.mime,
      fileName: maskCheck.fileName,
    };
  }

  const timeoutCheck = validateImageGenTimeoutMs(cfg.timeoutMs);
  const timeoutMs = timeoutCheck.ok ? timeoutCheck.timeoutMs : DEFAULT_IMAGE_GEN_TIMEOUT_MS;

  const endpoint = buildEditsEndpoint(baseCheck.apiRoot);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res;
  try {
    const formData = buildImageEditFormData({
      model: modelCheck.model,
      prompt: rawPrompt,
      images: resolvedImages,
      mask: resolvedMask,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
      outputCompression: compressionCheck.outputCompression,
    });
    // 严禁手动硬写 Content-Type: multipart/form-data，交由 fetch 自动生成带 boundary 的请求头
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
      signal: controller.signal,
    });
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return failWithLedger(
      isTimeout
        ? `改图/融合请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请稍后重试。`
        : "连接改图接口失败，请检查网络或接口地址。",
      {
        model: modelCheck.model,
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
        refFiles: resolvedRefFiles,
      }
    );
  } finally {
    clearTimeout(timer);
  }

  const saved = await parseAndSaveImageApiResponse({
    res,
    baseUrlParsed: baseCheck.parsed,
    timeoutMs,
    startedAt,
    config: cfg,
    projectRoot: opts.projectRoot,
    stickersDir: opts.stickersDir,
    fetchImpl,
    lookupImpl: opts.lookupImpl,
    apiKey,
    logger: opts.logger,
    filePrefix: "edit",
  });
  if (!saved.ok) {
    return failWithLedger(saved.error, {
      model: modelCheck.model,
      size: sizeCheck.size,
      quality: qualityCheck.quality,
      outputFormat: formatCheck.outputFormat,
      refFiles: resolvedRefFiles,
    });
  }

  const ledgerId = appendImageGenLedgerEntry(ledgerPath, {
    mode: "edit",
    model: modelCheck.model,
    size: sizeCheck.size,
    quality: qualityCheck.quality,
    outputFormat: formatCheck.outputFormat,
    prompt: rawPrompt,
    refCount: resolvedRefFiles.length,
    refFiles: resolvedRefFiles,
    outputFile: saved.image.fileName,
    sizeBytes: saved.image.sizeBytes,
    mime: saved.image.mime,
    status: "ok",
    apiKeyForRedact: apiKey,
  });

  return {
    ok: true,
    ledgerId,
    refFiles: resolvedRefFiles,
    image: {
      ...saved.image,
      ledgerId,
      mode: "edit",
    },
  };
}

export const editImage = editImageToControlledDir;

/**
 * 探测生图模型配置连通性（默认只探测 GET {apiRoot}/models 不产生生图费用；可选 generateSample=true 发起 1 次计费生图实测）
 * 严禁在返回消息中泄露 API Key 或长原始报错 JSON。
 *
 * @param {{
 *   baseUrl: string,
 *   model: string,
 *   apiKey: string,
 *   size?: string,
 *   quality?: string,
 *   outputFormat?: string,
 *   outputCompression?: number | null,
 *   timeoutMs?: number,
 *   generateSample?: boolean,
 *   ledgerPath?: string,
 *   projectRoot?: string,
 *   fetchImpl?: typeof fetch
 * }} opts
 * @returns {Promise<{ ok: boolean, mode: 'models_probe'|'generate_sample', message: string }>}
 */
export async function testImageGenConnection(opts) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const mode = opts.generateSample ? "generate_sample" : "models_probe";
  const ledgerPath =
    opts.ledgerPath ||
    (opts.projectRoot ? resolveImageGenLedgerPath(undefined, opts.projectRoot) : "");

  const recordSampleLedger = (
    /** @type {'ok'|'failed'} */ status,
    /** @type {string} */ errorReason,
    /** @type {string} */ modelName,
    /** @type {string} */ sizeVal,
    /** @type {string} */ qualityVal,
    /** @type {string} */ formatVal,
    /** @type {string} */ keyForRedact
  ) => {
    if (!opts.generateSample || !ledgerPath) return;
    appendImageGenLedgerEntry(ledgerPath, {
      mode: "test_sample",
      model: modelName,
      size: sizeVal,
      quality: qualityVal,
      outputFormat: formatVal,
      prompt: "a simple warm cream dot on paper",
      refCount: 0,
      refFiles: [],
      status,
      errorReason,
      outbound: {
        webchat: { status: "skipped", reason: "面板测试生图不外发" },
        feishu: { status: "skipped", reason: "面板测试生图不外发" },
      },
      apiKeyForRedact: keyForRedact,
    });
  };

  const baseCheck = normalizeImageGenBaseUrl(opts.baseUrl || "");
  if (!baseCheck.ok) {
    return { ok: false, mode, message: baseCheck.error };
  }
  const modelCheck = validateImageGenModel(opts.model || "");
  if (!modelCheck.ok || !modelCheck.model) {
    return { ok: false, mode, message: "请先填写模型名" };
  }
  const apiKey = typeof opts.apiKey === "string" ? opts.apiKey.trim() : "";
  if (!apiKey) {
    return { ok: false, mode, message: "请先填写或保存 API Key" };
  }

  const sizeCheck = validateImageGenSize(opts.size);
  if (!sizeCheck.ok) {
    return { ok: false, mode, message: sizeCheck.error };
  }
  const qualityCheck = validateImageGenQuality(opts.quality);
  if (!qualityCheck.ok) {
    return { ok: false, mode, message: qualityCheck.error };
  }
  const formatCheck = validateImageGenOutputFormat(opts.outputFormat);
  if (!formatCheck.ok) {
    return { ok: false, mode, message: formatCheck.error };
  }
  const compressionCheck =
    formatCheck.outputFormat === "jpeg" || formatCheck.outputFormat === "webp"
      ? validateImageGenOutputCompression(opts.outputCompression, formatCheck.outputFormat)
      : { ok: true, outputCompression: null };
  if (!compressionCheck.ok) {
    return { ok: false, mode, message: compressionCheck.error };
  }

  const timeoutCheck = validateImageGenTimeoutMs(opts.timeoutMs);
  const timeoutMs = timeoutCheck.ok ? timeoutCheck.timeoutMs : DEFAULT_IMAGE_GEN_TIMEOUT_MS;

  if (opts.generateSample) {
    const endpoint = buildGenerationsEndpoint(baseCheck.apiRoot);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = buildImageGenRequestBody({
        model: modelCheck.model,
        prompt: "a simple warm cream dot on paper",
        size: sizeCheck.size,
        quality: qualityCheck.quality,
        outputFormat: formatCheck.outputFormat,
        outputCompression: compressionCheck.outputCompression,
      });
      const res = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const msg = `测试生图失败：${mapHttpStatusToZhReason(res.status)}`;
        recordSampleLedger(
          "failed",
          msg,
          modelCheck.model,
          sizeCheck.size,
          qualityCheck.quality,
          formatCheck.outputFormat,
          apiKey
        );
        return {
          ok: false,
          mode,
          message: msg,
        };
      }
      const data = /** @type {any} */ (await res.json().catch(() => null));
      const first = Array.isArray(data?.data) ? data.data[0] : null;
      if (first && (typeof first.b64_json === "string" || typeof first.url === "string")) {
        recordSampleLedger(
          "ok",
          "",
          modelCheck.model,
          sizeCheck.size,
          qualityCheck.quality,
          formatCheck.outputFormat,
          apiKey
        );
        return {
          ok: true,
          mode,
          message: "测试生图调用成功（已产生 1 次计费生图调用），模型返回了有效图片结果。",
        };
      }
      const invalidMsg = "接口已响应，但未返回有效的图片数据字段（b64_json / url）。";
      recordSampleLedger(
        "failed",
        invalidMsg,
        modelCheck.model,
        sizeCheck.size,
        qualityCheck.quality,
        formatCheck.outputFormat,
        apiKey
      );
      return {
        ok: false,
        mode,
        message: invalidMsg,
      };
    } catch (err) {
      const isTimeout = err instanceof Error && err.name === "AbortError";
      const errMsg = isTimeout
        ? "测试生图超时，请检查接口响应速度或适当调大超时时间。"
        : "连接生图接口失败，请检查地址与网络。";
      recordSampleLedger(
        "failed",
        errMsg,
        modelCheck.model,
        sizeCheck.size,
        qualityCheck.quality,
        formatCheck.outputFormat,
        apiKey
      );
      return {
        ok: false,
        mode,
        message: errMsg,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // 默认轻量探测：GET {apiRoot}/models（不产生生图费用）
  const modelsUrl = `${baseCheck.apiRoot}/models`;
  const probeTimeoutMs = Math.min(timeoutMs, 15_000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
  try {
    const res = await fetchImpl(modelsUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        mode,
        message: `鉴权失败或中转站分组限制了 /models 探测（HTTP ${res.status}）；如确认生图 Key 正确，可勾选「生成一张测试图」（将产生 1 次计费生图调用）直接实测。`,
      };
    }
    if (res.status === 404 || res.status === 405) {
      return {
        ok: true,
        mode,
        message: "接口地址可达，但未开放 /models 列表探测；建议勾选「生成一张测试图」（将产生 1 次计费生图调用）直接实测生图接口。",
      };
    }
    if (!res.ok) {
      return { ok: false, mode, message: mapHttpStatusToZhReason(res.status) };
    }
    const data = /** @type {any} */ (await res.json().catch(() => null));
    const list = Array.isArray(data?.data) ? data.data : [];
    const matched = list.some(
      (item) => item && typeof item.id === "string" && item.id.trim() === modelCheck.model
    );
    if (list.length > 0 && matched) {
      return {
        ok: true,
        mode,
        message: `连通成功，已确认模型「${modelCheck.model}」可用（仅探测接口，未产生生图费用）。`,
      };
    }
    return {
      ok: true,
      mode,
      message: "连通成功，接口地址与鉴权有效（仅探测接口，未产生生图费用）；如中转站按分组隔离，可勾选「生成一张测试图」（将产生 1 次计费生图调用）实测。",
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      mode,
      message: isTimeout ? "接口连通性探测超时，请检查网络或地址。" : "无法连接到生图接口，请检查地址与网络。",
    };
  } finally {
    clearTimeout(timer);
  }
}
