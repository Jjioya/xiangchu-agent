// @ts-check

import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore } from "../src/core/session-store.mjs";
import {
  RolloverCoordinator,
  evaluateInboundRollover,
  evaluateIdlePendingSeal,
} from "../src/core/rollover.mjs";

const ROLLOVER_CFG = {
  softPromptTokens: 70000,
  idleMinutesAfterSoft: 20,
  hardTurnCap: 100,
  longGapHours: 6,
  tailTurnsKeep: 8,
};

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

/**
 * 写入指定轮数的干净对话（每轮 1 条 user + 1 条 assistant）
 * @param {SessionStore} store
 * @param {string} sessionId
 * @param {number} turns
 * @param {number} baseTs
 */
function seedTurns(store, sessionId, turns, baseTs) {
  for (let i = 1; i <= turns; i++) {
    store.appendMessage(sessionId, "user", `user-turn-${i}`, baseTs + i * 2000);
    store.appendMessage(sessionId, "assistant", `assistant-turn-${i}`, baseTs + i * 2000 + 1000);
  }
}

test("Long gap (>= 6h) triggers lazy rollover on next inbound and inherits exact 8 clean tail turns", async () => {
  const store = new SessionStore(":memory:");
  const extractedReasons = [];
  const coordinator = new RolloverCoordinator(store, {
    onExtractBeforeSeal: async (_session, tail, reason) => {
      extractedReasons.push({ reason, tailCount: tail.length });
    },
  });

  const t0 = 1_700_000_000_000;
  const first = await coordinator.ensureActiveSessionForInbound("user1", ROLLOVER_CFG, t0);
  assert.equal(first.rolledOver, false);

  seedTurns(store, first.session.session_id, 12, t0);
  const lastTs = t0 + 12 * 2000 + 1000;

  // 5h59m later -> NO rollover
  const before6h = await coordinator.ensureActiveSessionForInbound(
    "user1",
    ROLLOVER_CFG,
    lastTs + 6 * HOUR - 1000
  );
  assert.equal(before6h.rolledOver, false);
  assert.equal(before6h.session.session_id, first.session.session_id);

  // 6h later -> triggers rollover!
  const after6h = await coordinator.ensureActiveSessionForInbound(
    "user1",
    ROLLOVER_CFG,
    lastTs + 6 * HOUR
  );
  assert.equal(after6h.rolledOver, true);
  assert.equal(after6h.reason, "long_gap");
  assert.notEqual(after6h.session.session_id, first.session.session_id);
  assert.equal(after6h.inheritedCount, 16); // 8 turns = 16 messages

  // Old session is sealed, new session is active with exact last 8 turns (turns 5..12)
  assert.equal(store.getSessionById(first.session.session_id)?.status, "sealed");
  assert.equal(after6h.session.status, "active");
  assert.equal(after6h.session.turn_count, 0);

  const inherited = store.getSessionMessages(after6h.session.session_id);
  assert.equal(inherited.length, 16);
  assert.equal(inherited[0].content, "user-turn-5");
  assert.equal(inherited[15].content, "assistant-turn-12");
  assert.equal(extractedReasons.length, 1);
  assert.equal(extractedReasons[0].reason, "long_gap");

  store.close();
});

