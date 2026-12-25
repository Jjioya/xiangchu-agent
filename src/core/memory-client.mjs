// @ts-check

import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createMemoryPlugin } from "xiangchu-mem";
import { openDb } from "xiangchu-mem/src/db.mjs";
import { DEFAULT_SCOPE } from "xiangchu-mem/src/store.mjs";

export const DEFAULT_MEMORY_BACKEND = "embedded";
export const DEFAULT_MEMORY_DB_PATH = "./data/memory.sqlite";
export const DEFAULT_MEMORY_SOCKET_PATH = "";
export const DEFAULT_MEMORY_TOKEN_FILE = "";
export const DEFAULT_MEMORY_CLIENT_ID = "xiangchu-agent";
export const DEFAULT_MEMORY_RECALL_BUDGET_TOKENS = 2800;
export const DEFAULT_MEMORY_RECALL_LIMIT = 2;
export const DEFAULT_MEMORY_MAX_RECALL_KEYWORDS = 5;
export const DEFAULT_MEMORY_MIN_RECALL_SCORE = 0.45;

const ZH_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

const RECALL_PUNCT_OR_SPACE_RE = /[，。！？、；：""''（）()【】《》「」『』\[\]{}<>,.!?;:~`@#$%^&*+=|\\/\s]/;
const RECALL_CJK_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;
const RECALL_ASCII_WORD_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** 高频结构性口水词/虚词短语切分器（避免把相邻实词粘在一起） */
const FILLER_PHRASE_SPLIT_RE =
  /(?:我感觉|我觉得|我以为|我想起来|我想问|我记得|我忘了|我刚才|我现在|我之前|我最近|我上次|我在|你在|是不是|有没有|好多了|好一点|差不多|怎么样|怎么了|为什么|干什么|做什么|说什么|买什么|吃什么|喝什么|看什么|写什么|想什么|是什么|有什么|没什么|什么样|什么事|跟你说过吗|跟你说过|跟你说|跟你讲|告诉你|还记得吗|还记得|记得吗|对不对|好不好|行不行|能不能|要不要|可不可以|真的吗|的时候|的话|来着|有点儿|有点|一些|一下|一直|已经|其实|就是|好像|大概|可能|应该|肯定|确实|真的|本来|原本|居然|竟然|顺便|随便|然后|所以|因为|虽然|但是|不过|而且|或者|以及|另外|还有|不仅|而是|只是|只要|除非|不管|无论|关于|对于|至于|除了|刚才|最近|现在|今天|昨天|明天|前天|后天|上次|这次|下次|以前|之前|之后|以后|时候|平时|一般|通常|哈哈+|嘿嘿+|呵呵+|呜呜+|嗯嗯+|哦哦+|啊啊+)/g;

/** 单字虚词/代词/语气词/高频泛动词与量词（用于切断单字拼接，绝不拼入实词块） */
const SINGLE_CHAR_STOPWORDS = new Set([
  "我", "你", "他", "她", "它", "咱", "谁", "啥", "哪", "几",
  "的", "得", "地", "了", "着", "过", "吗", "呢", "吧", "啊", "呀", "哦", "嗯", "嘛", "啦", "呗", "哈", "喂", "哟", "呐",
  "在", "有", "没", "是", "会", "能", "要", "到", "去", "来", "把", "被", "让", "叫", "给", "跟", "和", "与", "或", "及",
  "但", "而", "就", "也", "都", "很", "太", "真", "挺", "更", "最", "再", "又", "刚", "只", "才", "每", "各", "该", "这", "那",
  "吃", "喝", "看", "听", "说", "道", "问", "找", "查", "买", "用", "做", "搞", "弄", "想", "帮", "改", "写", "发", "开", "关", "拿", "放", "走", "跑", "坐", "站", "睡", "醒",
  "好", "坏", "大", "小", "多", "少", "长", "短", "高", "低", "新", "旧", "早", "晚", "快", "慢", "边", "里", "外", "上", "下", "前", "后", "左", "右", "中", "内", "间",
  "个", "位", "件", "种", "些", "点", "次", "天", "年", "月", "日", "号", "分", "秒", "块", "条", "张", "本", "瓶", "杯", "碗", "盒", "包", "袋", "只", "群", "双", "对", "副",
  "总", "很", "挺", "蛮", "真", "太", "超", "超", "挺", "吧", "么",
]);

/** 多字口水词/虚词/相对时间泛词 */
const MULTI_CHAR_STOPWORDS = new Set([
  "感觉", "觉得", "以为", "知道", "认识", "希望", "想要", "想去", "想喝", "想吃", "喝杯", "点杯",
  "现在", "最近", "刚才", "今天", "昨天", "明天", "前天", "后天", "上次", "这次", "下次", "之前", "之后", "以后", "以前", "时候",
  "早上", "中午", "下午", "晚上", "夜里", "凌晨", "平时", "一般", "通常",
  "一直", "已经", "其实", "就是", "好像", "有点", "一点", "好多", "多了", "好多了", "不错", "挺好", "还好", "还行", "比较", "非常", "特别", "十分", "还要", "继续",
  "怎么", "怎么样", "什么", "为什么", "是不是", "有没有", "能不能", "要不要", "可不可以", "好不好", "行不行", "来着", "的话",
  "这里", "那里", "自己", "我们", "你们", "他们", "她们", "咱们", "大家", "别人", "人家", "对方",
  "我在", "你在", "我说", "你说", "他说", "她说", "哈哈", "嘿嘿", "呵呵", "嗯嗯", "哦哦", "啊啊", "好的", "好呀", "好吧", "行吧", "在吗", "你好", "早安", "晚安", "午安",
  "没事", "没关系", "不客气", "谢谢", "抱歉", "不好意思", "拜托", "麻烦", "注意", "提醒",
  "看看", "说说", "聊聊", "问问", "查查", "找找", "试试", "起来", "出来", "进去", "回去", "过来", "过去", "下来", "上来",
  "一下", "一些", "一起", "一样", "一边", "一会", "一会儿", "有点儿", "东西", "事情", "问题", "情况", "地方", "方面", "办法", "样子", "意思",
]);

const ENGLISH_STOPWORDS = new Set([
  "the", "and", "for", "you", "are", "was", "were", "this", "that", "with", "from", "have", "has", "had",
  "not", "but", "just", "like", "what", "when", "how", "why", "who", "can", "will", "would", "could",
  "should", "yes", "no", "ok", "okay", "hi", "hello", "hey", "bye", "thanks", "thank", "please",
]);

/** 低信息量泛词（若仅凭单一泛词擦边命中而无强关键词/高分背书，宁可过滤不硬凑） */
const LOW_INFO_TERMS = new Set([
  "医生", "医院", "心情", "天气", "休息", "睡觉", "吃饭", "喝水", "上班", "下班", "回家", "出门", "周末",
  "喜欢", "讨厌", "开心", "难过", "高兴", "舒服", "难受", "准备", "打算", "开始", "结束", "完成",
  "记得", "忘记", "发生", "发现", "告诉", "帮忙", "时间", "朋友", "家人", "工作", "生活", "习惯", "状态", "身体",
]);

/**
 * 规范化 0~1 阈值配置
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
function normalizeRecallScoreThreshold(raw, fallback = DEFAULT_MEMORY_MIN_RECALL_SCORE) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

/**
 * 判断候选词是否属于低信息量泛词
 * @param {string} term
 * @returns {boolean}
 */
export function isLowInfoRecallTerm(term) {
  return LOW_INFO_TERMS.has(String(term || "").trim().toLowerCase());
}

/**
 * 纯本地零依赖抽词器（专用于主聊自动召回）：
 * - 短词（2~4 字无标点实词，如「银屑病」「胸口」）直通兼容；
 * - 自然长句剔除标点与虚词/口水词后，按自然实词块提取 2~4 字完整候选词（严禁把长实词硬切太碎或拆出无意义泛词）；
 * - 按信息量优先排序，最多返回 5 个候选词。
 *
 * @param {string} rawText
 * @param {{ maxKeywords?: number }} [opts]
 * @returns {string[]}
 */
export function extractRecallKeywords(rawText, opts = {}) {
  const maxKeywords = Math.max(
    1,
    Math.min(5, Math.trunc(Number(opts.maxKeywords) || DEFAULT_MEMORY_MAX_RECALL_KEYWORDS))
  );

  const cleaned = String(rawText || "")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\[(?:sticker|voice|img):[^\]]*\]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return [];

  const lowerCleaned = cleaned.toLowerCase();
  const hasPunctOrSpace = RECALL_PUNCT_OR_SPACE_RE.test(cleaned);

  // 短词直通兼容：如直接查「银屑病」「胸口」或独立英文词（需排除纯口水/语气短串如「嗯嗯哈哈」）
  if (!hasPunctOrSpace) {
    const withoutFillers = cleaned
      .replace(new RegExp(FILLER_PHRASE_SPLIT_RE.source, "g"), "")
      .trim();
    if (!withoutFillers) {
      return [];
    }
    if (
      MULTI_CHAR_STOPWORDS.has(lowerCleaned) ||
      SINGLE_CHAR_STOPWORDS.has(lowerCleaned) ||
      ENGLISH_STOPWORDS.has(lowerCleaned)
    ) {
      return [];
    }
    if (RECALL_ASCII_WORD_RE.test(cleaned)) {
      return cleaned.length >= 2 && cleaned.length <= 24 ? [cleaned] : [];
    }
    if (
      RECALL_CJK_RE.test(cleaned) &&
      cleaned.length >= 2 &&
      cleaned.length <= 4 &&
      withoutFillers === cleaned
    ) {
      return [cleaned];
    }
  }

  // 1. 按标点与口水词短语切分为独立子句
  const clauses = cleaned
    .replace(FILLER_PHRASE_SPLIT_RE, " ")
    .split(/[，。！？、；：""''（）()【】《》「」『』\[\]{}<>,.!?;:~`@#$%^&*+=|\\/\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  /** @type {string[]} */
  const rawBlocks = [];

  for (const clause of clauses) {
    const tokens = ZH_WORD_SEGMENTER
      ? Array.from(ZH_WORD_SEGMENTER.segment(clause))
          .filter((seg) => seg.isWordLike)
          .map((seg) => seg.segment.trim())
          .filter(Boolean)
      : [clause];

    /** @type {string[]} */
    let singleRun = [];
    const flushSingleRun = () => {
      if (singleRun.length > 0) {
        rawBlocks.push(singleRun.join(""));
        singleRun = [];
      }
    };

    for (const tok of tokens) {
      const low = tok.toLowerCase();
      if (tok.length === 1) {
        if (SINGLE_CHAR_STOPWORDS.has(low) || /^\d$/.test(tok)) {
          flushSingleRun();
        } else {
          singleRun.push(tok);
        }
        continue;
      }

      flushSingleRun();
      if (
        MULTI_CHAR_STOPWORDS.has(low) ||
        ENGLISH_STOPWORDS.has(low) ||
        /^\d+$/.test(tok) ||
        /^(.)\1+$/.test(tok)
      ) {
        continue;
      }
      rawBlocks.push(tok);
    }
    flushSingleRun();
  }

  /** @type {string[]} */
  const candidates = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /**
   * @param {string} kw
   */
  const pushCandidate = (kw) => {
    const trimmed = kw.trim();
    if (!trimmed) return;
    const low = trimmed.toLowerCase();
    if (
      SINGLE_CHAR_STOPWORDS.has(low) ||
      MULTI_CHAR_STOPWORDS.has(low) ||
      ENGLISH_STOPWORDS.has(low) ||
      /^\d+$/.test(trimmed) ||
      /^(.)\1+$/.test(trimmed)
    ) {
      return;
    }
    if (seen.has(low)) return;
    seen.add(low);
    candidates.push(trimmed);
  };

  for (const block of rawBlocks) {
    if (RECALL_ASCII_WORD_RE.test(block)) {
      if (block.length >= 2 && block.length <= 24) {
        pushCandidate(block);
      }
      continue;
    }
    if (!RECALL_CJK_RE.test(block)) {
      continue;
    }
    if (block.length < 2) {
      continue;
    }
    if (block.length <= 4) {
      pushCandidate(block);
      continue;
    }
    // >=5 字未切开的长实词（如「阿普米司特片」）：克制取 4 字主干，严禁切成 2 字碎词
    pushCandidate(block.slice(0, 4));
    if (block.length >= 8) {
      pushCandidate(block.slice(4, 8));
    }
  }

  // 按信息密度分级排序：具体长词 > 具体 2 字词 > 低信息泛词，同级保持出现顺序
  const ranked = candidates
    .map((kw, idx) => {
      const lowInfo = isLowInfoRecallTerm(kw);
      const tier = lowInfo ? 2 : kw.length >= 3 ? 0 : 1;
      return { kw, idx, tier, len: kw.length };
    })
    .sort((a, b) => a.tier - b.tier || b.len - a.len || a.idx - b.idx)
    .slice(0, maxKeywords)
    .map((entry) => entry.kw);

  return ranked;
}

