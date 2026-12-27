// @ts-check

import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  WakeLoopWorker,
  clampWakeMinutes,
  startWakeLoopScheduler,
} from "../src/worker/wake-loop.mjs";
import { formatDepth2Content } from "../src/core/prompt-slot.mjs";
import { getBeijingDateParts } from "../src/core/clock.mjs";

const RUNTIME_CFG = {
  models: {
    chat: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local",
      apiKey: "mock",
      model: "mock-chat",
    },
    worker: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local",
      apiKey: "mock",
      model: "mock-worker",
    },
  },
  rollover: {
    softPromptTokens: 70000,
    idleMinutesAfterSoft: 20,
    hardTurnCap: 100,
    longGapHours: 6,
    tailTurnsKeep: 8,
  },
  depthInjection: {
    positionFromEnd: 2,
    role: /** @type {'system'} */ ("system"),
    maxMemories: 2,
    maxOpenLoops: 3,
    openLoopTtlDays: 14,
    maxVerbalHabits: 2,
    verbalHabitTtlDays: 14,
  },
  audio: {
    inboundSttEnabled: false,
    unsupportedFallbackText: "",
    outboundTtsEnabled: false,
  },
  wakeLoop: {
    enabled: true,
    minIntervalMinutes: 15,
    maxIntervalMinutes: 180,
    cooldownMinutes: 45,
    dailyProactiveCap: 3,
    quietStartHour: 23,
    quietEndHour: 8,
    quietWakeMinute: 30,
    fragmentTtlDays: 3,
    maxInjectedFragments: 2,
  },
};

test("WakeLoopWorker enforces four hard brakes, wake clamping, and user message state override", async () => {
  const store = new SessionStore(":memory:");
  let llmCalls = 0;
  let nextWorkerJson = JSON.stringify({
    action: "SPEAK",
    activity: "在窗边喝茶",
    next_wake_minutes: 500, // should clamp to 180
    message: "外面好像起风了。",
  });
  /** @type {import('../src/types.mjs').OutboundAction[]} */
  const spoken = [];

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => {
      llmCalls += 1;
      return { content: nextWorkerJson, usage: { prompt_tokens: 100 } };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => RUNTIME_CFG,
    userId: "user1",
    onProactiveSpeak: async (action) => {
      spoken.push(action);
    },
  });

  try {
    // clampWakeMinutes default bounds [15, 240]
    assert.equal(clampWakeMinutes(5), 15);
    assert.equal(clampWakeMinutes(60), 60);
    assert.equal(clampWakeMinutes(500), 240);
    assert.equal(clampWakeMinutes(500, 15, 180), 180);

    // Brake 1: Quiet hours (23:30) defers to next day 08:30 without calling LLM
    const night = new Date("2026-06-10T23:30:00+08:00").getTime();
    const quietRes = await worker.tick(night);
    assert.equal(quietRes.decision, "SKIP_QUIET_HOURS");
    assert.equal(llmCalls, 0);
    const wakeParts = getBeijingDateParts(quietRes.nextWakeAt);
    assert.equal(wakeParts?.day, 11);
    assert.equal(wakeParts?.hour, 8);
    assert.equal(wakeParts?.minute, 30);

    // Brake 2 (v0.3.0): Active chat collision (< activeChatSkipMinutes=10) skips silently and advances next beat
    const day1000 = new Date("2026-06-11T10:00:00+08:00").getTime();
    worker.onUserMessage("user1", day1000);
    const stateAfterUser = store.getWakeState("user1");
    assert.equal(stateAfterUser?.activity, "正在和对方聊天");
    assert.equal(stateAfterUser?.last_proactive_unread, false);

    // Due at 10:05 while last user message was 5m ago (< 10m) -> SKIP_CHAT_COLLISION
    const day1005 = day1000 + 5 * 60_000;
    const collisionRes = await worker.tick(day1005);
    assert.equal(collisionRes.decision, "SKIP_CHAT_COLLISION");
    assert.equal(llmCalls, 0);

    // After collision reschedule window (>= 75m): SPEAK succeeds, clamps next_wake_at to 180m (per RUNTIME_CFG), sets unread lock
    const day1130 = day1005 + 80 * 60_000;
    const speak1 = await worker.tick(day1130);
    assert.equal(speak1.decision, "SPEAK");
    assert.equal(spoken.length, 1);
    assert.equal(speak1.nextWakeAt, day1130 + 180 * 60_000);
    assert.equal(store.getWakeState("user1")?.last_proactive_unread, true);
    assert.equal(store.getWakeState("user1")?.proactive_count_today, 1);

    // Brake 3: before dueAt -> SKIP_NOT_DUE; once dueAt arrives while last_proactive_unread == true -> SKIP_UNREAD_LOCK
    const day1240 = day1130 + 70 * 60_000;
    const notDueRes = await worker.tick(day1240);
    assert.equal(notDueRes.decision, "SKIP_NOT_DUE");
    assert.equal(spoken.length, 1);

    const day1430 = day1130 + 180 * 60_000;
    const unreadRes = await worker.tick(day1430);
    assert.equal(unreadRes.decision, "SKIP_UNREAD_LOCK");
    assert.equal(spoken.length, 1);

    // User replies -> clears unread lock & overrides activity (does not push back schedule)
    worker.onUserMessage("user1", day1430 + 1000);
    assert.equal(store.getWakeState("user1")?.last_proactive_unread, false);
    assert.equal(store.getWakeState("user1")?.activity, "正在和对方聊天");

    // 2nd and 3rd proactive messages on same day (after unread_skip's +60m deferral)
    const day1535 = day1430 + 65 * 60_000;
    assert.equal((await worker.tick(day1535)).decision, "SPEAK");
    worker.onUserMessage("user1", day1535 + 1000);
    const day1840 = day1535 + 185 * 60_000;
    assert.equal((await worker.tick(day1840)).decision, "SPEAK");
    worker.onUserMessage("user1", day1840 + 1000);

    // Brake 4: Daily cap (3/3) blocks 4th proactive message on same day
    const day2145 = day1840 + 185 * 60_000;
    const capRes = await worker.tick(day2145);
    assert.equal(capRes.decision, "SKIP_DAILY_CAP");
    assert.equal(spoken.length, 3);

    // Next day auto-resets daily cap
    const nextDay1000 = new Date("2026-06-12T10:00:00+08:00").getTime();
    const nextDaySpeak = await worker.tick(nextDay1000);
    assert.equal(nextDaySpeak.decision, "SPEAK");
    assert.equal(store.getWakeState("user1")?.proactive_count_today, 1);
  } finally {
    store.close();
  }
});

