// @ts-check

import { stripThinking } from "../llm/stream-guard.mjs";
import { formatStructuredLog } from "../core/log-sanitizer.mjs";

const EXTRACTOR_SYSTEM_PROMPT = `你是后台离线整理助手，在完全独立的无状态上下文中运行。
请只根据提供的近期对话片段，严格输出 JSON，不要输出任何额外解释。

严格提取标准：
1. open_loops（新增明确待办）：**仅收录双方明确约定的待办或等待事项**（如“床垫到货要验”“明晚提醒取快递”）。严禁把随口一提的闲聊记成待办！没有则返回 []。
2. close_open_loop_ids（核销已有待办）：对比当前活跃 open_loops 列表，如果对话里对方明确表示已完成/取消/翻篇（如“验过了”“取完了”“不用管了”），填入对应的 id；否则 []。
3. verbal_habits（近期口头约定）：若对方对说话方式提出口头纠偏，写成带时间感的柔和表述（如“最近别总说「受着就好」”），绝不写成“禁止说 XX”。没有则返回 []。
4. memory_candidates（值得长期记住的候选条目，仅写入本地待审队列）：仅收录真正有长期价值的事实/偏好/重要节点。每条必须包含：
   - kind: 类别（如 preference / fact / relationship / milestone）
   - dedup_key: 标准化主题去重键（简短固定词组，确保同一件事不会被重复建单）
   - summary: 一句话客观摘要
   - source_quote: 对话原话摘录（必须摘自下方对话原文）
   - reason: 为什么值得长期记住的简短理由

返回格式严格为 JSON 对象：
{
  "open_loops": ["..."],
  "close_open_loop_ids": ["..."],
  "verbal_habits": ["..."],
  "memory_candidates": [
    {
      "kind": "preference",
      "dedup_key": "coffee_no_sugar",
      "summary": "...",
      "source_quote": "...",
      "reason": "..."
    }
  ]
}`;

/**
 * 从模型输出中稳健提取 JSON 对象
 * @param {string} raw
 * @returns {Record<string, unknown> | null}
 */
