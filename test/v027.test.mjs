// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
  evaluateWakeWatchdog,
} from "../src/worker/wake-loop.mjs";
import {
  LorebookMatcher,
  loadLorebook,
  resolveLorebookPath,
} from "../src/core/lorebook.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";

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

test("1. v0.2.7 wake context explicitly tags self vs auto source, passes selfWakeNote, marks auto presence as non-hard-fact background, and includes anti-system-speak reminder", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const baseNow = new Date("2026-12-17T14:00:00+08:00").getTime();

  // 1a. Pure helper check for self vs auto (v0.3.0 natural prompt format)
  const selfPrompt = buildWakePromptContext({
    now: baseNow,
    wakeSource: "self",
    selfWakeNote: "记得问问晚饭吃了没",
    presenceActivity: "在翻《红楼梦》",
    previousActivity: "刚泡好茶",
    openLoops: ["周五看展"],
    recentFragments: [],
    readingBooks: [],
    proactiveRemainingToday: 10,
  });
  assert.equal(selfPrompt.length, 2);
  assert.match(String(selfPrompt[1].content), /按自己先前记下的时间醒来了/);
  assert.match(String(selfPrompt[1].content), /记得问问晚饭吃了没/);
  assert.match(String(selfPrompt[1].content), /在翻《红楼梦》/);
  assert.match(String(selfPrompt[1].content), /不提「链子」「定时」「唤醒」/);

  const autoPrompt = buildWakePromptContext({
    now: baseNow,
    wakeSource: "auto",
    presenceActivity: "在看窗外下雨",
    presenceDetail: "听雨声",
    previousActivity: "整理书桌",
    openLoops: [],
    recentFragments: [],
    readingBooks: [],
    proactiveRemainingToday: 10,
  });
  assert.match(String(autoPrompt[1].content), /在自己的时间里自然醒神/);
  assert.match(String(autoPrompt[1].content), /在看窗外下雨（听雨声）/);

  // 1b. End-to-end WakeLoopWorker tick() verification for both self and auto
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const capturedPrompts = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return {
        content: JSON.stringify({
          action: "SILENT",
          activity: "在整理书签",
          next_wake_minutes: 60,
        }),
      };
    },
  });

  let currentNow = baseNow;
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v027",
    nowFn: () => currentNow,
  });

  store.upsertPresenceState({
    user_id: "u-v027",
    activity: "在煮桂花乌龙",
    detail: "刚烧开水",
    source: "wake_loop",
    updated_at: baseNow - 60 * 60_000,
  });

  // Trigger auto wake
  await worker.tick(baseNow);
  assert.equal(capturedPrompts.length, 1);
  const autoUserMsg = String(capturedPrompts[0][1].content);
  assert.ok(autoUserMsg.includes("在自己的时间里自然醒神"));
  assert.ok(autoUserMsg.includes("在煮桂花乌龙（刚烧开水）"));

  // Schedule self wake with note and trigger it
  const sched = worker.handleSelfSchedule(
    { action: "set", minutesFromNow: 10, note: "提醒喝温水" },
    { now: baseNow }
  );
  assert.equal(sched.ok, true);

  currentNow = baseNow + 11 * 60_000;
  await worker.tick(currentNow);
  assert.equal(capturedPrompts.length, 2);
  const selfUserMsg = String(capturedPrompts[1][1].content);
  assert.ok(selfUserMsg.includes("按自己先前记下的时间醒来了"));
  assert.ok(selfUserMsg.includes("提醒喝温水"));

  // 1c. ChatEngine my_wake_schedule tool result also carries lightweight anti-system-speak toneHint
  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const chatCalls = [];
  let chatStep = 0;
  const chatRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      chatCalls.push(messages);
      chatStep += 1;
      if (chatStep === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_wake_1",
              type: "function",
              function: {
                name: "my_wake_schedule",
                arguments: JSON.stringify({ action: "set", minutesFromNow: 20, note: "等会儿聊聊" }),
              },
            },
          ],
        };
      }
      return { content: "好呀，忙完这阵我再找你。" };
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
    nowFn: () => currentNow,
  });

  await engine.handleInbound({
    eventId: "ev-tone-1",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-v027",
    text: "过二十分钟叫我一下",
    timestamp: currentNow,
  });
  assert.equal(chatCalls.length, 2);
  const toolMsg = chatCalls[1].find((m) => m.role === "tool" && m.name === "my_wake_schedule");
  assert.ok(toolMsg, "expected my_wake_schedule tool message");
  assert.match(String(toolMsg.content), /不要主动播报/);
  assert.match(String(toolMsg.content), /下一跳定在几点/);

  store.close();
});

