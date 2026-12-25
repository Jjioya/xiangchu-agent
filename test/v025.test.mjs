// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import {
  WakeLoopWorker,
  MY_WAKE_SCHEDULE_TOOL_DEFINITION,
} from "../src/worker/wake-loop.mjs";
import { formatSelfPulseHint } from "../src/core/prompt-slot.mjs";
import { getBeijingDateParts } from "../src/core/clock.mjs";
import {
  createRuntimeConfigManager,
  validateRuntimeConfig,
} from "../src/core/config-loader.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import {
  DEFAULT_ADMIN_RPC_METHOD,
  mapCandidateKindToMemV2,
  buildMemV2SavePayload,
  computePayloadHash,
  runApproveCli,
} from "../tools/approve-memories.mjs";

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
    browser: {
      enabled: true,
      cdpUrl: "http://127.0.0.1:9222",
    },
    ...overrides,
  };
}

function makeSocketPath(tmpDir, name) {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\${name}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  }
  return path.join(tmpDir, `${name}.sock`);
}

test("1. v0.2.5 single-slot self wake: hard cap 1 (overwrite/replace), status/set/cancel return queuedWakeCount & times, range & quietHours guards, persists without changing SCHEMA_VERSION", () => {
  assert.equal(SCHEMA_VERSION, 8);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v025-ledger-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  let runtimeCfg = makeRuntimeConfig();

  const store = new SessionStore(dbPath);
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({ content: '{"action":"SILENT"}', usage: null }),
  });

  const baseNow = new Date("2026-06-10T14:00:00+08:00").getTime();

  try {
    const worker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "user1",
      nowFn: () => baseNow,
    });

    // Initial status: 0/1 queued
    const st0 = worker.handleSelfSchedule({ action: "status" }, { now: baseNow });
    assert.equal(st0.ok, true);
    assert.equal(st0.queuedWakeCount, 0);
    assert.equal(st0.nextWakeSource, "auto");
    assert.equal("previousScheduledAt" in st0, true);
    assert.equal("effectiveScheduledAt" in st0, true);

    // Reject out-of-range times (< 1m or > 24h)
    const tooSoon = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 0.2 },
      { now: baseNow }
    );
    assert.equal(tooSoon.ok, false);
    assert.equal(tooSoon.queuedWakeCount, 0);

    const tooFar = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 25 * 60 },
      { now: baseNow }
    );
    assert.equal(tooFar.ok, false);
    assert.equal(tooFar.queuedWakeCount, 0);

    // First set -> creates slot (queuedWakeCount = 1, replaced = false)
    const set1 = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 30, note: "提醒喝温水" },
      { now: baseNow }
    );
    assert.equal(set1.ok, true);
    assert.equal(set1.replaced, false);
    assert.equal(set1.queuedWakeCount, 1);
    assert.equal(set1.nextWakeSource, "self");
    assert.equal(set1.effectiveScheduledAt, baseNow + 30 * 60_000);
    assert.match(String(set1.summary), /已新建排期/);

    // Second set -> overwrites slot (hard cap 1, replaced = true, never stacks to 2)
    const set2 = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 90, note: "看看外卖到了没" },
      { now: baseNow }
    );
    assert.equal(set2.ok, true);
    assert.equal(set2.replaced, true);
    assert.equal(set2.queuedWakeCount, 1);
    assert.equal(set2.previousScheduledAt, baseNow + 30 * 60_000);
    assert.equal(set2.effectiveScheduledAt, baseNow + 90 * 60_000);
    assert.match(String(set2.summary), /已替换原有排期/);

    // Persisted to lightweight wake-ledger.json and survives restart
    const workerReloaded = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "user1",
      nowFn: () => baseNow,
    });
    const statusAfterReload = workerReloaded.getWakeStatus(baseNow);
    assert.equal(statusAfterReload.queuedWakeCount, 1);
    assert.equal(statusAfterReload.nextWakeSource, "self");
    assert.equal(statusAfterReload.customWake?.note, "看看外卖到了没");
    assert.equal(statusAfterReload.nextWakeAt, baseNow + 90 * 60_000);

    // Quiet hours guard: default quietHoursRespectSelfSchedule=true defers 23:00 to next morning 08:00
    const nightAtIso = "2026-06-10T23:00:00+08:00";
    const quietSet = workerReloaded.handleSelfSchedule(
      { action: "set", atIso: nightAtIso, note: "深夜测试" },
      { now: baseNow }
    );
    assert.equal(quietSet.ok, true);
    assert.equal(quietSet.deferredForQuietHours, true);
    const deferredParts = getBeijingDateParts(quietSet.effectiveScheduledAt);
    assert.equal(deferredParts?.day, 11);
    assert.equal(deferredParts?.hour, 8);
    assert.equal(deferredParts?.minute, 0);
    assert.match(String(quietSet.summary), /顺延/);

    // quietHoursRespectSelfSchedule=false allows explicit late-night self wake
    runtimeCfg = makeRuntimeConfig({
      wakeLoop: { ...runtimeCfg.wakeLoop, quietHoursRespectSelfSchedule: false },
    });
    const nightAllowed = workerReloaded.handleSelfSchedule(
      { action: "set", atIso: nightAtIso, note: "约定熬夜看球" },
      { now: baseNow }
    );
    assert.equal(nightAllowed.ok, true);
    assert.equal(nightAllowed.deferredForQuietHours, false);
    assert.equal(getBeijingDateParts(nightAllowed.effectiveScheduledAt)?.hour, 23);

    // Cancel clears slot back to 0/1 and restores auto schedule
    const cancelled = workerReloaded.handleSelfSchedule(
      { action: "cancel" },
      { now: baseNow }
    );
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.queuedWakeCount, 0);
    assert.equal(cancelled.nextWakeSource, "auto");
    assert.equal(cancelled.customWake, null);
    assert.ok(cancelled.effectiveScheduledAt > baseNow);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. v0.2.5 user message preserves active customWake, self wake bypasses cooldownMinutes with note and auto-clears to 0, cooldownMinutes hot-reloads", async () => {
  const store = new SessionStore(":memory:");
  let runtimeCfg = makeRuntimeConfig();
  /** @type {any[]} */
  const capturedPayloads = [];
  /** @type {any[]} */
  const spoken = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPayloads.push(String(messages[1].content));
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "刚泡好一杯热茶",
          next_wake_minutes: 60,
          message: "茶泡好了，别忘了喝点水呀。",
        }),
        usage: { prompt_tokens: 90 },
      };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    onProactiveSpeak: async (action) => {
      spoken.push(action);
      return true;
    },
  });

  try {
    const t1400 = new Date("2026-06-10T14:00:00+08:00").getTime();

    // She schedules a self wake for 14:20 (20 min from now) with a note
    const scheduled = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 20, note: "问问他开完会没有" },
      { now: t1400 }
    );
    assert.equal(scheduled.ok, true);
    assert.equal(scheduled.effectiveScheduledAt, t1400 + 20 * 60_000);

    // User sends a new message at 14:10 (only 10 min before her alarm; cooldown is 45 min!)
    const t1410 = t1400 + 10 * 60_000;
    worker.onUserMessage("user1", t1410, { userText: "我先去开个短会" });

    // Her customWake MUST NOT be overwritten by auto 45-min cooldown
    const stAt1410 = worker.getWakeStatus(t1410);
    assert.equal(stAt1410.queuedWakeCount, 1);
    assert.equal(stAt1410.nextWakeSource, "self");
    assert.equal(stAt1410.nextWakeAt, t1400 + 20 * 60_000);
    assert.equal(stAt1410.customWake?.note, "问问他开完会没有");

    // At 14:20 (only 10 min after user message), self wake fires cleanly with note!
    const t1420 = t1400 + 20 * 60_000;
    const wakeRes = await worker.tick(t1420);
    assert.equal(wakeRes.decision, "SPEAK");
    assert.equal(spoken.length, 1);
    assert.equal(capturedPayloads.length, 1);
    assert.match(capturedPayloads[0], /问问他开完会没有/);

    // After execution, customWake is auto-cleared (queuedWakeCount = 0), never loops, and lastWakeNote is preserved for follow-up continuity
    const stAfter = worker.getWakeStatus(t1420 + 1000);
    assert.equal(stAfter.queuedWakeCount, 0);
    assert.equal(stAfter.customWake, null);
    assert.equal(stAfter.nextWakeSource, "auto");
    assert.equal(stAfter.lastWakeOutcome, "spoken");
    assert.equal(stAfter.lastWakeSource, "self");
    assert.equal(stAfter.lastWakeNote, "问问他开完会没有");

    // Calling tick again 1 minute later must NOT loop-wake
    const again = await worker.tick(t1420 + 60_000);
    assert.notEqual(again.decision, "SPEAK");
    assert.equal(capturedPayloads.length, 1);

    // Hot-reload cooldownMinutes: set cooldownMinutes=10 (from 45), auto wake respects new 10m cooldown
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v025-hot-"));
    try {
      const cfgPath = path.join(tmpDir, "runtime.json");
      fs.writeFileSync(cfgPath, JSON.stringify(makeRuntimeConfig()), "utf8");
      const manager = createRuntimeConfigManager(cfgPath);
      assert.equal(manager.get().wakeLoop?.cooldownMinutes, 45);

      const updatedCfg = makeRuntimeConfig({
        wakeLoop: { ...makeRuntimeConfig().wakeLoop, cooldownMinutes: 10 },
      });
      fs.writeFileSync(cfgPath, JSON.stringify(updatedCfg), "utf8");
      manager.reload();
      assert.equal(manager.get().wakeLoop?.cooldownMinutes, 10);

      // Validation rejects > 120 minutes
      const badCheck = validateRuntimeConfig(
        makeRuntimeConfig({
          wakeLoop: { ...makeRuntimeConfig().wakeLoop, cooldownMinutes: 180 },
        })
      );
      assert.equal(badCheck.ok, false);

      runtimeCfg = manager.get();
      const t1600 = new Date("2026-06-10T16:00:00+08:00").getTime();
      worker.onUserMessage("user1", t1600, { userText: "回来了" });
      // At +5m (due since previous nextWakeAt was 15:20) -> skipped by activeChatSkipMinutes=10 (chat_collision_skip)
      const skip5 = await worker.tick(t1600 + 5 * 60_000);
      assert.equal(skip5.decision, "SKIP_CHAT_COLLISION");
      assert.equal(worker.getWakeStatus(t1600 + 5 * 60_000).lastWakeOutcome, "chat_collision_skip");
      // After collision reschedule -> fires auto wake
      const okLater = await worker.tick(skip5.nextWakeAt + 1000);
      assert.equal(okLater.decision, "SPEAK");
      manager.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    store.close();
  }
});

