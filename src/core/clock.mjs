// @ts-check

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 历史消息静态时间锚点的默认间隔阈值（15 分钟） */
export const DEFAULT_HISTORY_ANCHOR_GAP_MINUTES = 15;

/** Depth-2「当前时间」扩展行的字数硬上限（为实醒+跳过双时间留足预算避免截断） */
export const MAX_DEPTH2_CLOCK_LINE_CHARS = 120;

const SHORT_WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** @type {Readonly<Record<string, string>>} */
const WAKE_OUTCOME_SHORT_ZH = Object.freeze({
  silent: "静默",
  note: "留白",
  spoken: "开口",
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
});

const BEIJING_OFFSET_MS = 8 * HOUR_MS;

/** 宿主默认业务时区（用于静默期、睡眠锁、自然日计数等无歧义判定） */
export const DEFAULT_APP_TIMEZONE = "Asia/Shanghai";

/** @type {Map<string, Intl.DateTimeFormat>} */
const DATE_TIME_FORMATTER_CACHE = new Map();

/**
 * 判断时区标识是否等价于固定 UTC+8（北京时间，无夏令时；不含按 IANA 走 UTC+6 的 Asia/Urumqi）
 * @param {string} tz
 * @returns {boolean}
 */
export function isFixedUtcPlus8TimeZone(tz) {
  return (
    tz === "Asia/Shanghai" ||
    tz === "Asia/Chongqing" ||
    tz === "Asia/Harbin" ||
    tz === "UTC+8" ||
    tz === "+08:00"
  );
}

/**
 * 获取缓存的 Intl.DateTimeFormat（统一走 IANA 时区数据库）
 * @param {string} tz
 * @returns {Intl.DateTimeFormat}
 */
function getDateTimeFormatter(tz) {
  let fmt = DATE_TIME_FORMATTER_CACHE.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    DATE_TIME_FORMATTER_CACHE.set(tz, fmt);
  }
  return fmt;
}

/**
 * 获取指定时间戳在北京时间（UTC+8）下的年月日、星期与时分秒
 * @param {number | null | undefined} ts
 * @returns {{ year: number, month: number, day: number, weekday: string, weekdayIndex: number, hour: number, minute: number, second: number } | null}
 */
export function getBeijingDateParts(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n + BEIJING_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return null;
  const weekdayIndex = d.getUTCDay();
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    weekday: SHORT_WEEKDAYS_ZH[weekdayIndex] || "",
    weekdayIndex,
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/**
 * 获取指定时间戳在目标 IANA 时区（默认 Asia/Shanghai）下的年月日、星期与时分秒
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {{ year: number, month: number, day: number, weekday: string, weekdayIndex: number, hour: number, minute: number, second: number } | null}
 */
export function getDatePartsInTimeZone(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const tz = String(timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  if (isFixedUtcPlus8TimeZone(tz)) {
    return getBeijingDateParts(n);
  }
  try {
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return null;
    const parts = getDateTimeFormatter(tz).formatToParts(d);
    let year = 0;
    let month = 0;
    let day = 0;
    let hour = 0;
    let minute = 0;
    let second = 0;
    for (const part of parts) {
      switch (part.type) {
        case "year":
          year = Number(part.value);
          break;
        case "month":
          month = Number(part.value);
          break;
        case "day":
          day = Number(part.value);
          break;
        case "hour":
          hour = Number(part.value);
          break;
        case "minute":
          minute = Number(part.value);
          break;
        case "second":
          second = Number(part.value);
          break;
        default:
          break;
      }
    }
    if (hour === 24) hour = 0;
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day) || !year || !month || !day) {
      return getBeijingDateParts(n);
    }
    const weekdayIndex = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return {
      year,
      month,
      day,
      weekday: SHORT_WEEKDAYS_ZH[weekdayIndex] || "",
      weekdayIndex,
      hour: Number.isFinite(hour) ? hour : 0,
      minute: Number.isFinite(minute) ? minute : 0,
      second: Number.isFinite(second) ? second : 0,
    };
  } catch {
    return getBeijingDateParts(n);
  }
}

/**
 * 计算目标 IANA 时区在指定 UTC 毫秒时刻相对 UTC 的偏移量（毫秒）
 * @param {number} utcMs
 * @param {string} [timeZone]
 * @returns {number}
 */
