// @ts-check

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * 评估当前会话是否应在后台空闲检查中进入 pending_seal（绝不空转建新窗）
 * 触发条件：
 * - 条件 2：usage.prompt_tokens >= softPromptTokens (70K) 且已静默 >= idleMinutesAfterSoft (20m)
 * - 条件 3：turn_count >= hardTurnCap (100 轮)
 *
 * @param {import('../types.mjs').SessionRecord} session
 * @param {number} now
 * @param {import('../types.mjs').RolloverConfig} config
 * @returns {{ shouldMarkPendingSeal: boolean, reason: 'none' | 'soft_tokens_idle' | 'hard_turn_cap' }}
 */
export function evaluateIdlePendingSeal(session, now, config) {
  if (session.status !== "active") {
    return { shouldMarkPendingSeal: false, reason: "none" };
  }

  if (session.turn_count >= config.hardTurnCap) {
    return { shouldMarkPendingSeal: true, reason: "hard_turn_cap" };
  }

  const idleMs = Math.max(0, now - session.last_message_at);
  const softIdleThresholdMs = config.idleMinutesAfterSoft * MINUTE_MS;
  if (
    session.last_prompt_tokens >= config.softPromptTokens &&
    idleMs >= softIdleThresholdMs
  ) {
    return { shouldMarkPendingSeal: true, reason: "soft_tokens_idle" };
  }

  return { shouldMarkPendingSeal: false, reason: "none" };
}

/**
 * 评估刚完成一轮对话后，是否应立即标记 pending_seal（等待下一次消息到来才切窗）
 * 注意：
 * - 100 轮硬上限达到后立即标记 pending_seal；
 * - 70K 软水位线需要“后续用户静默满 20 分钟”，因此刚聊完当下不会立刻切窗，
 *   需在空闲满 20 分钟或用户隔 20 分钟再发消息时才切窗。
 *
 * @param {import('../types.mjs').SessionRecord} session
 * @param {import('../types.mjs').RolloverConfig} config
 * @returns {{ shouldMarkPendingSeal: boolean, reason: 'none' | 'hard_turn_cap' }}
 */
export function evaluatePostTurnPendingSeal(session, config) {
  if (session.status !== "active") {
    return { shouldMarkPendingSeal: false, reason: "none" };
  }
  if (session.turn_count >= config.hardTurnCap) {
    return { shouldMarkPendingSeal: true, reason: "hard_turn_cap" };
  }
  return { shouldMarkPendingSeal: false, reason: "none" };
}

/**
 * 在用户新消息到达的瞬间执行“懒切窗”判定：
 * - 条件 A：距上一条消息 >= longGapHours (6 小时)
 * - 条件 B：session.status === 'pending_seal'（此前已满足 70K+20m 或 100 轮）
 * - 条件 C（无定时器兜底）：last_prompt_tokens >= 70K 且距上一条消息 >= 20 分钟
 * - 条件 D（兜底）：turn_count >= 100 轮
 *
 * @param {import('../types.mjs').SessionRecord | null} session
 * @param {number} now
 * @param {import('../types.mjs').RolloverConfig} config
 * @returns {{
 *   shouldRollover: boolean,
 *   reason: 'none' | 'long_gap' | 'pending_seal' | 'soft_tokens_idle' | 'hard_turn_cap',
 *   needsExtraction: boolean
 * }}
 */
export function evaluateInboundRollover(session, now, config) {
  if (!session || session.status === "sealed") {
    return { shouldRollover: false, reason: "none", needsExtraction: false };
  }

  const gapMs = Math.max(0, now - session.last_message_at);
  const longGapMs = config.longGapHours * HOUR_MS;
  const softIdleMs = config.idleMinutesAfterSoft * MINUTE_MS;

  if (gapMs >= longGapMs) {
    return {
      shouldRollover: true,
      reason: "long_gap",
      needsExtraction: session.status !== "pending_seal",
    };
  }

  if (session.status === "pending_seal") {
    return {
      shouldRollover: true,
      reason: "pending_seal",
      needsExtraction: false,
    };
  }

  if (
    session.last_prompt_tokens >= config.softPromptTokens &&
    gapMs >= softIdleMs
  ) {
    return {
      shouldRollover: true,
      reason: "soft_tokens_idle",
      needsExtraction: true,
    };
  }

  if (session.turn_count >= config.hardTurnCap) {
    return {
      shouldRollover: true,
      reason: "hard_turn_cap",
      needsExtraction: true,
    };
  }

  return { shouldRollover: false, reason: "none", needsExtraction: false };
}

/**
 * 懒切窗协调器：封装“空闲标 pending_seal 不建新窗 + 入站瞬间原子切窗继承 8 轮尾窗”
 */
export class RolloverCoordinator {
  /**
   * @param {import('./session-store.mjs').SessionStore} store
   * @param {{
   *   onExtractBeforeSeal?: (session: import('../types.mjs').SessionRecord, messages: import('../types.mjs').MessageRecord[], reason: string) => Promise<void>
   * }} [hooks]
   */
  constructor(store, hooks = {}) {
    this.store = store;
    this.onExtractBeforeSeal = hooks.onExtractBeforeSeal;
  }

