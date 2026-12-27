// @ts-check

import fs from "node:fs";
import { stripThinking } from "../llm/stream-guard.mjs";
import {
  DEFAULT_APP_TIMEZONE,
  formatHistoryTimeAnchor,
  getDatePartsInTimeZone,
  MAX_DEPTH2_CLOCK_LINE_CHARS,
  shouldAttachHistoryTimeAnchor,
} from "./clock.mjs";

export const UNKNOWN_STICKER_FENCE =
  "[不用提「表情包」三个字，也别说画面里画了什么，直接接这一下的情绪。]";

/** Depth-2 注入可用表情包名清单的默认上限 */
export const DEFAULT_MAX_INJECTED_STICKERS = 48;

/** Depth-2 单轮自动召回记忆注入总字符硬上限（放宽单条 3.5KB 原文同时严控总量防肿胀） */
export const DEFAULT_DEPTH2_MAX_MEMORY_CHARS = 4000;

/**
 * 格式化白名单可用表情包清单提示（列表非空时返回简短清单并按上限截断；空库时明确提示勿猜名）
 * @param {ReadonlyArray<string>} stickerNames
 * @param {number} [maxCount]
 * @returns {string}
 */
export function formatAvailableStickersHint(
  stickerNames,
  maxCount = DEFAULT_MAX_INJECTED_STICKERS
) {
  const cap = Math.max(1, Math.trunc(Number(maxCount) || DEFAULT_MAX_INJECTED_STICKERS));
  const uniqueNames = Array.from(
    new Set(
      (Array.isArray(stickerNames) ? stickerNames : [])
        .map((n) => cleanLine(String(n || ""), 32))
        .filter(Boolean)
    )
  );
  if (uniqueNames.length === 0) {
    return "当前暂无可用表情包，勿强行输出 [sticker: ...] 猜名";
  }
  if (uniqueNames.length <= cap) {
    return `可用表情包名：${uniqueNames.join("、")}`;
  }
  return `可用表情包名：${uniqueNames.slice(0, cap).join("、")}（共 ${uniqueNames.length} 个，仅列前 ${cap} 个）`;
}

/**
 * 格式化当前目标时区日期、星期与时间锚点（默认 Asia/Shanghai，用于 Depth-2 注入，防止模型误判日期）
 * @param {number} nowMs
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatCurrentDateTimeAnchor(nowMs, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(nowMs, timeZone);
  if (!p) return "";
  const weekday = p.weekday ? p.weekday.replace(/^周/, "星期") : "";
  const hh = String(p.hour).padStart(2, "0");
  const mm = String(p.minute).padStart(2, "0");
  return `${p.year}年${p.month}月${p.day}日 ${weekday} ${hh}:${mm}`;
}

/**
 * 深夜环境时间软提示（默认 22:30 后至凌晨 06:00 前）：
 * 仅客观告知当前已入夜，严禁写死或强制 [voice: 轻声]，由模型按聊天氛围自主拿捏语气。
 *
 * @param {number} nowMs
 * @param {import('../types.mjs').WakeLoopConfig | undefined} [wakeCfg]
 * @returns {string}
 */
export function buildLateNightAmbientHint(nowMs, wakeCfg) {
  const startHour = wakeCfg?.lateNightHintStartHour ?? 22;
  const startMinute = wakeCfg?.lateNightHintStartMinute ?? 30;
  const p = getDatePartsInTimeZone(nowMs, wakeCfg?.timezone);
  if (!p) return "";
  const h = p.hour;
  const m = p.minute;

  const isLateEvening = h > startHour || (h === startHour && m >= startMinute);
  const isEarlyMorning = h >= 0 && h < 6;
  if (!isLateEvening && !isEarlyMorning) {
    return "";
  }
  const hh = String(h).padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  return `现在已经是 ${hh}:${mm}，夜深了，语气节奏是否放轻由你根据当下谈话氛围自主拿捏。`;
}