export function getOffsetMsAt(utcMs, timeZone = DEFAULT_APP_TIMEZONE) {
  const secAlignedUtcMs = Math.floor(utcMs / 1000) * 1000;
  const p = getDatePartsInTimeZone(secAlignedUtcMs, timeZone);
  if (!p) return 0;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - secAlignedUtcMs;
}

const OFFSET_SAMPLE_HOURS = [-36, -18, -6, 0, 6, 18, 36];

/**
 * 将目标 IANA 时区下的墙钟时间解析为候选 UTC 毫秒值（升序）：
 * - 正常时刻返回 1 个精确值；
 * - 秋令时回拨重钟点返回 2 个精确值（升序）；
 * - 春令时跳变缺口返回缺口后首个有效整秒时刻 `[firstValidUtcMs]`。
 *
 * @param {number} year
 * @param {number} month 1~12
 * @param {number} day 1~31（支持溢出日如 day + 1，自动按 UTC 日历归一化）
 * @param {number} [hour]
 * @param {number} [minute]
 * @param {number} [second]
 * @param {string} [timeZone]
 * @returns {number[]}
 */
export function getWallClockCandidatesUtcMs(
  year,
  month,
  day,
  hour = 0,
  minute = 0,
  second = 0,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const tz = String(timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  const naive = Date.UTC(year, month - 1, day, hour, minute, second);
  if (isFixedUtcPlus8TimeZone(tz)) {
    return [naive - BEIJING_OFFSET_MS];
  }

  const norm = new Date(naive);
  const normY = norm.getUTCFullYear();
  const normM = norm.getUTCMonth() + 1;
  const normD = norm.getUTCDate();
  const normH = norm.getUTCHours();
  const normMin = norm.getUTCMinutes();
  const normSec = norm.getUTCSeconds();

  /** @type {Set<number>} */
  const offsetSet = new Set();
  for (const dh of OFFSET_SAMPLE_HOURS) {
    offsetSet.add(getOffsetMsAt(naive + dh * HOUR_MS, tz));
  }
  const offsets = Array.from(offsetSet).sort((a, b) => a - b);

  /** @type {Set<number>} */
  const exactSet = new Set();
  for (const off of offsets) {
    const cand = naive - off;
    const p = getDatePartsInTimeZone(cand, tz);
    if (
      p &&
      p.year === normY &&
      p.month === normM &&
      p.day === normD &&
      p.hour === normH &&
      p.minute === normMin &&
      p.second === normSec
    ) {
      exactSet.add(cand);
    }
  }

  if (exactSet.size > 0) {
    return Array.from(exactSet).sort((a, b) => a - b);
  }

  // 春令时跳变缺口：先按 15 分钟粗扫找到首个 >= 目标墙钟的时刻，再秒级二分定位首个有效时刻
  const lo = naive - Math.max(...offsets) - MINUTE_MS;
  const hi = naive - Math.min(...offsets) + MINUTE_MS;
  const stepMs = 15 * MINUTE_MS;

  /**
   * @param {number} utcMs
   * @returns {boolean}
   */
  const isAtOrAfterTarget = (utcMs) => {
    const p = getDatePartsInTimeZone(utcMs, tz);
    if (!p) return false;
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) >= naive;
  };

  let foundT = hi;
  for (let t = lo; t <= hi; t += stepMs) {
    if (isAtOrAfterTarget(t)) {
      foundT = t;
      break;
    }
  }

  let a = Math.max(lo, foundT - stepMs);
  let b = foundT;
  while (a < b) {
    const mid = Math.floor((a + b) / 2000) * 1000;
    if (isAtOrAfterTarget(mid)) {
      b = mid;
    } else {
      a = mid + 1000;
    }
  }
  return [a];
}

/**
 * 将目标时区（默认 Asia/Shanghai）下的墙上时钟 (year, month[1..12], day, hour, minute, second, ms) 转换为 UTC 毫秒时间戳：
 * - 秋令时回拨重钟点取首次出现；
 * - 春令时跳变缺口取缺口后首个有效时刻。
 * 兼容 7 参数 `(y, m, d, h, min, sec, timeZone)` 与 8 参数 `(y, m, d, h, min, sec, ms, timeZone)` 调用。
 *
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @param {number} [hour]
 * @param {number} [minute]
 * @param {number} [second]
 * @param {number | string} [ms]
 * @param {string} [timeZone]
 * @returns {number}
 */
