// @ts-check

import { stripThinking } from "../llm/stream-guard.mjs";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** 严禁出现的周报/文章/总结模板特征（硬校验防线） */
const PROSE_OR_WEEKLY_REPORT_RE =
  /(?:本周总结|每周总结|工作周报|本周周报|周报如下|本周工作|下周计划|工作汇报|综上所述|总而言之|总体来看|整体而言|总结来说|核心成果|复盘总结|一、|二、|三、|###?\s*(?:总结|周报|综述|回顾|心得))/i;

const STASH_SYSTEM_PROMPT = `你是后台无状态“攒料盒”整理器。
你的唯一职责是从近一周对话与零星碎片中，原样挑出值得放进私人本子备查的【关键词】与【原始短碎片】。

铁律（严禁违背）：
1. 严禁代写任何文章、散文、日记正文、段落总结或周报！
2. 严禁出现“本周总结”“工作周报”“下周计划”“综上所述”“一、二、三、”等报告体裁。
3. 每条 raw_fragments 必须是简短的原始碎片（<= 60 字），保留原汁原味的细节，不要改写成书面腔。
4. 仅输出 JSON：{"keywords":["词1","词2"],"raw_fragments":["碎片1","碎片2"]}`;

/**
 * 计算本地 ISO 周键（例如 "2026-W51"）
 * @param {number} [nowMs]
 * @returns {string}
 */
export function computeIsoWeekKey(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * 校验文本是否触犯“代写文章或周报”红线
 * @param {string} text
 * @returns {boolean}
 */
export function isWeeklyReportOrArticle(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  if (PROSE_OR_WEEKLY_REPORT_RE.test(s)) return true;
  // 多段落长文（超过 220 字或含 3 个以上换行段落）视为代写文章
  const paragraphs = s.split(/\r?\n\s*\r?\n/).filter((p) => p.trim().length > 0);
  if (paragraphs.length >= 3) return true;
  if (s.length > 220) return true;
  return false;
}

/**
 * 清洗并严格过滤攒料盒条目：只保留简短原始碎片与关键词，严禁周报/长文混入
 * @param {{ keywords?: unknown[], rawFragments?: unknown[] }} raw
 * @returns {{ keywords: string[], rawFragments: string[], rejectedCount: number }}
 */
export function sanitizeMaterialStashItems(raw) {
  let rejectedCount = 0;
  /** @type {string[]} */
  const keywords = [];
  const seenKw = new Set();

  for (const item of Array.isArray(raw.keywords) ? raw.keywords : []) {
    const clean = String(item || "")
      .replace(/^[-*•#\d.\s]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    if (clean.length > 20 || PROSE_OR_WEEKLY_REPORT_RE.test(clean)) {
      rejectedCount += 1;
      continue;
    }
    const key = clean.toLowerCase();
    if (!seenKw.has(key)) {
      seenKw.add(key);
      keywords.push(clean);
    }
    if (keywords.length >= 12) break;
  }

  /** @type {string[]} */
  const rawFragments = [];
  const seenFrag = new Set();

  for (const item of Array.isArray(raw.rawFragments) ? raw.rawFragments : []) {
    const clean = String(item || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    if (isWeeklyReportOrArticle(clean) || clean.length > 90) {
      rejectedCount += 1;
      continue;
    }
    const key = clean.toLowerCase();
    if (!seenFrag.has(key)) {
      seenFrag.add(key);
      rawFragments.push(clean);
    }
    if (rawFragments.length >= 15) break;
  }

  return { keywords, rawFragments, rejectedCount };
}

/**
 * 格式化写入私有本子参考的纯碎片清单（仅关键词 + 原始碎片列表，严禁写成周报或文章）
 * @param {string} weekKey
 * @param {string[]} keywords
 * @param {string[]} rawFragments
 * @returns {string}
 */
export function formatMaterialStashMarkdown(weekKey, keywords, rawFragments) {
  const lines = [
    `# 攒料盒 ${weekKey}`,
    "",
    "> 仅原始碎片与关键词备查，不代写正文或周报。",
    "",
    `关键词：${keywords.length > 0 ? keywords.join(" / ") : "（暂无）"}`,
    "",
  ];
  for (const frag of rawFragments) {
    lines.push(`- ${frag}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * 本地确定性抽取原始关键词（在无 Worker LLM 或模型输出被拒时兜底）
 * @param {string[]} texts
 * @returns {string[]}
 */
function extractFallbackKeywords(texts) {
  /** @type {Map<string, number>} */
  const freq = new Map();
  const stopWords = new Set([
    "今天",
    "昨天",
    "明天",
    "最近",
    "感觉",
    "觉得",
    "其实",
    "有点",
    "一下",
    "那个",
    "这个",
    "我们",
    "自己",
    "时候",
    "什么",
    "怎么",
    "还是",
    "就是",
    "可以",
    "因为",
    "所以",
    "但是",
    "然后",
  ]);
  for (const text of texts) {
    const tokens = String(text || "").match(/[\u4e00-\u9fa5]{2,6}|[a-zA-Z]{3,16}/g) || [];
    for (const tok of tokens) {
      const clean = tok.trim();
      if (!clean || stopWords.has(clean)) continue;
      freq.set(clean, (freq.get(clean) || 0) + 1);
    }
  }
  return Array.from(freq.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .slice(0, 8);
}

/**
 * 从模型输出安全解析 JSON
 * @param {string} raw
 * @returns {Record<string, any> | null}
 */
function parseJsonSafe(raw) {
  const cleaned = stripThinking(String(raw || ""))
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;
  try {
    const obj = JSON.parse(cleaned);
    return obj && typeof obj === "object" ? obj : null;
  } catch {
    const s = cleaned.indexOf("{");
    const e = cleaned.lastIndexOf("}");
    if (s !== -1 && e > s) {
      try {
        const obj = JSON.parse(cleaned.slice(s, e + 1));
        return obj && typeof obj === "object" ? obj : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * 每周后台「攒料盒」整理器：
 * - 整理原始碎片与关键词供私有本子参考；
 * - 硬校验严禁代写文章或周报；
 * - 结果落入 agent.sqlite 的 material_stash 表与私有三件套「本子」目录（绝不注入主聊、绝不外发至任何外部连接平台/通道）。
 */
export class MaterialStashWorker {
  /**
   * @param {{
   *   store: import('../core/session-store.mjs').SessionStore,
   *   llmRouter?: import('../llm/router.mjs').LlmRouter | null,
   *   privateWorkspace?: import('../core/private-workspace.mjs').PrivateWorkspace | null,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store;
    this.llmRouter = opts.llmRouter ?? null;
    this.privateWorkspace = opts.privateWorkspace ?? null;
    this.logger = opts.logger ?? console;
  }

  /**
   * 执行本周「攒料盒」整理（按 ISO 周幂等，若本周已存在且未传 force 则直接返回）
   * @param {number} [now]
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   skipped?: boolean,
   *   weekKey: string,
   *   record: import('../types.mjs').MaterialStashRecord | null,
   *   rejectedProseCount: number
   * }>}
   */
  async runWeeklyStash(now = Date.now(), opts = {}) {
    const weekKey = computeIsoWeekKey(now);
    const existing = this.store.getMaterialStashByWeek(weekKey);
    if (existing && !opts.force) {
      return {
        ok: true,
        skipped: true,
        weekKey,
        record: existing,
        rejectedProseCount: 0,
      };
    }

    const sinceMs = now - WEEK_MS;
    const recentFragments = this.store
      .listActiveFragments(now, 20)
      .map((f) => f.content);
    const recentNotes = this.store
      .searchLingeringNotes("", 20)
      .filter((n) => n.created_at >= sinceMs)
      .map((n) => n.content);
    const recentUserMsgs = this.store
      .listRecentMessagesSince(sinceMs, 80)
      .filter((m) => m.role === "user" && m.content.trim().length >= 4)
      .map((m) => m.content.replace(/\s+/g, " ").trim());

    const rawPool = [...recentFragments, ...recentNotes, ...recentUserMsgs]
      .filter((s) => s.length > 0 && s.length <= 90 && !isWeeklyReportOrArticle(s))
      .slice(0, 30);

    if (rawPool.length === 0) {
      return {
        ok: true,
        skipped: true,
        weekKey,
        record: existing,
        rejectedProseCount: 0,
      };
    }

    /** @type {unknown[]} */
    let candidateKeywords = [];
    /** @type {unknown[]} */
    let candidateFragments = [];

    if (this.llmRouter) {
      try {
        const res = await this.llmRouter.complete(
          "worker",
          [
            { role: "system", content: STASH_SYSTEM_PROMPT },
            {
              role: "user",
              content: `周期：${weekKey}\n原始素材池：\n${rawPool.map((t) => `- ${t}`).join("\n")}`,
            },
          ],
          { temperature: 0.2, responseFormatJson: true }
        );
        const parsed = parseJsonSafe(res.content);
        if (parsed) {
          candidateKeywords = Array.isArray(parsed.keywords) ? parsed.keywords : [];
          candidateFragments = Array.isArray(parsed.raw_fragments)
            ? parsed.raw_fragments
            : Array.isArray(parsed.fragments)
              ? parsed.fragments
              : [];
        }
      } catch (err) {
        this.logger.warn(
          `[material-stash] worker LLM failed, using raw local extraction: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    const sanitized = sanitizeMaterialStashItems({
      keywords: candidateKeywords,
      rawFragments: candidateFragments,
    });

    // 若模型输出被周报/文章防线过滤空，回退为本地原始碎片与关键词（绝不编造文章）
    const finalFragments =
      sanitized.rawFragments.length > 0
        ? sanitized.rawFragments
        : rawPool.slice(0, 10);
    const finalKeywords =
      sanitized.keywords.length > 0
        ? sanitized.keywords
        : extractFallbackKeywords(finalFragments);

    let noteFilePath = "";
    if (this.privateWorkspace && this.privateWorkspace.getRootDir()) {
      const md = formatMaterialStashMarkdown(weekKey, finalKeywords, finalFragments);
      const written = this.privateWorkspace.writeNoteFile(
        "notebook",
        `攒料盒-${weekKey}.md`,
        md
      );
      if (written.ok) {
        noteFilePath = written.filePath;
      }
    }

    const record = this.store.upsertMaterialStash({
      weekKey,
      keywords: finalKeywords,
      rawFragments: finalFragments,
      noteFilePath,
      now,
    });

    return {
      ok: true,
      skipped: false,
      weekKey,
      record,
      rejectedProseCount: sanitized.rejectedCount,
    };
  }
}