/**
 * 规范化正整数配置（非法值回落默认值并满足下界）
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number} [minVal]
 * @returns {number}
 */
function normalizePositiveInt(raw, fallback, minVal = 1) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const iv = Math.trunc(n);
  return iv >= minVal ? iv : fallback;
}

/**
 * 压缩为单行并在超出上限时截断
 * @param {unknown} raw
 * @param {number} maxChars
 * @returns {string}
 */
function compactMemorySnippet(raw, maxChars = 30) {
  const s = String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 提取并标准化记忆条目的日期（完整 YYYY-MM-DD 与短日期 MM-DD）
 * @param {unknown} rawDate
 * @param {string} [fallbackText]
 * @returns {{ fullDate: string, shortDate: string }}
 */
function normalizeMemoryDate(rawDate, fallbackText = "") {
  const tryParseDateStr = (/** @type {string} */ str) => {
    const t = str.trim();
    if (!t) return null;
    const ymd = t.match(/(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (ymd) {
      const y = ymd[1];
      const m = ymd[2].padStart(2, "0");
      const d = ymd[3].padStart(2, "0");
      return { fullDate: `${y}-${m}-${d}`, shortDate: `${m}-${d}` };
    }
    const mdOnly = t.match(/^(\d{1,2})[-/.](\d{1,2})$/);
    if (mdOnly) {
      const m = mdOnly[1].padStart(2, "0");
      const d = mdOnly[2].padStart(2, "0");
      return { fullDate: `${m}-${d}`, shortDate: `${m}-${d}` };
    }
    return null;
  };

  if (typeof rawDate === "number" && Number.isFinite(rawDate) && rawDate > 0) {
    const ms = rawDate < 1e12 ? rawDate * 1000 : rawDate;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      const y = String(d.getFullYear());
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return { fullDate: `${y}-${m}-${day}`, shortDate: `${m}-${day}` };
    }
  } else if (typeof rawDate === "string" && rawDate.trim()) {
    const parsed = tryParseDateStr(rawDate);
    if (parsed) return parsed;
    const ts = Date.parse(rawDate);
    if (Number.isFinite(ts)) {
      const d = new Date(ts);
      const y = String(d.getFullYear());
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return { fullDate: `${y}-${m}-${day}`, shortDate: `${m}-${day}` };
    }
  }

  if (fallbackText) {
    const fromText = tryParseDateStr(fallbackText.slice(0, 40));
    if (fromText) return fromText;
  }

  return { fullDate: "", shortDate: "" };
}

/**
 * 判断 RPC 错误是否属于“服务端不支持该方法”
 * @param {string} reason
 * @returns {boolean}
 */
function isUnsupportedMethodError(reason) {
  return /unknown method|method not found|unsupported method|invalid method/i.test(
    String(reason || "")
  );
}

/**
 * 规范化记忆 ID（剥离可选 ID:/# 前缀；纯数字返回数字字符串与数值形式）
 * @param {unknown} rawId
 * @returns {{ cleanId: string, rpcId: string | number } | null}
 */
export function normalizeMemoryId(rawId) {
  if (rawId === undefined || rawId === null) return null;
  let str = String(rawId).trim();
  if (!str) return null;
  str = str.replace(/^(?:id\s*[:：]\s*|#\s*)/i, "").trim();
  if (!str || /\s/.test(str)) return null;
  if (/^\d+$/.test(str)) {
    const n = Number(str);
    return { cleanId: str, rpcId: Number.isSafeInteger(n) ? n : str };
  }
  if (/^[A-Za-z0-9._:-]{1,128}$/.test(str)) {
    return { cleanId: str, rpcId: str };
  }
  return null;
}

/**
 * @typedef {Object} MemV2P0OptionalFields
 * @property {string} [evidenceKind]
 * @property {string} [timePrecision]
 * @property {boolean} [canExpressExactDate]
 * @property {string} [evidenceRef]
 * @property {string | number} [supersededBy]
 * @property {boolean} [isSuperseded]
 * @property {boolean} [isExpired]
 */

/**
 * 安全提取 xiangchu-mem P0 可选只读字段（兼容 camelCase 与 snake_case，以及 metadata 嵌套）：
 * - 老 daemon 未返回这些字段时返回空对象 `{}`，绝不强塞默认值，不破坏既有结构与排序。
 *
 * @param {any} item
 * @returns {MemV2P0OptionalFields}
 */
export function extractMemV2P0Fields(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return {};
  }
  const meta =
    item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
      ? item.metadata
      : null;

  /** @type {MemV2P0OptionalFields} */
  const out = {};

  const pickStr = (/** @type {unknown} */ ...vals) => {
    for (const v of vals) {
      if (typeof v === "string") {
        const cleaned = v.replace(/[\r\n]+/g, " ").trim();
        if (cleaned) return cleaned.slice(0, 256);
      }
    }
    return undefined;
  };
  const parseBool = (/** @type {unknown} */ v) => {
    if (typeof v === "boolean") return v;
    if (v === 0 || v === 1) return Boolean(v);
    if (typeof v === "string") {
      const s = v.trim().toLowerCase();
      if (s === "true" || s === "1") return true;
      if (s === "false" || s === "0") return false;
    }
    return undefined;
  };
  const pickBoolConservative = (/** @type {boolean} */ preferVal, /** @type {unknown} */ ...vals) => {
    /** @type {boolean[]} */
    const parsed = [];
    for (const v of vals) {
      const b = parseBool(v);
      if (b !== undefined) parsed.push(b);
    }
    if (parsed.length === 0) return undefined;
    if (parsed.includes(preferVal)) return preferVal;
    return parsed[0];
  };
  const pickId = (/** @type {unknown} */ ...vals) => {
    for (const v of vals) {
      if (typeof v === "number") {
        if (Number.isInteger(v) && v > 0) return v;
        continue;
      }
      if (typeof v === "string") {
        const s = v.trim();
        if (!s || s === "0" || s === "-1") continue;
        if (/^[+-]?\d+$/.test(s)) {
          const n = Number(s);
          if (Number.isSafeInteger(n) && n > 0) return s;
          continue;
        }
        if (/^[A-Za-z0-9._:-]{1,128}$/.test(s)) return s;
      }
    }
    return undefined;
  };

  const evidenceKind = pickStr(
    item.evidenceKind,
    item.evidence_kind,
    item.evidence,
    meta?.evidenceKind,
    meta?.evidence_kind,
    meta?.evidence
  );
  if (evidenceKind !== undefined) out.evidenceKind = evidenceKind;

  const timePrecision = pickStr(
    item.timePrecision,
    item.time_precision,
    meta?.timePrecision,
    meta?.time_precision
  );
  if (timePrecision !== undefined) out.timePrecision = timePrecision;

  const canExpressExactDate = pickBoolConservative(
    false,
    item.canExpressExactDate,
    item.can_express_exact_date,
    meta?.canExpressExactDate,
    meta?.can_express_exact_date
  );
  if (canExpressExactDate !== undefined) out.canExpressExactDate = canExpressExactDate;

  const evidenceRefStr = pickStr(
    item.evidenceRef,
    item.evidence_ref,
    meta?.evidenceRef,
    meta?.evidence_ref
  );
  const evidenceRefId = pickId(
    item.evidenceRef,
    item.evidence_ref,
    meta?.evidenceRef,
    meta?.evidence_ref
  );
  const evidenceRef =
    evidenceRefStr ?? (evidenceRefId !== undefined ? String(evidenceRefId) : undefined);
  if (evidenceRef !== undefined) out.evidenceRef = evidenceRef;

  const isSuperseded = pickBoolConservative(
    true,
    item.isSuperseded,
    item.is_superseded,
    meta?.isSuperseded,
    meta?.is_superseded
  );
  if (isSuperseded !== undefined) out.isSuperseded = isSuperseded;

  const supersededBy = pickId(
    item.supersededBy,
    item.superseded_by,
    meta?.supersededBy,
    meta?.superseded_by
  );
  if (supersededBy !== undefined) out.supersededBy = supersededBy;

  const isExpired = pickBoolConservative(
    true,
    item.isExpired,
    item.is_expired,
    meta?.isExpired,
    meta?.is_expired
  );
  if (isExpired !== undefined) out.isExpired = isExpired;

  return out;
}

/**
 * 从单条 get RPC 响应中提取结构化记忆记录
 * @param {any} parsed
 * @param {string} expectedId
 * @returns {({ id: string, body: string, date: string, shortDate: string, title: string, source: string, kind: string, tier: string } & MemV2P0OptionalFields) | null}
 */
function extractSingleMemoryRecord(parsed, expectedId) {
  const root =
    parsed && typeof parsed === "object" && parsed.result !== undefined
      ? parsed.result
      : parsed;
  if (!root || typeof root !== "object") return null;
  if (root.found === false) return null;

  const item =
    root.item && typeof root.item === "object"
      ? root.item
      : root.memory && typeof root.memory === "object"
        ? root.memory
        : root.entry && typeof root.entry === "object"
          ? root.entry
          : root.data && typeof root.data === "object" && !Array.isArray(root.data)
            ? root.data
            : root;

  if (!item || typeof item !== "object" || Array.isArray(item)) return null;

  const body = String(
    item.body ?? item.content ?? item.text ?? item.memo ?? item.summary ?? ""
  ).trim();
  const id =
    item.id !== undefined && item.id !== null
      ? String(item.id).trim()
      : item.memoryId !== undefined && item.memoryId !== null
        ? String(item.memoryId).trim()
        : item.memory_id !== undefined && item.memory_id !== null
          ? String(item.memory_id).trim()
          : expectedId;
  const rawTitle = String(
    item.title ??
      item.topic ??
      item.topic_name ??
      item.subject ??
      item.heading ??
      item.label ??
      ""
  ).trim();
  if (!body && !rawTitle) return null;

  const p0Fields = extractMemV2P0Fields(item);
  const rawEventDate =
    item.date ??
    item.eventDate ??
    item.event_date ??
    item.occurredAt ??
    item.occurred_at ??
    "";
  const rawRecordedDate =
    item.createdAt ??
    item.created_at ??
    item.updatedAt ??
    item.updated_at ??
    "";
  const hasEventDate = Boolean(normalizeMemoryDate(rawEventDate).fullDate);
  const recordedDate = normalizeMemoryDate(rawRecordedDate).fullDate;
  const rawDate =
    p0Fields.canExpressExactDate === false
      ? ""
      : rawEventDate || rawRecordedDate;
  const { fullDate, shortDate } =
    p0Fields.canExpressExactDate === false
      ? { fullDate: "", shortDate: "" }
      : normalizeMemoryDate(rawDate, rawTitle || body);
  const source = String(
    item.sourceAnchor ??
      item.source_anchor ??
      item.anchor ??
      item.sourceRef ??
      item.source_ref ??
      item.source ??
      item.origin ??
      item.metadata?.sourceAnchor ??
      item.metadata?.source_anchor ??
      item.metadata?.anchor ??
      item.metadata?.sourceRef ??
      item.metadata?.source_ref ??
      item.metadata?.source ??
      ""
  ).trim();
  const kind = typeof item.kind === "string" ? item.kind.trim() : "";
  const tier = typeof item.tier === "string" ? item.tier.trim() : "";
  return {
    id,
    body,
    date: fullDate,
    shortDate,
    ...(recordedDate ? { recordedDate } : {}),
    ...(hasEventDate ? { hasEventDate: true } : {}),
    title: compactMemorySnippet(rawTitle || body, 60),
    source,
    kind,
    tier,
    ...p0Fields,
  };
}

/**
 * 判断 RPC 错误是否属于“list 权限受限”（如 role is not allowed / not allowed / forbidden）
 * @param {string} reason
 * @returns {boolean}
 */
function isListPermissionError(reason) {
  return /role is not allowed|not allowed|forbidden/i.test(String(reason || ""));
}

/**
 * 判断 list RPC 错误是否应当触发优雅降级回落（不支持方法或只读角色受限）
 * @param {string} reason
 * @returns {boolean}
 */
function isListFallbackError(reason) {
  return isUnsupportedMethodError(reason) || isListPermissionError(reason);
}

/**
 * 通过 Unix Domain Socket 发送换行分隔 JSON-RPC（NDJSON）请求：
 * 1. 先发送 hello 握手帧（携带 clientId 与 token）并校验 ok: true；
 * 2. 握手通过后发送目标 method（如 status / recall / write）请求行并解析响应行。
 *
 * @param {{
 *   socketPath: string,
 *   clientId: string,
 *   token: string,
 *   method: string,
 *   params?: Record<string, unknown>,
 *   timeoutMs?: number
 * }} opts
 * @returns {Promise<{ hello: Record<string, any>, response: Record<string, any>, result: any }>}
 */
export function sendNdjsonRpcOverUnixSocket(opts) {
  const socketPath = String(opts.socketPath || "").trim();
  const clientId = String(opts.clientId || DEFAULT_MEMORY_CLIENT_ID).trim();
  const token = String(opts.token || "").trim();
  const method = String(opts.method || "").trim();
  const params = opts.params ?? {};
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 2500);

  if (!socketPath) {
    return Promise.reject(new Error("xiangchu-mem socketPath is required"));
  }
  if (!token) {
    return Promise.reject(new Error("xiangchu-mem auth token is required"));
  }
  if (!method) {
    return Promise.reject(new Error("xiangchu-mem RPC method is required"));
  }

  return new Promise((resolve, reject) => {
    sendNdjsonRpcSequenceOverUnixSocket({
      socketPath,
      clientId,
      token,
      steps: [{ method, params }],
      timeoutMs,
    })
      .then((seq) => {
        const first = seq.steps[0];
        resolve({
          hello: seq.hello,
          response: first.response,
          result: first.result,
        });
      })
      .catch(reject);
  });
}

/**
 * 通过单条 Unix Domain Socket 连接顺序执行多步 NDJSON JSON-RPC（hello 握手 -> step 1 -> step 2 ...）
 * 支持动态 steps（例如先 grant 获取 authorizationId，再执行 save）。
 *
 * @param {{
 *   socketPath: string,
 *   clientId: string,
 *   token: string,
 *   steps: Array<{
 *     method: string,
 *     params?: Record<string, unknown> | ((prevResults: any[]) => Record<string, unknown>)
 *   }>,
 *   timeoutMs?: number
 * }} opts
 * @returns {Promise<{ hello: Record<string, any>, steps: Array<{ method: string, response: Record<string, any>, result: any }> }>}
 */
export function sendNdjsonRpcSequenceOverUnixSocket(opts) {
  const socketPath = String(opts.socketPath || "").trim();
  const clientId = String(opts.clientId || DEFAULT_MEMORY_CLIENT_ID).trim();
  const token = String(opts.token || "").trim();
  const steps = Array.isArray(opts.steps) ? opts.steps : [];
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || 2500);

  if (!socketPath) {
    return Promise.reject(new Error("xiangchu-mem socketPath is required"));
  }
  if (!token) {
    return Promise.reject(new Error("xiangchu-mem auth token is required"));
  }
  if (steps.length === 0) {
    return Promise.reject(new Error("xiangchu-mem RPC steps must be non-empty"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let stage = /** @type {'await_hello' | 'await_step'} */ ("await_hello");
    let stepIdx = 0;
    let buffer = "";
    /** @type {Record<string, any> | null} */
    let helloReply = null;
    /** @type {Array<{ method: string, response: Record<string, any>, result: any }>} */
    const stepOutputs = [];

    const socket = net.createConnection({ path: socketPath });

    /**
     * @param {Error | null} err
     * @param {{ hello: Record<string, any>, steps: Array<{ method: string, response: Record<string, any>, result: any }> }} [value]
     */
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.end();
        socket.destroy();
      } catch {
        // ignore socket cleanup errors
      }
      if (err) {
        reject(err);
      } else if (value) {
        resolve(value);
      }
    };

    const currentMethodName = () => steps[stepIdx]?.method || "unknown";

    const timer = setTimeout(() => {
      finish(
        new Error(
          `xiangchu-mem NDJSON RPC "${currentMethodName()}" timed out after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);
    timer.unref?.();

    const sendNextStep = () => {
      const step = steps[stepIdx];
      if (!step || !String(step.method || "").trim()) {
        finish(new Error("xiangchu-mem RPC method is required"));
        return;
      }
      let resolvedParams;
      try {
        resolvedParams =
          typeof step.params === "function"
            ? step.params(stepOutputs.map((o) => o.result))
            : (step.params ?? {});
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const rpcFrame = JSON.stringify({
        id: stepIdx + 2,
        method: String(step.method).trim(),
        params: resolvedParams,
      });
      socket.write(`${rpcFrame}\n`);
    };

    /**
     * @param {string} line
     */
    const handleLine = (line) => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed) return;

      /** @type {Record<string, any>} */
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch (err) {
        finish(
          new Error(
            `xiangchu-mem returned invalid NDJSON frame: ${err instanceof Error ? err.message : String(err)}`
          )
        );
        return;
      }

      if (stage === "await_hello") {
        const helloOk =
          !msg.error && (msg.ok === true || msg.result?.ok === true);
        if (!helloOk) {
          const reason =
            msg.error?.message ||
            (typeof msg.error === "string" ? msg.error : "") ||
            msg.message ||
            trimmed.slice(0, 200);
          finish(new Error(`xiangchu-mem hello handshake failed: ${reason}`));
          return;
        }
        helloReply = msg;
        stage = "await_step";
        sendNextStep();
        return;
      }

      if (stage === "await_step") {
        const activeMethod = currentMethodName();
        if (msg.error || msg.ok === false) {
          const reason =
            msg.error?.message ||
            (typeof msg.error === "string" ? msg.error : "") ||
            msg.message ||
            trimmed.slice(0, 200);
          finish(new Error(`xiangchu-mem RPC "${activeMethod}" error: ${reason}`));
          return;
        }
        const result =
          msg.result !== undefined
            ? msg.result
            : msg.data !== undefined
              ? msg.data
              : msg;
        stepOutputs.push({
          method: activeMethod,
          response: msg,
          result,
        });
        stepIdx += 1;
        if (stepIdx >= steps.length) {
          finish(null, {
            hello: helloReply || { ok: true },
            steps: stepOutputs,
          });
        } else {
          sendNextStep();
        }
      }
    };

    socket.on("connect", () => {
      const helloFrame = JSON.stringify({
        id: 1,
        method: "hello",
        params: {
          clientId,
          token,
        },
      });
      socket.write(`${helloFrame}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += Buffer.from(chunk).toString("utf8");
      let idx = buffer.indexOf("\n");
      while (idx !== -1 && !settled) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 1);
        handleLine(line);
        idx = buffer.indexOf("\n");
      }
    });

    socket.on("end", () => {
      if (!settled && buffer.trim()) {
        handleLine(buffer);
      }
      if (!settled) {
        finish(
          new Error(
            `xiangchu-mem closed socket unexpectedly during ${stage} (method="${currentMethodName()}")`
          )
        );
      }
    });

    socket.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
  });
}