test("3. v0.2.5 Depth-2 concise selfPulse injection, readonly memory status treated as healthy online, and main chat my_wake_schedule tool call", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const tNow = new Date("2026-06-10T15:00:00+08:00").getTime();

  /** @type {any[]} */
  const capturedChatCalls = [];
  let chatCallIndex = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      if (role === "chat") {
        capturedChatCalls.push({ messages, tools: opts?.tools });
        chatCallIndex += 1;
        if (chatCallIndex === 1) {
          // Model invokes my_wake_schedule tool
          return {
            content: "",
            usage: { prompt_tokens: 120 },
            toolCalls: [
              {
                id: "call_wake_1",
                type: "function",
                function: {
                  name: "my_wake_schedule",
                  arguments: JSON.stringify({
                    action: "set",
                    minutesFromNow: 25,
                    note: "提醒他拉伸一下",
                  }),
                },
              },
            ],
          };
        }
        return {
          content: "好呀，等会儿我记着叫你起来活动一下。",
          usage: { prompt_tokens: 150 },
        };
      }
      return { content: '{"action":"SILENT"}', usage: { prompt_tokens: 50 } };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    nowFn: () => tNow,
  });

  // Mock memoryClient returning Plan A identity.role === "readonly"
  const fakeMemoryClient = /** @type {any} */ ({
    async status() {
      return {
        ok: true,
        configured: true,
        protocol: "ndjson",
        status: { ok: true, identity: { clientId: "xiangchu-agent", role: "readonly" } },
      };
    },
    async recallWithStatus() {
      return { ok: true, configured: true, items: ["喜欢喝热茶"] };
    },
    async recall() {
      return ["喜欢喝热茶"];
    },
  });

  const rollover = new RolloverCoordinator(store);
  const engine = new ChatEngine({
    staticConfig: /** @type {any} */ ({
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
      },
      ecosystem: { memory: { mode: "read_only", socketPath: "", tokenFile: "", owner: "assistant", namespace: "personal", persona: "assistant" } },
    }),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover,
    memoryClient: fakeMemoryClient,
    llmRouter,
    wakeLoop,
    cdpHealthProbe: async () => ({ ok: true, enabled: true }),
    nowFn: () => tNow,
  });

  try {
    // 1. Verify concise pulse formatting length (<= 96 chars)
    const samplePulse = formatSelfPulseHint({
      wakeEnabled: true,
      nextWakeAt: tNow + 25 * 60_000,
      nextWakeSource: "self",
      lastWakeAt: tNow - 30 * 60_000,
      lastWakeOutcome: "silent",
      queuedWakeCount: 1,
      wakeNote: "提醒他拉伸一下",
      cdpStatus: "online",
      bookCount: 2,
      memoryStatus: "online",
    });
    assert.ok(samplePulse.length >= 25 && samplePulse.length <= 96, `pulse length=${samplePulse.length}`);
    assert.match(samplePulse, /自排/);
    assert.match(samplePulse, /浏览器在线/);
    assert.match(samplePulse, /书架2本/);
    assert.match(samplePulse, /记忆库在线/);

    // 2. Run a chat turn that triggers my_wake_schedule
    const res = await engine.handleInbound({
      eventId: "ev_v025_1",
      channel: "webchat",
      channelChatId: "webchat:user1",
      userId: "user1",
      text: "25 分钟后叫我起来活动一下",
      timestamp: tNow,
    });
    assert.equal(res.status, "handled");
    assert.equal(capturedChatCalls.length, 2);

    // First call mounted MY_WAKE_SCHEDULE_TOOL_DEFINITION
    const toolNames = (capturedChatCalls[0].tools || []).map((t) => t.function.name);
    assert.ok(toolNames.includes(MY_WAKE_SCHEDULE_TOOL_DEFINITION.function.name));

    // Depth-2 in first call contains concise 作息与家里 line and treats readonly memory as 记忆库在线
    const depth2Msg = capturedChatCalls[0].messages.find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("作息与家里")
    );
    assert.ok(depth2Msg, "Depth-2 must contain 作息与家里 pulse");
    assert.match(String(depth2Msg.content), /浏览器在线/);
    assert.match(String(depth2Msg.content), /记忆库在线/);
    assert.doesNotMatch(String(depth2Msg.content), /记忆库离线/);

    // Tool result in second call explicitly includes queuedWakeCount=1 and times
    const toolMsg = capturedChatCalls[1].messages.find((m) => m.role === "tool" && m.name === "my_wake_schedule");
    assert.ok(toolMsg);
    const toolPayload = JSON.parse(String(toolMsg.content));
    assert.equal(toolPayload.ok, true);
    assert.equal(toolPayload.queuedWakeCount, 1);
    assert.equal(toolPayload.nextWakeSource, "self");
    assert.equal(toolPayload.effectiveScheduledAt, tNow + 25 * 60_000);

    // WakeLoop ledger now reflects the self-scheduled wake
    const wakeStatus = wakeLoop.getWakeStatus(tNow);
    assert.equal(wakeStatus.queuedWakeCount, 1);
    assert.equal(wakeStatus.customWake?.note, "提醒他拉伸一下");
  } finally {
    store.close();
  }
});