const WAKE_OUTCOME_LABELS_ZH = {
  silent: "静默",
  note: "留白",
  spoken: "已开口",
  chat_collision_skip: "聊天中跳过",
  cooldown_skip: "冷却跳过",
  quiet_skip: "静默跳过",
  unread_skip: "未读跳过",
  yield_important: "让路重要排期",
  blocked_wording: "红线拦截",
  blocked_empty: "空正文拦截",
  delivery_failed: "投递失败",
  no_callback: "无投递回调",
  parse_error: "解析失败",
  error: "异常",
};

/**
 * 格式化极简的自身作息与家里状态脉搏（控制在约 50~90 字以内，零膨胀）
 * @param {{
 *   wakeEnabled?: boolean,
 *   nextWakeAt?: number,
 *   nextWakeSource?: 'auto' | 'self' | string,
 *   deferredByInbound?: boolean,
 *   lastWakeAt?: number,
 *   lastEventAt?: number,
 *   lastWakeOutcome?: string,
 *   queuedWakeCount?: number,
 *   wakeNote?: string,
 *   cdpStatus?: 'online' | 'offline' | 'disabled' | 'unknown',
 *   bookCount?: number,
 *   memoryStatus?: 'online' | 'offline' | 'disabled' | 'unknown',
 *   timeZone?: string
 * }} pulse
 * @returns {string}
 */
export function formatSelfPulseHint(pulse) {
  if (!pulse || typeof pulse !== "object") return "";
  const fmtClock = (/** @type {number | undefined} */ ts) => {
    const p = getDatePartsInTimeZone(ts, pulse.timeZone);
    if (!p) return "";
    return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  };

  /** @type {string[]} */
  const wakeParts = [];
  if (pulse.wakeEnabled === false) {
    wakeParts.push("作息暂停");
  } else {
    const nextClock = fmtClock(pulse.nextWakeAt);
    const src = pulse.nextWakeSource === "self" ? "自排" : "自动";
    if (nextClock) {
      wakeParts.push(`下次${nextClock}(${src})`);
    } else {
      wakeParts.push(`下次待定(${src})`);
    }
  }

  const outcomeKey = String(pulse.lastWakeOutcome || "").trim().toLowerCase();
  const isSkipOutcome =
    outcomeKey === "chat_collision_skip" ||
    outcomeKey === "cooldown_skip" ||
    outcomeKey === "quiet_skip" ||
    outcomeKey === "unread_skip" ||
    outcomeKey === "yield_important";
  const lastClock = fmtClock(
    isSkipOutcome ? pulse.lastEventAt || pulse.lastWakeAt : pulse.lastWakeAt || pulse.lastEventAt
  );
  const outcomeLabel =
    /** @type {Record<string, string>} */ (WAKE_OUTCOME_LABELS_ZH)[outcomeKey] || "";
  if (lastClock && outcomeLabel) {
    wakeParts.push(`上次${lastClock}${outcomeLabel}`);
  } else if (outcomeLabel) {
    wakeParts.push(`上次${outcomeLabel}`);
  }

  const qCount = pulse.queuedWakeCount ? 1 : 0;
  wakeParts.push(`自排${qCount}/1条`);

  const shortNote = cleanLine(pulse.wakeNote || "", 20);
  if (shortNote) {
    wakeParts.push(`便签「${shortNote}」`);
  }

  /** @type {string[]} */
  const homeParts = [];
  if (pulse.cdpStatus === "online") homeParts.push("浏览器在线");
  else if (pulse.cdpStatus === "offline") homeParts.push("浏览器离线");

  if (typeof pulse.bookCount === "number" && Number.isFinite(pulse.bookCount)) {
    homeParts.push(`书架${Math.max(0, Math.trunc(pulse.bookCount))}本`);
  }

  if (pulse.memoryStatus === "online") homeParts.push("记忆库在线");
  else if (pulse.memoryStatus === "offline") homeParts.push("记忆库离线");

  const wakeSegment = wakeParts.join("，");
  const homeSegment = homeParts.length > 0 ? `家里：${homeParts.join("、")}` : "";
  const combined = [wakeSegment, homeSegment].filter(Boolean).join("；");
  return cleanLine(combined, 96);
}