test("WakeLoopWorker isolates LEAVE_NOTE / SILENT from sessions and expires fragments after 3 days", async () => {
  const store = new SessionStore(":memory:");
  const session = store.createSession("user1");

  let nextJson = JSON.stringify({
    action: "LEAVE_NOTE",
    activity: "翻旧相册",
    next_wake_minutes: 5, // clamps to 15
    note: "刚看到去年去海边拍的晚霞",
  });

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => ({
      content: nextJson,
      usage: { prompt_tokens: 80 },
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => RUNTIME_CFG,
    userId: "user1",
  });

  try {
    const t0 = new Date("2026-06-15T14:00:00+08:00").getTime();
    const noteRes = await worker.tick(t0);
    assert.equal(noteRes.decision, "LEAVE_NOTE");
    assert.equal(noteRes.output, "[SILENT]");
    assert.equal(noteRes.nextWakeAt, t0 + 15 * 60_000);
    assert.ok(noteRes.fragmentId);

    // Zero pollution in main session messages
    assert.equal(store.getSessionMessages(session.session_id).length, 0);

    // Active fragment can be injected into Depth-2
    const active = store.listActiveFragments(t0 + 1000, 2);
    assert.equal(active.length, 1);
    const d2 = formatDepth2Content(
      { fragments: active.map((f) => f.content) },
      RUNTIME_CFG.depthInjection
    );
    assert.match(String(d2.content), /去年去海边拍的晚霞/);

    // After 3 days + 1s, fragment auto-expires and is purged
    const after3Days = t0 + 3 * 24 * 60 * 60 * 1000 + 1000;
    assert.equal(store.listActiveFragments(after3Days, 2).length, 0);
  } finally {
    store.close();
  }
});

