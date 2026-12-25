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
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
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

test("1. v0.2.10 two-round tool loop: second-round DSML/XML tool call after first tool result executes cleanly and returns natural reply", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const baseNow = new Date("2026-12-17T17:40:00+08:00").getTime();

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter: new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => ({
        content: JSON.stringify({ action: "SILENT", activity: "看书", next_wake_minutes: 60 }),
      }),
    }),
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v0210-loop",
    nowFn: () => baseNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  // Round 1: structured call to my_wake_schedule(status)
  // Round 2: model wants to check history too via DSML fallback!
  // Round 3: natural language reply after 2nd tool result
  let step = 0;
  /** @type {Array<{ hasTools: boolean, msgCount: number }>} */
  const callMeta = [];
  const chatRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages, opts) => {
      step += 1;
      callMeta.push({
        hasTools: Array.isArray(opts?.tools) && opts.tools.length > 0,
        msgCount: messages.length,
      });
      if (step === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_r1",
              type: "function",
              function: {
                name: "my_wake_schedule",
                arguments: JSON.stringify({ action: "status" }),
              },
            },
          ],
        };
      }
      if (step === 2) {
        return {
          content:
            '< | DSML | function_calls >< | DSML | invoke name="my_wake_schedule" >< | DSML | parameter name="action" string="true" >history< / | DSML | parameter >< / | DSML | invoke >< / | DSML | function_calls >',
        };
      }
      return { content: "我刚又顺手翻了一下排期历史，刚才那次确实排上了。" };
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
    nowFn: () => baseNow,
    logger: { info() {}, warn() {}, error() {} },
  });

  const res = await engine.handleInbound({
    eventId: "ev-2round-1",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-v0210-loop",
    text: "你看看刚才排期历史",
    timestamp: baseNow,
  });

  assert.equal(res.status, "handled");
  assert.equal(step, 3);
  assert.equal(callMeta[0].hasTools, true);
  assert.equal(callMeta[1].hasTools, true, "second LLM call must still allow tools for round 2");
  assert.equal(callMeta[2].hasTools, true, "third LLM call still allows tools under 4-round cap");
  assert.equal(res.action?.text, "我刚又顺手翻了一下排期历史，刚才那次确实排上了。");

  store.close();
});

test("2. v0.2.10 unresolved tool markup beyond 2-round cap triggers degraded fallback AND logs sanitized console.error + records UNRESOLVED_TOOL_MARKUP in recentErrors", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const baseNow = new Date("2026-12-17T17:43:00+08:00").getTime();

  /** @type {string[]} */
  const errorLogs = [];
  const captureLogger = {
    log() {},
    info() {},
    warn() {},
    error: (/** @type {string} */ msg) => errorLogs.push(String(msg)),
  };

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter: new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => ({
        content: JSON.stringify({ action: "SILENT", activity: "看书", next_wake_minutes: 60 }),
      }),
    }),
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v0210-cap",
    nowFn: () => baseNow,
    logger: captureLogger,
  });

  // Model keeps emitting DSML on round 1, round 2, AND round 3 (exceeding 2-round cap)
  let step = 0;
  const dsmlWithSecret =
    '< | DSML | function_calls >< | DSML | invoke name="my_wake_schedule" >< | DSML | parameter name="action" string="true" >history< / | DSML | parameter >< / | DSML | invoke >< / | DSML | function_calls >';
  const chatRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      step += 1;
      return { content: dsmlWithSecret };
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
    nowFn: () => baseNow,
    logger: captureLogger,
  });

  const res = await engine.handleInbound({
    eventId: "ev-2round-cap",
    channel: "webchat",
    channelChatId: "webchat:default",
    userId: "u-v0210-cap",
    text: "查一下",
    timestamp: baseNow,
  });

  assert.equal(res.status, "system_notice");
  assert.equal(step, 6);
  assert.equal(res.action?.type, "system");
  assert.ok(!String(res.action?.text || "").includes("刚才查东西那一下没调起来"), "must not use hardcoded ghostwriting");
  assert.ok(!String(res.action?.text || "").includes("DSML"), "must not leak DSML");

  const unresolvedLog = errorLogs.find((l) => l.startsWith("[chat-engine/unresolved-tool-markup] "));
  assert.ok(unresolvedLog, "expected [chat-engine/unresolved-tool-markup] error log");
  const parsedLog = JSON.parse(unresolvedLog.replace("[chat-engine/unresolved-tool-markup] ", ""));
  assert.equal(parsedLog.event, "unresolved_tool_markup");
  assert.equal(parsedLog.stage, "post_tool_loop");
  assert.equal(parsedLog.toolRounds, 4);
  assert.equal(parsedLog.maxToolRounds, 4);
  assert.equal(parsedLog.eventId, "ev-2round-cap");
  assert.equal(parsedLog.channel, "webchat");
  assert.equal(parsedLog.rawLength, dsmlWithSecret.length);
  assert.equal(parsedLog.markupType, "dsml");
  assert.ok(!unresolvedLog.includes("function_calls"), "must not print raw body content");

  const hist = wakeLoop.handleSelfSchedule({ action: "history" }, { now: baseNow });
  const recorded = hist.recentErrors?.find((e) => e.code === "UNRESOLVED_TOOL_MARKUP");
  assert.ok(recorded, "expected UNRESOLVED_TOOL_MARKUP in recentErrors");
  assert.equal(recorded.scope, "chat-engine");
  assert.match(recorded.message, /post_tool_loop/);

  store.close();
});

