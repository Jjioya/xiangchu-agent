// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** @type {Readonly<Record<string, string>>} */
export const DEFAULT_VOICE_STYLE_MAP = Object.freeze({
  温柔: "[warmly]",
  轻声: "[softly]",
  笑: "[chuckling]",
  轻笑: "[chuckling]",
  耳语: "[whispering]",
  轻声耳语: "[whispering]",
  叹气: "[sighing]",
  害羞: "[shy]",
  打趣: "[warmly, teasing with a light smile]",
  轻快: "[happy]",
  开心: "[happy]",
  低落: "[slightly sad]",
  委屈: "[slightly sad]",
  惊讶: "[surprised]",
  哄人: "[warmly, softly]",
  快: "[in a hurry tone]",
  急促: "[in a hurry tone]",
  着急: "[in a hurry tone]",
  慢: "[slowly, softly]",
  放慢: "[slowly, softly]",
});

/** 旧版 S2/早期 styleMap 遗留短标签到 S3 Pro 推荐标签的自动升级映射 */
/** @type {Readonly<Record<string, string>>} */
const LEGACY_S3_TAG_UPGRADE_MAP = Object.freeze({
  "[whisper]": "[whispering]",
  "[sigh]": "[sighing]",
  "[chuckle]": "[chuckling]",
});

/**
 * 将旧式单标签自动对齐到 S3 Pro 推荐表达
 * @param {string} tag
 * @returns {string}
 */
function upgradeLegacyFishTag(tag) {
  const trimmed = String(tag || "").trim();
  if (!trimmed) return DEFAULT_FALLBACK_VOICE_TAG;
  return Object.prototype.hasOwnProperty.call(LEGACY_S3_TAG_UPGRADE_MAP, trimmed)
    ? LEGACY_S3_TAG_UPGRADE_MAP[trimmed]
    : trimmed;
}

export const DEFAULT_FALLBACK_VOICE_TAG = "[softly]";

export const FISH_SPEED_HARD_MIN = 0.5;
export const FISH_SPEED_HARD_MAX = 2.0;
export const DEFAULT_DYNAMIC_SPEED_ENABLED = true;
export const DEFAULT_STYLE_OFFSET_ENABLED = false;
export const DEFAULT_MIN_SPEED = 0.8;
export const DEFAULT_MAX_SPEED = 1.25;

/** 相对语速档位偏移量 */
/** @type {Readonly<Record<string, number>>} */
export const VOICE_SPEED_TIER_OFFSETS = Object.freeze({
  slow: -0.1,
  慢: -0.1,
  放慢: -0.1,
  slightly_slow: -0.05,
  偏慢: -0.05,
  normal: 0,
  正常: 0,
  slightly_fast: 0.05,
  偏快: 0.05,
  fast: 0.1,
  快: 0.1,
  急促: 0.1,
});

/** 语气词轻偏移（仅在 dynamicSpeedEnabled && styleOffsetEnabled 且未指定显式数值或相对档位时生效） */
/** @type {Readonly<Record<string, number>>} */
export const VOICE_STYLE_SPEED_OFFSETS = Object.freeze({
  哄人: -0.03,
  念书: -0.03,
  睡前: -0.03,
  轻声: -0.03,
  安抚: -0.03,
  温柔: -0.03,
  轻快: 0.03,
  打趣: 0.03,
  开心: 0.03,
  兴奋: 0.03,
  着急: 0.03,
});

/**
 * Fish Audio S3 Pro 受控句内情绪与节奏短标签严格白名单映射表
 * 仅作用于发往 Fish Audio /v1/tts 的内部 ttsInputText，严禁回写到字幕或 messages 历史。
 * @type {Readonly<Record<string, string>>}
 */
export const S3_INLINE_CUE_MAP = Object.freeze({
  // 情绪/语气
  温柔: "[warmly]",
  轻声: "[softly]",
  耳语: "[whispering]",
  轻声耳语: "[whispering]",
  轻笑: "[chuckling]",
  笑: "[chuckling]",
  打趣: "[warmly, teasing with a light smile]",
  轻快: "[happy]",
  开心: "[happy]",
  害羞: "[shy]",
  叹气: "[sighing]",
  低落: "[slightly sad]",
  委屈: "[slightly sad]",
  惊讶: "[surprised]",
  哄人: "[warmly, softly]",
  // 节奏/停顿
  快: "[in a hurry tone]",
  急促: "[in a hurry tone]",
  着急: "[in a hurry tone]",
  慢: "[slowly, softly]",
  放慢: "[slowly, softly]",
  停顿: "[long-break]",
  长停顿: "[long-break]",
  强调: "[emphasis]",
});

