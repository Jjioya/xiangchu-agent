// @ts-check

import fs from "node:fs";
import path from "node:path";
import { SCHEMA_VERSION } from "./session-store.mjs";
import { sanitizeLogText } from "./log-sanitizer.mjs";
import {
  readImageGenLedger,
  resolveImageGenLedgerPath,
} from "../butler/image-gen.mjs";

/** 单次 inspect_self 返回的默认字符预算与硬上限 */
export const DEFAULT_INSPECT_CHARS = 2500;
export const MAX_INSPECT_CHARS = 6000;

/** 分页与行数默认/硬上限 */
export const DEFAULT_LOGS_LIMIT = 15;
export const MAX_LOGS_LIMIT = 50;
export const DEFAULT_DB_TABLE_LIMIT = 10;
export const MAX_DB_TABLE_LIMIT = 30;
export const DEFAULT_SOURCE_READ_LINES = 80;
export const MAX_SOURCE_READ_LINES = 160;

/** 内存环形日志缓冲默认上限 */
export const MAX_IN_MEMORY_LOGS = 500;

/** 真实上下文快照留存上限：最近 3 轮主聊 + 最近 5 次后台 wake */
export const MAX_CHAT_PROMPT_SNAPSHOTS = 3;
export const MAX_WAKE_PROMPT_SNAPSHOTS = 5;

/** 集中式脱敏：键名敏感正则 */
export const SENSITIVE_KEY_RE =
  /(api[_-]?key|image[_-]?gen[_-]?api[_-]?key|token|secret|password|cookie|authorization|auth|credential|bearer)/i;

/** 显式纳入字符串脱敏检查的敏感环境变量名 */
export const REDACTED_ENV_VAR_NAMES = Object.freeze([
  "IMAGE_GEN_API_KEY",
  "FISH_API_KEY",
]);

/** 白名单豁免：LLM Token 计数/阈值类数值字段（非认证凭据） */
const SAFE_TOKEN_METRIC_KEY_RE =
  /^(?:last_?prompt_?tokens|soft_?prompt_?tokens|prompt_?tokens|completion_?tokens|total_?tokens|budget_?tokens|max_?tokens|token_?progress_?pct|lastPromptTokens|softPromptTokens|promptTokens|completionTokens|totalTokens|budgetTokens|maxTokens|tokenProgressPct)$/i;

/** 集中式脱敏：字符串密钥/凭据模式 */
const SECRET_SK_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/g;
const SECRET_BEARER_RE = /\bBearer\s+\S+/gi;
const SECRET_BASIC_RE = /\bBasic\s+\S+/gi;

/** SQLite 只读白名单表枚举（严禁接受任意裸 SQL） */
export const ALLOWED_DB_TABLES = Object.freeze([
  "fragments",
  "open_loops",
  "lingering_notes",
  "verbal_habits",
  "presence_state",
  "book_bookmarks",
  "books",
  "memory_candidates",
  "milestones",
  "material_stash",
  "sessions",
  "messages",
]);

const ALLOWED_DB_TABLE_SET = new Set(ALLOWED_DB_TABLES);

/**
 * 极薄直读工具 Schema：注册于主聊（与 ask_butler / my_wake_schedule 并列），严禁写/删/重启/Shell/网络
 * @type {import('../types.mjs').LlmToolDefinition}
 */
export const INSPECT_SELF_TOOL_DEFINITION = Object.freeze({
  type: "function",
  function: {
    name: "inspect_self",
    description:
      "宿主内部全量只读自省直读口（无写/删/重启/Shell/网络权限）。可直读能力边界、源码、脱敏配置、SQLite白名单表、唤醒账本与运行态、进程内存日志及最近主聊/后台唤醒上下文快照。",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "manifest",
            "source_list",
            "source_search",
            "source_read",
            "config",
            "db_schema",
            "db_table",
            "wake_ledger",
            "runtime_status",
            "diagnostics",
            "logs",
            "prompt_snapshot",
            "image_gen_ledger",
          ],
          description: "只读自省动作",
        },
        path: {
          type: "string",
          description: "相对路径或配置目标名（source_list/source_search/source_read/config）",
        },
        query: {
          type: "string",
          description: "检索关键词（source_search/logs）",
        },
        table: {
          type: "string",
          description: "白名单 SQLite 表名（db_table）",
        },
        level: {
          type: "string",
          description: "日志级别过滤（logs: info|warn|error）",
        },
        kind: {
          type: "string",
          description: "子类型过滤（prompt_snapshot: all|chat|wake；logs: memory|upgrade）",
        },
        index: {
          type: "number",
          description: "prompt_snapshot 翻阅索引（0=最新1轮，1=上一轮，单次仅返回1轮）",
        },
        startLine: {
          type: "number",
          description: "起始行号（1起，source_read/config）",
        },
        endLine: {
          type: "number",
          description: "结束行号（source_read 默认80行/硬上限160行）",
        },
        offset: {
          type: "number",
          description: "分页偏移（默认 0）",
        },
        limit: {
          type: "number",
          description: "返回条数上限（logs 默认15/顶50，db_table 默认10/顶30）",
        },
        maxChars: {
          type: "number",
          description: "返回字符上限（默认 2500，硬顶 6000）",
        },
      },
      required: ["action"],
    },
  },
});

/**
 * 将时间戳格式化为本地 HH:mm（供连续冷却跳过摘要使用）
 * @param {unknown} ts
 * @returns {string}
 */
function formatEventHHMM(ts) {
  const num = Number(ts || 0);
  if (!Number.isFinite(num) || num <= 0) return "--:--";
  const d = new Date(num);
  if (Number.isNaN(d.getTime())) return "--:--";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * 将连续的 cooldown_skip 唤醒事件折成单行摘要（例：19:21–19:28 冷却跳过 6 次（未进模型））
 * 单条孤立事件或非 cooldown_skip 事件保持原样。
 * @param {Array<Record<string, any>>} events
 * @returns {Array<Record<string, any>>}
 */
export function foldConsecutiveCooldownSkips(events) {
  if (!Array.isArray(events) || events.length === 0) return [];
  /** @type {Array<Record<string, any>>} */
  const out = [];
  let i = 0;
  while (i < events.length) {
    const cur = events[i];
    if (!cur || String(cur.outcome || "").trim().toLowerCase() !== "cooldown_skip") {
      out.push(cur);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (
      j < events.length &&
      events[j] &&
      String(events[j].outcome || "").trim().toLowerCase() === "cooldown_skip"
    ) {
      j += 1;
    }
    const runLen = j - i;
    if (runLen === 1) {
      out.push(cur);
    } else {
      const first = events[i];
      const last = events[j - 1];
      const fromClock = formatEventHHMM(first.at);
      const toClock = formatEventHHMM(last.at);
      out.push({
        folded: true,
        outcome: "cooldown_skip",
        source: first.source || "auto",
        count: runLen,
        fromAt: first.at,
        toAt: last.at,
        at: last.at,
        summary: `${fromClock}–${toClock} 冷却跳过 ${runLen} 次（未进模型）`,
      });
    }
    i = j;
  }
  return out;
}

/**
 * 集中式字符串脱敏：打码 sk-* / Bearer / Basic 凭据及显式敏感环境变量值（如 IMAGE_GEN_API_KEY）
 * @param {string} str
 * @returns {string}
 */
export function redactSensitiveString(str) {
  if (typeof str !== "string" || !str) return "";
  let out = str
    .replace(SECRET_SK_RE, "[REDACTED]")
    .replace(SECRET_BEARER_RE, "Bearer [REDACTED]")
    .replace(SECRET_BASIC_RE, "Basic [REDACTED]");
  for (const envName of REDACTED_ENV_VAR_NAMES) {
    const val = process.env[envName];
    if (typeof val === "string" && val.length >= 6 && out.includes(val)) {
      out = out.split(val).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * 集中式递归脱敏器：
 * - 对象键名命中 SENSITIVE_KEY_RE 一律替换为 "[REDACTED]"
 * - 字符串命中 sk-* / Bearer / Basic 一律打码
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {any}
 */
export function redactSensitiveData(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return redactSensitiveString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    return value.map((item) => redactSensitiveData(item, seen));
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k) && !(SAFE_TOKEN_METRIC_KEY_RE.test(k) && typeof v === "number")) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSensitiveData(v, seen);
      }
    }
    return out;
  }
  return redactSensitiveString(String(value));
}

/**
 * 判断路径是否命中严禁读取红线（cleared-backups、.env、*.token、browser.env、配置驱动的外部禁区目录）
 * @param {string} rawPath
 * @param {string[]} [forbiddenExternalPaths]
 * @returns {{ forbidden: boolean, reason?: string, kind?: 'cleared_backups' | 'env_or_token' | 'external_workspace' }}
 */