/**
 * 格式化极简脱敏的长期记忆库总览脉搏：仅含总条数与最近更新日期（MM-DD），
 * 严禁把具体用药名、体检指标、病名或任何私事细节常驻挂进每轮概览行；空库/离线优雅降级。
 * 例：共 14 条（12-09 有更新）
 *
 * @param {{
 *   ok?: boolean,
 *   configured?: boolean,
 *   total?: number,
 *   latestDate?: string,
 *   updatedAt?: string | number,
 *   items?: ReadonlyArray<{ shortDate?: string, date?: string }>,
 *   timeZone?: string | null
 * } | null | undefined} overview
 * @param {string | null | undefined} [timeZone]
 * @returns {string}
 */
export function formatMemoryOverviewHint(overview, timeZone) {
  if (!overview || typeof overview !== "object") return "";
  if (overview.ok === false || overview.configured === false) return "";

  const tz = timeZone || overview.timeZone || DEFAULT_APP_TIMEZONE;
  const items = Array.isArray(overview.items) ? overview.items : [];
  const rawTotal = Number(overview.total);
  const total =
    Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.trunc(rawTotal) : items.length;

  if (total === 0 && items.length === 0) {
    return "共 0 条";
  }

  /**
   * @param {unknown} raw
   * @returns {{ sortKey: string, shortDate: string } | null}
   */
  const extractDateMeta = (raw) => {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      const ms = raw < 1e12 ? raw * 1000 : raw;
      const p = getDatePartsInTimeZone(ms, tz);
      if (!p) return null;
      const y = String(p.year);
      const m = String(p.month).padStart(2, "0");
      const day = String(p.day).padStart(2, "0");
      return { sortKey: `${y}-${m}-${day}`, shortDate: `${m}-${day}` };
    }
    const s = String(raw || "").trim();
    if (!s) return null;
    const ymd = s.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (ymd) {
      const y = ymd[1];
      const m = ymd[2].padStart(2, "0");
      const d = ymd[3].padStart(2, "0");
      return { sortKey: `${y}-${m}-${d}`, shortDate: `${m}-${d}` };
    }
    const md = s.match(/^(\d{1,2})[-/.](\d{1,2})$/);
    if (md) {
      const m = md[1].padStart(2, "0");
      const d = md[2].padStart(2, "0");
      return { sortKey: `0000-${m}-${d}`, shortDate: `${m}-${d}` };
    }
    return null;
  };

  /** @type {Array<{ sortKey: string, shortDate: string }>} */
  const candidates = [];
  const topMeta = extractDateMeta(overview.latestDate ?? overview.updatedAt);
  if (topMeta) candidates.push(topMeta);
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const m = extractDateMeta(item.date || item.shortDate);
    if (m) candidates.push(m);
  }

  let latestShortDate = "";
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
    latestShortDate = candidates[0].shortDate;
  }

  if (latestShortDate) {
    return `共 ${total} 条（${latestShortDate} 有更新）`;
  }
  return `共 ${total} 条`;
}

/**
 * 清理单条注入文本为单行精简文本
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
function cleanLine(text, maxChars = 180) {
  const compact = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

/**
 * 加载静态前缀素材（核心人设底色 + 宿主行为手册 + 少样本对话）
 * 字节级锁定顶部 Prefix Cache，严禁在顶部插入动态变量
 *
 * @param {{
 *   coreMdPath: string,
 *   fallbackCoreMdPath?: string,
 *   hostManualPath: string,
 *   fewShotPath: string
 * }} paths
 * @returns {{
 *   staticMessages: ReadonlyArray<import('../types.mjs').PromptMessage>,
 *   coreSourcePath: string
 * }}
 */
