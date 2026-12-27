// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
  resolveCooldownRange,
  sampleCooldownMinutes,
  resolveWakeTemperature,
  DEFAULT_WAKE_LOOP_TEMPERATURE,
  DEFAULT_COOLDOWN_MIN_MINUTES,
  DEFAULT_COOLDOWN_MAX_MINUTES,
  DEFAULT_MAX_PROACTIVE_PER_DAY,
} from "../src/worker/wake-loop.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MINUTE_MS = 60 * 1000;

/**
 * @param {Record<string, unknown>} [wakeLoopOverrides]
 */
function makeRuntimeConfig(wakeLoopOverrides = {}) {
  return {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "chat-test",
        temperature: 0.7,
        stripHistoryThinking: true,
      },
      worker: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "worker-test",
        temperature: 0.3,
      },
    },
    session: { unifiedConversation: true },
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
      unsupportedFallbackText: "语音暂不可用",
      outboundTtsEnabled: false,
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinMinutes: 25,
      cooldownMaxMinutes: 45,
      temperature: 0.7,
      quietHoursRespectSelfSchedule: true,
      importantYieldWindowMinutes: 15,
      importantBypassLimits: true,
      importantCollisionTimeoutMs: 45000,
      maxProactivePerDay: 10,
      dailyProactiveCap: 10,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      watchdogGraceMinutes: 10,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
      ...wakeLoopOverrides,
    },
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("v0.2.29 (1): [25, 45] dynamic cooldown sampling persists across ticks without jitter, maxProactivePerDay=10, legacy fallback & clamping", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.wakeLoop.activeChatSkipMinutes, 10);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMinMinutes, 45);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMaxMinutes, 75);
  assert.equal(exampleCfg.wakeLoop.maxProactivePerDay, 10);
  assert.equal(exampleCfg.wakeLoop.dailyProactiveCap, 10);
  assert.equal(exampleCfg.wakeLoop.temperature, 0.7);
  assert.equal(validateRuntimeConfig(exampleCfg).ok, true);

  // Range resolution compatibility helpers, legacy fallback, min > max swap, out-of-bounds clamp
  assert.deepEqual(resolveCooldownRange({}), {
    min: DEFAULT_COOLDOWN_MIN_MINUTES,
    max: DEFAULT_COOLDOWN_MAX_MINUTES,
  });
  assert.deepEqual(resolveCooldownRange({ cooldownMinutes: 30 }), { min: 30, max: 30 });
  assert.deepEqual(resolveCooldownRange({ cooldownMinMinutes: 50, cooldownMaxMinutes: 20 }), {
    min: 20,
    max: 50,
  });
  assert.deepEqual(resolveCooldownRange({ cooldownMinMinutes: -10, cooldownMaxMinutes: 999 }), {
    min: 0,
    max: 120,
  });

  // Sampling distribution stays within [25, 45] integers
  const cfg = makeRuntimeConfig();
  for (let i = 0; i < 50; i += 1) {
    const val = sampleCooldownMinutes(cfg.wakeLoop);
    assert.ok(Number.isInteger(val) && val >= 25 && val <= 45, `sampled ${val} out of [25, 45]`);
  }

  // v0.3.0: active-chat collision pushes autoNextWakeAt forward by [45, 75]m once (no per-minute skip spam)
  const tmpDir = makeTempDir("xc-v0229-cool-");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  let randCallCount = 0;
  // Return 0.5 -> 45 + floor(0.5 * 31) = 60 minutes on collision reschedule
  const randSeq = [0.5, 0.0, 0.99, 0.1];
  const randomFn = () => {
    const v = randSeq[Math.min(randCallCount, randSeq.length - 1)];
    randCallCount += 1;
    return v;
  };
  try {
    const llmRouter = new LlmRouter(() => cfg, {
      mockResponder: async () => ({
        content: JSON.stringify({ action: "SILENT", activity: "看书", next_wake_minutes: 60 }),
      }),
    });
    const worker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => cfg,
      userId: "u-cool",
      ledgerPath,
      randomFn,
    });

    const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime();
    worker.onUserMessage("u-cool", t0, { userText: "早呀" });
    assert.equal(randCallCount, 0, "onUserMessage must NOT roll cooldown or touch timer");

    // Auto tick at +1m (< 10m activeChatSkipMinutes) -> single SKIP_CHAT_COLLISION pushing nextWakeAt +60m
    const res1 = await worker.tick(t0 + MINUTE_MS);
    assert.equal(res1.decision, "SKIP_CHAT_COLLISION");
    assert.equal(res1.nextWakeAt, t0 + 61 * MINUTE_MS);
    assert.equal(randCallCount, 1);

    // Subsequent polling ticks before +61m are quiet SKIP_NOT_DUE (no re-roll, no spam)
    for (let m = 2; m <= 5; m += 1) {
      const res = await worker.tick(t0 + m * MINUTE_MS);
      assert.equal(res.decision, "SKIP_NOT_DUE");
      assert.equal(res.nextWakeAt, t0 + 61 * MINUTE_MS);
    }
    assert.equal(randCallCount, 1, "must NOT re-roll on polling ticks");

    // Default daily cap is 10 when omitted from config
    assert.equal(DEFAULT_MAX_PROACTIVE_PER_DAY, 10);
    const cfgNoCap = makeRuntimeConfig({
      maxProactivePerDay: undefined,
      dailyProactiveCap: undefined,
      cooldownMinutes: 0,
      cooldownMinMinutes: undefined,
      cooldownMaxMinutes: undefined,
    });
    const workerCap = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => cfgNoCap,
      userId: "u-cap",
    });
    store.upsertWakeState({
      user_id: "u-cap",
      activity: "泡茶",
      last_wake_at: t0 - 60 * MINUTE_MS,
      next_wake_at: t0 - MINUTE_MS,
      last_msg_at: t0 - 60 * MINUTE_MS,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-20",
      proactive_count_today: 10,
      last_proactive_unread: false,
      updated_at: t0 - MINUTE_MS,
    });
    const capRes = await workerCap.tick(t0);
    assert.equal(capRes.decision, "SKIP_DAILY_CAP");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.29 (2): onUserMessage() never shortens a future 60m auto schedule, defers when expired/near, and never touches customWake", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig();
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify({ action: "SILENT", activity: "整理书桌", next_wake_minutes: 60 }),
    }),
  });
  // Deterministic 30m cooldown (25 + floor(0.25 * 21) = 30)
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-defer",
    randomFn: () => 0.25,
  });

  try {
    const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime();
    // Auto wake schedules 60m later -> 11:00
    const w1 = await worker.tick(t0);
    assert.equal(w1.decision, "SILENT");
    assert.equal(w1.nextWakeAt, t0 + 60 * MINUTE_MS);

    // 10m later (10:10), user sends a message. 10:10 + 30m = 10:40 < 11:00 -> MUST keep 11:00!
    const t10 = t0 + 10 * MINUTE_MS;
    const st1 = worker.onUserMessage("u-defer", t10, { userText: "在干嘛呀" });
    assert.equal(st1.next_wake_at, t0 + 60 * MINUTE_MS, "must NOT shorten future 60m schedule to 30m");

    // 45m later (10:45), v0.3.0 onUserMessage NEVER modifies or defers auto schedule -> still 11:00!
    const t45 = t0 + 45 * MINUTE_MS;
    const st2 = worker.onUserMessage("u-defer", t45, { userText: "刚忙完" });
    assert.equal(st2.next_wake_at, t0 + 60 * MINUTE_MS, "v0.3.0 onUserMessage must NEVER modify auto schedule");

    // Expired auto schedule -> onUserMessage still does NOT touch next_wake_at
    const tExpired = t45 + 90 * MINUTE_MS;
    const st3 = worker.onUserMessage("u-defer", tExpired, { userText: "又来找你啦" });
    assert.equal(st3.next_wake_at, t0 + 60 * MINUTE_MS);

    // customWake (important) is NEVER deferred, overwritten, or cleared by onUserMessage or triggerSleepLock
    const sched = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 10, priority: "important", note: "提醒吃药" },
      { now: tExpired, userId: "u-defer" }
    );
    assert.equal(sched.ok, true);
    const targetCustomAt = sched.effectiveScheduledAt;

    worker.onUserMessage("u-defer", tExpired + 2 * MINUTE_MS, { userText: "好的收到" });
    const afterMsg = worker.getWakeStatus(tExpired + 2 * MINUTE_MS, "u-defer");
    assert.equal(afterMsg.queuedWakeCount, 1);
    assert.equal(afterMsg.customWake?.scheduledAt, targetCustomAt);
    assert.equal(afterMsg.customWake?.priority, "important");
    assert.equal(afterMsg.nextWakeAt, targetCustomAt);

    worker.triggerSleepLock("u-defer", tExpired + 3 * MINUTE_MS);
    const afterSleep = worker.getWakeStatus(tExpired + 3 * MINUTE_MS, "u-defer");
    assert.equal(afterSleep.queuedWakeCount, 1);
    assert.equal(afterSleep.customWake?.scheduledAt, targetCustomAt);
    assert.equal(afterSleep.nextWakeAt, targetCustomAt);
  } finally {
    store.close();
  }
});

