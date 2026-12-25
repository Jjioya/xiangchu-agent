// @ts-check

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { sanitizeLogText } from "../core/log-sanitizer.mjs";

/** 单条入站音频默认最大字节数（10MB） */
export const DEFAULT_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export const DEFAULT_UNSUPPORTED_AUDIO_FALLBACK =
  "语音识别服务暂不可用，请先发送文字消息。";

export const DEFAULT_SENSEVOICE_CONFIG = Object.freeze({
  url: "http://127.0.0.1:8000/api/v1/asr",
  lang: "auto",
  timeoutMs: 15000,
  maxAudioBytes: DEFAULT_MAX_AUDIO_BYTES,
});

/** 默认 STT 轻量热词（可在 config/runtime.json 的 audio.sttHotwords 中自定义） */
export const DEFAULT_STT_HOTWORDS = Object.freeze([]);

/** 默认 STT 轻量同音纠偏映射（可在 config/runtime.json 的 audio.sttHomophoneMap 中自定义） */
/** @type {Readonly<Record<string, string>>} */
export const DEFAULT_STT_HOMOPHONE_MAP = Object.freeze({});

/** 允许的音频 MIME 类型白名单（去除 codecs 参数后的主类型） */
export const ALLOWED_AUDIO_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/opus",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/flac",
  "audio/x-flac",
  "audio/amr",
]);

const LANGUAGE_TAGS = new Set(["ZH", "EN", "YUE", "JA", "KO", "NOSPEECH"]);

const EMOTION_TAGS = new Set([
  "HAPPY",
  "SAD",
  "ANGRY",
  "NEUTRAL",
  "FEARFUL",
  "DISGUSTED",
  "SURPRISED",
  "EMO_UNKNOWN",
]);

/**
 * 客观物理声学事件映射（严禁上游替主聊模型做主观情绪定性，仅传递可观测的客观声学事件）
 * @type {Readonly<Record<string, string>>}
 */
const RAW_EVENT_LABEL_MAP = Object.freeze({
  LAUGHTER: "笑声",
  SIGH: "叹气声",
  CRY: "哭腔/抽泣",
  COUGH: "咳嗽声",
  SNEEZE: "喷嚏声",
  BREATH: "换气/停顿",
  APPLAUSE: "掌声",
  BGM: "背景音乐",
});

const KNOWN_EVENT_TAGS = new Set([
  "SPEECH",
  "BGM",
  "APPLAUSE",
  "LAUGHTER",
  "CRY",
  "SNEEZE",
  "BREATH",
  "COUGH",
  "SIGH",
]);

/**
 * 规范化音频 MIME 类型（去除 `;codecs=...` 等参数并转小写）
 * @param {string | undefined | null} rawMime
 * @returns {string}
 */
export function normalizeAudioMime(rawMime) {
  return String(rawMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

/**
 * 通过文件头魔数识别常见音频容器格式，拦截伪造文本/脚本/图片文件
 * 支持 OGG/OPUS、WebM/Matroska、WAV、FLAC、MP3/AAC、M4A/MP4、AMR
 *
 * @param {Buffer | Uint8Array} buf
 * @returns {{ mimeType: string, ext: string } | null}
 */
export function detectAudioMimeFromMagicBytes(buf) {
  if (!buf || buf.length < 4) return null;

  // OggS (OGG / OPUS)
  if (
    buf[0] === 0x4f &&
    buf[1] === 0x67 &&
    buf[2] === 0x67 &&
    buf[3] === 0x53
  ) {
    return { mimeType: "audio/ogg", ext: ".ogg" };
  }

  // EBML / WebM / Matroska: 1A 45 DF A3
  if (
    buf[0] === 0x1a &&
    buf[1] === 0x45 &&
    buf[2] === 0xdf &&
    buf[3] === 0xa3
  ) {
    return { mimeType: "audio/webm", ext: ".webm" };
  }

  // WAV: RIFF....WAVE
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x41 &&
    buf[10] === 0x56 &&
    buf[11] === 0x45
  ) {
    return { mimeType: "audio/wav", ext: ".wav" };
  }

  // FLAC: fLaC
  if (
    buf[0] === 0x66 &&
    buf[1] === 0x4c &&
    buf[2] === 0x61 &&
    buf[3] === 0x43
  ) {
    return { mimeType: "audio/flac", ext: ".flac" };
  }

  // MP3 with ID3 tag: ID3
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    return { mimeType: "audio/mpeg", ext: ".mp3" };
  }

  // MP3 / AAC ADTS raw frame sync: FF Fx / FF Ex
  if (
    buf[0] === 0xff &&
    (buf[1] === 0xfb ||
      buf[1] === 0xf3 ||
      buf[1] === 0xf2 ||
      buf[1] === 0xe3 ||
      buf[1] === 0xf1 ||
      buf[1] === 0xf9)
  ) {
    const isAdts = buf[1] === 0xf1 || buf[1] === 0xf9;
    return isAdts
      ? { mimeType: "audio/aac", ext: ".aac" }
      : { mimeType: "audio/mpeg", ext: ".mp3" };
  }

  // M4A / MP4 ISO Base Media: ....ftyp
  if (
    buf.length >= 8 &&
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70
  ) {
    return { mimeType: "audio/mp4", ext: ".m4a" };
  }

  // AMR: #!AMR
  if (
    buf.length >= 5 &&
    buf[0] === 0x23 &&
    buf[1] === 0x21 &&
    buf[2] === 0x41 &&
    buf[3] === 0x4d &&
    buf[4] === 0x52
  ) {
    return { mimeType: "audio/amr", ext: ".amr" };
  }

  return null;
}