export function checkForbiddenInspectTarget(rawPath, forbiddenExternalPaths = []) {
  const normalized = String(rawPath || "")
    .trim()
    .replace(/\\/g, "/");
  if (!normalized) return { forbidden: false };
  const lowerFull = normalized.toLowerCase();
  const extraDenied = Array.isArray(forbiddenExternalPaths)
    ? forbiddenExternalPaths
        .map((p) => String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase())
        .filter((p) => p.length >= 2)
    : [];
  if (
    lowerFull.includes("private-workspace") ||
    extraDenied.some((p) => lowerFull === p || lowerFull.includes(p))
  ) {
    return {
      forbidden: true,
      kind: "external_workspace",
      reason: "严禁越界访问外部工作区、私有三件套或其他进程目录",
    };
  }
  const segments = normalized
    .split("/")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (segments.includes("cleared-backups")) {
    return {
      forbidden: true,
      kind: "cleared_backups",
      reason: "严禁访问 cleared-backups 隔离备份目录",
    };
  }
  const baseName = segments[segments.length - 1] || "";
  if (
    baseName === ".env" ||
    (baseName.startsWith(".env.") && baseName !== ".env.example") ||
    baseName === "browser.env" ||
    baseName.endsWith(".token")
  ) {
    return {
      forbidden: true,
      kind: "env_or_token",
      reason: "严禁返回 .env / *.token / browser.env 文件原文（仅允许查存在性、大小与键名）",
    };
  }
  return { forbidden: false };
}

/**
 * 仅解析 .env / browser.env 风格文件的键名（严禁返回任何键值）
 * @param {string} filePath
 * @returns {{ exists: boolean, sizeBytes: number, configuredKeys: string[], unsetKeys: string[] }}
 */
export function inspectEnvFileMetadata(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { exists: false, sizeBytes: 0, configuredKeys: [], unsetKeys: [] };
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { exists: false, sizeBytes: 0, configuredKeys: [], unsetKeys: [] };
    }
    const raw = fs.readFileSync(filePath, "utf8");
    /** @type {string[]} */
    const configuredKeys = [];
    /** @type {string[]} */
    const unsetKeys = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim().replace(/^export\s+/i, "");
      if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      const val = trimmed.slice(eqIdx + 1).trim();
      const unquoted = val.replace(/^["']|["']$/g, "").trim();
      if (unquoted.length > 0) {
        configuredKeys.push(key);
      } else {
        unsetKeys.push(key);
      }
    }
    return {
      exists: true,
      sizeBytes: stat.size,
      configuredKeys: [...new Set(configuredKeys)].sort(),
      unsetKeys: [...new Set(unsetKeys)].sort(),
    };
  } catch {
    return { exists: false, sizeBytes: 0, configuredKeys: [], unsetKeys: [] };
  }
}

/** 日志中严禁落入的聊天/便签/日记正文类键名 */
const LOG_BODY_KEY_RE =
  /^(?:note|selfWakeNote|diary|chatText|userText|assistantText|replyText|rawContent|body|content|text|prompt|transcript)$/i;

/**
 * 清洗日志元数据对象：剔除聊天正文、便签原文、日记正文并脱敏凭据
 * @param {Record<string, unknown>} obj
 * @returns {Record<string, unknown>}
 */
function sanitizeLogFields(obj) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (LOG_BODY_KEY_RE.test(k)) continue;
    out[k] = redactSensitiveData(v);
  }
  return out;
}

/**
 * 转义正则表达式特殊字符
 * @param {string} str
 * @returns {string}
 */
function escapeRegExpLiteral(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 清洗单条日志正文：若为 JSON 对象则剥离聊天/便签/日记正文字段，并阻断配置禁区路径痕迹
 * @param {unknown} rawMessage
 * @param {string[]} [forbiddenExternalPaths]
 * @returns {string}
 */
function sanitizeHostLogMessage(rawMessage, forbiddenExternalPaths = []) {
  const str = String(rawMessage ?? "").trim();
  if (!str) return "";
  const extraPatterns = Array.isArray(forbiddenExternalPaths)
    ? forbiddenExternalPaths
        .map((p) => String(p || "").trim().replace(/\\/g, "/").replace(/\/+$/, ""))
        .filter((p) => p.length >= 2)
    : [];
  const redactExternal = (text) => {
    let out = text.replace(/private-workspace\S*/gi, "[EXTERNAL_PATH_OMITTED]");
    for (const p of extraPatterns) {
      out = out.replace(new RegExp(`${escapeRegExpLiteral(p)}\\S*`, "gi"), "[EXTERNAL_PATH_OMITTED]");
    }
    return out;
  };
  if (str.startsWith("{") && str.endsWith("}")) {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const cleaned = sanitizeLogFields(parsed);
        const s = redactExternal(redactSensitiveString(JSON.stringify(cleaned)));
        return s.length > 320 ? `${s.slice(0, 319)}…` : s;
      }
    } catch {
      // fall through to text sanitization
    }
  }
  const masked = redactExternal(
    redactSensitiveString(sanitizeLogText(str, 320)).replace(
      /"(?:note|selfWakeNote|diary|userText|assistantText|content)"\s*:\s*"[^"]*"/gi,
      '"[OMITTED]"'
    )
  );
  return masked.length > 320 ? `${masked.slice(0, 319)}…` : masked;
}

/** 判定单条日志是否属于连续可折叠的 cooldown_skip 事件 */
const COOLDOWN_SKIP_LOG_RE = /(?:"outcome"\s*:\s*"cooldown_skip"|cooldown_skip|SKIP_COOLDOWN)/i;

/**
 * 判断日志条目是否为冷却跳过记录
 * @param {{ tag?: string, message?: string }} entry
 * @returns {boolean}
 */
function isCooldownSkipLogEntry(entry) {
  if (!entry) return false;
  return COOLDOWN_SKIP_LOG_RE.test(`${entry.tag || ""} ${entry.message || ""}`);
}

/**
 * 进程内脱敏环形日志缓冲（上限 500 条，重启清空，带 sinceBootAt）
 */
export class InMemoryLogBuffer {
  /**
   * @param {{ maxEntries?: number, nowFn?: () => number, forbiddenExternalPaths?: string[] }} [opts]
   */
  constructor(opts = {}) {
    this.maxEntries = Math.max(10, Math.trunc(Number(opts.maxEntries || MAX_IN_MEMORY_LOGS)));
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.forbiddenExternalPaths = Array.isArray(opts.forbiddenExternalPaths)
      ? opts.forbiddenExternalPaths.filter((p) => typeof p === "string" && p.trim())
      : [];
    this.sinceBootAt = this.nowFn();
    /** @type {Array<{ ts: number, time: string, level: 'info'|'warn'|'error', tag: string, message: string }>} */
    this._entries = [];
  }

  /**
   * 写入一条脱敏结构化日志（严禁写入聊天正文、便签原文、日记正文或其他 agent 痕迹）
   * @param {{ level?: 'info'|'warn'|'error'|string, tag?: string, message?: unknown, fields?: Record<string, unknown>, ts?: number }} entry
   */
  push(entry) {
    const ts = Number(entry?.ts || this.nowFn());
    const rawLevel = String(entry?.level || "info").toLowerCase();
    const level = /** @type {'info'|'warn'|'error'} */ (
      rawLevel === "error" || rawLevel === "fatal"
        ? "error"
        : rawLevel === "warn" || rawLevel === "warning"
          ? "warn"
          : "info"
    );
    const tag = sanitizeLogText(entry?.tag || "host", 48) || "host";
    let msg = "";
    if (entry?.message !== undefined && entry.message !== null && String(entry.message).trim()) {
      msg = sanitizeHostLogMessage(entry.message, this.forbiddenExternalPaths);
    } else if (entry?.fields && typeof entry.fields === "object") {
      msg = redactSensitiveString(JSON.stringify(sanitizeLogFields(entry.fields)));
      if (msg.length > 320) msg = `${msg.slice(0, 319)}…`;
    }
    this._entries.push({
      ts: Math.trunc(ts),
      time: new Date(ts).toISOString(),
      level,
      tag,
      message: msg,
    });
    if (this._entries.length > this.maxEntries) {
      this._entries.splice(0, this._entries.length - this.maxEntries);
    }
  }