test("v0.2.29 (3): auto prompt is completely neutral/equal, removes mechanical framing, temperature defaults to 0.7 and is configurable", async () => {
  const now = new Date(2026, 11, 20, 14, 0, 0).getTime();
  const msgs = buildWakePromptContext({
    now,
    wakeSource: "auto",
    presenceActivity: "泡一壶乌龙茶",
    proactiveRemainingToday: 8,
  });
  const sys = String(msgs[0].content);
  const userText = String(msgs[1].content);

  // Must remove all biased/nudging phrases and mechanical decision-maker label
  for (const text of [sys, userText]) {
    assert.equal(text.includes("（优先）"), false);
    assert.equal(text.includes("不需要你额外收着"), false);
    assert.equal(text.includes("不要因为觉得“这事不大、以后再说也行”就改成留白"), false);
    assert.equal(text.includes("不要拿 LEAVE_NOTE 当默认避风港"), false);
    assert.equal(text.includes("脑子里确实没有任何具体想说的东西时才选静默"), false);
    assert.equal(text.includes("无状态自唤醒决策器"), false);
  }

  // Must contain all 3 options & natural expression constraints
  assert.ok(userText.includes('"SILENT"：'));
  assert.ok(userText.includes('"LEAVE_NOTE"：'));
  assert.ok(userText.includes('"SPEAK"：'));
  assert.ok(userText.includes("在忙吗"));
  assert.ok(userText.includes("调度器"));
  assert.ok(userText.includes("activity 写自己接下来具体在做的事"));

  // self branch keeps natural self-wake context + note
  const selfMsgs = buildWakePromptContext({
    now,
    wakeSource: "self",
    selfWakeNote: "提醒喝水",
    proactiveRemainingToday: 8,
  });
  assert.ok(String(selfMsgs[1].content).includes("按自己先前记下的时间醒来了"));
  assert.ok(String(selfMsgs[1].content).includes("提醒喝水"));

  // temperature defaults to 0.7 and is configurable / hot-reloadable
  assert.equal(DEFAULT_WAKE_LOOP_TEMPERATURE, 0.7);
  assert.equal(resolveWakeTemperature(undefined), 0.7);
  assert.equal(resolveWakeTemperature(0.85), 0.85);
});

