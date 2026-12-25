// @ts-check

import fs from "node:fs";
import path from "node:path";

const DEFAULT_SCAN_TURNS = 1;
const MAX_SCAN_TURNS = 2;
const MIN_KEYWORD_LENGTH = 2;
const DEFAULT_MAX_MATCHED_ENTRIES = 3;
const MAX_ENTRY_CONTENT_CHARS = 160;

/**
 * 清理单行注入文本（极简短行，防换行膨胀）
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
function cleanLoreLine(raw, maxChars = MAX_ENTRY_CONTENT_CHARS) {
  const compact = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, maxChars - 1)}…`;
}

/**
 * 从单条对话消息中提取纯文本内容（兼容字符串与多模态分片数组）
 * @param {{ role?: string, content?: unknown } | null | undefined} msg
 * @returns {string}
 */
function extractMessageText(msg) {
  if (!msg) return "";
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/**
 * 校验关键词是否合法（仅允许至少 2 个字符的具体短语，过滤「书」「念」等单字宽泛词）
 * @param {unknown} rawKeyword
 * @returns {string}
 */
export function normalizeLoreKeyword(rawKeyword) {
  const clean = String(rawKeyword || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (Array.from(clean).length < MIN_KEYWORD_LENGTH) {
    return "";
  }
  return clean;
}

/**
 * 按优先级解析轻量世界书路径（兼容 shared/config/lorebook.json 与 config/lorebook.json）：
 * 1. 若传入 explicitPath，直接检查该路径；
 * 2. 依次检查 <projectRoot>/shared/config/lorebook.json、
 *    <dirname(projectRoot)>/shared/config/lorebook.json（双槽热升级布局）、
 *    <projectRoot>/config/lorebook.json；
 * 3. 若均不存在返回 null（调用方优雅降级不报错）。
 *
 * @param {string} [projectRoot]
 * @param {string} [explicitPath]
 * @returns {string | null}
 */
export function resolveLorebookPath(projectRoot = process.cwd(), explicitPath) {
  if (explicitPath && String(explicitPath).trim()) {
    const abs = path.resolve(String(explicitPath).trim());
    if (fs.existsSync(abs)) return abs;
    const exampleCandidate = abs.endsWith(".json")
      ? abs.replace(/\.json$/i, ".example.json")
      : `${abs}.example`;
    if (exampleCandidate !== abs && fs.existsSync(exampleCandidate)) {
      return exampleCandidate;
    }
    return null;
  }
  const absRoot = path.resolve(projectRoot || process.cwd());
  const candidates = [
    path.join(absRoot, "shared", "config", "lorebook.json"),
    path.join(path.dirname(absRoot), "shared", "config", "lorebook.json"),
    path.join(absRoot, "config", "lorebook.json"),
    path.join(absRoot, "shared", "config", "lorebook.example.json"),
    path.join(path.dirname(absRoot), "shared", "config", "lorebook.example.json"),
    path.join(absRoot, "config", "lorebook.example.json"),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore stat errors
    }
  }
  return null;
}

/**
 * @typedef {Object} LorebookEntry
 * @property {string} id
 * @property {string} title
 * @property {string[]} keywords
 * @property {string} content
 * @property {number} cooldownTurns
 * @property {boolean} enabled
 */

/**
 * @typedef {Object} MatchedLorebookItem
 * @property {string} id
 * @property {string} title
 * @property {string} matchedKeyword
 * @property {string} reason
 * @property {string} content
 */

/**
 * 加载并规范化轻量世界书配置（文件缺失或损坏时优雅降级返回空列表，绝不抛错）
 * - 自动过滤长度 < 2 的单字宽泛词（如「书」「念」），防止日常误触发；
 * - 仅用于外部事件与场合暗语，不混入性格/人设描述。
 *
 * @param {string} [projectRoot]
 * @param {string} [explicitPath]
 * @param {Pick<Console, 'warn'>} [logger]
 * @returns {{
 *   entries: LorebookEntry[],
 *   scanTurns: number,
 *   sourcePath: string | null,
 *   mtimeMs: number
 * }}
 */
export function loadLorebook(projectRoot = process.cwd(), explicitPath, logger) {
  const sourcePath = resolveLorebookPath(projectRoot, explicitPath);
  if (!sourcePath) {
    return {
      entries: [],
      scanTurns: DEFAULT_SCAN_TURNS,
      sourcePath: null,
      mtimeMs: 0,
    };
  }

  try {
    const stat = fs.statSync(sourcePath);
    const rawText = fs.readFileSync(sourcePath, "utf8");
    const parsed = JSON.parse(rawText);
    const rawEntries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.entries)
        ? parsed.entries
        : [];
    const rawScanTurns =
      parsed && typeof parsed === "object" && typeof parsed.scanTurns === "number"
        ? parsed.scanTurns
        : DEFAULT_SCAN_TURNS;
    const scanTurns = Math.max(
      1,
      Math.min(MAX_SCAN_TURNS, Math.trunc(rawScanTurns) || DEFAULT_SCAN_TURNS)
    );

    /** @type {LorebookEntry[]} */
    const entries = [];
    for (let i = 0; i < rawEntries.length; i += 1) {
      const item = rawEntries[i];
      if (!item || typeof item !== "object") continue;
      if (item.enabled === false) continue;
      const rawKeywords = Array.isArray(item.keywords) ? item.keywords : [];
      /** @type {string[]} */
      const keywords = [];
      for (const rawKw of rawKeywords) {
        const normalized = normalizeLoreKeyword(rawKw);
        if (!normalized) {
          const trimmed = String(rawKw || "").trim();
          if (trimmed) {
            logger?.warn?.(
              `[lorebook] Ignored broad single-char keyword "${trimmed}" in entry "${item.id || `lore_${i + 1}`}".`
            );
          }
          continue;
        }
        keywords.push(normalized);
      }
      const content = cleanLoreLine(item.content, MAX_ENTRY_CONTENT_CHARS);
      if (keywords.length === 0 || !content) continue;
      const id = String(item.id || `lore_${i + 1}`).trim() || `lore_${i + 1}`;
      const title = cleanLoreLine(item.title || id, 40) || id;
      const cooldownTurns = Math.max(
        0,
        Math.trunc(Number(item.cooldownTurns ?? 0) || 0)
      );
      entries.push({
        id,
        title,
        keywords,
        content,
        cooldownTurns,
        enabled: true,
      });
    }

    return {
      entries,
      scanTurns,
      sourcePath,
      mtimeMs: stat.mtimeMs || 0,
    };
  } catch (err) {
    logger?.warn?.(
      `[lorebook] Failed to load ${sourcePath}, degrading gracefully: ${err instanceof Error ? err.message : String(err)}`
    );
    return {
      entries: [],
      scanTurns: DEFAULT_SCAN_TURNS,
      sourcePath: null,
      mtimeMs: 0,
    };
  }
}

