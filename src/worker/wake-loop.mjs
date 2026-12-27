// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  parseOutboundOutput,
  parseXmlToolCalls,
  stripThinking,
  stripToolCalls,
} from "../llm/stream-guard.mjs";
import { detectAndStripRawToolPayload } from "../butler/butler-runner.mjs";
import { isForbiddenPresenceText } from "../core/private-workspace.mjs";
import { dedupeBookChapterTitle } from "../core/book-library.mjs";
import {
  sanitizeLogText,
  formatStructuredLog,
} from "../core/log-sanitizer.mjs";
import {
  DEFAULT_APP_TIMEZONE,
  isFixedUtcPlus8TimeZone,
  formatWakeContextClockHint,
  formatClockHHMMSS,
  formatLocalDateTimeSec,
  formatShortDateClock,
  formatDateTimeTextInTimeZone,
  formatDurationZh,
  getDatePartsInTimeZone,
  computeNextWallClockInTimeZone,
} from "../core/clock.mjs";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** 短时留白碎片的固定 TTL（2 小时，过期自动丢弃不端凉饭） */
export const COOLDOWN_FRAGMENT_TTL_MS = 2 * HOUR_MS;
export const MIN_SELF_WAKE_MINUTES = 1;
export const MAX_SELF_WAKE_MINUTES = 24 * 60;
export const MAX_RECENT_WAKE_EVENTS = 20;
export const MAX_RECENT_WAKE_ERRORS = 10;
export const DEFAULT_WAKE_MIN_INTERVAL_MINUTES = 15;
export const DEFAULT_WAKE_MAX_INTERVAL_MINUTES = 240;
export const DEFAULT_QUIET_START_HOUR = 0;
export const DEFAULT_QUIET_END_HOUR = 8;
export const DEFAULT_WAKE_TIMEZONE = DEFAULT_APP_TIMEZONE;
export const DEFAULT_ACTIVE_CHAT_SKIP_MINUTES = 10;
export const DEFAULT_COLLISION_RESCHEDULE_MIN_MINUTES = 45;
export const DEFAULT_COLLISION_RESCHEDULE_MAX_MINUTES = 75;
export const DEFAULT_WAKE_MODEL_PROFILE = "chat";
export const DEFAULT_WAKE_RECENT_CHAT_TURNS = 10;
export const MIN_WAKE_RECENT_CHAT_TURNS = 4;
export const MAX_WAKE_RECENT_CHAT_TURNS = 20;
export const DEFAULT_WAKE_MAX_TOOL_ROUNDS = 5;
export const MAX_WAKE_TOOL_ROUNDS_CAP = 8;
export const DEFAULT_COOLDOWN_MIN_MINUTES = 25;
export const DEFAULT_COOLDOWN_MAX_MINUTES = 45;
export const MIN_COOLDOWN_MINUTES = 0;
export const MAX_COOLDOWN_MINUTES = 120;
export const DEFAULT_MAX_PROACTIVE_PER_DAY = 10;
export const DEFAULT_WAKE_LOOP_TEMPERATURE = 0.7;
export const MIN_WAKE_LOOP_TEMPERATURE = 0;
export const MAX_WAKE_LOOP_TEMPERATURE = 1.5;
export const DEFAULT_IMPORTANT_YIELD_WINDOW_MINUTES = 15;
export const DEFAULT_IMPORTANT_COLLISION_TIMEOUT_MS = 45_000;
/** 保留导出兼容：旧版 auto 轻引子常量（v0.3.0 起唤醒不再硬塞盲盒轻引子） */
export const DEFAULT_AUTO_WAKE_CUE_BLANK_RATE = 0.38;
export const DEFAULT_AUTO_WAKE_BOOK_EXCERPT_MAX_CHARS = 260;
/** recentEvents 与 wake-loop/tick 日志记录的 activity 截断长度 */
export const MAX_WAKE_EVENT_ACTIVITY_CHARS = 40;
const MAX_WAKE_TOOL_OUTPUT_CHARS = 3800;
const MAX_WAKE_BOOK_TOOL_OUTPUT_CHARS = 2500;
const MAX_WAKE_BROWSER_SNAPSHOT_CHARS = 3200;
const MAX_WAKE_PRIVATE_READ_CHARS = 3000;
const MAX_WAKE_ARCHIVE_OUTPUT_CHARS = 3500;
const MAX_WAKE_CHAT_LINE_CHARS = 500;

/** 后台唤醒专属工具白名单（一次性开放 5 类：读书 / 只读上网 / 歌单 / 私密区 / 记忆与旧档） */
export const WAKE_ALLOWED_TOOLS = Object.freeze(
  new Set([
    "list_books",
    "list_book_chapters",
    "read_book_passage",
    "browser_status",
    "browser_open",
    "browser_snapshot",
    "browser_navigate",
    "ncm_get_playlist",
    "ncm_search_songs",
    "ncm_add_songs",
    "list_private_workspace",
    "read_private_note",
    "append_private_note",
    "update_presence_status",
    "memory_recall",
    "memory_list",
    "recall_memory",
    "list_memories",
    "search_archives",
    "read_archive_range",
  ])
);

const WAKE_TOOL_SUMMARY_ENTRY_RE = /^[A-Za-z0-9_-]{1,48}×\d+$/;

/**
 * 解析后台唤醒使用的模型档位（默认 "chat"，允许回退 "worker"）
 * @param {unknown} raw
 * @returns {'chat' | 'worker'}
 */
export function resolveWakeModelProfile(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "worker") return "worker";
  return DEFAULT_WAKE_MODEL_PROFILE;
}

/**
 * 解析后台唤醒只读读取的近期主聊轮数（默认 10，合法范围 4~20）
 * @param {unknown} raw
 * @returns {number}
 */
export function resolveWakeRecentChatTurns(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_WAKE_RECENT_CHAT_TURNS;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_WAKE_RECENT_CHAT_TURNS;
  return Math.max(
    MIN_WAKE_RECENT_CHAT_TURNS,
    Math.min(MAX_WAKE_RECENT_CHAT_TURNS, Math.trunc(n))
  );
}

/**
 * 解析后台唤醒工具循环最大步数（默认 5，硬上限 8）
 * @param {unknown} raw
 * @returns {number}
 */
export function resolveWakeMaxToolRounds(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_WAKE_MAX_TOOL_ROUNDS;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_WAKE_MAX_TOOL_ROUNDS;
  return Math.max(0, Math.min(MAX_WAKE_TOOL_ROUNDS_CAP, Math.trunc(n)));
}

/**
 * 解析活跃对话撞车静默跳过阈值（分钟，默认 10，范围 0~120）
 * @param {import('../types.mjs').WakeLoopConfig | Record<string, unknown> | null | undefined} cfg
 * @returns {number}
 */
export function resolveActiveChatSkipMinutes(cfg = {}) {
  const raw = cfg && typeof cfg === "object" ? cfg.activeChatSkipMinutes : undefined;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_ACTIVE_CHAT_SKIP_MINUTES;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_ACTIVE_CHAT_SKIP_MINUTES;
  return Math.max(0, Math.min(120, n));
}

/**
 * 解析撞车跳过后的下拍重排区间（默认 45~75 分钟，范围 1~240）
 * @param {import('../types.mjs').WakeLoopConfig | Record<string, unknown> | null | undefined} cfg
 * @returns {{ min: number, max: number }}
 */
export function resolveCollisionRescheduleRange(cfg = {}) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const clamp = (/** @type {unknown} */ v, /** @type {number} */ fallback) => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(240, Math.round(n)));
  };
  const rawMin = clamp(c.collisionRescheduleMinMinutes, DEFAULT_COLLISION_RESCHEDULE_MIN_MINUTES);
  const rawMax = clamp(c.collisionRescheduleMaxMinutes, DEFAULT_COLLISION_RESCHEDULE_MAX_MINUTES);
  return {
    min: Math.min(rawMin, rawMax),
    max: Math.max(rawMin, rawMax),
  };
}

/**
 * 在撞车重排区间内随机抽整数分钟
 * @param {import('../types.mjs').WakeLoopConfig | Record<string, unknown> | null | undefined} cfg
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function sampleCollisionRescheduleMinutes(cfg = {}, randomFn = Math.random) {
  const { min, max } = resolveCollisionRescheduleRange(cfg);
  if (min >= max) return min;
  const rawRand = typeof randomFn === "function" ? Number(randomFn()) : Math.random();
  const safeRand = Number.isFinite(rawRand)
    ? Math.max(0, Math.min(0.9999999999, rawRand))
    : Math.random();
  return min + Math.floor(safeRand * (max - min + 1));
}

/**
 * 判断当前时间戳是否处于目标时区（默认 Asia/Shanghai 北京时间）睡前晚安选择窗口（22:00 ~ 23:50 含端点）
 * @param {number} nowMs
 * @param {string} [timeZone]
 * @returns {boolean}
 */
export function isBeijingBedtimeWindow(nowMs, timeZone = DEFAULT_WAKE_TIMEZONE) {
  const p = getDatePartsInTimeZone(nowMs, timeZone);
  if (!p) return false;
  const totalMins = p.hour * 60 + p.minute;
  return totalMins >= 22 * 60 && totalMins <= 23 * 60 + 50;
}

/**
 * 清洗单条主聊消息为后台唤醒只读视野行（剥离 <think>、工具标记与图片 base64，前置目标时区 MM-DD HH:mm）
 * @param {ReadonlyArray<{ role: string, content: string, created_at?: number }>} messages
 * @param {string} [timeZone]
 * @returns {string[]}
 */
export function formatRecentChatLinesForWake(messages, timeZone = DEFAULT_WAKE_TIMEZONE) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  /** @type {string[]} */
  const lines = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const role = msg.role === "assistant" ? "assistant" : msg.role === "user" ? "user" : "";
    if (!role) continue;
    let text = String(msg.content || "");
    text = stripThinking(text);
    text = stripToolCalls(text);
    text = text.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi, "[图片]");
    text = text.replace(/<\/?(?:function_calls?|invoke|parameter)\b[^>]*>/gi, "");
    text = text.replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
    if (!text) continue;
    if (text.length > MAX_WAKE_CHAT_LINE_CHARS) {
      text = `${text.slice(0, MAX_WAKE_CHAT_LINE_CHARS - 1)}…`;
    }
    const stamp = formatShortDateClock(msg.created_at, timeZone);
    const speaker = role === "user" ? "对方" : "你";
    lines.push(stamp ? `[${stamp}] ${speaker}：${text}` : `${speaker}：${text}`);
  }
  return lines;
}

/**
 * 规范化单个后台唤醒工具调用（严格遵循 types.mjs LlmToolCall 嵌套结构）。
 * - 仅从 `tc.function.name` 提取工具名；缺失/空白返回 `null`（防残缺 tool_call 塞回第 2 轮触发 HTTP 400）。
 * - `tc.function.arguments` 若为有效 JSON 对象字符串则原样保留；若为普通对象则 `JSON.stringify`；
 *   若损坏或非对象，保留 `parseError` 供工具结果明确报错，同时保证回传 `function.arguments` 仍为合法 JSON 字符串。
 * @param {any} tc
 * @param {number} round
 * @param {number} index
 * @returns {{
 *   id: string,
 *   type: 'function',
 *   name: string,
 *   argumentsJson: string,
 *   parsedArgs: Record<string, any> | null,
 *   parseError: string | null,
 *   rawArgsLength: number
 * } | null}
 */
function normalizeWakeToolCall(tc, round, index) {
  if (!tc || typeof tc !== "object") return null;
  const name = String(tc?.function?.name ?? "").trim();
  if (!name) return null;
  const id =
    typeof tc.id === "string" && tc.id.trim()
      ? tc.id.trim()
      : `call_wake_r${round + 1}_${index + 1}`;
  const rawArgs = tc?.function?.arguments;

  if (rawArgs === undefined || rawArgs === null || rawArgs === "") {
    return {
      id,
      type: "function",
      name,
      argumentsJson: "{}",
      parsedArgs: {},
      parseError: null,
      rawArgsLength: 0,
    };
  }

  if (typeof rawArgs === "string") {
    const trimmed = rawArgs.trim();
    if (!trimmed) {
      return {
        id,
        type: "function",
        name,
        argumentsJson: "{}",
        parsedArgs: {},
        parseError: null,
        rawArgsLength: 0,
      };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          id,
          type: "function",
          name,
          argumentsJson: trimmed,
          parsedArgs: /** @type {Record<string, any>} */ (parsed),
          parseError: null,
          rawArgsLength: trimmed.length,
        };
      }
      return {
        id,
        type: "function",
        name,
        argumentsJson: "{}",
        parsedArgs: null,
        parseError: "工具参数 JSON 顶层必须是对象",
        rawArgsLength: trimmed.length,
      };
    } catch {
      return {
        id,
        type: "function",
        name,
        argumentsJson: "{}",
        parsedArgs: null,
        parseError: "工具参数不是合法的 JSON 字符串",
        rawArgsLength: trimmed.length,
      };
    }
  }

  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    try {
      const serialized = JSON.stringify(rawArgs);
      return {
        id,
        type: "function",
        name,
        argumentsJson: serialized,
        parsedArgs: /** @type {Record<string, any>} */ (rawArgs),
        parseError: null,
        rawArgsLength: serialized.length,
      };
    } catch {
      return {
        id,
        type: "function",
        name,
        argumentsJson: "{}",
        parsedArgs: null,
        parseError: "工具参数对象无法序列化为 JSON",
        rawArgsLength: 0,
      };
    }
  }

  return {
    id,
    type: "function",
    name,
    argumentsJson: "{}",
    parsedArgs: null,
    parseError: "工具参数类型不受支持（需为 JSON 字符串或对象）",
    rawArgsLength: 0,
  };
}

/**
 * 将后台工具调用次数映射格式化为脱敏摘要数组（如 ["read_book_passage×1", "ncm_add_songs×1"]）
 * 仅含工具名与次数，严禁记录网页正文、日记正文或任何凭据。
 * @param {Map<string, number> | ReadonlyArray<string> | null | undefined} input
 * @returns {string[]}
 */
export function formatWakeToolCallSummary(input) {
  /** @type {string[]} */
  const out = [];
  if (input instanceof Map) {
    for (const [name, count] of input.entries()) {
      const safeName = String(name || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48);
      const n = Math.max(1, Math.trunc(Number(count) || 0));
      if (safeName) out.push(`${safeName}×${n}`);
    }
    return out.slice(0, 12);
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      const s = String(item || "").trim();
      if (WAKE_TOOL_SUMMARY_ENTRY_RE.test(s)) {
        out.push(s);
      }
    }
    return out.slice(0, 12);
  }
  return out;
}

/**
 * 为只读记忆库条目生成统一「旧事日期头」前缀（供后台唤醒与主聊自动召回共用）：
 * - 严格过滤 isSuperseded === true / isExpired === true；
 * - canExpressExactDate === true 且有有效事件日期 -> [旧事 · YYYY-MM-DD（· 推断） · 这是旧事，不是眼下的事]
 * - canExpressExactDate === false 或 timePrecision 为 unknown/year/approx 或仅有记录日 ->
 *   严禁冒充精确发生日，标注 [旧事记录 · YYYY-MM-DD 记下（具体发生日未精确）（· 推断） · 这是旧事，不是眼下的事]
 * - evidenceKind === "inferred" 一并标明「推断」。
 *
 * @param {Record<string, any> | null | undefined} record
 * @returns {string | null}
 */
export function formatMemoryOldStoryHeader(record) {
  if (!record || typeof record !== "object") return null;
  if (record.isSuperseded === true || record.isExpired === true) return null;

  const canExpressExactDate = record.canExpressExactDate;
  const timePrecision = String(record.timePrecision || "").trim().toLowerCase();
  const evidenceKind = String(record.evidenceKind || "").trim().toLowerCase();
  const inferredTag = evidenceKind === "inferred" ? " · 推断" : "";

  const eventDate = String(record.date || record.eventDate || "").trim();
  const recordedDate = String(record.recordedDate || "").trim();
  const hasEventDate =
    record.hasEventDate === true || (Boolean(eventDate) && !recordedDate);
  const impreciseTime =
    canExpressExactDate === false ||
    timePrecision === "unknown" ||
    timePrecision === "year" ||
    timePrecision === "approx";

  if (!impreciseTime && canExpressExactDate === true && eventDate) {
    return `[旧事 · ${eventDate}${inferredTag} · 这是旧事，不是眼下的事]`;
  }
  if (!impreciseTime && canExpressExactDate === undefined && hasEventDate && eventDate) {
    return `[旧事 · ${eventDate}${inferredTag} · 这是旧事，不是眼下的事]`;
  }

  const recDate = recordedDate || (canExpressExactDate !== false ? eventDate : "");
  if (recDate) {
    return `[旧事记录 · ${recDate} 记下（具体发生日未精确）${inferredTag} · 这是旧事，不是眼下的事]`;
  }
  return `[旧事记录 · 具体发生日未精确${inferredTag} · 这是旧事，不是眼下的事]`;
}

/**
 * 将只读记忆库条目格式化为带「旧事标识」的文本：
 * - 复用 formatMemoryOldStoryHeader() 保持主聊自动召回与后台唤醒严格同口径；
 * - maxChars 传入 Infinity 或 0 时保留完整正文（供主聊 Depth-2 按总预算裁剪），默认截断至 140 字。
 *
 * @param {Record<string, any> | null | undefined} record
 * @param {number} [maxChars]
 * @returns {string | null}
 */
export function formatMemoryOldStoryCue(record, maxChars = 140) {
  const header = formatMemoryOldStoryHeader(record);
  if (!header) return null;

  const rawText = String(record?.body || record?.snippet || record?.title || "");
  const content =
    maxChars === Infinity || maxChars === 0
      ? rawText.replace(/\s+/g, " ").trim()
      : sanitizeLogText(
          rawText,
          Math.max(40, Math.min(800, Math.trunc(Number(maxChars) || 140)))
        );
  if (!content) return null;
  return `${header} ${content}`;
}

/**
 * 将在读书签附近短原文格式化为轻引子文本（标注书名、章段与「仅作阅读背景」）
 * @param {{
 *   title?: string,
 *   chapterIndex?: number,
 *   chapterTitle?: string,
 *   paragraphIndex?: number,
 *   excerpt?: string
 * } | null | undefined} info
 * @returns {string | null}
 */
export function formatBookReadingCue(info) {
  if (!info || typeof info !== "object") return null;
  const title = sanitizeLogText(
    String(info.title || "")
      .trim()
      .replace(/^《+|》+$/g, ""),
    40
  );
  const rawExcerpt = String(info.excerpt || "").replace(/\s+/g, " ").trim();
  if (!title || !rawExcerpt) return null;
  const excerpt =
    rawExcerpt.length > 300 ? `${rawExcerpt.slice(0, 299)}…` : rawExcerpt;
  const chIdx = Number.isFinite(Number(info.chapterIndex))
    ? Math.max(0, Math.trunc(Number(info.chapterIndex)))
    : 0;
  const paraIdx = Number.isFinite(Number(info.paragraphIndex))
    ? Math.max(0, Math.trunc(Number(info.paragraphIndex)))
    : 0;
  const normalizeBookLabel = (/** @type {string} */ s) =>
    String(s || "")
      .replace(/[《》「」『』【】""''\s]+/g, "")
      .trim()
      .toLowerCase();
  const rawChapterTitle = sanitizeLogText(info.chapterTitle || "", 40);
  const normTitle = normalizeBookLabel(title);
  const normChapter = normalizeBookLabel(rawChapterTitle);
  let chapterLabel = "";
  if (rawChapterTitle && (!normTitle || normChapter !== normTitle)) {
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stripped = rawChapterTitle
      .replace(new RegExp(`^(?:《)?${escapedTitle}(?:》)?[\\s·—\\-:：/]+`, "i"), "")
      .trim();
    const candidate = stripped || rawChapterTitle;
    if (normalizeBookLabel(candidate) !== normTitle) {
      chapterLabel = candidate;
    }
  }
  return `[在读片段 · 《${title}》${chapterLabel}（第${chIdx + 1}章第${paraIdx + 1}段附近）· 仅作阅读背景] ${excerpt}`;
}

/**
 * 确定性可测的 auto 唤醒轻引子抽取器（默认留白率 0.38）：
 * - 命中留白时返回 { blank: true, cue: null }；
 * - 否则在「途径 A：只读记忆库旧事」与「途径 B：在读书签短原文」中抽取 1 条；
 * - 严格跳过 isSuperseded / isExpired 记忆并优先避开近期刚抽过的条目。
 *
 * @param {{
 *   memoryItems?: Array<Record<string, any>>,
 *   recentMemoryIds?: Set<string> | string[],
 *   bookExcerpt?: { title?: string, chapterIndex?: number, chapterTitle?: string, paragraphIndex?: number, excerpt?: string } | null,
 *   blankRate?: number,
 *   randomFn?: () => number
 * }} opts
 * @returns {{
 *   blank: boolean,
 *   cue: { kind: 'memory' | 'book', text: string, memoryId?: string, memoryItem?: Record<string, any> } | null
 * }}
 */
export function pickAutoWakeLightCue(opts = {}) {
  const rand = typeof opts.randomFn === "function" ? opts.randomFn : Math.random;
  const nextRand = () => {
    const r = Number(rand());
    return Number.isFinite(r) ? Math.max(0, Math.min(0.9999999999, r)) : Math.random();
  };
  const rawBlankRate = Number(opts.blankRate);
  const blankRate = Number.isFinite(rawBlankRate)
    ? Math.max(0, Math.min(1, rawBlankRate))
    : DEFAULT_AUTO_WAKE_CUE_BLANK_RATE;

  if (nextRand() < blankRate) {
    return { blank: true, cue: null };
  }

  const recentSet =
    opts.recentMemoryIds instanceof Set
      ? opts.recentMemoryIds
      : new Set(Array.isArray(opts.recentMemoryIds) ? opts.recentMemoryIds.map(String) : []);

  const validMemories = [];
  for (const item of Array.isArray(opts.memoryItems) ? opts.memoryItems : []) {
    const text = formatMemoryOldStoryCue(item);
    if (!text) continue;
    const key = String(item?.id || item?.title || item?.snippet || "").trim();
    validMemories.push({ item, key, text });
  }
  const freshMemories = validMemories.filter((m) => !m.key || !recentSet.has(m.key));
  const memoryPool = freshMemories.length > 0 ? freshMemories : validMemories;

  const bookText = formatBookReadingCue(opts.bookExcerpt);
  const hasMem = memoryPool.length > 0;
  const hasBook = Boolean(bookText);

  if (!hasMem && !hasBook) {
    return { blank: true, cue: null };
  }

  let pickKind = hasMem ? "memory" : "book";
  if (hasMem && hasBook) {
    pickKind = nextRand() < 0.65 ? "memory" : "book";
  }

  if (pickKind === "memory") {
    const idx = Math.floor(nextRand() * memoryPool.length);
    const chosen = memoryPool[idx];
    return {
      blank: false,
      cue: {
        kind: "memory",
        text: chosen.text,
        ...(chosen.key ? { memoryId: chosen.key } : {}),
        memoryItem: chosen.item,
      },
    };
  }

  return {
    blank: false,
    cue: {
      kind: "book",
      text: /** @type {string} */ (bookText),
    },
  };
}

/**
 * 解析并安全钳位冷却分钟区间 [min, max]：
 * - 支持 cooldownMinMinutes / cooldownMaxMinutes（默认 25~45）；
 * - 兼容旧配置仅配 cooldownMinutes 时平滑回退为固定值 [v, v]；
 * - 越界钳位到 [0, 120]，若 min > max 则安全交换归一。
 * @param {import('../types.mjs').WakeLoopConfig | Record<string, unknown> | null | undefined} cfg
 * @returns {{ min: number, max: number }}
 */
export function resolveCooldownRange(cfg = {}) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const clamp = (/** @type {unknown} */ v, /** @type {number} */ fallback) => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(MIN_COOLDOWN_MINUTES, Math.min(MAX_COOLDOWN_MINUTES, Math.round(n)));
  };

  const hasRange =
    c.cooldownMinMinutes !== undefined || c.cooldownMaxMinutes !== undefined;
  if (hasRange) {
    const fallbackLegacy =
      c.cooldownMinutes !== undefined ? clamp(c.cooldownMinutes, DEFAULT_COOLDOWN_MIN_MINUTES) : null;
    const rawMin = clamp(
      c.cooldownMinMinutes,
      fallbackLegacy !== null ? fallbackLegacy : DEFAULT_COOLDOWN_MIN_MINUTES
    );
    const rawMax = clamp(
      c.cooldownMaxMinutes,
      fallbackLegacy !== null ? fallbackLegacy : DEFAULT_COOLDOWN_MAX_MINUTES
    );
    return {
      min: Math.min(rawMin, rawMax),
      max: Math.max(rawMin, rawMax),
    };
  }

  if (c.cooldownMinutes !== undefined && c.cooldownMinutes !== null && c.cooldownMinutes !== "") {
    const fixed = clamp(c.cooldownMinutes, DEFAULT_COOLDOWN_MIN_MINUTES);
    return { min: fixed, max: fixed };
  }

  return {
    min: DEFAULT_COOLDOWN_MIN_MINUTES,
    max: DEFAULT_COOLDOWN_MAX_MINUTES,
  };
}

/**
 * 从冷却区间 [min, max] 单次随机抽取整数分钟
 * @param {import('../types.mjs').WakeLoopConfig | Record<string, unknown> | null | undefined} cfg
 * @param {() => number} [randomFn]
 * @returns {number}
 */
export function sampleCooldownMinutes(cfg = {}, randomFn = Math.random) {
  const { min, max } = resolveCooldownRange(cfg);
  if (min >= max) return min;
  const rawRand = typeof randomFn === "function" ? Number(randomFn()) : Math.random();
  const safeRand = Number.isFinite(rawRand)
    ? Math.max(0, Math.min(0.9999999999, rawRand))
    : Math.random();
  return min + Math.floor(safeRand * (max - min + 1));
}

/**
 * 解析并校验后台自唤醒推理温度（默认 0.7，合法范围 0~1.5，越界或非法回落默认）
 * @param {unknown} raw
 * @returns {number}
 */
export function resolveWakeTemperature(raw) {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_WAKE_LOOP_TEMPERATURE;
  }
  const num = Number(raw);
  if (
    !Number.isFinite(num) ||
    num < MIN_WAKE_LOOP_TEMPERATURE ||
    num > MAX_WAKE_LOOP_TEMPERATURE
  ) {
    return DEFAULT_WAKE_LOOP_TEMPERATURE;
  }
  return num;
}

/**
 * 清理模型原始 action 标识（仅保留安全短枚举字符，严防正文误填入 action 字段导致隐私泄露）
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeWakeActionToken(raw) {
  const cleaned = sanitizeLogText(String(raw ?? "").trim().toUpperCase(), 32);
  if (!cleaned) return "";
  if (/^[A-Z0-9_-]{1,32}$/.test(cleaned)) return cleaned;
  return "NON_ENUM";
}

/**
 * 极薄专属控制口：供主聊查询作息/最近流水与脱敏错误、预约或取消单槽位自主唤醒（仅几行 JSON Schema）
 * @type {import('../types.mjs').LlmToolDefinition}
 */