test("v0.2.29 (4): strict single slot (0/1), normal hard-blocked over important, important bypasses cooldown/unread/dailyCap, auto yields within 15m (yield_important)", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({
    cooldownMinMinutes: 30,
    cooldownMaxMinutes: 30,
    maxProactivePerDay: 2,
    dailyProactiveCap: 2,
    importantYieldWindowMinutes: 15,
    importantBypassLimits: true,
  });
  const spoken = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SPEAK",
        activity: "看表提醒",
        next_wake_minutes: 60,
        message: "到点了，记得吃药呀。",
      }),
    }),
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-imp",
    onProactiveSpeak: async (act) => {
      spoken.push(act.text);
      return true;
    },
  });

  try {
    const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime();

    // Set important wake at 10:30
    const s1 = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 30, priority: "important", note: "提醒吃药" },
      { now: t0, userId: "u-imp" }
    );
    assert.equal(s1.ok, true);
    assert.equal(s1.queuedWakeCount, 1);

    // normal cannot overwrite important (even with replaceImportant: true)
    const sNormal = worker.handleSelfSchedule(
      {
        action: "set",
        minutesFromNow: 10,
        priority: "normal",
        replaceImportant: true,
        note: "随便聊聊",
      },
      { now: t0 + MINUTE_MS, userId: "u-imp" }
    );
    assert.equal(sNormal.ok, false);
    assert.equal(sNormal.blockedByPriority, true);
    assert.equal(sNormal.queuedWakeCount, 1);
    assert.equal(sNormal.note, "提醒吃药");
    assert.equal(sNormal.scheduledAt, t0 + 30 * MINUTE_MS);

    // important without replaceImportant: true is also rejected
    const sImpNoFlag = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 20, priority: "important", note: "另一件急事" },
      { now: t0 + 2 * MINUTE_MS, userId: "u-imp" }
    );
    assert.equal(sImpNoFlag.ok, false);
    assert.equal(sImpNoFlag.blockedByPriority, true);
    assert.equal(sImpNoFlag.queuedWakeCount, 1);

    // Auto within 15m before important (10:20, 10m before 10:30) -> yields with yield_important
    const yieldRes = await worker.tick(t0 + 20 * MINUTE_MS);
    assert.equal(yieldRes.decision, "SKIP_YIELD_IMPORTANT");
    const statusYield = worker.getWakeStatus(t0 + 20 * MINUTE_MS, "u-imp");
    assert.equal(statusYield.lastWakeOutcome, "yield_important");
    assert.equal(statusYield.queuedWakeCount, 1);
    assert.equal(statusYield.customWake?.scheduledAt, t0 + 30 * MINUTE_MS);

    // Put all 3 brakes active: recent user message (in cooldown), unread lock=true, dailyCap reached (2/2)
    store.upsertWakeState({
      user_id: "u-imp",
      activity: "聊天",
      last_wake_at: t0,
      next_wake_at: t0 + 30 * MINUTE_MS,
      last_msg_at: t0 + 28 * MINUTE_MS, // only 2m ago (< 30m cooldown)
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-20",
      proactive_count_today: 2, // at daily cap
      last_proactive_unread: true, // unread lock active
      updated_at: t0 + 28 * MINUTE_MS,
    });

    // At 10:30, important fires and bypasses cooldown, unread lock, and dailyCap!
    const fireRes = await worker.tick(t0 + 30 * MINUTE_MS);
    assert.equal(fireRes.decision, "SPEAK");
    assert.equal(spoken.length, 1);
    assert.equal(worker.getWakeStatus(t0 + 30 * MINUTE_MS, "u-imp").queuedWakeCount, 0);
  } finally {
    store.close();
  }
});