test("WakeLoopWorker guards quota & unread lock when onProactiveSpeak is missing or fails, reads config limits, and keeps userId consistent", async () => {
  const store = new SessionStore(":memory:");
  const now = new Date("2026-06-16T11:00:00+08:00").getTime();

  // Seed 3 open loops and 3 fragments to verify config-driven limits (maxOpenLoops=1, maxInjectedFragments=1)
  store.addOpenLoop("约定一", now - 3000, 14);
  store.addOpenLoop("约定二", now - 2000, 14);
  store.addOpenLoop("约定三", now - 1000, 14);
  store.addFragment("碎片一", now - 3000, 3);
  store.addFragment("碎片二", now - 2000, 3);
  store.addFragment("碎片三", now - 1000, 3);

  const customCfg = {
    ...RUNTIME_CFG,
    wakeLoop: {
      ...RUNTIME_CFG.wakeLoop,
      maxOpenLoops: 1,
      maxInjectedFragments: 1,
    },
  };

  /** @type {string[]} */
  const capturedPrompts = [];
  const llmRouter = new LlmRouter(() => customCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(String(messages[1].content));
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "晒太阳",
          next_wake_minutes: 60,
          message: "中午好呀",
        }),
        usage: { prompt_tokens: 50 },
      };
    },
  });

  try {
    // 1. Missing onProactiveSpeak: must NOT deduct quota or set last_proactive_unread
    const noCallbackWorker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => customCfg,
      userId: "user1",
      logger: { info() {}, warn() {}, error() {} },
    });

    const res1 = await noCallbackWorker.tick(now);
    assert.equal(res1.decision, "SILENT");
    assert.equal(res1.output, "[SILENT]");
    const st1 = store.getWakeState("user1");
    assert.equal(st1?.proactive_count_today, 0);
    assert.equal(st1?.last_proactive_unread, false);

    // Config-driven limits verified (only 1 openLoop & 1 fragment injected in user prompt)
    assert.match(capturedPrompts[0], /约定三/);
    assert.doesNotMatch(capturedPrompts[0], /约定一/);
    assert.match(capturedPrompts[0], /碎片三/);
    assert.doesNotMatch(capturedPrompts[0], /碎片一/);

    // 2. Respects next_wake_at (SKIP_NOT_DUE before next_wake_at)
    const beforeDue = await noCallbackWorker.tick(now + 10 * 60_000);
    assert.equal(beforeDue.decision, "SKIP_NOT_DUE");
    assert.equal(capturedPrompts.length, 1);

    // 3. Failing onProactiveSpeak (throws or returns false): must NOT deduct quota or lock unread
    const throwingWorker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => customCfg,
      userId: "user1",
      onProactiveSpeak: async () => {
        throw new Error("channel offline");
      },
      logger: { info() {}, warn() {}, error() {} },
    });

    const res2 = await throwingWorker.tick(now + 65 * 60_000);
    assert.equal(res2.decision, "SILENT");
    assert.equal(store.getWakeState("user1")?.proactive_count_today, 0);
    assert.equal(store.getWakeState("user1")?.last_proactive_unread, false);

    const falseWorker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => customCfg,
      userId: "user1",
      onProactiveSpeak: async () => false,
      logger: { info() {}, warn() {}, error() {} },
    });
    const res3 = await falseWorker.tick(now + 130 * 60_000);
    assert.equal(res3.decision, "SILENT");
    assert.equal(store.getWakeState("user1")?.proactive_count_today, 0);
    assert.equal(store.getWakeState("user1")?.last_proactive_unread, false);

    // 4. onUserMessage(otherUserId) keeps read/write userId strictly consistent
    noCallbackWorker.onUserMessage("other_user", now + 1000);
    assert.equal(store.getWakeState("other_user")?.user_id, "other_user");
    assert.equal(store.getWakeState("other_user")?.activity, "正在和对方聊天");
    assert.equal(store.getWakeState("user1")?.activity, "晒太阳");
  } finally {
    store.close();
  }
});

test("startWakeLoopScheduler respects wakeLoop.enabled, polls tick(), and clears interval on stop()", async () => {
  const store = new SessionStore(":memory:");
  let tickCalls = 0;
  const fakeWorker = /** @type {any} */ ({
    async tick() {
      tickCalls += 1;
      return { decision: "SILENT", output: "[SILENT]", nextWakeAt: 0, activity: "" };
    },
  });

  try {
    // Disabled -> timer is null, never ticks
    const disabledCfg = {
      ...RUNTIME_CFG,
      wakeLoop: { ...RUNTIME_CFG.wakeLoop, enabled: false },
    };
    const disabledSched = startWakeLoopScheduler({
      wakeLoop: fakeWorker,
      getRuntimeConfig: () => disabledCfg,
      pollIntervalMs: 100,
    });
    assert.equal(disabledSched.timer, null);
    disabledSched.stop();

    // Enabled -> ticks on interval and stops cleanly
    const enabledSched = startWakeLoopScheduler({
      wakeLoop: fakeWorker,
      getRuntimeConfig: () => RUNTIME_CFG,
      pollIntervalMs: 100,
    });
    assert.ok(enabledSched.timer);
    await new Promise((r) => setTimeout(r, 260));
    enabledSched.stop();
    const countAfterStop = tickCalls;
    assert.ok(countAfterStop >= 1);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(tickCalls, countAfterStop);
  } finally {
    store.close();
  }
});
