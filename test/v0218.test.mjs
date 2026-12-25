// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { assemblePromptMessages } from "../src/core/prompt-slot.mjs";
import {
  formatHistoryTimeAnchor,
  formatDepth2ClockLine,
  MAX_DEPTH2_CLOCK_LINE_CHARS,
  getBeijingDateParts,
} from "../src/core/clock.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import {
  WakeLoopWorker,
  MY_WAKE_SCHEDULE_TOOL_DEFINITION,
} from "../src/worker/wake-loop.mjs";
import {
  renderWebChatHtml,
  resolveOutboundCleaningDisplay,
} from "../src/channels/webchat-ui.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MINUTE_MS = 60 * 1000;

const DEPTH_CFG = {
  positionFromEnd: 2,
  role: /** @type {'system'} */ ("system"),
  maxMemories: 2,
  maxOpenLoops: 3,
  openLoopTtlDays: 14,
  maxVerbalHabits: 2,
  verbalHabitTtlDays: 14,
};

function makeRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "mock",
        model: "mock-chat",
        stripHistoryThinking: true,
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
    depthInjection: DEPTH_CFG,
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
      quietHoursRespectSelfSchedule: true,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
    },
    butler: { enabled: false },
    ...overrides,
  };
}

function makeStaticConfig() {
  return {
    userId: "u-v0218",
    persona: {
      name: "助手",
      coreMdPath: "./config/persona-core.sample.md",
      hostManualPath: "./config/host-manual.md",
      fewShotPath: "./config/few-shots.json",
    },
    storage: {
      dbPath: ":memory:",
      runtimeConfigPath: "./config/runtime.json",
    },
    ecosystem: {
      memory: {
        mode: /** @type {'read_only'} */ ("read_only"),
        endpoint: "",
      },
    },
    channels: {
      feishu: { enabled: false },
      webchat: { enabled: false },
    },
  };
}

test("1. v0.2.18 P0: current-turn user message never receives history time anchor, and history anchor uses '距上一条 X 分'", () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const t0 = new Date(2026, 11, 18, 10, 7, 0).getTime();
  const t1 = new Date(2026, 11, 18, 10, 24, 0).getTime(); // +17m
  const t2 = new Date(2026, 11, 18, 10, 25, 0).getTime(); // +1m (<15m)
  const turnNow = new Date(2026, 11, 18, 11, 10, 0).getTime(); // +45m current turn

  assert.equal(formatHistoryTimeAnchor(t0, t1), "[12-18 10:24 · 距上一条 17 分]");

  const staticMessages = Object.freeze([
    Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_CORE" }),
  ]);
  const conv = [
    { role: /** @type {'user'} */ ("user"), content: "第一句", created_at: t0 },
    { role: /** @type {'assistant'} */ ("assistant"), content: "第二句历史", created_at: t1 },
    { role: /** @type {'user'} */ ("user"), content: "紧接着说", created_at: t2 },
    { role: /** @type {'user'} */ ("user"), content: "当轮最新消息", created_at: turnNow },
  ];

  const run1 = assemblePromptMessages({
    staticMessages,
    conversationMessages: conv,
    depth2Payload: null,
    depthConfig: DEPTH_CFG,
  });
  const run2 = assemblePromptMessages({
    staticMessages,
    conversationMessages: conv,
    depth2Payload: null,
    depthConfig: DEPTH_CFG,
  });

  // Prefix Cache 稳态零波动
  assert.equal(JSON.stringify(run1.messages), JSON.stringify(run2.messages));
  // 历史第 2 条间隔 17 分钟 -> 挂新格式锚点
  assert.equal(run1.messages[2].content, "[12-18 10:24 · 距上一条 17 分]\n第二句历史");
  // 历史第 3 条间隔 1 分钟 (<15m) -> 不挂锚点
  assert.equal(run1.messages[3].content, "紧接着说");
  // 最后一条当轮 user 消息（即便隔了 45 分钟）严禁贴历史锚点
  assert.equal(run1.messages[4].content, "当轮最新消息");
  assert.equal(String(run1.messages[4].content).includes("距上一条"), false);
});