export const MY_WAKE_SCHEDULE_TOOL_DEFINITION = Object.freeze({
  type: "function",
  function: {
    name: "my_wake_schedule",
    description:
      "查看作息与最近唤醒流水/错误、设置或取消自己下一次主动醒来的时间（硬上限 1 条；普通排期可自动替换，若已有 important 排期须先征得对方同意并传 replaceImportant: true 或先 cancel）。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["status", "history", "set", "cancel"],
          description:
            "status=查看作息与最近流水；history=查看最近唤醒流水与脱敏错误；set=定一次醒来；cancel=取消自排",
        },
        minutesFromNow: {
          type: "number",
          description: "多少分钟后醒来（1~1440，与 atIso 二选一）",
        },
        atIso: {
          type: "string",
          description: "目标 ISO 时间（1 分钟~24 小时内，与 minutesFromNow 二选一）",
        },
        note: {
          type: "string",
          description: "可选的一句简短自留便签（醒来时能看见；请把醒来具体要干什么、想说什么写清）",
        },
        priority: {
          type: "string",
          enum: ["normal", "important"],
          description: "优先级：normal=普通（默认），important=重要（防被临时提醒覆盖）",
        },
        replaceImportant: {
          type: "boolean",
          description: "当前已有 important 排期时，须显式传 true 才允许覆盖",
        },
      },
      required: ["action"],
    },
  },
});

/**
 * 将内部 last_action 枚举映射为对外简短人话结果枚举
 * @param {string | undefined | null} action
 * @returns {'silent' | 'note' | 'spoken' | 'chat_collision_skip' | 'cooldown_skip' | 'quiet_skip' | 'unread_skip' | 'yield_important' | 'blocked_wording' | 'blocked_empty' | 'delivery_failed' | 'no_callback' | 'parse_error' | 'error' | ''}
 */
export function mapActionToWakeOutcome(action) {
  const raw = String(action || "").trim().toUpperCase();
  if (!raw) return "";
  if (raw === "SILENT") return "silent";
  if (raw === "LEAVE_NOTE" || raw === "NOTE") return "note";
  if (raw === "SPEAK" || raw === "SPOKEN") return "spoken";
  if (raw === "SKIP_CHAT_COLLISION" || raw === "CHAT_COLLISION_SKIP") {
    return "chat_collision_skip";
  }
  if (raw === "SKIP_COOLDOWN" || raw === "COOLDOWN_SKIP") return "cooldown_skip";
  if (raw === "SKIP_QUIET_HOURS" || raw === "SKIP_SLEEP_LOCK" || raw === "QUIET_SKIP") {
    return "quiet_skip";
  }
  if (raw === "SKIP_UNREAD_LOCK" || raw === "UNREAD_SKIP") return "unread_skip";
  if (raw === "SKIP_YIELD_IMPORTANT" || raw === "YIELD_IMPORTANT") return "yield_important";
  if (raw === "BLOCKED_WORDING") return "blocked_wording";
  if (raw === "BLOCKED_EMPTY") return "blocked_empty";
  if (
    raw === "DELIVERY_FAILED" ||
    raw === "PROACTIVE_DELIVERY_FAILED" ||
    raw === "PROACTIVE_NO_CHANNEL"
  ) {
    return "delivery_failed";
  }
  if (raw === "NO_CALLBACK") return "no_callback";
  if (raw === "PARSE_ERROR") return "parse_error";
  if (raw === "ERROR") return "error";
  return "";
}

/**
 * 清理唤醒原因说明（仅保留极短一句人话，严禁包含堆栈帧、密钥、Token 或 Cookie）
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeWakeReason(raw) {
  return sanitizeLogText(raw, 100);
}

/**
 * 脱敏单通道投递原因（剥离飞书 chat_id/open_id 等标识与密钥）
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeDeliveryReason(raw) {
  const s = sanitizeLogText(raw, 80);
  if (!s) return "";
  return s.replace(/\b(?:oc|ou|on|om)_[A-Za-z0-9]{6,}\b/g, "[chat_id]");
}

/**
 * 规范化分端主动投递回执（仅保留 webchat / feishu 的 status 与脱敏 reason，严禁落盘正文/密钥/完整 chatId）
 * @param {unknown} raw
 * @returns {import('../types.mjs').ProactiveDeliveryChannels | null}
 */
export function normalizeWakeDelivery(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, any>} */ (raw);
  const candidate =
    src.channels && typeof src.channels === "object" && !Array.isArray(src.channels)
      ? src.channels
      : src;
  /** @type {import('../types.mjs').ProactiveDeliveryChannels} */
  const out = {};
  for (const key of /** @type {const} */ (["webchat", "feishu"])) {
    const entry = candidate[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const st = String(entry.status || "").trim().toLowerCase();
    if (st !== "sent" && st !== "skipped" && st !== "failed") continue;
    const reason = sanitizeDeliveryReason(entry.reason || "");
    out[key] = {
      status: /** @type {'sent'|'skipped'|'failed'} */ (st),
      ...(reason ? { reason } : {}),
    };
  }
  return out.webchat || out.feishu ? out : null;
}

/**
 * 将投递原因枚举映射为简洁中文说明
 * @param {string | undefined | null} reason
 * @returns {string}
 */
export function translateDeliveryReasonZh(reason) {
  const clean = sanitizeDeliveryReason(reason || "");
  if (!clean) return "";
  const map = {
    no_last_chat_id: "无 lastChatId",
    channel_not_ready: "通道未就绪",
    channel_disabled: "通道未启用",
    empty_or_silent: "内容为空",
    broadcast_skipped: "广播未送达",
    ok: "已送达",
  };
  return map[clean] || clean;
}

/**
 * 提取分端投递中的跳过/失败明细（用于账本 reason、抽屉「上次结果」与自省状态）
 * @param {import('../types.mjs').ProactiveDeliveryChannels | null | undefined} delivery
 * @param {{ includeDisabled?: boolean }} [opts]
 * @returns {string}
 */
export function formatWakeDeliveryIssuesZh(delivery, opts = {}) {
  const norm = normalizeWakeDelivery(delivery);
  if (!norm) return "";
  const includeDisabled = Boolean(opts.includeDisabled);
  /** @type {string[]} */
  const parts = [];
  const entries = [
    ["webchat", "WebChat", norm.webchat],
    ["feishu", "飞书", norm.feishu],
  ];
  for (const [, label, item] of entries) {
    if (!item || item.status === "sent") continue;
    if (!includeDisabled && item.status === "skipped" && item.reason === "channel_disabled") {
      continue;
    }
    const statusLabel = item.status === "failed" ? "失败" : "跳过";
    const reasonLabel = translateDeliveryReasonZh(item.reason);
    parts.push(reasonLabel ? `${label}${statusLabel}：${reasonLabel}` : `${label}${statusLabel}`);
  }
  return parts.join("；");
}

/**
 * 格式化分端主动投递简明摘要（有跳过/失败时如实透出，严禁掩盖）
 * @param {import('../types.mjs').ProactiveDeliveryChannels | null | undefined} delivery
 * @returns {string}
 */
export function formatWakeDeliverySummaryZh(delivery) {
  const norm = normalizeWakeDelivery(delivery);
  if (!norm) return "";
  const anySent = norm.webchat?.status === "sent" || norm.feishu?.status === "sent";
  const issues = formatWakeDeliveryIssuesZh(norm, { includeDisabled: !anySent });
  if (issues) return issues;
  if (norm.webchat?.status === "sent" && norm.feishu?.status === "sent") {
    return "双端已送达";
  }
  if (norm.webchat?.status === "sent") return "WebChat 已送达";
  if (norm.feishu?.status === "sent") return "飞书已送达";
  return "";
}

/**
 * 执行双端主动消息投递（WebChat + 飞书），严禁静默跳过或吞错：
 * - 返回脱敏分端结果 { delivered, channels: { webchat, feishu } }；
 * - 任意通道出现 skipped 或 failed 时均输出清晰脱敏 info/warn 日志（不含正文、密钥或完整 chatId）。
 *
 * @param {{
 *   action: import('../types.mjs').OutboundAction,
 *   webchatChannel?: { broadcastProactive: (action: import('../types.mjs').OutboundAction) => Promise<boolean> } | null,
 *   feishuChannel?: { getLastChatId: () => string, send: (chatId: string, action: import('../types.mjs').OutboundAction) => Promise<void> } | null,
 *   webchatEnabled?: boolean,
 *   feishuEnabled?: boolean,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 * @returns {Promise<import('../types.mjs').ProactiveDeliveryReport>}
 */
export async function deliverProactiveToChannels(opts) {
  const logger = opts.logger ?? console;
  const webchatEnabled =
    opts.webchatEnabled !== undefined ? Boolean(opts.webchatEnabled) : Boolean(opts.webchatChannel);
  const feishuEnabled =
    opts.feishuEnabled !== undefined ? Boolean(opts.feishuEnabled) : Boolean(opts.feishuChannel);

  /** @type {import('../types.mjs').ProactiveDeliveryChannels} */
  const channels = {};

  if (opts.webchatChannel) {
    try {
      const ok = await opts.webchatChannel.broadcastProactive(opts.action);
      if (ok) {
        channels.webchat = { status: "sent", reason: "ok" };
      } else {
        channels.webchat = { status: "skipped", reason: "empty_or_silent" };
        logger.warn(
          formatStructuredLog("wake-loop/proactive-delivery", {
            channel: "webchat",
            status: "skipped",
            reason: "empty_or_silent",
          })
        );
      }
    } catch (err) {
      const reason = sanitizeDeliveryReason(err instanceof Error ? err.message : String(err)) || "send_error";
      channels.webchat = { status: "failed", reason };
      logger.warn(
        formatStructuredLog("wake-loop/proactive-delivery", {
          channel: "webchat",
          status: "failed",
          reason,
        })
      );
    }
  } else if (webchatEnabled) {
    channels.webchat = { status: "skipped", reason: "channel_not_ready" };
    logger.warn(
      formatStructuredLog("wake-loop/proactive-delivery", {
        channel: "webchat",
        status: "skipped",
        reason: "channel_not_ready",
      })
    );
  } else {
    channels.webchat = { status: "skipped", reason: "channel_disabled" };
    logger.info(
      formatStructuredLog("wake-loop/proactive-delivery", {
        channel: "webchat",
        status: "skipped",
        reason: "channel_disabled",
      })
    );
  }

  if (opts.feishuChannel) {
    const chatId = String(opts.feishuChannel.getLastChatId?.() || "").trim();
    if (!chatId) {
      channels.feishu = { status: "skipped", reason: "no_last_chat_id" };
      logger.warn(
        formatStructuredLog("wake-loop/proactive-delivery", {
          channel: "feishu",
          status: "skipped",
          reason: "no_last_chat_id",
        })
      );
    } else {
      try {
        await opts.feishuChannel.send(chatId, opts.action);
        channels.feishu = { status: "sent", reason: "ok" };
      } catch (err) {
        const reason =
          sanitizeDeliveryReason(err instanceof Error ? err.message : String(err)) || "send_error";
        channels.feishu = { status: "failed", reason };
        logger.warn(
          formatStructuredLog("wake-loop/proactive-delivery", {
            channel: "feishu",
            status: "failed",
            reason,
          })
        );
      }
    }
  } else if (feishuEnabled) {
    channels.feishu = { status: "skipped", reason: "channel_not_ready" };
    logger.warn(
      formatStructuredLog("wake-loop/proactive-delivery", {
        channel: "feishu",
        status: "skipped",
        reason: "channel_not_ready",
      })
    );
  } else {
    channels.feishu = { status: "skipped", reason: "channel_disabled" };
    logger.info(
      formatStructuredLog("wake-loop/proactive-delivery", {
        channel: "feishu",
        status: "skipped",
        reason: "channel_disabled",
      })
    );
  }

  const delivered =
    channels.webchat?.status === "sent" || channels.feishu?.status === "sent";
  return { delivered, channels };
}

/**
 * 格式化时间戳为目标时区 HH:mm（默认 Asia/Shanghai，供简洁展示）
 * @param {number | undefined | null} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatWakeClock(ts, timeZone = DEFAULT_WAKE_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/** 主动消息严禁提及“链子/定时/唤醒”或预告下次什么时候醒的红线正则 */
const FORBIDDEN_PROACTIVE_WORDING_RE =
  /(?:链子|定时(?:器|任务|提醒|发|醒)?|自?唤醒|下次(?:什么时候|几点|多久|再)?醒|过(?:一会|一会儿|多久|几[十分]钟|几个小时|会儿)(?:再)?醒|闹钟(?:响|叫|醒)|轮询|调度器)/i;

/**
 * 校验主动消息是否触犯话术红线（严禁提及“链子/定时/唤醒”或预告下次什么时候醒）
 * @param {string} text
 * @returns {boolean}
 */
export function containsForbiddenProactiveWording(text) {
  const clean = String(text || "").trim();
  if (!clean) return false;
  return FORBIDDEN_PROACTIVE_WORDING_RE.test(clean);
}

/**
 * 校验此刻（presence）活动是否属于严禁写入的敷衍空话（如「在发呆」）
 * @param {string} activity
 * @returns {boolean}
 */
export function isForbiddenPresenceActivity(activity) {
  return isForbiddenPresenceText(activity);
}

/** 识别用户明确表达“睡了、困了、晚安”等睡意信号（排除“没睡/不困/睡醒”等否定表达与转述句） */
const SLEEP_SIGNAL_POSITIVE_RE =
  /(?:晚安|先睡[了啦]?|去睡[了啦]?|我睡[了啦]?|要睡[了啦]?|准备睡[了啦]?|睡啦|睡了哈|睡咯|去睡觉|准备睡觉|先睡觉|好困|太困了|困死了|困得不行|困到睁不开|睁不开眼|扛不住.*睡|熬不住了|躺下睡|关灯睡|good\s*night|goodnight)/i;
const SLEEP_SIGNAL_NEGATION_RE =
  /(?:没睡[着好觉]|睡不着|睡醒|醒了|还不困|不困|一点都不困|还没睡|别睡|不要睡|没法睡|刚睡醒|昨晚.*睡)/i;