/**
 * 从 recall 响应结构中提取结构化记忆记录（保留 id / tier / kind / score 及可选 xiangchu-mem P0 字段，优先读取 body 字段）
 * @param {any} parsed
 * @param {number} limit
 * @returns {Array<{ body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields>}
 */
export function extractRecallRecords(parsed, limit) {
  const root =
    parsed && typeof parsed === "object" && parsed.result !== undefined
      ? parsed.result
      : parsed;

  const list = Array.isArray(root)
    ? root
    : Array.isArray(root?.items)
      ? root.items
      : Array.isArray(root?.memories)
        ? root.memories
        : Array.isArray(root?.results)
          ? root.results
          : Array.isArray(root?.data?.items)
            ? root.data.items
            : [];

  /** @type {Array<{ body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields>} */
  const records = [];
  for (const item of list) {
    if (typeof item === "string") {
      const body = item.trim();
      if (body) records.push({ body });
      continue;
    }
    if (item && typeof item === "object") {
      const body = String(
        item.body ?? item.content ?? item.text ?? item.summary ?? item.memo ?? ""
      ).trim();
      if (!body) continue;
      /** @type {{ body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields} */
      const rec = { body, ...extractMemV2P0Fields(item) };
      if (item.id !== undefined && item.id !== null) rec.id = item.id;
      if (typeof item.tier === "string" && item.tier.trim()) rec.tier = item.tier.trim();
      if (typeof item.kind === "string" && item.kind.trim()) rec.kind = item.kind.trim();
      const rawScore = item.score ?? item.similarity ?? item.relevance;
      if (typeof rawScore === "number" && Number.isFinite(rawScore)) {
        rec.score = rawScore;
      }
      records.push(rec);
    }
  }
  return records.slice(0, Math.max(0, limit));
}