export function loadStaticPrefix(paths, opts = {}) {
  const logger = opts.logger ?? console;
  let coreSourcePath = paths.coreMdPath;
  if (!fs.existsSync(coreSourcePath)) {
    if (paths.fallbackCoreMdPath && fs.existsSync(paths.fallbackCoreMdPath)) {
      coreSourcePath = paths.fallbackCoreMdPath;
    } else {
      throw new Error(
        `Persona core file not found: ${paths.coreMdPath}` +
          (paths.fallbackCoreMdPath ? ` (fallback: ${paths.fallbackCoreMdPath})` : "")
      );
    }
  }

  const coreMd = fs.readFileSync(coreSourcePath, "utf8").trim();

  let hostManual = "";
  if (paths.hostManualPath && fs.existsSync(paths.hostManualPath)) {
    hostManual = fs.readFileSync(paths.hostManualPath, "utf8").trim();
  } else {
    logger?.info?.(
      `[persona] Host manual not found (${paths.hostManualPath || "unset"}); continuing without host manual.`
    );
  }

  /** @type {import('../types.mjs').FewShotPair[]} */
  let fewShots = [];
  let resolvedFewShotPath = "";
  if (paths.fewShotPath && fs.existsSync(paths.fewShotPath)) {
    resolvedFewShotPath = paths.fewShotPath;
  } else if (paths.fewShotPath) {
    const exampleCandidate = paths.fewShotPath.endsWith(".json")
      ? paths.fewShotPath.replace(/\.json$/i, ".example.json")
      : `${paths.fewShotPath}.example`;
    if (exampleCandidate !== paths.fewShotPath && fs.existsSync(exampleCandidate)) {
      resolvedFewShotPath = exampleCandidate;
      logger?.info?.(
        `[persona] Few-shots file not found (${paths.fewShotPath}); falling back to ${exampleCandidate}.`
      );
    } else {
      logger?.info?.(
        `[persona] Few-shots file not found (${paths.fewShotPath}); continuing with empty few-shots.`
      );
    }
  }
  if (resolvedFewShotPath) {
    try {
      const parsedFewShots = JSON.parse(fs.readFileSync(resolvedFewShotPath, "utf8"));
      if (Array.isArray(parsedFewShots)) {
        fewShots = parsedFewShots;
      }
    } catch (err) {
      logger?.warn?.(
        `[persona] Failed to parse few-shots (${resolvedFewShotPath}); continuing with empty few-shots: ${err instanceof Error ? err.message : String(err)}`
      );
      fewShots = [];
    }
  }

  const combinedSystem = [coreMd, hostManual].filter(Boolean).join("\n\n---\n\n");

  /** @type {import('../types.mjs').PromptMessage[]} */
  const staticMessages = [
    Object.freeze({ role: "system", content: combinedSystem }),
  ];

  if (Array.isArray(fewShots)) {
    for (const pair of fewShots) {
      if (pair && typeof pair.user === "string" && typeof pair.assistant === "string") {
        staticMessages.push(
          Object.freeze({ role: "user", content: pair.user }),
          Object.freeze({ role: "assistant", content: pair.assistant })
        );
      }
    }
  }

  return {
    staticMessages: Object.freeze(staticMessages),
    coreSourcePath,
    coreMd,
  };
}

/**
 * 按预算裁剪并格式化 Depth-2 动态提示内容
 * 风格极短且像“突然想起”，绝不写成命令清单
 *
 * @param {import('../types.mjs').Depth2Payload | null | undefined} payload
 * @param {import('../types.mjs').DepthInjectionConfig} config
 * @returns {{ content: string | null, counts: { memories: number, openLoops: number, verbalHabits: number }, memoryChars: number }}
 */