export function wallClockToUtcMs(
  year,
  month,
  day,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const effectiveTz = typeof ms === "string" ? ms : timeZone;
  const effectiveMs = typeof ms === "number" && Number.isFinite(ms) ? ms : 0;
  return (
    getWallClockCandidatesUtcMs(year, month, day, hour, minute, second, effectiveTz)[0] +
    effectiveMs
  );
}

/**
 * 计算目标时区（默认 Asia/Shanghai）下严格晚于 nowMs 的下一个 targetHour:targetMinute:00.000 的 UTC 毫秒时间戳
 * 支持春令时跳变缺口（落到缺口后首个有效时刻）与秋令时回拨重钟点（按升序逐个消歧，不跳过第二次出现）
 * @param {number} nowMs
 * @param {number} targetHour
 * @param {number} [targetMinute]
 * @param {string} [timeZone]
 * @returns {number}
 */
export function computeNextWallClockInTimeZone(
  nowMs,
  targetHour,
  targetMinute = 0,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const n = Number(nowMs);
  if (!Number.isFinite(n) || n <= 0) return Number.NaN;
  const h = Math.max(0, Math.min(23, Math.trunc(Number(targetHour) || 0)));
  const m = Math.max(0, Math.min(59, Math.trunc(Number(targetMinute) || 0)));
  const tz = String(timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  const p = getDatePartsInTimeZone(n, tz);
  if (!p) return n;

  const baseDayUtc = Date.UTC(p.year, p.month - 1, p.day);
  for (const addDays of [0, 1, 2]) {
    const d = new Date(baseDayUtc + addDays * DAY_MS);
    const candidates = getWallClockCandidatesUtcMs(
      d.getUTCFullYear(),
      d.getUTCMonth() + 1,
      d.getUTCDate(),
      h,
      m,
      0,
      tz
    );
    for (const cand of candidates) {
      if (cand > n) {
        return cand;
      }
    }
  }
  return Number.NaN;
}

/**
 * 格式化北京时间 MM-DD HH:mm（供后台唤醒近期对话时间戳与文件修改时间使用）
 * @param {number | null | undefined} ts
 * @returns {string}
 */
export function formatBeijingShortDateClock(ts) {
  const p = getBeijingDateParts(ts);
  if (!p) return "";
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

/**
 * 格式化北京时间完整锚点：YYYY-MM-DD 周X HH:mm（北京时间）
 * @param {number | null | undefined} ts
 * @returns {string}
 */
export function formatBeijingDateTimeText(ts) {
  const p = getBeijingDateParts(ts);
  if (!p) return "";
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");
  return `${p.year}-${mm}-${dd} ${p.weekday} ${hh}:${mi}`;
}

/**
 * 格式化目标时区完整锚点：YYYY-MM-DD 周X HH:mm（默认 Asia/Shanghai）
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatDateTimeTextInTimeZone(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");
  return `${p.year}-${mm}-${dd} ${p.weekday} ${hh}:${mi}`;
}

/**
 * 格式化目标时区 HH:mm（默认 Asia/Shanghai；非法时间戳返回空串）
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatClockHHMM(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

/**
 * 格式化目标时区 HH:mm:ss（默认 Asia/Shanghai；秒级原始时间，避免取整位移）
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatClockHHMMSS(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")}`;
}

/**
 * 格式化目标时区 YYYY-MM-DD HH:mm:ss（默认 Asia/Shanghai；秒级原始时间戳，供 history 直接返回）
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatLocalDateTimeSec(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  const yyyy = String(p.year);
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");
  const ss = String(p.second).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

/**
 * 格式化目标时区 MM-DD HH:mm（默认 Asia/Shanghai；供历史消息静态不可变锚点与唤醒时间线使用）
 * @param {number | null | undefined} ts
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatShortDateClock(ts, timeZone = DEFAULT_APP_TIMEZONE) {
  const p = getDatePartsInTimeZone(ts, timeZone);
  if (!p) return "";
  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

/**
 * 将毫秒时间差格式化为直白中文时长，杜绝大模型心算错表：
 * - < 1 分钟：不到1分钟
 * - 1~59 分钟：X分钟（compact 模式下为 X分）
 * - 1~23 小时：整小时 X小时，有余分 X小时Y分（compact 模式下省略零头或紧凑写法）
 * - >= 24 小时：整天 X天，有余小时 X天Y小时
 *
 * @param {number} diffMs
 * @param {{ compact?: boolean }} [opts]
 * @returns {string}
 */
export function formatDurationZh(diffMs, opts = {}) {
  const ms = Number(diffMs);
  if (!Number.isFinite(ms) || ms <= 0) {
    return opts.compact ? "<1分" : "不到1分钟";
  }
  if (ms < MINUTE_MS) {
    return opts.compact ? "<1分" : "不到1分钟";
  }

  const totalMinutes = Math.floor(ms / MINUTE_MS);
  if (totalMinutes < 60) {
    return opts.compact ? `${totalMinutes}分` : `${totalMinutes}分钟`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    if (remMinutes === 0 || (opts.compact && totalHours >= 6)) {
      return opts.compact ? `${totalHours}时` : `${totalHours}小时`;
    }
    return opts.compact ? `${totalHours}时${remMinutes}分` : `${totalHours}小时${remMinutes}分`;
  }

  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (remHours === 0) {
    return `${days}天`;
  }
  return opts.compact ? `${days}天${remHours}时` : `${days}天${remHours}小时`;
}

/**
 * 判断两个时间戳是否跨越了目标时区自然日（默认 Asia/Shanghai）
 * @param {number} prevMs
 * @param {number} currMs
 * @param {string} [timeZone]
 * @returns {boolean}
 */
export function isCrossDay(prevMs, currMs, timeZone = DEFAULT_APP_TIMEZONE) {
  const a = getDatePartsInTimeZone(prevMs, timeZone);
  const b = getDatePartsInTimeZone(currMs, timeZone);
  if (!a || !b) return false;
  return a.year !== b.year || a.month !== b.month || a.day !== b.day;
}

/**
 * 判断相邻两条历史消息之间是否需要插入静态时间锚点：
 * 仅当间隔 >= thresholdMinutes（默认 15 分钟）或跨天时返回 true；连续聊天返回 false。
 *
 * @param {number | null | undefined} prevMs
 * @param {number | null | undefined} currMs
 * @param {number} [thresholdMinutes]
 * @param {string} [timeZone]
 * @returns {boolean}
 */
export function shouldAttachHistoryTimeAnchor(
  prevMs,
  currMs,
  thresholdMinutes = DEFAULT_HISTORY_ANCHOR_GAP_MINUTES,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const prev = Number(prevMs);
  const curr = Number(currMs);
  if (!Number.isFinite(prev) || !Number.isFinite(curr) || prev <= 0 || curr <= 0) {
    return false;
  }
  const diff = curr - prev;
  if (diff < 0) return false;
  const gapMs = Math.max(1, Number(thresholdMinutes) || DEFAULT_HISTORY_ANCHOR_GAP_MINUTES) * MINUTE_MS;
  if (diff >= gapMs) return true;
  return isCrossDay(prev, curr, timeZone);
}

/**
 * 格式化历史锚点间距文案（如 "17 分"、"11 小时"、"10 小时 54 分"、"2 天 3 小时"）
 * @param {number} diffMs
 * @returns {string}
 */
function formatHistoryGapText(diffMs) {
  const totalMinutes = Math.floor(diffMs / MINUTE_MS);
  if (totalMinutes < 60) {
    return `${totalMinutes} 分`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    if (remMinutes === 0) {
      return `${totalHours} 小时`;
    }
    return `${totalHours} 小时 ${remMinutes} 分`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  if (remHours === 0) {
    return `${days} 天`;
  }
  return `${days} 天 ${remHours} 小时`;
}

/**
 * 生成历史消息前置的不可变静态时间锚点（严禁使用“3分钟前”等相对时间，确保 Prefix Cache 稳态零损耗）
 * 例：[12-18 10:24 · 距上一条 17 分]
 *
 * @param {number} prevMs
 * @param {number} currMs
 * @param {string} [timeZone]
 * @returns {string}
 */
export function formatHistoryTimeAnchor(prevMs, currMs, timeZone = DEFAULT_APP_TIMEZONE) {
  const stamp = formatShortDateClock(currMs, timeZone);
  if (!stamp) return "";
  const diff = Math.max(0, Number(currMs) - Number(prevMs));
  if (diff >= MINUTE_MS) {
    return `[${stamp} · 距上一条 ${formatHistoryGapText(diff)}]`;
  }
  if (isCrossDay(prevMs, currMs, timeZone)) {
    return `[${stamp} · 跨天]`;
  }
  return `[${stamp}]`;
}

/**
 * 格式化 Depth-2「当前时间」扩展行（复用现有行，不新增第三份时间）：
 * 必含 5 个字段且严格控制在 <= 80 字以内：
 * 1. 当前目标时区日期星期时间（默认 Asia/Shanghai）
 * 2. 距对方上条消息
 * 3. 本条前最近一次互动
 * 4. 距自己上次开口
 * 5. 唤醒账本（清晰区分上一次实际醒来时间与结果 vs 下次排期/新消息顺延）
 *
 * @param {{
 *   nowMs: number,
 *   lastUserMsgAt?: number | null,
 *   lastInteractionAt?: number | null,
 *   lastAssistantMsgAt?: number | null,
 *   lastWakeAt?: number | null,
 *   lastEventAt?: number | null,
 *   lastWakeOutcome?: string | null,
 *   lastActualWakeOutcome?: string | null,
 *   nextWakeAt?: number | null,
 *   nextWakeSource?: 'self' | 'auto' | string | null,
 *   wakeEnabled?: boolean,
 *   deferredByInbound?: boolean,
 *   timeZone?: string
 * }} input
 * @returns {string}
 */
export function formatDepth2ClockLine(input) {
  const nowMs = Number(input?.nowMs);
  if (!Number.isFinite(nowMs) || nowMs <= 0) return "";
  const tz = String(input?.timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  const p = getDatePartsInTimeZone(nowMs, tz);
  if (!p) return "";

  const mm = String(p.month).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  const weekday = p.weekday || "";
  const hh = String(p.hour).padStart(2, "0");
  const mi = String(p.minute).padStart(2, "0");

  // 字段 1：当前时间
  const nowPart = `${mm}-${dd} ${weekday} ${hh}:${mi}`;

  // 字段 2：距对方上条消息
  const lastUserAt = Number(input.lastUserMsgAt || 0);
  const userGapPart =
    Number.isFinite(lastUserAt) && lastUserAt > 0 && nowMs >= lastUserAt
      ? `距对方${formatDurationZh(nowMs - lastUserAt, { compact: true })}`
      : "对方首条";

  // 字段 3：本条前最近一次互动
  const lastInterAt = Number(input.lastInteractionAt || 0);
  const interGapPart =
    Number.isFinite(lastInterAt) && lastInterAt > 0 && nowMs >= lastInterAt
      ? `前次互动${formatDurationZh(nowMs - lastInterAt, { compact: true })}`
      : "无前次互动";

  // 字段 4：距自己上次开口
  const lastAsstAt = Number(input.lastAssistantMsgAt || 0);
  const asstGapPart =
    Number.isFinite(lastAsstAt) && lastAsstAt > 0 && nowMs >= lastAsstAt
      ? `距己开口${formatDurationZh(nowMs - lastAsstAt, { compact: true })}`
      : "尚未开口";

  // 字段 5：唤醒账本（区分上次实际醒来/最近事件与下次自动/自排）
  const outcomeKey = String(input.lastWakeOutcome || "").trim().toLowerCase();
  const isSkipOutcome =
    outcomeKey === "chat_collision_skip" ||
    outcomeKey === "cooldown_skip" ||
    outcomeKey === "quiet_skip" ||
    outcomeKey === "unread_skip" ||
    outcomeKey === "yield_important";
  const outcomeLabel = WAKE_OUTCOME_SHORT_ZH[outcomeKey] || "";
  let lastWakeSeg = "尚无醒来";
  if (isSkipOutcome) {
    const actualWakeClock = formatClockHHMMSS(input.lastWakeAt, tz);
    const skipEventClock = formatClockHHMMSS(input.lastEventAt, tz);
    const actualOutcomeKey = String(input.lastActualWakeOutcome || "").trim().toLowerCase();
    const actualOutcomeLabel =
      actualOutcomeKey &&
      actualOutcomeKey !== "chat_collision_skip" &&
      actualOutcomeKey !== "cooldown_skip" &&
      actualOutcomeKey !== "quiet_skip" &&
      actualOutcomeKey !== "unread_skip" &&
      actualOutcomeKey !== "yield_important"
        ? WAKE_OUTCOME_SHORT_ZH[actualOutcomeKey] || ""
        : "";
    if (actualWakeClock && skipEventClock) {
      lastWakeSeg = `上次实醒${actualWakeClock}${actualOutcomeLabel}(最近${skipEventClock}${outcomeLabel})`;
    } else if (actualWakeClock) {
      lastWakeSeg = `上次实醒${actualWakeClock}${actualOutcomeLabel}(${outcomeLabel})`;
    } else if (skipEventClock) {
      lastWakeSeg = `最近${skipEventClock}${outcomeLabel}`;
    } else if (outcomeLabel) {
      lastWakeSeg = `上次${outcomeLabel}`;
    }
  } else {
    const lastWakeClock = formatClockHHMM(input.lastWakeAt || input.lastEventAt, tz);
    lastWakeSeg = lastWakeClock
      ? `上次${lastWakeClock}${outcomeLabel}`
      : outcomeLabel
        ? `上次${outcomeLabel}`
        : "尚无醒来";
  }

  let nextWakeSeg = "";
  if (input.wakeEnabled === false) {
    nextWakeSeg = "唤醒关";
  } else {
    const nextClock = formatClockHHMM(input.nextWakeAt, tz);
    if (nextClock) {
      if (input.nextWakeSource === "self") {
        nextWakeSeg = `下次${nextClock}自排`;
      } else {
        nextWakeSeg = `下次${nextClock}自动`;
      }
    } else {
      nextWakeSeg = "下次待定";
    }
  }
  const wakePart = `${lastWakeSeg}/${nextWakeSeg}`;

  const full = `${nowPart}｜${userGapPart}｜${interGapPart}｜${asstGapPart}｜${wakePart}`;
  if (full.length <= MAX_DEPTH2_CLOCK_LINE_CHARS) {
    return full;
  }
  return `${full.slice(0, MAX_DEPTH2_CLOCK_LINE_CHARS - 1)}…`;
}

/**
 * 为后台自唤醒（wake-loop.mjs）独立无状态上下文生成精确时间差与防脑补边界说明
 *
 * @param {{
 *   nowMs: number,
 *   lastUserMsgAt?: number | null,
 *   lastWakeAt?: number | null,
 *   timeZone?: string
 * }} input
 * @returns {{
 *   currentTimeText: string,
 *   sinceLastUserMsgText: string,
 *   sinceLastWakeText: string,
 *   boundaryNote: string,
 *   summaryLine: string
 * }}
 */
export function formatWakeContextClockHint(input) {
  const nowMs = Number(input?.nowMs || Date.now());
  const tz = String(input?.timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  const p = getDatePartsInTimeZone(nowMs, tz);
  const currentTimeText = p
    ? `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${p.weekday} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`
    : "";

  const lastUserAt = Number(input?.lastUserMsgAt || 0);
  let sinceLastUserMsgText = "尚无对方发消息记录";
  let boundaryNote =
    "对方未在窗口发声仅代表当前没有发消息，不代表对方一定在睡觉或在家。";

  if (Number.isFinite(lastUserAt) && lastUserAt > 0 && nowMs >= lastUserAt) {
    const elapsed = formatDurationZh(nowMs - lastUserAt);
    sinceLastUserMsgText = elapsed;
    boundaryNote = `距对方上次发消息已过 ${elapsed}（仅代表未在窗口发声，不代表对方在睡觉或在家）`;
  }

  const lastWakeAt = Number(input?.lastWakeAt || 0);
  const sinceLastWakeText =
    Number.isFinite(lastWakeAt) && lastWakeAt > 0 && nowMs >= lastWakeAt
      ? formatDurationZh(nowMs - lastWakeAt)
      : "尚无上次醒来记录";

  const summaryLine = `当前时间：${currentTimeText}；${boundaryNote}；距上次醒来：${sinceLastWakeText}`;
  return {
    currentTimeText,
    sinceLastUserMsgText,
    sinceLastWakeText,
    boundaryNote,
    summaryLine,
  };
}

/** open_loops 默认有效期（天） */
export const DEFAULT_OPEN_LOOP_TTL_DAYS = 5;

/** 相对时间带明确钟点时的宽限时长（2 小时） */
const OPEN_LOOP_CLOCK_GRACE_MS = 2 * HOUR_MS;

/** @type {Readonly<Record<string, number>>} */
const ZH_DIGIT_MAP = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
});

/**
 * 解析 0~59 的简单中文数字（如 "十六" -> 16, "四十六" -> 46, "零五" -> 5）
 * @param {string} raw
 * @returns {number}
 */
function parseZhSmallInt(raw) {
  const s = String(raw || "").trim();
  if (!s) return Number.NaN;
  if (/^\d{1,2}$/.test(s)) return Number(s);
  if (s === "十") return 10;
  if (s.length === 1 && s in ZH_DIGIT_MAP) return ZH_DIGIT_MAP[s];
  if (s.startsWith("零") || s.startsWith("〇")) {
    const rest = s.slice(1);
    if (rest.length === 1 && rest in ZH_DIGIT_MAP) return ZH_DIGIT_MAP[rest];
    return Number.NaN;
  }
  const tenIdx = s.indexOf("十");
  if (tenIdx !== -1) {
    const left = s.slice(0, tenIdx);
    const right = s.slice(tenIdx + 1);
    const tens = left ? (left.length === 1 && left in ZH_DIGIT_MAP ? ZH_DIGIT_MAP[left] : Number.NaN) : 1;
    const ones = right ? (right.length === 1 && right in ZH_DIGIT_MAP ? ZH_DIGIT_MAP[right] : Number.NaN) : 0;
    if (!Number.isFinite(tens) || !Number.isFinite(ones)) return Number.NaN;
    return tens * 10 + ones;
  }
  return Number.NaN;
}

/**
 * 从相对时间词之后的短文本中提取简单明确钟点（如 "16:46"、"16点46"、"十六点四十六"、"下午4点半"）
 * @param {string} text
 * @param {string} [dayToken]
 * @returns {{ hour: number, minute: number } | null}
 */
function extractSimpleClockAfterRelativeToken(text, dayToken = "") {
  const slice = String(text || "").slice(0, 24);
  if (!slice) return null;

  const isAfternoonHint =
    /^(?:\s*(?:下午|傍晚|晚上|夜里|晚间))/.test(slice) ||
    dayToken === "明晚" ||
    dayToken === "今晚" ||
    dayToken === "今夜";

  // 1. 阿拉伯数字 HH:MM / HH：MM
  const colonMatch = slice.match(
    /^\s*(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|晚间)?\s*(\d{1,2})[:：](\d{1,2})/
  );
  if (colonMatch) {
    let hour = Number(colonMatch[1]);
    const minute = Number(colonMatch[2]);
    if (isAfternoonHint && hour >= 1 && hour <= 11) hour += 12;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute };
    }
  }

  // 2. 阿拉伯数字 H点(MM分?|半)?
  const arDotMatch = slice.match(
    /^\s*(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|晚间)?\s*(\d{1,2})\s*点(?:\s*(半)|(\d{1,2})\s*分?)?/
  );
  if (arDotMatch) {
    let hour = Number(arDotMatch[1]);
    const minute = arDotMatch[2] === "半" ? 30 : arDotMatch[3] ? Number(arDotMatch[3]) : 0;
    if (isAfternoonHint && hour >= 1 && hour <= 11) hour += 12;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      return { hour, minute };
    }
  }

  // 3. 中文数字 十六点四十六 / 八点半 / 九点十五分
  const zhDotMatch = slice.match(
    /^\s*(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|晚间)?\s*([零〇一二两三四五六七八九十]{1,3})点(?:(半)|([零〇一二三四五六七八九十]{1,3})分?)?/
  );
  if (zhDotMatch) {
    let hour = parseZhSmallInt(zhDotMatch[1]);
    const minute =
      zhDotMatch[2] === "半" ? 30 : zhDotMatch[3] ? parseZhSmallInt(zhDotMatch[3]) : 0;
    if (Number.isFinite(hour) && Number.isFinite(minute)) {
      if (isAfternoonHint && hour >= 1 && hour <= 11) hour += 12;
      if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
        return { hour, minute };
      }
    }
  }

  return null;
}