/**
 * 校验入站音频缓冲区的大小与格式合法性
 *
 * @param {Buffer} buf
 * @param {string} [declaredMime]
 * @param {number} [maxBytes]
 * @returns {{
 *   ok: true,
 *   mimeType: string,
 *   ext: string,
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function validateAudioBuffer(
  buf,
  declaredMime = "",
  maxBytes = DEFAULT_MAX_AUDIO_BYTES
) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: "音频内容为空",
    };
  }

  if (buf.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      error: `音频大小超过上限（最大允许 ${limitMb}MB）`,
    };
  }

  const normalizedDeclared = normalizeAudioMime(declaredMime);
  // 飞书语音资源响应头常声明为 audio/octet-stream 或 application/octet-stream，
  // 对通用 octet-stream 声明放行并交由下方文件头魔数检测判定真实音频格式
  const isGenericOctetStream =
    normalizedDeclared === "application/octet-stream" ||
    normalizedDeclared === "audio/octet-stream" ||
    normalizedDeclared.endsWith("/octet-stream");
  if (
    normalizedDeclared &&
    !isGenericOctetStream &&
    !ALLOWED_AUDIO_MIMES.has(normalizedDeclared)
  ) {
    return {
      ok: false,
      statusCode: 400,
      error: `不支持的音频格式 ${normalizedDeclared}`,
    };
  }

  const detected = detectAudioMimeFromMagicBytes(buf);
  if (!detected) {
    return {
      ok: false,
      statusCode: 400,
      error: "不支持的音频格式或文件头校验失败（支持 WebM / OGG / OPUS / WAV / MP3 / M4A / FLAC / AMR）",
    };
  }

  // Ogg 容器在声明为 audio/opus 时保留 opus 扩展名与 MIME
  if (detected.mimeType === "audio/ogg" && normalizedDeclared === "audio/opus") {
    return {
      ok: true,
      mimeType: "audio/opus",
      ext: ".opus",
      size: buf.length,
    };
  }

  return {
    ok: true,
    mimeType: detected.mimeType,
    ext: detected.ext,
    size: buf.length,
  };
}

/**
 * 规范化音频时长（秒），返回保留两位小数的正数，非法或 <=0 返回 null
 * @param {unknown} raw
 * @param {{ isMs?: boolean }} [opts]
 * @returns {number | null}
 */
export function normalizeDurationSec(raw, opts = {}) {
  if (raw === undefined || raw === null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  const sec = opts.isMs ? num / 1000 : num;
  if (!Number.isFinite(sec) || sec <= 0 || sec > 86400) return null;
  const rounded = Math.round(sec * 100) / 100;
  return rounded > 0 ? rounded : 0.01;
}

/**
 * 解析 WAV 文件头（RIFF/WAVE fmt + data）计算精确播放时长（秒）
 * @param {Buffer} buf
 * @returns {number | null}
 */
function parseWavDurationSec(buf) {
  if (buf.length < 44) return null;
  if (
    buf.toString("ascii", 0, 4) !== "RIFF" ||
    buf.toString("ascii", 8, 12) !== "WAVE"
  ) {
    return null;
  }
  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === "fmt " && chunkSize >= 16 && bodyStart + 16 <= buf.length) {
      byteRate = buf.readUInt32LE(bodyStart + 8);
    } else if (chunkId === "data") {
      dataSize = Math.min(chunkSize, Math.max(0, buf.length - bodyStart));
    }
    if (byteRate > 0 && dataSize > 0) {
      return normalizeDurationSec(dataSize / byteRate);
    }
    const step = chunkSize + (chunkSize % 2);
    if (step < 0) break;
    offset = bodyStart + step;
  }
  return byteRate > 0 && dataSize > 0 ? normalizeDurationSec(dataSize / byteRate) : null;
}