  /**
   * 空闲巡检：仅在满足 70K+20m 或 100 轮时触发提取并标记 pending_seal，绝不提前建立新会话
   * @param {string} userId
   * @param {import('../types.mjs').RolloverConfig} config
   * @param {number} [now]
   * @returns {Promise<{ marked: boolean, reason: string, sessionId?: string }>}
   */
  async sweepIdleSession(userId, config, now = Date.now()) {
    const session = this.store.getCurrentSession(userId);
    if (!session) return { marked: false, reason: "no_session" };

    const decision = evaluateIdlePendingSeal(session, now, config);
    if (!decision.shouldMarkPendingSeal) {
      return { marked: false, reason: "none", sessionId: session.session_id };
    }

    if (this.onExtractBeforeSeal) {
      const tail = this.store.getTailTurnMessages(
        session.session_id,
        config.tailTurnsKeep
      );
      await this.onExtractBeforeSeal(session, tail, decision.reason);
    }

    this.store.setSessionStatus(session.session_id, "pending_seal");
    return {
      marked: true,
      reason: decision.reason,
      sessionId: session.session_id,
    };
  }

  /**
   * 轮次结束后评估：达到 100 轮硬上限时立刻提取并标 pending_seal（等下次消息再切窗）
   * @param {import('../types.mjs').SessionRecord} session
   * @param {import('../types.mjs').RolloverConfig} config
   * @returns {Promise<{ marked: boolean, reason: string }>}
   */
  async handlePostTurn(session, config) {
    const decision = evaluatePostTurnPendingSeal(session, config);
    if (!decision.shouldMarkPendingSeal) {
      return { marked: false, reason: "none" };
    }

    if (this.onExtractBeforeSeal) {
      const tail = this.store.getTailTurnMessages(
        session.session_id,
        config.tailTurnsKeep
      );
      await this.onExtractBeforeSeal(session, tail, decision.reason);
    }

    this.store.setSessionStatus(session.session_id, "pending_seal");
    return { marked: true, reason: decision.reason };
  }

  /**
   * 新消息入站时确保拿到活跃会话（无会话则创建；满足懒切窗条件则原子切窗并继承 8 轮尾窗）
   * @param {string} userId
   * @param {import('../types.mjs').RolloverConfig} config
   * @param {number} [now]
   * @returns {Promise<{
   *   session: import('../types.mjs').SessionRecord,
   *   rolledOver: boolean,
   *   reason: string,
   *   previousSessionId?: string,
   *   inheritedCount: number
   * }>}
   */
  async ensureActiveSessionForInbound(userId, config, now = Date.now()) {
    const current = this.store.getCurrentSession(userId);
    if (!current) {
      const created = this.store.createSession(userId, now);
      return {
        session: created,
        rolledOver: false,
        reason: "created_initial",
        inheritedCount: 0,
      };
    }

    const decision = evaluateInboundRollover(current, now, config);
    if (!decision.shouldRollover) {
      return {
        session: current,
        rolledOver: false,
        reason: "none",
        inheritedCount: 0,
      };
    }

    if (decision.needsExtraction && this.onExtractBeforeSeal) {
      const tail = this.store.getTailTurnMessages(
        current.session_id,
        config.tailTurnsKeep
      );
      await this.onExtractBeforeSeal(current, tail, decision.reason);
    }

    const result = this.store.atomicRollover(
      current.session_id,
      userId,
      config.tailTurnsKeep,
      now
    );

    return {
      session: result.newSession,
      rolledOver: true,
      reason: decision.reason,
      previousSessionId: result.oldSessionId,
      inheritedCount: result.inheritedMessages.length,
    };
  }

  /**
   * 手动触发封存与切窗：
   * - inheritTail = true：封存当前会话并继承最近 tailTurnsKeep（默认 8）轮干净尾窗
   * - inheritTail = false：封存当前会话并开启完全空白的新会话（不继承历史尾窗）
   * @param {string} userId
   * @param {import('../types.mjs').RolloverConfig} config
   * @param {{ inheritTail?: boolean, reason?: string }} [opts]
   * @param {number} [now]
   * @returns {Promise<{
   *   session: import('../types.mjs').SessionRecord,
   *   rolledOver: boolean,
   *   reason: string,
   *   previousSessionId?: string,
   *   inheritedCount: number
   * }>}
   */
  async manualRollover(userId, config, opts = {}, now = Date.now()) {
    const inheritTail = opts.inheritTail !== false;
    const reason =
      opts.reason ?? (inheritTail ? "manual_rollover_tail" : "manual_rollover_blank");
    const current = this.store.getCurrentSession(userId);
    if (!current) {
      const created = this.store.createSession(userId, now);
      return {
        session: created,
        rolledOver: false,
        reason: "created_initial",
        inheritedCount: 0,
      };
    }

    if (current.status !== "pending_seal" && this.onExtractBeforeSeal) {
      const tail = this.store.getTailTurnMessages(
        current.session_id,
        config.tailTurnsKeep
      );
      if (tail.length > 0) {
        await this.onExtractBeforeSeal(current, tail, reason);
      }
    }

    const tailTurnsKeep = inheritTail ? config.tailTurnsKeep : 0;
    const result = this.store.atomicRollover(
      current.session_id,
      userId,
      tailTurnsKeep,
      now
    );

    return {
      session: result.newSession,
      rolledOver: true,
      reason,
      previousSessionId: result.oldSessionId,
      inheritedCount: result.inheritedMessages.length,
    };
  }
}