test("v0.2.29 (5): Collision Scenario A (pendingFire persisted during chat -> zero-cooldown flush & restart recovery) and Scenario B (inbound waits for in-flight important)", async () => {
  const tmpDir = makeTempDir("xc-v0229-arb-");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({ cooldownMinMinutes: 30, cooldownMaxMinutes: 30 });
  const t0 = new Date(2026, 11, 20, 11, 0, 0).getTime();

  try {
    // --- Scenario A: chat turn in flight when important is due -> pendingFire persisted -> immediate zero-cooldown flush on endChatTurn ---
    const timeline = [];
    const llmRouterA = new LlmRouter(() => cfg, {
      mockResponder: async () => {
        timeline.push("important_llm");
        return {
          content: JSON.stringify({
            action: "SPEAK",
            activity: "准点提醒",
            next_wake_minutes: 60,
            message: "刚才等你聊完，现在提醒你喝水。",
          }),
        };
      },
    });
    const workerA = new WakeLoopWorker({
      store,
      llmRouter: llmRouterA,
      getRuntimeConfig: () => cfg,
      userId: "u-arb",
      ledgerPath,
      nowFn: () => t0 + 10 * MINUTE_MS,
      onProactiveSpeak: async () => {
        timeline.push("important_delivered");
        return true;
      },
    });

    workerA.handleSelfSchedule(
      { action: "set", minutesFromNow: 10, priority: "important", note: "提醒喝水" },
      { now: t0, userId: "u-arb" }
    );

    // Chat turn starts at 11:09
    workerA.beginChatTurn("u-arb");
    workerA.onUserMessage("u-arb", t0 + 9 * MINUTE_MS, { userText: "聊个天" });

    // At 11:10, important is due while chat turn is still active -> deferred with pendingFire=true on disk!
    const deferRes = await workerA.tick(t0 + 10 * MINUTE_MS);
    assert.equal(deferRes.decision, "DEFERRED_PENDING_FIRE");
    assert.equal(deferRes.pendingFire, true);
    assert.equal(timeline.length, 0);

    const diskLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    assert.equal(diskLedger.users["u-arb"].customWake.pendingFire, true);
    assert.equal(diskLedger.users["u-arb"].customWake.note, "提醒喝水");

    // Restart recovery test: a brand-new Worker instance loading the same ledgerPath immediately fires pendingFire!
    const restartedTimeline = [];
    const workerRestarted = new WakeLoopWorker({
      store,
      llmRouter: llmRouterA,
      getRuntimeConfig: () => cfg,
      userId: "u-arb",
      ledgerPath,
      onProactiveSpeak: async () => {
        restartedTimeline.push("restarted_delivered");
        return true;
      },
    });
    const recoveredRes = await workerRestarted.tick(t0 + 10 * MINUTE_MS + 5000);
    assert.equal(recoveredRes.decision, "SPEAK");
    assert.deepEqual(restartedTimeline, ["restarted_delivered"]);
    assert.equal(workerRestarted.getWakeStatus(t0 + 11 * MINUTE_MS, "u-arb").queuedWakeCount, 0);

    // Now test live endChatTurn automatic zero-cooldown flush (using a fresh worker instance cleanly)
    const liveTimeline = [];
    const workerLive = new WakeLoopWorker({
      store,
      llmRouter: llmRouterA,
      getRuntimeConfig: () => cfg,
      userId: "u-arb",
      ledgerPath,
      nowFn: () => t0 + 35 * MINUTE_MS + 1000,
      onProactiveSpeak: async () => {
        liveTimeline.push("important_delivered");
        return true;
      },
    });
    const tLive = t0 + 30 * MINUTE_MS;
    workerLive.handleSelfSchedule(
      { action: "set", minutesFromNow: 5, priority: "important", note: "准点开会" },
      { now: tLive, userId: "u-arb" }
    );
    workerLive.beginChatTurn("u-arb");
    workerLive.onUserMessage("u-arb", tLive + 4 * MINUTE_MS, { userText: "正在聊" });
    const defer2 = await workerLive.tick(tLive + 5 * MINUTE_MS);
    assert.equal(defer2.decision, "DEFERRED_PENDING_FIRE");

    // End chat turn -> immediately flushes pendingFire with zero cooldown!
    const flushPromise = workerLive.endChatTurn("u-arb", { now: tLive + 5 * MINUTE_MS + 1000 });
    assert.ok(flushPromise, "expected endChatTurn to trigger pendingFire flush");
    await flushPromise;
    assert.ok(liveTimeline.includes("important_delivered"));
    assert.equal(workerLive.getWakeStatus(tLive + 6 * MINUTE_MS, "u-arb").queuedWakeCount, 0);

    // --- Scenario B: important in flight when inbound user message arrives -> inbound waits until important finishes ---
    const cfgB = makeRuntimeConfig({
      modelProfile: "worker",
      cooldownMinMinutes: 30,
      cooldownMaxMinutes: 30,
    });
    const orderB = [];
    /** @type {() => void} */
    let releaseImportantLlm = () => {};
    const importantLlmGate = new Promise((resolve) => {
      releaseImportantLlm = () => resolve(undefined);
    });
    /** @type {() => void} */
    let markImportantEntered = () => {};
    const importantEntered = new Promise((resolve) => {
      markImportantEntered = () => resolve(undefined);
    });

    const llmRouterB = new LlmRouter(() => cfgB, {
      mockResponder: async (role) => {
        if (role === "worker") {
          orderB.push("important_start");
          markImportantEntered();
          await importantLlmGate;
          return {
            content: JSON.stringify({
              action: "SPEAK",
              activity: "发送重要提醒",
              next_wake_minutes: 60,
              message: "重要提醒先发给你！",
            }),
          };
        }
        orderB.push("chat_llm");
        return { content: "好的，刚看到你的消息啦" };
      },
    });
    const workerB = new WakeLoopWorker({
      store,
      llmRouter: llmRouterB,
      getRuntimeConfig: () => cfgB,
      userId: "u-scen-b",
      onProactiveSpeak: async () => {
        orderB.push("important_sent");
        return true;
      },
    });
    const rollover = new RolloverCoordinator(store);
    const engine = new ChatEngine({
      staticConfig: {
        agentId: "assistant",
        userId: "u-scen-b",
        storage: { dbPath: ":memory:", runtimeConfigPath: "" },
        persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
        channels: {
          feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
          webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
        },
        ecosystem: {
          memory: { mode: "read_only", socketPath: "", tokenFile: "", owner: "u", namespace: "n", persona: "p" },
        },
      },
      getRuntimeConfig: () => cfgB,
      staticPrefixMessages: [{ role: "system", content: "你是助手" }],
      store,
      rollover,
      memoryClient: /** @type {any} */ ({
        recallAutoWithStatus: async () => ({ ok: true, configured: false, items: [], records: [] }),
      }),
      llmRouter: llmRouterB,
      wakeLoop: workerB,
      nowFn: () => t0 + 100 * MINUTE_MS,
    });

    const tB = t0 + 90 * MINUTE_MS;
    workerB.handleSelfSchedule(
      { action: "set", minutesFromNow: 10, priority: "important", note: "重要通知" },
      { now: tB, userId: "u-scen-b" }
    );

    // Start important wake execution
    const importantTickPromise = workerB.tick(tB + 10 * MINUTE_MS);
    await importantEntered;

    // Inbound message arrives while important is still in flight
    const chatPromise = engine.handleInbound(
      {
        eventId: "ev_scen_b_1",
        channel: "webchat",
        channelChatId: "web-1",
        userId: "u-scen-b",
        text: "哈喽",
        timestamp: tB + 10 * MINUTE_MS + 500,
      },
      {
        send: async () => {
          orderB.push("chat_sent");
        },
      }
    );

    // Give event loop a tick: chat must still be waiting for important
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(orderB, ["important_start"]);

    // Release important -> important completes and delivers BEFORE chat_llm starts
    releaseImportantLlm();
    await Promise.all([importantTickPromise, chatPromise]);
    assert.deepEqual(orderB, ["important_start", "important_sent", "chat_llm", "chat_sent"]);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.29 (6): 40 consecutive unread_skip events fold in-place without evicting prior spoken/silent events, throttle logs, and still wake on important or user message", async () => {
  const tmpDir = makeTempDir("xc-v0229-fold-");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({
    cooldownMinutes: 0,
    cooldownMinMinutes: undefined,
    cooldownMaxMinutes: undefined,
  });

  const infoLogs = [];
  const logger = {
    info: (msg) => infoLogs.push(String(msg)),
    warn: () => {},
    error: () => {},
  };

  let nextAction = "SILENT";
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify(
        nextAction === "SPEAK"
          ? { action: "SPEAK", activity: "泡茶", next_wake_minutes: 30, message: "刚泡了壶茶，分你一杯。" }
          : { action: "SILENT", activity: "看书", next_wake_minutes: 30 }
      ),
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-fold",
    ledgerPath,
    logger,
    onProactiveSpeak: async () => true,
  });

  try {
    const t0 = new Date(2026, 11, 20, 9, 0, 0).getTime();

    // 1. Real SILENT event
    nextAction = "SILENT";
    assert.equal((await worker.tick(t0)).decision, "SILENT");

    // 2. Real SPEAK event (sets last_proactive_unread = true)
    nextAction = "SPEAK";
    assert.equal((await worker.tick(t0 + 35 * MINUTE_MS)).decision, "SPEAK");

    infoLogs.length = 0;

    // 3. 40 consecutive due unread_skip ticks (v0.1.3: unread lock runs after due-time gate)
    const firstSkipAt = t0 + 70 * MINUTE_MS;
    for (let i = 0; i < 40; i += 1) {
      const skipAt = firstSkipAt + i * MINUTE_MS;
      store.upsertWakeState({ user_id: "u-fold", next_wake_at: skipAt });
      const res = await worker.tick(skipAt);
      assert.equal(res.decision, "SKIP_UNREAD_LOCK");
    }

    const status = worker.getWakeStatus(firstSkipAt + 40 * MINUTE_MS, "u-fold");
    // Prior silent + spoken MUST still be preserved in recentEvents!
    const outcomes = status.recentEvents.map((e) => e.outcome);
    assert.deepEqual(outcomes, ["silent", "spoken", "unread_skip"]);

    const unreadEntry = status.recentEvents[2];
    assert.equal(unreadEntry.repeatCount, 40);
    assert.equal(unreadEntry.firstAt, firstSkipAt);
    assert.equal(unreadEntry.lastAt, firstSkipAt + 39 * MINUTE_MS);

    // Logs must be throttled (1st + 30th = 2 logs, far fewer than 40)
    assert.ok(infoLogs.length <= 3, `expected throttled unread_skip logs, got ${infoLogs.length}`);

    // Persistence check: reload from disk preserves firstAt/lastAt/repeatCount
    const diskLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    const diskUnread = diskLedger.users["u-fold"].recentEvents[2];
    assert.equal(diskUnread.repeatCount, 40);
    assert.equal(diskUnread.firstAt, firstSkipAt);
    assert.equal(diskUnread.lastAt, firstSkipAt + 39 * MINUTE_MS);

    // Still immediately wakes on important schedule even while unread lock is active
    const tImpSet = firstSkipAt + 40 * MINUTE_MS;
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 2, priority: "important", note: "重要提醒" },
      { now: tImpSet, userId: "u-fold" }
    );
    nextAction = "SPEAK";
    assert.equal((await worker.tick(tImpSet + 2 * MINUTE_MS)).decision, "SPEAK");

    // And wakes normally after user sends a message (clears unread lock)
    const tMsg = tImpSet + 5 * MINUTE_MS;
    worker.onUserMessage("u-fold", tMsg, { userText: "回来了" });
    nextAction = "SILENT";
    assert.equal((await worker.tick(tMsg + 65 * MINUTE_MS)).decision, "SILENT");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