/**
 * 解析 OGG/OPUS/Vorbis 页头与末尾 granule position 计算精确播放时长（秒）
 * @param {Buffer} buf
 * @returns {number | null}
 */
function parseOggDurationSec(buf) {
  if (buf.length < 28 || buf.toString("ascii", 0, 4) !== "OggS") {
    return null;
  }
  let sampleRate = 0;
  let preSkip = 0;
  let lastGranule = -1n;

  let offset = 0;
  while (offset + 27 <= buf.length) {
    if (
      buf[offset] !== 0x4f ||
      buf[offset + 1] !== 0x67 ||
      buf[offset + 2] !== 0x67 ||
      buf[offset + 3] !== 0x53
    ) {
      const next = buf.indexOf("OggS", offset + 1, "ascii");
      if (next === -1) break;
      offset = next;
      continue;
    }
    const granule = buf.readBigInt64LE(offset + 6);
    const pageSegments = buf[offset + 26];
    const segTableEnd = offset + 27 + pageSegments;
    if (segTableEnd > buf.length) break;

    let bodyLen = 0;
    for (let i = 0; i < pageSegments; i++) {
      bodyLen += buf[offset + 27 + i];
    }
    const bodyStart = segTableEnd;
    const bodyEnd = Math.min(buf.length, bodyStart + bodyLen);

    if (sampleRate === 0 && bodyEnd - bodyStart >= 16) {
      if (buf.toString("ascii", bodyStart, bodyStart + 8) === "OpusHead") {
        sampleRate = 48000;
        preSkip = buf.readUInt16LE(bodyStart + 10);
      } else if (
        buf[bodyStart] === 0x01 &&
        buf.toString("ascii", bodyStart + 1, bodyStart + 7) === "vorbis"
      ) {
        sampleRate = buf.readUInt32LE(bodyStart + 12);
      }
    }

    if (granule > 0n) {
      lastGranule = granule;
    }

    offset = bodyStart + bodyLen;
  }

  if (sampleRate > 0 && lastGranule > 0n) {
    const samples = Number(lastGranule) - preSkip;
    if (samples > 0) {
      return normalizeDurationSec(samples / sampleRate);
    }
  }
  return null;
}

/**
 * 解析 FLAC STREAMINFO 块计算播放时长（秒）
 * @param {Buffer} buf
 * @returns {number | null}
 */
function parseFlacDurationSec(buf) {
  if (buf.length < 42 || buf.toString("ascii", 0, 4) !== "fLaC") {
    return null;
  }
  const blockType = buf[4] & 0x7f;
  const blockLen = (buf[5] << 16) | (buf[6] << 8) | buf[7];
  if (blockType !== 0 || blockLen < 34 || 8 + blockLen > buf.length) {
    return null;
  }
  const infoStart = 8;
  // bytes 10..17 in STREAMINFO: 20-bit sampleRate, 3-bit channels, 5-bit bps, 36-bit totalSamples
  const sampleRate =
    (buf[infoStart + 10] << 12) |
    (buf[infoStart + 11] << 4) |
    (buf[infoStart + 12] >> 4);
  const totalSamplesHigh = buf[infoStart + 13] & 0x0f;
  const totalSamplesLow = buf.readUInt32BE(infoStart + 14);
  const totalSamples = totalSamplesHigh * 0x100000000 + totalSamplesLow;
  if (sampleRate > 0 && totalSamples > 0) {
    return normalizeDurationSec(totalSamples / sampleRate);
  }
  return null;
}

/**
 * 解析 WebM / Matroska EBML 头中的 TimestampScale 与 Duration（若存在）
 * @param {Buffer} buf
 * @returns {number | null}
 */