test("2. v0.2.18 clock line preserves both lastWakeAt (实醒) and lastEventAt (最近跳过) on cooldown_skip without truncation", () => {
  const now = new Date(2026, 11, 18, 10, 10, 0).getTime();
  const lastWakeAt = new Date(2026, 11, 18, 8, 0, 28).getTime();
  const lastEventAt = new Date(2026, 11, 18, 10, 7, 25).getTime();
  const nextWakeAt = new Date(2026, 11, 18, 10, 55, 0).getTime();

  const line = formatDepth2ClockLine({
    nowMs: now,
    lastUserMsgAt: now - 3 * MINUTE_MS,
    lastInteractionAt: now - 3 * MINUTE_MS,
    lastAssistantMsgAt: now - 4 * MINUTE_MS,
    lastWakeAt,
    lastEventAt,
    lastWakeOutcome: "cooldown_skip",
    lastActualWakeOutcome: "silent",
    nextWakeAt,
    nextWakeSource: "auto",
    wakeEnabled: true,
    deferredByInbound: true,
  });

  assert.ok(line.length <= MAX_DEPTH2_CLOCK_LINE_CHARS, `clock line exceeded limit: ${line}`);
  assert.equal(line.endsWith("…"), false, `clock line must not be truncated: ${line}`);
  assert.ok(
    line.includes("上次实醒08:00:28静默(最近10:07:25冷却跳过)"),
    `expected actual wake + skip event in clock line, got: ${line}`
  );
  assert.ok(line.includes("下次10:55自动"));
});

test("3. v0.2.18 my_wake_schedule(history) outputs second-precision HH:MM:SS timestamps without preachy rounding reminders", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const tWake = new Date(2026, 11, 18, 8, 0, 28).getTime();
  const tSkip = new Date(2026, 11, 18, 10, 7, 25).getTime();
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "在泡茶",
        next_wake_minutes: 60,
      }),
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-hist-sec",
    nowFn: () => tWake,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    // 08:00:28 实际醒来（静默）
    const tick1 = await worker.tick(tWake);
    assert.equal(tick1.decision, "SILENT");

    // 10:05:00 用户发消息 -> 10:07:25 触发 chat_collision_skip（距上次消息 < 10m）
    worker.onUserMessage("u-hist-sec", new Date(2026, 11, 18, 10, 5, 0).getTime(), {
      userText: "早安",
    });
    const tick2 = await worker.tick(tSkip);
    assert.equal(tick2.decision, "SKIP_CHAT_COLLISION");

    const status = worker.getWakeStatus(tSkip);
    assert.equal(status.lastWakeOutcome, "chat_collision_skip");
    assert.equal(status.lastActualWakeOutcome, "silent");

    const hist = worker.handleSelfSchedule({ action: "history" }, { now: tSkip });
    assert.equal(hist.ok, true);
    assert.equal(hist.lastWakeClock, "08:00:28");
    assert.equal(hist.lastWakeTime, "2026-12-18 08:00:28");
    assert.equal(hist.lastEventClock, "10:07:25");
    assert.equal(hist.lastEventTime, "2026-12-18 10:07:25");
    assert.ok(Array.isArray(hist.recentEvents) && hist.recentEvents.length >= 2);
    assert.equal(hist.recentEvents[0].atClock, "08:00:28");
    assert.equal(hist.recentEvents[0].atTime, "2026-12-18 08:00:28");
    assert.equal(hist.recentEvents[1].atClock, "10:07:25");
    assert.equal(hist.recentEvents[1].atTime, "2026-12-18 10:07:25");

    const serialized = JSON.stringify(hist);
    assert.equal(serialized.includes("请原样引用"), false);
    assert.equal(serialized.includes("勿凑整"), false);
  } finally {
    store.close();
  }
});