export function parseExtractorJson(raw) {
  const cleaned = stripThinking(raw)
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;

  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * 物理隔离的后台提取器：
 * - 维护宿主本地 agent.sqlite 的 open_loops、verbal_habits 与 memory_candidates；
 * - 严格绝不向 xiangchu-mem 写入任何数据。
 */
export class BackgroundExtractor {
  /**
   * @param {import('../core/session-store.mjs').SessionStore} store
   * @param {import('../llm/router.mjs').LlmRouter} llmRouter
   * @param {() => import('../types.mjs').RuntimeConfig} getRuntimeConfig
   * @param {{ logger?: Pick<Console, 'warn'|'info'|'error'> }} [opts]
   */
  constructor(store, llmRouter, getRuntimeConfig, opts = {}) {
    this.store = store;
    this.llmRouter = llmRouter;
    this.getRuntimeConfig = getRuntimeConfig;
    this.logger = opts.logger ?? console;
  }

  /**
   * 扫描指定尾窗消息并更新本地短期动态表与待审候选记忆表
   * @param {import('../types.mjs').MessageRecord[]} messages
   * @param {number} [now]
   * @returns {Promise<{
   *   ok: boolean,
   *   addedOpenLoops: number,
   *   closedOpenLoops: number,
   *   addedVerbalHabits: number,
   *   activeVerbalHabitsCount?: number,
   *   maxVerbalHabits?: number,
   *   rawVerbalHabitsCount?: number,
   *   verbalHabitSkipReason?: string | null,
   *   addedMemoryCandidates: number,
   *   skippedDuplicateCandidates: number
   * }>}
   */
  async extractFromMessages(messages, now = Date.now()) {
    const runtimeForLimits = this.getRuntimeConfig();
    const maxVerbalHabits = Math.max(
      0,
      Math.trunc(Number(runtimeForLimits?.depthInjection?.maxVerbalHabits ?? 2))
    );
    const activeVerbalHabitsBefore =
      typeof this.store.listActiveVerbalHabits === "function"
        ? this.store.listActiveVerbalHabits(now, 100).length
        : 0;
    const stats = {
      ok: false,
      addedOpenLoops: 0,
      closedOpenLoops: 0,
      addedVerbalHabits: 0,
      activeVerbalHabitsCount: activeVerbalHabitsBefore,
      maxVerbalHabits,
      rawVerbalHabitsCount: 0,
      verbalHabitSkipReason: /** @type {string | null} */ (null),
      addedMemoryCandidates: 0,
      skippedDuplicateCandidates: 0,
    };

    const emitSummaryLog = () => {
      const line = formatStructuredLog("extractor/result", {
        ok: stats.ok,
        addedOpenLoops: stats.addedOpenLoops,
        closedOpenLoops: stats.closedOpenLoops,
        addedVerbalHabits: stats.addedVerbalHabits,
        activeVerbalHabitsCount: stats.activeVerbalHabitsCount,
        maxVerbalHabits: stats.maxVerbalHabits,
        rawVerbalHabitsCount: stats.rawVerbalHabitsCount,
        ...(stats.verbalHabitSkipReason
          ? { verbalHabitSkipReason: stats.verbalHabitSkipReason }
          : {}),
        addedMemoryCandidates: stats.addedMemoryCandidates,
        skippedDuplicateCandidates: stats.skippedDuplicateCandidates,
      });
      if (typeof this.logger?.info === "function") {
        this.logger.info(line);
      }
    };

    if (!messages || messages.length === 0) {
      stats.ok = true;
      stats.verbalHabitSkipReason = "empty_messages";
      emitSummaryLog();
      return stats;
    }

    const runtime = runtimeForLimits;
    const activeLoops = this.store.listActiveOpenLoops(now, 10);

    const transcript = messages
      .map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`)
      .join("\n");

    const loopContext =
      activeLoops.length > 0
        ? activeLoops.map((l) => `- [${l.id}] ${l.summary}`).join("\n")
        : "（当前无活跃待办）";

    /** @type {import('../types.mjs').PromptMessage[]} */
    const prompt = [
      { role: "system", content: EXTRACTOR_SYSTEM_PROMPT },
      {
        role: "user",
        content: `当前活跃 open_loops：\n${loopContext}\n\n近期对话原文：\n${transcript}`,
      },
    ];

    try {
      const res = await this.llmRouter.complete("worker", prompt, {
        temperature: runtime.models.worker?.temperature ?? 0.2,
        responseFormatJson: true,
      });

      const parsed = parseExtractorJson(res.content);
      if (!parsed) {
        stats.verbalHabitSkipReason = "parse_failed";
        emitSummaryLog();
        return stats;
      }

      const openLoopTtlDays = runtime.depthInjection.openLoopTtlDays ?? 5;
      const habitTtlDays = runtime.depthInjection.verbalHabitTtlDays ?? 14;

      if (Array.isArray(parsed.close_open_loop_ids)) {
        for (const id of parsed.close_open_loop_ids) {
          if (typeof id === "string" && id.trim()) {
            if (this.store.closeOpenLoop(id.trim(), "semantic_resolved")) {
              stats.closedOpenLoops += 1;
            }
          }
        }
      }

      if (Array.isArray(parsed.open_loops)) {
        for (const summary of parsed.open_loops) {
          if (typeof summary === "string" && summary.trim()) {
            const added = this.store.addOpenLoop(summary.trim(), now, openLoopTtlDays);
            if (added.inserted) stats.addedOpenLoops += 1;
          }
        }
      }

      const rawHabits = Array.isArray(parsed.verbal_habits)
        ? parsed.verbal_habits.filter((h) => typeof h === "string" && h.trim())
        : [];
      stats.rawVerbalHabitsCount = rawHabits.length;
      if (rawHabits.length === 0) {
        stats.verbalHabitSkipReason =
          activeVerbalHabitsBefore >= maxVerbalHabits && maxVerbalHabits > 0
            ? "empty_result_and_slot_full"
            : "empty_result";
      } else {
        let skippedDup = 0;
        let skippedSlotFull = 0;
        let currentActiveCount = activeVerbalHabitsBefore;
        for (const habit of rawHabits) {
          if (maxVerbalHabits > 0 && currentActiveCount >= maxVerbalHabits) {
            skippedSlotFull += 1;
            continue;
          }
          const added = this.store.addVerbalHabit(String(habit).trim(), now, habitTtlDays);
          if (added.inserted) {
            stats.addedVerbalHabits += 1;
            currentActiveCount += 1;
          } else {
            skippedDup += 1;
          }
        }
        stats.activeVerbalHabitsCount = currentActiveCount;
        if (stats.addedVerbalHabits === 0) {
          if (skippedSlotFull > 0) {
            stats.verbalHabitSkipReason = "slot_full";
          } else if (skippedDup > 0) {
            stats.verbalHabitSkipReason = "duplicate";
          }
        }
      }

      if (Array.isArray(parsed.memory_candidates)) {
        for (const rawItem of parsed.memory_candidates) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const item = /** @type {Record<string, unknown>} */ (rawItem);
          const kind = String(item.kind || "").trim();
          const summary = String(item.summary || "").trim();
          const sourceQuote = String(item.source_quote || item.sourceQuote || "").trim();
          const reason = String(item.reason || "").trim();
          const dedupKey = String(item.dedup_key || item.dedupKey || "").trim();
          if (!kind || !summary || !sourceQuote || !reason) continue;

          const added = this.store.addMemoryCandidate({
            kind,
            dedupKey: dedupKey || summary,
            summary,
            sourceQuote,
            reason,
            createdAt: now,
          });
          if (added.inserted) {
            stats.addedMemoryCandidates += 1;
          } else {
            stats.skippedDuplicateCandidates += 1;
          }
        }
      }

      stats.ok = true;
      emitSummaryLog();
      return stats;
    } catch (err) {
      stats.verbalHabitSkipReason = "worker_error";
      this.logger.warn(
        `[extractor] skipped extraction due to worker error: ${err instanceof Error ? err.message : String(err)}`
      );
      emitSummaryLog();
      return stats;
    }
  }
}