test("4. v0.2.5 /api/telemetry, drawer UI wake ledger fields (zero CDN, cooldown dedup), and host-manual.md preservation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v025-web-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const tNow = new Date("2026-06-10T15:00:00+08:00").getTime();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({ content: '{"action":"SILENT"}', usage: null }),
  });
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    nowFn: () => tNow,
  });
  wakeLoop.handleSelfSchedule(
    { action: "set", minutesFromNow: 30, note: "喝杯热水" },
    { now: tNow }
  );

  // Mock memoryClient returning Plan A readonly identity
  const fakeMemoryClient = /** @type {any} */ ({
    async status() {
      return {
        ok: true,
        configured: true,
        protocol: "ndjson",
        status: { ok: true, identity: { clientId: "xiangchu-agent", role: "readonly" } },
      };
    },
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    wakeLoop,
    memoryClient: fakeMemoryClient,
    runtimeConfigManager: { get: () => runtimeCfg },
    projectRoot: PROJECT_ROOT,
    nowFn: () => tNow,
  });

  try {
    await webchat.start(async () => {});
    const res = await fetch(`${webchat.getBaseUrl()}/api/telemetry`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.match(data.version, /^\d+\.\d+\.\d+/);
    assert.equal(data.wake.nextWakeSource, "self");
    assert.equal(data.wake.queuedWakeCount, 1);
    assert.equal(data.wake.customWake?.note, "喝杯热水");
    assert.equal(data.channels.memory.status, "online");

    // WebUI HTML checks: zero external CDN, new wake ledger elements, outcome translation & cooldown dedup
    const html = renderWebChatHtml({ agentId: "assistant" });
    assert.doesNotMatch(html, /https?:\/\/|src="\/\/|href="\/\//i, "WebUI must have zero external CDN links");
    assert.match(html, /id="wakeLastAtVal"/);
    assert.match(html, /id="wakeQueueVal"/);
    assert.match(html, /上次唤醒/);
    assert.match(html, /上次结果/);
    assert.match(html, /自排队列/);
    assert.match(html, /她自排/);
    assert.match(html, /自动节奏/);

    // Verify translateWakeOutcome + resolveWakeDisplayState via VM
    const fnMatch = html.match(
      /(function translateWakeAction[\s\S]*?function resolveWakeDisplayState[\s\S]*?\n    \})/
    );
    assert.ok(fnMatch);
    const sandbox = {};
    vm.runInNewContext(`${fnMatch[1]}\nthis.resolveWakeDisplayState = resolveWakeDisplayState;`, sandbox);
    const resolveWake = /** @type {any} */ (sandbox).resolveWakeDisplayState;
    const spokenOutcome = resolveWake({
      schedulerState: "running",
      schedulerLabel: "运行中",
      lastAction: "SPEAK",
      lastWakeOutcome: "spoken",
      interceptReason: "无",
    });
    assert.equal(spokenOutcome.lastActionText, "已开口");
    const silentOutcome = resolveWake({
      schedulerState: "running",
      schedulerLabel: "运行中",
      lastAction: "SILENT",
      lastWakeOutcome: "silent",
      interceptReason: "无",
    });
    assert.equal(silentOutcome.lastActionText, "静默");
    const cooldownDedup = resolveWake({
      schedulerState: "quiet_cooldown",
      schedulerLabel: "静默冷却",
      lastAction: "SKIP_COOLDOWN",
      lastWakeOutcome: "cooldown_skip",
      interceptReason: "距上次对话不足 45 分钟冷却",
    });
    assert.equal(cooldownDedup.showStateTag, false);
    assert.equal(cooldownDedup.showLastActionRow, false);

    // host-manual.md preserves line 32 browser rules + 3 Cookie rules and adds wake schedule guidance
    const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
    assert.match(manual, /浏览器只读翻阅规矩/);
    assert.match(manual, /复用登录态的三条规矩/);
    assert.match(manual, /作息知情与自主约醒/);
    assert.match(manual, /一次只挂一条/);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. v0.2.5 approve-memories.mjs defaults to save, runs 2-step NDJSON grant->save with full payload, maps fact->event, preserves source_quote on --summary/--reason & --dry-run", async () => {
  assert.equal(DEFAULT_ADMIN_RPC_METHOD, "save");
  assert.equal(mapCandidateKindToMemV2("fact"), "event");
  assert.equal(mapCandidateKindToMemV2("preference"), "preference");
  assert.equal(mapCandidateKindToMemV2("fact", "profile"), "profile");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v025-approve-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const adminTokenFile = path.join(tmpDir, "xiangchu-admin.token");
  fs.writeFileSync(adminTokenFile, "admin-ndjson-secret\n", "utf8");
  const socketPath = makeSocketPath(tmpDir, "xc-mem-v2-v025");

  const store = new SessionStore(dbPath);
  const cFact = store.addMemoryCandidate({
    id: "cand_fact_1",
    kind: "fact",
    dedupKey: "moved_to_hangzhou",
    summary: "旧摘要：搬家去杭州",
    sourceQuote: "我上个月刚搬到杭州西湖边住。",
    reason: "旧理由：常驻城市变更",
    createdAt: 1_700_000_100_000,
  });
  const cPref = store.addMemoryCandidate({
    id: "cand_pref_1",
    kind: "preference",
    dedupKey: "prefer_oolong",
    summary: "平时偏爱喝乌龙茶",
    sourceQuote: "我平时最爱喝凤凰单丛乌龙茶。",
    reason: "长期饮茶偏好",
    createdAt: 1_700_000_200_000,
  });
  store.close();

  /** @type {Array<{ id: number, method: string, params: any }>} */
  const receivedFrames = [];
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const frame = JSON.parse(line);
          receivedFrames.push(frame);
          if (frame.method === "hello") {
            socket.write(
              JSON.stringify({
                id: frame.id,
                ok: true,
                result: { ok: true, identity: { clientId: frame.params.clientId, role: "admin" } },
              }) + "\n"
            );
          } else if (frame.method === "grant") {
            socket.write(
              JSON.stringify({
                id: frame.id,
                ok: true,
                result: {
                  authorizationId: `auth_${frame.params.payloadHash.slice(0, 8)}`,
                  action: frame.params.action,
                  role: frame.params.role,
                },
              }) + "\n"
            );
          } else if (frame.method === "save") {
            if (!frame.params.authorizationId) {
              socket.write(JSON.stringify({ id: frame.id, ok: false, error: "missing authorizationId" }) + "\n");
            } else if (!frame.params.tier) {
              socket.write(JSON.stringify({ id: frame.id, ok: false, error: "invalid tier" }) + "\n");
            } else {
              socket.write(
                JSON.stringify({
                  id: frame.id,
                  ok: true,
                  result: { ok: true, id: "mem_saved_001", tier: frame.params.tier },
                }) + "\n"
              );
            }
          }
        }
        idx = buf.indexOf("\n");
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));

  try {
    // 1. --dry-run previews grant + save payload with updated summary/reason while preserving original source_quote
    /** @type {string[]} */
    const dryOut = [];
    const dryCode = await runApproveCli(
      [
        "--db",
        dbPath,
        "--socket",
        socketPath,
        "--approve",
        cFact.candidate.id,
        "--summary",
        "现居杭州西湖附近",
        "--reason",
        "长期居住地信息",
        "--dry-run",
      ],
      { writeOut: (l) => dryOut.push(l), writeErr: (l) => dryOut.push(`ERR:${l}`) }
    );
    assert.equal(dryCode, 0);
    const dryText = dryOut.join("\n");
    assert.match(dryText, /"rpcMethod": "save"/);
    assert.match(dryText, /"kind": "event"/);
    assert.match(dryText, /"tier": "archive"/);
    assert.match(dryText, /"body": "现居杭州西湖附近"/);
    assert.match(dryText, /"source_quote": "我上个月刚搬到杭州西湖边住。"/);
    assert.equal(receivedFrames.length, 0, "--dry-run must not send RPC frames");

    // 2. Real NDJSON approve: hello -> grant(save, admin, payloadHash) -> save(authorizationId, fullFields)
    const approveCode = await runApproveCli(
      [
        "--db",
        dbPath,
        "--approve",
        cFact.candidate.id,
        "--socket",
        socketPath,
        "--admin-token-file",
        adminTokenFile,
        "--summary",
        "现居杭州西湖附近",
        "--reason",
        "长期居住地信息",
        "--evidence-kind",
        "heard",
      ],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(approveCode, 0);
    assert.equal(receivedFrames.length, 3);
    assert.equal(receivedFrames[0].method, "hello");
    assert.equal(receivedFrames[0].params.clientId, "xiangchu-admin");
    assert.equal(receivedFrames[0].params.token, "admin-ndjson-secret");

    // Verify grant frame
    const grantFrame = receivedFrames[1];
    assert.equal(grantFrame.method, "grant");
    assert.equal(grantFrame.params.action, "save");
    assert.equal(grantFrame.params.role, "admin");
    const expectedPayload = buildMemV2SavePayload(cFact.candidate, {
      summary: "现居杭州西湖附近",
      reason: "长期居住地信息",
      evidenceKind: "heard",
    });
    const expectedHash = computePayloadHash(expectedPayload);
    assert.equal(grantFrame.params.payloadHash, expectedHash);

    // Verify save frame has authorizationId + full required fields + fact->event + preserved source_quote
    const saveFrame = receivedFrames[2];
    assert.equal(saveFrame.method, "save");
    assert.equal(saveFrame.params.authorizationId, `auth_${expectedHash.slice(0, 8)}`);
    assert.equal(saveFrame.params.kind, "event");
    assert.equal(saveFrame.params.tier, "archive");
    assert.equal(saveFrame.params.body, "现居杭州西湖附近");
    assert.equal(saveFrame.params.source, "user_explicit");
    assert.equal(saveFrame.params.context, "chat");
    assert.equal(saveFrame.params.privacy, "normal");
    assert.equal(saveFrame.params.sensitivity, "normal");
    assert.equal(saveFrame.params.importance, 0.7);
    assert.equal(saveFrame.params.confidence, 0.9);
    assert.equal(saveFrame.params.source_quote, "我上个月刚搬到杭州西湖边住。");
    assert.equal(saveFrame.params.reason, "长期居住地信息");

    // 3. Approve preference candidate -> kind stays "preference"
    const prefCode = await runApproveCli(
      [
        "--db",
        dbPath,
        "--approve",
        cPref.candidate.id,
        "--socket",
        socketPath,
        "--admin-token-file",
        adminTokenFile,
        "--evidence-kind",
        "heard",
      ],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(prefCode, 0);
    assert.equal(receivedFrames.length, 6);
    assert.equal(receivedFrames[5].method, "save");
    assert.equal(receivedFrames[5].params.kind, "preference");
    assert.equal(receivedFrames[5].params.body, "平时偏爱喝乌龙茶");

    // Verify DB marked approved
    const verifyStore = new SessionStore(dbPath);
    assert.equal(verifyStore.getMemoryCandidate("cand_fact_1")?.status, "approved");
    assert.equal(verifyStore.getMemoryCandidate("cand_pref_1")?.status, "approved");
    verifyStore.close();

    // Also verify ReadOnlyMemoryClient.status() handles role="readonly" as ok=true
    const roSocketPath = makeSocketPath(tmpDir, "xc-mem-ro-v025");
    const roTokenFile = path.join(tmpDir, "xiangchu-agent.token");
    fs.writeFileSync(roTokenFile, "ro-chat-token\n", "utf8");
    const roServer = net.createServer((sock) => {
      let b = "";
      sock.on("data", (c) => {
        b += Buffer.from(c).toString("utf8");
        let idx = b.indexOf("\n");
        while (idx !== -1) {
          const ln = b.slice(0, idx).trim();
          b = b.slice(idx + 1);
          if (ln) {
            const f = JSON.parse(ln);
            if (f.method === "hello") {
              sock.write(JSON.stringify({ id: f.id, ok: true, result: { ok: true, identity: { role: "readonly" } } }) + "\n");
            } else if (f.method === "status") {
              sock.write(JSON.stringify({ id: f.id, ok: true, result: { ok: true, identity: { clientId: "xiangchu-agent", role: "readonly" } } }) + "\n");
            }
          }
          idx = b.indexOf("\n");
        }
      });
    });
    await new Promise((resolve) => roServer.listen(roSocketPath, () => resolve(undefined)));
    try {
      const roClient = new ReadOnlyMemoryClient({
        mode: "read_only",
        protocol: "ndjson",
        socketPath: roSocketPath,
        tokenFile: roTokenFile,
        clientId: "xiangchu-agent",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      });
      const st = await roClient.status();
      assert.equal(st.ok, true);
      assert.equal(st.status?.identity?.role, "readonly");
    } finally {
      await new Promise((resolve) => roServer.close(() => resolve(undefined)));
    }
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