  /**
   * 按关键词、级别、分页检索内存日志（默认 limit=15，硬上限 50，默认复用 foldConsecutiveCooldownSkips 折叠连续冷却记录）
   * @param {{ query?: string, level?: string, offset?: number, limit?: number, foldCooldownSkips?: boolean }} [opts]
   */
  query(opts = {}) {
    const kw = String(opts.query || "").trim().toLowerCase();
    const lv = String(opts.level || "").trim().toLowerCase();
    const shouldFold = opts.foldCooldownSkips !== false;
    const filtered = this._entries.filter((e) => {
      if (lv && lv !== "all" && e.level !== lv) return false;
      if (kw) {
        const hay = `${e.tag} ${e.message}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const rawTotal = filtered.length;
    let processed = /** @type {Array<Record<string, any>>} */ (filtered);
    let foldedCount = 0;

    if (shouldFold && filtered.length > 1) {
      const adapted = filtered.map((e) => ({
        ...e,
        at: e.ts,
        outcome: isCooldownSkipLogEntry(e) ? "cooldown_skip" : "",
        source: e.tag || "wake-loop",
      }));
      const foldedChrono = foldConsecutiveCooldownSkips(adapted);
      processed = foldedChrono.map((item) => {
        if (item && item.folded) {
          foldedCount += Math.max(0, Number(item.count || 0) - 1);
          return {
            folded: true,
            level: "info",
            tag: item.source || "wake-loop",
            outcome: "cooldown_skip",
            count: item.count,
            fromAt: item.fromAt,
            toAt: item.toAt,
            ts: item.toAt,
            time: new Date(item.toAt).toISOString(),
            summary: item.summary,
          };
        }
        return {
          ts: item.ts,
          time: item.time,
          level: item.level,
          tag: item.tag,
          message: item.message,
        };
      });
    }

    const total = processed.length;
    const rawLimit = Number(opts.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(MAX_LOGS_LIMIT, Math.trunc(rawLimit)))
        : DEFAULT_LOGS_LIMIT;
    const offset = Math.max(0, Math.trunc(Number(opts.offset || 0)));
    const reversed = processed.slice().reverse();
    const items = reversed.slice(offset, offset + limit);
    return {
      sinceBootAt: this.sinceBootAt,
      sinceBootIso: new Date(this.sinceBootAt).toISOString(),
      bufferedCount: this._entries.length,
      maxEntries: this.maxEntries,
      rawTotalMatched: rawTotal,
      totalMatched: total,
      foldedCount,
      offset,
      limit,
      hasMore: offset + items.length < total,
      items,
    };
  }
}

/**
 * 包装 console / logger，自动将结构化日志与 warn/error 同步进 InMemoryLogBuffer
 * @param {Pick<Console, 'info'|'warn'|'error'> & { log?: (...args: any[]) => void }} baseLogger
 * @param {InMemoryLogBuffer} logBuffer
 */
export function createCapturingLogger(baseLogger, logBuffer) {
  const capture = (/** @type {'info'|'warn'|'error'} */ level, /** @type {any[]} */ args) => {
    try {
      const text = args
        .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
        .join(" ");
      const tagMatch = text.match(/^\[([a-zA-Z0-9_./:-]+)\]\s*([\s\S]*)$/);
      const tag = tagMatch ? tagMatch[1] : "host";
      const body = tagMatch ? tagMatch[2] : text;
      logBuffer.push({ level, tag, message: body });
    } catch {
      // ignore log buffer capture errors
    }
  };
  return {
    log: (...args) => {
      capture("info", args);
      if (typeof baseLogger?.log === "function") baseLogger.log(...args);
      else baseLogger?.info?.(...args);
    },
    info: (...args) => {
      capture("info", args);
      baseLogger?.info?.(...args);
    },
    warn: (...args) => {
      capture("warn", args);
      baseLogger?.warn?.(...args);
    },
    error: (...args) => {
      capture("error", args);
      baseLogger?.error?.(...args);
    },
  };
}

/**
 * 真实上下文审计快照环形缓冲（最近 3 轮主聊 + 最近 5 次后台 wake）
 */
export class PromptSnapshotStore {
  /**
   * @param {{ maxChat?: number, maxWake?: number }} [opts]
   */
  constructor(opts = {}) {
    this.maxChat = Math.max(1, Math.trunc(Number(opts.maxChat || MAX_CHAT_PROMPT_SNAPSHOTS)));
    this.maxWake = Math.max(1, Math.trunc(Number(opts.maxWake || MAX_WAKE_PROMPT_SNAPSHOTS)));
    /** @type {Array<Record<string, any>>} */
    this._chatSnapshots = [];
    /** @type {Array<Record<string, any>>} */
    this._wakeSnapshots = [];
  }

  /**
   * 记录一轮主聊真实上下文脱敏结构摘要（不存静态人设全文或全量历史消息）
   * @param {Record<string, any>} snapshot
   */
  recordChat(snapshot) {
    const clean = redactSensitiveData({
      at: snapshot?.at ?? Date.now(),
      eventId: snapshot?.eventId ?? "",
      sessionId: snapshot?.sessionId ?? "",
      channel: snapshot?.channel ?? "",
      depth2Text: snapshot?.depth2Text ?? "",
      historyAnchors: Array.isArray(snapshot?.historyAnchors) ? snapshot.historyAnchors : [],
      lorebookTriggered: Array.isArray(snapshot?.lorebookTriggered)
        ? snapshot.lorebookTriggered
        : [],
      memoryCount: Number(snapshot?.memoryCount || 0),
      memoryIds: Array.isArray(snapshot?.memoryIds) ? snapshot.memoryIds : [],
      ...(Array.isArray(snapshot?.memoryScores) ? { memoryScores: snapshot.memoryScores } : {}),
      memoryChars: Number(snapshot?.memoryChars || 0),
      ...(snapshot?.outboundCleaning ? { outboundCleaning: snapshot.outboundCleaning } : {}),
    });
    this._chatSnapshots.push(clean);
    if (this._chatSnapshots.length > this.maxChat) {
      this._chatSnapshots.splice(0, this._chatSnapshots.length - this.maxChat);
    }
  }

  /**
   * 补充更新指定 eventId 的主聊快照（例如在出站清洗完成后附加 outboundCleaning）
   * @param {string} eventId
   * @param {Record<string, any>} patch
   */
  patchChatByEventId(eventId, patch) {
    if (!eventId || !patch || typeof patch !== "object") return;
    for (let i = this._chatSnapshots.length - 1; i >= 0; i -= 1) {
      if (this._chatSnapshots[i]?.eventId === eventId) {
        const cleanPatch = redactSensitiveData(patch);
        this._chatSnapshots[i] = {
          ...this._chatSnapshots[i],
          ...(cleanPatch.outboundCleaning
            ? { outboundCleaning: cleanPatch.outboundCleaning }
            : {}),
        };
        break;
      }
    }
  }

  /**
   * 记录一次后台 wake 推理真实上下文与原始模型决策脱敏快照
   * @param {Record<string, any>} snapshot
   */
  recordWake(snapshot) {
    const clean = redactSensitiveData(snapshot);
    this._wakeSnapshots.push(clean);
    if (this._wakeSnapshots.length > this.maxWake) {
      this._wakeSnapshots.splice(0, this._wakeSnapshots.length - this.maxWake);
    }
  }

  /**
   * 读取快照（默认仅返回最新 1 轮，支持 index=0..N-1 翻阅指定轮，单次仅 1 轮）
   * @param {'all'|'chat'|'wake'} [kind]
   * @param {number} [index]
   */
  getSnapshots(kind = "all", index = 0) {
    const normKind = kind === "chat" || kind === "wake" ? kind : "all";
    const idx =
      typeof index === "number" && Number.isFinite(index) && index >= 0
        ? Math.trunc(index)
        : 0;
    /**
     * @param {Array<Record<string, any>>} arr
     */
    const pickOne = (arr) => {
      if (!arr || arr.length === 0) return [];
      const pos = arr.length - 1 - idx;
      if (pos < 0 || pos >= arr.length) return [];
      return [arr[pos]];
    };
    return {
      maxChat: this.maxChat,
      maxWake: this.maxWake,
      chatCount: this._chatSnapshots.length,
      wakeCount: this._wakeSnapshots.length,
      index: idx,
      ...(normKind === "all" || normKind === "chat"
        ? { chat: pickOne(this._chatSnapshots) }
        : {}),
      ...(normKind === "all" || normKind === "wake"
        ? { wake: pickOne(this._wakeSnapshots) }
        : {}),
    };
  }
}

/**
 * 宿主内全量只读自省模块（零写/删/重启/Shell/网络权限）
 */
export class SelfInspector {
  /**
   * @param {{
   *   projectRoot: string,
   *   staticConfig?: import('../types.mjs').StaticConfig,
   *   getRuntimeConfig?: () => import('../types.mjs').RuntimeConfig,
   *   store?: import('./session-store.mjs').SessionStore | null,
   *   wakeLoop?: import('../worker/wake-loop.mjs').WakeLoopWorker | null,
   *   chatEngine?: import('./chat-engine.mjs').ChatEngine | null,
   *   memoryClient?: import('./memory-client.mjs').ReadOnlyMemoryClient | null,
   *   bookLibrary?: import('./book-library.mjs').BookLibrary | null,
   *   cdpBrowser?: import('../butler/cdp-browser.mjs').CdpBrowserClient | null,
   *   getFeishuStatus?: () => Record<string, any>,
   *   logBuffer?: InMemoryLogBuffer,
   *   snapshotStore?: PromptSnapshotStore,
   *   nowFn?: () => number
   * }} deps
   */
  constructor(deps) {
    this.projectRoot = path.resolve(deps.projectRoot || process.cwd());
    try {
      this._realProjectRoot = fs.realpathSync(this.projectRoot);
    } catch {
      this._realProjectRoot = this.projectRoot;
    }
    this.staticConfig = deps.staticConfig ?? null;
    this.getRuntimeConfig = deps.getRuntimeConfig ?? (() => /** @type {any} */ ({}));
    this.store = deps.store ?? null;
    this.wakeLoop = deps.wakeLoop ?? null;
    this.chatEngine = deps.chatEngine ?? null;
    this.memoryClient = deps.memoryClient ?? null;
    this.bookLibrary = deps.bookLibrary ?? null;
    this.cdpBrowser = deps.cdpBrowser ?? null;
    this.getFeishuStatus = deps.getFeishuStatus ?? null;
    this.logBuffer = deps.logBuffer ?? new InMemoryLogBuffer({ nowFn: deps.nowFn });
    this.snapshotStore = deps.snapshotStore ?? new PromptSnapshotStore();
    this.forbiddenExternalPaths = Array.isArray(deps.forbiddenExternalPaths)
      ? deps.forbiddenExternalPaths.filter((p) => typeof p === "string" && p.trim())
      : [];
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this._bootedAt = this.nowFn();
  }

  /**
   * 汇总配置驱动的外部禁区路径列表（含 privateWorkspace 私有目录与显式配置禁区）
   * @returns {string[]}
   */
  _getForbiddenExternalPaths() {
    /** @type {string[]} */
    const list = [...this.forbiddenExternalPaths];
    try {
      const runtime = this.getRuntimeConfig?.();
      const extra = runtime?.selfInspector?.forbiddenExternalPaths;
      if (Array.isArray(extra)) {
        for (const item of extra) {
          if (typeof item === "string" && item.trim()) list.push(item.trim());
        }
      }
      const pw = runtime?.privateWorkspace;
      if (pw && typeof pw === "object") {
        for (const k of ["dir", "diaryDir", "notebookPath", "scrapbookPath", "presencePath"]) {
          const val = pw[k];
          if (typeof val === "string" && val.trim()) {
            const norm = val.trim().replace(/\\/g, "/").replace(/^\.\//, "");
            if (norm) list.push(norm);
          }
        }
      }
    } catch {
      // ignore runtime config read error
    }
    return Array.from(new Set(list));
  }

  /**
   * 延迟绑定运行时对象（如循环引用的 chatEngine / getFeishuStatus）
   * @param {{
   *   chatEngine?: import('./chat-engine.mjs').ChatEngine | null,
   *   wakeLoop?: import('../worker/wake-loop.mjs').WakeLoopWorker | null,
   *   getFeishuStatus?: () => Record<string, any>
   * }} refs
   */
  attachRuntime(refs) {
    if (refs.chatEngine !== undefined) this.chatEngine = refs.chatEngine;
    if (refs.wakeLoop !== undefined) this.wakeLoop = refs.wakeLoop;
    if (refs.getFeishuStatus !== undefined) this.getFeishuStatus = refs.getFeishuStatus;
  }

  /**
   * 统一入口：执行只读自省动作，强制脱敏并裁剪至 <= maxChars（硬顶 6000）
   * @param {Record<string, any>} rawArgs
   * @param {{ userId?: string, now?: number }} [ctx]
   * @returns {Record<string, any>}
   */
  inspect(rawArgs = {}, ctx = {}) {
    const action = String(rawArgs?.action || "manifest").trim().toLowerCase();
    const rawMax = Number(rawArgs?.maxChars);
    const maxChars =
      Number.isFinite(rawMax) && rawMax > 0
        ? Math.max(500, Math.min(MAX_INSPECT_CHARS, Math.trunc(rawMax)))
        : DEFAULT_INSPECT_CHARS;

    /** @type {Record<string, any>} */
    let result;
    try {
      switch (action) {
        case "manifest":
          result = this._inspectManifest();
          break;
        case "source_list":
          result = this._inspectSourceList(rawArgs);
          break;
        case "source_search":
          result = this._inspectSourceSearch(rawArgs);
          break;
        case "source_read":
          result = this._inspectSourceRead(rawArgs, maxChars);
          break;
        case "config":
          result = this._inspectConfig(rawArgs, maxChars);
          break;
        case "db_schema":
          result = this._inspectDbSchema(ctx.userId);
          break;
        case "db_table":
          result = this._inspectDbTable(rawArgs, ctx.userId);
          break;
        case "wake_ledger":
          result = this._inspectWakeLedger(ctx.userId, ctx.now);
          break;
        case "runtime_status":
          result = this._inspectRuntimeStatus(ctx.userId, ctx.now);
          break;
        case "diagnostics":
          result = this._inspectDiagnostics(rawArgs);
          break;
        case "logs":
          result = this._inspectLogs(rawArgs, maxChars);
          break;
        case "prompt_snapshot":
          result = this._inspectPromptSnapshot(rawArgs);
          break;
        case "image_gen_ledger":
          result = this._inspectImageGenLedger(rawArgs);
          break;
        default:
          result = {
            ok: false,
            action,
            error: `不支持的 action: ${action}`,
          };
      }
    } catch (err) {
      result = {
        ok: false,
        action,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const redacted = redactSensitiveData(result);
    return this._enforceCharBudget(redacted, maxChars);
  }

  /**
   * 将任意脱敏结果硬裁剪至 JSON 字符串长度 <= maxChars
   * @param {Record<string, any>} obj
   * @param {number} maxChars
   * @returns {Record<string, any>}
   */
  _enforceCharBudget(obj, maxChars) {
    const serialized = JSON.stringify(obj);
    if (serialized.length <= maxChars) {
      return obj;
    }

    // 优先裁剪已知大数组字段（items / rows / matches / files / chat / wake / recentEvents）
    const clone = { ...obj };
    const listFields = ["items", "rows", "matches", "files", "chat", "wake", "tables"];
    for (const key of listFields) {
      if (Array.isArray(clone[key]) && clone[key].length > 1) {
        const arr = clone[key].slice();
        while (arr.length > 1 && JSON.stringify({ ...clone, [key]: arr, truncated: true }).length > maxChars) {
          arr.pop();
        }
        clone[key] = arr;
        clone.truncated = true;
        if (JSON.stringify(clone).length <= maxChars) {
          return clone;
        }
      }
    }

    // 其次裁剪大文本字段（content / text）
    if (typeof clone.content === "string" && clone.content.length > 200) {
      const overhead = JSON.stringify({ ...clone, content: "", truncated: true }).length + 40;
      const budget = Math.max(120, maxChars - overhead);
      clone.content = `${clone.content.slice(0, budget)}…`;
      clone.truncated = true;
      if (JSON.stringify(clone).length <= maxChars) {
        return clone;
      }
    }

    // 最终安全保底：截断预览文本，严格保证 <= maxChars
    const previewBudget = Math.max(200, maxChars - 180);
    return {
      ok: Boolean(obj.ok),
      action: obj.action || "",
      truncated: true,
      maxChars,
      hint: "结果超出单次字符上限，请使用 offset / limit / startLine / endLine 分页读取",
      preview: `${serialized.slice(0, previewBudget)}…`,
    };
  }

  /**
   * 读取 package.json 版本号
   * @returns {string}
   */
  _readPackageVersion() {
    try {
      const pkgPath = path.join(this._realProjectRoot, "package.json");
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        return String(pkg?.version || "unknown");
      }
    } catch {
      // ignore
    }
    return "unknown";
  }

  /**
   * 1. 能力与边界地图
   */
  _inspectManifest() {
    const runtime = this.getRuntimeConfig() || {};
    /** @type {string[]} */
    const mountedMainTools = [];
    if (runtime.butler?.enabled && this.chatEngine?.butlerRunner) {
      mountedMainTools.push("ask_butler");
    }
    if (this.wakeLoop) {
      mountedMainTools.push("my_wake_schedule");
    }
    mountedMainTools.push("inspect_self");

    return {
      ok: true,
      action: "manifest",
      version: this._readPackageVersion(),
      schemaVersion: SCHEMA_VERSION,
      readOnly: true,
      defaultMaxChars: DEFAULT_INSPECT_CHARS,
      maxChars: MAX_INSPECT_CHARS,
      readableViews: {
        manifest: "能力与边界地图",
        source: ["source_list", "source_search", "source_read (仅本宿主 src/**, tools/**, package.json；默认80行/顶160行)"],
        config: "脱敏后的 runtime.json / host-manual.md / lorebook.json / few-shots.json / persona-core.md / upgrade-state.json 及 .env/token 存在性与键名元数据",
        database: ["db_schema", `db_table (默认10行/顶30行；messages与sessions仅返回统计不含正文；白名单: ${ALLOWED_DB_TABLES.join(", ")})`],
        runtime: ["wake_ledger", "runtime_status", "diagnostics"],
        logs: "进程内脱敏环形日志缓冲(留存500条，默认15条/顶50条，不含聊天/便签/日记正文) + 只读 logs/upgrade.log 末尾",
        promptSnapshot: `真实上下文审计快照(留存主聊${this.snapshotStore.maxChat}轮+后台wake${this.snapshotStore.maxWake}次，默认仅返回最新1轮，按index翻阅)`,
        imageGenLedger: "只读生图/改图留痕账本摘要与统计（image_gen_ledger，含模式、模型、参考图名、成功/失败与双端出站送达状态，零密钥与敏感路径）",
      },
      mountedMainTools,
      serverHardReadOnly: ["xiangchu-mem (服务端硬只读，仅 recall/list/status)"],
      forbiddenTargets: [
        "任何 API Key / Token / Secret / Password / Cookie / Authorization 原文",
        ".env / *.token / browser.env 原文",
        "cleared-backups 隔离备份目录",
        "私有三件套（日记/本子/剪贴本，不纳入 inspect_self，继续走原有专用通道）",
        "外部工作区与其他进程目录（配置驱动禁区列表）",
        "任意写文件、删文件、重启进程、执行 Shell、发起外部网络请求",
      ],
      humanConfirmationWriteOps: [
        "正式长期记忆入库（approve-memories）",
        "修改 runtime.json / persona-core.md / host-manual.md / 源码",
        "版本热升级、回滚与重启服务",
      ],
    };
  }

  /**
   * 递归收集宿主允许只读的源码文件（src/**, tools/**, package.json）
   * 严格跳过 node_modules / data / .git / cleared-backups / 符号链接越界
   * @returns {Array<{ relPath: string, absPath: string, sizeBytes: number }>}
   */
  _collectAllowedSourceFiles() {
    /** @type {Array<{ relPath: string, absPath: string, sizeBytes: number }>} */
    const out = [];
    const skipDirs = new Set(["node_modules", "data", ".git", "cleared-backups", "dist"]);

    const pkgPath = path.join(this._realProjectRoot, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const realPkg = fs.realpathSync(pkgPath);
        if (this._isInsideRoot(realPkg) && fs.statSync(realPkg).isFile()) {
          out.push({
            relPath: "package.json",
            absPath: realPkg,
            sizeBytes: fs.statSync(realPkg).size,
          });
        }
      } catch {
        // ignore
      }
    }

    /**
     * @param {string} relDir
     */
    const walk = (relDir) => {
      const absDir = path.join(this._realProjectRoot, relDir);
      if (!fs.existsSync(absDir)) return;
      let realDir;
      try {
        realDir = fs.realpathSync(absDir);
        if (!this._isInsideRoot(realDir) || !fs.statSync(realDir).isDirectory()) return;
      } catch {
        return;
      }
      const entries = fs.readdirSync(realDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        if (skipDirs.has(lower) || entry.name.startsWith(".")) continue;
        const nextRel = `${relDir}/${entry.name}`;
        if (checkForbiddenInspectTarget(nextRel, this._getForbiddenExternalPaths()).forbidden) continue;
        const nextAbs = path.join(realDir, entry.name);
        try {
          const realChild = fs.realpathSync(nextAbs);
          if (!this._isInsideRoot(realChild)) continue;
          const st = fs.statSync(realChild);
          if (st.isDirectory()) {
            walk(nextRel);
          } else if (st.isFile()) {
            out.push({
              relPath: nextRel,
              absPath: realChild,
              sizeBytes: st.size,
            });
          }
        } catch {
          // ignore unreadable entry
        }
      }
    };

    walk("src");
    walk("tools");
    return out;
  }

  /**
   * 校验 realPath 严格位于 projectRoot 内
   * @param {string} realPath
   * @returns {boolean}
   */
  _isInsideRoot(realPath) {
    const rootWithSep = this._realProjectRoot.endsWith(path.sep)
      ? this._realProjectRoot
      : `${this._realProjectRoot}${path.sep}`;
    return realPath === this._realProjectRoot || realPath.startsWith(rootWithSep);
  }

  /**
   * 校验源码只读路径（严格 realpath + 白名单 src/** / tools/** / package.json）
   * @param {string} relPath
   * @returns {{ ok: true, relPath: string, absPath: string } | { ok: false, error: string }}
   */
  _resolveAllowedSourcePath(relPath) {
    const cleanRel = String(relPath || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!cleanRel) {
      return { ok: false, error: "缺少 path 参数" };
    }
    const forbid = checkForbiddenInspectTarget(cleanRel, this._getForbiddenExternalPaths());
    if (forbid.forbidden) {
      return { ok: false, error: forbid.reason || "禁止访问该路径" };
    }
    if (
      cleanRel.includes("..") ||
      cleanRel.includes("\0") ||
      path.isAbsolute(String(relPath || "").trim())
    ) {
      return { ok: false, error: "路径非法：严禁路径穿越或绝对路径" };
    }
    const isAllowedScope =
      cleanRel === "package.json" ||
      cleanRel.startsWith("src/") ||
      cleanRel.startsWith("tools/");
    if (!isAllowedScope) {
      return {
        ok: false,
        error: "源码只读仅限 src/**、tools/** 与 package.json",
      };
    }

    const candidate = path.resolve(this._realProjectRoot, cleanRel);
    if (!fs.existsSync(candidate)) {
      return { ok: false, error: `文件不存在: ${cleanRel}` };
    }
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      return { ok: false, error: `无法解析路径: ${cleanRel}` };
    }
    if (!this._isInsideRoot(realTarget)) {
      return { ok: false, error: "路径穿越拦截：目标超出宿主根目录" };
    }
    const relFromRoot = path.relative(this._realProjectRoot, realTarget).replace(/\\/g, "/");
    if (checkForbiddenInspectTarget(relFromRoot, this._getForbiddenExternalPaths()).forbidden) {
      return { ok: false, error: "禁止访问受保护路径" };
    }
    if (
      relFromRoot !== "package.json" &&
      !relFromRoot.startsWith("src/") &&
      !relFromRoot.startsWith("tools/")
    ) {
      return { ok: false, error: "符号链接越界：仅允许读取 src/**、tools/** 与 package.json" };
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      return { ok: false, error: `目标不是普通文件: ${cleanRel}` };
    }
    return { ok: true, relPath: relFromRoot, absPath: realTarget };
  }

  /**
   * 2a. 列出宿主源码文件
   * @param {Record<string, any>} args
   */
  _inspectSourceList(args) {
    const prefix = String(args?.path || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (prefix) {
      const forbid = checkForbiddenInspectTarget(prefix, this._getForbiddenExternalPaths());
      if (forbid.forbidden) {
        return { ok: false, action: "source_list", error: forbid.reason };
      }
      if (prefix.includes("..")) {
        return { ok: false, action: "source_list", error: "路径非法：严禁路径穿越" };
      }
    }
    const all = this._collectAllowedSourceFiles().filter((f) =>
      prefix ? f.relPath.startsWith(prefix) : true
    );
    const offset = Math.max(0, Math.trunc(Number(args?.offset || 0)));
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(args?.limit || 80))));
    const slice = all.slice(offset, offset + limit).map((f) => ({
      path: f.relPath,
      sizeBytes: f.sizeBytes,
    }));
    return {
      ok: true,
      action: "source_list",
      total: all.length,
      offset,
      limit,
      hasMore: offset + slice.length < all.length,
      files: slice,
    };
  }

  /**
   * 2b. 搜索宿主源码关键词（返回匹配文件名与行号）
   * @param {Record<string, any>} args
   */
  _inspectSourceSearch(args) {
    const query = String(args?.query || "").trim();
    if (!query) {
      return { ok: false, action: "source_search", error: "缺少 query 关键词参数" };
    }
    const prefix = String(args?.path || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (
      prefix &&
      (prefix.includes("..") ||
        checkForbiddenInspectTarget(prefix, this._getForbiddenExternalPaths()).forbidden)
    ) {
      return { ok: false, action: "source_search", error: "路径非法或受保护" };
    }
    const kwLower = query.toLowerCase();
    const files = this._collectAllowedSourceFiles().filter((f) =>
      prefix ? f.relPath.startsWith(prefix) : true
    );
    /** @type {Array<{ file: string, line: number, text: string }>} */
    const allMatches = [];
    const hardScanCap = 500;
    for (const f of files) {
      if (allMatches.length >= hardScanCap) break;
      let raw;
      try {
        raw = fs.readFileSync(f.absPath, "utf8");
      } catch {
        continue;
      }
      const lines = raw.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(kwLower)) {
          const snippet = redactSensitiveString(lines[i].trim());
          allMatches.push({
            file: f.relPath,
            line: i + 1,
            text: snippet.length > 140 ? `${snippet.slice(0, 139)}…` : snippet,
          });
          if (allMatches.length >= hardScanCap) break;
        }
      }
    }
    const offset = Math.max(0, Math.trunc(Number(args?.offset || 0)));
    const limit = Math.max(1, Math.min(80, Math.trunc(Number(args?.limit || 30))));
    const matches = allMatches.slice(offset, offset + limit);
    return {
      ok: true,
      action: "source_search",
      query,
      total: allMatches.length,
      offset,
      limit,
      hasMore: offset + matches.length < allMatches.length,
      matches,
    };
  }

  /**
   * 2c. 按行号只读宿主源码（带行号、分页、字符上限）
   * @param {Record<string, any>} args
   * @param {number} maxChars
   */
  _inspectSourceRead(args, maxChars) {
    const resolved = this._resolveAllowedSourcePath(args?.path);
    if (!resolved.ok) {
      return { ok: false, action: "source_read", error: resolved.error };
    }
    const raw = fs.readFileSync(resolved.absPath, "utf8");
    return this._formatNumberedTextSlice({
      action: "source_read",
      filePath: resolved.relPath,
      raw,
      startLine: args?.startLine,
      endLine: args?.endLine,
      limit: args?.limit,
      maxChars,
    });
  }

  /**
   * 通用按行号切片输出（供 source_read / config / upgrade.log 复用）
   * @param {{
   *   action: string,
   *   filePath: string,
   *   raw: string,
   *   startLine?: number,
   *   endLine?: number,
   *   limit?: number,
   *   maxChars: number
   * }} opts
   */
  _formatNumberedTextSlice(opts) {
    const lines = String(opts.raw || "").split(/\r?\n/);
    const totalLines = lines.length;
    const startLine = Math.max(1, Math.trunc(Number(opts.startLine || 1)));
    const isSourceRead = opts.action === "source_read";
    const defaultLines = isSourceRead ? DEFAULT_SOURCE_READ_LINES : DEFAULT_SOURCE_READ_LINES;
    const hardMaxLines = isSourceRead ? MAX_SOURCE_READ_LINES : MAX_SOURCE_READ_LINES;
    const rawLimit = Number(opts.limit);
    const defaultSpan =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(hardMaxLines, Math.trunc(rawLimit)))
        : defaultLines;
    const requestedEnd =
      opts.endLine !== undefined && Number.isFinite(Number(opts.endLine))
        ? Math.min(
            startLine + hardMaxLines - 1,
            Math.max(startLine, Math.trunc(Number(opts.endLine)))
          )
        : startLine + defaultSpan - 1;
    const effectiveEnd = Math.min(totalLines, requestedEnd);

    const contentBudget = Math.max(400, opts.maxChars - 320);
    /** @type {string[]} */
    const outLines = [];
    let usedChars = 0;
    let actualEndLine = startLine - 1;
    let clippedByChars = false;

    for (let ln = startLine; ln <= effectiveEnd; ln += 1) {
      const formatted = `${ln}: ${redactSensitiveString(lines[ln - 1] ?? "")}`;
      const nextCost = usedChars + formatted.length + (outLines.length > 0 ? 1 : 0);
      if (outLines.length > 0 && nextCost > contentBudget) {
        clippedByChars = true;
        break;
      }
      if (outLines.length === 0 && formatted.length > contentBudget) {
        outLines.push(`${formatted.slice(0, contentBudget - 1)}…`);
        actualEndLine = ln;
        clippedByChars = true;
        break;
      }
      outLines.push(formatted);
      usedChars = nextCost;
      actualEndLine = ln;
    }

    const hasMore = actualEndLine < totalLines;
    return {
      ok: true,
      action: opts.action,
      path: opts.filePath,
      totalLines,
      startLine,
      endLine: Math.max(startLine, actualEndLine),
      hasMore,
      ...(hasMore ? { nextLine: actualEndLine + 1 } : {}),
      ...(clippedByChars ? { truncated: true } : {}),
      content: outLines.join("\n"),
    };
  }

  /**
   * 3. 生效配置与规则全文（强制脱敏，硬拒 .env / *.token / browser.env 原文）
   * @param {Record<string, any>} args
   * @param {number} maxChars
   */
  _inspectConfig(args, maxChars) {
    const rawTarget = String(args?.path || args?.target || "summary").trim();
    const normTarget = rawTarget.replace(/\\/g, "/").replace(/^\/+/, "");
    const lowerTarget = normTarget.toLowerCase();

    const forbid = checkForbiddenInspectTarget(normTarget, this._getForbiddenExternalPaths());
    if (forbid.forbidden) {
      if (forbid.kind === "env_or_token") {
        const candidatePath = path.resolve(this._realProjectRoot, normTarget);
        const isSafeInside =
          !normTarget.includes("..") && this._isInsideRoot(candidatePath);
        const meta =
          isSafeInside && (lowerTarget.endsWith(".env") || lowerTarget.includes("browser.env"))
            ? inspectEnvFileMetadata(candidatePath)
            : isSafeInside && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()
              ? { exists: true, sizeBytes: fs.statSync(candidatePath).size }
              : { exists: false, sizeBytes: 0 };
        return {
          ok: false,
          action: "config",
          blocked: true,
          target: normTarget,
          error: forbid.reason,
          metadata: meta,
        };
      }
      return {
        ok: false,
        action: "config",
        blocked: true,
        target: normTarget,
        error: forbid.reason,
      };
    }

    const resolveRel = (/** @type {string} */ rel) =>
      path.isAbsolute(rel) ? rel : path.resolve(this._realProjectRoot, rel);

    const personaCoreCandidates = [
      this.staticConfig?.persona?.coreMdPath
        ? resolveRel(this.staticConfig.persona.coreMdPath)
        : "",
      path.join(this._realProjectRoot, "config", "persona-core.md"),
      this.staticConfig?.persona?.fallbackCoreMdPath
        ? resolveRel(this.staticConfig.persona.fallbackCoreMdPath)
        : "",
      path.join(this._realProjectRoot, "config", "persona-core.sample.md"),
    ].filter(Boolean);
    const personaCorePath =
      personaCoreCandidates.find((p) => fs.existsSync(p)) ||
      path.join(this._realProjectRoot, "config", "persona-core.md");

    const hostManualPath = this.staticConfig?.persona?.hostManualPath
      ? resolveRel(this.staticConfig.persona.hostManualPath)
      : path.join(this._realProjectRoot, "config", "host-manual.md");
    const fewShotsPath = this.staticConfig?.persona?.fewShotPath
      ? resolveRel(this.staticConfig.persona.fewShotPath)
      : path.join(this._realProjectRoot, "config", "few-shots.json");
    const lorebookPath = path.join(this._realProjectRoot, "config", "lorebook.json");
    const upgradeStateCandidates = [
      path.join(this._realProjectRoot, "data", "upgrade-state.json"),
      path.join(this._realProjectRoot, "upgrade-state.json"),
    ];
    const upgradeStatePath =
      upgradeStateCandidates.find((p) => fs.existsSync(p)) || upgradeStateCandidates[0];

    const dotEnvPath = path.join(this._realProjectRoot, ".env");
    const browserEnvCandidates = [
      path.join(this._realProjectRoot, "config", "browser.env"),
      path.join(this._realProjectRoot, "browser.env"),
    ];
    const browserEnvPath =
      browserEnvCandidates.find((p) => fs.existsSync(p)) || browserEnvCandidates[0];

    const webchatTokenPath = this.staticConfig?.channels?.webchat?.tokenFile
      ? resolveRel(this.staticConfig.channels.webchat.tokenFile)
      : path.join(this._realProjectRoot, "data", "webchat.token");

    const getEnvMetaSummary = () => ({
      dotEnv: inspectEnvFileMetadata(dotEnvPath),
      browserEnv: inspectEnvFileMetadata(browserEnvPath),
      webchatFile:
        fs.existsSync(webchatTokenPath) && fs.statSync(webchatTokenPath).isFile()
          ? { file: path.basename(webchatTokenPath), exists: true, sizeBytes: fs.statSync(webchatTokenPath).size }
          : { file: path.basename(webchatTokenPath), exists: false, sizeBytes: 0 },
    });

    if (lowerTarget === "summary" || lowerTarget === "") {
      const statSummary = (/** @type {string} */ p) =>
        fs.existsSync(p) && fs.statSync(p).isFile()
          ? { exists: true, sizeBytes: fs.statSync(p).size }
          : { exists: false, sizeBytes: 0 };
      return {
        ok: true,
        action: "config",
        target: "summary",
        readableTargets: [
          "runtime.json",
          "host-manual.md",
          "lorebook.json",
          "few-shots.json",
          "persona-core.md",
          "upgrade-state.json",
          "env_meta",
        ],
        files: {
          "host-manual.md": statSummary(hostManualPath),
          "lorebook.json": statSummary(lorebookPath),
          "few-shots.json": statSummary(fewShotsPath),
          "persona-core.md": statSummary(personaCorePath),
          "upgrade-state.json": statSummary(upgradeStatePath),
        },
        sensitiveFilesMetaOnly: getEnvMetaSummary(),
        runtimeConfig: redactSensitiveData(this.getRuntimeConfig()),
      };
    }

    if (lowerTarget === "env_meta" || lowerTarget === "env") {
      return {
        ok: true,
        action: "config",
        target: "env_meta",
        note: "仅返回存在性、字节大小与已配置/未配置的环境变量键名，严禁返回原文",
        ...getEnvMetaSummary(),
      };
    }

    if (lowerTarget === "runtime.json" || lowerTarget === "config/runtime.json") {
      const redactedRuntime = redactSensitiveData(this.getRuntimeConfig());
      const raw = JSON.stringify(redactedRuntime, null, 2);
      if (args?.startLine || args?.endLine || raw.length > maxChars - 320) {
        return this._formatNumberedTextSlice({
          action: "config",
          filePath: "config/runtime.json",
          raw,
          startLine: args?.startLine,
          endLine: args?.endLine,
          limit: args?.limit,
          maxChars,
        });
      }
      return {
        ok: true,
        action: "config",
        target: "runtime.json",
        config: redactedRuntime,
      };
    }

    /** @type {Record<string, { label: string, absPath: string, isJson?: boolean }>} */
    const allowedFileMap = {
      "host-manual.md": { label: "config/host-manual.md", absPath: hostManualPath },
      "config/host-manual.md": { label: "config/host-manual.md", absPath: hostManualPath },
      "lorebook.json": { label: "config/lorebook.json", absPath: lorebookPath, isJson: true },
      "config/lorebook.json": { label: "config/lorebook.json", absPath: lorebookPath, isJson: true },
      "few-shots.json": { label: "config/few-shots.json", absPath: fewShotsPath, isJson: true },
      "config/few-shots.json": { label: "config/few-shots.json", absPath: fewShotsPath, isJson: true },
      "persona-core.md": { label: "config/persona-core.md", absPath: personaCorePath },
      "config/persona-core.md": { label: "config/persona-core.md", absPath: personaCorePath },
      "upgrade-state.json": { label: "data/upgrade-state.json", absPath: upgradeStatePath, isJson: true },
      "data/upgrade-state.json": { label: "data/upgrade-state.json", absPath: upgradeStatePath, isJson: true },
    };

    const spec = allowedFileMap[lowerTarget];
    if (!spec) {
      return {
        ok: false,
        action: "config",
        target: normTarget,
        error: `不支持的配置目标: ${normTarget}（允许 runtime.json / host-manual.md / lorebook.json / few-shots.json / persona-core.md / upgrade-state.json / env_meta）`,
      };
    }

    if (!fs.existsSync(spec.absPath)) {
      return {
        ok: false,
        action: "config",
        target: spec.label,
        error: `配置文件不存在: ${spec.label}`,
      };
    }

    let rawText = fs.readFileSync(spec.absPath, "utf8");
    if (spec.isJson) {
      try {
        const parsed = JSON.parse(rawText);
        rawText = JSON.stringify(redactSensitiveData(parsed), null, 2);
      } catch {
        rawText = redactSensitiveString(rawText);
      }
    } else {
      rawText = redactSensitiveString(rawText);
    }

    return this._formatNumberedTextSlice({
      action: "config",
      filePath: spec.label,
      raw: rawText,
      startLine: args?.startLine,
      endLine: args?.endLine,
      limit: args?.limit,
      maxChars,
    });
  }

  /**
   * 计算当前活跃会话切窗进度（轮数、last_prompt_tokens 对比软/硬阈值）
   * @param {string} [userId]
   */
  _getActiveSessionRolloverProgress(userId) {
    if (!this.store) return null;
    const runtime = this.getRuntimeConfig() || {};
    const targetUserId =
      userId ||
      this.chatEngine?.resolvePrimarySessionUserId?.(runtime) ||
      this.staticConfig?.userId ||
      "";
    const session = targetUserId ? this.store.getCurrentSession(targetUserId) : null;
    const rolloverCfg = runtime.rollover || {};
    const softTokens = Number(rolloverCfg.softPromptTokens ?? 70000);
    const hardTurnCap = Number(rolloverCfg.hardTurnCap ?? 100);
    const idleMinutesAfterSoft = Number(rolloverCfg.idleMinutesAfterSoft ?? 20);
    if (!session) {
      return {
        hasActiveSession: false,
        softPromptTokens: softTokens,
        hardTurnCap,
        idleMinutesAfterSoft,
      };
    }
    return {
      hasActiveSession: true,
      sessionId: session.session_id,
      userId: session.user_id,
      status: session.status,
      turnCount: session.turn_count,
      hardTurnCap,
      turnProgressPct: hardTurnCap > 0 ? Math.round((session.turn_count / hardTurnCap) * 100) : 0,
      lastPromptTokens: session.last_prompt_tokens,
      softPromptTokens: softTokens,
      tokenProgressPct:
        softTokens > 0 ? Math.round((session.last_prompt_tokens / softTokens) * 100) : 0,
      idleMinutesAfterSoft,
      lastMessageAt: session.last_message_at,
    };
  }

  /**
   * 4a. SQLite 全表结构只读
   * @param {string} [userId]
   */
  _inspectDbSchema(userId) {
    if (!this.store?.db) {
      return { ok: false, action: "db_schema", error: "SessionStore 未挂载" };
    }
    const tableRows = /** @type {Array<{ name: string }>} */ (
      this.store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC"
        )
        .all()
    );
    const tables = tableRows.map((t) => {
      const name = String(t.name);
      const safeIdent = name.replace(/"/g, '""');
      /** @type {string[]} */
      let columns = [];
      let rowCount = 0;
      try {
        columns = /** @type {any[]} */ (
          this.store.db.prepare(`PRAGMA table_info("${safeIdent}")`).all()
        ).map((c) => `${String(c.name)}:${String(c.type || "ANY")}${Number(c.pk) ? "*" : ""}`);
      } catch {
        // ignore virtual table pragma issues
      }
      try {
        const cnt = /** @type {{ c?: number } | undefined} */ (
          this.store.db.prepare(`SELECT COUNT(*) AS c FROM "${safeIdent}"`).get()
        );
        rowCount = Number(cnt?.c || 0);
      } catch {
        // ignore
      }
      return {
        name,
        whitelisted: ALLOWED_DB_TABLE_SET.has(name),
        rowCount,
        columns,
      };
    });
    return {
      ok: true,
      action: "db_schema",
      schemaVersion: this.store.getSchemaVersion(),
      allowedTables: [...ALLOWED_DB_TABLES],
      rolloverProgress: this._getActiveSessionRolloverProgress(userId),
      tables,
    };
  }

  /**
   * 4b. SQLite 白名单表分页只读明细（不接受任意裸 SQL）
   * @param {Record<string, any>} args
   * @param {string} [userId]
   */
  _inspectDbTable(args, userId) {
    if (!this.store?.db) {
      return { ok: false, action: "db_table", error: "SessionStore 未挂载" };
    }
    const table = String(args?.table || "").trim();
    if (!ALLOWED_DB_TABLE_SET.has(table)) {
      return {
        ok: false,
        action: "db_table",
        error: `表名不在只读白名单内: "${table}"（允许: ${ALLOWED_DB_TABLES.join(", ")}）`,
      };
    }

    const offset = Math.max(0, Math.trunc(Number(args?.offset || 0)));
    const rawLimit = Number(args?.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(MAX_DB_TABLE_LIMIT, Math.trunc(rawLimit)))
        : DEFAULT_DB_TABLE_LIMIT;
    const totalRow = /** @type {{ c?: number } | undefined} */ (
      this.store.db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get()
    );
    const total = Number(totalRow?.c || 0);

    // 隐私与正文收口：messages 与 sessions 仅返回计数、时间范围与当前会话切窗进度，严禁倾倒历史正文
    if (table === "messages") {
      const rangeRow = /** @type {{ first_at?: number | null, last_at?: number | null, user_cnt?: number, asst_cnt?: number } | undefined} */ (
        this.store.db
          .prepare(
            "SELECT MIN(created_at) AS first_at, MAX(created_at) AS last_at, SUM(CASE WHEN role='user' THEN 1 ELSE 0 END) AS user_cnt, SUM(CASE WHEN role='assistant' THEN 1 ELSE 0 END) AS asst_cnt FROM messages"
          )
          .get()
      );
      return {
        ok: true,
        action: "db_table",
        table: "messages",
        summaryOnly: true,
        total,
        userMessageCount: Number(rangeRow?.user_cnt || 0),
        assistantMessageCount: Number(rangeRow?.asst_cnt || 0),
        firstMessageAt: Number(rangeRow?.first_at || 0) || null,
        lastMessageAt: Number(rangeRow?.last_at || 0) || null,
        rolloverProgress: this._getActiveSessionRolloverProgress(userId),
      };
    }

    if (table === "sessions") {
      const rangeRow = /** @type {{ first_at?: number | null, last_at?: number | null, active_cnt?: number, sealed_cnt?: number } | undefined} */ (
        this.store.db
          .prepare(
            "SELECT MIN(created_at) AS first_at, MAX(last_message_at) AS last_at, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_cnt, SUM(CASE WHEN status='sealed' THEN 1 ELSE 0 END) AS sealed_cnt FROM sessions"
          )
          .get()
      );
      return {
        ok: true,
        action: "db_table",
        table: "sessions",
        summaryOnly: true,
        total,
        activeSessionCount: Number(rangeRow?.active_cnt || 0),
        sealedSessionCount: Number(rangeRow?.sealed_cnt || 0),
        firstSessionAt: Number(rangeRow?.first_at || 0) || null,
        lastMessageAt: Number(rangeRow?.last_at || 0) || null,
        rolloverProgress: this._getActiveSessionRolloverProgress(userId),
      };
    }

    const rows = /** @type {any[]} */ (
      this.store.db
        .prepare(`SELECT * FROM "${table}" ORDER BY rowid DESC LIMIT ? OFFSET ?`)
        .all(limit, offset)
    );

    return {
      ok: true,
      action: "db_table",
      table,
      total,
      offset,
      limit,
      hasMore: offset + rows.length < total,
      rolloverProgress: this._getActiveSessionRolloverProgress(userId),
      rows,
    };
  }

  /**
   * 5a. 完整唤醒账本直读（不经 HTTP）
   * @param {string} [userId]
   * @param {number} [now]
   */
  _inspectWakeLedger(userId, now) {
    if (!this.wakeLoop) {
      return { ok: false, action: "wake_ledger", error: "WakeLoopWorker 未挂载" };
    }
    const ts = now ?? this.nowFn();
    const status = this.wakeLoop.getWakeStatus(ts, userId);
    const rawEvents = Array.isArray(status?.recentEvents) ? status.recentEvents : [];
    const foldedEvents = foldConsecutiveCooldownSkips(rawEvents);
    return {
      ok: true,
      action: "wake_ledger",
      at: ts,
      status: {
        ...status,
        rawRecentEventsCount: rawEvents.length,
        recentEvents: foldedEvents,
      },
    };
  }

  /**
   * 5b. 全量运行态直读（五盏灯 / 通道健康 / 书架 / 浏览器摘要 / 切窗进度）
   * @param {string} [userId]
   * @param {number} [now]
   */
  _inspectRuntimeStatus(userId, now) {
    const ts = now ?? this.nowFn();
    const runtime = this.getRuntimeConfig() || {};
    const dbPing = this.store ? this.store.ping({ nowMs: ts }) : null;
    const wakeStatus = this.wakeLoop ? this.wakeLoop.getWakeStatus(ts, userId) : null;
    const books = this.bookLibrary
      ? this.bookLibrary.listBooks({ scanExternal: false }).map((b) => ({
          id: b.id,
          title: b.title,
          chapterCount: b.chapter_count,
          bookmark: b.bookmark,
        }))
      : [];
    const feishuStatus = this.getFeishuStatus ? this.getFeishuStatus() : null;
    const homePulseCache = this.chatEngine?._homePulseCache ?? null;

    return {
      ok: true,
      action: "runtime_status",
      version: this._readPackageVersion(),
      schemaVersion: SCHEMA_VERSION,
      bootedAt: this._bootedAt,
      uptimeSec: Math.max(0, Math.floor((ts - this._bootedAt) / 1000)),
      activeTurns: this.chatEngine?.activeTurns ?? 0,
      lights: {
        sqlite: dbPing,
        llm: {
          chatModel: runtime.models?.chat?.model || "",
          workerModel: runtime.models?.worker?.model || "",
          chatConfigured: Boolean(runtime.models?.chat?.baseUrl && runtime.models?.chat?.model),
          workerConfigured: Boolean(
            runtime.models?.worker?.baseUrl && runtime.models?.worker?.model
          ),
        },
        memory: {
          mode: "read_only",
          configured: Boolean(this.memoryClient?.endpoint),
          cachedStatus: homePulseCache?.memory?.status || "unknown",
        },
        browser: {
          enabled: runtime.browser?.enabled !== false,
          cachedStatus: homePulseCache?.cdp?.status || "unknown",
        },
        channels: {
          webchat: {
            enabled: Boolean(this.staticConfig?.channels?.webchat?.enabled),
          },
          feishu: feishuStatus || {
            enabled: Boolean(this.staticConfig?.channels?.feishu?.enabled),
          },
        },
      },
      books: {
        count: books.length,
        items: books.slice(0, 10),
      },
      wakeSummary: wakeStatus
        ? {
            enabled: wakeStatus.enabled,
            nextWakeAt: wakeStatus.nextWakeAt,
            nextWakeSource: wakeStatus.nextWakeSource,
            lastWakeAt: wakeStatus.lastWakeAt,
            lastWakeOutcome: wakeStatus.lastWakeOutcome,
            lastWakeReason: wakeStatus.lastWakeReason || "",
            lastWakeDelivery: wakeStatus.lastWakeDelivery || null,
            lastWakeDeliverySummary: wakeStatus.lastWakeDeliverySummary || "",
            lastWakeToolCalls: Array.isArray(wakeStatus.lastWakeToolCalls)
              ? wakeStatus.lastWakeToolCalls
              : [],
            consecutiveSilentCount: wakeStatus.consecutiveSilentCount,
            sinceLastAssistantMsg: wakeStatus.sinceLastAssistantMsg,
            watchdogStatus: wakeStatus.watchdogStatus,
          }
        : null,
      rolloverProgress: this._getActiveSessionRolloverProgress(userId),
    };
  }

  /**
   * 5c. chat-engine 最近 diagnostics 列表直读
   * @param {Record<string, any>} args
   */
  _inspectDiagnostics(args) {
    if (!this.chatEngine) {
      return { ok: false, action: "diagnostics", error: "ChatEngine 未挂载" };
    }
    const all = this.chatEngine.getRecentDiagnostics(50);
    const offset = Math.max(0, Math.trunc(Number(args?.offset || 0)));
    const limit = Math.max(1, Math.min(50, Math.trunc(Number(args?.limit || 10))));
    const reversed = all.slice().reverse();
    const items = reversed.slice(offset, offset + limit);
    return {
      ok: true,
      action: "diagnostics",
      total: all.length,
      offset,
      limit,
      hasMore: offset + items.length < all.length,
      items,
    };
  }

  /**
   * 6. 进程内脱敏环形日志缓冲（或只读 logs/upgrade.log 末尾）
   * @param {Record<string, any>} args
   * @param {number} maxChars
   */
  _inspectLogs(args, maxChars) {
    const kind = String(args?.kind || "memory").trim().toLowerCase();
    if (kind === "upgrade") {
      const upgradeLogPath = path.join(this._realProjectRoot, "logs", "upgrade.log");
      if (!fs.existsSync(upgradeLogPath)) {
        return {
          ok: true,
          action: "logs",
          kind: "upgrade",
          exists: false,
          content: "",
        };
      }
      const realLog = fs.realpathSync(upgradeLogPath);
      if (!this._isInsideRoot(realLog)) {
        return { ok: false, action: "logs", error: "upgrade.log 路径越界" };
      }
      const raw = fs.readFileSync(realLog, "utf8");
      const allLines = raw.split(/\r?\n/);
      const rawTailLimit = Number(args?.limit);
      const tailLimit =
        Number.isFinite(rawTailLimit) && rawTailLimit > 0
          ? Math.max(1, Math.min(MAX_LOGS_LIMIT, Math.trunc(rawTailLimit)))
          : DEFAULT_LOGS_LIMIT;
      const startLine = Math.max(1, allLines.length - tailLimit + 1);
      return {
        ...this._formatNumberedTextSlice({
          action: "logs",
          filePath: "logs/upgrade.log",
          raw,
          startLine,
          endLine: allLines.length,
          limit: tailLimit,
          maxChars,
        }),
        kind: "upgrade",
        exists: true,
      };
    }

    const res = this.logBuffer.query({
      query: args?.query ?? args?.keyword,
      level: args?.level,
      offset: args?.offset,
      limit: args?.limit,
    });
    return {
      ok: true,
      action: "logs",
      kind: "memory",
      ...res,
    };
  }

  /**
   * 7. 真实上下文审计快照（最近 3 轮主聊 + 最近 5 次后台 wake）
   * @param {Record<string, any>} args
   */
  _inspectPromptSnapshot(args) {
    const kind = String(args?.kind || "all").trim().toLowerCase();
    const normKind = /** @type {'all'|'chat'|'wake'} */ (
      kind === "chat" || kind === "wake" ? kind : "all"
    );
    const rawIndex = Number(args?.index);
    const index =
      Number.isFinite(rawIndex) && rawIndex >= 0 ? Math.trunc(rawIndex) : 0;
    return {
      ok: true,
      action: "prompt_snapshot",
      kind: normKind,
      ...this.snapshotStore.getSnapshots(normKind, index),
    };
  }

  /**
   * 8. 只读生图/改图留痕账本摘要与统计（零明文 Key、零敏感绝对路径）
   * @param {Record<string, any>} args
   */
  _inspectImageGenLedger(args) {
    const runtime = this.getRuntimeConfig() || {};
    const ledgerPath = resolveImageGenLedgerPath(
      runtime.models?.imageGen,
      this._realProjectRoot
    );
    const offset = Math.max(0, Math.trunc(Number(args?.offset || 0)));
    const rawLimit = Number(args?.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.max(1, Math.min(50, Math.trunc(rawLimit)))
        : 10;
    const ledger = readImageGenLedger(ledgerPath, { limit, offset });
    return {
      ok: true,
      action: "image_gen_ledger",
      total: ledger.total,
      okCount: ledger.okCount,
      failedCount: ledger.failedCount,
      byMode: ledger.byMode,
      offset,
      limit,
      hasMore: offset + ledger.items.length < ledger.total,
      items: ledger.items,
    };
  }
}