export function formatDepth2Content(payload, config) {
  if (!payload) {
    return {
      content: null,
      counts: { memories: 0, openLoops: 0, verbalHabits: 0 },
      memoryChars: 0,
    };
  }

  const maxMemories = Math.max(0, config.maxMemories ?? 2);
  const maxMemoryChars = Math.max(
    0,
    Math.trunc(Number(config.maxMemoryChars) || DEFAULT_DEPTH2_MAX_MEMORY_CHARS)
  );
  const maxOpenLoops = Math.max(0, config.maxOpenLoops ?? 3);
  const maxVerbalHabits = Math.max(0, config.maxVerbalHabits ?? 2);

  const currentDateTime = cleanLine(
    payload.currentDateTime || "",
    MAX_DEPTH2_CLOCK_LINE_CHARS
  );
  const activity = cleanLine(payload.currentActivity || "", 120);
  const openLoops = (payload.openLoops || [])
    .filter((x) => {
      if (x && typeof x === "object") {
        const st = String(/** @type {any} */ (x).status || "").toLowerCase();
        return st !== "dropped" && st !== "archived" && st !== "cancelled" && st !== "closed" && st !== "expired";
      }
      return true;
    })
    .map((x) => cleanLine(typeof x === "string" ? x : String(/** @type {any} */ (x)?.summary || /** @type {any} */ (x)?.content || ""), 120))
    .filter(Boolean)
    .slice(0, maxOpenLoops);

  // 放宽单条原文（可完整装下 3.5KB 原话）同时严控单轮总字符硬上限（默认 4000 字）防 Depth-2 肿胀
  /** @type {string[]} */
  const memories = [];
  let memoryChars = 0;
  for (const rawItem of payload.recalledMemories || []) {
    if (memories.length >= maxMemories) break;
    const remaining = maxMemoryChars - memoryChars;
    if (remaining <= 0) break;
    const compact = String(rawItem || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!compact) continue;
    if (compact.length <= remaining) {
      memories.push(compact);
      memoryChars += compact.length;
    } else if (memories.length === 0 || remaining >= 80) {
      const clipped = `${compact.slice(0, Math.max(1, remaining - 1))}…`;
      memories.push(clipped);
      memoryChars += clipped.length;
      break;
    } else {
      break;
    }
  }
  const habits = (payload.verbalHabits || [])
    .map((x) => {
      if (x && typeof x === "object") {
        const obj = /** @type {any} */ (x);
        const rawText = String(obj.content || "").trim();
        if (!rawText) return "";
        if (obj.kind === "cooldown") {
          const repl = String(obj.replacement || "").trim();
          const line = repl
            ? `最近少用「${rawText}」，可换用「${repl}」`
            : `最近少用「${rawText}」`;
          return cleanLine(line, 120);
        }
        return cleanLine(rawText, 120);
      }
      return cleanLine(x, 120);
    })
    .filter(Boolean)
    .slice(0, maxVerbalHabits);
  const fragments = (payload.fragments || [])
    .map((x) => cleanLine(x, 140))
    .filter(Boolean)
    .slice(0, 2);
  const lingeringNotes = (payload.lingeringNotes || [])
    .filter((x) => {
      if (x && typeof x === "object") {
        const st = String(/** @type {any} */ (x).status || "").toLowerCase();
        return st !== "dropped" && st !== "archived" && st !== "cancelled" && st !== "resolved";
      }
      return true;
    })
    .map((x) => cleanLine(typeof x === "string" ? x : String(/** @type {any} */ (x)?.content || ""), 120))
    .filter(Boolean)
    .slice(0, Math.max(0, config.maxLingeringNotes ?? 2));
  const milestones = (payload.milestones || [])
    .map((x) => cleanLine(x, 120))
    .filter(Boolean)
    .slice(0, 2);
  const ambientTimeHint = cleanLine(payload.ambientTimeHint || "", 120);
  const availableStickersHint = Array.isArray(payload.availableStickers)
    ? formatAvailableStickersHint(
        payload.availableStickers,
        config.maxStickers ?? DEFAULT_MAX_INJECTED_STICKERS
      )
    : "";
  const honestNotices = (payload.honestNotices || [])
    .map((x) => cleanLine(x, 180))
    .filter(Boolean)
    .slice(0, 3);
  const deliveryReceipts = (payload.deliveryReceipts || [])
    .map((x) => cleanLine(x, 160))
    .filter(Boolean)
    .slice(0, 2);
  const selfPulse = cleanLine(payload.selfPulse || "", 100);
  const memoryOverview = cleanLine(payload.memoryOverview || "", 120);
  const lorebookHints = (payload.lorebookHints || [])
    .map((x) => cleanLine(x, 160))
    .filter(Boolean)
    .slice(0, 3);
  const butlerHint = cleanLine(payload.butlerHint || "", 120);

  /** @type {string[]} */
  const lines = [];
  if (currentDateTime) {
    lines.push(`- 当前时间（本轮以此为准，不依赖历史锚点）: ${currentDateTime}`);
  }
  if (activity) lines.push(`- 此刻：${activity}`);
  if (selfPulse) lines.push(`- 作息与家里：${selfPulse}`);
  if (memoryOverview) lines.push(`- 记忆库：${memoryOverview}`);
  if (ambientTimeHint) lines.push(`- 时间氛围：${ambientTimeHint}`);
  if (milestones.length > 0) lines.push(`- 重要日子：${milestones.join("；")}`);
  if (openLoops.length > 0) lines.push(`- 挂着的活：${openLoops.join("；")}`);
  if (lingeringNotes.length > 0) lines.push(`- 顺手惦记：${lingeringNotes.join("；")}`);
  if (memories.length > 0) lines.push(`- 突然想起：${memories.join(" / ")}`);
  if (habits.length > 0) lines.push(`- 近期口头约定：${habits.join("；")}`);
  if (fragments.length > 0) lines.push(`- 刚掠过的念头：${fragments.join("；")}`);
  if (lorebookHints.length > 0) lines.push(`- 场景暗语：${lorebookHints.join("；")}`);
  if (butlerHint) lines.push(`- 顺手留意：${butlerHint}`);
  if (availableStickersHint) lines.push(`- 表情包库：${availableStickersHint}`);
  if (deliveryReceipts.length > 0) {
    lines.push(`- 发送回执：${deliveryReceipts.join("；")}`);
  }
  if (honestNotices.length > 0) {
    lines.push(
      `- 系统状态（请如实告知用户，绝不隐瞒或假装已完成）：${honestNotices.join("；")}`
    );
  }

  if (lines.length === 0) {
    return {
      content: null,
      counts: { memories: 0, openLoops: 0, verbalHabits: 0 },
      memoryChars: 0,
    };
  }

  return {
    content: `（随手想起的几件事，自然接话即可，不必刻意提及）\n${lines.join("\n")}`,
    counts: {
      memories: memories.length,
      openLoops: openLoops.length,
      verbalHabits: habits.length,
    },
    memoryChars,
  };
}