/**
 * 轻量世界书匹配器（仅支持具体短语关键词匹配 + 当前/极近轮次扫描 + 防复读冷却）
 * - 严禁单字宽泛词、严禁递归触发、严禁概率滑块、绝不污染静态 Prefix Cache；
 * - 旧场次散去后不会在冷却到期时凭历史旧消息自动返场，只有再次明确提到触发短语才重新挂载；
 * - 命中条目以极简短行交由 Depth-2 注入，并记录当前挂载状态供诊断台只读展示。
 */
export class LorebookMatcher {
  /**
   * @param {{
   *   projectRoot?: string,
   *   explicitPath?: string,
   *   logger?: Pick<Console, 'warn'>
   * }} [opts]
   */
  constructor(opts = {}) {
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    this.explicitPath = opts.explicitPath;
    this.logger = opts.logger;
    /** @type {{ entries: LorebookEntry[], scanTurns: number, sourcePath: string | null, mtimeMs: number } | null} */
    this._cache = null;
    /** @type {Map<string, number>} */
    this._turnCounters = new Map();
    /** @type {Map<string, Map<string, { lastTriggeredTurn: number, seenMsgSigs: Set<string> }>>} */
    this._entryStateBySession = new Map();
    /** @type {Map<string, { active: Array<{ id: string, title: string, matchedKeyword: string, reason: string }>, updatedAt: number }>} */
    this._activeBySession = new Map();
    /** @type {{ active: Array<{ id: string, title: string, matchedKeyword: string, reason: string }>, updatedAt: number }} */
    this._latestActive = { active: [], updatedAt: 0 };
  }