test("4. v0.2.18 outboundCleaning splits ranToolLoop vs hadToolCallMarkup, unifies bubble & drawer labels, and drops cln.hadToolCall", async () => {
  // 4a. UI HTML 严禁再引用不存在的 cln.hadToolCall，且包含统一函数与暖纸优先级标签
  const html = renderWebChatHtml("assistant");
  assert.equal(html.includes("cln.hadToolCall;"), false);
  assert.equal(html.includes("cln.hadToolCall\n"), false);
  assert.equal(/\bcln\.hadToolCall\b(?!Markup)/.test(html), false);
  assert.ok(html.includes("原文直出（含查阅）"));
  assert.ok(html.includes("wake-priority-tag"));

  // 4b. 三态判定严格一致
  const toolOnly = resolveOutboundCleaningDisplay({
    rawLength: 18,
    cleanLength: 18,
    hadThinking: false,
    hadToolCallMarkup: false,
    ranToolLoop: true,
    hadStickerTag: false,
    hadVoiceTag: false,
  });
  assert.equal(toolOnly.summaryLabel, "原文直出（含查阅）");
  assert.equal(toolOnly.detailText, "原文直出（含查阅） · 18 字");
  assert.equal(toolOnly.drawerText, "原文直出（含查阅） · 18 字");

  const pureClean = resolveOutboundCleaningDisplay({
    rawLength: 12,
    cleanLength: 12,
    hadThinking: false,
    hadToolCallMarkup: false,
    ranToolLoop: false,
    hadStickerTag: false,
    hadVoiceTag: false,
  });
  assert.equal(pureClean.summaryLabel, "原文直出");
  assert.equal(pureClean.detailText, "原文直出 · 12 字");
  assert.equal(pureClean.drawerText, "原文直出 · 12 字");

  const strippedMarkup = resolveOutboundCleaningDisplay({
    rawLength: 45,
    cleanLength: 12,
    hadThinking: false,
    hadToolCallMarkup: true,
    ranToolLoop: true,
    hadStickerTag: false,
    hadVoiceTag: false,
  });
  assert.equal(strippedMarkup.summaryLabel, "查阅标记已清洗");
  assert.equal(strippedMarkup.detailText, "45 → 12 字（查阅标记已清洗）");
  assert.equal(strippedMarkup.drawerText, "45 → 12 字（查阅标记已清洗）");

  // 4c. 端到端 ChatEngine：结构化工具调用且最终回复干净时，ranToolLoop=true 且 hadToolCallMarkup=false
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const now = new Date(2026, 11, 18, 10, 30, 0).getTime();
  let callCount = 0;
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_sched_1",
              type: "function",
              function: {
                name: "my_wake_schedule",
                arguments: JSON.stringify({ action: "status" }),
              },
            },
          ],
        };
      }
      return { content: "我看了一眼，一切都挺安稳的。" };
    },
  });
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v0218",
    nowFn: () => now,
    logger: { info() {}, warn() {}, error() {} },
  });
  const rollover = new RolloverCoordinator(store);
  const engine = new ChatEngine({
    store,
    llmRouter,
    rollover,
    memoryClient: new ReadOnlyMemoryClient({ endpoint: "", mode: "read_only" }),
    staticConfig: makeStaticConfig(),
    staticPrefixMessages: Object.freeze([
      Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_CORE_V0218" }),
    ]),
    getRuntimeConfig: () => runtimeCfg,
    projectRoot: PROJECT_ROOT,
    wakeLoop,
    nowFn: () => now,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const res = await engine.handleInbound({
      eventId: "ev-v0218-tool-clean",
      channel: "webchat",
      channelChatId: "webchat:u-v0218",
      userId: "u-v0218",
      text: "你现在排期是什么样呀",
      timestamp: now,
    });
    assert.equal(res.status, "handled");
    assert.equal(res.diagnostics?.outboundCleaning?.ranToolLoop, true);
    assert.equal(res.diagnostics?.outboundCleaning?.hadToolCallMarkup, false);
  } finally {
    store.close();
  }
});