/**
 * 从 recall 响应结构中提取干净的记忆文本数组（兼容 body / content / text / summary / memo）
 * @param {any} parsed
 * @param {number} limit
 * @returns {string[]}
 */
export function extractRecallItems(parsed, limit) {
  return extractRecallRecords(parsed, limit).map((r) => r.body);
}

/**
 * @typedef {Object} MemoryCatalogEntry
 * @property {string} id
 * @property {string} date
 * @property {string} shortDate
 * @property {string} [recordedDate]
 * @property {boolean} [hasEventDate]
 * @property {string} title
 * @property {string} snippet
 * @property {string} source
 * @property {string} kind
 * @property {string} tier
 * @property {string} [evidenceKind]
 * @property {string} [timePrecision]
 * @property {boolean} [canExpressExactDate]
 * @property {string} [evidenceRef]
 * @property {string | number} [supersededBy]
 * @property {boolean} [isSuperseded]
 * @property {boolean} [isExpired]
 */

/**
 * 从 list / recall / status 响应结构中提取记忆库条目清单与总数（只读摘要，不含大段正文）
 * @param {any} parsed
 * @param {number} [limit]
 * @returns {{ total: number, items: MemoryCatalogEntry[], latestDate?: string, hasExplicitTotal: boolean }}
 */
export function extractMemoryListResult(parsed, limit = 20) {
  const root =
    parsed && typeof parsed === "object" && parsed.result !== undefined
      ? parsed.result
      : parsed;

  const list = Array.isArray(root)
    ? root
    : Array.isArray(root?.items)
      ? root.items
      : Array.isArray(root?.memories)
        ? root.memories
        : Array.isArray(root?.entries)
          ? root.entries
          : Array.isArray(root?.results)
            ? root.results
            : Array.isArray(root?.recent)
              ? root.recent
              : Array.isArray(root?.data?.items)
                ? root.data.items
                : [];

  /** @type {MemoryCatalogEntry[]} */
  const entries = [];
  for (const item of list) {
    if (typeof item === "string") {
      const text = item.trim();
      if (!text) continue;
      const { fullDate, shortDate } = normalizeMemoryDate("", text);
      const snippet = compactMemorySnippet(text, 30);
      entries.push({
        id: "",
        date: fullDate,
        shortDate,
        title: snippet,
        snippet,
        source: "",
        kind: "",
        tier: "",
      });
      continue;
    }
    if (item && typeof item === "object") {
      const id =
        item.id !== undefined && item.id !== null
          ? String(item.id).trim()
          : item.memoryId !== undefined && item.memoryId !== null
            ? String(item.memoryId).trim()
            : item.memory_id !== undefined && item.memory_id !== null
              ? String(item.memory_id).trim()
              : "";
      const body = String(
        item.body ?? item.content ?? item.text ?? item.memo ?? item.summary ?? ""
      ).trim();
      const rawTitle = String(
        item.title ??
          item.topic ??
          item.topic_name ??
          item.subject ??
          item.heading ??
          item.label ??
          item.summary ??
          ""
      ).trim();
      const snippet = compactMemorySnippet(body || rawTitle, 30);
      const title = compactMemorySnippet(rawTitle || body, 30);
      if (!id && !title && !snippet) continue;
      const p0Fields = extractMemV2P0Fields(item);
      const rawEventDate =
        item.date ??
        item.eventDate ??
        item.event_date ??
        item.occurredAt ??
        item.occurred_at ??
        "";
      const rawRecordedDate =
        item.createdAt ??
        item.created_at ??
        item.updatedAt ??
        item.updated_at ??
        "";
      const hasEventDate = Boolean(normalizeMemoryDate(rawEventDate).fullDate);
      const recordedDate = normalizeMemoryDate(rawRecordedDate).fullDate;
      const rawDate =
        p0Fields.canExpressExactDate === false
          ? ""
          : rawEventDate || rawRecordedDate;
      const { fullDate, shortDate } =
        p0Fields.canExpressExactDate === false
          ? { fullDate: "", shortDate: "" }
          : normalizeMemoryDate(rawDate, rawTitle || body);
      const source = String(
        item.sourceAnchor ??
          item.source_anchor ??
          item.anchor ??
          item.sourceRef ??
          item.source_ref ??
          item.source ??
          item.origin ??
          item.metadata?.sourceAnchor ??
          item.metadata?.source_anchor ??
          item.metadata?.anchor ??
          item.metadata?.sourceRef ??
          item.metadata?.source_ref ??
          item.metadata?.source ??
          ""
      ).trim();
      const kind = typeof item.kind === "string" ? item.kind.trim() : "";
      const tier = typeof item.tier === "string" ? item.tier.trim() : "";
      entries.push({
        id,
        date: fullDate,
        shortDate,
        ...(recordedDate ? { recordedDate } : {}),
        ...(hasEventDate ? { hasEventDate: true } : {}),
        title,
        snippet,
        source,
        kind,
        tier,
        ...p0Fields,
      });
    }
  }

  // 严禁将分页返回的 count（当前页条数）误当作全库总条数，仅当存在明确的 total / totalCount 等总数字段时才采信
  const rawTotalCandidate =
    root?.total ??
    root?.totalCount ??
    root?.memoryCount ??
    root?.memoriesCount ??
    root?.totalMemories ??
    root?.stats?.total ??
    root?.stats?.totalCount ??
    root?.stats?.memories ??
    root?.data?.total ??
    root?.data?.totalCount;
  const rawTotal = Number(rawTotalCandidate);
  let hasExplicitTotal =
    rawTotalCandidate !== undefined &&
    rawTotalCandidate !== null &&
    rawTotalCandidate !== "" &&
    Number.isFinite(rawTotal) &&
    rawTotal >= 0;
  let total = hasExplicitTotal ? Math.trunc(rawTotal) : entries.length;

  // 兼容 xiangchu-mem status RPC 的 usage.rows（及顶层 rows）分桶统计：累加各行数值字段 n 作为全库总条数
  if (!hasExplicitTotal) {
    const usageRows = Array.isArray(root?.usage?.rows)
      ? root.usage.rows
      : Array.isArray(root?.rows)
        ? root.rows
        : Array.isArray(root?.data?.usage?.rows)
          ? root.data.usage.rows
          : null;
    if (usageRows) {
      let rowSum = 0;
      for (const row of usageRows) {
        const n = Number(row?.n);
        if (Number.isFinite(n) && n >= 0) {
          rowSum += Math.trunc(n);
        }
      }
      total = rowSum;
      hasExplicitTotal = true;
    }
  }

  const rawLatestDate =
    root?.latestDate ??
    root?.updatedAt ??
    root?.lastUpdatedAt ??
    root?.lastUpdated ??
    root?.stats?.latestDate ??
    root?.stats?.updatedAt ??
    root?.data?.latestDate ??
    root?.data?.updatedAt ??
    "";
  const topDate = normalizeMemoryDate(rawLatestDate);

  return {
    total,
    items: entries.slice(0, Math.max(0, limit)),
    ...(topDate.fullDate ? { latestDate: topDate.fullDate } : {}),
    hasExplicitTotal,
  };
}

/**
 * 多关键词召回结果去重、累积打分与最低强度门槛过滤（ReadOnlyMemoryClient 与 EmbeddedMemoryClient 共享）
 * @param {Array<{ kw: string, res: { ok: boolean, items?: string[], records?: Array<any> } }>} settled
 * @param {{ limit: number, minScore: number }} opts
 */