test("2. v0.2.7 wake-loop watchdog detects healthy, stale (> max(cooldown*3, 180)m in awake hours), and error (consecutiveErrors >= 3) with structured log, telemetry, and drawer alert bar", async () => {
  const awakeNow = new Date("2026-12-17T15:00:00+08:00").getTime();
  const quietNow = new Date("2026-12-17T23:30:00+08:00").getTime();

  // 2a. Pure watchdog evaluation: healthy / stale / quiet suppression / cooldown*3 threshold / error
  const wdHealthy = evaluateWakeWatchdog({
    enabled: true,
    now: awakeNow,
    cooldownMinutes: 45,
    lastWakeAt: awakeNow - 60 * 60_000,
    consecutiveErrors: 0,
  });
  assert.equal(wdHealthy.status, "healthy");
  assert.equal(wdHealthy.watchdogReason, "");
  assert.equal(wdHealthy.thresholdMinutes, 180);

  const wdStale = evaluateWakeWatchdog({
    enabled: true,
    now: awakeNow,
    cooldownMinutes: 45,
    lastWakeAt: awakeNow - 195 * 60_000,
    consecutiveErrors: 0,
  });
  assert.equal(wdStale.status, "stale");
  assert.match(wdStale.watchdogReason, /195/);
  assert.match(wdStale.watchdogReason, /180/);

  // Cooldown = 80 => threshold = max(240, 180) = 240m; 200m should still be healthy
  const wdLargeCooldownHealthy = evaluateWakeWatchdog({
    enabled: true,
    now: awakeNow,
    cooldownMinutes: 80,
    lastWakeAt: awakeNow - 200 * 60_000,
    consecutiveErrors: 0,
  });
  assert.equal(wdLargeCooldownHealthy.status, "healthy");
  assert.equal(wdLargeCooldownHealthy.thresholdMinutes, 240);

  // Quiet hours should NOT trigger stale (default 00:00~08:00 and explicit 22:00~08:00)
  const wdQuiet = evaluateWakeWatchdog({
    enabled: true,
    now: quietNow,
    cooldownMinutes: 45,
    quietStartHour: 22,
    quietEndHour: 8,
    lastWakeAt: quietNow - 300 * 60_000,
    consecutiveErrors: 0,
  });
  assert.equal(wdQuiet.status, "healthy");
  const wdQuietDefault = evaluateWakeWatchdog({
    enabled: true,
    now: new Date("2026-12-18T02:30:00+08:00").getTime(),
    lastWakeAt: quietNow - 300 * 60_000,
    consecutiveErrors: 0,
  });
  assert.equal(wdQuietDefault.status, "healthy");

  // Consecutive errors >= 3 => error
  const wdErr = evaluateWakeWatchdog({
    enabled: true,
    now: awakeNow,
    cooldownMinutes: 45,
    lastWakeAt: awakeNow - 5 * 60_000,
    consecutiveErrors: 3,
    lastErrorReason: "upstream 502",
  });
  assert.equal(wdErr.status, "error");
  assert.match(wdErr.watchdogReason, /连续失败 3 次/);
  assert.match(wdErr.watchdogReason, /upstream 502/);

  // 2b. WakeLoopWorker consecutiveErrors >= 3 triggers error + structured alert log; recovery resets to healthy
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  let failMode = true;
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      if (failMode) {
        throw new Error("gateway timeout 504");
      }
      return {
        content: JSON.stringify({
          action: "SILENT",
          activity: "在听黑胶唱片",
          next_wake_minutes: 60,
        }),
      };
    },
  });

  /** @type {string[]} */
  const warnLogs = [];
  let now = awakeNow;
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-wd",
    nowFn: () => now,
    logger: {
      info() {},
      warn(msg) {
        warnLogs.push(String(msg));
      },
      error() {},
    },
  });

  // 3 consecutive failed ticks
  for (let i = 0; i < 3; i += 1) {
    // Force due on each iteration
    now = awakeNow + i * 70 * 60_000;
    await worker.tick(now);
  }
  const errStatus = worker.getWakeStatus(now);
  assert.equal(errStatus.consecutiveErrors, 3);
  assert.equal(errStatus.watchdogStatus, "error");
  assert.equal(errStatus.watchdog.status, "error");
  assert.match(errStatus.watchdogReason, /连续失败 3 次/);

  const structuredAlertLog = warnLogs.find((l) => l.includes("[wake-loop/watchdog-alert]"));
  assert.ok(structuredAlertLog, "expected structured [wake-loop/watchdog-alert] log line");
  const jsonPart = structuredAlertLog.slice(structuredAlertLog.indexOf("{"));
  const parsedLog = JSON.parse(jsonPart);
  assert.equal(parsedLog.event, "wake_watchdog_alert");
  assert.equal(parsedLog.status, "error");
  assert.equal(parsedLog.consecutiveErrors, 3);

  // 2c. /api/telemetry exposes watchdog status & WebUI drawer renders terracotta alert ONLY when abnormal
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v027-wc-"));
  const tokenPath = path.join(tmpDir, "webchat.token");
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
    llmRouter,
    wakeLoop: worker,
    nowFn: () => now,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    userId: "u-wd",
    tokenFile: tokenPath,
    store,
    chatEngine: engine,
    wakeLoop: worker,
    nowFn: () => now,
  });

  const telemetryErr = await webchat._getTelemetrySnapshot(now);
  assert.equal(telemetryErr.wake.watchdogStatus, "error");
  assert.equal(telemetryErr.wake.consecutiveErrors, 3);
  assert.equal(telemetryErr.wake.watchdog.status, "error");
  assert.match(telemetryErr.wake.watchdogReason, /连续失败 3 次/);
  assert.equal(telemetryErr.wake.schedulerState, "error");

  // Recover with 1 successful tick => consecutiveErrors resets to 0 & status healthy
  failMode = false;
  now += 70 * 60_000;
  await worker.tick(now);
  const telemetryOk = await webchat._getTelemetrySnapshot(now);
  assert.equal(telemetryOk.wake.consecutiveErrors, 0);
  assert.equal(telemetryOk.wake.watchdogStatus, "healthy");
  assert.equal(telemetryOk.wake.watchdogReason, "");

  // Simulate stale (no tick for 200 minutes during awake hours)
  const staleNow = new Date("2026-12-18T16:00:00+08:00").getTime();
  store.upsertWakeState({
    ...store.getWakeState("u-wd"),
    user_id: "u-wd",
    last_wake_at: staleNow - 200 * 60_000,
    next_wake_at: staleNow + 30 * 60_000,
    updated_at: staleNow - 200 * 60_000,
  });
  // Reset in-memory heartbeat to simulate stale process
  worker._lastHeartbeatAtByUser.set("u-wd", staleNow - 200 * 60_000);
  worker._updateLedgerEntry("u-wd", { lastHeartbeatAt: staleNow - 200 * 60_000 });
  const staleCheck = worker.checkWatchdog(staleNow);
  assert.equal(staleCheck.status, "stale");
  assert.match(staleCheck.watchdogReason, /200/);

  // 2d. WebUI HTML & resolveWakeWatchdogAlert behavior + zero external CDN
  const html = renderWebChatHtml({ personaName: "助手", appVersion: "0.2.7" });
  assert.ok(html.includes('id="wakeWatchdogAlert"'));
  assert.ok(html.includes("wake-watchdog-alert"));
  assert.ok(!/https?:\/\/[^\s"'<>]*(?:cdn|googleapis|gstatic|unpkg|jsdelivr)/i.test(html));

  const fnMatch = html.match(/function resolveWakeWatchdogAlert\(wake\)\s*\{[\s\S]*?\n\s{4}\}/);
  assert.ok(fnMatch, "expected resolveWakeWatchdogAlert helper in webchat-ui.mjs");
  /** @type {any} */
  const sandbox = {};
  vm.runInNewContext(`${fnMatch[0]}; this.resolveWakeWatchdogAlert = resolveWakeWatchdogAlert;`, sandbox);

  const healthyUi = sandbox.resolveWakeWatchdogAlert({
    watchdogStatus: "healthy",
    watchdogReason: "",
  });
  assert.equal(healthyUi.show, false);

  const staleUi = sandbox.resolveWakeWatchdogAlert({
    watchdogStatus: "stale",
    watchdogReason: "清醒时段已超过 200 分钟无唤醒或心跳记录",
  });
  assert.equal(staleUi.show, true);
  assert.match(staleUi.text, /自唤醒停滞/);
  assert.match(staleUi.text, /200 分钟/);

  const errorUi = sandbox.resolveWakeWatchdogAlert({
    watchdogStatus: "error",
    watchdogReason: "自唤醒连续失败 3 次",
  });
  assert.equal(errorUi.show, true);
  assert.match(errorUi.text, /自唤醒异常/);
  assert.match(errorUi.text, /连续失败 3 次/);

  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("3. v0.2.7 lorebook.json injects keyword hits into Depth-2 without polluting static Prefix Cache, enforces cooldownTurns, supports shared/config priority, and degrades gracefully when missing", async () => {
  // 3a. Default config/lorebook.example.json exists and triggers on 「今晚念一段」
  const defaultPath = resolveLorebookPath(PROJECT_ROOT);
  assert.ok(defaultPath && defaultPath.endsWith(path.join("config", "lorebook.example.json")));
  const defaultLoaded = loadLorebook(PROJECT_ROOT);
  assert.ok(defaultLoaded.entries.length >= 1);
  assert.ok(
    defaultLoaded.entries.some((e) => e.keywords.includes("今晚念一段")),
    "expected default lorebook.json example for 「今晚念一段」"
  );

  // 3b. Missing file degrades gracefully with zero errors
  const emptyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v027-lore-empty-"));
  const missingMatcher = new LorebookMatcher({ projectRoot: emptyTmp });
  const missingRes = missingMatcher.match({
    sessionKey: "s-missing",
    recentMessages: [{ role: "user", content: "今晚念一段吧" }],
  });
  assert.deepEqual(missingRes.lines, []);
  assert.equal(missingRes.sourcePath, null);
  fs.rmSync(emptyTmp, { recursive: true, force: true });

  // 3c. shared/config/lorebook.json takes priority over config/lorebook.json
  const prioTmp = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v027-lore-prio-"));
  fs.mkdirSync(path.join(prioTmp, "config"), { recursive: true });
  fs.mkdirSync(path.join(prioTmp, "shared", "config"), { recursive: true });
  fs.writeFileSync(
    path.join(prioTmp, "config", "lorebook.json"),
    JSON.stringify({
      version: 1,
      scanTurns: 2,
      entries: [{ id: "local", keywords: ["暗号"], content: "来自 local", cooldownTurns: 0 }],
    })
  );
  fs.writeFileSync(
    path.join(prioTmp, "shared", "config", "lorebook.json"),
    JSON.stringify({
      version: 1,
      scanTurns: 2,
      entries: [{ id: "shared", keywords: ["暗号"], content: "来自 shared", cooldownTurns: 2 }],
    })
  );
  const prioMatcher = new LorebookMatcher({ projectRoot: prioTmp });
  const hit1 = prioMatcher.match({
    sessionKey: "s-prio",
    recentMessages: [{ role: "user", content: "今天对一下暗号" }],
  });
  assert.deepEqual(hit1.matchedIds, ["shared"]);
  assert.deepEqual(hit1.lines, ["来自 shared"]);

  // Cooldown = 2 turns: turn 2 and turn 3 must skip, turn 4 triggers again
  const hit2 = prioMatcher.match({
    sessionKey: "s-prio",
    recentMessages: [{ role: "user", content: "再来一次暗号" }],
  });
  assert.deepEqual(hit2.lines, []);
  const hit3 = prioMatcher.match({
    sessionKey: "s-prio",
    recentMessages: [{ role: "user", content: "第三次暗号" }],
  });
  assert.deepEqual(hit3.lines, []);
  const hit4 = prioMatcher.match({
    sessionKey: "s-prio",
    recentMessages: [{ role: "user", content: "第四次暗号" }],
  });
  assert.deepEqual(hit4.lines, ["来自 shared"]);
  fs.rmSync(prioTmp, { recursive: true, force: true });

  // 3d. End-to-end ChatEngine Depth-2 injection & Prefix Cache byte-lock guarantee
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const staticPrefix = Object.freeze([
    Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_PREFIX_LOCKED" }),
  ]);

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const sentPrompts = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      sentPrompts.push(messages);
      return { content: "好，我轻声念给你听。" };
    },
  });

  const t0 = new Date("2026-12-17T21:30:00+08:00").getTime();
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: staticPrefix,
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
    llmRouter,
    projectRoot: PROJECT_ROOT,
    nowFn: () => t0,
  });

  // Turn 1: triggers 「今晚念一段」 -> injected in Depth-2, static prefix byte-identical
  await engine.handleInbound({
    eventId: "ev-lore-1",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-lore",
    text: "今晚念一段给我听吧",
    timestamp: t0,
  });
  assert.equal(sentPrompts.length, 1);
  assert.equal(sentPrompts[0][0].content, "STATIC_PREFIX_LOCKED");
  const depth2Msg1 = sentPrompts[0].find(
    (m, idx) => idx > 0 && m.role === "system" && String(m.content).includes("场景暗语")
  );
  assert.ok(depth2Msg1, "expected lorebook hit injected into Depth-2");
  assert.match(String(depth2Msg1.content), /睡前念书场合/);

  // Turn 2: immediately mentioning again is suppressed by cooldownTurns=4
  await engine.handleInbound({
    eventId: "ev-lore-2",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-lore",
    text: "今晚念一段慢一点的",
    timestamp: t0 + 10_000,
  });
  assert.equal(sentPrompts.length, 2);
  assert.equal(sentPrompts[1][0].content, "STATIC_PREFIX_LOCKED");
  const depth2Msg2 = sentPrompts[1].find(
    (m, idx) => idx > 0 && m.role === "system" && String(m.content).includes("场景暗语")
  );
  assert.equal(depth2Msg2, undefined, "cooldownTurns should suppress repeated injection on turn 2");

  store.close();
});