function parseWebmDurationSec(buf) {
  if (
    buf.length < 16 ||
    buf[0] !== 0x1a ||
    buf[1] !== 0x45 ||
    buf[2] !== 0xdf ||
    buf[3] !== 0xa3
  ) {
    return null;
  }
  const scanLimit = Math.min(buf.length, 64 * 1024);
  let timestampScale = 1_000_000; // default 1ms in ns
  let durationVal = 0;

  // 1. 查找 TimestampScale (0x2A 0xD7 0xB1)
  const tsIdx = buf.indexOf(Buffer.from([0x2a, 0xd7, 0xb1]), 0);
  if (tsIdx !== -1 && tsIdx + 4 < scanLimit) {
    const sizeByte = buf[tsIdx + 3];
    const len = sizeByte & 0x7f;
    if ((sizeByte & 0x80) !== 0 && len >= 1 && len <= 4 && tsIdx + 4 + len <= buf.length) {
      let val = 0;
      for (let i = 0; i < len; i++) {
        val = val * 256 + buf[tsIdx + 4 + i];
      }
      if (val > 0) timestampScale = val;
    }
  }

  // 2. 查找 Duration (0x44 0x89), float32 (size 0x84) 或 float64 (size 0x88)
  let searchPos = 0;
  while (searchPos < scanLimit - 6) {
    const durIdx = buf.indexOf(Buffer.from([0x44, 0x89]), searchPos);
    if (durIdx === -1 || durIdx >= scanLimit - 6) break;
    const sizeByte = buf[durIdx + 2];
    if (sizeByte === 0x84 && durIdx + 7 <= buf.length) {
      const f32 = buf.readFloatBE(durIdx + 3);
      if (Number.isFinite(f32) && f32 > 0) {
        durationVal = f32;
        break;
      }
    } else if (sizeByte === 0x88 && durIdx + 11 <= buf.length) {
      const f64 = buf.readDoubleBE(durIdx + 3);
      if (Number.isFinite(f64) && f64 > 0) {
        durationVal = f64;
        break;
      }
    }
    searchPos = durIdx + 2;
  }

  if (durationVal > 0) {
    return normalizeDurationSec((durationVal * timestampScale) / 1e9);
  }
  return null;
}

/**
 * 纯 JS 解析常见音频容器头时长（WAV / OGG-OPUS / FLAC / WebM），零外部依赖
 * @param {Buffer} buf
 * @param {string} [mimeType]
 * @returns {number | null}
 */
export function parseAudioDurationFromBuffer(buf, mimeType = "") {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const normalizedMime = normalizeAudioMime(mimeType);
  if (normalizedMime === "audio/wav" || normalizedMime === "audio/x-wav" || normalizedMime === "audio/wave") {
    return parseWavDurationSec(buf);
  }
  if (normalizedMime === "audio/ogg" || normalizedMime === "audio/opus") {
    return parseOggDurationSec(buf);
  }
  if (normalizedMime === "audio/flac" || normalizedMime === "audio/x-flac") {
    return parseFlacDurationSec(buf);
  }
  if (normalizedMime === "audio/webm") {
    return parseWebmDurationSec(buf);
  }
  return (
    parseWavDurationSec(buf) ??
    parseOggDurationSec(buf) ??
    parseFlacDurationSec(buf) ??
    parseWebmDurationSec(buf)
  );
}

/**
 * 解析 ffmpeg stderr 中的 HH:MM:SS.xx 时长字符串
 * @param {string} text
 * @returns {number | null}
 */