function dedupAndRankAutoRecallResults(settled, { limit, minScore }) {
  /**
   * @type {Map<string, {
   *   record: { body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields,
   *   kwScores: Map<string, number>,
   *   literalHits: number,
   *   firstOrder: number
   * }>}
   */
  const dedupMap = new Map();
  let orderSeq = 0;

  for (const { kw, res } of settled) {
    if (!res.ok) continue;
    const recs =
      Array.isArray(res.records) && res.records.length > 0
        ? res.records
        : (res.items || []).map((body) => ({ body }));
    const kwLower = kw.toLowerCase();
    const baseWeight = isLowInfoRecallTerm(kw)
      ? 0.25
      : kw.length >= 4
        ? 0.9
        : kw.length === 3
          ? 0.75
          : 0.6;

    for (const rec of recs) {
      const body = String(rec.body || "").trim();
      if (!body) continue;
      const dedupKey =
        rec.id !== undefined && rec.id !== null && String(rec.id).trim() !== ""
          ? `id:${String(rec.id).trim()}`
          : `body:${body.replace(/\s+/g, " ")}`;

      const hasLiteral = body.toLowerCase().includes(kwLower);
      const serverNormScore =
        typeof rec.score === "number" &&
        Number.isFinite(rec.score) &&
        rec.score >= 0 &&
        rec.score <= 1
          ? rec.score
          : null;

      let contribution;
      if (hasLiteral) {
        contribution =
          serverNormScore !== null ? Math.min(baseWeight, serverNormScore) : baseWeight;
      } else if (serverNormScore !== null) {
        contribution = Math.min(baseWeight, serverNormScore) * 0.85;
      } else {
        contribution = baseWeight * 0.35;
      }

      const existing = dedupMap.get(dedupKey);
      if (!existing) {
        dedupMap.set(dedupKey, {
          record: { ...rec, body },
          kwScores: new Map([[kw, contribution]]),
          literalHits: hasLiteral ? 1 : 0,
          firstOrder: orderSeq++,
        });
      } else {
        const prev = existing.kwScores.get(kw) ?? 0;
        if (contribution > prev) {
          existing.kwScores.set(kw, contribution);
        }
        if (hasLiteral && prev === 0) {
          existing.literalHits += 1;
        }
        if (!existing.record.id && rec.id !== undefined) {
          existing.record.id = rec.id;
        }
        if (
          typeof rec.score === "number" &&
          (typeof existing.record.score !== "number" || rec.score > existing.record.score)
        ) {
          existing.record.score = rec.score;
        }
        // 合并去重时补齐可能出现的 xiangchu-mem P0 字段，不改变排序权重
        for (const [k, v] of Object.entries(extractMemV2P0Fields(rec))) {
          if (/** @type {Record<string, any>} */ (existing.record)[k] === undefined) {
            /** @type {Record<string, any>} */ (existing.record)[k] = v;
          }
        }
      }
    }
  }

  const ranked = Array.from(dedupMap.values())
    .map((entry) => {
      let totalScore = 0;
      for (const s of entry.kwScores.values()) {
        totalScore += s;
      }
      return {
        ...entry,
        totalScore,
      };
    })
    .filter((entry) => (minScore <= 0 ? true : entry.totalScore >= minScore))
    .sort(
      (a, b) =>
        b.totalScore - a.totalScore ||
        b.literalHits - a.literalHits ||
        a.firstOrder - b.firstOrder
    )
    .slice(0, limit);

  const records = ranked.map((entry) => entry.record);
  const items = records.map((r) => r.body);
  return { items, records };
}

/**
 * 严格只读的 xiangchu-mem 外部 Unix Socket 客户端
 * 运行时宿主仅使用只读 token 执行 status / recall / list / get，物理隔离写入能力；
 * 默认采用 Unix Socket 上的 NDJSON JSON-RPC 协议（先 hello 握手再发请求），同时保留 http 模式兼容。
 */
export class ReadOnlyMemoryClient {
  /**
   * @param {import('../types.mjs').MemoryReadOnlyConfig} config
   * @param {{ logger?: Pick<Console, 'warn'|'info'|'error'> }} [opts]
   */
  constructor(config, opts = {}) {
    if (config.mode !== "read_only") {
      throw new Error(
        `ReadOnlyMemoryClient requires mode="read_only", got "${config.mode}"`
      );
    }
    this.config = {
      ...config,
      protocol: /** @type {'ndjson'|'http'} */ (
        config.protocol === "http" ? "http" : "ndjson"
      ),
      clientId: config.clientId ?? DEFAULT_MEMORY_CLIENT_ID,
      timeoutMs: config.timeoutMs ?? 2500,
      recallPath: config.recallPath ?? "/recall",
      budgetTokens: normalizePositiveInt(
        config.budgetTokens,
        DEFAULT_MEMORY_RECALL_BUDGET_TOKENS,
        100
      ),
      limit: normalizePositiveInt(
        config.limit,
        DEFAULT_MEMORY_RECALL_LIMIT,
        1
      ),
      minRecallScore: normalizeRecallScoreThreshold(
        config.minRecallScore,
        DEFAULT_MEMORY_MIN_RECALL_SCORE
      ),
      maxRecallKeywords: normalizePositiveInt(
        config.maxRecallKeywords,
        DEFAULT_MEMORY_MAX_RECALL_KEYWORDS,
        1
      ),
    };
    this.logger = opts.logger ?? console;
    this._warnedUnavailable = false;
  }

  /**
   * @returns {string | null}
   */
  _readToken() {
    try {
      if (!this.config.tokenFile || !fs.existsSync(this.config.tokenFile)) {
        return null;
      }
      const token = fs.readFileSync(this.config.tokenFile, "utf8").trim();
      return token || null;
    } catch {
      return null;
    }
  }