test("70K prompt_tokens + 20m idle marks pending_seal lazily (no idle session creation) and rolls over on next message", async () => {
  const store = new SessionStore(":memory:");
  let extractCalls = 0;
  const coordinator = new RolloverCoordinator(store, {
    onExtractBeforeSeal: async () => {
      extractCalls += 1;
    },
  });

  const t0 = 1_700_100_000_000;
  const init = await coordinator.ensureActiveSessionForInbound("user1", ROLLOVER_CFG, t0);
  seedTurns(store, init.session.session_id, 10, t0);
  const lastTs = t0 + 25_000;
  store.updateSessionMetrics(init.session.session_id, {
    promptTokens: 70000,
    incrementTurn: false,
    now: lastTs,
  });

  // 10 minutes idle -> NOT pending_seal yet, user actively chatting continues in same session
  const idle10 = await coordinator.sweepIdleSession("user1", ROLLOVER_CFG, lastTs + 10 * MIN);
  assert.equal(idle10.marked, false);
  const msgAt10 = await coordinator.ensureActiveSessionForInbound("user1", ROLLOVER_CFG, lastTs + 10 * MIN);
  assert.equal(msgAt10.rolledOver, false);

  // 20 minutes idle -> sweep marks pending_seal and runs extractor, STILL does NOT create a new session!
  const idle20 = await coordinator.sweepIdleSession("user1", ROLLOVER_CFG, lastTs + 20 * MIN);
  assert.equal(idle20.marked, true);
  assert.equal(idle20.reason, "soft_tokens_idle");
  assert.equal(extractCalls, 1);
  assert.equal(store.getSessionById(init.session.session_id)?.status, "pending_seal");
  // Still same current session (no idle spinning)
  assert.equal(store.getCurrentSession("user1")?.session_id, init.session.session_id);

  // Next inbound user message arrives -> atomic rollover happens NOW, without double-extracting
  const nextInbound = await coordinator.ensureActiveSessionForInbound(
    "user1",
    ROLLOVER_CFG,
    lastTs + 25 * MIN
  );
  assert.equal(nextInbound.rolledOver, true);
  assert.equal(nextInbound.reason, "pending_seal");
  assert.equal(extractCalls, 1); // Did NOT re-extract
  assert.equal(nextInbound.inheritedCount, 16);
  assert.equal(store.getSessionById(init.session.session_id)?.status, "sealed");

  store.close();
});

test("100 turns hard cap marks pending_seal post-turn and rolls over immediately on next message even 1s later", async () => {
  const store = new SessionStore(":memory:");
  let extractCalls = 0;
  const coordinator = new RolloverCoordinator(store, {
    onExtractBeforeSeal: async () => {
      extractCalls += 1;
    },
  });

  const t0 = 1_700_200_000_000;
  const init = await coordinator.ensureActiveSessionForInbound("user1", ROLLOVER_CFG, t0);
  seedTurns(store, init.session.session_id, 10, t0);

  // Simulate reaching 100 turns with low prompt_tokens (e.g. 12000)
  for (let i = 0; i < 100; i++) {
    store.updateSessionMetrics(init.session.session_id, {
      promptTokens: 12000,
      incrementTurn: true,
      now: t0 + 30_000 + i * 100,
    });
  }

  const reached = store.getSessionById(init.session.session_id);
  assert.ok(reached);
  assert.equal(reached.turn_count, 100);

  const post = await coordinator.handlePostTurn(reached, ROLLOVER_CFG);
  assert.equal(post.marked, true);
  assert.equal(post.reason, "hard_turn_cap");
  assert.equal(extractCalls, 1);
  assert.equal(store.getSessionById(init.session.session_id)?.status, "pending_seal");

  // 1 second later user sends a message -> immediately rolls over with 8 tail turns
  const next = await coordinator.ensureActiveSessionForInbound(
    "user1",
    ROLLOVER_CFG,
    reached.last_message_at + 1000
  );
  assert.equal(next.rolledOver, true);
  assert.equal(next.reason, "pending_seal");
  assert.equal(next.inheritedCount, 16);
  assert.equal(extractCalls, 1);

  store.close();
});

test("Pure evaluator checks 70K+20m fallback even without prior idle sweep", () => {
  const now = 1_700_300_000_000;
  /** @type {import('../src/types.mjs').SessionRecord} */
  const session = {
    session_id: "s1",
    user_id: "user1",
    status: "active",
    turn_count: 15,
    last_prompt_tokens: 72500,
    last_message_at: now - 21 * MIN,
    created_at: now - 2 * HOUR,
  };

  const idleEval = evaluateIdlePendingSeal(session, now, ROLLOVER_CFG);
  assert.equal(idleEval.shouldMarkPendingSeal, true);
  assert.equal(idleEval.reason, "soft_tokens_idle");

  const inboundEval = evaluateInboundRollover(session, now, ROLLOVER_CFG);
  assert.equal(inboundEval.shouldRollover, true);
  assert.equal(inboundEval.reason, "soft_tokens_idle");
  assert.equal(inboundEval.needsExtraction, true);
});