test("3. v0.2.10 drawer UI shows lastWakeSource beside outcome, /api/telemetry exposes lastWakeSource, and host-manual.md documents recentEvents/recentErrors", async () => {
  const html = renderWebChatHtml({ personaName: "助手", appVersion: "0.2.10" });
  const fnMatch = html.match(
    /(function translateWakeAction[\s\S]*?function resolveWakeDisplayState[\s\S]*?\n    \})/
  );
  assert.ok(fnMatch, "Could not locate resolveWakeDisplayState in webchat-ui.mjs");
  const sandbox = {};
  vm.runInNewContext(`${fnMatch[1]}\nthis.resolveWakeDisplayState = resolveWakeDisplayState;`, sandbox);
  const resolveWake = /** @type {(w: any) => any} */ (sandbox).resolveWakeDisplayState;

  const selfSilent = resolveWake({
    schedulerState: "running",
    schedulerLabel: "运行中",
    lastWakeOutcome: "silent",
    lastWakeSource: "self",
    interceptReason: "无",
  });
  assert.equal(selfSilent.lastActionText, "静默 · 她自排");

  const autoCool = resolveWake({
    schedulerState: "running",
    schedulerLabel: "运行中",
    lastWakeOutcome: "cooldown_skip",
    lastWakeSource: "auto",
    interceptReason: "无",
  });
  assert.equal(autoCool.lastActionText, "冷却跳过 · 自动节奏");

  // /api/telemetry exposes lastWakeSource
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v0210-tel-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const baseNow = new Date("2026-12-17T17:45:00+08:00").getTime();
  const worker = new WakeLoopWorker({
    store,
    llmRouter: new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => ({
        content: JSON.stringify({ action: "SILENT", activity: "泡茶", next_wake_minutes: 60 }),
      }),
    }),
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v0210-tel",
    nowFn: () => baseNow,
    logger: { info() {}, warn() {}, error() {} },
  });
  worker.handleSelfSchedule({ action: "set", minutesFromNow: 1, note: "测试来源" }, { now: baseNow - 60_000 });
  await worker.tick(baseNow);

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "u-v0210-tel",
    store,
    wakeLoop: worker,
    nowFn: () => baseNow,
    runtimeConfigManager: /** @type {any} */ ({ get: () => runtimeCfg }),
  });
  await webchat.start(async () => {});
  try {
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    const res = await fetch(`${webchat.getBaseUrl()}/api/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const data = /** @type {any} */ (await res.json());
    assert.match(data.version, /^\d+\.\d+\.\d+/);
    assert.equal(data.wake.lastWakeSource, "self");
    assert.equal(data.wake.lastWakeOutcome, "silent");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // host-manual.md includes recentEvents / recentErrors self-inspection note
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.match(manual, /recentEvents/);
  assert.match(manual, /recentErrors/);
});