function parseHmsDurationSec(text) {
  const match = String(text || "").match(/(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  if (!Number.isFinite(h) || !Number.isFinite(m) || !Number.isFinite(s)) return null;
  return normalizeDurationSec(h * 3600 + m * 60 + s);
}

/**
 * 通过本机 ffprobe / ffmpeg 兜底探测音频时长（秒）；不可用或失败时返回 null，绝不抛错
 * @param {Buffer} buf
 * @param {string} [ext]
 * @param {number} [timeoutMs]
 * @returns {Promise<number | null>}
 */
export async function probeAudioDurationWithFfprobe(buf, ext = ".webm", timeoutMs = 1500) {
  if (!Buffer.isBuffer(buf) || buf.length < 64) return null;
  const safeExt = /^\.[a-z0-9]{1,6}$/i.test(ext) ? ext : ".webm";
  const tmpPath = path.join(os.tmpdir(), `xc_probe_${crypto.randomUUID()}${safeExt}`);
  try {
    fs.writeFileSync(tmpPath, buf, { mode: 0o600 });

    // 1. 优先 ffprobe 读取容器时长
    const ffprobeSec = await new Promise((resolve) => {
      execFile(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "default=noprint_wrappers=1:nokey=1",
          tmpPath,
        ],
        { timeout: timeoutMs },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          resolve(normalizeDurationSec(String(stdout || "").trim()));
        }
      );
    });
    if (ffprobeSec !== null) return ffprobeSec;

    // 2. 兜底 ffmpeg 解码探测（适配无 Duration 头的 MediaRecorder WebM）
    const ffmpegSec = await new Promise((resolve) => {
      execFile(
        "ffmpeg",
        ["-v", "info", "-i", tmpPath, "-f", "null", "-"],
        { timeout: timeoutMs },
        (_err, _stdout, stderr) => {
          const out = String(stderr || "");
          const timeMatches = out.match(/time=\d{2}:\d{2}:\d{2}(?:\.\d+)?/g);
          if (timeMatches && timeMatches.length > 0) {
            const last = parseHmsDurationSec(timeMatches[timeMatches.length - 1]);
            if (last !== null) {
              resolve(last);
              return;
            }
          }
          const durMatch = out.match(/Duration:\s*(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/);
          if (durMatch) {
            resolve(parseHmsDurationSec(durMatch[1]));
            return;
          }
          resolve(null);
        }
      );
    });
    return ffmpegSec;
  } catch {
    return null;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * 综合解析入站音频时长（秒）：
 * 1. 优先采用前端录音传入的合法时长（clientDurationSec / clientDurationMs）；
 * 2. 其次用纯 JS 解析常见音频容器头（WAV / OGG-OPUS / FLAC / WebM）；
 * 3. 最后通过本机 ffprobe / ffmpeg 兜底探测。
 *
 * @param {Buffer} buf
 * @param {{
 *   clientDurationSec?: unknown,
 *   clientDurationMs?: unknown,
 *   mimeType?: string,
 *   ext?: string,
 *   enableFfprobe?: boolean,
 *   timeoutMs?: number
 * }} [opts]
 * @returns {Promise<number | null>}
 */
export async function detectAudioDurationSec(buf, opts = {}) {
  const fromClient =
    normalizeDurationSec(opts.clientDurationSec) ??
    normalizeDurationSec(opts.clientDurationMs, { isMs: true });
  if (fromClient !== null) return fromClient;

  const fromHeader = parseAudioDurationFromBuffer(buf, opts.mimeType);
  if (fromHeader !== null) return fromHeader;

  if (opts.enableFfprobe !== false) {
    return await probeAudioDurationWithFfprobe(buf, opts.ext || ".webm", opts.timeoutMs ?? 3000);
  }
  return null;
}

/**
 * 应用轻量 STT 热词与同音纠偏映射
 * @param {string} text
 * @param {{
 *   hotwords?: ReadonlyArray<string>,
 *   homophoneMap?: Record<string, string>
 * }} [opts]
 * @returns {string}
 */
export function applySttHotwordCorrections(text, opts = {}) {
  const input = String(text || "");
  if (!input) return "";

  const activeHotwords =
    Array.isArray(opts.hotwords)
      ? opts.hotwords.map((w) => String(w || "").trim()).filter(Boolean)
      : [...DEFAULT_STT_HOTWORDS];
  const hotwordSet = new Set(activeHotwords);

  /** @type {Record<string, string>} */
  const effectiveMap = {};
  for (const [wrong, right] of Object.entries(DEFAULT_STT_HOMOPHONE_MAP)) {
    if (hotwordSet.has(right)) {
      effectiveMap[wrong] = right;
    }
  }
  if (opts.homophoneMap && typeof opts.homophoneMap === "object") {
    for (const [wrong, right] of Object.entries(opts.homophoneMap)) {
      const k = String(wrong || "").trim();
      const v = String(right || "").trim();
      if (k && v) {
        effectiveMap[k] = v;
      }
    }
  }

  const keys = Object.keys(effectiveMap).sort((a, b) => b.length - a.length);
  if (keys.length === 0) return input;

  let output = input;
  for (const wrong of keys) {
    if (output.includes(wrong)) {
      output = output.split(wrong).join(effectiveMap[wrong]);
    }
  }
  return output;
}

/**
 * 组装客观物理声学特征提示（严禁上游替主聊模型做主观情绪定性，把情绪判断与纠偏权留给主聊模型）
 * 仅使用标准 SenseVoiceSmall 真实存在的客观数据：音频时长、本地估算语速、客观声学事件标签与原始情绪标签。
 * @param {{
 *   text?: string,
 *   durationSec?: number | null,
 *   emotion?: string | null,
 *   events?: string[]
 * }} input
 * @returns {{ acousticNote: string, acousticFeatures: string[] }}
 */
export function buildObjectiveAcousticNote(input) {
  /** @type {string[]} */
  const features = [];
  const durationSec =
    typeof input.durationSec === "number" && Number.isFinite(input.durationSec) && input.durationSec > 0
      ? input.durationSec
      : null;

  if (durationSec !== null) {
    features.push(`时长 ${durationSec}s`);
    const cleanLen = String(input.text || "").replace(/[\s\p{P}\p{S}]+/gu, "").length;
    if (cleanLen > 0) {
      const charsPerSec = Math.round((cleanLen / durationSec) * 10) / 10;
      features.push(`语速约 ${charsPerSec} 字/秒`);
    }
  }

  const events = Array.isArray(input.events) ? input.events : [];
  /** @type {string[]} */
  const eventLabels = [];
  for (const ev of events) {
    const upper = String(ev || "").toUpperCase();
    if (Object.prototype.hasOwnProperty.call(RAW_EVENT_LABEL_MAP, upper)) {
      eventLabels.push(RAW_EVENT_LABEL_MAP[upper]);
    }
  }
  if (eventLabels.length > 0) {
    features.push(`声学事件：${eventLabels.join("、")}`);
  }

  // 若 SenseVoice 输出了原始声学分类标签（非 NEUTRAL / EMO_UNKNOWN），仅以原始标签名透传供参考，不做主观中文情绪定性
  const rawEmo = String(input.emotion || "").toUpperCase();
  if (rawEmo && rawEmo !== "NEUTRAL" && rawEmo !== "EMO_UNKNOWN") {
    features.push(`SenseVoice原始标签：${rawEmo}`);
  }

  if (features.length === 0) {
    return { acousticNote: "", acousticFeatures: [] };
  }
  return {
    acousticNote: `[语音声学特征：${features.join("；")}]`,
    acousticFeatures: features,
  };
}

/**
 * 解析 SenseVoiceSmall 原始识别输出：
 * 1. 剥离所有 `<|...|>` 控制标签，得到干净转写文本；
 * 2. 提取语言、原始声学标签与客观副语言声学事件（Laughter/Sigh/Cry/Breath/Cough 等）；
 * 3. 仅输出客观物理声学特征与原始事件标签，严禁上游替主聊模型做主观情绪定性。
 *
 * @param {string} rawText
 * @param {{ durationSec?: number | null }} [opts]
 * @returns {{
 *   rawText: string,
 *   text: string,
 *   language: string | null,
 *   emotion: string | null,
 *   events: string[],
 *   acousticFeatures: string[],
 *   acousticNote: string
 * }}
 */
export function parseSenseVoiceOutput(rawText, opts = {}) {
  const raw = typeof rawText === "string" ? rawText : String(rawText || "");

  /** @type {string | null} */
  let language = null;
  /** @type {string | null} */
  let emotion = null;
  /** @type {string[]} */
  const events = [];
  /** @type {Set<string>} */
  const seenEvents = new Set();

  const tagRe = /<\|([^|>]+)\|>/g;
  let match;
  while ((match = tagRe.exec(raw)) !== null) {
    const token = match[1].trim();
    if (!token) continue;
    const upper = token.toUpperCase();

    if (LANGUAGE_TAGS.has(upper)) {
      if (!language) language = token.toLowerCase();
      continue;
    }
    if (EMOTION_TAGS.has(upper)) {
      emotion = upper;
      continue;
    }
    if (KNOWN_EVENT_TAGS.has(upper)) {
      if (!seenEvents.has(upper)) {
        seenEvents.add(upper);
        events.push(upper);
      }
    }
  }

  const cleanText = raw
    .replace(/<\|[^|>]*\|>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const { acousticNote, acousticFeatures } = buildObjectiveAcousticNote({
    text: cleanText,
    durationSec: opts.durationSec,
    emotion,
    events,
  });

  return {
    rawText: raw,
    text: cleanText,
    language,
    emotion,
    events,
    acousticFeatures,
    acousticNote,
  };
}

/**
 * 从 SenseVoiceSmall HTTP 响应体中提取原始文本（优先保留控制标签的 raw_text）
 * @param {any} payload
 * @returns {string}
 */
function extractRawSenseVoiceText(payload) {
  if (!payload) return "";
  if (typeof payload === "string") return payload;

  if (Array.isArray(payload.result) && payload.result.length > 0) {
    const first = payload.result[0];
    if (typeof first === "string") return first;
    if (first && typeof first === "object") {
      if (typeof first.raw_text === "string" && first.raw_text.trim()) {
        return first.raw_text;
      }
      if (typeof first.text === "string" && first.text.trim()) {
        return first.text;
      }
      if (typeof first.clean_text === "string" && first.clean_text.trim()) {
        return first.clean_text;
      }
    }
  }

  if (typeof payload.raw_text === "string" && payload.raw_text.trim()) {
    return payload.raw_text;
  }
  if (typeof payload.text === "string" && payload.text.trim()) {
    return payload.text;
  }
  if (typeof payload.result === "string" && payload.result.trim()) {
    return payload.result;
  }
  if (payload.data && typeof payload.data === "object") {
    if (typeof payload.data.raw_text === "string" && payload.data.raw_text.trim()) {
      return payload.data.raw_text;
    }
    if (typeof payload.data.text === "string" && payload.data.text.trim()) {
      return payload.data.text;
    }
  }
  return "";
}

/**
 * 本地 SenseVoiceSmall 进站语音识别与语气提取管线
 */
export class SenseVoiceSttPipeline {
  /**
   * @param {{
   *   getAudioConfig: () => import('../types.mjs').AudioConfig,
   *   fetchImpl?: typeof fetch,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.getAudioConfig = opts.getAudioConfig;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.logger = opts.logger ?? console;
  }

  /**
   * 动态读取热重载配置判断进站 STT 是否开启
   * @returns {boolean}
   */
  isEnabled() {
    const audioCfg = this.getAudioConfig();
    return Boolean(audioCfg && audioCfg.inboundSttEnabled);
  }

  /**
   * 获取配置化的降级提示文案
   * @returns {string}
   */
  getFallbackText() {
    const audioCfg = this.getAudioConfig();
    return (
      (audioCfg && audioCfg.unsupportedFallbackText) ||
      DEFAULT_UNSUPPORTED_AUDIO_FALLBACK
    );
  }

  /**
   * 获取允许的最大入站音频大小（默认 10MB）
   * @returns {number}
   */
  getMaxAudioBytes() {
    const raw = Number(this.getAudioConfig()?.senseVoice?.maxAudioBytes);
    if (Number.isFinite(raw) && raw > 0) {
      return raw;
    }
    return DEFAULT_MAX_AUDIO_BYTES;
  }

  /**
   * 调用本地 SenseVoiceSmall HTTP 服务转写音频并提取中文语气提示；
   * 未开启、服务离线、超时或识别为空时绝不抛错，优雅返回降级结果。
   *
   * @param {Buffer | string} audioInput - 音频 Buffer 或本地文件路径
   * @param {{
   *   fileName?: string,
   *   mimeType?: string,
   *   lang?: string,
   *   durationSec?: number,
   *   durationMs?: number,
   *   enableFfprobe?: boolean
   * }} [opts]
   * @returns {Promise<{
   *   ok: true,
   *   text: string,
   *   rawText: string,
   *   acousticNote: string,
   *   language: string | null,
   *   emotion: string | null,
   *   events: string[],
   *   durationSec?: number,
   *   duration?: number
   * } | {
   *   ok: false,
   *   reason: 'disabled' | 'empty_audio' | 'invalid_url' | 'timeout' | 'http_error' | 'network_error' | 'invalid_response' | 'empty_transcript',
   *   fallbackText: string,
   *   error?: string
   * }>}
   */
  async transcribe(audioInput, opts = {}) {
    const fallbackText = this.getFallbackText();
    if (!this.isEnabled()) {
      return {
        ok: false,
        reason: "disabled",
        fallbackText,
      };
    }

    /** @type {Buffer} */
    let audioBuf;
    let fileName = opts.fileName || "voice.opus";
    try {
      if (typeof audioInput === "string") {
        if (!audioInput || !fs.existsSync(audioInput)) {
          return {
            ok: false,
            reason: "empty_audio",
            fallbackText,
            error: "Audio file not found",
          };
        }
        audioBuf = fs.readFileSync(audioInput);
        if (!opts.fileName) {
          fileName = path.basename(audioInput) || fileName;
        }
      } else if (Buffer.isBuffer(audioInput)) {
        audioBuf = audioInput;
      } else {
        return {
          ok: false,
          reason: "empty_audio",
          fallbackText,
          error: "Invalid audio input",
        };
      }
    } catch (err) {
      this.logger.warn(
        `[stt] Failed to read audio input: ${err instanceof Error ? err.message : String(err)}`
      );
      return {
        ok: false,
        reason: "empty_audio",
        fallbackText,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (audioBuf.length === 0) {
      return {
        ok: false,
        reason: "empty_audio",
        fallbackText,
        error: "Empty audio buffer",
      };
    }

    const audioCfg = this.getAudioConfig();
    const svCfg = audioCfg?.senseVoice ?? {};
    const url = String(svCfg.url || DEFAULT_SENSEVOICE_CONFIG.url).trim();
    if (!url) {
      this.logger.warn("[stt] SenseVoiceSmall URL is empty; degrading gracefully.");
      return {
        ok: false,
        reason: "invalid_url",
        fallbackText,
        error: "Missing SenseVoiceSmall URL",
      };
    }

    const lang =
      String(opts.lang || svCfg.lang || DEFAULT_SENSEVOICE_CONFIG.lang).trim() ||
      "auto";
    const rawTimeout = Number(svCfg.timeoutMs);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_SENSEVOICE_CONFIG.timeoutMs;
    const mimeType =
      normalizeAudioMime(opts.mimeType) ||
      detectAudioMimeFromMagicBytes(audioBuf)?.mimeType ||
      "audio/ogg";

    const form = new FormData();
    form.append("files", new Blob([new Uint8Array(audioBuf)], { type: mimeType }), fileName);
    form.append("lang", lang);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();

    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        body: form,
        signal: controller.signal,
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        const safeErrBody = errBody ? sanitizeLogText(errBody).slice(0, 120) : "";
        this.logger.warn(
          `[stt] SenseVoiceSmall returned HTTP ${res.status}${safeErrBody ? ` (${safeErrBody})` : ""}; degrading gracefully.`
        );
        return {
          ok: false,
          reason: "http_error",
          fallbackText,
          error: `HTTP ${res.status}`,
        };
      }

      const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
      /** @type {any} */
      let payload;
      if (contentType.includes("application/json")) {
        payload = await res.json().catch(() => null);
      } else {
        const textBody = await res.text().catch(() => "");
        try {
          payload = JSON.parse(textBody);
        } catch {
          payload = textBody;
        }
      }

      if (payload === null || payload === undefined) {
        this.logger.warn("[stt] SenseVoiceSmall returned invalid response; degrading gracefully.");
        return {
          ok: false,
          reason: "invalid_response",
          fallbackText,
          error: "Invalid JSON response",
        };
      }

      const payloadDuration =
        normalizeDurationSec(payload?.durationSec ?? payload?.duration_sec ?? payload?.duration) ??
        normalizeDurationSec(
          payload?.result?.[0]?.durationSec ??
            payload?.result?.[0]?.duration_sec ??
            payload?.result?.[0]?.duration
        );
      const detectedExt =
        path.extname(fileName) || detectAudioMimeFromMagicBytes(audioBuf)?.ext || ".webm";
      const durationSec =
        normalizeDurationSec(opts.durationSec) ??
        normalizeDurationSec(opts.durationMs, { isMs: true }) ??
        payloadDuration ??
        (await detectAudioDurationSec(audioBuf, {
          mimeType,
          ext: detectedExt,
          enableFfprobe: opts.enableFfprobe,
        }));

      const rawText = extractRawSenseVoiceText(payload);
      const parsed = parseSenseVoiceOutput(rawText, {
        durationSec,
      });
      const correctedText = applySttHotwordCorrections(parsed.text, {
        hotwords: audioCfg?.sttHotwords,
        homophoneMap: audioCfg?.sttHomophoneMap,
      });
      if (!correctedText) {
        this.logger.warn("[stt] SenseVoiceSmall returned empty transcript; degrading gracefully.");
        return {
          ok: false,
          reason: "empty_transcript",
          fallbackText,
          error: "Empty transcript",
        };
      }

      return {
        ok: true,
        text: correctedText,
        rawText: parsed.rawText,
        acousticNote: parsed.acousticNote,
        acousticFeatures: parsed.acousticFeatures,
        language: parsed.language,
        emotion: parsed.emotion,
        events: parsed.events,
        ...(durationSec !== null ? { durationSec, duration: durationSec } : {}),
      };
    } catch (err) {
      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        /abort/i.test(err instanceof Error ? err.message : String(err));
      const safeErrMsg = sanitizeLogText(err instanceof Error ? err.message : String(err));
      this.logger.warn(
        `[stt] SenseVoiceSmall request ${isAbort ? "timed out" : "failed"} (${safeErrMsg}); degrading gracefully.`
      );
      return {
        ok: false,
        reason: isAbort ? "timeout" : "network_error",
        fallbackText,
        error: safeErrMsg,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
