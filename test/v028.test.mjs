// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import {
  WakeLoopWorker,
  MY_WAKE_SCHEDULE_TOOL_DEFINITION,
  buildWakePromptContext,
  MAX_RECENT_WAKE_EVENTS,
  MAX_RECENT_WAKE_ERRORS,
} from "../src/worker/wake-loop.mjs";
import {
  sanitizeLogText,
  formatStructuredLog,
} from "../src/core/log-sanitizer.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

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

test("1. v0.2.8 recentEvents (cap 20) & recentErrors (cap 10) rolling persistence, my_wake_schedule read-only status/history, and /api/telemetry sync", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.deepEqual(MY_WAKE_SCHEDULE_TOOL_DEFINITION.function.parameters.properties.action.enum, [
    "status",
    "history",
    "set",
    "cancel",
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v028-ledger-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(dbPath);
  const runtimeCfg = makeRuntimeConfig();
  const baseNow = new Date("2026-12-17T15:00:00+08:00").getTime();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "在整理书桌",
        next_wake_minutes: 60,
      }),
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v028",
    ledgerPath,
    nowFn: () => baseNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  // Push 24 self-schedule events -> must cap at MAX_RECENT_WAKE_EVENTS (20)
  for (let i = 0; i < 24; i += 1) {
    const res = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 10 + i, note: `第${i + 1}条测试便签` },
      { now: baseNow + i * 1000 }
    );
    assert.equal(res.ok, true);
  }

  // Push 13 errors with secrets/cookies -> must cap at MAX_RECENT_WAKE_ERRORS (10) & sanitize
  for (let i = 0; i < 13; i += 1) {
    worker.recordError({
      at: baseNow + i * 1000,
      scope: "butler",
      code: `ERR_${i + 1}`,
      message: `调用失败 Bearer super-secret-token-${i} sk-1234567890abcdef Cookie: sid=xyz123; auth=abc`,
      durationMs: 120 + i,
    });
  }

  // Disk wake-ledger.json check
  const diskLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
  const diskUser = diskLedger.users["u-v028"];
  assert.equal(diskUser.recentEvents.length, MAX_RECENT_WAKE_EVENTS);
  assert.equal(diskUser.recentErrors.length, MAX_RECENT_WAKE_ERRORS);
  assert.equal(diskUser.recentEvents[diskUser.recentEvents.length - 1].note, "第24条测试便签");
  assert.equal(diskUser.recentEvents[0].note, "第5条测试便签");
  for (const ev of diskUser.recentEvents) {
    assert.equal(typeof ev.at, "number");
    assert.equal(typeof ev.source, "string");
    assert.equal(typeof ev.scheduledAt, "number");
    assert.equal(typeof ev.note, "string");
    assert.equal(typeof ev.outcome, "string");
    assert.equal(typeof ev.reason, "string");
    assert.equal(typeof ev.durationMs, "number");
  }
  for (const err of diskUser.recentErrors) {
    assert.ok(!err.message.includes("super-secret-token"), "Bearer token must be redacted");
    assert.ok(!err.message.includes("sk-1234567890abcdef"), "sk- key must be redacted");
    assert.ok(!err.message.includes("sid=xyz123"), "Cookie must be redacted");
  }

  // my_wake_schedule status returns latest 5 events & latest 3 errors; history returns 20 & 10
  const statusRes = worker.handleSelfSchedule({ action: "status" }, { now: baseNow + 30_000 });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.recentEvents?.length, 5);
  assert.equal(statusRes.recentErrors?.length, 3);
  assert.equal(statusRes.recentEvents?.[4].note, "第24条测试便签");

  const histRes = worker.handleSelfSchedule({ action: "history" }, { now: baseNow + 30_000 });
  assert.equal(histRes.ok, true);
  assert.equal(histRes.recentEvents?.length, 20);
  assert.equal(histRes.recentErrors?.length, 10);
  assert.equal(histRes.recentErrors?.[9].code, "ERR_13");

  // GET /api/telemetry exposes wake.recentEvents (latest 5) and wake.recentErrors (latest 3)
  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "u-v028",
    store,
    wakeLoop: worker,
    nowFn: () => baseNow + 30_000,
    runtimeConfigManager: /** @type {any} */ ({ get: () => runtimeCfg }),
  });
  await webchat.start(async () => {});
  try {
    // Trigger one tick so lastWakeAt / lastEventAt are populated and non-zero
    await worker.tick(baseNow + 25_000);
    const expectedWakeStatus = worker.getWakeStatus(baseNow + 30_000);

    const token = fs.readFileSync(tokenFile, "utf8").trim();
    const res = await fetch(`${webchat.getBaseUrl()}/api/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = /** @type {any} */ (await res.json());
    assert.match(data.version, /^\d+\.\d+\.\d+/);
    assert.equal(typeof data.wake.lastEventAt, "number");
    assert.equal(data.wake.lastEventAt, expectedWakeStatus.lastEventAt);
    assert.equal(data.wake.recentEvents.length, 5);
    assert.equal(data.wake.recentErrors.length, 3);
    assert.equal(data.wake.recentEvents[4].note, "第24条测试便签");
    assert.equal(data.wake.recentErrors[2].code, "ERR_13");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. v0.2.8 self wake due right after chatting NEVER falls into cooldown_skip, includes self reminder in prompt, and traces scheduled+triggered in recentEvents", async () => {
  const baseNow = new Date("2026-12-17T16:15:00+08:00").getTime();
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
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
    },
  });

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const capturedPrompts = [];
  /** @type {Array<import('../src/types.mjs').OutboundAction>} */
  const delivered = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "刚泡好一杯热茶",
          next_wake_minutes: 60,
          message: "到点啦，记得起来活动一下喝口水呀。",
        }),
      };
    },
  });

  // Verify buildWakePromptContext carries the self-wake context & note naturally (v0.3.0)
  const selfPrompt = buildWakePromptContext({
    now: baseNow,
    wakeSource: "self",
    selfWakeNote: "提醒喝水活动一下",
    presenceActivity: "刚聊完天",
    proactiveRemainingToday: 10,
  });
  assert.match(String(selfPrompt[1].content), /按自己先前记下的时间醒来了/);
  assert.match(String(selfPrompt[1].content), /提醒喝水活动一下/);

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-self-cool",
    onProactiveSpeak: async (action) => {
      delivered.push(action);
      return true;
    },
    nowFn: () => baseNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  // User just chatted at 16:15 (within 45m cooldown)
  worker.onUserMessage("u-self-cool", baseNow, { userText: "过五分钟叫我一下" });

  // She schedules a self wake for 16:20 (5 minutes later, well inside 45m cooldown)
  const setRes = worker.handleSelfSchedule(
    { action: "set", minutesFromNow: 5, note: "16:20提醒喝水" },
    { now: baseNow }
  );
  assert.equal(setRes.ok, true);

  // At 16:17 (not due yet): SKIP_NOT_DUE, MUST NOT become cooldown_skip
  const beforeDue = await worker.tick(baseNow + 2 * 60_000);
  assert.equal(beforeDue.decision, "SKIP_NOT_DUE");
  assert.notEqual(worker.getWakeStatus(baseNow + 2 * 60_000).lastWakeOutcome, "cooldown_skip");

  // User chats again at 16:18 (just 2 minutes before 16:20!)
  worker.onUserMessage("u-self-cool", baseNow + 3 * 60_000, { userText: "嗯嗯待会儿见" });

  // At 16:20:05 (due immediately after chatting): MUST trigger source="self" & SPEAK, NEVER skipped by active chat!
  const atDue = await worker.tick(baseNow + 5 * 60_000 + 5000);
  assert.equal(atDue.decision, "SPEAK");
  assert.equal(delivered.length, 1);
  assert.equal(capturedPrompts.length, 1);
  assert.match(String(capturedPrompts[0][1].content), /按自己先前记下的时间醒来了/);
  assert.match(String(capturedPrompts[0][1].content), /16:20提醒喝水/);

  const hist = worker.handleSelfSchedule({ action: "history" }, { now: baseNow + 6 * 60_000 });
  assert.equal(hist.ok, true);
  assert.equal(hist.queuedWakeCount, 0);
  assert.equal(hist.lastWakeSource, "self");
  assert.equal(hist.lastWakeOutcome, "spoken");
  assert.ok(
    hist.recentEvents?.some((ev) => ev.source === "self" && ev.outcome === "scheduled" && ev.note === "16:20提醒喝水"),
    "expected scheduled self wake trace in recentEvents"
  );
  assert.ok(
    hist.recentEvents?.some((ev) => ev.source === "self" && ev.outcome === "spoken" && ev.note === "16:20提醒喝水"),
    "expected triggered self wake trace in recentEvents"
  );

  store.close();
});

test("3. v0.2.8 single source of truth: wake-ledger.json, getWakeStatus(), my_wake_schedule, and Depth-2 never diverge", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v028-ssot-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(dbPath);
  const runtimeCfg = makeRuntimeConfig();
  const t1607 = new Date("2026-12-17T16:07:18+08:00").getTime();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "在听雨声",
        next_wake_minutes: 60,
      }),
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-ssot",
    ledgerPath,
    nowFn: () => t1607,
    logger: { info() {}, warn() {}, error() {} },
  });

  // Schedule and trigger a self wake at 16:07:18 -> silent
  worker.handleSelfSchedule(
    { action: "set", minutesFromNow: 1, note: "看看窗外" },
    { now: t1607 - 60_000 }
  );
  const res = await worker.tick(t1607);
  assert.equal(res.decision, "SILENT");

  // Verify disk wake-ledger.json, getWakeStatus(), my_wake_schedule(status), and Depth-2 all agree on 16:07 silent
  const disk1 = JSON.parse(fs.readFileSync(ledgerPath, "utf8")).users["u-ssot"];
  const status1 = worker.getWakeStatus(t1607);
  const tool1 = worker.handleSelfSchedule({ action: "status" }, { now: t1607 });

  assert.equal(disk1.lastWakeOutcome, "silent");
  assert.equal(disk1.lastWakeSource, "self");
  assert.equal(status1.lastWakeOutcome, disk1.lastWakeOutcome);
  assert.equal(status1.lastWakeSource, disk1.lastWakeSource);
  assert.equal(status1.lastWakeAt, disk1.lastWakeAt);
  assert.equal(tool1.lastWakeOutcome, disk1.lastWakeOutcome);
  assert.equal(tool1.lastWakeAt, disk1.lastWakeAt);

  // When next auto wake arrives at 17:07:18 while user just chatted at 17:05 ->
  // auto triggers chat_collision_skip once, pushes next beat 45-75m ahead, and subsequent 17:08:18 tick is SKIP_NOT_DUE (no spam)!
  const tDue = t1607 + 60 * 60_000;
  worker.onUserMessage("u-ssot", tDue - 2 * 60_000, { userText: "正在热聊中" });
  const collisionTick = await worker.tick(tDue);
  assert.equal(collisionTick.decision, "SKIP_CHAT_COLLISION");
  // Repeat tick 1m later is SKIP_NOT_DUE (zero duplicate skip entries)
  const afterCollisionTick = await worker.tick(tDue + 60_000);
  assert.equal(afterCollisionTick.decision, "SKIP_NOT_DUE");

  const disk2 = JSON.parse(fs.readFileSync(ledgerPath, "utf8")).users["u-ssot"];
  const status2 = worker.getWakeStatus(tDue + 60_000);
  const tool2 = worker.handleSelfSchedule({ action: "status" }, { now: tDue + 60_000 });
  assert.equal(disk2.lastWakeOutcome, "chat_collision_skip");
  assert.equal(status2.lastWakeOutcome, disk2.lastWakeOutcome);
  assert.equal(tool2.lastWakeOutcome, disk2.lastWakeOutcome);
  assert.equal(status2.lastEventAt, tDue);
  assert.equal(status2.lastWakeAt, t1607);

  // Count chat_collision_skip in recentEvents -> exactly 1, while 16:07 self silent is still intact!
  const collisionEntries = disk2.recentEvents.filter((e) => e.outcome === "chat_collision_skip");
  assert.equal(collisionEntries.length, 1);
  assert.ok(
    disk2.recentEvents.some((e) => e.at === t1607 && e.source === "self" && e.outcome === "silent")
  );

  // Check Depth-2 selfPulse injection uses 16:10 (lastEventAt) for 冷却跳过 rather than 16:07
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const chatPrompts = [];
  const chatRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      chatPrompts.push(messages);
      return { content: "我查了一下，刚才16:07那次是静默。" };
    },
  });
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
    llmRouter: chatRouter,
    wakeLoop: worker,
    nowFn: () => tDue + 90_000,
    logger: { info() {}, warn() {}, error() {} },
  });
  await engine.handleInbound({
    eventId: "ev-ssot-1",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-ssot",
    text: "看看你状态",
    timestamp: tDue + 90_000,
  });
  assert.equal(chatPrompts.length, 1);
  const depth2Msg = chatPrompts[0].find(
    (m) => m.role === "system" && String(m.content).includes("作息与家里")
  );
  assert.ok(depth2Msg, "expected Depth-2 selfPulse hint");
  assert.match(String(depth2Msg.content), /上次17:07聊天中跳过/);
  assert.doesNotMatch(String(depth2Msg.content), /上次16:07聊天中跳过/);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("4. v0.2.8 structured sanitized journald logs across wake-loop, my_wake_schedule, butler, DSML fallback, and Feishu inbound", async () => {
  // 4a. Unit test sanitizer directly
  const dirty =
    "Request failed with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdef123456 " +
    "Cookie: session=topsecret; csrftoken=999 api_key=sk-live1234567890abcd appSecret=my_secret_val " +
    "token=t-0123456789abcdef012345\n    at Object.run (/app/src/index.mjs:42:10)";
  const clean = sanitizeLogText(dirty, 140);
  assert.ok(!clean.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT must be redacted");
  assert.ok(!clean.includes("topsecret"), "Cookie must be redacted");
  assert.ok(!clean.includes("sk-live1234567890abcd"), "sk- key must be redacted");
  assert.ok(!clean.includes("my_secret_val"), "appSecret must be redacted");
  assert.ok(!clean.includes("t-0123456789abcdef012345"), "Feishu token must be redacted");
  assert.ok(!clean.includes("\n"), "Must be single-line");
  assert.ok(!clean.includes("/app/src/index.mjs"), "Stack frame must be stripped");

  const longBody = "这是一段非常长的用户隐私正文内容".repeat(20);
  const logLine = formatStructuredLog("test/tag", { message: longBody });
  assert.ok(!logLine.includes("\n"));
  assert.ok(logLine.length < 220, "Structured log must truncate long body");

  // 4b. Capture structured logs from wake-loop, my_wake_schedule, DSML fallback, butler timeout, and Feishu inbound error
  /** @type {string[]} */
  const infoLogs = [];
  /** @type {string[]} */
  const errorLogs = [];
  const captureLogger = {
    log: (/** @type {string} */ msg) => infoLogs.push(String(msg)),
    info: (/** @type {string} */ msg) => infoLogs.push(String(msg)),
    warn: (/** @type {string} */ msg) => infoLogs.push(String(msg)),
    error: (/** @type {string} */ msg) => errorLogs.push(String(msg)),
  };

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({ butler: { enabled: true, timeoutMs: 3000 } });
  const baseNow = new Date("2026-12-17T14:00:00+08:00").getTime();

  const failingWorkerRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      throw new Error("Upstream timeout Bearer secret_tok_999 Cookie: sid=leak_me");
    },
  });
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter: failingWorkerRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-log",
    nowFn: () => baseNow,
    logger: captureLogger,
  });

  wakeLoop.handleSelfSchedule({ action: "set", minutesFromNow: 5, note: "测试日志" }, { now: baseNow });
  await wakeLoop.tick(baseNow + 6 * 60_000);

  // ButlerRunner timeout error log
  const mcpBus = new LightweightMcpBus({ getButlerConfig: () => ({ enabled: true }) });
  const butlerRunner = new ButlerRunner({
    llmRouter: failingWorkerRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeCfg,
    logger: captureLogger,
  });
  const butlerRes = await butlerRunner.run({ task: "查一下文档" });
  assert.equal(butlerRes.ok, false);

  // ChatEngine DSML fallback + ask_butler failure log -> also recorded in wakeLoop.recentErrors
  let step = 0;
  const chatRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      step += 1;
      if (step === 1) {
        return {
          content:
            '< | DSML | function_calls >< | DSML | invoke name="ask_butler" >< | DSML | parameter name="task" string="true" >帮我查文件< / | DSML | parameter >< / | DSML | invoke >< / | DSML | function_calls >',
        };
      }
      return { content: "刚才后台查超时了，我稍后再帮你看。" };
    },
  });
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
    llmRouter: chatRouter,
    wakeLoop,
    butlerRunner,
    nowFn: () => baseNow + 7 * 60_000,
    logger: captureLogger,
  });
  await engine.handleInbound({
    eventId: "ev-log-dsml",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-log",
    text: "帮我查一下那份报告",
    timestamp: baseNow + 7 * 60_000,
  });

  // Feishu inbound exception log -> sanitized & wired to wakeLoop.recordError
  const feishu = new FeishuChannel({
    appId: "cli_test",
    appSecret: "super_app_secret_xyz",
    mappedUserId: "u-log",
    logger: captureLogger,
    onInboundError: (errInfo) => wakeLoop.recordError(errInfo),
  });
  feishu._onEvent = async () => {
    throw new Error("Feishu parse boom api_key=sk-feishu1234567890 Cookie: fsid=secret_cookie");
  };
  await feishu.handleRawEvent({
    header: { event_id: "ev-fs-boom" },
    event: {
      message: {
        message_id: "msg_boom",
        chat_id: "chat_test",
        message_type: "text",
        content: JSON.stringify({ text: "你好" }),
      },
    },
  });

  const allLogs = [...infoLogs, ...errorLogs].join("\n");
  assert.ok(infoLogs.some((l) => l.startsWith("[my_wake_schedule] ")), "expected my_wake_schedule log");
  assert.ok(infoLogs.some((l) => l.startsWith("[chat-engine/dsml-fallback] ")), "expected DSML fallback log");
  assert.ok(errorLogs.some((l) => l.startsWith("[wake-loop/error] ")), "expected wake-loop error log");
  assert.ok(errorLogs.some((l) => l.startsWith("[butler/error] ")), "expected butler error log");
  assert.ok(errorLogs.some((l) => l.startsWith("[chat-engine/tool-error] ")), "expected chat-engine tool error log");
  assert.ok(errorLogs.some((l) => l.startsWith("[feishu/inbound-error] ")), "expected feishu inbound error log");

  // Strict redaction across ALL captured logs
  assert.ok(!allLogs.includes("secret_tok_999"), "Bearer token leaked in logs");
  assert.ok(!allLogs.includes("leak_me"), "Cookie leaked in logs");
  assert.ok(!allLogs.includes("sk-feishu1234567890"), "sk- key leaked in logs");
  assert.ok(!allLogs.includes("secret_cookie"), "Feishu cookie leaked in logs");

  // Errors from wake-loop, butler, and feishu all surfaced in recentErrors for self-introspection
  const hist = wakeLoop.handleSelfSchedule({ action: "history" }, { now: baseNow + 8 * 60_000 });
  const scopes = new Set((hist.recentErrors || []).map((e) => e.scope));
  assert.ok(scopes.has("wake-loop"), "expected wake-loop error in recentErrors");
  assert.ok(scopes.has("butler"), "expected butler error in recentErrors");
  assert.ok(scopes.has("feishu"), "expected feishu error in recentErrors");

  store.close();
});