test("4. v0.2.7 review polish: continuous cooldown_skip stays healthy (no stale false-positive), single-char lore keywords blocked & no old-topic resurfacing, and telemetry/drawer show mounted lorebook", async () => {
  // 4a. Continuous chatting all afternoon (5 hours of cooldown_skip) MUST NOT trigger stale
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "在桌边喝茶",
        next_wake_minutes: 60,
      }),
    }),
  });

  const morning = new Date("2026-12-17T10:00:00+08:00").getTime();
  let curNow = morning;
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-chat-all-day",
    nowFn: () => curNow,
  });

  // Initial wake at 10:00
  await worker.tick(curNow);
  assert.equal(worker.getWakeStatus(curNow).watchdogStatus, "healthy");

  // User chats right before each due auto wake for 5 hours -> SKIP_CHAT_COLLISION keeps heartbeat fresh and watchdog healthy
  for (let step = 1; step <= 5; step += 1) {
    const dueAt = worker.getWakeStatus(curNow).nextWakeAt || (curNow + 60 * 60_000);
    curNow = dueAt;
    worker.onUserMessage("u-chat-all-day", curNow - 2 * 60_000, { userText: `第 ${step} 轮连聊` });
    const tickRes = await worker.tick(curNow);
    assert.equal(tickRes.decision, "SKIP_CHAT_COLLISION");
  }
  const afternoonNow = curNow + 60_000;
  const afternoonStatus = worker.getWakeStatus(afternoonNow);
  assert.equal(afternoonStatus.watchdogStatus, "healthy", "continuous chat_collision_skip must keep watchdog healthy");
  assert.equal(afternoonStatus.watchdogReason, "");
  assert.ok(afternoonStatus.lastHeartbeatAt >= curNow);

  // If the scheduler timer truly stalls for 195 minutes (even if user chats once without tick), watchdog reports stale
  const stalledNow = curNow + 195 * 60_000;
  worker.onUserMessage("u-chat-all-day", stalledNow - 10_000, { userText: "定时器已停摆时的聊天" });
  const stalledStatus = worker.getWakeStatus(stalledNow);
  assert.equal(stalledStatus.watchdogStatus, "stale", "true scheduler stall > 180m must report stale");
  assert.match(stalledStatus.watchdogReason, /195/);

  // 4b. Single-char broad words are absent from default lorebook.json & rejected by loader; old topics never auto-resurface
  const defaultLore = loadLorebook(PROJECT_ROOT);
  for (const entry of defaultLore.entries) {
    for (const kw of entry.keywords) {
      assert.ok(
        Array.from(kw).length >= 2,
        `default lorebook keyword "${kw}" must be at least 2 chars (no broad single-char triggers)`
      );
      assert.notEqual(kw, "书");
      assert.notEqual(kw, "念");
    }
  }

  const tmpLoreDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v027-review-lore-"));
  fs.mkdirSync(path.join(tmpLoreDir, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpLoreDir, "config", "lorebook.json"),
    JSON.stringify({
      version: 1,
      scanTurns: 2,
      entries: [
        {
          id: "reading-scene",
          title: "睡前念书节奏",
          keywords: ["书", "念", "今晚念一段"],
          content: "进入睡前念书场合，节奏放缓。",
          cooldownTurns: 2,
          enabled: true,
        },
      ],
    })
  );

  const loadedFiltered = loadLorebook(tmpLoreDir);
  assert.deepEqual(loadedFiltered.entries[0].keywords, ["今晚念一段"]);

  const matcher = new LorebookMatcher({ projectRoot: tmpLoreDir });
  /** @type {Array<{ role: 'user'|'assistant', content: string }>} */
  const history = [];

  // Turn 1: mentions 「今晚念一段」 -> mounts
  history.push({ role: "user", content: "今晚念一段给我听" });
  const m1 = matcher.match({ sessionKey: "s-resurface", recentMessages: history, now: afternoonNow });
  assert.deepEqual(m1.matchedIds, ["reading-scene"]);
  assert.equal(m1.matchedEntries[0].title, "睡前念书节奏");
  assert.equal(m1.matchedEntries[0].matchedKeyword, "今晚念一段");
  history.push({ role: "assistant", content: "好，我轻声念一段。" });

  // Turn 2: normal follow-up mentioning broad single char 「书」 -> must NOT mount
  history.push({ role: "user", content: "这本书真不错" });
  const m2 = matcher.match({ sessionKey: "s-resurface", recentMessages: history, now: afternoonNow + 60_000 });
  assert.deepEqual(m2.matchedIds, []);
  history.push({ role: "assistant", content: "是呀。" });

  // Turn 3: another unrelated message -> must NOT mount
  history.push({ role: "user", content: "明天早起上班" });
  const m3 = matcher.match({ sessionKey: "s-resurface", recentMessages: history, now: afternoonNow + 120_000 });
  assert.deepEqual(m3.matchedIds, []);
  history.push({ role: "assistant", content: "早点休息。" });

  // Turn 4: cooldown (2 turns) has expired, user does NOT mention trigger phrase -> old topic must NOT auto-resurface
  history.push({ role: "user", content: "早安，今天天气不错" });
  const m4 = matcher.match({ sessionKey: "s-resurface", recentMessages: history, now: afternoonNow + 180_000 });
  assert.deepEqual(m4.matchedIds, []);
  history.push({ role: "assistant", content: "早安！" });

  // Turn 5: user explicitly says 「今晚念一段」 again -> re-mounts cleanly
  history.push({ role: "user", content: "今晚念一段新章节吧" });
  const m5 = matcher.match({ sessionKey: "s-resurface", recentMessages: history, now: afternoonNow + 240_000 });
  assert.deepEqual(m5.matchedIds, ["reading-scene"]);

  // 4c. /api/telemetry exposes active lorebook entries & WebUI drawer renders title/ID + matchedKeyword (or 当前未挂载)
  const tokenFile = path.join(tmpLoreDir, "webchat.token");
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
    llmRouter: new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => ({ content: "好呀。" }),
    }),
    wakeLoop: worker,
    projectRoot: tmpLoreDir,
    nowFn: () => afternoonNow,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    userId: "u-chat-all-day",
    tokenFile,
    store,
    chatEngine: engine,
    wakeLoop: worker,
    nowFn: () => afternoonNow,
  });

  // Before any hit: telemetry lorebook.active is empty
  const telBefore = await webchat._getTelemetrySnapshot(afternoonNow);
  assert.deepEqual(telBefore.lorebook.active, []);
  assert.equal(telBefore.lorebook.loadedCount, 1);

  // Trigger hit in ChatEngine -> telemetry lorebook.active shows title, id, matchedKeyword, reason
  await engine.handleInbound({
    eventId: "ev-tel-lore-1",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-chat-all-day",
    text: "今晚念一段吧",
    timestamp: afternoonNow,
  });
  const telAfterHit = await webchat._getTelemetrySnapshot(afternoonNow + 1000);
  assert.equal(telAfterHit.lorebook.active.length, 1);
  assert.equal(telAfterHit.lorebook.active[0].id, "reading-scene");
  assert.equal(telAfterHit.lorebook.active[0].title, "睡前念书节奏");
  assert.equal(telAfterHit.lorebook.active[0].matchedKeyword, "今晚念一段");
  assert.match(telAfterHit.lorebook.active[0].reason, /今晚念一段/);

  // Next unrelated turn clears active mounted lorebook
  await engine.handleInbound({
    eventId: "ev-tel-lore-2",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-chat-all-day",
    text: "晚安",
    timestamp: afternoonNow + 5000,
  });
  const telCleared = await webchat._getTelemetrySnapshot(afternoonNow + 6000);
  assert.deepEqual(telCleared.lorebook.active, []);

  // WebUI HTML contains #lorebookMountVal and resolveLorebookDisplay (zero CDN)
  const html = renderWebChatHtml({ personaName: "助手", appVersion: "0.2.7" });
  assert.ok(html.includes('id="lorebookMountVal"'));
  assert.ok(html.includes("场景暗语"));
  assert.ok(html.includes("当前未挂载"));
  assert.ok(!/https?:\/\/[^\s"'<>]*(?:cdn|googleapis|gstatic|unpkg|jsdelivr)/i.test(html));

  const fnMatch = html.match(/function resolveLorebookDisplay\(lorebook\)\s*\{[\s\S]*?\n\s{4}\}/);
  assert.ok(fnMatch, "expected resolveLorebookDisplay helper in webchat-ui.mjs");
  /** @type {any} */
  const sandbox = {};
  vm.runInNewContext(`${fnMatch[0]}; this.resolveLorebookDisplay = resolveLorebookDisplay;`, sandbox);

  const emptyUi = sandbox.resolveLorebookDisplay({ active: [] });
  assert.equal(emptyUi.mounted, false);
  assert.equal(emptyUi.emptyText, "当前未挂载");

  const mountedUi = sandbox.resolveLorebookDisplay(telAfterHit.lorebook);
  assert.equal(mountedUi.mounted, true);
  assert.equal(mountedUi.items.length, 1);
  assert.match(mountedUi.items[0].label, /睡前念书节奏/);
  assert.match(mountedUi.items[0].label, /reading-scene/);
  assert.match(mountedUi.items[0].reason, /今晚念一段/);

  store.close();
  fs.rmSync(tmpLoreDir, { recursive: true, force: true });
});