  /**
   * 按 mtimeMs 轻量热加载世界书（文件缺失时返回空列表）
   */
  _getLoaded() {
    const resolvedPath = resolveLorebookPath(this.projectRoot, this.explicitPath);
    if (!resolvedPath) {
      this._cache = {
        entries: [],
        scanTurns: DEFAULT_SCAN_TURNS,
        sourcePath: null,
        mtimeMs: 0,
      };
      return this._cache;
    }
    try {
      const stat = fs.statSync(resolvedPath);
      if (
        this._cache &&
        this._cache.sourcePath === resolvedPath &&
        this._cache.mtimeMs === (stat.mtimeMs || 0)
      ) {
        return this._cache;
      }
    } catch {
      // fall through to reload
    }
    this._cache = loadLorebook(this.projectRoot, this.explicitPath, this.logger);
    return this._cache;
  }

  /**
   * 返回当前已挂载的 lorebook 条目摘要（供 /api/telemetry 与抽屉诊断台只读展示）
   * @param {string} [sessionKey]
   */
  getActiveState(sessionKey) {
    const loaded = this._getLoaded();
    const record =
      sessionKey && this._activeBySession.has(sessionKey)
        ? /** @type {{ active: Array<{ id: string, title: string, matchedKeyword: string, reason: string }>, updatedAt: number }} */ (
            this._activeBySession.get(sessionKey)
          )
        : this._latestActive;
    return {
      active: record.active.map((item) => ({ ...item })),
      updatedAt: record.updatedAt,
      loadedCount: loaded.entries.length,
      sourcePath: loaded.sourcePath,
    };
  }