/**
 * 基于目标时区（默认 Asia/Shanghai）对 open_loop 文本做确定性、零大模型开销的相对时间语义截止计算：
 * - 含「今晚/今夜」 -> 次日 04:00:00（若带明确钟点则取 min(次日04:00, 钟点+2h)）
 * - 含「今天/今日/今早」 -> 当天 23:59:59.999（若带明确钟点则取 min(当天23:59:59.999, 钟点+2h)）
 * - 含「明天/明日/明早/明晚」 -> created_at + 1 天 23:59:59.999（若带明确钟点则取 min(次日23:59:59.999, 钟点+2h)）
 * - 含「后天」 -> created_at + 2 天 23:59:59.999（若带明确钟点则取 min(后天23:59:59.999, 钟点+2h)）
 * - 不含上述相对时间词 -> 返回 null（按默认 TTL 到期）
 *
 * @param {string} summary
 * @param {number} createdAtMs
 * @param {string} [timeZone]
 * @returns {number | null}
 */
export function computeOpenLoopSemanticExpiresAt(
  summary,
  createdAtMs,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const text = String(summary || "").trim();
  const baseMs = Number(createdAtMs);
  if (!text || !Number.isFinite(baseMs) || baseMs <= 0) return null;

  const tz = String(timeZone || "").trim() || DEFAULT_APP_TIMEZONE;
  const p = getDatePartsInTimeZone(baseMs, tz);
  if (!p) return null;
  const year = p.year;
  const month = p.month;
  const day = p.day;

  const match = text.match(/(后天|明天|明日|明早|明晚|今晚|今夜|今天|今日|今早)/);
  if (!match) return null;

  const token = match[1];
  const afterToken = text.slice((match.index ?? 0) + token.length);
  const clock = extractSimpleClockAfterRelativeToken(afterToken, token);

  if (token === "今晚" || token === "今夜") {
    const nightCap = wallClockToUtcMs(year, month, day + 1, 4, 0, 0, 0, tz);
    if (clock) {
      const targetDay = clock.hour < 4 ? day + 1 : day;
      const clockMs = wallClockToUtcMs(
        year,
        month,
        targetDay,
        clock.hour,
        clock.minute,
        0,
        0,
        tz
      );
      return Math.min(nightCap, clockMs + OPEN_LOOP_CLOCK_GRACE_MS);
    }
    return nightCap;
  }

  let dayOffset = 0;
  if (token === "明天" || token === "明日" || token === "明早" || token === "明晚") {
    dayOffset = 1;
  } else if (token === "后天") {
    dayOffset = 2;
  }

  const endOfTargetDay = wallClockToUtcMs(
    year,
    month,
    day + dayOffset,
    23,
    59,
    59,
    999,
    tz
  );
  if (clock) {
    const clockMs = wallClockToUtcMs(
      year,
      month,
      day + dayOffset,
      clock.hour,
      clock.minute,
      0,
      0,
      tz
    );
    return Math.min(endOfTargetDay, clockMs + OPEN_LOOP_CLOCK_GRACE_MS);
  }
  return endOfTargetDay;
}

/**
 * 计算 open_loop 最终过期时间戳：Math.min(ttlExpiresAt, semanticExpiresAt)
 * @param {string} summary
 * @param {number} createdAtMs
 * @param {number} [ttlDays]
 * @param {string} [timeZone]
 * @returns {number}
 */
export function computeOpenLoopExpiresAt(
  summary,
  createdAtMs,
  ttlDays = DEFAULT_OPEN_LOOP_TTL_DAYS,
  timeZone = DEFAULT_APP_TIMEZONE
) {
  const safeTtlDays =
    Number.isFinite(Number(ttlDays)) && Number(ttlDays) > 0
      ? Number(ttlDays)
      : DEFAULT_OPEN_LOOP_TTL_DAYS;
  const ttlExpiresAt = createdAtMs + safeTtlDays * DAY_MS;
  const semanticExpiresAt = computeOpenLoopSemanticExpiresAt(summary, createdAtMs, timeZone);
  if (semanticExpiresAt !== null) {
    return Math.min(ttlExpiresAt, semanticExpiresAt);
  }
  return ttlExpiresAt;
}