/**
 * 拼装最终发给主聊模型的 messages 数组：
 * [锁定静态前缀] + [干净历史对话] + [Depth-2 system 注入于 messages[length - 2] 之前] + [末尾 2 条消息]
 *
 * 边界保证：
 * - 绝不把 Depth-2 插进静态前缀内部（确保 Prefix Cache 字节级锁定）；
 * - 历史中 assistant 消息按 stripHistoryThinking 剥离 <think>；
 * - 当对话消息 >= positionFromEnd 时，精确插在 messages[messages.length - positionFromEnd] 之前。
 *
 * @param {{
 *   staticMessages: ReadonlyArray<import('../types.mjs').PromptMessage>,
 *   conversationMessages: Array<{ role: 'user'|'assistant', content: string, created_at?: number }>,
 *   depth2Payload?: import('../types.mjs').Depth2Payload | null,
 *   depthConfig: import('../types.mjs').DepthInjectionConfig,
 *   stripHistoryThinking?: boolean,
 *   ephemeralImages?: ReadonlyArray<import('../types.mjs').EphemeralImageInput>,
 *   historyAnchorGapMinutes?: number,
 *   timeZone?: string
 * }} params
 * @returns {{
 *   messages: import('../types.mjs').PromptMessage[],
 *   depth2InsertedAt: number | null,
 *   depth2Counts: { memories: number, openLoops: number, verbalHabits: number },
 *   depth2MemoryChars: number,
 *   attachedHistoryAnchors: string[]
 * }}
 */