/** 兼容旧导出名 */
export const S3_INLINE_EXPRESSION_MAP = S3_INLINE_CUE_MAP;

const INLINE_CUE_CANDIDATE_RE = /\[([^\[\]\r\n]{1,12})\]/g;

/**
 * 整理正文中的多余连续空白（保留正常单空格与段落换行）
 * @param {string} text
 * @returns {string}
 */
function normalizeCueWhitespace(text) {
  return String(text || "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 双通道解析语音正文中的受控中文短标签（严格白名单，绝不误删普通方括号文字）：
 * - cleanText：剥离命中的受控短标签并整理连续空白（供字幕、飞书兜底与 SQLite 落库）；
 * - ttsInputText：原位替换为 Fish Audio S3 Pro 原生 [bracket] 指令（仅发往 /v1/tts）；
 * - inlineCueCount：本段实际命中并转换的受控句内标签数量。
 *
 * @param {string} rawBody
 * @param {Readonly<Record<string, string>>} [cueMap]
 * @returns {{ cleanText: string, ttsInputText: string, inlineCueCount: number }}
 */
export function extractVoiceInlineCues(rawBody, cueMap = S3_INLINE_CUE_MAP) {
  const input = String(rawBody || "");
  if (!input) {
    return { cleanText: "", ttsInputText: "", inlineCueCount: 0 };
  }

  let inlineCueCount = 0;
  const cleanRaw = input.replace(INLINE_CUE_CANDIDATE_RE, (full, inner) => {
    const key = String(inner || "").trim();
    if (key && Object.prototype.hasOwnProperty.call(cueMap, key)) {
      return "";
    }
    return full;
  });

  const ttsRaw = input.replace(INLINE_CUE_CANDIDATE_RE, (full, inner) => {
    const key = String(inner || "").trim();
    if (key && Object.prototype.hasOwnProperty.call(cueMap, key)) {
      inlineCueCount += 1;
      return cueMap[key];
    }
    return full;
  });

  return {
    cleanText: normalizeCueWhitespace(cleanRaw),
    ttsInputText: normalizeCueWhitespace(ttsRaw),
    inlineCueCount,
  };
}

export const DEFAULT_FISH_TTS_CONFIG = Object.freeze({
  baseUrl: "https://api.fish.audio",
  model: "s3-pro-free",
  referenceId: "",
  speed: 0.95,
  dynamicSpeedEnabled: DEFAULT_DYNAMIC_SPEED_ENABLED,
  styleOffsetEnabled: DEFAULT_STYLE_OFFSET_ENABLED,
  minSpeed: DEFAULT_MIN_SPEED,
  maxSpeed: DEFAULT_MAX_SPEED,
  format: "opus",
  timeoutMs: 60000,
});

/**
 * 将数值四舍五入至两位小数
 * @param {number} n
 * @returns {number}
 */
function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * 解析有限数字（兼容数字或非空数字字符串）
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseFiniteSpeedNumber(raw) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * 解析并钳位动态语速：
 * 优先级（开启 dynamicSpeedEnabled 时）：explicit > tier > style_offset > default；
 * 关闭 dynamicSpeedEnabled 时固定使用 baseSpeed。
 *
 * @param {import('../types.mjs').FishTtsConfig | Record<string, any> | undefined | null} fishCfg
 * @param {{
 *   voiceStyle?: string,
 *   voiceSpeedOverride?: number,
 *   voiceSpeedTier?: string
 * }} [voiceOpts]
 * @returns {{
 *   speed: number,
 *   source: 'explicit' | 'tier' | 'style_offset' | 'default',
 *   baseSpeed: number,
 *   minSpeed: number,
 *   maxSpeed: number,
 *   dynamicSpeedEnabled: boolean
 * }}
 */
export function resolveDynamicTtsSpeed(fishCfg, voiceOpts = {}) {
  const cfg = fishCfg && typeof fishCfg === "object" ? fishCfg : {};
  const rawBase = parseFiniteSpeedNumber(cfg.speed ?? cfg.baseSpeed);
  const clampedBase =
    rawBase !== null && rawBase >= FISH_SPEED_HARD_MIN && rawBase <= FISH_SPEED_HARD_MAX
      ? rawBase
      : rawBase !== null && rawBase > 0
        ? Math.min(FISH_SPEED_HARD_MAX, Math.max(FISH_SPEED_HARD_MIN, rawBase))
        : DEFAULT_FISH_TTS_CONFIG.speed;

  const rawMin = parseFiniteSpeedNumber(cfg.minSpeed);
  const rawMax = parseFiniteSpeedNumber(cfg.maxSpeed);
  let minSpeed =
    rawMin !== null
      ? Math.min(FISH_SPEED_HARD_MAX, Math.max(FISH_SPEED_HARD_MIN, rawMin))
      : DEFAULT_MIN_SPEED;
  let maxSpeed =
    rawMax !== null
      ? Math.min(FISH_SPEED_HARD_MAX, Math.max(FISH_SPEED_HARD_MIN, rawMax))
      : DEFAULT_MAX_SPEED;

  if (minSpeed > clampedBase) minSpeed = clampedBase;
  if (maxSpeed < clampedBase) maxSpeed = clampedBase;

  const dynamicSpeedEnabled = cfg.dynamicSpeedEnabled !== false;
  const styleOffsetEnabled = cfg.styleOffsetEnabled === true;
  const clampToSafe = (/** @type {number} */ v) =>
    round2(Math.min(maxSpeed, Math.max(minSpeed, v)));

  if (!dynamicSpeedEnabled) {
    return {
      speed: round2(clampedBase),
      source: "default",
      baseSpeed: round2(clampedBase),
      minSpeed: round2(minSpeed),
      maxSpeed: round2(maxSpeed),
      dynamicSpeedEnabled: false,
      styleOffsetEnabled,
    };
  }

  const explicitNum = parseFiniteSpeedNumber(voiceOpts.voiceSpeedOverride);
  if (explicitNum !== null && explicitNum > 0) {
    return {
      speed: clampToSafe(explicitNum),
      source: "explicit",
      baseSpeed: round2(clampedBase),
      minSpeed: round2(minSpeed),
      maxSpeed: round2(maxSpeed),
      dynamicSpeedEnabled: true,
      styleOffsetEnabled,
    };
  }

  const tierKey = String(voiceOpts.voiceSpeedTier || "").trim();
  const tierOffset =
    tierKey && Object.prototype.hasOwnProperty.call(VOICE_SPEED_TIER_OFFSETS, tierKey)
      ? VOICE_SPEED_TIER_OFFSETS[tierKey]
      : tierKey &&
          Object.prototype.hasOwnProperty.call(VOICE_SPEED_TIER_OFFSETS, tierKey.toLowerCase())
        ? VOICE_SPEED_TIER_OFFSETS[tierKey.toLowerCase()]
        : undefined;
  if (tierOffset !== undefined) {
    return {
      speed: clampToSafe(clampedBase + tierOffset),
      source: "tier",
      baseSpeed: round2(clampedBase),
      minSpeed: round2(minSpeed),
      maxSpeed: round2(maxSpeed),
      dynamicSpeedEnabled: true,
      styleOffsetEnabled,
    };
  }

  const styleKey = String(voiceOpts.voiceStyle || "").trim();
  if (
    styleOffsetEnabled &&
    styleKey &&
    Object.prototype.hasOwnProperty.call(VOICE_STYLE_SPEED_OFFSETS, styleKey)
  ) {
    return {
      speed: clampToSafe(clampedBase + VOICE_STYLE_SPEED_OFFSETS[styleKey]),
      source: "style_offset",
      baseSpeed: round2(clampedBase),
      minSpeed: round2(minSpeed),
      maxSpeed: round2(maxSpeed),
      dynamicSpeedEnabled: true,
      styleOffsetEnabled: true,
    };
  }

  return {
    speed: round2(clampedBase),
    source: "default",
    baseSpeed: round2(clampedBase),
    minSpeed: round2(minSpeed),
    maxSpeed: round2(maxSpeed),
    dynamicSpeedEnabled: true,
    styleOffsetEnabled,
  };
}

/**
 * 构造发往 Fish Audio /v1/tts 的内部 ttsText（仅进 TTS 请求体，严禁回写字幕或历史）
 * - 统一优先对齐 S3 Pro 官方推荐的 [bracket] 表达，避免旧 styleMap 中的 [whisper]/[sigh]/[chuckle] 死锁盖掉新映射；
 * - 保留句内已翻译的 S3 原生 [bracket] 指令（零拆句、零二次拼接）。
 *
 * @param {string} ttsBodyText
 * @param {string} fishTag
 * @param {{ voiceStyle?: string, customStyleMap?: Record<string, string> }} [opts]
 * @returns {string}
 */
export function buildFishTtsText(ttsBodyText, fishTag, opts = {}) {
  const body = String(ttsBodyText || "").trim();
  if (!body) return "";
  const styleKey = String(opts.voiceStyle || "").trim();
  const effectiveTag = styleKey
    ? mapVoiceStyleToFishTag(styleKey, opts.customStyleMap, fishTag || DEFAULT_FALLBACK_VOICE_TAG)
    : upgradeLegacyFishTag(fishTag || DEFAULT_FALLBACK_VOICE_TAG);
  if (body.startsWith(effectiveTag)) {
    return body;
  }
  return `${effectiveTag} ${body}`.trim();
}

/**
 * 纯 JS 解析 Ogg/Opus 音频缓冲区的播放时长（毫秒），零 ffmpeg / child_process 依赖：
 * - 解析 OpusHead（bytes 10–11 uint16 LE 的 pre-skip）；
 * - 反向扫描末个合法 OggS 页（bytes 6–13 uint64 LE 的 granule position）；
 * - 按 (granule - preSkip) / 48000 * 1000 计算整数毫秒；截断或非 Ogg/Opus 容错返回 null。
 *
 * @param {Buffer | Uint8Array} input
 * @returns {number | null}
 */
export function parseOggOpusDurationMs(input) {
  if (!input || input.length < 28) return null;
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (
    buf[0] !== 0x4f ||
    buf[1] !== 0x67 ||
    buf[2] !== 0x67 ||
    buf[3] !== 0x53
  ) {
    return null;
  }

  // 1. 解析首部 Ogg 页中的 OpusHead 与 pre-skip（uint16 LE at OpusHead+10）
  /** @type {number | null} */
  let preSkip = null;
  let offset = 0;
  let pagesChecked = 0;
  while (offset + 27 <= buf.length && pagesChecked < 8) {
    if (
      buf[offset] !== 0x4f ||
      buf[offset + 1] !== 0x67 ||
      buf[offset + 2] !== 0x67 ||
      buf[offset + 3] !== 0x53
    ) {
      break;
    }
    const pageSegments = buf[offset + 26];
    const bodyStart = offset + 27 + pageSegments;
    if (bodyStart > buf.length) return null;
    let bodyLen = 0;
    for (let i = 0; i < pageSegments; i += 1) {
      bodyLen += buf[offset + 27 + i];
    }
    const bodyEnd = bodyStart + bodyLen;
    if (bodyEnd > buf.length) return null;

    if (
      bodyLen >= 19 &&
      buf.toString("ascii", bodyStart, bodyStart + 8) === "OpusHead"
    ) {
      preSkip = buf.readUInt16LE(bodyStart + 10);
      break;
    }
    offset = bodyEnd;
    pagesChecked += 1;
  }

  if (preSkip === null) return null;

  // 2. 反向扫描最后一个合法 OggS 页的 granule position（bytes 6-13 uint64 LE）
  const UNKNOWN_GRANULE = 0xffffffffffffffffn;
  /** @type {bigint | null} */
  let lastGranule = null;
  for (let pos = buf.length - 27; pos >= 0; pos -= 1) {
    if (
      buf[pos] !== 0x4f ||
      buf[pos + 1] !== 0x67 ||
      buf[pos + 2] !== 0x67 ||
      buf[pos + 3] !== 0x53
    ) {
      continue;
    }
    // Ogg capture_pattern version 必须为 0
    if (buf[pos + 4] !== 0) continue;
    const pageSegments = buf[pos + 26];
    const bodyStart = pos + 27 + pageSegments;
    if (bodyStart > buf.length) continue;
    let bodyLen = 0;
    for (let i = 0; i < pageSegments; i += 1) {
      bodyLen += buf[pos + 27 + i];
    }
    if (bodyStart + bodyLen > buf.length) continue;

    const granule = buf.readBigUInt64LE(pos + 6);
    if (granule === UNKNOWN_GRANULE || granule === 0n) continue;
    lastGranule = granule;
    break;
  }

  if (lastGranule === null) return null;
  const effectiveSamples = lastGranule - BigInt(preSkip);
  if (effectiveSamples <= 0n) return null;

  const durationMs = Math.round((Number(effectiveSamples) / 48000) * 1000);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return durationMs;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CLEANABLE_AUDIO_EXTS = new Set([".opus", ".ogg", ".mp3", ".wav"]);

/**
 * 将中文语气词映射为 Fish Audio S3 Pro 推荐英文方括号声学标签：
 * - 若 customStyleMap 命中，自动将旧式 [whisper]/[sigh]/[chuckle] 升级为 S3 Pro 推荐表达；
 * - 若 customStyleMap 未覆盖，则继续回查 S3_INLINE_CUE_MAP / DEFAULT_VOICE_STYLE_MAP；
 * - 任何不在受控表中的未知词一律回落为 fallbackTag（默认 [softly]）。
 *
 * @param {string | undefined | null} voiceStyle
 * @param {Record<string, string>} [customStyleMap]
 * @param {string} [fallbackTag]
 * @returns {string}
 */
export function mapVoiceStyleToFishTag(
  voiceStyle,
  customStyleMap,
  fallbackTag = DEFAULT_FALLBACK_VOICE_TAG
) {
  const safeFallback = upgradeLegacyFishTag(fallbackTag);
  const key = String(voiceStyle || "").trim();
  if (!key) return safeFallback;
  if (
    customStyleMap &&
    Object.prototype.hasOwnProperty.call(customStyleMap, key) &&
    String(customStyleMap[key] || "").trim()
  ) {
    return upgradeLegacyFishTag(customStyleMap[key]);
  }
  if (Object.prototype.hasOwnProperty.call(S3_INLINE_CUE_MAP, key)) {
    return S3_INLINE_CUE_MAP[key];
  }
  if (Object.prototype.hasOwnProperty.call(DEFAULT_VOICE_STYLE_MAP, key)) {
    return DEFAULT_VOICE_STYLE_MAP[key];
  }
  return safeFallback;
}

/**
 * 合成前清洗正文中的 Markdown 符号，避免 TTS 朗读出星号、井号、链接等噪声
 *
 * @param {string} text
 * @returns {string}
 */
export function stripMarkdownForTts(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]+\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 推断音频 MIME 类型（opus / ogg 统一对齐为 audio/ogg）
 * @param {string} format
 * @returns {string}
 */
export function mimeForFormat(format) {
  const lower = String(format || "opus").toLowerCase();
  if (lower === "opus" || lower === "ogg") return "audio/ogg";
  if (lower === "wav") return "audio/wav";
  if (lower === "mp3") return "audio/mpeg";
  return "audio/ogg";
}

/**
 * 清理本地 audioDir 中超过 TTL 天数的过期合成音频文件
 * @param {string} audioDir
 * @param {number} [now]
 * @param {number} [ttlDays]
 * @returns {number}
 */
export function cleanupExpiredAudioFiles(audioDir, now = Date.now(), ttlDays = 7) {
  if (!audioDir || !fs.existsSync(audioDir)) {
    return 0;
  }
  const days = Number(ttlDays);
  const effectiveDays = Number.isFinite(days) && days > 0 ? days : 7;
  const cutoff = now - effectiveDays * DAY_MS;
  let deleted = 0;

  let entries;
  try {
    entries = fs.readdirSync(audioDir, { withFileTypes: true });
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!CLEANABLE_AUDIO_EXTS.has(ext)) continue;
    const fullPath = path.join(audioDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.mtimeMs <= cutoff) {
        fs.unlinkSync(fullPath);
        deleted += 1;
      }
    } catch {
      // ignore per-file race or permission errors
    }
  }
  return deleted;
}

/**
 * Fish Audio S3 出站原生情绪 TTS 管线
 */
export class FishAudioTtsPipeline {
  /**
   * @param {{
   *   getAudioConfig: () => import('../types.mjs').AudioConfig,
   *   audioDir: string,
   *   fetchImpl?: typeof fetch,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.getAudioConfig = opts.getAudioConfig;
    this.audioDir = path.resolve(opts.audioDir);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.logger = opts.logger ?? console;
    /** @type {string | null} */
    this.lastFailureReason = null;
  }

  /**
   * 获取最近一次合成失败原因（成功时自动清空）
   * @returns {string | null}
   */
  getLastFailureReason() {
    return this.lastFailureReason;
  }

  /**
   * 带明确失败原因的语音合成接口（供诚实报错提示使用）
   * @param {string} text
   * @param {string} [voiceStyle]
   * @param {{
   *   voiceSpeedOverride?: number,
   *   voiceSpeedTier?: string,
   *   ttsInputText?: string,
   *   inlineCueCount?: number,
   *   overrideConfig?: import('../types.mjs').FishTtsConfig,
   *   bypassEnabledCheck?: boolean,
   *   persistFile?: boolean
   * }} [opts]
   * @returns {Promise<{
   *   ok: true,
   *   result: {
   *     audioId: string,
   *     filePath: string,
   *     audioBuffer?: Buffer,
   *     mimeType: string,
   *     format: string,
   *     fishTag: string,
   *     cleanText: string,
   *     ttsText: string,
   *     inlineCueCount: number,
   *     ttsPrefix: string,
   *     speed: number,
   *     speedSource: 'explicit' | 'tier' | 'style_offset' | 'default',
   *     durationMs: number | null
   *   }
   * } | {
   *   ok: false,
   *   disabled?: boolean,
   *   reason: string
   * }>}
   */
  async synthesizeWithStatus(text, voiceStyle, opts = {}) {
    const audioCfg = this.getAudioConfig();
    if (!opts.bypassEnabledCheck && (!audioCfg || !audioCfg.outboundTtsEnabled)) {
      this.lastFailureReason = null;
      return { ok: false, disabled: true, reason: "出站语音合成未开启" };
    }

    const fishCfg = {
      ...(audioCfg?.fishTts ?? {}),
      ...(opts.overrideConfig ?? {}),
    };
    const apiKey = String(fishCfg.apiKey || "").trim();
    if (!apiKey) {
      this.logger.warn("[tts] FISH_API_KEY not configured; falling back to text.");
      this.lastFailureReason = "未配置 FISH_API_KEY";
      return { ok: false, reason: this.lastFailureReason };
    }

    const hasExplicitTtsInput =
      typeof opts.ttsInputText === "string" && opts.ttsInputText.trim().length > 0;
    const extracted = hasExplicitTtsInput
      ? {
          cleanText: String(text || ""),
          ttsInputText: String(opts.ttsInputText || ""),
          inlineCueCount:
            typeof opts.inlineCueCount === "number" && Number.isFinite(opts.inlineCueCount)
              ? Math.max(0, Math.trunc(opts.inlineCueCount))
              : 0,
        }
      : extractVoiceInlineCues(text);

    const cleanText = stripMarkdownForTts(extracted.cleanText);
    const ttsBodyText = stripMarkdownForTts(extracted.ttsInputText);
    const inlineCueCount = extracted.inlineCueCount;
    if (!cleanText || !ttsBodyText) {
      this.lastFailureReason = "可朗读正文为空";
      return { ok: false, reason: this.lastFailureReason };
    }

    const fishTag = mapVoiceStyleToFishTag(
      voiceStyle,
      fishCfg.styleMap,
      fishCfg.fallbackStyleTag || DEFAULT_FALLBACK_VOICE_TAG
    );
    const ttsText = buildFishTtsText(ttsBodyText, fishTag, {
      voiceStyle,
      customStyleMap: fishCfg.styleMap,
    });
    const ttsPrefix = ttsText.slice(0, 48);

    const baseUrl = String(fishCfg.baseUrl || DEFAULT_FISH_TTS_CONFIG.baseUrl).replace(
      /\/+$/,
      ""
    );
    const model = String(fishCfg.model || DEFAULT_FISH_TTS_CONFIG.model);
    const referenceId = String(
      fishCfg.referenceId || DEFAULT_FISH_TTS_CONFIG.referenceId
    );
    const resolvedSpeed = resolveDynamicTtsSpeed(fishCfg, {
      voiceStyle,
      voiceSpeedOverride: opts.voiceSpeedOverride,
      voiceSpeedTier: opts.voiceSpeedTier,
    });
    const speed = resolvedSpeed.speed;
    const format =
      String(fishCfg.format || DEFAULT_FISH_TTS_CONFIG.format)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "") || "opus";
    const timeoutMs = Math.max(
      1000,
      Number(fishCfg.timeoutMs || DEFAULT_FISH_TTS_CONFIG.timeoutMs)
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      // 严禁传 temperature / top_p / repetition_penalty（s3-pro 服务端锁定采样），语速统一以 prosody.speed 为准
      const res = await this.fetchImpl(`${baseUrl}/v1/tts`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          model,
        },
        body: JSON.stringify({
          text: ttsText,
          model,
          reference_id: referenceId,
          prosody: { speed },
          format,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        this.lastFailureReason = `Fish Audio API 返回 HTTP ${res.status}`;
        this.logger.warn(
          `[tts] Fish Audio API returned HTTP ${res.status}; falling back to text.`
        );
        return { ok: false, reason: this.lastFailureReason };
      }

      const arrayBuf = await res.arrayBuffer();
      const audioBuf = Buffer.from(arrayBuf);
      if (audioBuf.length === 0) {
        this.lastFailureReason = "Fish Audio 返回了空音频数据";
        this.logger.warn("[tts] Fish Audio API returned empty audio; falling back to text.");
        return { ok: false, reason: this.lastFailureReason };
      }

      const durationMs =
        format === "opus" || format === "ogg"
          ? parseOggOpusDurationMs(audioBuf)
          : null;

      const persistFile = opts.persistFile !== false;
      let audioId = "";
      let filePath = "";
      if (persistFile) {
        fs.mkdirSync(this.audioDir, { recursive: true });
        audioId = `${crypto.randomUUID()}.${format}`;
        filePath = path.join(this.audioDir, audioId);
        fs.writeFileSync(filePath, audioBuf);
      }

      this.lastFailureReason = null;
      return {
        ok: true,
        result: {
          audioId,
          filePath,
          ...(!persistFile ? { audioBuffer: audioBuf } : {}),
          mimeType: mimeForFormat(format),
          format,
          fishTag,
          cleanText,
          ttsText,
          inlineCueCount,
          ttsPrefix,
          speed,
          speedSource: resolvedSpeed.source,
          durationMs,
        },
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastFailureReason = `Fish Audio 合成异常：${reason}`;
      this.logger.warn(
        `[tts] Fish Audio synthesis failed (${reason}); falling back to text.`
      );
      return { ok: false, reason: this.lastFailureReason };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 将文本与中文语气词合成为本地音频文件；
   * 若未启用、未配置 FISH_API_KEY 或接口超时/失败，返回 null 优雅降级为纯文本。
   *
   * @param {string} text
   * @param {string} [voiceStyle]
   * @param {{ voiceSpeedOverride?: number, voiceSpeedTier?: string, ttsInputText?: string, inlineCueCount?: number }} [opts]
   * @returns {Promise<{
   *   audioId: string,
   *   filePath: string,
   *   mimeType: string,
   *   format: string,
   *   fishTag: string,
   *   cleanText: string,
   *   ttsText: string,
   *   inlineCueCount: number,
   *   ttsPrefix: string,
   *   speed: number,
   *   speedSource: 'explicit' | 'tier' | 'style_offset' | 'default',
   *   durationMs: number | null
   * } | null>}
   */
  async synthesize(text, voiceStyle, opts) {
    const res = await this.synthesizeWithStatus(text, voiceStyle, opts);
    return res.ok ? res.result : null;
  }

  /**
   * 清理超过 TTL 天数的旧合成音频文件
   * @param {number} [now]
   * @param {number} [ttlDays]
   * @returns {number}
   */
  cleanupExpiredAudio(now = Date.now(), ttlDays = 7) {
    return cleanupExpiredAudioFiles(this.audioDir, now, ttlDays);
  }
}