  /**
   * 基于当前/极近轮次的用户消息匹配具体触发短语：
   * - 默认仅检查当前轮次（scanTurns=1）的用户消息，最多极近 2 轮；
   * - 记录已消费的消息序号，旧场次散去后冷却到期绝不凭旧消息自动返场，须再次明确提到短语才重新挂载。
   *
   * @param {{
   *   sessionKey: string,
   *   recentMessages: ReadonlyArray<{ role?: string, content?: unknown }>,
   *   maxEntries?: number,
   *   now?: number
   * }} params
   * @returns {{
   *   matchedIds: string[],
   *   matchedEntries: MatchedLorebookItem[],
   *   lines: string[],
   *   sourcePath: string | null
   * }}
   */
  match(params) {
    const loaded = this._getLoaded();
    const now = typeof params.now === "number" ? params.now : Date.now();
    const sessionKey = String(params.sessionKey || "default");

    const recordActive = (
      /** @type {MatchedLorebookItem[]} */ matchedEntries
    ) => {
      const summary = matchedEntries.map((m) => ({
        id: m.id,
        title: m.title,
        matchedKeyword: m.matchedKeyword,
        reason: m.reason,
      }));
      const snap = { active: summary, updatedAt: now };
      this._activeBySession.set(sessionKey, snap);
      this._latestActive = snap;
    };

    if (!loaded.entries.length) {
      recordActive([]);
      return {
        matchedIds: [],
        matchedEntries: [],
        lines: [],
        sourcePath: loaded.sourcePath,
      };
    }

    const turnIndex = (this._turnCounters.get(sessionKey) || 0) + 1;
    this._turnCounters.set(sessionKey, turnIndex);

    let sessionEntryState = this._entryStateBySession.get(sessionKey);
    if (!sessionEntryState) {
      sessionEntryState = new Map();
      this._entryStateBySession.set(sessionKey, sessionEntryState);
    }

    const recentMessages = Array.isArray(params.recentMessages)
      ? params.recentMessages
      : [];
    // 提取最近 scanTurns 条用户消息（含在 recentMessages 中的绝对下标，用于区分新旧消息）
    /** @type {Array<{ idx: number, textLower: string }>} */
    const userMsgs = [];
    for (let i = 0; i < recentMessages.length; i += 1) {
      const m = recentMessages[i];
      if (!m || m.role !== "user") continue;
      const text = extractMessageText(m).trim();
      if (!text) continue;
      userMsgs.push({ idx: i, textLower: text.toLowerCase() });
    }
    const candidateUserMsgs = userMsgs.slice(-loaded.scanTurns);
    if (candidateUserMsgs.length === 0) {
      recordActive([]);
      return {
        matchedIds: [],
        matchedEntries: [],
        lines: [],
        sourcePath: loaded.sourcePath,
      };
    }

    const cap = Math.max(
      1,
      Math.trunc(
        Number(params.maxEntries ?? DEFAULT_MAX_MATCHED_ENTRIES) ||
          DEFAULT_MAX_MATCHED_ENTRIES
      )
    );
    /** @type {string[]} */
    const matchedIds = [];
    /** @type {MatchedLorebookItem[]} */
    const matchedEntries = [];
    /** @type {string[]} */
    const lines = [];

    for (const entry of loaded.entries) {
      if (lines.length >= cap) break;
      const prevState = sessionEntryState.get(entry.id) || {
        lastTriggeredTurn: 0,
        seenMsgSigs: new Set(),
      };

      // 从最新到稍早查找命中的具体短语：
      // - 当前轮最新用户消息可直接触发；
      // - 稍早一条用户消息若已在旧轮次被见过（seenMsgSigs），绝不凭旧消息在冷却到期后自动返场。
      let matchedKeyword = "";
      let matchedMsgSig = "";
      for (let i = candidateUserMsgs.length - 1; i >= 0; i -= 1) {
        const msg = candidateUserMsgs[i];
        const isCurrentTurnMsg = i === candidateUserMsgs.length - 1;
        const msgSig = `${msg.idx}:${msg.textLower}`;
        if (!isCurrentTurnMsg && prevState.seenMsgSigs.has(msgSig)) {
          continue;
        }
        const hitKw = entry.keywords.find((kw) =>
          msg.textLower.includes(kw.toLowerCase())
        );
        if (hitKw) {
          matchedKeyword = hitKw;
          matchedMsgSig = msgSig;
          break;
        }
      }

      if (!matchedKeyword) continue;

      // 标记该消息已被扫描见过，即使当前处于冷却期，日后冷却结束也不会凭这条旧消息自动返场
      const nextSeen = new Set(prevState.seenMsgSigs);
      if (matchedMsgSig) nextSeen.add(matchedMsgSig);
      if (nextSeen.size > 16) {
        const firstKey = nextSeen.values().next().value;
        if (firstKey !== undefined) nextSeen.delete(firstKey);
      }

      const inCooldown =
        entry.cooldownTurns > 0 &&
        prevState.lastTriggeredTurn > 0 &&
        turnIndex - prevState.lastTriggeredTurn <= entry.cooldownTurns;
      if (inCooldown) {
        sessionEntryState.set(entry.id, {
          lastTriggeredTurn: prevState.lastTriggeredTurn,
          seenMsgSigs: nextSeen,
        });
        continue;
      }

      sessionEntryState.set(entry.id, {
        lastTriggeredTurn: turnIndex,
        seenMsgSigs: nextSeen,
      });
      matchedIds.push(entry.id);
      matchedEntries.push({
        id: entry.id,
        title: entry.title,
        matchedKeyword,
        reason: `命中「${matchedKeyword}」`,
        content: entry.content,
      });
      lines.push(entry.content);
    }

    recordActive(matchedEntries);
    return {
      matchedIds,
      matchedEntries,
      lines,
      sourcePath: loaded.sourcePath,
    };
  }
}