export function assemblePromptMessages(params) {
  const {
    staticMessages,
    conversationMessages,
    depth2Payload,
    depthConfig,
    stripHistoryThinking = true,
    ephemeralImages,
    historyAnchorGapMinutes = 15,
    timeZone = DEFAULT_APP_TIMEZONE,
  } = params;

  /** @type {import('../types.mjs').PromptMessage[]} */
  const cleanConversation = [];
  /** @type {string[]} */
  const attachedHistoryAnchors = [];
  /** @type {number | null} */
  let prevCreatedAt = null;
  const lastConvIdx = conversationMessages.length - 1;
  for (let i = 0; i < conversationMessages.length; i += 1) {
    const msg = conversationMessages[i];
    let content =
      msg.role === "assistant" && stripHistoryThinking
        ? stripThinking(msg.content)
        : msg.content;
    if (!content) continue;
    const currCreatedAt =
      typeof msg.created_at === "number" && Number.isFinite(msg.created_at) && msg.created_at > 0
        ? msg.created_at
        : null;
    // 跳过最后一条当轮 user 消息：只给真正的历史消息挂静态时间锚点，严禁把 created_at = turnNow 的当轮消息当历史消息贴锚点
    const isCurrentTurnUser = i === lastConvIdx && msg.role === "user";
    if (
      !isCurrentTurnUser &&
      prevCreatedAt !== null &&
      currCreatedAt !== null &&
      shouldAttachHistoryTimeAnchor(prevCreatedAt, currCreatedAt, historyAnchorGapMinutes, timeZone)
    ) {
      const anchor = formatHistoryTimeAnchor(prevCreatedAt, currCreatedAt, timeZone);
      if (anchor && !content.startsWith(anchor)) {
        content = `${anchor}\n${content}`;
        attachedHistoryAnchors.push(anchor);
      }
    }
    if (currCreatedAt !== null) {
      prevCreatedAt = currCreatedAt;
    }
    cleanConversation.push({
      role: msg.role,
      content,
    });
  }

  // 当轮 ephemeralImage：仅在当前这一轮的末尾 user 消息中注入多模态 image_url，
  // 历史对话与静态前缀保持纯文本，严禁污染 Prefix Cache 或后续轮次
  const validEphemeralImages = Array.isArray(ephemeralImages)
    ? ephemeralImages.filter((img) => img && typeof img.dataUrl === "string" && img.dataUrl.startsWith("data:image/"))
    : [];
  if (validEphemeralImages.length > 0 && cleanConversation.length > 0) {
    const lastIdx = cleanConversation.length - 1;
    const lastMsg = cleanConversation[lastIdx];
    if (lastMsg.role === "user" && typeof lastMsg.content === "string") {
      const hasStickerImage = validEphemeralImages.some((img) => img.isSticker === true);
      const userTextWithFence =
        hasStickerImage && !lastMsg.content.includes(UNKNOWN_STICKER_FENCE)
          ? `${UNKNOWN_STICKER_FENCE}\n${lastMsg.content}`
          : lastMsg.content;
      /** @type {string[]} */
      const refLabels = [];
      let nonStickerIdx = 0;
      for (const img of validEphemeralImages) {
        if (img.isSticker !== true && img.refId) {
          nonStickerIdx += 1;
          const idxLabel =
            typeof img.refIndex === "number" && img.refIndex > 0 ? img.refIndex : nonStickerIdx;
          refLabels.push(`[参考图${idxLabel}: ${img.refId}]`);
        }
      }
      /** @type {import('../types.mjs').PromptContentPart[]} */
      const parts = [
        { type: "text", text: userTextWithFence },
        ...validEphemeralImages.map((img) => ({
          type: /** @type {'image_url'} */ ("image_url"),
          image_url: { url: img.dataUrl },
        })),
        ...(refLabels.length > 0
          ? [{ type: /** @type {'text'} */ ("text"), text: refLabels.join(" ") }]
          : []),
      ];
      cleanConversation[lastIdx] = {
        role: "user",
        content: parts,
      };
    }
  }

  /** @type {import('../types.mjs').PromptMessage[]} */
  const assembled = [
    ...staticMessages.map((m) => ({ role: m.role, content: m.content })),
    ...cleanConversation,
  ];

  const { content: depth2Text, counts, memoryChars } = formatDepth2Content(
    depth2Payload,
    depthConfig
  );

  if (!depth2Text) {
    return {
      messages: assembled,
      depth2InsertedAt: null,
      depth2Counts: counts,
      depth2MemoryChars: 0,
      attachedHistoryAnchors,
    };
  }

  const posFromEnd = Math.max(0, depthConfig.positionFromEnd ?? 2);
  const rawIndex = assembled.length - posFromEnd;
  const insertIndex = Math.max(staticMessages.length, rawIndex);

  /** @type {import('../types.mjs').PromptMessage} */
  const depth2Msg = {
    role: depthConfig.role || "system",
    content: depth2Text,
  };

  assembled.splice(insertIndex, 0, depth2Msg);

  return {
    messages: assembled,
    depth2InsertedAt: insertIndex,
    depth2Counts: counts,
    depth2MemoryChars: memoryChars,
    attachedHistoryAnchors,
  };
}