test("5. v0.2.18 my_wake_schedule Plan A: 2-level priority overwrite lock, legacy ledger compat, and quietHours preserved", () => {
  assert.deepEqual(
    MY_WAKE_SCHEDULE_TOOL_DEFINITION.function.parameters.properties.priority.enum,
    ["normal", "important"]
  );
  assert.equal(
    MY_WAKE_SCHEDULE_TOOL_DEFINITION.function.parameters.properties.replaceImportant.type,
    "boolean"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0218-prio-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(dbPath);
  const runtimeCfg = makeRuntimeConfig();
  const baseNow = new Date("2026-12-18T14:00:00+08:00").getTime();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: '{"action":"SILENT","activity":"在喝茶","next_wake_minutes":60}',
    }),
  });

  try {
    // 5a. 旧账本缺 priority 字段兼容视为 "normal"
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        version: 1,
        users: {
          "u-prio": {
            customWake: {
              scheduledAt: baseNow + 30 * MINUTE_MS,
              note: "旧账本普通提醒",
              createdAt: baseNow - 5 * MINUTE_MS,
            },
            autoNextWakeAt: baseNow + 60 * MINUTE_MS,
            lastWakeAt: 0,
            lastEventAt: 0,
            lastAction: "",
            lastWakeSource: "",
            lastWakeOutcome: "",
            lastWakeReason: "",
            lastSelfWakeNote: "",
            lastSelfWakeAt: 0,
            consecutiveErrors: 0,
            lastErrorReason: "",
            lastHeartbeatAt: 0,
            recentEvents: [],
            recentErrors: [],
          },
        },
      }),
      "utf8"
    );

    const worker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-prio",
      ledgerPath,
      nowFn: () => baseNow,
      logger: { info() {}, warn() {}, error() {} },
    });

    const stLegacy = worker.handleSelfSchedule({ action: "status" }, { now: baseNow });
    assert.equal(stLegacy.queuedWakeCount, 1);
    assert.equal(stLegacy.priority, "normal");
    assert.equal(stLegacy.customWake?.priority, "normal");

    // 5b. normal 可直接覆盖 normal
    const setNormal = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 20, note: "新的普通提醒" },
      { now: baseNow }
    );
    assert.equal(setNormal.ok, true);
    assert.equal(setNormal.queuedWakeCount, 1);
    assert.equal(setNormal.priority, "normal");
    assert.equal(setNormal.customWake?.priority, "normal");

    // 5c. 设为 important
    const setImp = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 60, note: "提醒吃药", priority: "important" },
      { now: baseNow }
    );
    assert.equal(setImp.ok, true);
    assert.equal(setImp.queuedWakeCount, 1);
    assert.equal(setImp.priority, "important");
    assert.equal(setImp.customWake?.priority, "important");
    const impScheduledAt = setImp.effectiveScheduledAt;

    // 5d. normal 不可顶掉 important（硬拒绝并带回 scheduledAt/note/priority）
    const blockedByNormal = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 15, note: "临时问喝水" },
      { now: baseNow + MINUTE_MS }
    );
    assert.equal(blockedByNormal.ok, false);
    assert.equal(blockedByNormal.blockedByPriority, true);
    assert.equal(blockedByNormal.queuedWakeCount, 1);
    assert.equal(blockedByNormal.scheduledAt, impScheduledAt);
    assert.equal(blockedByNormal.note, "提醒吃药");
    assert.equal(blockedByNormal.priority, "important");
    // 原重要排期纹丝不动
    assert.equal(worker.getWakeStatus(baseNow + MINUTE_MS).customWake?.note, "提醒吃药");

    // 5e. important 顶 important 未传 replaceImportant: true 同样硬拒绝
    const blockedByImp = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 90, note: "另一个重要事", priority: "important" },
      { now: baseNow + MINUTE_MS }
    );
    assert.equal(blockedByImp.ok, false);
    assert.equal(blockedByImp.blockedByPriority, true);
    assert.equal(blockedByImp.note, "提醒吃药");

    // 5f. 显式传 replaceImportant: true 允许替换并提示「已替换重要排期」
    const replacedImp = worker.handleSelfSchedule(
      {
        action: "set",
        minutesFromNow: 90,
        note: "改约明天复查",
        priority: "important",
        replaceImportant: true,
      },
      { now: baseNow + 2 * MINUTE_MS }
    );
    assert.equal(replacedImp.ok, true);
    assert.equal(replacedImp.replaced, true);
    assert.equal(replacedImp.replacedImportant, true);
    assert.equal(replacedImp.queuedWakeCount, 1);
    assert.equal(replacedImp.priority, "important");
    assert.ok(String(replacedImp.summary || "").includes("已替换重要排期"));

    // 5g. cancel 返回 queuedWakeCount=0 与 priority=null，之后可直接 set
    const cancelled = worker.handleSelfSchedule({ action: "cancel" }, { now: baseNow + 3 * MINUTE_MS });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.queuedWakeCount, 0);
    assert.equal(cancelled.priority, null);

    // 5h. priority: "important" 不绕过深夜静默（quietHoursRespectSelfSchedule: true 照常顺延至次日 08:00）
    const lateEvening = new Date("2026-12-18T22:30:00+08:00").getTime();
    const lateImp = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 30, note: "重要但落静默期", priority: "important" },
      { now: lateEvening }
    );
    assert.equal(lateImp.ok, true);
    assert.equal(lateImp.deferredForQuietHours, true);
    assert.equal(lateImp.priority, "important");
    const deferredParts = getBeijingDateParts(lateImp.effectiveScheduledAt);
    assert.equal(deferredParts?.hour, 8);
    assert.equal(deferredParts?.minute, 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