const SLEEP_SIGNAL_REPORTED_RE =
  /(?:(?:朋友|同事|别人|人家|他|她|妈|爸|老师|老板|室友|同学|对象|老公|老婆|闺蜜|哥们|群里|有人|对方).{0,10}(?:跟|对|向|和|说|发|讲|喊|叫|回).{0,10}(?:晚安|困|睡|good\s*night)|(?:听说|据说|看到|转发|引用).{0,12}(?:晚安|困|睡)|(?:说|发|讲|喊|回)了?一句?[“"「『]?.*(?:晚安|好困|睡了))/i;

/**
 * 判断时间戳是否处于晚间动态睡眠锁生效时段（默认 20:00 ~ 次日 04:00，按明确时区判定，默认 Asia/Shanghai）
 * @param {number} nowMs
 * @param {number} [eveningStartHour]
 * @param {number} [morningEndHour]
 * @param {string} [timeZone]
 * @returns {boolean}
 */
export function isSleepLockTimeWindow(
  nowMs,
  eveningStartHour = 20,
  morningEndHour = 4,
  timeZone = DEFAULT_WAKE_TIMEZONE
) {
  const p = getDatePartsInTimeZone(nowMs, timeZone);
  if (!p) return false;
  const hour = p.hour;
  if (eveningStartHour > morningEndHour) {
    return hour >= eveningStartHour || hour < morningEndHour;
  }
  return hour >= eveningStartHour && hour < morningEndHour;
}

/**
 * 判断用户输入是否包含明确的“睡了、困了、晚安”等睡意信号（用于触发动态睡眠锁）
 * - 传入 nowMs 时严格限制仅在晚间时段（默认 20:00 ~ 次日 04:00）生效，防止白天误锁 22 小时；
 * - 按分句判定，过滤转述句（如“朋友跟我说晚安了”）与否定表达（如“我没睡着/还不困”），
 *   同时确保“我没睡着，晚安”这类前后分句混合表达能正确识别后半句的明确晚安信号。
 * @param {string} text
 * @param {{ nowMs?: number, eveningStartHour?: number, morningEndHour?: number, timeZone?: string }} [opts]
 * @returns {boolean}
 */
export function detectSleepSignal(text, opts = {}) {
  const clean = String(text || "").trim();
  if (!clean) return false;

  if (typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs)) {
    const startH = opts.eveningStartHour ?? 20;
    const endH = opts.morningEndHour ?? 4;
    if (!isSleepLockTimeWindow(opts.nowMs, startH, endH, opts.timeZone)) {
      return false;
    }
  }

  // 按标点/换行切分分句，逐句过滤转述与否定表达
  const clauses = clean
    .split(/[，。,.!?！？；;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const clause of clauses) {
    if (SLEEP_SIGNAL_REPORTED_RE.test(clause)) continue;
    if (SLEEP_SIGNAL_NEGATION_RE.test(clause)) continue;
    if (SLEEP_SIGNAL_POSITIVE_RE.test(clause)) {
      return true;
    }
  }
  return false;
}

/**
 * 计算动态睡眠锁解除时间（下一个早晨的 quietEndHour:quietWakeMinute，按明确时区判定，默认 Asia/Shanghai）
 * 例如：21:30 说晚安 -> 次日 08:30；02:00 说困了 -> 当天 08:30。
 * @param {number} nowMs
 * @param {number} [quietEndHour]
 * @param {number} [quietWakeMinute]
 * @param {string} [timeZone]
 * @returns {number}
 */
export function computeSleepLockUntil(
  nowMs,
  quietEndHour = 8,
  quietWakeMinute = 0,
  timeZone = DEFAULT_WAKE_TIMEZONE
) {
  return computeNextWallClockInTimeZone(nowMs, quietEndHour, quietWakeMinute, timeZone);
}

/**
 * 将下次唤醒间隔强制限制在 [minMinutes, maxMinutes]（默认 [15, 240] 分钟）
 * @param {number} minutes
 * @param {number} [minMinutes]
 * @param {number} [maxMinutes]
 * @returns {number}
 */
export function clampWakeMinutes(
  minutes,
  minMinutes = DEFAULT_WAKE_MIN_INTERVAL_MINUTES,
  maxMinutes = DEFAULT_WAKE_MAX_INTERVAL_MINUTES
) {
  const num = Number(minutes);
  if (!Number.isFinite(num)) return Math.max(minMinutes, Math.min(maxMinutes, 60));
  return Math.max(minMinutes, Math.min(maxMinutes, Math.round(num)));
}

/**
 * 格式化目标时区日期键 YYYY-MM-DD（默认 Asia/Shanghai，用于每日主动上限跨天自动重置）
 * @param {number} nowMs
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatLocalDateKey(nowMs, timeZone = DEFAULT_WAKE_TIMEZONE) {
  const p = getDatePartsInTimeZone(nowMs, timeZone);
  if (!p) return "";
  const m = String(p.month).padStart(2, "0");
  const day = String(p.day).padStart(2, "0");
  return `${p.year}-${m}-${day}`;
}

/**
 * 判断当前是否处于夜间静默期（默认 00:00 ~ 08:00，按明确时区判定，默认 Asia/Shanghai；同时正确处理同日区间如 0..8 与跨午夜区间如 23..8 / 22..8）
 * @param {number} nowMs
 * @param {number} [quietStartHour]
 * @param {number} [quietEndHour]
 * @param {number} [quietWakeMinute]
 * @param {string} [timeZone]
 * @returns {boolean}
 */
export function isQuietHours(
  nowMs,
  quietStartHour = DEFAULT_QUIET_START_HOUR,
  quietEndHour = DEFAULT_QUIET_END_HOUR,
  quietWakeMinute = 0,
  timeZone = DEFAULT_WAKE_TIMEZONE
) {
  const p = getDatePartsInTimeZone(nowMs, timeZone);
  if (!p) return false;
  const nowMin = p.hour * 60 + p.minute;
  const startH = Math.max(0, Math.min(23, Math.trunc(Number(quietStartHour) || 0)));
  const endH = Math.max(0, Math.min(23, Math.trunc(Number(quietEndHour) || 0)));
  const endM = Math.max(0, Math.min(59, Math.trunc(Number(quietWakeMinute) || 0)));
  const startMin = startH * 60;
  const endMin = endH * 60 + endM;
  if (startMin === endMin) return false;
  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  return nowMin >= startMin || nowMin < endMin;
}

/**
 * 计算夜间静默期推迟后的下一个早晨唤醒时间戳（默认 08:00，按明确时区判定，默认 Asia/Shanghai；同时兼容 0..8 同日区间与 23..8 跨午夜区间）
 * @param {number} nowMs
 * @param {number} [_quietStartHour]
 * @param {number} [quietEndHour]
 * @param {number} [quietWakeMinute]
 * @param {string} [timeZone]
 * @returns {number}
 */
export function computeNextMorningWakeAt(
  nowMs,
  _quietStartHour = DEFAULT_QUIET_START_HOUR,
  quietEndHour = DEFAULT_QUIET_END_HOUR,
  quietWakeMinute = 0,
  timeZone = DEFAULT_WAKE_TIMEZONE
) {
  return computeNextWallClockInTimeZone(nowMs, quietEndHour, quietWakeMinute, timeZone);
}

/**
 * 截断后台工具返回正文，防止单次读书/网页/归档把后台上下文撑爆
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateWakeToolText(text, maxChars) {
  const s = String(text || "").trim();
  const limit = Math.max(200, Math.trunc(Number(maxChars) || MAX_WAKE_TOOL_OUTPUT_CHARS));
  if (s.length <= limit) return s;
  return `${s.slice(0, limit - 24)}\n...[已按后台单步上限截断]`;
}

/**
 * 构造后台唤醒专属的 5 类受控工具定义（读书 / 只读上网 / 歌单 / 私密区 / 记忆与旧档）
 * 严格复用已有模块，不暴露任何不可逆写/删/公开发帖/Shell 工具，也绝不进入主聊。
 *
 * @param {{
 *   bookLibrary?: import('../core/book-library.mjs').BookLibrary | null,
 *   cdpBrowser?: import('../butler/cdp-browser.mjs').CdpBrowserClient | null,
 *   ncmClient?: import('../butler/ncm-client.mjs').NcmPlaylistClient | null,
 *   privateWorkspace?: import('../core/private-workspace.mjs').PrivateWorkspace | null,
 *   memoryClient?: import('../core/memory-client.mjs').ReadOnlyMemoryClient | null,
 *   mcpBus?: import('../butler/mcp-bus.mjs').LightweightMcpBus | null
 * }} deps
 * @returns {import('../types.mjs').LlmToolDefinition[]}
 */
export function buildWakeBackgroundTools(deps = {}) {
  const bookLibrary = deps.bookLibrary ?? deps.mcpBus?.bookLibrary ?? null;
  const cdpBrowser = deps.cdpBrowser ?? deps.mcpBus?.cdpBrowser ?? null;
  const ncmClient = deps.ncmClient ?? deps.mcpBus?.ncmClient ?? null;
  const privateWorkspace = deps.privateWorkspace ?? deps.mcpBus?.privateWorkspace ?? null;
  const memoryClient = deps.memoryClient ?? deps.mcpBus?.memoryClient ?? null;
  const mcpBus = deps.mcpBus ?? null;

  /** @type {import('../types.mjs').LlmToolDefinition[]} */
  const tools = [];

  // ① 真读书
  if (bookLibrary) {
    tools.push(
      {
        type: "function",
        function: {
          name: "list_books",
          description: "查看本地书库里的书和当前章段书签进度。",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "list_book_chapters",
          description: "查看指定书籍的章节目录和当前书签位置。",
          parameters: {
            type: "object",
            properties: {
              book: { type: "string", description: "可选，书名或书籍 ID（留空看最近一本）" },
              limit: { type: "number", description: "可选，返回章数上限（默认 40）" },
              offset: { type: "number", description: "可选，起始章偏移（默认 0）" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_book_passage",
          description:
            "从书签往下读几段原文（或跳章读），可按需推进书签。单次返回字数受控。",
          parameters: {
            type: "object",
            properties: {
              book: { type: "string", description: "可选，书名或书籍 ID（留空续读最近一本）" },
              paragraphs: { type: "number", description: "可选，读取段落数（默认 2，最多 4）" },
              advanceBookmark: {
                type: "boolean",
                description: "可选，是否推进书签（默认 true）",
              },
              chapterIndex: { type: "number", description: "可选，0 起章号跳转" },
              paragraphIndex: { type: "number", description: "可选，0 起段号" },
              chapterTitle: { type: "string", description: "可选，按章节标题子串跳转" },
              resetBookmark: { type: "boolean", description: "可选，重置回开头" },
            },
          },
        },
      }
    );
  }

  // ② 真上网（严格只读 CDP 浏览器 + SSRF 拦截）
  if (cdpBrowser && typeof cdpBrowser.isEnabled === "function" && cdpBrowser.isEnabled()) {
    tools.push(
      {
        type: "function",
        function: {
          name: "browser_status",
          description: "只读查看浏览器连通状态和已打开标签页。",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "browser_open",
          description: "只读打开公开 http/https 网页（禁止访问内网或非 HTTP 协议）。",
          parameters: {
            type: "object",
            properties: {
              url: { type: "string", description: "公开 http:// 或 https:// 网址" },
              newTab: { type: "boolean", description: "可选，是否新开标签页" },
              tabId: { type: "string", description: "可选，指定标签页 ID" },
            },
            required: ["url"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "browser_snapshot",
          description: "只读提取当前网页主文本与可见链接（仅浏览，不点击、不填表、不发帖）。",
          parameters: {
            type: "object",
            properties: {
              tabId: { type: "string", description: "可选，指定标签页 ID" },
              maxChars: { type: "number", description: "可选，最大返回字数（上限 3200）" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "browser_navigate",
          description: "只读滚动或切换标签（scroll/back/forward/reload/switch_tab/close_tab）。",
          parameters: {
            type: "object",
            properties: {
              action: {
                type: "string",
                enum: ["scroll", "back", "forward", "reload", "switch_tab", "close_tab"],
              },
              direction: {
                type: "string",
                enum: ["up", "down", "top", "bottom"],
              },
              tabId: { type: "string" },
            },
            required: ["action"],
          },
        },
      }
    );
  }

  // ③ 真管共享歌单（硬锁单歌单、只增不删、走历史去重）
  if (ncmClient && typeof ncmClient.isEnabled === "function" && ncmClient.isEnabled()) {
    tools.push(
      {
        type: "function",
        function: {
          name: "ncm_get_playlist",
          description: "只读查看配置好的共享歌单当前曲目列表。",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "ncm_search_songs",
          description: "按歌名、歌手或关键词搜索网易云单曲。",
          parameters: {
            type: "object",
            properties: {
              keywords: { type: "string", description: "搜索关键词" },
              limit: { type: "number", description: "可选，返回条数（默认 8，上限 20）" },
              offset: { type: "number", description: "可选，分页偏移" },
            },
            required: ["keywords"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "ncm_add_songs",
          description: "往配置好的共享歌单追加歌曲（只增不删，自动按歌单和历史记录去重）。",
          parameters: {
            type: "object",
            properties: {
              songs: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    name: { type: "string" },
                    artists: { type: "array", items: { type: "string" } },
                  },
                  required: ["id"],
                },
              },
              songIds: {
                type: "array",
                items: { type: "string" },
              },
            },
          },
        },
      }
    );
  }

  // ④ 真写私密区（严格白名单路径，遵守 sharedWorkspaceReadOnly 只读锁）
  if (
    privateWorkspace &&
    typeof privateWorkspace.getProtectedDirs === "function" &&
    privateWorkspace.getProtectedDirs().length > 0
  ) {
    tools.push(
      {
        type: "function",
        function: {
          name: "list_private_workspace",
          description: "列出私密工作区（本子/剪贴本/日记）内的文件名清单。",
          parameters: {
            type: "object",
            properties: {
              section: {
                type: "string",
                enum: ["all", "notebook", "scrapbook", "diary"],
              },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_private_note",
          description: "读取私密工作区内的某个本子、剪贴本或日记文件（仅限白名单相对路径）。",
          parameters: {
            type: "object",
            properties: {
              relPath: { type: "string", description: "私密工作区内的相对路径" },
            },
            required: ["relPath"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "append_private_note",
          description:
            "向自己的本子（notebook）、剪贴本（scrapbook）或当月日记（diary）末尾追加记录（只追加不覆盖不删）。",
          parameters: {
            type: "object",
            properties: {
              target: {
                type: "string",
                enum: ["notebook", "scrapbook", "diary"],
                description: "写入目标：notebook / scrapbook / diary",
              },
              content: { type: "string", description: "要追加的文字" },
            },
            required: ["target", "content"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "update_presence_status",
          description: "更新「presence.json」里自己此刻正在做的事（不写空话）。",
          parameters: {
            type: "object",
            properties: {
              activity: { type: "string", description: "此刻具体在做的事" },
              note: { type: "string", description: "可选，简短补充" },
            },
            required: ["activity"],
          },
        },
      }
    );
  }

  // ⑤ 真查记忆与旧档（严格只读；记忆强标旧事日期头；归档硬排 cleared-backups）
  if (memoryClient) {
    tools.push(
      {
        type: "function",
        function: {
          name: "memory_recall",
          description:
            "只读按关键词查阅长期记忆库里的旧事（返回结果附旧事日期头，仅供回想，严禁写入）。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "想查的关键词" },
              limit: { type: "number", description: "可选，返回条数（默认 4，上限 8）" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "memory_list",
          description: "只读浏览长期记忆库的条目目录清单（含日期头与标题摘要）。",
          parameters: {
            type: "object",
            properties: {
              limit: { type: "number", description: "可选，返回条数（默认 100，上限 100）" },
              offset: { type: "number", description: "可选，分页偏移" },
            },
          },
        },
      }
    );
  }

  if (mcpBus && typeof mcpBus.getAllowedReadDirs === "function" && mcpBus.getAllowedReadDirs().length > 0) {
    tools.push(
      {
        type: "function",
        function: {
          name: "search_archives",
          description: "只读检索旧对话归档原文（按字面关键词，支持 dateFrom / dateTo）。",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "字面关键词" },
              subDir: { type: "string", description: "可选，归档子目录" },
              dateFrom: { type: "string", description: "可选，起始日期 YYYY-MM 或 YYYY-MM-DD" },
              dateTo: { type: "string", description: "可选，结束日期 YYYY-MM 或 YYYY-MM-DD" },
              limit: { type: "number", description: "可选，命中条数上限（默认 10，上限 20）" },
            },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_archive_range",
          description: "只读按行号或会话 ID 展开某份旧归档的片段。",
          parameters: {
            type: "object",
            properties: {
              path: { type: "string", description: "归档文件路径" },
              startLine: { type: "number", description: "起始行号（1起）" },
              maxLines: { type: "number", description: "最多读取行数（默认 50，上限 100）" },
              sessionId: { type: "string", description: "可选，按会话 ID 定位" },
              offset: { type: "number", description: "可选，行偏移" },
            },
          },
        },
      }
    );
  }

  return tools;
}

/**
 * 构造后台自唤醒推理上下文（v0.3.0）：
 * - system 静态前缀直接使用完整 persona-core.md（与主聊共用前缀缓存，不再扣“无状态决策器”帽子）；
 * - user 消息以自然语境提供：当前北京时间与星期、近期带时间戳主聊纯对话、生活态势、私密区文件清单、
 *   以及北京时间 22:00–23:50 未说晚安时的中性睡前晚安选择权；
 * - 移除机械洗牌与强塞盲盒 lightCue，保留 SILENT / LEAVE_NOTE / SPEAK 结构化收口。
 *
 * @param {{
 *   now: number,
 *   wakeSource: 'self' | 'auto',
 *   personaCoreText?: string,
 *   selfWakeNote?: string,
 *   presenceActivity?: string,
 *   presenceDetail?: string,
 *   presenceUpdatedAt?: number,
 *   previousActivity?: string,
 *   lastUserMsgAt?: number,
 *   lastWakeAt?: number,
 *   lastAssistantMsgAt?: number,
 *   lastProactiveUnread?: boolean,
 *   consecutiveSilentCount?: number,
 *   recentChatLines?: string[],
 *   openLoops?: string[],
 *   recentFragments?: string[],
 *   readingBooks?: Array<{ title: string, chapterIndex: number, paragraphIndex: number }>,
 *   privateWorkspaceFiles?: Array<{ relPath: string, mtimeMs?: number }>,
 *   proactiveRemainingToday?: number,
 *   bedtimeChoiceHint?: boolean,
 *   availableToolNames?: string[],
 *   timeZone?: string
 * }} params
 * @returns {import('../types.mjs').PromptMessage[]}
 */
export function buildWakePromptContext(params) {
  const wakeSource = params.wakeSource === "self" ? "self" : "auto";
  const tz = String(params.timeZone || "").trim() || DEFAULT_WAKE_TIMEZONE;
  const isBeijingTz = isFixedUtcPlus8TimeZone(tz);
  const selfWakeNote = String(params.selfWakeNote || "").trim();
  const presenceActivity = String(params.presenceActivity || "").trim();
  const presenceDetail = String(params.presenceDetail || "").trim();
  const presenceUpdatedAtText = formatShortDateClock(params.presenceUpdatedAt, tz);
  const previousActivity = String(params.previousActivity || "").trim();
  const personaCore = String(params.personaCoreText || "").trim();

  const zonedNowText = formatDateTimeTextInTimeZone(params.now, tz);
  const clockHint = formatWakeContextClockHint({
    nowMs: params.now,
    lastUserMsgAt: params.lastUserMsgAt,
    lastWakeAt: params.lastWakeAt,
    timeZone: tz,
  });

  const lastAsstAt = Number(params.lastAssistantMsgAt || 0);
  const sinceLastAssistantMsg =
    Number.isFinite(lastAsstAt) && lastAsstAt > 0 && params.now >= lastAsstAt
      ? formatDurationZh(params.now - lastAsstAt)
      : "尚无开口记录";
  const remainingToday = Math.max(0, Math.trunc(Number(params.proactiveRemainingToday ?? 0)));
  const lastUnread = Boolean(params.lastProactiveUnread);

  const presenceBase = presenceActivity
    ? presenceDetail
      ? `${presenceActivity}（${presenceDetail}）`
      : presenceActivity
    : previousActivity || "暂无记录";
  const presenceSummary =
    presenceActivity && presenceUpdatedAtText
      ? `${presenceBase}（更新于 ${presenceUpdatedAtText}）`
      : presenceBase;

  const recentChatLines = Array.isArray(params.recentChatLines)
    ? params.recentChatLines.filter((s) => typeof s === "string" && s.trim())
    : [];
  const openLoops = Array.isArray(params.openLoops)
    ? params.openLoops.filter((s) => typeof s === "string" && s.trim())
    : [];
  const recentFragments = Array.isArray(params.recentFragments)
    ? params.recentFragments.filter((s) => typeof s === "string" && s.trim())
    : [];
  const readingBooks = Array.isArray(params.readingBooks) ? params.readingBooks : [];
  const privateFiles = Array.isArray(params.privateWorkspaceFiles)
    ? params.privateWorkspaceFiles
    : [];
  const toolNames = Array.isArray(params.availableToolNames)
    ? params.availableToolNames.filter(Boolean)
    : [];

  /** @type {string[]} */
  const userSections = [];

  if (wakeSource === "self") {
    userSections.push(
      `你此刻按自己先前记下的时间醒来了。${selfWakeNote ? `当时留给自己的小条子写着：「${selfWakeNote}」。` : ""}`
    );
  } else {
    userSections.push("你此刻在自己的时间里自然醒神、缓了口气，可以看看手头的事、也可以决定要不要搭句话。");
  }

  // 时间与现状
  const statusLines = [
    isBeijingTz
      ? `[此刻北京时间] ${zonedNowText || clockHint.currentTimeText}`
      : `[此刻时间（${tz}）] ${zonedNowText || clockHint.currentTimeText}`,
    `- 距对方上次说话：${clockHint.sinceLastUserMsgText}；距你上次说话：${sinceLastAssistantMsg}；距上次醒神：${clockHint.sinceLastWakeText}`,
    `- 今日还能主动发消息：${remainingToday} 次；上一条主动消息是否未读：${lastUnread ? "是（对方还没回）" : "否"}`,
    `- 当前活动记录：${presenceSummary}`,
  ];
  if (params.bedtimeChoiceHint) {
    statusLines.push(
      isBeijingTz
        ? "- [夜深提醒] 现在已是北京时间夜里十点后，对方今晚还没跟你说晚安或睡了。你可以完全凭自己的心意，选择要不要顺口提醒他早点歇着、道声晚安，或者继续安静待着，完全不强求、不打卡。"
        : `- [夜深提醒] 现在已是夜里十点后（${tz}），对方今晚还没跟你说晚安或睡了。你可以完全凭自己的心意，选择要不要顺口提醒他早点歇着、道声晚安，或者继续安静待着，完全不强求、不打卡。`
    );
  }
  userSections.push(statusLines.join("\n"));

  // 近期主聊视野（只读）
  if (recentChatLines.length > 0) {
    userSections.push(
      isBeijingTz
        ? `[近期对话（只读参考，北京时间）]\n${recentChatLines.join("\n")}`
        : `[近期对话（只读参考，${tz}）]\n${recentChatLines.join("\n")}`
    );
  } else {
    userSections.push("[近期对话（只读参考）]\n当前会话里还没有近期对话记录。");
  }

  // 生活态势：在读书籍、活跃惦记、近期碎片、私密区文件清单
  /** @type {string[]} */
  const lifeLines = ["[手头生活与私密区清单]"];
  if (readingBooks.length > 0) {
    const bookText = readingBooks
      .map(
        (b) =>
          `《${String(b.title || "").replace(/^《+|》+$/g, "")}》（第${Number(b.chapterIndex || 0) + 1}章第${Number(b.paragraphIndex || 0) + 1}段）`
      )
      .join("、");
    lifeLines.push(`- 书架在读：${bookText}（未翻开正文前不编造具体情节）`);
  } else {
    lifeLines.push("- 书架在读：暂无");
  }
  if (openLoops.length > 0) {
    lifeLines.push(`- 惦记着的待续事：${openLoops.map((x) => `「${x}」`).join("、")}`);
  }
  if (recentFragments.length > 0) {
    lifeLines.push(`- 最近闪过的念头：${recentFragments.map((x) => `「${x}」`).join("、")}`);
  }
  if (privateFiles.length > 0) {
    const fileText = privateFiles
      .slice(0, 12)
      .map((f) => {
        const mt = formatShortDateClock(f.mtimeMs, tz);
        return mt ? `${f.relPath}（${mt}）` : f.relPath;
      })
      .join("、");
    lifeLines.push(`- 自己的本子/日记/剪贴本（仅清单）：${fileText}`);
  }
  userSections.push(lifeLines.join("\n"));

  if (toolNames.length > 0) {
    userSections.push(
      "[此刻可随手做的事]\n这一小会儿完全属于你自己：如果想往下看几段书、上网逛逛看点什么、给共享歌单加几首歌、在本子/剪贴本/日记里写几笔、或者翻翻记忆和旧档，都可以直接用工具去做；不想折腾也完全可以什么都不调，直接收口。"
    );
  }

  userSections.push(
    [
      "[如何收口]",
      "做完你想做的事（或决定什么都不做）后，请直接输出一个 JSON 对象，在以下三种收口里任选一种：",
      '1. "SILENT"：此刻不想打扰或没什么非说不可的，继续做自己的事；',
      '2. "LEAVE_NOTE"：心里有个小念头想先留着（3 天内有效），此刻不发消息，填在 note 里；',
      '3. "SPEAK"：真有句具体自然的话想发给对方（比如刚才看书/逛网页/加歌/想起什么、回应对方刚去忙的事、或夜深随口道声晚安），填在 message 里。',
      "注意：",
      "- 结合刚才看到的近期对话（比如对方是不是刚说要去忙某件事）和自己接下来打算做的事，自己决定大概过多久再自然醒神，填在 next_wake_minutes（建议 15 到 240 之间的整数分钟）；",
      "- 开口时用自己平时自然的口吻，不凑「在忙吗」「在干嘛」等空套话，不提「链子」「定时」「唤醒」「闹钟」「轮询」「调度器」等机制词，也不预告下次几点醒；",
      "- activity 写自己接下来具体在做的事（如看某本书、泡茶、挑歌、记本子），不写「发呆」「空闲」「没事干」。",
      '最终只输出 JSON：{"action":"SILENT"|"LEAVE_NOTE"|"SPEAK","activity":"此刻具体在做什么","next_wake_minutes":60,"message":"仅SPEAK时填写","note":"仅LEAVE_NOTE时填写"}',
    ].join("\n")
  );

  const systemContent =
    personaCore ||
    "你此刻正处在自己的日常节奏里，请保持你真实自然的性格、语气与分寸，自己决定接下来做什么以及要不要开口。";

  return [
    {
      role: "system",
      content: systemContent,
    },
    {
      role: "user",
      content: userSections.join("\n\n"),
    },
  ];
}

/**
 * 评估轻量自唤醒 Watchdog 健康状态（healthy | stale | error）：
 * - 当 wakeLoop.enabled === true 且处于非静默清醒时段：
 *   - consecutiveErrors >= 3 -> error
 *   - 超过 max(cooldownMinutes * 3, 180) 分钟无任何唤醒记录/心跳更新 -> stale
 * - 其余情况（关闭、静默时段、正常心跳）均判定为 healthy，不制造噪音。
 *
 * @param {{
 *   enabled: boolean,
 *   now: number,
 *   cooldownMinutes?: number,
 *   quietStartHour?: number,
 *   quietEndHour?: number,
 *   quietWakeMinute?: number,
 *   timeZone?: string,
 *   sleepLockUntil?: number,
 *   lastWakeAt?: number,
 *   lastHeartbeatAt?: number,
 *   stateUpdatedAt?: number,
 *   startedAt?: number,
 *   consecutiveErrors?: number,
 *   lastErrorReason?: string,
 *   nextWakeAt?: number,
 *   watchdogGraceMinutes?: number,
 *   missedCount?: number
 * }} params
 */
export function evaluateWakeWatchdog(params) {
  const enabled = params.enabled === true;
  const now = Number(params.now || Date.now());
  const cooldownMin = Math.max(0, Number(params.cooldownMinutes ?? 25));
  const thresholdMinutes = Math.max(Math.round(cooldownMin * 3), 180);
  const graceMs = Math.max(1, Number(params.watchdogGraceMinutes ?? 10)) * MINUTE_MS;
  const nextWakeAt = Number(params.nextWakeAt || 0);
  const overdueMs = nextWakeAt > 0 ? Math.max(0, now - (nextWakeAt + graceMs)) : 0;
  const consecutiveErrors = Math.max(0, Math.trunc(Number(params.consecutiveErrors || 0)));
  const missedCount = Math.max(0, Math.trunc(Number(params.missedCount || 0)));

  const inQuiet = isQuietHours(
    now,
    params.quietStartHour ?? DEFAULT_QUIET_START_HOUR,
    params.quietEndHour ?? DEFAULT_QUIET_END_HOUR,
    params.quietWakeMinute ?? 0,
    params.timeZone ?? DEFAULT_WAKE_TIMEZONE
  );
  const sleepLocked = Number(params.sleepLockUntil || 0) > now;

  const lastWakeAt = Number(params.lastWakeAt || 0);
  const lastHeartbeatAt = Number(params.lastHeartbeatAt || 0);
  const schedulerRefTs = Math.max(lastWakeAt, lastHeartbeatAt);
  const effectiveRefTs =
    schedulerRefTs > 0
      ? schedulerRefTs
      : Number(params.stateUpdatedAt || 0) || Number(params.startedAt || 0);
  const staleMs = effectiveRefTs > 0 ? Math.max(0, now - effectiveRefTs) : 0;
  const staleMinutes = Math.floor(staleMs / MINUTE_MS);

  /** @type {'healthy' | 'stale' | 'error'} */
  let status = "healthy";
  let watchdogReason = "";

  if (enabled) {
    if (consecutiveErrors >= 3) {
      status = "error";
      const errDetail = sanitizeWakeReason(params.lastErrorReason || "");
      watchdogReason = sanitizeWakeReason(
        `自唤醒连续失败 ${consecutiveErrors} 次${errDetail ? `（${errDetail}）` : ""}`
      );
    } else if (
      !inQuiet &&
      !sleepLocked &&
      effectiveRefTs > 0 &&
      staleMs > thresholdMinutes * MINUTE_MS
    ) {
      status = "stale";
      watchdogReason = `清醒时段已超过 ${staleMinutes} 分钟无唤醒或心跳记录（阈值 ${thresholdMinutes} 分钟）`;
    }
  }

  return {
    status,
    watchdogReason,
    consecutiveErrors,
    lastHeartbeatAt: schedulerRefTs,
    staleMinutes,
    thresholdMinutes,
    overdue: overdueMs > 0,
    overdueMs,
    missedCount,
  };
}

/**
 * 将 JSON 双引号字符串内部的裸换行/制表符/控制字符安全转义，兼容大模型在 message/note 中直接换行的非严格 JSON
 * @param {string} str
 * @returns {string}
 */
function escapeBareControlCharsInJsonStrings(str) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        out += ch;
        inString = false;
        continue;
      }
      if (ch === "\r") {
        if (str[i + 1] === "\n") i += 1;
        out += "\\n";
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += `\\u${code.toString(16).padStart(4, "0")}`;
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') {
        inString = true;
      }
      out += ch;
    }
  }
  return out;
}

/**
 * 尝试将候选片段解析为非数组 JSON 对象（容错字符串内裸换行；显式拒绝数组）
 * @param {string} text
 * @returns {{ kind: 'object', value: Record<string, any> } | { kind: 'array' } | null}
 */
function tryParseJsonObjectStrict(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  for (const candidate of [trimmed, escapeBareControlCharsInJsonStrings(trimmed)]) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) return { kind: "array" };
      if (parsed && typeof parsed === "object") {
        return { kind: "object", value: parsed };
      }
      return null;
    } catch {
      // try escaped variant
    }
  }
  return null;
}

/**
 * 提取文本中所有平衡的 {...} 对象区间（按闭合位置正序返回，调用方倒序尝试最后一个完整对象）
 * @param {string} text
 * @param {boolean} stringAware
 * @returns {Array<{ start: number, end: number }>}
 */
function extractBalancedBraceSpans(text, stringAware) {
  /** @type {number[]} */
  const stack = [];
  /** @type {Array<{ start: number, end: number }>} */
  const spans = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (stringAware) {
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
    }
    if (ch === "{") {
      stack.push(i);
    } else if (ch === "}" && stack.length > 0) {
      const start = /** @type {number} */ (stack.pop());
      spans.push({ start, end: i });
    }
  }
  return spans;
}

/**
 * 从模型输出中安全提取 JSON 对象（自动剥离 <think>、DSML/XML 工具标记与代码块包裹；
 * 倒序提取平衡 {...}、显式拒绝数组、容错字符串内裸换行、兼容纯 [SILENT]）
 * @param {string} raw
 * @returns {Record<string, any> | null}
 */
export function parseWakeJson(raw) {
  if (!raw || typeof raw !== "string") return null;
  const stripped = stripToolCalls(stripThinking(raw)).trim();
  if (!stripped) return null;

  if (/^\[SILENT\]$/i.test(stripped)) {
    return { action: "SILENT" };
  }

  // 1. 优先倒序检查所有围栏代码块（最后一个代码块通常是最终收口 JSON）
  const fenceRegex = /```(?:[a-zA-Z0-9_-]+)?\s*([\s\S]*?)```/g;
  /** @type {string[]} */
  const fencedBlocks = [];
  let fm;
  while ((fm = fenceRegex.exec(stripped)) !== null) {
    const body = String(fm[1] || "").trim();
    if (body) fencedBlocks.push(body);
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const block = fencedBlocks[i];
    if (/^\[SILENT\]$/i.test(block)) {
      return { action: "SILENT" };
    }
    const direct = tryParseJsonObjectStrict(block);
    if (direct?.kind === "object") return direct.value;
    if (direct?.kind === "array") return null;
  }

  // 2. 尝试整体直接解析（若整体就是 JSON 数组则显式拒绝，不提取数组内对象）
  const whole = tryParseJsonObjectStrict(stripped);
  if (whole?.kind === "object") return whole.value;
  if (whole?.kind === "array") return null;

  // 3. 倒序提取平衡 {...} 对象（先走字符串感知扫描，若正文含未闭合引号则降级普通平衡括号扫描）
  for (const stringAware of [true, false]) {
    const spans = extractBalancedBraceSpans(stripped, stringAware);
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const { start, end } = spans[i];
      const parsed = tryParseJsonObjectStrict(stripped.slice(start, end + 1));
      if (parsed?.kind === "object") {
        return parsed.value;
      }
    }
  }

  return null;
}

/**
 * 物理隔离的后台自唤醒状态机（v0.3.0）：
 * - 以完整 persona-core.md + 近期带时间戳纯对话醒来，严禁向主会话 sessions/messages 写入思考链、网页正文或工具明细；
 * - 彻底废除入站消息顺延定时器，改用 4 道正交硬刹车（夜间静默/睡眠锁、活跃对话撞车静默跳过、未读不连发锁、每日主动上限）；
 * - 开放 5 类受控后台工具多步循环（读书 / 只读上网 / 歌单 / 私密区 / 记忆与旧档），达步数上限强制关闭 tools 收口 JSON。
 */
export class WakeLoopWorker {
  /**
   * @param {{
   *   store: import('../core/session-store.mjs').SessionStore,
   *   llmRouter: import('../llm/router.mjs').LlmRouter,
   *   getRuntimeConfig: () => import('../types.mjs').RuntimeConfig,
   *   userId: string,
   *   primaryChannel?: string,
   *   personaCoreText?: string,
   *   staticPrefixMessages?: import('../types.mjs').PromptMessage[],
   *   bookLibrary?: import('../core/book-library.mjs').BookLibrary | null,
   *   memoryClient?: import('../core/memory-client.mjs').ReadOnlyMemoryClient | null,
   *   privateWorkspace?: import('../core/private-workspace.mjs').PrivateWorkspace | null,
   *   cdpBrowser?: import('../butler/cdp-browser.mjs').CdpBrowserClient | null,
   *   ncmClient?: import('../butler/ncm-client.mjs').NcmPlaylistClient | null,
   *   mcpBus?: import('../butler/mcp-bus.mjs').LightweightMcpBus | null,
   *   ledgerPath?: string,
   *   snapshotStore?: import('../core/self-inspector.mjs').PromptSnapshotStore | null,
   *   onProactiveSpeak?: (action: import('../types.mjs').OutboundAction) => Promise<boolean | import('../types.mjs').ProactiveDeliveryReport | void>,
   *   nowFn?: () => number,
   *   randomFn?: () => number,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store;
    this.llmRouter = opts.llmRouter;
    this.getRuntimeConfig = opts.getRuntimeConfig;
    this.userId = opts.userId;
    this.primaryChannel = opts.primaryChannel || "webchat";
    this.personaCoreText =
      typeof opts.personaCoreText === "string" && opts.personaCoreText.trim()
        ? opts.personaCoreText.trim()
        : Array.isArray(opts.staticPrefixMessages) &&
            typeof opts.staticPrefixMessages[0]?.content === "string"
          ? opts.staticPrefixMessages[0].content.trim()
          : "";
    this.mcpBus = opts.mcpBus ?? null;
    this.bookLibrary = opts.bookLibrary ?? opts.mcpBus?.bookLibrary ?? null;
    this.memoryClient = opts.memoryClient ?? opts.mcpBus?.memoryClient ?? null;
    this.privateWorkspace = opts.privateWorkspace ?? opts.mcpBus?.privateWorkspace ?? null;
    this.cdpBrowser = opts.cdpBrowser ?? opts.mcpBus?.cdpBrowser ?? null;
    this.ncmClient = opts.ncmClient ?? opts.mcpBus?.ncmClient ?? null;
    this.snapshotStore = opts.snapshotStore ?? null;
    this.onProactiveSpeak = opts.onProactiveSpeak;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.randomFn = opts.randomFn ?? Math.random;
    this.logger = opts.logger ?? console;
    this._startedAt = this.nowFn();
    /** @type {Map<string, number>} */
    this._lastHeartbeatAtByUser = new Map();
    /** @type {Map<string, number>} */
    this._activeChatTurnsByUser = new Map();
    /** @type {Map<string, { promise: Promise<void>, resolve: () => void }>} */
    this._activeImportantWakeByUser = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this._pendingFireFlushByUser = new Map();
    /** @type {Map<string, string[]>} */
    this._recentCueMemoryIdsByUser = new Map();

    // 独立轻文件持久化唤醒账本（保持 SQLite SCHEMA_VERSION = 8 零迁移）
    if (opts.ledgerPath) {
      this._ledgerPath = path.resolve(opts.ledgerPath);
    } else if (opts.store?.dbPath && opts.store.dbPath !== ":memory:") {
      this._ledgerPath = path.join(
        path.dirname(path.resolve(opts.store.dbPath)),
        "wake-ledger.json"
      );
    } else {
      this._ledgerPath = null;
    }
    this._ledgerMtimeMs = 0;
    /** @type {Record<string, any>} */
    this._ledgerUsers = this._loadLedgerFromDisk() || {};
  }

  /**
   * 规范化滚动唤醒流水数组（仅保留最近 20 条脱敏记录，含 toolCalls 工具名+次数摘要，严禁落盘正文/密钥）
   * @param {unknown} rawList
   */
  _normalizeRecentEvents(rawList) {
    if (!Array.isArray(rawList)) return [];
    /** @type {Array<{ at: number, source: 'self'|'auto', scheduledAt: number, note: string, outcome: string, rawAction?: string, activity?: string, toolCalls?: string[], reason: string, durationMs: number, firstAt?: number, lastAt?: number, repeatCount?: number }>} */
    const out = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const at = Number(item.at || 0);
      if (!Number.isFinite(at) || at <= 0) continue;
      const rawAction = sanitizeWakeActionToken(item.rawAction || "");
      const activity = sanitizeLogText(item.activity || "", MAX_WAKE_EVENT_ACTIVITY_CHARS);
      const toolCalls = formatWakeToolCallSummary(item.toolCalls);
      const delivery = normalizeWakeDelivery(item.delivery);
      const firstAt = Number(item.firstAt || 0);
      const lastAt = Number(item.lastAt || 0);
      const repeatCount = Number(item.repeatCount || 0);
      out.push({
        at: Math.trunc(at),
        source: item.source === "self" ? "self" : "auto",
        scheduledAt: Number.isFinite(Number(item.scheduledAt))
          ? Math.max(0, Math.trunc(Number(item.scheduledAt)))
          : 0,
        note: sanitizeLogText(item.note || "", 80),
        outcome: sanitizeLogText(item.outcome || "", 32) || "silent",
        ...(rawAction ? { rawAction } : {}),
        ...(activity ? { activity } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(delivery ? { delivery } : {}),
        reason: sanitizeWakeReason(item.reason || ""),
        durationMs: Math.max(0, Math.round(Number(item.durationMs || 0))),
        ...(Number.isFinite(firstAt) && firstAt > 0 ? { firstAt: Math.trunc(firstAt) } : {}),
        ...(Number.isFinite(lastAt) && lastAt > 0 ? { lastAt: Math.trunc(lastAt) } : {}),
        ...(Number.isFinite(repeatCount) && repeatCount >= 1
          ? { repeatCount: Math.trunc(repeatCount) }
          : {}),
      });
    }
    return out.slice(-MAX_RECENT_WAKE_EVENTS);
  }

  /**
   * 规范化滚动脱敏错误数组（仅保留最近 10 条）
   * @param {unknown} rawList
   * @returns {Array<{ at: number, scope: string, code: string, message: string, durationMs: number }>}
   */
  _normalizeRecentErrors(rawList) {
    if (!Array.isArray(rawList)) return [];
    /** @type {Array<{ at: number, scope: string, code: string, message: string, durationMs: number }>} */
    const out = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const at = Number(item.at || 0);
      if (!Number.isFinite(at) || at <= 0) continue;
      out.push({
        at: Math.trunc(at),
        scope: sanitizeLogText(item.scope || "runtime", 40) || "runtime",
        code: sanitizeLogText(item.code || "ERROR", 48) || "ERROR",
        message: sanitizeLogText(item.message || "", 140),
        durationMs: Math.max(0, Math.round(Number(item.durationMs || 0))),
      });
    }
    return out.slice(-MAX_RECENT_WAKE_ERRORS);
  }

  /**
   * 输出单行结构化脱敏日志至 journald / logger
   * @param {'info'|'warn'|'error'} level
   * @param {string} tag
   * @param {Record<string, unknown>} fields
   */
  _logLine(level, tag, fields) {
    const line = formatStructuredLog(tag, fields);
    if (level === "error") {
      if (typeof this.logger?.error === "function") {
        this.logger.error(line);
      } else {
        console.error(line);
      }
      return;
    }
    if (level === "warn") {
      if (typeof this.logger?.warn === "function") {
        this.logger.warn(line);
      } else {
        console.warn(line);
      }
      return;
    }
    if (typeof /** @type {any} */ (this.logger)?.log === "function") {
      /** @type {any} */ (this.logger).log(line);
    } else if (typeof this.logger?.info === "function") {
      this.logger.info(line);
    } else {
      console.log(line);
    }
  }

  /**
   * 若磁盘 wake-ledger.json 发生外部更新则轻量同步刷新，确保单一数据源一致
   */
  _ensureLedgerFresh() {
    if (!this._ledgerPath) return;
    try {
      if (!fs.existsSync(this._ledgerPath)) return;
      const stat = fs.statSync(this._ledgerPath);
      if (stat.mtimeMs !== this._ledgerMtimeMs) {
        const loaded = this._loadLedgerFromDisk({ preserveExisting: true });
        if (loaded !== null) {
          this._ledgerUsers = loaded;
        }
      }
    } catch (err) {
      this._logLine("warn", "wake-loop/ledger", {
        code: "LEDGER_STAT_FAILED",
        file: path.basename(this._ledgerPath),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 从磁盘加载持久化唤醒账本：
   * - 文件损坏或结构异常时输出脱敏 warn 并将坏文件备份为 .corrupt；
   * - 刷新模式（preserveExisting: true）返回 null 保留内存旧账本，严禁用 {} 清空 important 排期与历史。
   * @param {{ preserveExisting?: boolean }} [opts]
   * @returns {Record<string, any> | null}
   */
  _loadLedgerFromDisk(opts = {}) {
    const preserveExisting = opts.preserveExisting === true;
    if (!this._ledgerPath || !fs.existsSync(this._ledgerPath)) {
      if (!preserveExisting) {
        this._ledgerMtimeMs = 0;
      }
      return preserveExisting ? null : {};
    }
    let observedMtimeMs = 0;
    try {
      const stat = fs.statSync(this._ledgerPath);
      observedMtimeMs = stat.mtimeMs;
      const raw = JSON.parse(fs.readFileSync(this._ledgerPath, "utf8"));
      if (
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        raw.users &&
        typeof raw.users === "object" &&
        !Array.isArray(raw.users)
      ) {
        this._ledgerMtimeMs = stat.mtimeMs;
        return raw.users;
      }
      throw new Error("Invalid wake ledger schema");
    } catch (err) {
      const corruptPath = `${this._ledgerPath}.corrupt`;
      let backedUp = false;
      try {
        fs.renameSync(this._ledgerPath, corruptPath);
        backedUp = true;
      } catch {
        try {
          fs.copyFileSync(this._ledgerPath, corruptPath);
          backedUp = true;
          if (observedMtimeMs > 0) {
            this._ledgerMtimeMs = observedMtimeMs;
          }
        } catch {
          if (observedMtimeMs > 0) {
            this._ledgerMtimeMs = observedMtimeMs;
          }
        }
      }
      this._logLine("warn", "wake-loop/ledger", {
        code: "LEDGER_LOAD_CORRUPT",
        file: path.basename(this._ledgerPath),
        backupFile: backedUp ? path.basename(corruptPath) : "",
        preservedMemory: preserveExisting,
        message: err instanceof Error ? err.message : String(err),
      });
      return preserveExisting ? null : {};
    }
  }

  /**
   * 原子写回持久化唤醒账本（仅在文件型 DB / 显式 ledgerPath 下落盘）
   */
  _saveLedgerToDisk() {
    if (!this._ledgerPath) return;
    try {
      fs.mkdirSync(path.dirname(this._ledgerPath), { recursive: true });
      const tmp = `${this._ledgerPath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const payload = JSON.stringify({ version: 1, users: this._ledgerUsers }, null, 2) + "\n";
      fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this._ledgerPath);
      try {
        this._ledgerMtimeMs = fs.statSync(this._ledgerPath).mtimeMs;
      } catch {
        // ignore stat failure after rename
      }
    } catch (err) {
      this._logLine("error", "wake-loop/error", {
        code: "LEDGER_PERSIST_FAILED",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 获取指定用户的账本记录（自动规范化字段）
   * @param {string} userId
   */
  _getLedgerEntry(userId) {
    this._ensureLedgerFresh();
    const existing = this._ledgerUsers[userId];
    if (existing && typeof existing === "object") {
      const cw = existing.customWake;
      const validCustomWake =
        cw &&
        typeof cw === "object" &&
        typeof cw.scheduledAt === "number" &&
        Number.isFinite(cw.scheduledAt) &&
        cw.scheduledAt > 0
          ? {
              scheduledAt: Math.trunc(cw.scheduledAt),
              note: sanitizeLogText(cw.note || "", 80),
              createdAt:
                typeof cw.createdAt === "number" && Number.isFinite(cw.createdAt)
                  ? Math.trunc(cw.createdAt)
                  : 0,
              priority: /** @type {'normal' | 'important'} */ (
                cw.priority === "important" ? "important" : "normal"
              ),
              ...(cw.pendingFire === true ? { pendingFire: true } : {}),
            }
          : null;
      const rawCurrentCooldown = existing.currentCooldownMinutes;
      const currentCooldownMinutes =
        typeof rawCurrentCooldown === "number" && Number.isFinite(rawCurrentCooldown)
          ? Math.max(MIN_COOLDOWN_MINUTES, Math.min(MAX_COOLDOWN_MINUTES, Math.round(rawCurrentCooldown)))
          : null;
      return {
        customWake: validCustomWake,
        currentCooldownMinutes,
        autoNextWakeAt: Number(existing.autoNextWakeAt || 0) || 0,
        autoDeferredByInbound:
          typeof existing.autoDeferredByInbound === "boolean"
            ? existing.autoDeferredByInbound
            : null,
        consecutiveSilentCount: Math.max(
          0,
          Math.trunc(Number(existing.consecutiveSilentCount || 0))
        ),
        lastWakeAt: Number(existing.lastWakeAt || 0) || 0,
        lastEventAt: Number(existing.lastEventAt || 0) || 0,
        lastAction: String(existing.lastAction || "").trim(),
        lastWakeSource:
          existing.lastWakeSource === "self" || existing.lastWakeSource === "auto"
            ? existing.lastWakeSource
            : /** @type {''} */ (""),
        lastWakeOutcome:
          typeof existing.lastWakeOutcome === "string"
            ? /** @type {'silent'|'note'|'spoken'|'chat_collision_skip'|'cooldown_skip'|'quiet_skip'|'unread_skip'|'yield_important'|'blocked_wording'|'blocked_empty'|'delivery_failed'|'no_callback'|'parse_error'|'error'|''} */ (
                existing.lastWakeOutcome
              )
            : /** @type {''} */ (""),
        lastWakeReason: sanitizeWakeReason(existing.lastWakeReason || ""),
        lastWakeToolCalls: formatWakeToolCallSummary(existing.lastWakeToolCalls),
        lastWakeDelivery: normalizeWakeDelivery(existing.lastWakeDelivery),
        lastSelfWakeNote: sanitizeLogText(existing.lastSelfWakeNote || "", 80),
        lastSelfWakeAt: Number(existing.lastSelfWakeAt || 0) || 0,
        consecutiveErrors: Math.max(0, Math.trunc(Number(existing.consecutiveErrors || 0))),
        lastErrorReason: sanitizeWakeReason(existing.lastErrorReason || ""),
        lastHeartbeatAt: Number(existing.lastHeartbeatAt || 0) || 0,
        recentEvents: this._normalizeRecentEvents(existing.recentEvents),
        recentErrors: this._normalizeRecentErrors(existing.recentErrors),
      };
    }
    return {
      customWake: null,
      currentCooldownMinutes: /** @type {number | null} */ (null),
      autoNextWakeAt: 0,
      autoDeferredByInbound: /** @type {boolean | null} */ (null),
      consecutiveSilentCount: 0,
      lastWakeAt: 0,
      lastEventAt: 0,
      lastAction: "",
      lastWakeSource: /** @type {'auto'|'self'|''} */ (""),
      lastWakeOutcome: /** @type {'silent'|'note'|'spoken'|'chat_collision_skip'|'cooldown_skip'|'quiet_skip'|'unread_skip'|'yield_important'|'blocked_wording'|'blocked_empty'|'delivery_failed'|'no_callback'|'parse_error'|'error'|''} */ (""),
      lastWakeReason: "",
      lastWakeToolCalls: /** @type {string[]} */ ([]),
      lastWakeDelivery: /** @type {import('../types.mjs').ProactiveDeliveryChannels | null} */ (null),
      lastSelfWakeNote: "",
      lastSelfWakeAt: 0,
      consecutiveErrors: 0,
      lastErrorReason: "",
      lastHeartbeatAt: 0,
      recentEvents: /** @type {Array<{ at: number, source: 'self'|'auto', scheduledAt: number, note: string, outcome: string, rawAction?: string, activity?: string, toolCalls?: string[], reason: string, durationMs: number, firstAt?: number, lastAt?: number, repeatCount?: number }>} */ ([]),
      recentErrors: /** @type {Array<{ at: number, scope: string, code: string, message: string, durationMs: number }>} */ ([]),
    };
  }

  /**
   * 获取当前用户的有效冷却分钟数（单次抽值并持久化，严禁 tick 反复重骰抖动）
   * 若热重载调整了区间范围，已落盘值超出新区间时安全钳位至新区间。
   * @param {import('../types.mjs').WakeLoopConfig} cfg
   * @param {ReturnType<WakeLoopWorker['_getLedgerEntry']>} ledger
   * @param {string} userId
   * @param {boolean} [persistIfMissing]
   * @returns {number}
   */
  _getEffectiveCooldownMinutes(cfg, ledger, userId, persistIfMissing = false) {
    const { min, max } = resolveCooldownRange(cfg);
    if (
      typeof ledger.currentCooldownMinutes === "number" &&
      Number.isFinite(ledger.currentCooldownMinutes)
    ) {
      return Math.max(min, Math.min(max, Math.round(ledger.currentCooldownMinutes)));
    }
    const sampled = sampleCooldownMinutes(cfg, this.randomFn);
    if (persistIfMissing) {
      this._updateLedgerEntry(userId, { currentCooldownMinutes: sampled });
    }
    return sampled;
  }

  /**
   * 查询指定用户当前是否有正在推理中的主聊回合（用于场景 A 串行仲裁）
   * @param {string} [userId]
   * @returns {boolean}
   */
  isChatTurnActive(userId) {
    const targetUserId = this.resolveSessionUserId(userId);
    return (this._activeChatTurnsByUser.get(targetUserId) || 0) > 0;
  }

  /**
   * 标记主聊回合开始（场景 A 协作）
   * @param {string} [userId]
   */
  beginChatTurn(userId) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cur = this._activeChatTurnsByUser.get(targetUserId) || 0;
    this._activeChatTurnsByUser.set(targetUserId, cur + 1);
  }

  /**
   * 标记主聊回合结束；若归零且存在落盘的 pendingFire important 排期，立即零冷却补执行（场景 A）
   * @param {string} [userId]
   * @param {{ now?: number }} [opts]
   * @returns {Promise<unknown> | null}
   */
  endChatTurn(userId, opts = {}) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cur = this._activeChatTurnsByUser.get(targetUserId) || 0;
    const next = Math.max(0, cur - 1);
    if (next === 0) {
      this._activeChatTurnsByUser.delete(targetUserId);
      const ledger = this._getLedgerEntry(targetUserId);
      if (
        ledger.customWake &&
        ledger.customWake.priority === "important" &&
        ledger.customWake.pendingFire === true
      ) {
        return this.flushPendingImportantWake(targetUserId, opts.now);
      }
    } else {
      this._activeChatTurnsByUser.set(targetUserId, next);
    }
    return null;
  }

  /**
   * 立即零冷却补执行已落盘的 pendingFire important 排期（防重入）
   * @param {string} [userId]
   * @param {number} [now]
   * @returns {Promise<unknown>}
   */
  flushPendingImportantWake(userId, now) {
    const targetUserId = this.resolveSessionUserId(userId);
    const existingFlush = this._pendingFireFlushByUser.get(targetUserId);
    if (existingFlush) return existingFlush;

    const run = Promise.resolve()
      .then(() => this.tick(now ?? this.nowFn()))
      .catch((err) => {
        this.logger.warn(
          `[wake-loop] pendingFire important flush error: ${err instanceof Error ? err.message : String(err)}`
        );
        return null;
      })
      .finally(() => {
        if (this._pendingFireFlushByUser.get(targetUserId) === run) {
          this._pendingFireFlushByUser.delete(targetUserId);
        }
      });
    this._pendingFireFlushByUser.set(targetUserId, run);
    return run;
  }

  /**
   * 场景 B：若当前有 important 唤醒正在推理/发送中，短暂排队等待其投递完毕再进入主聊（带超时保护，默认 45s）
   * @param {string} [userId]
   * @param {number} [timeoutMs]
   * @returns {Promise<{ waited: boolean, timedOut: boolean }>}
   */
  async waitForActiveImportantWake(userId, timeoutMs) {
    const targetUserId = this.resolveSessionUserId(userId);
    const active = this._activeImportantWakeByUser.get(targetUserId);
    if (!active) {
      return { waited: false, timedOut: false };
    }
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const effectiveTimeoutMs = Math.max(
      100,
      Number(timeoutMs ?? cfg.importantCollisionTimeoutMs ?? DEFAULT_IMPORTANT_COLLISION_TIMEOUT_MS)
    );
    let timedOut = false;
    /** @type {NodeJS.Timeout | null} */
    let timer = null;
    await Promise.race([
      active.promise,
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(undefined);
        }, effectiveTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (timedOut) {
      this.logger.warn(
        `[wake-loop] waitForActiveImportantWake timed out after ${effectiveTimeoutMs}ms for user=${targetUserId}; proceeding with chat turn`
      );
    }
    return { waited: true, timedOut };
  }

  /**
   * 向滚动流水追加一条事件：
   * - 连续相同 outcome 的 unread_skip / cooldown_skip 原地折叠合并（更新最新时间、累加 repeatCount、保留 firstAt/lastAt），绝不挤掉真正的 spoken/silent/note 事件；
   * - 其他事件按需支持 dedupeSameWindow / foldSameWindow（同窗口同锚点原地折叠累加 repeatCount）。
   * @param {Array<{ at: number, source: 'self'|'auto', scheduledAt: number, note: string, outcome: string, rawAction?: string, reason: string, durationMs: number, firstAt?: number, lastAt?: number, repeatCount?: number }>} existingEvents
   * @param {{ at: number, source: 'self'|'auto', scheduledAt?: number, note?: string, outcome: string, rawAction?: string, reason?: string, durationMs?: number }} event
   * @param {{ dedupeSameWindow?: boolean, foldSameWindow?: boolean }} [opts]
   */
  _appendEventToList(existingEvents, event, opts = {}) {
    const rawAction = sanitizeWakeActionToken(event.rawAction || "");
    const activity = sanitizeLogText(event.activity || "", MAX_WAKE_EVENT_ACTIVITY_CHARS);
    const toolCalls = formatWakeToolCallSummary(/** @type {any} */ (event).toolCalls);
    const delivery = normalizeWakeDelivery(/** @type {any} */ (event).delivery);
    const at = Math.trunc(Number(event.at || this.nowFn()));
    const outcome = sanitizeLogText(event.outcome || "silent", 32) || "silent";
    const isFoldableSkip = outcome === "unread_skip" || outcome === "cooldown_skip";
    const foldSameWindow = Boolean(opts.foldSameWindow);
    const normalized = {
      at,
      source: /** @type {'self'|'auto'} */ (event.source === "self" ? "self" : "auto"),
      scheduledAt: Math.max(0, Math.trunc(Number(event.scheduledAt || 0))),
      note: sanitizeLogText(event.note || "", 80),
      outcome,
      ...(rawAction ? { rawAction } : {}),
      ...(activity ? { activity } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      ...(delivery ? { delivery } : {}),
      reason: sanitizeWakeReason(event.reason || ""),
      durationMs: Math.max(0, Math.round(Number(event.durationMs || 0))),
      ...(isFoldableSkip || foldSameWindow ? { firstAt: at, lastAt: at, repeatCount: 1 } : {}),
    };
    const list = Array.isArray(existingEvents) ? existingEvents : [];
    if (isFoldableSkip && list.length > 0) {
      const prev = list[list.length - 1];
      if (prev.outcome === normalized.outcome) {
        const nextRepeatCount = Math.max(1, Number(prev.repeatCount || 1)) + 1;
        const merged = {
          ...prev,
          at: normalized.at,
          firstAt: prev.firstAt || prev.at,
          lastAt: normalized.at,
          repeatCount: nextRepeatCount,
          scheduledAt: normalized.scheduledAt,
          reason: normalized.reason || prev.reason,
          durationMs: normalized.durationMs,
        };
        return {
          appended: false,
          merged: true,
          repeatCount: nextRepeatCount,
          events: [...list.slice(0, -1), merged],
        };
      }
    }
    if (foldSameWindow && list.length > 0) {
      const prev = list[list.length - 1];
      if (
        prev.source === normalized.source &&
        prev.outcome === normalized.outcome &&
        prev.scheduledAt === normalized.scheduledAt &&
        prev.reason === normalized.reason
      ) {
        const nextRepeatCount = Math.max(1, Number(prev.repeatCount || 1)) + 1;
        const merged = {
          ...prev,
          at: normalized.at,
          firstAt: prev.firstAt || prev.at,
          lastAt: normalized.at,
          repeatCount: nextRepeatCount,
          scheduledAt: normalized.scheduledAt,
          reason: normalized.reason || prev.reason,
          durationMs: normalized.durationMs,
        };
        return {
          appended: false,
          merged: true,
          repeatCount: nextRepeatCount,
          events: [...list.slice(0, -1), merged],
        };
      }
    }
    if (opts.dedupeSameWindow && list.length > 0) {
      const prev = list[list.length - 1];
      if (
        prev.source === normalized.source &&
        prev.outcome === normalized.outcome &&
        prev.scheduledAt === normalized.scheduledAt
      ) {
        return { appended: false, merged: false, repeatCount: 1, events: list };
      }
    }
    return {
      appended: true,
      merged: false,
      repeatCount: 1,
      events: [...list, normalized].slice(-MAX_RECENT_WAKE_EVENTS),
    };
  }

  /**
   * 记录一条脱敏运行错误到 wake-ledger.json 的 recentErrors（保留最近 10 条）
   * 严禁记录密钥、Token、Cookie 或用户长正文。
   * @param {{
   *   at?: number,
   *   scope: string,
   *   code?: string,
   *   message: string,
   *   durationMs?: number,
   *   userId?: string
   * }} errInfo
   */
  recordError(errInfo) {
    const now = Number(errInfo?.at || this.nowFn());
    const targetUserId = this.resolveSessionUserId(errInfo?.userId);
    const current = this._getLedgerEntry(targetUserId);
    const entry = {
      at: Math.trunc(now),
      scope: sanitizeLogText(errInfo?.scope || "runtime", 40) || "runtime",
      code: sanitizeLogText(errInfo?.code || "ERROR", 48) || "ERROR",
      message: sanitizeLogText(errInfo?.message || "未知运行错误", 140) || "未知运行错误",
      durationMs: Math.max(0, Math.round(Number(errInfo?.durationMs || 0))),
    };
    const nextErrors = [...current.recentErrors, entry].slice(-MAX_RECENT_WAKE_ERRORS);
    this._updateLedgerEntry(targetUserId, { recentErrors: nextErrors });
    return entry;
  }

  /**
   * 更新并持久化用户账本记录
   * @param {string} userId
   * @param {Partial<ReturnType<WakeLoopWorker['_getLedgerEntry']>>} patch
   */
  _updateLedgerEntry(userId, patch) {
    const current = this._getLedgerEntry(userId);
    const next = {
      ...current,
      ...patch,
    };
    if (next.lastWakeReason !== undefined) {
      next.lastWakeReason = sanitizeWakeReason(next.lastWakeReason);
    }
    if (next.lastWakeDelivery !== undefined) {
      next.lastWakeDelivery = normalizeWakeDelivery(next.lastWakeDelivery);
    }
    if (next.recentEvents !== undefined) {
      next.recentEvents = this._normalizeRecentEvents(next.recentEvents);
    }
    if (next.recentErrors !== undefined) {
      next.recentErrors = this._normalizeRecentErrors(next.recentErrors);
    }
    this._ledgerUsers[userId] = next;
    this._saveLedgerToDisk();
    return next;
  }

  /**
   * 统一解析唤醒状态读写使用的主会话键：
   * - unifiedConversation !== false：共享主会话键 this.userId；
   * - unifiedConversation === false：优先对齐 runtime.session.primaryChannel / runtime.wakeLoop.primaryChannel / this.primaryChannel（如 "feishu" 或 "webchat"），
   *   与 ChatEngine 的 `${channel}:${userId}` 主会话键严格一致，避免飞书为主通道时唤醒键分叉。
   * @param {string} [explicitUserId]
   * @returns {string}
   */
  resolveSessionUserId(explicitUserId) {
    if (explicitUserId) return explicitUserId;
    const runtime = this.getRuntimeConfig?.() ?? null;
    const unified = runtime ? runtime.session?.unifiedConversation !== false : true;
    if (unified) {
      return this.userId;
    }
    const primaryChannel =
      String(
        runtime?.session?.primaryChannel ||
          runtime?.wakeLoop?.primaryChannel ||
          this.primaryChannel ||
          "webchat"
      ).trim() || "webchat";
    return `${primaryChannel}:${this.userId}`;
  }

  /**
   * 获取或初始化状态（自动处理跨天重置，严格按统一会话键读写保持一致）
   * @param {number} now
   * @param {string} [userId]
   * @returns {import('../types.mjs').WakeStateRecord}
   */
  _loadState(now, userId) {
    const targetUserId = this.resolveSessionUserId(userId);
    const wakeTimeZone = this.getRuntimeConfig().wakeLoop?.timezone || DEFAULT_WAKE_TIMEZONE;
    const today = formatLocalDateKey(now, wakeTimeZone);
    const existing = this.store.getWakeState(targetUserId);
    if (!existing) {
      return this.store.upsertWakeState({
        user_id: targetUserId,
        activity: "",
        last_wake_at: 0,
        next_wake_at: 0,
        last_msg_at: 0,
        sleep_lock_until: 0,
        watchdog_missed_count: 0,
        watchdog_last_alert_at: 0,
        proactive_date: today,
        proactive_count_today: 0,
        last_proactive_unread: false,
        updated_at: now,
      });
    }
    if (existing.proactive_date !== today) {
      return this.store.upsertWakeState({
        ...existing,
        user_id: targetUserId,
        proactive_date: today,
        proactive_count_today: 0,
        updated_at: now,
      });
    }
    return existing;
  }

  /**
   * 同步写入真实活动状态到 presence_state 表（供主聊“在干嘛”如实读取）
   * 严禁写入「在发呆」等敷衍空话；仅在 sharedWorkspaceReadOnly=false 时同步落盘 presence.json。
   * @param {string} userId
   * @param {string} activity
   * @param {string} source
   * @param {number} now
   * @param {string} [detail]
   * @returns {boolean}
   */
  _syncPresence(userId, activity, source, now, detail = "") {
    const cleanActivity = String(activity || "").trim();
    if (!cleanActivity) return false;
    if (isForbiddenPresenceActivity(cleanActivity)) {
      this.logger.warn(
        `[wake-loop] Rejected perfunctory presence activity "${cleanActivity}" (forbidden empty/idle wording).`
      );
      return false;
    }
    const cleanDetail = String(detail || "").trim();
    this.store.upsertPresenceState({
      user_id: userId,
      activity: cleanActivity,
      detail: cleanDetail,
      source,
      updated_at: now,
    });
    if (this.privateWorkspace) {
      if (
        typeof this.privateWorkspace.isReadOnly === "function" &&
        this.privateWorkspace.isReadOnly()
      ) {
        this.logger.warn(
          `[wake-loop] Skipped writing presence file (sharedWorkspaceReadOnly=true, activity="${sanitizeLogText(cleanActivity, MAX_WAKE_EVENT_ACTIVITY_CHARS)}").`
        );
      } else {
        try {
          const writeRes = this.privateWorkspace.writePresenceFile({
            activity: cleanActivity,
            note: cleanDetail,
            detail: cleanDetail,
            source,
            updatedAt: now,
          });
          if (!writeRes || writeRes.ok !== true) {
            this.logger.warn(
              `[wake-loop] Failed to write presence file: ${writeRes?.error || "unknown error"} (activity="${sanitizeLogText(cleanActivity, MAX_WAKE_EVENT_ACTIVITY_CHARS)}").`
            );
          }
        } catch (err) {
          this.logger.warn(
            `[wake-loop] Error writing presence file: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
    return true;
  }

  /**
   * 为后台 auto 唤醒抽取可选轻引子（默认留白率 0.38）：
   * - 途径 A：只读记忆库旧事（过滤已替代/过期项，避开最近抽过的条目，强制带旧事日期头）；
   * - 途径 B：在读书签附近短原文（原生 book-library 读取，200~300 字，不推进书签）。
   *
   * @param {string} userId
   * @param {Array<{ title: string, bookmark?: { chapter_index: number, paragraph_index: number } }>} activeBooks
   * @param {Record<string, any>} cfg
   * @returns {Promise<{ kind: 'memory' | 'book', text: string } | null>}
   */
  async _sampleAutoWakeLightCue(userId, activeBooks, cfg) {
    const rand = typeof this.randomFn === "function" ? this.randomFn : Math.random;
    const nextRand = () => {
      const r = Number(rand());
      return Number.isFinite(r) ? Math.max(0, Math.min(0.9999999999, r)) : Math.random();
    };
    const rawBlankRate = Number(cfg?.autoCueBlankRate);
    const blankRate = Number.isFinite(rawBlankRate)
      ? Math.max(0, Math.min(1, rawBlankRate))
      : DEFAULT_AUTO_WAKE_CUE_BLANK_RATE;

    if (nextRand() < blankRate) {
      return null;
    }

    const pageLimit = 100;
    /** @type {Array<Record<string, any>>} */
    let memoryItems = [];
    if (this.memoryClient && typeof this.memoryClient.listMemories === "function") {
      try {
        const listRes = await this.memoryClient.listMemories({ limit: pageLimit, offset: 0 });
        if (listRes?.ok && Array.isArray(listRes.items)) {
          memoryItems = listRes.items.slice();
          const rawTotal = Number(listRes.total);
          const hasTotal = Number.isFinite(rawTotal) && rawTotal > 0;
          const shouldFetchExtraPage =
            (hasTotal && rawTotal > pageLimit) ||
            (!hasTotal && listRes.items.length >= pageLimit);
          if (shouldFetchExtraPage) {
            const upperOffset = hasTotal
              ? Math.max(pageLimit, Math.floor(rawTotal) - pageLimit)
              : pageLimit * 2 - 1;
            const randomOffset =
              pageLimit + Math.floor(nextRand() * Math.max(1, upperOffset - pageLimit + 1));
            try {
              const extraRes = await this.memoryClient.listMemories({
                limit: pageLimit,
                offset: randomOffset,
              });
              if (extraRes?.ok && Array.isArray(extraRes.items) && extraRes.items.length > 0) {
                const seen = new Set(
                  memoryItems
                    .map((it) => String(it?.id || it?.title || it?.snippet || "").trim())
                    .filter(Boolean)
                );
                for (const extraItem of extraRes.items) {
                  const k = String(extraItem?.id || extraItem?.title || extraItem?.snippet || "").trim();
                  if (k && seen.has(k)) continue;
                  if (k) seen.add(k);
                  memoryItems.push(extraItem);
                }
              }
            } catch {
              // 补拉失败时安全回退首屏结果
            }
          }
        }
      } catch {
        memoryItems = [];
      }
    }

    /** @type {{ title?: string, chapterIndex?: number, chapterTitle?: string, paragraphIndex?: number, excerpt?: string } | null} */
    let bookExcerpt = null;
    if (this.bookLibrary && Array.isArray(activeBooks) && activeBooks.length > 0) {
      try {
        const bookIdx = Math.floor(nextRand() * activeBooks.length);
        const pickedBook = activeBooks[bookIdx];
        if (pickedBook?.title) {
          if (typeof this.bookLibrary.peekBookmarkExcerpt === "function") {
            const peeked = this.bookLibrary.peekBookmarkExcerpt(pickedBook.title, {
              maxChars: DEFAULT_AUTO_WAKE_BOOK_EXCERPT_MAX_CHARS,
            });
            if (peeked?.ok && peeked.excerpt) {
              bookExcerpt = peeked;
            }
          } else if (typeof this.bookLibrary.readNextPassage === "function") {
            const readRes = this.bookLibrary.readNextPassage(pickedBook.title, {
              advanceBookmark: false,
              paragraphs: 3,
            });
            if (readRes?.ok && readRes.rawText) {
              const rawText = String(readRes.rawText).replace(/\s+/g, " ").trim();
              bookExcerpt = {
                title: readRes.book?.title || pickedBook.title,
                chapterIndex: readRes.chapterIndex ?? 0,
                chapterTitle: readRes.chapterTitle || "",
                paragraphIndex: readRes.startParagraphIndex ?? 0,
                excerpt:
                  rawText.length > DEFAULT_AUTO_WAKE_BOOK_EXCERPT_MAX_CHARS
                    ? `${rawText.slice(0, DEFAULT_AUTO_WAKE_BOOK_EXCERPT_MAX_CHARS - 1)}…`
                    : rawText,
              };
            }
          }
        }
      } catch {
        bookExcerpt = null;
      }
    }

    const recentIds = this._recentCueMemoryIdsByUser.get(userId) || [];
    const picked = pickAutoWakeLightCue({
      memoryItems,
      recentMemoryIds: recentIds,
      bookExcerpt,
      blankRate: 0,
      randomFn: nextRand,
    });
    if (picked.blank || !picked.cue) {
      return null;
    }

    if (picked.cue.kind === "memory") {
      let finalText = picked.cue.text;
      const item = picked.cue.memoryItem;
      if (
        item?.id &&
        !item.body &&
        this.memoryClient &&
        typeof this.memoryClient.getMemoryById === "function"
      ) {
        try {
          const detail = await this.memoryClient.getMemoryById(item.id);
          if (detail?.ok && detail.found && detail.record) {
            const enrichedText = formatMemoryOldStoryCue(detail.record);
            if (enrichedText) {
              finalText = enrichedText;
            } else if (detail.record.isSuperseded === true || detail.record.isExpired === true) {
              return null;
            }
          }
        } catch {
          // 忽略单条详情拉取失败，继续沿用目录摘要
        }
      }
      if (picked.cue.memoryId) {
        const nextRecent = [
          ...recentIds.filter((id) => id !== picked.cue?.memoryId),
          picked.cue.memoryId,
        ].slice(-8);
        this._recentCueMemoryIdsByUser.set(userId, nextRecent);
      }
      return { kind: "memory", text: finalText };
    }

    return { kind: "book", text: picked.cue.text };
  }

  /**
   * 当用户明确表达“睡了、困了、晚安”等睡意信号时，立即触发动态睡眠锁，提前静默后台主动消息至次日早晨
   * （严禁阻塞凌晨用户主动发消息！）
   * @param {string} [userId]
   * @param {number} [now]
   * @returns {import('../types.mjs').WakeStateRecord}
   */
  triggerSleepLock(userId, now = this.nowFn()) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const quietEnd = cfg.quietEndHour ?? 8;
    const quietWakeMinute = cfg.quietWakeMinute ?? 0;
    const wakeTimeZone = cfg.timezone || DEFAULT_WAKE_TIMEZONE;
    const lockUntil = computeSleepLockUntil(now, quietEnd, quietWakeMinute, wakeTimeZone);
    const current = this._loadState(now, targetUserId);
    const ledger = this._getLedgerEntry(targetUserId);
    const hasCustomWake = Boolean(ledger.customWake && ledger.customWake.scheduledAt > 0);
    const autoNextWakeAt = Math.max(ledger.autoNextWakeAt || 0, lockUntil);
    // 严禁覆盖/顺延 customWake，仅更新 sleep_lock_until 与 auto 节奏
    const nextWakeAt = hasCustomWake
      ? /** @type {{ scheduledAt: number }} */ (ledger.customWake).scheduledAt
      : Math.max(current.next_wake_at || 0, lockUntil);
    this._updateLedgerEntry(targetUserId, {
      autoNextWakeAt,
    });
    return this.store.upsertWakeState({
      ...current,
      user_id: targetUserId,
      sleep_lock_until: lockUntil,
      next_wake_at: nextWakeAt,
      updated_at: now,
    });
  }

  /**
   * 评估当前用户的 Watchdog 健康状态（不发垃圾消息，仅计算状态）
   * @param {number} now
   * @param {string} targetUserId
   * @param {import('../types.mjs').WakeStateRecord | null} state
   */
  _evaluateWatchdog(now, targetUserId, state) {
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const ledger = this._getLedgerEntry(targetUserId);
    const customWake = ledger.customWake;
    const nextWakeAt = customWake ? customWake.scheduledAt : (state?.next_wake_at || 0);
    const memHeartbeatAt = this._lastHeartbeatAtByUser.get(targetUserId) || 0;
    const lastHeartbeatAt = Math.max(ledger.lastHeartbeatAt || 0, memHeartbeatAt);

    return evaluateWakeWatchdog({
      enabled: cfg.enabled === true,
      now,
      cooldownMinutes: this._getEffectiveCooldownMinutes(cfg, ledger, targetUserId, false),
      quietStartHour: cfg.quietStartHour ?? DEFAULT_QUIET_START_HOUR,
      quietEndHour: cfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR,
      quietWakeMinute: cfg.quietWakeMinute ?? 0,
      timeZone: cfg.timezone || DEFAULT_WAKE_TIMEZONE,
      sleepLockUntil: state?.sleep_lock_until || 0,
      lastWakeAt: state?.last_wake_at || 0,
      lastHeartbeatAt,
      stateUpdatedAt: state?.updated_at || 0,
      startedAt: this._startedAt,
      consecutiveErrors: ledger.consecutiveErrors || 0,
      lastErrorReason: ledger.lastErrorReason || "",
      nextWakeAt,
      watchdogGraceMinutes: cfg.watchdogGraceMinutes ?? 10,
      missedCount: state?.watchdog_missed_count || 0,
    });
  }

  /**
   * 输出醒目的结构化 Watchdog 异常日志（仅记录日志供后续外挂告警，绝不向用户发垃圾消息）
   * @param {string} userId
   * @param {number} now
   * @param {ReturnType<typeof evaluateWakeWatchdog>} wd
   */
  _emitWatchdogAlertLog(userId, now, wd) {
    if (wd.status !== "stale" && wd.status !== "error") return;
    this.logger.warn(
      `[wake-loop/watchdog-alert] ${JSON.stringify({
        event: "wake_watchdog_alert",
        status: wd.status,
        consecutiveErrors: wd.consecutiveErrors,
        staleMinutes: wd.staleMinutes,
        thresholdMinutes: wd.thresholdMinutes,
        reason: wd.watchdogReason,
        userId,
        at: new Date(now).toISOString(),
      })}`
    );
  }

  /**
   * Watchdog 健康与超时未醒检测：
   * - 保留原 next_wake_at + graceMinutes 超时未醒计数；
   * - 同步评估清醒时段长时间无心跳/唤醒（stale）与连续报错 >= 3（error），异常时输出结构化告警日志。
   * @param {number} [now]
   * @param {string} [userId]
   * @returns {{
   *   overdue: boolean,
   *   overdueMs: number,
   *   lastWakeAt: number,
   *   nextWakeAt: number,
   *   missedCount: number,
   *   status: 'healthy' | 'stale' | 'error',
   *   watchdogReason: string,
   *   consecutiveErrors: number,
   *   staleMinutes: number,
   *   thresholdMinutes: number
   * }}
   */
  checkWatchdog(now = this.nowFn(), userId) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const graceMs = Math.max(1, Number(cfg.watchdogGraceMinutes ?? 10)) * MINUTE_MS;
    const state = this.store.getWakeState(targetUserId);
    const wd = this._evaluateWatchdog(now, targetUserId, state);

    if (wd.status === "stale" || wd.status === "error") {
      this._emitWatchdogAlertLog(targetUserId, now, wd);
    }

    if (!state || !state.next_wake_at || state.next_wake_at <= 0) {
      return {
        overdue: false,
        overdueMs: 0,
        lastWakeAt: state?.last_wake_at || 0,
        nextWakeAt: state?.next_wake_at || 0,
        missedCount: state?.watchdog_missed_count || 0,
        status: wd.status,
        watchdogReason: wd.watchdogReason,
        consecutiveErrors: wd.consecutiveErrors,
        staleMinutes: wd.staleMinutes,
        thresholdMinutes: wd.thresholdMinutes,
      };
    }

    const overdueMs = now - (state.next_wake_at + graceMs);
    if (overdueMs > 0) {
      const updated = this.store.upsertWakeState({
        ...state,
        watchdog_missed_count: (state.watchdog_missed_count || 0) + 1,
        watchdog_last_alert_at: now,
        updated_at: now,
      });
      this.logger.warn(
        `[wake-loop/watchdog] Wake overdue by ${Math.round(overdueMs / 60_000)}m (nextWakeAt=${new Date(state.next_wake_at).toISOString()}, missed=${updated.watchdog_missed_count})`
      );
      return {
        overdue: true,
        overdueMs,
        lastWakeAt: updated.last_wake_at,
        nextWakeAt: updated.next_wake_at,
        missedCount: updated.watchdog_missed_count,
        status: wd.status,
        watchdogReason: wd.watchdogReason,
        consecutiveErrors: wd.consecutiveErrors,
        staleMinutes: wd.staleMinutes,
        thresholdMinutes: wd.thresholdMinutes,
      };
    }

    return {
      overdue: false,
      overdueMs: 0,
      lastWakeAt: state.last_wake_at,
      nextWakeAt: state.next_wake_at,
      missedCount: state.watchdog_missed_count || 0,
      status: wd.status,
      watchdogReason: wd.watchdogReason,
      consecutiveErrors: wd.consecutiveErrors,
      staleMinutes: wd.staleMinutes,
      thresholdMinutes: wd.thresholdMinutes,
    };
  }

  /**
   * 返回供 WebChat 顶部状态栏、Depth-2 脉搏、my_wake_schedule 与 /api/telemetry 共用的单一数据源只读唤醒账本摘要
   * @param {number} [now]
   * @param {string} [userId]
   */
  getWakeStatus(now = this.nowFn(), userId) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const state = this.store.getWakeState(targetUserId);
    const presence = this.store.getPresenceState(targetUserId);
    const ledger = this._getLedgerEntry(targetUserId);
    const customWake = ledger.customWake;
    const queuedWakeCount = customWake ? 1 : 0;
    const nextWakeSource = /** @type {'self' | 'auto'} */ (customWake ? "self" : "auto");
    const nextWakeAt = customWake
      ? customWake.scheduledAt
      : ledger.autoNextWakeAt || state?.next_wake_at || 0;
    const lastWakeAt = ledger.lastWakeAt || state?.last_wake_at || 0;
    const lastEventAt = ledger.lastEventAt || lastWakeAt;
    const lastAction = ledger.lastAction || state?.last_action || "";
    const lastWakeOutcome =
      ledger.lastWakeOutcome || mapActionToWakeOutcome(lastAction);
    const isSkipOutcome =
      lastWakeOutcome === "chat_collision_skip" ||
      lastWakeOutcome === "cooldown_skip" ||
      lastWakeOutcome === "quiet_skip" ||
      lastWakeOutcome === "unread_skip" ||
      lastWakeOutcome === "yield_important";
    let lastActualWakeOutcome = isSkipOutcome ? "" : lastWakeOutcome;
    if (isSkipOutcome && Array.isArray(ledger.recentEvents)) {
      for (let i = ledger.recentEvents.length - 1; i >= 0; i -= 1) {
        const oc = String(ledger.recentEvents[i]?.outcome || "").trim().toLowerCase();
        if (
          oc === "silent" ||
          oc === "note" ||
          oc === "spoken" ||
          oc === "blocked_wording" ||
          oc === "blocked_empty" ||
          oc === "delivery_failed" ||
          oc === "no_callback" ||
          oc === "parse_error" ||
          oc === "error"
        ) {
          lastActualWakeOutcome = oc;
          break;
        }
      }
    }
    const lastWakeReason = sanitizeWakeReason(
      ledger.lastWakeReason || state?.last_reason || ""
    );
    const sleepLockUntil = state?.sleep_lock_until || 0;
    const activeChatSkipMin = resolveActiveChatSkipMinutes(cfg);
    const lastAssistantMsgAt =
      typeof this.store.getLastAssistantMessageAt === "function"
        ? this.store.getLastAssistantMessageAt(targetUserId)
        : 0;
    const sinceLastAssistantMsg =
      lastAssistantMsgAt > 0 && now >= lastAssistantMsgAt
        ? formatDurationZh(now - lastAssistantMsgAt)
        : "尚无助手开口记录";
    const wd = this._evaluateWatchdog(now, targetUserId, state);
    return {
      enabled: cfg.enabled === true,
      activity: presence?.activity || state?.activity || "",
      lastWakeAt,
      lastEventAt,
      nextWakeAt,
      nextWakeSource,
      autoDeferredByInbound: false,
      activeChatSkipMinutes: activeChatSkipMin,
      consecutiveSilentCount: ledger.consecutiveSilentCount || 0,
      lastAssistantMsgAt,
      sinceLastAssistantMsg,
      lastAction,
      lastReason: lastWakeReason,
      lastWakeOutcome,
      lastActualWakeOutcome,
      lastWakeReason,
      lastWakeToolCalls: Array.isArray(ledger.lastWakeToolCalls)
        ? ledger.lastWakeToolCalls.slice()
        : [],
      lastWakeDelivery: ledger.lastWakeDelivery || null,
      lastWakeDeliverySummary: formatWakeDeliverySummaryZh(ledger.lastWakeDelivery),
      lastWakeSource: ledger.lastWakeSource || "",
      lastWakeNote:
        ledger.lastWakeSource === "self" ? ledger.lastSelfWakeNote || "" : "",
      queuedWakeCount,
      customWake: customWake
        ? {
            scheduledAt: customWake.scheduledAt,
            note: customWake.note,
            createdAt: customWake.createdAt,
            priority: customWake.priority === "important" ? "important" : "normal",
            ...(customWake.pendingFire === true ? { pendingFire: true } : {}),
          }
        : null,
      sleepLockUntil: sleepLockUntil > now ? sleepLockUntil : 0,
      sleepLocked: sleepLockUntil > now,
      consecutiveErrors: wd.consecutiveErrors,
      lastHeartbeatAt: wd.lastHeartbeatAt,
      watchdogStatus: wd.status,
      watchdogReason: wd.watchdogReason,
      watchdog: {
        status: wd.status,
        reason: wd.watchdogReason,
        consecutiveErrors: wd.consecutiveErrors,
        lastHeartbeatAt: wd.lastHeartbeatAt,
        staleMinutes: wd.staleMinutes,
        thresholdMinutes: wd.thresholdMinutes,
        overdue: wd.overdue,
        overdueMs: wd.overdueMs,
        missedCount: wd.missedCount,
      },
      recentEvents: ledger.recentEvents.slice(),
      recentErrors: ledger.recentErrors.slice(),
    };
  }

  /**
   * 专属控制口 `my_wake_schedule` 执行器（严格落实 2 条规矩 + 只读自省权）：
   * - 规矩 1：单槽位硬上限，后端最多保留 1 条 customWake（queuedWakeCount 恒 <= 1），set 自动替换原有排期；
   * - 规矩 2：status / history / set / cancel 均显式返回 queuedWakeCount、原计划时间与最新生效时间；
   * - 只读自省权：status 带回最近 5 条唤醒流水与最近 3 条脱敏错误；history 返回完整最近流水（最多 20 条）与脱敏错误（最多 10 条）；
   * - 防离谱时间保护：限制 >= 1 分钟且 <= 24 小时，并支持 wakeLoop.quietHoursRespectSelfSchedule（默认 true）。
   *
   * @param {{ action?: string, minutesFromNow?: number, atIso?: string, note?: string, priority?: string, replaceImportant?: boolean, limit?: number }} args
   * @param {{ now?: number, userId?: string }} [opts]
   */
  handleSelfSchedule(args, opts = {}) {
    const now = opts.now ?? this.nowFn();
    const targetUserId = this.resolveSessionUserId(opts.userId);
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const minMin = cfg.minIntervalMinutes ?? DEFAULT_WAKE_MIN_INTERVAL_MINUTES;
    const maxMin = cfg.maxIntervalMinutes ?? DEFAULT_WAKE_MAX_INTERVAL_MINUTES;
    const quietStart = cfg.quietStartHour ?? DEFAULT_QUIET_START_HOUR;
    const quietEnd = cfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR;
    const quietWakeMinute = cfg.quietWakeMinute ?? 0;
    const wakeTimeZone = cfg.timezone || DEFAULT_WAKE_TIMEZONE;
    const quietRespectsSelf = cfg.quietHoursRespectSelfSchedule !== false;

    const action = String(args?.action || "status").trim().toLowerCase();
    const state = this._loadState(now, targetUserId);
    const beforeStatus = this.getWakeStatus(now, targetUserId);
    const ledger = this._getLedgerEntry(targetUserId);
    const cooldownMin = this._getEffectiveCooldownMinutes(cfg, ledger, targetUserId, false);
    const previousCustomWake = ledger.customWake ? { ...ledger.customWake } : null;
    const previousScheduledAt = beforeStatus.nextWakeAt || 0;
    const prevClock = formatWakeClock(previousScheduledAt, wakeTimeZone) || "未排期";

    if (action === "status") {
      const effectiveClock = formatWakeClock(beforeStatus.nextWakeAt, wakeTimeZone) || "未排期";
      const sourceLabel = beforeStatus.nextWakeSource === "self" ? "自排" : "自动节奏";
      const recentEvents = beforeStatus.recentEvents.slice(-5);
      const recentErrors = beforeStatus.recentErrors.slice(-3);
      this._logLine("info", "my_wake_schedule", {
        action: "status",
        ok: true,
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        effectiveScheduledAt: beforeStatus.nextWakeAt,
        lastWakeOutcome: beforeStatus.lastWakeOutcome,
        recentEventsCount: recentEvents.length,
        recentErrorsCount: recentErrors.length,
      });
      return {
        ok: true,
        action: "status",
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        priority: beforeStatus.customWake?.priority ?? null,
        previousScheduledAt,
        effectiveScheduledAt: beforeStatus.nextWakeAt,
        previousScheduledClock: prevClock,
        effectiveScheduledClock: effectiveClock,
        customWake: beforeStatus.customWake,
        lastWakeAt: beforeStatus.lastWakeAt,
        lastEventAt: beforeStatus.lastEventAt,
        lastWakeSource: beforeStatus.lastWakeSource,
        lastWakeOutcome: beforeStatus.lastWakeOutcome,
        lastWakeReason: beforeStatus.lastWakeReason,
        lastWakeDelivery: beforeStatus.lastWakeDelivery,
        lastWakeDeliverySummary: beforeStatus.lastWakeDeliverySummary,
        recentEvents,
        recentErrors,
        summary: `当前自排队列 ${beforeStatus.queuedWakeCount}/1 条，下次唤醒 ${effectiveClock}（${sourceLabel}）；最近流水 ${recentEvents.length} 条，近期错误 ${recentErrors.length} 条。`,
      };
    }

    if (action === "history") {
      const prevSecClock = formatClockHHMMSS(previousScheduledAt, wakeTimeZone) || "未排期";
      const effectiveSecClock = formatClockHHMMSS(beforeStatus.nextWakeAt, wakeTimeZone) || "未排期";
      const sourceLabel = beforeStatus.nextWakeSource === "self" ? "自排" : "自动节奏";
      const rawLimit = Number(args?.limit);
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(MAX_RECENT_WAKE_EVENTS, Math.trunc(rawLimit))
          : MAX_RECENT_WAKE_EVENTS;
      const recentEvents = beforeStatus.recentEvents.slice(-limit).map((ev) => ({
        ...ev,
        atTime: formatLocalDateTimeSec(ev.at, wakeTimeZone),
        atClock: formatClockHHMMSS(ev.at, wakeTimeZone),
        scheduledTime: ev.scheduledAt ? formatLocalDateTimeSec(ev.scheduledAt, wakeTimeZone) : "",
        scheduledClock: ev.scheduledAt ? formatClockHHMMSS(ev.scheduledAt, wakeTimeZone) : "",
      }));
      const recentErrors = beforeStatus.recentErrors.slice(-MAX_RECENT_WAKE_ERRORS).map((er) => ({
        ...er,
        atTime: formatLocalDateTimeSec(er.at, wakeTimeZone),
        atClock: formatClockHHMMSS(er.at, wakeTimeZone),
      }));
      this._logLine("info", "my_wake_schedule", {
        action: "history",
        ok: true,
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        recentEventsCount: recentEvents.length,
        recentErrorsCount: recentErrors.length,
      });
      return {
        ok: true,
        action: "history",
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        priority: beforeStatus.customWake?.priority ?? null,
        previousScheduledAt,
        effectiveScheduledAt: beforeStatus.nextWakeAt,
        previousScheduledClock: prevSecClock,
        effectiveScheduledClock: effectiveSecClock,
        customWake: beforeStatus.customWake,
        lastWakeAt: beforeStatus.lastWakeAt,
        lastWakeClock: formatClockHHMMSS(beforeStatus.lastWakeAt, wakeTimeZone),
        lastWakeTime: formatLocalDateTimeSec(beforeStatus.lastWakeAt, wakeTimeZone),
        lastEventAt: beforeStatus.lastEventAt,
        lastEventClock: formatClockHHMMSS(beforeStatus.lastEventAt, wakeTimeZone),
        lastEventTime: formatLocalDateTimeSec(beforeStatus.lastEventAt, wakeTimeZone),
        lastWakeSource: beforeStatus.lastWakeSource,
        lastWakeOutcome: beforeStatus.lastWakeOutcome,
        lastWakeReason: beforeStatus.lastWakeReason,
        lastWakeDelivery: beforeStatus.lastWakeDelivery,
        lastWakeDeliverySummary: beforeStatus.lastWakeDeliverySummary,
        recentEvents,
        recentErrors,
        summary: `共查到最近 ${recentEvents.length} 条唤醒流水与 ${recentErrors.length} 条近期运行错误；当前自排队列 ${beforeStatus.queuedWakeCount}/1 条，下次唤醒 ${effectiveSecClock}（${sourceLabel}）。`,
      };
    }

    if (action === "cancel") {
      if (!previousCustomWake) {
        this._logLine("info", "my_wake_schedule", {
          action: "cancel",
          ok: true,
          cancelled: false,
          queuedWakeCount: 0,
          effectiveScheduledAt: beforeStatus.nextWakeAt,
        });
        return {
          ok: true,
          action: "cancel",
          cancelled: false,
          queuedWakeCount: 0,
          nextWakeSource: "auto",
          priority: null,
          previousScheduledAt,
          effectiveScheduledAt: beforeStatus.nextWakeAt,
          previousScheduledClock: prevClock,
          effectiveScheduledClock: prevClock,
          customWake: null,
          summary: `当前自排队列 0/1 条，没有可取消的自排唤醒；仍按原计划 ${prevClock}（自动节奏）。`,
        };
      }

      const fallbackAuto =
        ledger.autoNextWakeAt > now
          ? ledger.autoNextWakeAt
          : now + clampWakeMinutes(cooldownMin, minMin, maxMin) * MINUTE_MS;
      const evUpdate = this._appendEventToList(ledger.recentEvents, {
        at: now,
        source: "self",
        scheduledAt: previousCustomWake.scheduledAt,
        note: previousCustomWake.note,
        outcome: "cancelled",
        reason: `取消原定 ${prevClock} 的自排唤醒`,
        durationMs: 0,
      });
      this._updateLedgerEntry(targetUserId, {
        customWake: null,
        autoNextWakeAt: fallbackAuto,
        recentEvents: evUpdate.events,
      });
      this.store.upsertWakeState({
        ...state,
        user_id: targetUserId,
        next_wake_at: fallbackAuto,
        updated_at: now,
      });
      const effectiveClock = formatWakeClock(fallbackAuto, wakeTimeZone) || "未排期";
      this._logLine("info", "my_wake_schedule", {
        action: "cancel",
        ok: true,
        cancelled: true,
        queuedWakeCount: 0,
        previousScheduledAt,
        effectiveScheduledAt: fallbackAuto,
      });
      return {
        ok: true,
        action: "cancel",
        cancelled: true,
        queuedWakeCount: 0,
        nextWakeSource: "auto",
        priority: null,
        previousScheduledAt,
        effectiveScheduledAt: fallbackAuto,
        previousScheduledClock: prevClock,
        effectiveScheduledClock: effectiveClock,
        customWake: null,
        summary: `已取消原自排唤醒（原计划 ${prevClock}），当前自排队列 0/1 条，最新生效时间为 ${effectiveClock}（自动节奏）。`,
      };
    }

    if (action !== "set") {
      const errMsg = `不支持的 action：${action}（仅支持 status / history / set / cancel）`;
      this._logLine("error", "my_wake_schedule", {
        action,
        ok: false,
        error: errMsg,
      });
      return {
        ok: false,
        action,
        error: errMsg,
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        previousScheduledAt,
        effectiveScheduledAt: previousScheduledAt,
        previousScheduledClock: prevClock,
        effectiveScheduledClock: prevClock,
        customWake: beforeStatus.customWake,
      };
    }

    // 解析目标时间（minutesFromNow / delayMinutes / minutes 或 atIso）
    let targetMs = 0;
    const rawMinutesVal =
      args?.minutesFromNow ??
      /** @type {any} */ (args)?.delayMinutes ??
      /** @type {any} */ (args)?.minutes ??
      /** @type {any} */ (args)?.afterMinutes;
    const hasMinutes =
      rawMinutesVal !== undefined &&
      rawMinutesVal !== null &&
      String(rawMinutesVal).trim() !== "";
    const hasAtIso = typeof args?.atIso === "string" && args.atIso.trim().length > 0;

    if (hasMinutes) {
      const mins = Number(rawMinutesVal);
      if (!Number.isFinite(mins) || mins < MIN_SELF_WAKE_MINUTES || mins > MAX_SELF_WAKE_MINUTES) {
        const errMsg = `唤醒时间超出允许范围（需在 ${MIN_SELF_WAKE_MINUTES} 分钟至 24 小时之内）`;
        this._logLine("error", "my_wake_schedule", { action: "set", ok: false, error: errMsg });
        return {
          ok: false,
          action: "set",
          error: errMsg,
          queuedWakeCount: beforeStatus.queuedWakeCount,
          nextWakeSource: beforeStatus.nextWakeSource,
          previousScheduledAt,
          effectiveScheduledAt: previousScheduledAt,
          previousScheduledClock: prevClock,
          effectiveScheduledClock: prevClock,
          customWake: beforeStatus.customWake,
        };
      }
      targetMs = now + Math.round(mins * MINUTE_MS);
    } else if (hasAtIso) {
      const parsedMs = Date.parse(String(args.atIso).trim());
      if (!Number.isFinite(parsedMs)) {
        const errMsg = "atIso 时间格式无效，请提供合法 ISO 时间或使用 minutesFromNow";
        this._logLine("error", "my_wake_schedule", { action: "set", ok: false, error: errMsg });
        return {
          ok: false,
          action: "set",
          error: errMsg,
          queuedWakeCount: beforeStatus.queuedWakeCount,
          nextWakeSource: beforeStatus.nextWakeSource,
          previousScheduledAt,
          effectiveScheduledAt: previousScheduledAt,
          previousScheduledClock: prevClock,
          effectiveScheduledClock: prevClock,
          customWake: beforeStatus.customWake,
        };
      }
      const deltaMinutes = (parsedMs - now) / MINUTE_MS;
      if (deltaMinutes < MIN_SELF_WAKE_MINUTES || deltaMinutes > MAX_SELF_WAKE_MINUTES) {
        const errMsg = `目标时间超出允许范围（需在距今 ${MIN_SELF_WAKE_MINUTES} 分钟至 24 小时之内）`;
        this._logLine("error", "my_wake_schedule", { action: "set", ok: false, error: errMsg });
        return {
          ok: false,
          action: "set",
          error: errMsg,
          queuedWakeCount: beforeStatus.queuedWakeCount,
          nextWakeSource: beforeStatus.nextWakeSource,
          previousScheduledAt,
          effectiveScheduledAt: previousScheduledAt,
          previousScheduledClock: prevClock,
          effectiveScheduledClock: prevClock,
          customWake: beforeStatus.customWake,
        };
      }
      targetMs = Math.trunc(parsedMs);
    } else {
      const errMsg = "请提供 minutesFromNow（1~1440）或 atIso";
      this._logLine("error", "my_wake_schedule", { action: "set", ok: false, error: errMsg });
      return {
        ok: false,
        action: "set",
        error: errMsg,
        queuedWakeCount: beforeStatus.queuedWakeCount,
        nextWakeSource: beforeStatus.nextWakeSource,
        previousScheduledAt,
        effectiveScheduledAt: previousScheduledAt,
        previousScheduledClock: prevClock,
        effectiveScheduledClock: prevClock,
        customWake: beforeStatus.customWake,
      };
    }

    // 防覆盖硬锁（方案 A 单槽位 2 级优先级）：
    // - normal 一律硬拒覆盖 important（即使误传 replaceImportant: true 也不放行）；
    // - important 覆盖 important 须显式传 replaceImportant: true 或先 cancel。
    const requestedPriority = /** @type {'normal' | 'important'} */ (
      String(args?.priority || "").trim().toLowerCase() === "important"
        ? "important"
        : "normal"
    );
    const replaceImportant = args?.replaceImportant === true;
    const blockedByImportantLock = Boolean(
      previousCustomWake &&
        previousCustomWake.priority === "important" &&
        (requestedPriority !== "important" || !replaceImportant)
    );
    if (blockedByImportantLock && previousCustomWake) {
      const protectedClock = formatWakeClock(previousCustomWake.scheduledAt, wakeTimeZone) || prevClock;
      const errMsg =
        requestedPriority !== "important"
          ? `当前已有重要排期（${protectedClock}${previousCustomWake.note ? `，「${previousCustomWake.note}」` : ""}），普通排期禁止覆盖重要排期。`
          : `当前已有重要排期（${protectedClock}${previousCustomWake.note ? `，「${previousCustomWake.note}」` : ""}），未传 replaceImportant: true 拒绝覆盖。`;
      this._logLine("info", "my_wake_schedule", {
        action: "set",
        ok: false,
        blockedByPriority: true,
        queuedWakeCount: 1,
        protectedPriority: previousCustomWake.priority,
        protectedScheduledAt: previousCustomWake.scheduledAt,
      });
      return {
        ok: false,
        action: "set",
        blockedByPriority: true,
        error: errMsg,
        queuedWakeCount: 1,
        nextWakeSource: "self",
        priority: previousCustomWake.priority,
        scheduledAt: previousCustomWake.scheduledAt,
        note: previousCustomWake.note,
        previousScheduledAt,
        effectiveScheduledAt: previousScheduledAt,
        previousScheduledClock: prevClock,
        effectiveScheduledClock: prevClock,
        customWake: beforeStatus.customWake,
        summary: `当前已有重要排期（${protectedClock}${previousCustomWake.note ? `，「${previousCustomWake.note}」` : ""}），未覆盖；如需替换请先征得对方同意再以 important 传入 replaceImportant: true，或先取消原排期。`,
      };
    }

    let deferredForQuietHours = false;
    if (quietRespectsSelf && isQuietHours(targetMs, quietStart, quietEnd, quietWakeMinute, wakeTimeZone)) {
      targetMs = computeNextMorningWakeAt(targetMs, quietStart, quietEnd, quietWakeMinute, wakeTimeZone);
      deferredForQuietHours = true;
    }

    const cleanNote = sanitizeLogText(args?.note || "", 80);
    const nextCustomWake = {
      scheduledAt: targetMs,
      note: cleanNote,
      createdAt: now,
      priority: requestedPriority,
    };

    const autoNextWakeAt =
      !previousCustomWake && state.next_wake_at > 0
        ? state.next_wake_at
        : ledger.autoNextWakeAt;

    const replaced = Boolean(previousCustomWake);
    const replacedImportant = Boolean(
      previousCustomWake && previousCustomWake.priority === "important"
    );
    const effectiveClock = formatWakeClock(targetMs, wakeTimeZone) || new Date(targetMs).toISOString();
    const statusVerb = replacedImportant
      ? "已替换重要排期"
      : replaced
        ? "已替换原有排期"
        : "已新建排期";
    const quietHint = deferredForQuietHours
      ? `（原定时间落在深夜静默时段，已顺延至次日清醒点 ${effectiveClock}）`
      : "";
    const evUpdate = this._appendEventToList(ledger.recentEvents, {
      at: now,
      source: "self",
      scheduledAt: targetMs,
      note: cleanNote,
      outcome: "scheduled",
      reason: `${statusVerb}${quietHint}`,
      durationMs: 0,
    });

    this._updateLedgerEntry(targetUserId, {
      customWake: nextCustomWake,
      autoNextWakeAt,
      recentEvents: evUpdate.events,
    });
    this.store.upsertWakeState({
      ...state,
      user_id: targetUserId,
      next_wake_at: targetMs,
      updated_at: now,
    });

    this._logLine("info", "my_wake_schedule", {
      action: "set",
      ok: true,
      replaced,
      replacedImportant,
      priority: requestedPriority,
      deferredForQuietHours,
      queuedWakeCount: 1,
      previousScheduledAt,
      effectiveScheduledAt: targetMs,
      hasNote: Boolean(cleanNote),
    });

    return {
      ok: true,
      action: "set",
      replaced,
      replacedImportant,
      deferredForQuietHours,
      queuedWakeCount: 1,
      nextWakeSource: "self",
      priority: requestedPriority,
      previousScheduledAt,
      effectiveScheduledAt: targetMs,
      previousScheduledClock: prevClock,
      effectiveScheduledClock: effectiveClock,
      customWake: nextCustomWake,
      summary: `${statusVerb}${quietHint}；当前自排队列 1/1 条（优先级：${requestedPriority}），原计划 ${prevClock}，最新生效 ${effectiveClock}${cleanNote ? `，便签「${cleanNote}」` : ""}。`,
    };
  }

  /**
   * 用户发来新消息时立即调用（v0.3.0 零干扰排期）：
   * - 仅刷新 last_msg_at、解除 last_proactive_unread 未读锁、更新 presence_state 为聊天态；
   * - 若识别到夜间“睡了/困了/晚安”信号则保留或触发动态睡眠锁；
   * - 绝对不再改写、推迟或重骰 autoNextWakeAt、customWake 或 next_wake_at。
   *
   * @param {string} [userId]
   * @param {number} [now]
   * @param {{ userText?: string }} [opts]
   * @returns {import('../types.mjs').WakeStateRecord}
   */
  onUserMessage(userId, now = this.nowFn(), opts = {}) {
    const targetUserId = this.resolveSessionUserId(userId);
    const cfg = this.getRuntimeConfig().wakeLoop ?? {};
    const quietEnd = cfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR;
    const quietWakeMinute = cfg.quietWakeMinute ?? 0;
    const wakeTimeZone = cfg.timezone || DEFAULT_WAKE_TIMEZONE;

    const current = this._loadState(now, targetUserId);
    let sleepLockUntil =
      current.sleep_lock_until > now ? current.sleep_lock_until : 0;
    if (opts.userText && detectSleepSignal(opts.userText, { nowMs: now, timeZone: wakeTimeZone })) {
      sleepLockUntil = computeSleepLockUntil(now, quietEnd, quietWakeMinute, wakeTimeZone);
    }

    this._syncPresence(targetUserId, "正在和对方聊天", "chat", now);
    return this.store.upsertWakeState({
      ...current,
      user_id: targetUserId,
      activity: "正在和对方聊天",
      last_msg_at: now,
      last_proactive_unread: false,
      sleep_lock_until: sleepLockUntil,
      updated_at: now,
    });
  }

  /**
   * 将短时应景念头落盘为短时留白碎片（复用 fragments 表，固定 2 小时过期，过期自动丢弃绝不端凉饭）
   * @param {string} note
   * @param {number} [now]
   * @returns {{ inserted: boolean, record: import('../types.mjs').FragmentRecord } | null}
   */
  recordCooldownFragment(note, now = this.nowFn()) {
    const clean = String(note || "").trim();
    if (!clean) return null;
    return this.store.addFragment(clean, now, {
      expiresAt: now + COOLDOWN_FRAGMENT_TTL_MS,
    });
  }

  /**
   * 只读读取当前活跃会话最近 N 轮纯对话（剥离 <think> / 工具标记 / 图片 base64，附目标时区 MM-DD HH:mm）
   * @param {string} userId
   * @param {number} turns
   * @param {string} [timeZone]
   * @returns {string[]}
   */
  _readRecentChatLines(userId, turns, timeZone = DEFAULT_WAKE_TIMEZONE) {
    if (!this.store || typeof this.store.getCurrentSession !== "function") return [];
    const session = this.store.getCurrentSession(userId);
    if (!session || !session.session_id) return [];
    const rows =
      typeof this.store.getTailTurnMessages === "function"
        ? this.store.getTailTurnMessages(session.session_id, turns)
        : typeof this.store.getSessionMessages === "function"
          ? this.store.getSessionMessages(session.session_id).slice(-turns * 2)
          : [];
    return formatRecentChatLinesForWake(rows, timeZone);
  }

  /**
   * 执行单个后台唤醒白名单工具（5 类能力 + 全量安全红线，严禁越权/穿越/不可逆写）
   * @param {string} toolName
   * @param {Record<string, any>} rawArgs
   * @param {{ userId: string, now: number }} ctx
   * @returns {Promise<{ ok: boolean, content: string }>}
   */
  async _executeWakeTool(toolName, rawArgs, ctx) {
    const name = String(toolName || "").trim();
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    if (!WAKE_ALLOWED_TOOLS.has(name)) {
      return {
        ok: false,
        content: `工具 "${sanitizeLogText(name, 48)}" 不在后台唤醒白名单内，已拒绝。`,
      };
    }

    const bookLibrary = this.bookLibrary ?? this.mcpBus?.bookLibrary ?? null;
    const cdpBrowser = this.cdpBrowser ?? this.mcpBus?.cdpBrowser ?? null;
    const ncmClient = this.ncmClient ?? this.mcpBus?.ncmClient ?? null;
    const privateWorkspace = this.privateWorkspace ?? this.mcpBus?.privateWorkspace ?? null;
    const memoryClient = this.memoryClient ?? this.mcpBus?.memoryClient ?? null;

    try {
      // ① 真读书
      if (name === "list_books") {
        if (!bookLibrary) return { ok: false, content: "本地书库未挂载。" };
        const books = bookLibrary.listBooks({ scanExternal: true });
        if (books.length === 0) return { ok: true, content: "书架当前还没有书。" };
        const lines = books.slice(0, 20).map(
          (b, idx) =>
            `${idx + 1}. 《${b.title}》（id:${b.id}，共 ${b.chapter_count} 章，当前书签：第 ${b.bookmark.chapter_index + 1} 章第 ${b.bookmark.paragraph_index + 1} 段）`
        );
        return { ok: true, content: truncateWakeToolText(lines.join("\n"), MAX_WAKE_BOOK_TOOL_OUTPUT_CHARS) };
      }

      if (name === "list_book_chapters") {
        if (!bookLibrary) return { ok: false, content: "本地书库未挂载。" };
        const res = bookLibrary.listBookChapters(
          typeof args.book === "string" ? args.book : undefined,
          {
            limit: Math.min(80, Math.max(1, Math.trunc(Number(args.limit) || 40))),
            offset: Math.max(0, Math.trunc(Number(args.offset) || 0)),
          }
        );
        if (!res.ok) return { ok: false, content: res.error || "获取章节目录失败。" };
        const lines = res.chapters.map(
          (c) => `chapterIndex=${c.chapterIndex}: ${c.title}（${c.paragraphCount}段）`
        );
        return {
          ok: true,
          content: truncateWakeToolText(
            `《${res.book.title}》共 ${res.totalChapters} 章（当前书签第 ${res.bookmark.chapter_index + 1} 章第 ${res.bookmark.paragraph_index + 1} 段）：\n${lines.join("\n")}`,
            MAX_WAKE_BOOK_TOOL_OUTPUT_CHARS
          ),
        };
      }

      if (name === "read_book_passage") {
        if (!bookLibrary) return { ok: false, content: "本地书库未挂载。" };
        const paragraphs = Math.max(1, Math.min(4, Math.trunc(Number(args.paragraphs) || 2)));
        const readRes = bookLibrary.readNextPassage(
          typeof args.book === "string" ? args.book : undefined,
          {
            paragraphs,
            advanceBookmark: args.advanceBookmark !== false,
            chapterIndex:
              args.chapterIndex !== undefined && Number.isFinite(Number(args.chapterIndex))
                ? Math.trunc(Number(args.chapterIndex))
                : undefined,
            paragraphIndex:
              args.paragraphIndex !== undefined && Number.isFinite(Number(args.paragraphIndex))
                ? Math.trunc(Number(args.paragraphIndex))
                : undefined,
            chapterTitle: typeof args.chapterTitle === "string" ? args.chapterTitle : undefined,
            resetBookmark: args.resetBookmark === true,
            now: ctx.now,
            timeZone: this.getRuntimeConfig().wakeLoop?.timezone || DEFAULT_WAKE_TIMEZONE,
          }
        );
        if (!readRes.ok) return { ok: false, content: readRes.error || "读取书库正文失败。" };
        const dedupedChapterTitle = dedupeBookChapterTitle(
          readRes.book.title,
          readRes.chapterTitle || ""
        );
        const chapterLabel = dedupedChapterTitle
          ? `第 ${readRes.chapterIndex + 1} 章 ${dedupedChapterTitle}`
          : `第 ${readRes.chapterIndex + 1} 章`;
        const header = `[读书 | 《${readRes.book.title}》${chapterLabel} · 第 ${readRes.startParagraphIndex + 1} 段起${readRes.bookmarkAdvanced ? "（书签已推进）" : ""}]`;
        return {
          ok: true,
          content: truncateWakeToolText(
            `${header}\n${readRes.rawText || (readRes.chunks || []).join("\n\n")}`,
            MAX_WAKE_BOOK_TOOL_OUTPUT_CHARS
          ),
        };
      }

      // ② 真上网（只读 CDP + SSRF 拦截）
      if (
        name === "browser_status" ||
        name === "browser_open" ||
        name === "browser_snapshot" ||
        name === "browser_navigate"
      ) {
        if (!cdpBrowser || typeof cdpBrowser.isEnabled !== "function" || !cdpBrowser.isEnabled()) {
          return { ok: false, content: "只读浏览器未启用或未挂载。" };
        }
        if (name === "browser_status") {
          const st = await cdpBrowser.getStatus();
          if (!st.ok) return { ok: false, content: st.error || "浏览器未连接。" };
          const tabLines = (st.tabs || [])
            .slice(0, 10)
            .map((t, i) => `${i + 1}. [${t.id}] ${t.title || "(无标题)"} (${t.url || ""})`);
          return {
            ok: true,
            content: truncateWakeToolText(
              `浏览器在线（${st.browserVersion || "Chrome"}，共 ${st.tabCount || 0} 个标签页）：\n${tabLines.join("\n")}`,
              MAX_WAKE_TOOL_OUTPUT_CHARS
            ),
          };
        }
        if (name === "browser_open") {
          const url = String(args.url || "").trim();
          const res = await cdpBrowser.openUrl({
            url,
            newTab: args.newTab === true,
            tabId: typeof args.tabId === "string" ? args.tabId : undefined,
          });
          if (!res.ok) return { ok: false, content: res.error || "打开网页被拒绝或失败。" };
          return {
            ok: true,
            content: `已只读打开网页：${res.title || ""}（${res.url || url}，tabId=${res.tabId || ""}）。`,
          };
        }
        if (name === "browser_snapshot") {
          const requestedMax = Number(args.maxChars);
          const boundedMax = Number.isFinite(requestedMax) && requestedMax > 0
            ? Math.min(MAX_WAKE_BROWSER_SNAPSHOT_CHARS, Math.max(400, Math.trunc(requestedMax)))
            : MAX_WAKE_BROWSER_SNAPSHOT_CHARS;
          const res = await cdpBrowser.snapshotPage({
            tabId: typeof args.tabId === "string" ? args.tabId : undefined,
            maxChars: boundedMax,
          });
          if (!res.ok) return { ok: false, content: res.error || "提取网页正文失败。" };
          const links = Array.isArray(res.links)
            ? res.links
                .slice(0, 8)
                .map((l, i) => `${i + 1}. ${l.text} -> ${l.href}`)
                .join("\n")
            : "";
          return {
            ok: true,
            content: truncateWakeToolText(
              `[网页正文 | ${res.title || ""} | ${res.url || ""}]\n${res.text || ""}${links ? `\n\n[可见链接]\n${links}` : ""}`,
              MAX_WAKE_BROWSER_SNAPSHOT_CHARS + 400
            ),
          };
        }
        if (name === "browser_navigate") {
          const res = await cdpBrowser.navigate({
            action: String(args.action || ""),
            direction: typeof args.direction === "string" ? /** @type {any} */ (args.direction) : undefined,
            tabId: typeof args.tabId === "string" ? args.tabId : undefined,
          });
          if (!res.ok) return { ok: false, content: res.error || "浏览器只读导航失败。" };
          return {
            ok: true,
            content: `已完成只读导航 ${res.action}${res.url ? `（当前：${res.url}）` : ""}。`,
          };
        }
      }

      // ③ 真管共享歌单（硬锁单歌单 + 只增不删 + 历史去重）
      if (name === "ncm_get_playlist" || name === "ncm_search_songs" || name === "ncm_add_songs") {
        if (!ncmClient || typeof ncmClient.isEnabled !== "function" || !ncmClient.isEnabled()) {
          return { ok: false, content: "网易云歌单能力当前未启用。" };
        }
        if (name === "ncm_get_playlist") {
          const res = await ncmClient.getPlaylistTracks({});
          if (!res.ok) return { ok: false, content: res.error || "读取歌单失败。" };
          if (!res.songs || res.songs.length === 0) {
            return { ok: true, content: `专属歌单（ID=${res.playlistId}）当前为空（0 首）。` };
          }
          const lines = res.songs.slice(0, 80).map((s, i) => {
            const art = Array.isArray(s.artists) && s.artists.length > 0 ? ` - ${s.artists.join("/")}` : "";
            return `${i + 1}. ${s.name}${art} (id:${s.id})`;
          });
          return {
            ok: true,
            content: truncateWakeToolText(
              `专属歌单（ID=${res.playlistId}，共 ${res.total} 首）：\n${lines.join("\n")}`,
              MAX_WAKE_TOOL_OUTPUT_CHARS
            ),
          };
        }
        if (name === "ncm_search_songs") {
          const res = await ncmClient.searchSongs({
            keywords: String(args.keywords || ""),
            limit: Math.min(20, Math.max(1, Math.trunc(Number(args.limit) || 8))),
            offset: Math.max(0, Math.trunc(Number(args.offset) || 0)),
          });
          if (!res.ok) return { ok: false, content: res.error || "搜歌失败。" };
          if (!res.songs || res.songs.length === 0) {
            return { ok: true, content: `未搜到与「${res.keywords}」相关的歌曲。` };
          }
          const lines = res.songs.map((s, i) => {
            const art = Array.isArray(s.artists) && s.artists.length > 0 ? ` - ${s.artists.join("/")}` : "";
            return `${i + 1}. ${s.name}${art} (id:${s.id})`;
          });
          return {
            ok: true,
            content: truncateWakeToolText(
              `搜歌「${res.keywords}」结果：\n${lines.join("\n")}`,
              MAX_WAKE_TOOL_OUTPUT_CHARS
            ),
          };
        }
        if (name === "ncm_add_songs") {
          // 额外双重门禁：禁止删歌操作与指定他歌单
          const op = String(args.op || args.action || "").trim().toLowerCase();
          if (op === "del" || op === "delete" || op === "remove" || args.delete === true) {
            return { ok: false, content: "操作被拒绝：专属歌单硬锁只增不删，严禁删除歌曲。" };
          }
          const foreignPid = String(args.playlistId || args.pid || "").trim();
          const lockedPid =
            typeof ncmClient.getPlaylistId === "function" ? String(ncmClient.getPlaylistId() || "").trim() : "";
          if (foreignPid && lockedPid && foreignPid !== lockedPid) {
            return {
              ok: false,
              content: `操作被拒绝：歌单已硬锁为专属歌单（${lockedPid}），禁止写入其他歌单（${foreignPid}）。`,
            };
          }
          const res = await ncmClient.addSongs(args);
          if (!res.ok) return { ok: false, content: res.error || "加歌失败。" };
          const parts = [res.message || "已处理歌单追加。"];
          if (Array.isArray(res.added) && res.added.length > 0) {
            parts.push(`已追加：${res.added.map((s) => `${s.name || s.id}(id:${s.id})`).join("、")}`);
          }
          if (Array.isArray(res.skipped) && res.skipped.length > 0) {
            parts.push(
              `已跳过重复：${res.skipped.map((s) => `${s.name || s.id}(id:${s.id})`).join("、")}`
            );
          }
          return { ok: true, content: parts.join("\n") };
        }
      }

      // ④ 真写私密区（严格白名单 + 路径穿越拦截 + 尊重 sharedWorkspaceReadOnly）
      if (
        name === "list_private_workspace" ||
        name === "read_private_note" ||
        name === "append_private_note" ||
        name === "update_presence_status"
      ) {
        if (!privateWorkspace) return { ok: false, content: "私密工作区未挂载。" };
        if (name === "list_private_workspace") {
          const rawSec = String(args.section || "all").trim();
          const sec =
            rawSec === "notebook" || rawSec === "scrapbook" || rawSec === "diary"
              ? rawSec
              : "all";
          const listed = privateWorkspace.listFiles(sec);
          if (!listed.ok) return { ok: false, content: listed.error || "列举私密区失败。" };
          return {
            ok: true,
            content:
              listed.files.length > 0
                ? `私密工作区文件清单：\n${listed.files.slice(0, 30).join("\n")}`
                : "私密工作区当前暂无文件。",
          };
        }
        if (name === "read_private_note") {
          const relPath = String(args.relPath || args.path || "").trim();
          const lowerRel = relPath.replace(/\\/g, "/").toLowerCase();
          if (
            !relPath ||
            relPath.includes("..") ||
            relPath.includes("\0") ||
            lowerRel.includes("cleared-backups") ||
            lowerRel.includes(".env") ||
            lowerRel.startsWith("src/") ||
            lowerRel.startsWith("config/")
          ) {
            return {
              ok: false,
              content: "读取被拒绝：仅允许读取私密工作区白名单相对路径，禁止路径穿越或访问敏感目录。",
            };
          }
          const res = privateWorkspace.readTextFile(relPath, MAX_WAKE_PRIVATE_READ_CHARS);
          if (!res.ok) return { ok: false, content: res.error || "读取私密文件失败。" };
          return {
            ok: true,
            content: truncateWakeToolText(
              `[私密文件 ${res.relPath}]\n${res.content}`,
              MAX_WAKE_PRIVATE_READ_CHARS + 120
            ),
          };
        }
        if (name === "append_private_note") {
          if (args.delete || args.remove || args.truncate || args.overwrite === true) {
            return { ok: false, content: "写入被拒绝：仅允许追加写入，严禁覆盖清空或删除文件。" };
          }
          const rawCustomPath = String(args.path || args.filePath || args.file_path || "").trim();
          if (rawCustomPath) {
            return {
              ok: false,
              content: "写入被拒绝：严禁指定自定义路径，仅允许按 target 白名单追加到 notebook / scrapbook / diary。",
            };
          }
          const target = String(args.target || "").trim();
          const content = String(args.content ?? "");
          const res = privateWorkspace.appendWhitelistEntry(target, content, { now: ctx.now });
          if (!res.ok) return { ok: false, content: `写入被拒绝：${res.error}` };
          return {
            ok: true,
            content: `已追加写入 ${res.fileName}（新增 ${res.appendedBytes} 字节）。`,
          };
        }
        if (name === "update_presence_status") {
          if (args.path || args.filePath || args.file_path || args.delete || args.overwrite) {
            return {
              ok: false,
              content: "写入被拒绝：仅允许结构化更新「presence.json」，严禁指定自定义路径或删除操作。",
            };
          }
          const activity = String(args.activity || "").trim();
          const note = String(args.note ?? args.detail ?? "").trim();
          const res = privateWorkspace.writePresenceFile({
            activity,
            note,
            detail: note,
            source: "wake_loop",
            updatedAt: ctx.now,
          });
          if (!res.ok) return { ok: false, content: `写入被拒绝：${res.error}` };
          const updatedActivity = String(res.payload?.activity || activity).trim();
          const updatedDetail = String(res.payload?.note ?? res.payload?.detail ?? note ?? "").trim();
          if (this.store && typeof this.store.upsertPresenceState === "function") {
            this.store.upsertPresenceState({
              user_id: ctx.userId,
              activity: updatedActivity,
              detail: updatedDetail,
              source: "wake_loop",
              updated_at: ctx.now,
            });
          }
          return {
            ok: true,
            content: `已更新「presence.json」：${updatedActivity}${updatedDetail ? `（${updatedDetail}）` : ""}。`,
            presenceUpdate: {
              activity: updatedActivity,
              detail: updatedDetail,
            },
          };
        }
      }

      // ⑤ 真查记忆与旧档（严格只读；记忆强标旧事日期头；归档硬拒 cleared-backups）
      if (name === "memory_recall" || name === "recall_memory") {
        if (!memoryClient) return { ok: false, content: "只读记忆库未挂载。" };
        const query = String(args.query || "").trim();
        if (!query) return { ok: false, content: "请提供要检索的关键词 query。" };
        const limit = Math.max(1, Math.min(8, Math.trunc(Number(args.limit) || 4)));
        const status =
          typeof memoryClient.recallWithStatus === "function"
            ? await memoryClient.recallWithStatus(query, { limit })
            : {
                ok: true,
                configured: true,
                items: await memoryClient.recall(query, { limit }),
                records: [],
              };
        if (!status.ok) {
          return { ok: false, content: `长期记忆库当前不可用：${status.reason || "连接失败"}` };
        }
        /** @type {string[]} */
        const formatted = [];
        if (Array.isArray(status.records) && status.records.length > 0) {
          for (const rec of status.records) {
            const cue = formatMemoryOldStoryCue(rec, 260);
            if (cue) formatted.push(cue);
          }
        } else if (Array.isArray(status.items) && status.items.length > 0) {
          for (const rawItem of status.items) {
            const clean = sanitizeLogText(String(rawItem || ""), 260);
            if (clean) {
              formatted.push(`[旧事记录 · 具体发生日未精确 · 这是旧事，不是眼下的事] ${clean}`);
            }
          }
        }
        if (formatted.length === 0) {
          return { ok: true, content: `长期记忆库中未查到与「${query}」相关的有效旧事（已自动过滤已替代/过期项）。` };
        }
        return {
          ok: true,
          content: truncateWakeToolText(
            `长期记忆召回结果（只读，以下均为旧事，不是眼下的事）：\n${formatted.map((x, i) => `${i + 1}. ${x}`).join("\n")}`,
            MAX_WAKE_TOOL_OUTPUT_CHARS
          ),
        };
      }

      if (name === "memory_list" || name === "list_memories") {
        if (!memoryClient || typeof memoryClient.listMemories !== "function") {
          return { ok: false, content: "只读记忆库未挂载或不支持目录查询。" };
        }
        const limit = Math.max(1, Math.min(100, Math.trunc(Number(args.limit) || 100)));
        const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
        const res = await memoryClient.listMemories({ limit, offset });
        if (!res.ok) {
          return { ok: false, content: `长期记忆库当前不可用：${res.reason || "连接失败"}` };
        }
        /** @type {string[]} */
        const lines = [];
        for (const item of Array.isArray(res.items) ? res.items : []) {
          const cue = formatMemoryOldStoryCue(item, 180);
          if (!cue) continue;
          const idPrefix = item?.id ? `[ID:${item.id}] ` : "";
          lines.push(`${lines.length + 1}. ${idPrefix}${cue}`);
        }
        const rawTotal = Number(res.total);
        const hasTotal =
          res.total !== undefined &&
          res.total !== null &&
          Number.isFinite(rawTotal) &&
          rawTotal >= 0;
        if (lines.length === 0) {
          return {
            ok: true,
            content: hasTotal
              ? `长期记忆库当前共 ${Math.trunc(rawTotal)} 条记录，本次没有可展示的有效旧事条目。`
              : "长期记忆库当前没有可展示的有效旧事条目。",
          };
        }
        const totalPart = hasTotal
          ? `共 ${Math.trunc(rawTotal)} 条，本次展示 ${lines.length} 条，`
          : "";
        return {
          ok: true,
          content: truncateWakeToolText(
            `长期记忆库清单（${totalPart}只读，已过滤已替代/过期项，以下均为旧事）：\n${lines.join("\n")}`,
            MAX_WAKE_TOOL_OUTPUT_CHARS
          ),
        };
      }

      if (name === "search_archives" || name === "read_archive_range") {
        const rawPathCheck = `${String(args.path || "")} ${String(args.subDir || "")}`.toLowerCase();
        if (rawPathCheck.includes("cleared-backups") || rawPathCheck.includes("..") || rawPathCheck.includes(".env")) {
          return {
            ok: false,
            content: "读取被拒绝：cleared-backups、.env 与路径穿越均严格禁止访问。",
          };
        }
        if (!this.mcpBus || typeof this.mcpBus.callTool !== "function") {
          return { ok: false, content: "归档检索总线未挂载。" };
        }
        const boundedArgs =
          name === "search_archives"
            ? {
                ...args,
                limit: Math.max(1, Math.min(20, Math.trunc(Number(args.limit) || 10))),
                contextLines: Math.max(0, Math.min(2, Math.trunc(Number(args.contextLines ?? 1)))),
              }
            : {
                ...args,
                maxLines: Math.max(1, Math.min(100, Math.trunc(Number(args.maxLines) || 50))),
              };
        const callRes = await this.mcpBus.callTool(name, boundedArgs, {
          attachments: [],
          outputDir: this.mcpBus.getOutputDir(),
          allowedReadDirs: this.mcpBus.getAllowedReadDirs(),
        });
        return {
          ok: Boolean(callRes?.ok),
          content: truncateWakeToolText(
            String(callRes?.content || ""),
            MAX_WAKE_ARCHIVE_OUTPUT_CHARS
          ),
        };
      }

      return { ok: false, content: `未实现的后台工具：${name}` };
    } catch (err) {
      return {
        ok: false,
        content: `工具执行失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /**
   * 执行一次后台自唤醒判定（v0.3.0）：
   * - 4 道正交硬刹车：夜间静默/睡眠锁、未读不连发锁、每日主动上限、以及到点后的活跃对话撞车静默跳过（chat_collision_skip）；
   * - 以完整 persona-core.md + 近期带时间戳主聊纯对话 + 生活态势醒来；
   * - 支持最多 maxToolRounds（默认 5，上限 8）轮 5 类受控后台工具调用，全程内存隔离、主聊零污染。
   *
   * @param {number} [now]
   * @param {{ pendingThought?: string }} [opts]
   * @returns {Promise<{
   *   decision: 'SKIP_DISABLED' | 'SKIP_SLEEP_LOCK' | 'SKIP_QUIET_HOURS' | 'SKIP_CHAT_COLLISION' | 'SKIP_DAILY_CAP' | 'SKIP_UNREAD_LOCK' | 'SKIP_YIELD_IMPORTANT' | 'DEFERRED_PENDING_FIRE' | 'SKIP_NOT_DUE' | 'SILENT' | 'LEAVE_NOTE' | 'SPEAK',
   *   output: string,
   *   lastWakeAt: number,
   *   nextWakeAt: number,
   *   activity: string,
   *   toolCalls?: string[],
   *   pendingFire?: boolean,
   *   fragmentId?: string,
   *   action?: import('../types.mjs').OutboundAction
   * }>}
   */
  async tick(now = this.nowFn(), opts = {}) {
    const tickStartedAt = Date.now();
    const getDurationMs = () => Math.max(0, Date.now() - tickStartedAt);
    const runtimeCfg = this.getRuntimeConfig();
    const cfg = runtimeCfg.wakeLoop ?? {};
    const activeUserId = this.resolveSessionUserId();

    // 总开关：wakeLoop.enabled === false 时直接静默跳过
    if (cfg.enabled === false) {
      const existing = this.store.getWakeState(activeUserId);
      return {
        decision: "SKIP_DISABLED",
        output: "[SILENT]",
        lastWakeAt: existing?.last_wake_at || 0,
        nextWakeAt: existing?.next_wake_at || 0,
        activity: existing?.activity || "",
      };
    }

    // 记录后台轮询存活心跳（内存级，避免 SKIP_NOT_DUE 频繁写盘）
    this._lastHeartbeatAtByUser.set(activeUserId, now);

    const minMin = cfg.minIntervalMinutes ?? DEFAULT_WAKE_MIN_INTERVAL_MINUTES;
    const maxMin = cfg.maxIntervalMinutes ?? DEFAULT_WAKE_MAX_INTERVAL_MINUTES;
    const dailyCap = cfg.maxProactivePerDay ?? cfg.dailyProactiveCap ?? DEFAULT_MAX_PROACTIVE_PER_DAY;
    const quietStart = cfg.quietStartHour ?? DEFAULT_QUIET_START_HOUR;
    const quietEnd = cfg.quietEndHour ?? DEFAULT_QUIET_END_HOUR;
    const quietWakeMinute = cfg.quietWakeMinute ?? 0;
    const wakeTimeZone = cfg.timezone || DEFAULT_WAKE_TIMEZONE;
    const quietRespectsSelf = cfg.quietHoursRespectSelfSchedule !== false;
    const activeChatSkipMin = resolveActiveChatSkipMinutes(cfg);
    const wakeModelProfile = resolveWakeModelProfile(cfg.modelProfile);
    const wakeRecentChatTurns = resolveWakeRecentChatTurns(cfg.recentChatTurns);
    const wakeMaxToolRounds = resolveWakeMaxToolRounds(cfg.maxToolRounds);
    const importantYieldWindowMin = Math.max(
      0,
      Number(cfg.importantYieldWindowMinutes ?? DEFAULT_IMPORTANT_YIELD_WINDOW_MINUTES)
    );
    const importantBypassLimits = cfg.importantBypassLimits !== false;
    const fragmentTtlDays = cfg.fragmentTtlDays ?? 3;
    const maxOpenLoops = Math.max(
      0,
      Number(cfg.maxOpenLoops ?? runtimeCfg.depthInjection?.maxOpenLoops ?? 3)
    );
    const maxInjectedFragments = Math.max(
      0,
      Number(cfg.maxInjectedFragments ?? 2)
    );

    // 自动清理过期内心碎片（3天 TTL）与归档过期惦记事项
    this.store.purgeExpiredFragments(now);
    this.store.archiveExpiredLingeringNotes(now);

    const state = this._loadState(now, activeUserId);
    const ledger = this._getLedgerEntry(activeUserId);

    const activeCustomWake =
      ledger.customWake && ledger.customWake.scheduledAt > 0
        ? ledger.customWake
        : null;
    const isImportantCustomWake = Boolean(
      activeCustomWake && activeCustomWake.priority === "important"
    );
    const isSelfWakeDue = Boolean(
      activeCustomWake &&
        (now >= activeCustomWake.scheduledAt ||
          (isImportantCustomWake && activeCustomWake.pendingFire === true))
    );

    /**
     * 统一写入 skip 分支的账本、SQLite 状态、滚动流水与脱敏日志，确保单一数据源一致
     * @param {{
     *   source: 'self' | 'auto',
     *   outcome: 'quiet_skip' | 'chat_collision_skip' | 'unread_skip' | 'yield_important' | 'silent',
     *   lastAction: string,
     *   reason: string,
     *   nextWakeAt: number,
     *   scheduledAt: number,
     *   note?: string,
     *   customWake?: { scheduledAt: number, note: string, createdAt: number, priority: 'normal' | 'important', pendingFire?: boolean } | null,
     *   preserveNextWakeAt?: number,
     *   clearSleepLock?: boolean,
     *   dedupeSameWindow?: boolean,
     *   foldSameWindow?: boolean
     * }} info
     */
    const recordSkipOutcome = (info) => {
      const durationMs = getDurationMs();
      const evUpdate = this._appendEventToList(
        ledger.recentEvents,
        {
          at: now,
          source: info.source,
          scheduledAt: info.scheduledAt,
          note: info.note || "",
          outcome: info.outcome,
          reason: info.reason,
          durationMs,
        },
        {
          dedupeSameWindow: Boolean(info.dedupeSameWindow),
          foldSameWindow: Boolean(info.foldSameWindow),
        }
      );
      this._updateLedgerEntry(activeUserId, {
        ...(info.customWake !== undefined ? { customWake: info.customWake } : {}),
        ...(info.source === "auto"
          ? {
              autoNextWakeAt: info.nextWakeAt,
              autoDeferredByInbound: false,
            }
          : {}),
        lastAction: info.lastAction,
        lastEventAt: now,
        lastWakeSource: info.source,
        lastWakeOutcome: info.outcome,
        lastWakeReason: info.reason,
        lastHeartbeatAt: now,
        recentEvents: evUpdate.events,
      });
      const effectiveStateNextWakeAt =
        info.preserveNextWakeAt && info.preserveNextWakeAt > 0
          ? info.preserveNextWakeAt
          : info.nextWakeAt;
      this.store.upsertWakeState({
        ...state,
        ...(info.clearSleepLock ? { sleep_lock_until: 0 } : {}),
        next_wake_at: effectiveStateNextWakeAt,
        last_action: info.lastAction,
        last_reason: info.reason,
        updated_at: now,
      });
      const shouldLog =
        evUpdate.appended ||
        (evUpdate.merged &&
          (info.outcome === "unread_skip" || info.foldSameWindow) &&
          evUpdate.repeatCount % 30 === 0);
      if (shouldLog) {
        this._logLine("info", "wake-loop/tick", {
          source: info.source,
          outcome: info.outcome,
          reason: info.reason,
          scheduledAt: info.scheduledAt,
          nextWakeAt: effectiveStateNextWakeAt,
          ...(evUpdate.repeatCount > 1 ? { repeatCount: evUpdate.repeatCount } : {}),
          durationMs,
        });
      }
    };

    // 若存在未到点的自排闹钟，保持其排期不被自动刹车覆盖；
    // 若为 important 排期且下一个 auto 计划时间落在其前 importantYieldWindowMinutes（默认 15 分钟）内，显式让路记 yield_important
    if (activeCustomWake && !isSelfWakeDue) {
      if (state.next_wake_at !== activeCustomWake.scheduledAt) {
        this.store.upsertWakeState({
          ...state,
          next_wake_at: activeCustomWake.scheduledAt,
          updated_at: now,
        });
      }
      if (isImportantCustomWake && importantYieldWindowMin > 0) {
        const yieldWindowMs = importantYieldWindowMin * MINUTE_MS;
        const autoPlannedAt = ledger.autoNextWakeAt || 0;
        const autoWithinYieldWindow =
          autoPlannedAt > 0 &&
          autoPlannedAt <= activeCustomWake.scheduledAt &&
          activeCustomWake.scheduledAt - autoPlannedAt <= yieldWindowMs;
        const nowWithinYieldWindow =
          activeCustomWake.scheduledAt - now <= yieldWindowMs &&
          (autoPlannedAt === 0 || now >= autoPlannedAt);
        if (autoWithinYieldWindow || nowWithinYieldWindow) {
          const reason = `距重要排期不足 ${importantYieldWindowMin} 分钟，自动巡检让路`;
          recordSkipOutcome({
            source: "auto",
            outcome: "yield_important",
            lastAction: "SKIP_YIELD_IMPORTANT",
            reason,
            nextWakeAt: activeCustomWake.scheduledAt,
            scheduledAt: autoPlannedAt || now,
            preserveNextWakeAt: activeCustomWake.scheduledAt,
            dedupeSameWindow: true,
          });
          return {
            decision: "SKIP_YIELD_IMPORTANT",
            output: "[SILENT]",
            lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
            nextWakeAt: activeCustomWake.scheduledAt,
            activity: state.activity,
          };
        }
      }
      return {
        decision: "SKIP_NOT_DUE",
        output: "[SILENT]",
        lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
        nextWakeAt: activeCustomWake.scheduledAt,
        activity: state.activity,
      };
    }

    if (isSelfWakeDue && activeCustomWake) {
      // 场景 A：临时会话回合正在推理时 important 到点 -> 持久化 pendingFire: true，等聊天回合结束后优先补执行
      if (isImportantCustomWake && this.isChatTurnActive(activeUserId)) {
        if (activeCustomWake.pendingFire !== true) {
          this._updateLedgerEntry(activeUserId, {
            customWake: {
              ...activeCustomWake,
              pendingFire: true,
            },
            lastHeartbeatAt: now,
          });
          this._logLine("info", "wake-loop/tick", {
            source: "self",
            outcome: "pending_fire",
            priority: "important",
            scheduledAt: activeCustomWake.scheduledAt,
            reason: "主聊回合进行中，重要排期标记 pendingFire 待聊天结束后优先补执行",
          });
        }
        return {
          decision: "DEFERRED_PENDING_FIRE",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt: activeCustomWake.scheduledAt,
          activity: state.activity,
          pendingFire: true,
        };
      }

      // 自排单次唤醒（source === "self"）：不受活跃对话撞车跳过和未读锁拦截；
      // 仅在 quietHoursRespectSelfSchedule !== false 时受深夜静默顺延；important 默认豁免日上限。
      if (quietRespectsSelf && isQuietHours(now, quietStart, quietEnd, quietWakeMinute, wakeTimeZone)) {
        const nextMorning = computeNextMorningWakeAt(
          now,
          quietStart,
          quietEnd,
          quietWakeMinute,
          wakeTimeZone
        );
        const reason = "处于夜间静默期，自排唤醒顺延至次日早晨";
        recordSkipOutcome({
          source: "self",
          outcome: "quiet_skip",
          lastAction: "SKIP_QUIET_HOURS",
          reason,
          nextWakeAt: nextMorning,
          scheduledAt: activeCustomWake.scheduledAt,
          note: activeCustomWake.note,
          customWake: {
            scheduledAt: nextMorning,
            note: activeCustomWake.note,
            createdAt: activeCustomWake.createdAt,
            priority: activeCustomWake.priority,
          },
          clearSleepLock: true,
          dedupeSameWindow: false,
        });
        return {
          decision: "SKIP_QUIET_HOURS",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt: nextMorning,
          activity: state.activity,
        };
      }

      if (
        (!isImportantCustomWake || !importantBypassLimits) &&
        state.proactive_count_today >= dailyCap
      ) {
        const dailyResetAnchor = computeNextWallClockInTimeZone(now, 0, 0, wakeTimeZone);
        const nextWakeAt = Math.max(state.next_wake_at || 0, dailyResetAnchor);
        const reason = `已达今日主动消息上限（${dailyCap} 次）`;
        recordSkipOutcome({
          source: "self",
          outcome: "silent",
          lastAction: "SKIP_DAILY_CAP",
          reason,
          nextWakeAt,
          scheduledAt: activeCustomWake.scheduledAt,
          note: activeCustomWake.note,
          customWake: null,
          dedupeSameWindow: true,
        });
        return {
          decision: "SKIP_DAILY_CAP",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt,
          activity: state.activity,
        };
      }
    } else {
      // 默认后台自动巡检（source === "auto"）：极简 4 道正交硬刹车

      // 硬刹车 ①a：动态晚安睡眠锁（用户说“晚安/睡了”后提前静默后台主动消息至次日早晨）
      if (state.sleep_lock_until > now) {
        const nextWakeAt = Math.max(state.next_wake_at || 0, state.sleep_lock_until);
        const reason = "晚安睡眠锁生效中，推迟至次日早晨";
        recordSkipOutcome({
          source: "auto",
          outcome: "quiet_skip",
          lastAction: "SKIP_SLEEP_LOCK",
          reason,
          nextWakeAt,
          scheduledAt: nextWakeAt,
          dedupeSameWindow: true,
        });
        return {
          decision: "SKIP_SLEEP_LOCK",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt,
          activity: state.activity,
        };
      }

      // 硬刹车 ①b：夜间静默期（默认 00:00–08:00，同时兼容跨午夜如 23:00–08:00）
      if (isQuietHours(now, quietStart, quietEnd, quietWakeMinute, wakeTimeZone)) {
        const nextMorning = computeNextMorningWakeAt(
          now,
          quietStart,
          quietEnd,
          quietWakeMinute,
          wakeTimeZone
        );
        const reason = "处于夜间静默期，推迟至次日早晨";
        recordSkipOutcome({
          source: "auto",
          outcome: "quiet_skip",
          lastAction: "SKIP_QUIET_HOURS",
          reason,
          nextWakeAt: nextMorning,
          scheduledAt: nextMorning,
          clearSleepLock: true,
          dedupeSameWindow: true,
        });
        return {
          decision: "SKIP_QUIET_HOURS",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt: nextMorning,
          activity: state.activity,
        };
      }

      // 到点门禁：严格尊重 state.next_wake_at，未到下次唤醒时间不触发推理、不提前落账刷日志
      const effectiveAutoDueAt = state.next_wake_at > 0 ? state.next_wake_at : 0;
      if (effectiveAutoDueAt > 0 && now < effectiveAutoDueAt) {
        return {
          decision: "SKIP_NOT_DUE",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt: effectiveAutoDueAt,
          activity: state.activity,
        };
      }

      // 硬刹车 ③：未读不连发锁（last_proactive_unread == true；移至到点门禁之后，只顺延不提前，不覆写更晚排期）
      if (state.last_proactive_unread) {
        const nextWakeAt = Math.max(
          state.next_wake_at || 0,
          ledger.autoNextWakeAt || 0,
          now + clampWakeMinutes(60, minMin, maxMin) * MINUTE_MS
        );
        const reason = "上一条主动消息未读，未读锁跳过连发";
        recordSkipOutcome({
          source: "auto",
          outcome: "unread_skip",
          lastAction: "SKIP_UNREAD_LOCK",
          reason,
          nextWakeAt,
          scheduledAt: nextWakeAt,
          dedupeSameWindow: true,
        });
        return {
          decision: "SKIP_UNREAD_LOCK",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt,
          activity: state.activity,
        };
      }

      // 硬刹车 ④：每日主动发言上限（默认 10 条，跨天自动重置；仅到点后落账，nextWakeAt 与 scheduledAt 均锚定次日 00:00:00 并支持同窗口折叠）
      if (state.proactive_count_today >= dailyCap) {
        const dailyResetAnchor = computeNextWallClockInTimeZone(now, 0, 0, wakeTimeZone);
        const nextWakeAt = Math.max(state.next_wake_at || 0, dailyResetAnchor);
        const reason = `已达今日主动消息上限（${dailyCap} 次）`;
        recordSkipOutcome({
          source: "auto",
          outcome: "silent",
          lastAction: "SKIP_DAILY_CAP",
          reason,
          nextWakeAt,
          scheduledAt: dailyResetAnchor,
          dedupeSameWindow: true,
          foldSameWindow: true,
        });
        return {
          decision: "SKIP_DAILY_CAP",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt,
          activity: state.activity,
        };
      }

      // 硬刹车 ②：活跃对话撞车静默跳过（仅作用于 auto，到点时若距最后一条消息不足 activeChatSkipMinutes，
      // 静默丢弃这一拍并把 autoNextWakeAt 推进到 now + random(45, 75) 分钟，彻底消灭每 60 秒连打 skip 刷屏）
      if (
        activeChatSkipMin > 0 &&
        state.last_msg_at > 0 &&
        now - state.last_msg_at < activeChatSkipMin * MINUTE_MS
      ) {
        const rescheduleMin = sampleCollisionRescheduleMinutes(cfg, this.randomFn);
        const nextWakeAt = now + rescheduleMin * MINUTE_MS;
        const reason = `距最后一条消息不足 ${activeChatSkipMin} 分钟，聊天中跳过本拍（下拍推至 ${rescheduleMin} 分钟后）`;
        let fragmentId;
        const pendingThought = String(opts?.pendingThought || "").trim();
        if (pendingThought) {
          const addedFrag = this.recordCooldownFragment(pendingThought, now);
          fragmentId = addedFrag?.record?.id;
        }
        recordSkipOutcome({
          source: "auto",
          outcome: "chat_collision_skip",
          lastAction: "SKIP_CHAT_COLLISION",
          reason,
          nextWakeAt,
          scheduledAt: effectiveAutoDueAt || now,
          dedupeSameWindow: false,
        });
        return {
          decision: "SKIP_CHAT_COLLISION",
          output: "[SILENT]",
          lastWakeAt: ledger.lastWakeAt || state.last_wake_at,
          nextWakeAt,
          activity: state.activity,
          ...(fragmentId ? { fragmentId } : {}),
        };
      }
    }

    const wakeSource = /** @type {'self' | 'auto'} */ (isSelfWakeDue ? "self" : "auto");
    const selfWakeNote = isSelfWakeDue && activeCustomWake ? activeCustomWake.note : "";
    const scheduledAtForEvent =
      isSelfWakeDue && activeCustomWake
        ? activeCustomWake.scheduledAt
        : ledger.autoNextWakeAt || state.next_wake_at || now;

    // 收集只读视野（近期带时间戳纯对话 + 完整生活态势 + 私密区近期文件清单）
    const activeLoops = this.store
      .listActiveOpenLoops(now, maxOpenLoops)
      .map((l) => l.summary);
    const activeFragments = this.store
      .listActiveFragments(now, maxInjectedFragments)
      .map((f) => f.content);
    const activeBooks = this.bookLibrary
      ? this.bookLibrary.listBooks({ scanExternal: false }).slice(0, 5)
      : [];
    const currentPresence = this.store.getPresenceState(activeUserId);
    const presenceFileRes =
      this.privateWorkspace && typeof this.privateWorkspace.readPresenceFile === "function"
        ? this.privateWorkspace.readPresenceFile()
        : null;
    const filePresence =
      presenceFileRes && typeof presenceFileRes === "object"
        ? "ok" in presenceFileRes
          ? presenceFileRes.ok
            ? presenceFileRes.payload ?? null
            : null
          : presenceFileRes
        : null;
    const effectivePresenceActivity =
      filePresence?.activity || currentPresence?.activity || "";
    const effectivePresenceDetail =
      filePresence?.note || filePresence?.detail || currentPresence?.detail || "";
    const effectivePresenceUpdatedAt =
      filePresence?.updatedAt || currentPresence?.updated_at || 0;

    const lastAssistantMsgAt =
      typeof this.store.getLastAssistantMessageAt === "function"
        ? this.store.getLastAssistantMessageAt(activeUserId)
        : 0;
    const recentChatLines = this._readRecentChatLines(
      activeUserId,
      wakeRecentChatTurns,
      wakeTimeZone
    );
    const privateWorkspaceFiles =
      this.privateWorkspace && typeof this.privateWorkspace.listFilesWithMeta === "function"
        ? (() => {
            const listed = this.privateWorkspace.listFilesWithMeta("all", 15);
            return listed.ok ? listed.files : [];
          })()
        : [];
    const bedtimeChoiceHint =
      isBeijingBedtimeWindow(now, wakeTimeZone) && !(state.sleep_lock_until > now);

    const wakeTools = buildWakeBackgroundTools({
      bookLibrary: this.bookLibrary,
      cdpBrowser: this.cdpBrowser,
      ncmClient: this.ncmClient,
      privateWorkspace: this.privateWorkspace,
      memoryClient: this.memoryClient,
      mcpBus: this.mcpBus,
    });

    const wakeContextInput = {
      now,
      wakeSource,
      timeZone: wakeTimeZone,
      personaCoreText: this.personaCoreText,
      selfWakeNote,
      presenceActivity: effectivePresenceActivity,
      presenceDetail: effectivePresenceDetail,
      presenceUpdatedAt: effectivePresenceUpdatedAt,
      previousActivity: state.activity || "",
      lastUserMsgAt: state.last_msg_at || 0,
      lastAssistantMsgAt,
      lastWakeAt: ledger.lastWakeAt || state.last_wake_at || 0,
      lastProactiveUnread: Boolean(state.last_proactive_unread),
      consecutiveSilentCount: ledger.consecutiveSilentCount || 0,
      recentChatLines,
      openLoops: activeLoops,
      recentFragments: activeFragments,
      readingBooks: activeBooks.map((b) => ({
        title: b.title,
        chapterIndex: b.bookmark.chapter_index,
        paragraphIndex: b.bookmark.paragraph_index,
      })),
      privateWorkspaceFiles,
      proactiveRemainingToday:
        isImportantCustomWake && importantBypassLimits
          ? Math.max(1, dailyCap - state.proactive_count_today)
          : Math.max(0, dailyCap - state.proactive_count_today),
      bedtimeChoiceHint,
      availableToolNames: wakeTools.map((t) => t.function.name),
    };
    const isolatedPrompt = buildWakePromptContext(wakeContextInput);

    // 场景 B：important 推理/发送期间登记活跃锁，新入站消息短暂排队等投递完再进主聊
    /** @type {{ promise: Promise<void>, resolve: () => void } | null} */
    let importantLockEntry = null;
    if (isSelfWakeDue && isImportantCustomWake) {
      /** @type {() => void} */
      let resolveLock = () => {};
      const lockPromise = new Promise((resolve) => {
        resolveLock = () => resolve(undefined);
      });
      importantLockEntry = { promise: lockPromise, resolve: resolveLock };
      this._activeImportantWakeByUser.set(activeUserId, importantLockEntry);
    }

    try {
      const wakeTemperature = resolveWakeTemperature(cfg.temperature);
      /** @type {Map<string, number>} */
      const toolCallCounts = new Map();
      /** @type {{ activity: string, detail: string } | null} */
      let toolPresenceUpdate = null;
      let toolRoundsUsed = 0;
      let parsed = null;
      let inferenceError = "";

      try {
        /** @type {import('../types.mjs').PromptMessage[]} */
        const conversation = isolatedPrompt.map((m) => ({ ...m }));
        let finalContent = "";
        let finished = false;

        // 后台受控多步工具循环（全程内存态，绝不写入主聊 messages 表）
        for (let round = 0; round < wakeMaxToolRounds; round += 1) {
          const res = await this.llmRouter.complete(wakeModelProfile, conversation, {
            temperature: wakeTemperature,
            ...(wakeTools.length > 0 ? { tools: wakeTools } : {}),
          });

          let roundToolCalls = Array.isArray(res.toolCalls) ? res.toolCalls : [];
          if (roundToolCalls.length === 0 && typeof res.content === "string" && res.content) {
            const xmlParsed = parseXmlToolCalls(res.content);
            if (xmlParsed.toolCalls.length > 0) {
              roundToolCalls = xmlParsed.toolCalls;
            }
          }

          if (roundToolCalls.length === 0) {
            finalContent = res.content || "";
            finished = true;
            break;
          }

          /** @type {Array<NonNullable<ReturnType<typeof normalizeWakeToolCall>>>} */
          const validToolCalls = [];
          let droppedEmptyNameCount = 0;
          for (let i = 0; i < roundToolCalls.length; i += 1) {
            const normalizedTc = normalizeWakeToolCall(roundToolCalls[i], round, i);
            if (!normalizedTc) {
              droppedEmptyNameCount += 1;
              continue;
            }
            validToolCalls.push(normalizedTc);
          }

          if (droppedEmptyNameCount > 0) {
            this._logLine("warn", "wake-loop/tool-call-dropped", {
              source: wakeSource,
              modelProfile: wakeModelProfile,
              code: "WAKE_EMPTY_TOOL_NAME",
              round: round + 1,
              droppedCount: droppedEmptyNameCount,
            });
          }

          if (validToolCalls.length === 0) {
            finalContent = res.content || "";
            finished = true;
            break;
          }

          toolRoundsUsed += 1;
          conversation.push({
            role: "assistant",
            content: stripToolCalls(stripThinking(res.content || "")) || "",
            tool_calls: validToolCalls.map((tc) => ({
              id: tc.id,
              type: "function",
              function: {
                name: tc.name,
                arguments: tc.argumentsJson,
              },
            })),
          });

          for (const tc of validToolCalls) {
            toolCallCounts.set(tc.name, (toolCallCounts.get(tc.name) || 0) + 1);
            const execRes = tc.parseError
              ? {
                  ok: false,
                  content: `工具 "${sanitizeLogText(tc.name, 48)}" 参数解析失败：${tc.parseError}（原始长度 ${tc.rawArgsLength}），已拒绝执行，请检查参数后重试。`,
                }
              : await this._executeWakeTool(tc.name, tc.parsedArgs || {}, {
                  userId: activeUserId,
                  now,
                });
            if (
              tc.name === "update_presence_status" &&
              execRes.ok &&
              execRes.presenceUpdate &&
              execRes.presenceUpdate.activity
            ) {
              toolPresenceUpdate = execRes.presenceUpdate;
            }
            conversation.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.name,
              content: execRes.content,
            });
          }
        }

        // 达到步数上限或 maxToolRounds=0：显式关闭 tools，要求输出最终收口 JSON
        if (!finished) {
          if (toolRoundsUsed > 0) {
            conversation.push({
              role: "user",
              content:
                '本轮随手做的事已经告一段落，现在请停止调用工具，直接输出最终收口 JSON：{"action":"SILENT"|"LEAVE_NOTE"|"SPEAK","activity":"此刻具体在做什么","next_wake_minutes":60,"message":"仅SPEAK时填写","note":"仅LEAVE_NOTE时填写"}',
            });
          }
          const finalRes = await this.llmRouter.complete(wakeModelProfile, conversation, {
            temperature: wakeTemperature,
          });
          finalContent = finalRes.content || "";
        }

        parsed = parseWakeJson(finalContent);

        // 满轮强行收口后若 JSON 解析失败，追加 1 次极短纯格式修正重试；仍失败则落 parse_error
        if (!finished && toolRoundsUsed > 0 && !parsed) {
          const prevAssistant = String(finalContent || "").trim();
          if (prevAssistant) {
            conversation.push({
              role: "assistant",
              content: prevAssistant.slice(0, 600),
            });
          }
          conversation.push({
            role: "user",
            content:
              '上条回复不是合法 JSON。不要解释或加多余文字，只返回一个 JSON 对象：{"action":"SILENT"|"LEAVE_NOTE"|"SPEAK","activity":"此刻在做什么","next_wake_minutes":60,"message":"仅SPEAK填","note":"仅LEAVE_NOTE填"}',
          });
          const retryRes = await this.llmRouter.complete(wakeModelProfile, conversation, {
            temperature: Math.min(wakeTemperature, 0.2),
          });
          finalContent = retryRes.content || "";
          parsed = parseWakeJson(finalContent);
        }
      } catch (err) {
        inferenceError = err instanceof Error ? err.message : String(err);
        this._logLine("error", "wake-loop/error", {
          source: wakeSource,
          modelProfile: wakeModelProfile,
          code: "WAKE_INFERENCE_FAILED",
          durationMs: getDurationMs(),
          message: inferenceError,
        });
      }

      const toolCallsSummary = formatWakeToolCallSummary(toolCallCounts);

      const parsedRawAction =
        parsed && typeof parsed === "object" && parsed.action !== undefined
          ? String(parsed.action).trim().toUpperCase()
          : "";
      const rawActionToken = sanitizeWakeActionToken(parsedRawAction);
      const rawDecision = parsedRawAction || "SILENT";

      const nextMinutes = clampWakeMinutes(
        parsed?.next_wake_minutes ?? 60,
        minMin,
        maxMin
      );
      const nextWakeAt = now + nextMinutes * MINUTE_MS;

      const rawActivity = String(parsed?.activity || "").trim();
      const hasValidRawActivity = Boolean(
        rawActivity && !isForbiddenPresenceActivity(rawActivity)
      );
      const toolActivity = String(toolPresenceUpdate?.activity || "").trim();
      const hasValidToolActivity = Boolean(
        toolActivity && !isForbiddenPresenceActivity(toolActivity)
      );
      const chatPresenceTimeoutMs = Math.max(1, activeChatSkipMin || DEFAULT_ACTIVE_CHAT_SKIP_MINUTES) * MINUTE_MS;
      const isStaleChatActivity =
        state.activity === "正在和对方聊天" &&
        (!state.last_msg_at || now - state.last_msg_at >= chatPresenceTimeoutMs);
      const isWakeFailure = Boolean(inferenceError || !parsed);
      const nextActivity = hasValidRawActivity
        ? rawActivity
        : hasValidToolActivity
          ? toolActivity
          : !isWakeFailure &&
              !isStaleChatActivity &&
              state.activity &&
              !isForbiddenPresenceActivity(state.activity)
            ? state.activity
            : "";
      const compactEventActivity = sanitizeLogText(
        nextActivity || (hasValidRawActivity ? rawActivity : ""),
        MAX_WAKE_EVENT_ACTIVITY_CHARS
      );

      /**
       * 统一在执行结束后更新账本：若本次为 self 唤醒，自动清空 customWake（queuedWakeCount 归 0）；
       * 同步记录脱敏后的 toolCalls 摘要（仅工具名+次数，绝不落盘网页/日记正文或密钥）。
       * @param {'silent'|'note'|'spoken'|'blocked_wording'|'blocked_empty'|'delivery_failed'|'no_callback'|'parse_error'|'error'} outcome
       * @param {string} reason
       * @param {{ lastAction?: string, rawAction?: string, errorCode?: string, errorMessage?: string, delivery?: import('../types.mjs').ProactiveDeliveryChannels | null }} [extra]
       */
      const finalizeLedger = (outcome, reason, extra = {}) => {
        const durationMs = getDurationMs();
        const normalizedDelivery = normalizeWakeDelivery(extra.delivery);
        const nextConsecutiveErrors =
          outcome === "error" ? (ledger.consecutiveErrors || 0) + 1 : 0;
        const nextErrorReason =
          outcome === "error"
            ? sanitizeWakeReason(inferenceError || extra.errorMessage || reason)
            : "";
        const eventRawAction = sanitizeWakeActionToken(
          extra.rawAction !== undefined ? extra.rawAction : rawActionToken
        );
        const lastAction =
          extra.lastAction ||
          (outcome === "spoken"
            ? "SPEAK"
            : outcome === "note"
              ? "LEAVE_NOTE"
              : outcome === "blocked_wording"
                ? "BLOCKED_WORDING"
                : outcome === "blocked_empty"
                  ? "BLOCKED_EMPTY"
                  : outcome === "delivery_failed"
                    ? "DELIVERY_FAILED"
                    : outcome === "no_callback"
                      ? "NO_CALLBACK"
                      : outcome === "parse_error"
                        ? "PARSE_ERROR"
                        : outcome === "error"
                          ? "ERROR"
                          : "SILENT");
        const evUpdate = this._appendEventToList(ledger.recentEvents, {
          at: now,
          source: wakeSource,
          scheduledAt: scheduledAtForEvent,
          note: selfWakeNote,
          outcome,
          ...(eventRawAction ? { rawAction: eventRawAction } : {}),
          ...(compactEventActivity ? { activity: compactEventActivity } : {}),
          ...(toolCallsSummary.length > 0 ? { toolCalls: toolCallsSummary } : {}),
          ...(normalizedDelivery ? { delivery: normalizedDelivery } : {}),
          reason,
          durationMs,
        });
        let nextErrors = ledger.recentErrors;
        if (outcome === "error" || extra.errorCode) {
          const errEntry = {
            at: Math.trunc(now),
            scope: "wake-loop",
            code: sanitizeLogText(extra.errorCode || "WAKE_ERROR", 48) || "WAKE_ERROR",
            message:
              sanitizeLogText(extra.errorMessage || inferenceError || reason, 140) ||
              "后台唤醒执行异常",
            durationMs,
          };
          nextErrors = [...nextErrors, errEntry].slice(-MAX_RECENT_WAKE_ERRORS);
        }
        const nextConsecutiveSilent =
          outcome === "spoken"
            ? 0
            : outcome === "silent"
              ? (ledger.consecutiveSilentCount || 0) + 1
              : ledger.consecutiveSilentCount || 0;
        const clearCustomWake =
          isSelfWakeDue &&
          (!isImportantCustomWake ||
            (outcome !== "error" && outcome !== "delivery_failed"));
        const nextCustomWake = clearCustomWake
          ? null
          : isSelfWakeDue && activeCustomWake
            ? {
                scheduledAt: activeCustomWake.scheduledAt,
                note: activeCustomWake.note,
                createdAt: activeCustomWake.createdAt,
                priority: activeCustomWake.priority,
              }
            : ledger.customWake;
        this._updateLedgerEntry(activeUserId, {
          customWake: nextCustomWake,
          autoNextWakeAt: nextWakeAt,
          autoDeferredByInbound: false,
          consecutiveSilentCount: nextConsecutiveSilent,
          lastWakeAt: now,
          lastEventAt: now,
          lastAction,
          lastWakeSource: wakeSource,
          lastWakeOutcome: outcome,
          lastWakeReason: reason,
          lastWakeToolCalls: toolCallsSummary,
          lastWakeDelivery: normalizedDelivery,
          consecutiveErrors: nextConsecutiveErrors,
          lastErrorReason: nextErrorReason,
          lastHeartbeatAt: now,
          recentEvents: evUpdate.events,
          recentErrors: nextErrors,
          ...(isSelfWakeDue
            ? {
                lastSelfWakeNote: selfWakeNote,
                lastSelfWakeAt: now,
              }
            : {}),
        });
        this._logLine(outcome === "error" ? "error" : "info", "wake-loop/tick", {
          source: wakeSource,
          modelProfile: wakeModelProfile,
          outcome,
          ...(eventRawAction ? { rawAction: eventRawAction } : {}),
          ...(compactEventActivity ? { activity: compactEventActivity } : {}),
          ...(toolCallsSummary.length > 0 ? { toolCalls: toolCallsSummary } : {}),
          ...(toolRoundsUsed > 0 ? { toolRounds: toolRoundsUsed } : {}),
          ...(normalizedDelivery ? { delivery: normalizedDelivery } : {}),
          reason,
          scheduledAt: scheduledAtForEvent,
          nextWakeAt,
          durationMs,
          hasNote: Boolean(selfWakeNote),
        });
        if (this.snapshotStore && typeof this.snapshotStore.recordWake === "function") {
          this.snapshotStore.recordWake({
            at: now,
            userId: activeUserId,
            wakeSource,
            modelProfile: wakeModelProfile,
            toolRoundsUsed,
            toolCalls: toolCallsSummary,
            contextFields: {
              currentTimeText: formatDateTimeTextInTimeZone(now, wakeTimeZone),
              wakeSource,
              proactiveRemainingToday: wakeContextInput.proactiveRemainingToday,
              recentChatTurnsCount: recentChatLines.length,
              bedtimeChoiceHint,
              readingBooksCount: activeBooks.length,
              openLoopsCount: activeLoops.length,
              recentFragmentsCount: activeFragments.length,
              privateWorkspaceFilesCount: privateWorkspaceFiles.length,
            },
            modelOutput: {
              action:
                eventRawAction || (inferenceError ? "ERROR" : parsed ? "SILENT" : "PARSE_ERROR"),
              next_wake_minutes: parsed?.next_wake_minutes ?? nextMinutes,
              reason,
              activity: compactEventActivity,
              hasNote: Boolean(parsed?.note),
              hasMessage: Boolean(parsed?.message),
            },
            outcome,
            durationMs,
          });
        }
        if (nextConsecutiveErrors >= 3) {
          const wd = evaluateWakeWatchdog({
            enabled: cfg.enabled === true,
            now,
            quietStartHour: quietStart,
            quietEndHour: quietEnd,
            quietWakeMinute,
            timeZone: wakeTimeZone,
            sleepLockUntil: 0,
            lastWakeAt: now,
            lastHeartbeatAt: now,
            stateUpdatedAt: now,
            startedAt: this._startedAt,
            consecutiveErrors: nextConsecutiveErrors,
            lastErrorReason: nextErrorReason,
            nextWakeAt,
            watchdogGraceMinutes: cfg.watchdogGraceMinutes ?? 10,
            missedCount: state.watchdog_missed_count || 0,
          });
          this._emitWatchdogAlertLog(activeUserId, now, wd);
        }
      };

      // 每次真实唤醒均写入真实 presence_state 与 last_wake_at（严禁写入「在发呆」等敷衍空话）
      // 报错/解析失败且无本次新 activity 时，严禁沿用旧标签（尤其不把过期的「正在和对方聊天」改写为 wake_loop）
      const preservedToolDetail =
        toolPresenceUpdate &&
        (!rawActivity || rawActivity === toolPresenceUpdate.activity)
          ? toolPresenceUpdate.detail
          : "";
      if (rawActivity) {
        this._syncPresence(activeUserId, rawActivity, "wake_loop", now, preservedToolDetail);
      } else if ((hasValidToolActivity || !isWakeFailure) && nextActivity) {
        this._syncPresence(activeUserId, nextActivity, "wake_loop", now, preservedToolDetail);
      } else if (isWakeFailure && isStaleChatActivity) {
        const curPresence = this.store.getPresenceState(activeUserId);
        if (curPresence?.activity === "正在和对方聊天") {
          this.store.upsertPresenceState({
            user_id: activeUserId,
            activity: "",
            detail: "",
            source: "wake_loop_error",
            updated_at: now,
          });
        }
      }

      if (rawDecision === "LEAVE_NOTE") {
        const noteText = String(parsed?.note || "").trim();
        let fragmentId;
        if (noteText) {
          const added = this.store.addFragment(noteText, now, fragmentTtlDays);
          fragmentId = added.record.id;
        }
        const reason = noteText ? "记录一条内心碎片，暂不主动发消息" : "选择留白记念头，无正文";
        finalizeLedger("note", reason);
        this.store.upsertWakeState({
          ...state,
          activity: nextActivity,
          last_wake_at: now,
          next_wake_at: nextWakeAt,
          sleep_lock_until: 0,
          last_action: "LEAVE_NOTE",
          last_reason: reason,
          updated_at: now,
        });
        return {
          decision: "LEAVE_NOTE",
          output: "[SILENT]",
          lastWakeAt: now,
          nextWakeAt,
          activity: nextActivity,
          toolCalls: toolCallsSummary,
          fragmentId,
        };
      }

      if (rawDecision === "SPEAK" || rawDecision === "SPOKEN") {
        // 先剥离任何可能泄漏的 DSML/XML/JSON 工具载荷，再走标准出站清洗
        const rawStripped = detectAndStripRawToolPayload(String(parsed?.message || ""));
        const outbound = parseOutboundOutput(rawStripped.cleanText);
        if (outbound.type !== "silent" && outbound.text) {
          // 话术红线硬拦截：主动消息严禁提及“链子/定时/唤醒”或预告下次什么时候醒
          if (containsForbiddenProactiveWording(outbound.text)) {
            this.logger.warn(
              `[wake-loop] Blocked proactive message violating wording redline (rawAction=${rawActionToken || "SPEAK"}, length=${outbound.text.length}).`
            );
            const reason = "主动消息命中话术红线词被拦截";
            finalizeLedger("blocked_wording", reason, {
              lastAction: "BLOCKED_WORDING",
            });
            this.store.upsertWakeState({
              ...state,
              activity: nextActivity,
              last_wake_at: now,
              next_wake_at: nextWakeAt,
              sleep_lock_until: 0,
              last_action: "BLOCKED_WORDING",
              last_reason: reason,
              updated_at: now,
            });
            return {
              decision: "SILENT",
              output: "[SILENT]",
              lastWakeAt: now,
              nextWakeAt,
              activity: nextActivity,
              toolCalls: toolCallsSummary,
            };
          }
          // 防误扣保护：未配置投递回调或投递失败时，严禁扣除今日配额、严禁置位未读锁
          if (typeof this.onProactiveSpeak !== "function") {
            this.logger.warn(
              "[wake-loop] onProactiveSpeak not configured; skipping proactive send without deducting quota."
            );
            const reason = "未配置主动消息投递回调";
            finalizeLedger("no_callback", reason, {
              lastAction: "NO_CALLBACK",
            });
            this.store.upsertWakeState({
              ...state,
              activity: nextActivity,
              last_wake_at: now,
              next_wake_at: nextWakeAt,
              sleep_lock_until: 0,
              last_action: "NO_CALLBACK",
              last_reason: reason,
              updated_at: now,
            });
            return {
              decision: "SILENT",
              output: "[SILENT]",
              lastWakeAt: now,
              nextWakeAt,
              activity: nextActivity,
              toolCalls: toolCallsSummary,
            };
          }

          let delivered = false;
          let deliveryErrMsg = "";
          /** @type {import('../types.mjs').ProactiveDeliveryChannels | null} */
          let deliveryReceipt = null;
          try {
            const res = await this.onProactiveSpeak(outbound);
            if (res && typeof res === "object" && !Array.isArray(res)) {
              deliveryReceipt = normalizeWakeDelivery(res);
              delivered =
                typeof res.delivered === "boolean"
                  ? res.delivered
                  : Boolean(
                      deliveryReceipt?.webchat?.status === "sent" ||
                        deliveryReceipt?.feishu?.status === "sent"
                    );
            } else {
              delivered = res !== false;
            }
          } catch (err) {
            deliveryErrMsg = err instanceof Error ? err.message : String(err);
            this._logLine("error", "wake-loop/error", {
              source: wakeSource,
              code: "PROACTIVE_DELIVERY_FAILED",
              rawAction: rawActionToken,
              durationMs: getDurationMs(),
              message: deliveryErrMsg,
            });
            delivered = false;
          }

          if (!delivered) {
            const failedDetail = formatWakeDeliveryIssuesZh(deliveryReceipt, {
              includeDisabled: true,
            });
            const reason = deliveryErrMsg
              ? sanitizeWakeReason(`主动消息投递异常：${deliveryErrMsg}`)
              : failedDetail
                ? sanitizeWakeReason(`主动消息未送达（${failedDetail}）`)
                : "主动消息未送达任何通道";
            if (!deliveryErrMsg) {
              this._logLine("warn", "wake-loop/tick", {
                source: wakeSource,
                outcome: "delivery_failed",
                rawAction: rawActionToken,
                code: "PROACTIVE_NO_CHANNEL",
                ...(deliveryReceipt ? { delivery: deliveryReceipt } : {}),
                reason,
                durationMs: getDurationMs(),
              });
            }
            finalizeLedger("delivery_failed", reason, {
              lastAction: "DELIVERY_FAILED",
              delivery: deliveryReceipt,
              ...(deliveryErrMsg
                ? {
                    errorCode: "PROACTIVE_DELIVERY_FAILED",
                    errorMessage: deliveryErrMsg,
                  }
                : {}),
            });
            this.store.upsertWakeState({
              ...state,
              activity: nextActivity,
              last_wake_at: now,
              next_wake_at: nextWakeAt,
              sleep_lock_until: 0,
              last_proactive_unread: false,
              last_action: "DELIVERY_FAILED",
              last_reason: reason,
              updated_at: now,
            });
            return {
              decision: "SILENT",
              output: "[SILENT]",
              lastWakeAt: now,
              nextWakeAt,
              activity: nextActivity,
              toolCalls: toolCallsSummary,
              ...(deliveryReceipt ? { delivery: deliveryReceipt } : {}),
            };
          }

          const partialIssue = formatWakeDeliveryIssuesZh(deliveryReceipt, {
            includeDisabled: false,
          });
          const baseReason = isSelfWakeDue
            ? "按自排唤醒主动开口并送达"
            : "模型判定主动开口并成功送达";
          const reason = partialIssue
            ? sanitizeWakeReason(`${isSelfWakeDue ? "按自排唤醒主动开口" : "主动开口"}（${partialIssue}）`)
            : baseReason;
          finalizeLedger("spoken", reason, {
            lastAction: "SPEAK",
            delivery: deliveryReceipt,
          });
          this.store.upsertWakeState({
            ...state,
            activity: nextActivity,
            last_wake_at: now,
            next_wake_at: nextWakeAt,
            sleep_lock_until: 0,
            last_msg_at: now,
            proactive_count_today: state.proactive_count_today + 1,
            last_proactive_unread: true,
            last_action: "SPEAK",
            last_reason: reason,
            updated_at: now,
          });
          return {
            decision: "SPEAK",
            output: outbound.text,
            lastWakeAt: now,
            nextWakeAt,
            activity: nextActivity,
            toolCalls: toolCallsSummary,
            ...(deliveryReceipt ? { delivery: deliveryReceipt } : {}),
            action: outbound,
          };
        }

        const emptyReason = "主动消息清洗后为空被拦截";
        finalizeLedger("blocked_empty", emptyReason, {
          lastAction: "BLOCKED_EMPTY",
        });
        this.store.upsertWakeState({
          ...state,
          activity: nextActivity,
          last_wake_at: now,
          next_wake_at: nextWakeAt,
          sleep_lock_until: 0,
          last_action: "BLOCKED_EMPTY",
          last_reason: emptyReason,
          updated_at: now,
        });
        return {
          decision: "SILENT",
          output: "[SILENT]",
          lastWakeAt: now,
          nextWakeAt,
          activity: nextActivity,
          toolCalls: toolCallsSummary,
        };
      }

      // 默认 SILENT / 解析失败 / 推理异常：直接销毁现场，绝不污染主会话
      const defaultOutcome = inferenceError
        ? "error"
        : !parsed
          ? "parse_error"
          : "silent";
      const defaultLastAction = inferenceError
        ? "ERROR"
        : !parsed
          ? "PARSE_ERROR"
          : "SILENT";
      const defaultReason = inferenceError
        ? sanitizeWakeReason(`后台推理异常：${inferenceError}`)
        : parsed
          ? "安静待着（未发消息）"
          : "唤醒决策输出 JSON 解析失败";
      finalizeLedger(defaultOutcome, defaultReason, {
        lastAction: defaultLastAction,
        ...(inferenceError
          ? {
              errorCode: "WAKE_INFERENCE_FAILED",
              errorMessage: inferenceError,
            }
          : {}),
      });
      this.store.upsertWakeState({
        ...state,
        activity: nextActivity,
        last_wake_at: now,
        next_wake_at: nextWakeAt,
        sleep_lock_until: 0,
        last_action: defaultLastAction,
        last_reason: defaultReason,
        updated_at: now,
      });
      return {
        decision: "SILENT",
        output: "[SILENT]",
        lastWakeAt: now,
        nextWakeAt,
        activity: nextActivity,
        toolCalls: toolCallsSummary,
      };
    } finally {
      if (importantLockEntry) {
        if (this._activeImportantWakeByUser.get(activeUserId) === importantLockEntry) {
          this._activeImportantWakeByUser.delete(activeUserId);
        }
        importantLockEntry.resolve();
      }
    }
  }
}

/**
 * 启动轻量后台自唤醒轮询调度器（仅在 runtime.wakeLoop.enabled === true 时启动定时器）
 * @param {{
 *   wakeLoop: WakeLoopWorker,
 *   getRuntimeConfig: () => import('../types.mjs').RuntimeConfig,
 *   pollIntervalMs?: number,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 * @returns {{ timer: NodeJS.Timeout | null, stop: () => void }}
 */
export function startWakeLoopScheduler(opts) {
  const logger = opts.logger ?? console;
  const cfg = opts.getRuntimeConfig().wakeLoop ?? {};
  if (cfg.enabled !== true) {
    return { timer: null, stop() {} };
  }

  const intervalMs = Math.max(
    100,
    Number(opts.pollIntervalMs ?? cfg.pollIntervalMs ?? 60_000)
  );
  let running = false;

  const timer = setInterval(() => {
    if (running) return;
    if (opts.getRuntimeConfig().wakeLoop?.enabled !== true) return;
    running = true;
    try {
      opts.wakeLoop.checkWatchdog?.();
    } catch {
      // ignore watchdog check error
    }
    opts.wakeLoop
      .tick()
      .catch((err) => {
        logger.warn(
          `[wake-loop] scheduled tick error: ${err instanceof Error ? err.message : String(err)}`
        );
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();

  return {
    timer,
    stop() {
      clearInterval(timer);
    },
  };
}