  /**
   * 只读探测 xiangchu-mem 状态（NDJSON 下发送 hello + status）
   * @returns {Promise<{ ok: boolean, configured: boolean, protocol: 'ndjson'|'http', status?: any, reason?: string }>}
   */
  async status() {
    const protocol = this.config.protocol;
    const configured = Boolean(String(this.config.socketPath || "").trim());
    if (!configured) {
      return { ok: true, configured: false, protocol };
    }

    const token = this._readToken();
    if (!token || !this.config.socketPath) {
      const reason = !this.config.socketPath
        ? "未配置 xiangchu-mem socketPath"
        : `只读鉴权凭证不可用（${this.config.tokenFile}）`;
      return { ok: false, configured: true, protocol, reason };
    }

    try {
      if (protocol === "http") {
        const text = await this._postUnixSocket(
          this.config.socketPath,
          "/status",
          token,
          "{}",
          this.config.timeoutMs
        );
        return {
          ok: true,
          configured: true,
          protocol,
          status: text ? JSON.parse(text) : { ok: true },
        };
      }

      const rpc = await sendNdjsonRpcOverUnixSocket({
        socketPath: this.config.socketPath,
        clientId: this.config.clientId,
        token,
        method: "status",
        params: {},
        timeoutMs: this.config.timeoutMs,
      });
      return {
        ok: true,
        configured: true,
        protocol,
        status: rpc.result,
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        protocol,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 带状态信息的只读 recall（供诚实报错机制与 butler 主动查记忆区分“无结果”与“服务不可用”）
   * @param {string} query
   * @param {{ limit?: number, budgetTokens?: number }} [opts]
   * @returns {Promise<{ ok: boolean, configured: boolean, items: string[], records?: Array<{ body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields>, reason?: string }>}
   */
  async recallWithStatus(query, opts = {}) {
    const cleanQuery = String(query || "").trim();
    if (!cleanQuery) {
      return { ok: true, configured: Boolean(this.config.socketPath), items: [] };
    }

    const limit =
      opts.limit !== undefined
        ? Math.trunc(Number(opts.limit))
        : (this.config.limit ?? DEFAULT_MEMORY_RECALL_LIMIT);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { ok: true, configured: Boolean(this.config.socketPath), items: [] };
    }

    const budgetTokens = normalizePositiveInt(
      opts.budgetTokens ?? this.config.budgetTokens,
      DEFAULT_MEMORY_RECALL_BUDGET_TOKENS,
      100
    );

    const configured = Boolean(String(this.config.socketPath || "").trim());
    if (!configured) {
      return { ok: true, configured: false, items: [] };
    }

    const token = this._readToken();
    if (!token || !this.config.socketPath) {
      const reason = !this.config.socketPath
        ? "未配置 xiangchu-mem socketPath"
        : `只读鉴权凭证不可用（${this.config.tokenFile}）`;
      if (!this._warnedUnavailable) {
        this._warnedUnavailable = true;
        this.logger.warn(
          `[memory-client] Read-only token or socket unavailable (${this.config.tokenFile}); running without external memory recall.`
        );
      }
      return { ok: false, configured: true, items: [], reason };
    }

    const recallParams = {
      owner: this.config.owner,
      namespace: this.config.namespace,
      persona: this.config.persona,
      query: cleanQuery,
      limit,
      budgetTokens,
    };

    try {
      let parsed;
      if (this.config.protocol === "http") {
        const responseText = await this._postUnixSocket(
          this.config.socketPath,
          this.config.recallPath,
          token,
          JSON.stringify(recallParams),
          this.config.timeoutMs
        );
        parsed = JSON.parse(responseText);
      } else {
        const rpc = await sendNdjsonRpcOverUnixSocket({
          socketPath: this.config.socketPath,
          clientId: this.config.clientId,
          token,
          method: "recall",
          params: recallParams,
          timeoutMs: this.config.timeoutMs,
        });
        parsed = rpc.result;
      }

      const records = extractRecallRecords(parsed, limit);
      const items = records.map((r) => r.body);
      return { ok: true, configured: true, items, records };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this._warnedUnavailable) {
        this._warnedUnavailable = true;
        this.logger.warn(`[memory-client] recall degraded gracefully: ${reason}`);
      }
      return { ok: false, configured: true, items: [], reason };
    }
  }

  /**
   * 主聊自动召回（克制抽词 + 并发召回 + 按 id 去重 + 最低命中强度门槛，宁缺毋滥）
   * - 短词（如直接查「银屑病」「胸口」）直通兼容；
   * - 自然长句提取 2~4 字完整候选词（最多 5 个）并发 recall，按 id 去重并按命中强度排序；
   * - 低于 minScore（默认 0.45）的泛词擦边或弱匹配条目一律过滤，宁可返回 0 条绝不硬凑。
   *
   * @param {string} userText
   * @param {{ limit?: number, budgetTokens?: number, minScore?: number, maxKeywords?: number }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   configured: boolean,
   *   items: string[],
   *   records?: Array<{ body: string, id?: string|number, tier?: string, kind?: string, score?: number } & MemV2P0OptionalFields>,
   *   keywords?: string[],
   *   reason?: string
   * }>}
   */
  async recallAutoWithStatus(userText, opts = {}) {
    const cleanText = String(userText || "").trim();
    if (!cleanText) {
      return { ok: true, configured: Boolean(this.config.socketPath), items: [], keywords: [] };
    }

    const limit =
      opts.limit !== undefined
        ? Math.trunc(Number(opts.limit))
        : (this.config.limit ?? DEFAULT_MEMORY_RECALL_LIMIT);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { ok: true, configured: Boolean(this.config.socketPath), items: [], keywords: [] };
    }

    const configured = Boolean(String(this.config.socketPath || "").trim());
    if (!configured) {
      return { ok: true, configured: false, items: [], keywords: [] };
    }

    const maxKeywords = Math.max(
      1,
      Math.min(
        5,
        Math.trunc(
          Number(opts.maxKeywords ?? this.config.maxRecallKeywords) ||
            DEFAULT_MEMORY_MAX_RECALL_KEYWORDS
        )
      )
    );
    const minScore = normalizeRecallScoreThreshold(
      opts.minScore,
      this.config.minRecallScore ?? DEFAULT_MEMORY_MIN_RECALL_SCORE
    );
    const keywords = extractRecallKeywords(cleanText, { maxKeywords });

    if (keywords.length === 0) {
      return { ok: true, configured: true, items: [], records: [], keywords: [] };
    }

    const callOpts = {
      limit,
      ...(opts.budgetTokens !== undefined ? { budgetTokens: opts.budgetTokens } : {}),
    };

    const settled = await Promise.all(
      keywords.map(async (kw) => ({
        kw,
        res: await this.recallWithStatus(kw, callOpts),
      }))
    );

    const anyOk = settled.some((entry) => entry.res.ok);
    if (!anyOk) {
      const firstErr = settled.find((entry) => !entry.res.ok)?.res.reason;
      return {
        ok: false,
        configured: true,
        items: [],
        keywords,
        reason: firstErr || "xiangchu-mem recall failed",
      };
    }

    const { items, records } = dedupAndRankAutoRecallResults(settled, { limit, minScore });
    return { ok: true, configured: true, items, records, keywords };
  }

  /**
   * 通过 Unix Domain Socket 向 xiangchu-mem 发起只读 recall
   * 若本地开发环境未部署 socket 或 token，优雅降级返回空数组，不阻塞主聊
   *
   * @param {string} query
   * @param {{ limit?: number, budgetTokens?: number }} [opts]
   * @returns {Promise<string[]>}
   */
  async recall(query, opts = {}) {
    const res = await this.recallWithStatus(query, opts);
    return res.items;
  }

  /**
   * 只读获取长期记忆库条目清单（优先调用 list，若旧版服务端不支持则优雅回落 recall("*") / status）
   * 仅返回总条数与精简清单（ID + 日期 + 标题/前30字 + 来源锚点），严禁执行写入。
   *
   * @param {{ limit?: number, offset?: number, budgetTokens?: number }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   configured: boolean,
   *   total: number,
   *   hasExplicitTotal?: boolean,
   *   items: MemoryCatalogEntry[],
   *   latestDate?: string,
   *   sourceMethod?: 'list'|'recall'|'status',
   *   reason?: string
   * }>}
   */
  async listMemories(opts = {}) {
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(opts.limit) || 100)));
    const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
    const budgetTokens = normalizePositiveInt(
      opts.budgetTokens ?? this.config.budgetTokens,
      DEFAULT_MEMORY_RECALL_BUDGET_TOKENS,
      100
    );

    const configured = Boolean(String(this.config.socketPath || "").trim());
    if (!configured) {
      return { ok: true, configured: false, total: 0, items: [] };
    }

    const token = this._readToken();
    if (!token || !this.config.socketPath) {
      const reason = !this.config.socketPath
        ? "未配置 xiangchu-mem socketPath"
        : `只读鉴权凭证不可用（${this.config.tokenFile}）`;
      return { ok: false, configured: true, total: 0, items: [], reason };
    }

    const listParams = {
      owner: this.config.owner,
      namespace: this.config.namespace,
      persona: this.config.persona,
      includePrivate: false,
      limit,
      offset,
    };

    try {
      let parsed;
      if (this.config.protocol === "http") {
        const text = await this._postUnixSocket(
          this.config.socketPath,
          "/list",
          token,
          JSON.stringify(listParams),
          this.config.timeoutMs
        );
        parsed = text ? JSON.parse(text) : {};
      } else {
        const rpc = await sendNdjsonRpcOverUnixSocket({
          socketPath: this.config.socketPath,
          clientId: this.config.clientId,
          token,
          method: "list",
          params: listParams,
          timeoutMs: this.config.timeoutMs,
        });
        parsed = rpc.result;
      }
      const extracted = extractMemoryListResult(parsed, limit);
      return {
        ok: true,
        configured: true,
        total: extracted.total,
        hasExplicitTotal: extracted.hasExplicitTotal,
        items: extracted.items,
        ...(extracted.latestDate ? { latestDate: extracted.latestDate } : {}),
        sourceMethod: "list",
      };
    } catch (listErr) {
      const listReason = listErr instanceof Error ? listErr.message : String(listErr);
      if (!isListFallbackError(listReason)) {
        return {
          ok: false,
          configured: true,
          total: 0,
          items: [],
          reason: listReason,
        };
      }

      // 服务端尚未暴露 list 方法或对只读角色返回 role is not allowed / not allowed / forbidden 时，优雅回落到 status
      try {
        const st = await this.status();
        if (st.ok && st.status && typeof st.status === "object") {
          const fromStatus = extractMemoryListResult(st.status, limit);
          if (
            fromStatus.hasExplicitTotal ||
            fromStatus.total > 0 ||
            fromStatus.items.length > 0
          ) {
            return {
              ok: true,
              configured: true,
              total: fromStatus.total,
              hasExplicitTotal: fromStatus.hasExplicitTotal,
              items: fromStatus.items,
              ...(fromStatus.latestDate ? { latestDate: fromStatus.latestDate } : {}),
              sourceMethod: "status",
            };
          }
        }
      } catch {
        // continue to fallback check
      }

      // 若是只读权限拦截且 status 也未返回总条数/清单，不拿 recall("*") 谎报 0 条，优雅返回不可用原因供概览省略
      if (isListPermissionError(listReason)) {
        return {
          ok: false,
          configured: true,
          total: 0,
          items: [],
          sourceMethod: "status",
          reason: listReason,
        };
      }

      try {
        const fallbackParams = {
          owner: this.config.owner,
          namespace: this.config.namespace,
          persona: this.config.persona,
          query: "*",
          limit,
          budgetTokens,
        };
        let parsed;
        if (this.config.protocol === "http") {
          const text = await this._postUnixSocket(
            this.config.socketPath,
            this.config.recallPath,
            token,
            JSON.stringify(fallbackParams),
            this.config.timeoutMs
          );
          parsed = text ? JSON.parse(text) : {};
        } else {
          const rpc = await sendNdjsonRpcOverUnixSocket({
            socketPath: this.config.socketPath,
            clientId: this.config.clientId,
            token,
            method: "recall",
            params: fallbackParams,
            timeoutMs: this.config.timeoutMs,
          });
          parsed = rpc.result;
        }
        const extracted = extractMemoryListResult(parsed, limit);
        return {
          ok: true,
          configured: true,
          total: extracted.total,
          hasExplicitTotal: extracted.hasExplicitTotal,
          items: extracted.items,
          ...(extracted.latestDate ? { latestDate: extracted.latestDate } : {}),
          sourceMethod: "recall",
        };
      } catch (fallbackErr) {
        const reason =
          fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        return {
          ok: false,
          configured: true,
          total: 0,
          items: [],
          reason,
        };
      }
    }
  }

  /**
   * 按记忆 ID 精确只读直查（优先调用 get RPC；若服务端暂未支持 get 或只读角色受限，
   * 回落分页扫描只读目录 listMemories 定位元数据，绝不静默返回空数组误导模型以为库里没这条）。
   *
   * @param {string | number} rawId
   * @param {{ maxCatalogPages?: number }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   configured: boolean,
   *   found: boolean,
   *   id: string,
   *   catalogOnly?: boolean,
   *   unsupported?: boolean,
   *   sourceMethod?: 'get' | 'list',
   *   record?: ({
   *     id: string,
   *     body: string,
   *     date: string,
   *     shortDate: string,
   *     title: string,
   *     source: string,
   *     kind: string,
   *     tier: string,
   *     snippet?: string
   *   } & MemV2P0OptionalFields),
   *   reason?: string
   * }>}
   */
  async getMemoryById(rawId, opts = {}) {
    const parsedId = normalizeMemoryId(rawId);
    if (!parsedId) {
      return {
        ok: false,
        configured: Boolean(String(this.config.socketPath || "").trim()),
        found: false,
        id: String(rawId ?? "").trim(),
        reason: "无效的记忆 ID（请传入数字或合法 ID 字符串）",
      };
    }

    const configured = Boolean(String(this.config.socketPath || "").trim());
    if (!configured) {
      return {
        ok: true,
        configured: false,
        found: false,
        id: parsedId.cleanId,
        reason: "长期记忆库未配置",
      };
    }

    const token = this._readToken();
    if (!token || !this.config.socketPath) {
      const reason = !this.config.socketPath
        ? "未配置 xiangchu-mem socketPath"
        : `只读鉴权凭证不可用（${this.config.tokenFile}）`;
      return { ok: false, configured: true, found: false, id: parsedId.cleanId, reason };
    }

    const getParams = {
      owner: this.config.owner,
      namespace: this.config.namespace,
      persona: this.config.persona,
      id: parsedId.rpcId,
    };

    try {
      let parsed;
      if (this.config.protocol === "http") {
        const text = await this._postUnixSocket(
          this.config.socketPath,
          "/get",
          token,
          JSON.stringify(getParams),
          this.config.timeoutMs
        );
        parsed = text ? JSON.parse(text) : {};
      } else {
        const rpc = await sendNdjsonRpcOverUnixSocket({
          socketPath: this.config.socketPath,
          clientId: this.config.clientId,
          token,
          method: "get",
          params: getParams,
          timeoutMs: this.config.timeoutMs,
        });
        parsed = rpc.result;
      }

      const record = extractSingleMemoryRecord(parsed, parsedId.cleanId);
      if (!record) {
        return {
          ok: true,
          configured: true,
          found: false,
          id: parsedId.cleanId,
          sourceMethod: "get",
        };
      }
      return {
        ok: true,
        configured: true,
        found: true,
        id: parsedId.cleanId,
        sourceMethod: "get",
        record,
      };
    } catch (err) {
      const errReason = err instanceof Error ? err.message : String(err);
      if (!isListFallbackError(errReason)) {
        return {
          ok: false,
          configured: true,
          found: false,
          id: parsedId.cleanId,
          reason: errReason,
        };
      }

      // 服务端尚未暴露 get 方法或只读角色无权调 get 时，回落扫描可读目录清单（只查元数据）
      const maxPages = Math.max(1, Math.min(10, Math.trunc(Number(opts.maxCatalogPages) || 5)));
      const pageSize = 100;
      let catalogReadable = false;
      for (let page = 0; page < maxPages; page += 1) {
        const offset = page * pageSize;
        const listRes = await this.listMemories({ limit: pageSize, offset });
        if (!listRes.ok) break;
        if (listRes.sourceMethod !== "list") break;
        catalogReadable = true;
        const matched = listRes.items.find(
          (item) => String(item.id || "").trim() === parsedId.cleanId
        );
        if (matched) {
          return {
            ok: true,
            configured: true,
            found: true,
            catalogOnly: true,
            unsupported: true,
            id: parsedId.cleanId,
            sourceMethod: "list",
            record: {
              id: matched.id,
              body: "",
              date: matched.date,
              shortDate: matched.shortDate,
              title: matched.title,
              snippet: matched.snippet,
              source: matched.source,
              kind: matched.kind,
              tier: matched.tier,
              ...extractMemV2P0Fields(matched),
            },
            reason: `服务端暂不支持按 ID 直查正文（${errReason}），已从只读目录命中 ID ${parsedId.cleanId} 的元数据`,
          };
        }
        if (listRes.items.length < pageSize || (listRes.hasExplicitTotal && offset + listRes.items.length >= listRes.total)) {
          break;
        }
      }

      return {
        ok: false,
        configured: true,
        found: false,
        unsupported: true,
        id: parsedId.cleanId,
        reason: catalogReadable
          ? `服务端暂不支持按 ID 直查（get）或当前只读角色受限（${errReason}）；已在已翻阅的只读目录范围内未见到 ID ${parsedId.cleanId}，无法仅凭此确认库内是否存在`
          : `服务端暂不支持按 ID 直查（get）或当前只读角色受限（${errReason}），无法按 ID 核查（切勿误判为库里没有这条）`,
      };
    }
  }

  /**
   * 兼容模式：HTTP over Unix Domain Socket
   * @param {string} socketPath
   * @param {string} reqPath
   * @param {string} token
   * @param {string} body
   * @param {number} timeoutMs
   * @returns {Promise<string>}
   */
  _postUnixSocket(socketPath, reqPath, token, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: reqPath,
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": Buffer.byteLength(body),
            Authorization: `Bearer ${token}`,
          },
          timeout: timeoutMs,
        },
        (res) => {
          /** @type {Buffer[]} */
          const chunks = [];
          res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status >= 200 && status < 300) {
              resolve(text);
            } else {
              reject(new Error(`xiangchu-mem recall HTTP ${status}: ${text.slice(0, 200)}`));
            }
          });
        }
      );

      req.on("timeout", () => {
        req.destroy(new Error(`xiangchu-mem recall timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);
      req.write(body);
      req.end();
    });
  }

  /** 关闭资源（socket 短连接模式为空操作） */
  close() {}
}

/**
 * 将 xiangchu-mem@0.4.0 的单条记录（recall 结果或 mem 表行）规整为 P0 字段集
 * @param {Record<string, any>} row
 * @returns {MemV2P0OptionalFields}
 */
function buildEmbeddedP0Fields(row) {
  /** @type {MemV2P0OptionalFields} */
  const out = {};
  if (typeof row.evidence === "string" && row.evidence.trim()) {
    out.evidenceKind = row.evidence.trim();
  }
  if (typeof row.time_precision === "string" && row.time_precision.trim()) {
    out.timePrecision = row.time_precision.trim();
    out.canExpressExactDate = out.timePrecision === "day";
  }
  if (row.evidence_ref !== undefined && row.evidence_ref !== null && String(row.evidence_ref).trim()) {
    out.evidenceRef = String(row.evidence_ref).trim();
  }
  if (row.superseded_by !== undefined && row.superseded_by !== null) {
    out.supersededBy = row.superseded_by;
    out.isSuperseded = true;
  }
  return out;
}

/**
 * 内嵌 xiangchu-mem@0.4.0 本地 SQLite 只读记忆客户端
 * - 零外部 daemon、跨平台开箱即用，默认数据库路径 ./data/memory.sqlite；
 * - 运行时宿主严格只暴露 6 个只读方法（status / recall / recallWithStatus / recallAutoWithStatus / listMemories / getMemoryById）+ close()；
 * - 复用 extractRecallKeywords、去重打分与 P0 字段透出逻辑。
 */
export class EmbeddedMemoryClient {
  /**
   * @param {import('../types.mjs').MemoryReadOnlyConfig} config
   * @param {{ logger?: Pick<Console, 'warn'|'info'|'error'>, projectRoot?: string }} [opts]
   */
  constructor(config, opts = {}) {
    if (config.mode !== "read_only") {
      throw new Error(
        `EmbeddedMemoryClient requires mode="read_only", got "${config.mode}"`
      );
    }
    const rawDbPath = String(config.dbPath || DEFAULT_MEMORY_DB_PATH).trim() || DEFAULT_MEMORY_DB_PATH;
    const projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    const resolvedDbPath =
      rawDbPath === ":memory:"
        ? ":memory:"
        : path.isAbsolute(rawDbPath)
          ? path.resolve(rawDbPath)
          : path.resolve(projectRoot, rawDbPath);

    this.config = {
      ...config,
      backend: /** @type {'embedded'} */ ("embedded"),
      dbPath: resolvedDbPath,
      clientId: config.clientId ?? DEFAULT_MEMORY_CLIENT_ID,
      owner: String(config.owner || DEFAULT_SCOPE.owner_id).trim() || DEFAULT_SCOPE.owner_id,
      namespace: String(config.namespace || DEFAULT_SCOPE.namespace).trim() || DEFAULT_SCOPE.namespace,
      persona: String(config.persona || DEFAULT_SCOPE.persona).trim() || DEFAULT_SCOPE.persona,
      budgetTokens: normalizePositiveInt(
        config.budgetTokens,
        DEFAULT_MEMORY_RECALL_BUDGET_TOKENS,
        100
      ),
      limit: normalizePositiveInt(config.limit, DEFAULT_MEMORY_RECALL_LIMIT, 1),
      minRecallScore: normalizeRecallScoreThreshold(
        config.minRecallScore,
        DEFAULT_MEMORY_MIN_RECALL_SCORE
      ),
      maxRecallKeywords: normalizePositiveInt(
        config.maxRecallKeywords,
        DEFAULT_MEMORY_MAX_RECALL_KEYWORDS,
        1
      ),
    };
    this.logger = opts.logger ?? console;
    /** @type {any} */
    this._db = null;
    /** @type {any} */
    this._plugin = null;
    this._warnedUnavailable = false;
  }

  /**
   * 懒加载打开本地 xiangchu-mem SQLite 数据库并初始化只读插件实例
   * @returns {{ db: any, plugin: any }}
   */
  _ensureOpen() {
    if (this._db && this._plugin) {
      return { db: this._db, plugin: this._plugin };
    }
    if (this.config.dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(this.config.dbPath), { recursive: true });
    }
    const db = openDb(this.config.dbPath);
    db.exec("PRAGMA busy_timeout = 5000;");
    const plugin = createMemoryPlugin(db, {
      owner_id: this.config.owner,
      persona: this.config.persona,
      allowedNamespaces: [this.config.namespace],
      source_instance_id: this.config.clientId,
    });
    this._db = db;
    this._plugin = plugin;
    return { db, plugin };
  }

  /**
   * 构造只读调用上下文
   */
  _readCtx() {
    return {
      role: "chat",
      namespace: this.config.namespace,
      allowedNamespaces: [this.config.namespace],
    };
  }

  /**
   * @returns {Promise<{ ok: boolean, configured: boolean, backend: 'embedded', protocol: 'embedded', dbPath: string, status?: any, reason?: string }>}
   */
  async status() {
    try {
      const { db, plugin } = this._ensureOpen();
      const pluginStatus = plugin.status();
      const statsRow = db
        .prepare(
          `SELECT COUNT(*) AS total, MAX(COALESCE(event_at, updated_at, created_at)) AS latest_ts
           FROM mem
           WHERE owner_id = ? AND namespace = ? AND persona = ?
             AND status = 'active' AND COALESCE(privacy, 'normal') <> 'private' AND superseded_by IS NULL`
        )
        .get(this.config.owner, this.config.namespace, this.config.persona);
      const total = Number(statsRow?.total || 0);
      const latestDate = statsRow?.latest_ts
        ? normalizeMemoryDate(statsRow.latest_ts).fullDate
        : "";
      return {
        ok: true,
        configured: true,
        backend: "embedded",
        protocol: "embedded",
        dbPath: this.config.dbPath,
        status: {
          ...pluginStatus,
          backend: "embedded",
          dbPath: this.config.dbPath,
          total,
          ...(latestDate ? { latestDate } : {}),
          identity: { role: "readonly" },
        },
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        configured: true,
        backend: "embedded",
        protocol: "embedded",
        dbPath: this.config.dbPath,
        reason,
      };
    }
  }

  /**
   * @param {string} query
   * @param {{ limit?: number, budgetTokens?: number }} [opts]
   */
  async recallWithStatus(query, opts = {}) {
    const cleanQuery = String(query || "").trim();
    if (!cleanQuery) {
      return { ok: true, configured: true, items: [], records: [] };
    }
    const limit =
      opts.limit !== undefined
        ? Math.trunc(Number(opts.limit))
        : (this.config.limit ?? DEFAULT_MEMORY_RECALL_LIMIT);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { ok: true, configured: true, items: [], records: [] };
    }

    try {
      const { plugin } = this._ensureOpen();
      const budget = limit > 5 ? "task" : "chat";
      const res = plugin.recall(this._readCtx(), { q: cleanQuery, budget });
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      const records = rawItems
        .filter((it) => it && typeof it.body === "string" && it.body.trim())
        .slice(0, limit)
        .map((it) => ({
          body: String(it.body).trim(),
          ...(it.id !== undefined && it.id !== null ? { id: it.id } : {}),
          ...(typeof it.kind === "string" && it.kind.trim() ? { kind: it.kind.trim() } : {}),
          ...(typeof it.score === "number" && Number.isFinite(it.score)
            ? { score: it.score }
            : {}),
          ...buildEmbeddedP0Fields(it),
        }));
      return {
        ok: true,
        configured: true,
        items: records.map((r) => r.body),
        records,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (!this._warnedUnavailable) {
        this._warnedUnavailable = true;
        this.logger.warn(`[memory-client] Embedded xiangchu-mem recall failed: ${reason}`);
      }
      return { ok: false, configured: true, items: [], reason };
    }
  }

  /**
   * @param {string} userText
   * @param {{ limit?: number, budgetTokens?: number, minScore?: number, maxKeywords?: number }} [opts]
   */
  async recallAutoWithStatus(userText, opts = {}) {
    const cleanText = String(userText || "").trim();
    if (!cleanText) {
      return { ok: true, configured: true, items: [], records: [], keywords: [] };
    }
    const limit =
      opts.limit !== undefined
        ? Math.trunc(Number(opts.limit))
        : (this.config.limit ?? DEFAULT_MEMORY_RECALL_LIMIT);
    if (!Number.isFinite(limit) || limit <= 0) {
      return { ok: true, configured: true, items: [], records: [], keywords: [] };
    }

    const maxKeywords = Math.max(
      1,
      Math.min(
        5,
        Math.trunc(
          Number(opts.maxKeywords ?? this.config.maxRecallKeywords) ||
            DEFAULT_MEMORY_MAX_RECALL_KEYWORDS
        )
      )
    );
    const minScore = normalizeRecallScoreThreshold(
      opts.minScore,
      this.config.minRecallScore ?? DEFAULT_MEMORY_MIN_RECALL_SCORE
    );
    const keywords = extractRecallKeywords(cleanText, { maxKeywords });
    if (keywords.length === 0) {
      return { ok: true, configured: true, items: [], records: [], keywords: [] };
    }

    const settled = await Promise.all(
      keywords.map(async (kw) => ({
        kw,
        res: await this.recallWithStatus(kw, { limit }),
      }))
    );

    const anyOk = settled.some((entry) => entry.res.ok);
    if (!anyOk) {
      const firstErr = settled.find((entry) => !entry.res.ok)?.res.reason;
      return {
        ok: false,
        configured: true,
        items: [],
        keywords,
        reason: firstErr || "xiangchu-mem embedded recall failed",
      };
    }

    const { items, records } = dedupAndRankAutoRecallResults(settled, { limit, minScore });
    return { ok: true, configured: true, items, records, keywords };
  }

  /**
   * @param {string} query
   * @param {{ limit?: number, budgetTokens?: number }} [opts]
   * @returns {Promise<string[]>}
   */
  async recall(query, opts = {}) {
    const res = await this.recallWithStatus(query, opts);
    return res.items;
  }

  /**
   * @param {{ limit?: number, offset?: number }} [opts]
   */
  async listMemories(opts = {}) {
    const limit = Math.max(1, Math.min(100, Math.trunc(Number(opts.limit) || 100)));
    const offset = Math.max(0, Math.trunc(Number(opts.offset) || 0));
    try {
      const { db } = this._ensureOpen();
      const statsRow = db
        .prepare(
          `SELECT COUNT(*) AS total, MAX(COALESCE(event_at, updated_at, created_at)) AS latest_ts
           FROM mem
           WHERE owner_id = ? AND namespace = ? AND persona = ?
             AND status = 'active' AND COALESCE(privacy, 'normal') <> 'private' AND superseded_by IS NULL`
        )
        .get(this.config.owner, this.config.namespace, this.config.persona);
      const total = Number(statsRow?.total || 0);
      const latestDate = statsRow?.latest_ts
        ? normalizeMemoryDate(statsRow.latest_ts).fullDate
        : "";

      const rows = db
        .prepare(
          `SELECT id, kind, tier, body, event_at, created_at, updated_at,
                  time_precision, evidence, evidence_ref, superseded_by
           FROM mem
           WHERE owner_id = ? AND namespace = ? AND persona = ?
             AND status = 'active' AND COALESCE(privacy, 'normal') <> 'private' AND superseded_by IS NULL
           ORDER BY COALESCE(event_at, created_at) DESC, id DESC
           LIMIT ? OFFSET ?`
        )
        .all(this.config.owner, this.config.namespace, this.config.persona, limit, offset);

      /** @type {MemoryCatalogEntry[]} */
      const items = rows.map((row) => {
        const body = String(row.body || "").trim();
        const p0 = buildEmbeddedP0Fields(row);
        const canExact = p0.canExpressExactDate !== false;
        const rawDate = canExact ? (row.event_at ?? row.created_at ?? "") : "";
        const { fullDate, shortDate } = canExact
          ? normalizeMemoryDate(rawDate, body)
          : { fullDate: "", shortDate: "" };
        const recordedDate = normalizeMemoryDate(row.created_at ?? "").fullDate;
        const snippet = compactMemorySnippet(body, 30);
        return {
          id: String(row.id),
          date: fullDate,
          shortDate,
          ...(recordedDate ? { recordedDate } : {}),
          ...(row.event_at ? { hasEventDate: true } : {}),
          title: snippet,
          snippet,
          source: p0.evidenceRef ? `ref:${p0.evidenceRef}` : "",
          kind: String(row.kind || ""),
          tier: String(row.tier || ""),
          ...p0,
        };
      });

      return {
        ok: true,
        configured: true,
        total,
        hasExplicitTotal: true,
        items,
        ...(latestDate ? { latestDate } : {}),
        sourceMethod: /** @type {'list'} */ ("list"),
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        total: 0,
        items: [],
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * @param {string | number} rawId
   */
  async getMemoryById(rawId) {
    const parsedId = normalizeMemoryId(rawId);
    if (!parsedId) {
      return {
        ok: false,
        configured: true,
        found: false,
        id: String(rawId ?? "").trim(),
        reason: "无效的记忆 ID（请传入数字或合法 ID 字符串）",
      };
    }
    const numericId = Number(parsedId.rpcId);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return {
        ok: true,
        configured: true,
        found: false,
        id: parsedId.cleanId,
        sourceMethod: /** @type {'get'} */ ("get"),
      };
    }
    try {
      const { db } = this._ensureOpen();
      const row = db
        .prepare(
          `SELECT id, kind, tier, body, event_at, created_at, updated_at,
                  time_precision, evidence, evidence_ref, superseded_by
           FROM mem
           WHERE id = ? AND owner_id = ? AND namespace = ? AND persona = ?
             AND status = 'active' AND COALESCE(privacy, 'normal') <> 'private'`
        )
        .get(numericId, this.config.owner, this.config.namespace, this.config.persona);

      if (!row) {
        return {
          ok: true,
          configured: true,
          found: false,
          id: parsedId.cleanId,
          sourceMethod: /** @type {'get'} */ ("get"),
        };
      }
      const body = String(row.body || "").trim();
      const p0 = buildEmbeddedP0Fields(row);
      const canExact = p0.canExpressExactDate !== false;
      const { fullDate, shortDate } = canExact
        ? normalizeMemoryDate(row.event_at ?? row.created_at ?? "", body)
        : { fullDate: "", shortDate: "" };
      const snippet = compactMemorySnippet(body, 30);
      return {
        ok: true,
        configured: true,
        found: true,
        id: String(row.id),
        sourceMethod: /** @type {'get'} */ ("get"),
        record: {
          id: String(row.id),
          body,
          date: fullDate,
          shortDate,
          title: snippet,
          snippet,
          source: p0.evidenceRef ? `ref:${p0.evidenceRef}` : "",
          kind: String(row.kind || ""),
          tier: String(row.tier || ""),
          ...p0,
        },
      };
    } catch (err) {
      return {
        ok: false,
        configured: true,
        found: false,
        id: parsedId.cleanId,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 关闭内嵌 SQLite 连接
   */
  close() {
    if (this._db) {
      try {
        this._db.close();
      } catch {
        // ignore close errors
      }
      this._db = null;
      this._plugin = null;
    }
  }
}

/**
 * 显式禁用记忆层时的安静空实现
 */
export class DisabledMemoryClient {
  constructor(config = {}) {
    this.config = { ...config, backend: "disabled" };
  }

  async status() {
    return { ok: true, configured: false, backend: "disabled", protocol: "disabled" };
  }

  async recall() {
    return [];
  }

  async recallWithStatus() {
    return { ok: true, configured: false, items: [], records: [] };
  }

  async recallAutoWithStatus() {
    return { ok: true, configured: false, items: [], records: [], keywords: [] };
  }

  async listMemories() {
    return { ok: true, configured: false, total: 0, items: [] };
  }

  async getMemoryById(rawId) {
    return {
      ok: true,
      configured: false,
      found: false,
      id: String(rawId ?? "").trim(),
      reason: "长期记忆库已禁用",
    };
  }

  close() {}
}

/**
 * 记忆客户端工厂：根据 backend ("embedded" | "socket" | "disabled") 实例化对应只读客户端。
 * 默认使用内嵌 xiangchu-mem@0.4.0 SQLite；未显式指定 backend 但配置了 socketPath 时兼容回落 socket 模式。
 *
 * @param {import('../types.mjs').MemoryReadOnlyConfig} config
 * @param {{ logger?: Pick<Console, 'warn'|'info'|'error'>, projectRoot?: string }} [opts]
 * @returns {EmbeddedMemoryClient | ReadOnlyMemoryClient | DisabledMemoryClient}
 */
export function createMemoryClient(config, opts = {}) {
  const safeCfg = /** @type {import('../types.mjs').MemoryReadOnlyConfig} */ ({
    ...config,
    mode: config?.mode ?? "read_only",
  });
  const explicitBackend = String(safeCfg.backend || "").trim().toLowerCase();
  if (explicitBackend === "disabled") {
    return new DisabledMemoryClient(safeCfg);
  }
  if (explicitBackend === "socket") {
    return new ReadOnlyMemoryClient(safeCfg, opts);
  }
  if (!explicitBackend && String(safeCfg.socketPath || "").trim()) {
    return new ReadOnlyMemoryClient(safeCfg, opts);
  }
  return new EmbeddedMemoryClient(safeCfg, opts);
}
