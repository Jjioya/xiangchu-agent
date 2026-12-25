// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import {
  formatDepth2Content,
  formatSelfPulseHint,
} from "../src/core/prompt-slot.mjs";
import {
  formatDepth2ClockLine,
  MAX_DEPTH2_CLOCK_LINE_CHARS,
} from "../src/core/clock.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
} from "../src/worker/wake-loop.mjs";
import {
  SelfInspector,
  PromptSnapshotStore,
  InMemoryLogBuffer,
} from "../src/core/self-inspector.mjs";
import {
  renderWebChatHtml,
  resolveOutboundCleaningDisplay,
  mergeDiagnosticsList,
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
        apiKey: "sk-mock-chat-secret-123456",
        model: "mock-chat",
        stripHistoryThinking: true,
      },
      worker: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "sk-mock-worker-secret-123456",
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
      cooldownMinutes: 25,
      quietHoursRespectSelfSchedule: true,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
    },
    butler: { enabled: true },
    ...overrides,
  };
}

function makeStaticConfig() {
  return {
    userId: "u-v0219",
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

test("1. v0.2.19 deferredByInbound truly distinguishes 自动 vs 顺延 vs 自排 in clock.mjs and formatSelfPulseHint()", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const t0 = new Date(2026, 11, 18, 9, 0, 0).getTime();
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "在整理书桌",
        next_wake_minutes: 60,
      }),
    }),
  });
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-defer",
    nowFn: () => t0,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    // 1a. Normal SILENT tick schedules 60m auto -> autoDeferredByInbound === false -> 自动
    await wakeLoop.tick(t0);
    const stAuto = wakeLoop.getWakeStatus(t0 + MINUTE_MS);
    assert.equal(stAuto.nextWakeSource, "auto");
    assert.equal(stAuto.autoDeferredByInbound, false);
    const lineAuto = formatDepth2ClockLine({
      nowMs: t0 + MINUTE_MS,
      nextWakeAt: stAuto.nextWakeAt,
      nextWakeSource: stAuto.nextWakeSource,
      deferredByInbound: stAuto.autoDeferredByInbound,
      wakeEnabled: true,
    });
    assert.ok(lineAuto.includes("自动"), `expected 自动, got: ${lineAuto}`);
    const pulseAuto = formatSelfPulseHint({
      wakeEnabled: true,
      nextWakeAt: stAuto.nextWakeAt,
      nextWakeSource: stAuto.nextWakeSource,
      deferredByInbound: stAuto.autoDeferredByInbound,
    });
    assert.ok(pulseAuto.includes("(自动)"), `expected (自动), got: ${pulseAuto}`);

    // 1b. v0.3.0: Inbound user message NEVER defers auto wake -> clock & pulse cleanly show 自动 (no 顺延)
    const beforeUserNext = stAuto.nextWakeAt;
    wakeLoop.onUserMessage("u-defer", t0 + 10 * MINUTE_MS, { userText: "早安" });
    const stAfterUser = wakeLoop.getWakeStatus(t0 + 10 * MINUTE_MS);
    assert.equal(stAfterUser.nextWakeSource, "auto");
    assert.equal(stAfterUser.nextWakeAt, beforeUserNext);
    assert.equal(stAfterUser.autoDeferredByInbound, false);
    const lineAfterUser = formatDepth2ClockLine({
      nowMs: t0 + 10 * MINUTE_MS,
      nextWakeAt: stAfterUser.nextWakeAt,
      nextWakeSource: stAfterUser.nextWakeSource,
      wakeEnabled: true,
    });
    assert.ok(lineAfterUser.includes("自动"), `expected 自动, got: ${lineAfterUser}`);
    assert.equal(lineAfterUser.includes("顺延"), false);
    const pulseAfterUser = formatSelfPulseHint({
      wakeEnabled: true,
      nextWakeAt: stAfterUser.nextWakeAt,
      nextWakeSource: stAfterUser.nextWakeSource,
    });
    assert.ok(pulseAfterUser.includes("(自动)"), `expected (自动), got: ${pulseAfterUser}`);
    assert.equal(pulseAfterUser.includes("顺延"), false);

    // 1c. Self schedule -> 自排 (autoDeferredByInbound === false)
    wakeLoop.handleSelfSchedule(
      { action: "set", minutesFromNow: 30, note: "提醒喝水" },
      { now: t0 + 11 * MINUTE_MS }
    );
    const stSelf = wakeLoop.getWakeStatus(t0 + 11 * MINUTE_MS);
    assert.equal(stSelf.nextWakeSource, "self");
    assert.equal(stSelf.autoDeferredByInbound, false);
    const lineSelf = formatDepth2ClockLine({
      nowMs: t0 + 11 * MINUTE_MS,
      nextWakeAt: stSelf.nextWakeAt,
      nextWakeSource: stSelf.nextWakeSource,
      deferredByInbound: stSelf.autoDeferredByInbound,
      wakeEnabled: true,
    });
    assert.ok(lineSelf.includes("自排"), `expected 自排, got: ${lineSelf}`);
    const pulseSelf = formatSelfPulseHint({
      wakeEnabled: true,
      nextWakeAt: stSelf.nextWakeAt,
      nextWakeSource: stSelf.nextWakeSource,
      deferredByInbound: stSelf.autoDeferredByInbound,
    });
    assert.ok(pulseSelf.includes("(自排)"), `expected (自排), got: ${pulseSelf}`);
  } finally {
    store.close();
  }
});

test("2. v0.2.19 prompt-slot.mjs reuses MAX_DEPTH2_CLOCK_LINE_CHARS (120) without 80-char truncation and uses authoritative prefix", () => {
  assert.equal(MAX_DEPTH2_CLOCK_LINE_CHARS, 120);
  const longClockLine =
    "12-18 周五 10:10｜距对方13分钟｜前次互动13分钟｜距己开口14分钟｜上次实醒08:00:28静默(最近10:07:25冷却跳过)/下次10:55顺延";
  assert.ok(longClockLine.length > 80 && longClockLine.length <= 120);

  const depth2 = formatDepth2Content(
    { currentDateTime: longClockLine },
    DEPTH_CFG
  );
  assert.ok(depth2.content);
  assert.ok(
    depth2.content.includes(`- 当前时间（本轮以此为准，不依赖历史锚点）: ${longClockLine}`),
    `expected authoritative prefix and full 120-char line without 80-char clipping, got: ${depth2.content}`
  );
});

test("3. v0.2.19 webchat-ui.mjs unifies branch-3 copy, deduplicates diagnostics by eventId, shows #last6, and has zero external CDN", () => {
  const clean = resolveOutboundCleaningDisplay({
    rawLength: 20,
    cleanLength: 20,
    hadThinking: false,
    hadToolCallMarkup: false,
    ranToolLoop: false,
    hadStickerTag: false,
    hadVoiceTag: false,
  });
  assert.equal(clean.summaryLabel, "原文直出");
  assert.equal(clean.detailText, "原文直出 · 20 字");
  assert.equal(clean.drawerText, "原文直出 · 20 字");

  // Deduplication by eventId
  let list = [];
  list = mergeDiagnosticsList(list, { eventId: "webchat-evt-112233", channel: "webchat", v: 1 });
  list = mergeDiagnosticsList(list, { eventId: "webchat-evt-112233", channel: "webchat", v: 2 });
  assert.equal(list.length, 1);
  assert.equal(list[0].v, 2);
  list = mergeDiagnosticsList(list, { eventId: "webchat-evt-445566", channel: "webchat", v: 3 });
  assert.equal(list.length, 2);

  // HTML checks: unified copy, upsertDiagnosticsItem, #shortEvId, zero external CDN
  const html = renderWebChatHtml("assistant");
  assert.equal(html.includes("原样出站"), false);
  assert.ok(html.includes("原文直出 · "));
  assert.ok(html.includes("upsertDiagnosticsItem"));
  assert.ok(html.includes('slice(-6)'));
  assert.equal(/https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com)/i.test(html), false);
});

test("4. v0.2.19 wake-loop.mjs readingBooksNotice, consecutiveSilentCount / sinceLastAssistantMsg, no nudging wording, cooldownMinutes=25", async () => {
  const now = new Date(2026, 11, 18, 11, 0, 0).getTime();
  const prompt = buildWakePromptContext({
    now,
    wakeSource: "auto",
    lastUserMsgAt: now - 50 * MINUTE_MS,
    lastAssistantMsgAt: now - 48 * MINUTE_MS,
    lastWakeAt: now - 60 * MINUTE_MS,
    consecutiveSilentCount: 3,
    readingBooks: [{ title: "小王子", chapterIndex: 2, paragraphIndex: 4 }],
    proactiveRemainingToday: 18,
  });
  const userText = String(prompt[1].content);
  assert.match(userText, /未翻开正文前不编造具体情节/);
  assert.match(userText, /《小王子》/);
  assert.match(userText, /距你上次说话：48分钟/);

  // Verify no nudging / quota wording injected into prompt
  const sysText = String(prompt[0].content);
  assert.equal(/60%|70%|别总静默|多开口|主动聊几句/i.test(sysText), false);
  assert.equal(/60%|70%|别总静默|多开口|主动聊几句/i.test(userText), false);

  // End-to-end consecutiveSilentCount increments on SILENT and resets to 0 on SPEAK
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  assert.equal(runtimeCfg.wakeLoop.cooldownMinutes, 25);
  const snapshotStore = new PromptSnapshotStore();
  let step = 0;
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      step += 1;
      if (step <= 2) {
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "在看窗外",
            next_wake_minutes: 60,
          }),
        };
      }
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "刚泡好茶",
          next_wake_minutes: 60,
          message: "刚泡了一壶乌龙，你下午忙完没？",
        }),
      };
    },
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-silent-cnt",
    snapshotStore,
    onProactiveSpeak: async () => true,
    nowFn: () => now,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    await worker.tick(now);
    assert.equal(worker.getWakeStatus(now).consecutiveSilentCount, 1);

    await worker.tick(now + 65 * MINUTE_MS);
    assert.equal(worker.getWakeStatus(now + 65 * MINUTE_MS).consecutiveSilentCount, 2);

    await worker.tick(now + 130 * MINUTE_MS);
    assert.equal(worker.getWakeStatus(now + 130 * MINUTE_MS).consecutiveSilentCount, 0);

    // Snapshot store captured all 3 wake ticks (getSnapshots returns latest 1 by default + wakeCount=3)
    const snaps = snapshotStore.getSnapshots("wake");
    assert.equal(snaps.wakeCount, 3);
    assert.equal(snaps.wake?.length, 1);
    assert.equal(snaps.wake?.[0].outcome, "spoken");
  } finally {
    store.close();
  }
});

test("5. v0.2.19 ChatEngine mounts ONLY ask_butler / my_wake_schedule / inspect_self, executes inspect_self directly, and host-manual.md synced", async () => {
  const manualText = fs.readFileSync(
    path.join(PROJECT_ROOT, "config", "host-manual.md"),
    "utf8"
  );
  assert.ok(
    manualText.includes(
      "- 念书节奏：对方想听书或睡前念一段时，自然放慢节奏、按完整段落朗读，必要时附带 [voice: 温柔]；不需要等场景暗语命中。"
    )
  );
  assert.ok(manualText.includes("inspect_self"));
  assert.ok(
    manualText.includes("平时闲聊别往外掉文件名、字段名、行号和工程词，只有对方主动问排查细节时才原样报出。")
  );

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  const now = new Date(2026, 11, 18, 12, 0, 0).getTime();
  const logBuffer = new InMemoryLogBuffer();
  const snapshotStore = new PromptSnapshotStore();

  /** @type {Array<{ tools?: any[], messages: any[] }>} */
  const capturedCalls = [];
  let callNum = 0;
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages, opts) => {
      capturedCalls.push({ tools: opts?.tools, messages });
      callNum += 1;
      if (callNum === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_inspect_1",
              type: "function",
              function: {
                name: "inspect_self",
                arguments: JSON.stringify({ action: "manifest" }),
              },
            },
          ],
        };
      }
      return { content: "我自己看了一眼，一切都在正常运转。" };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-v0219",
    snapshotStore,
    nowFn: () => now,
    logger: { info() {}, warn() {}, error() {} },
  });
  const selfInspector = new SelfInspector({
    projectRoot: PROJECT_ROOT,
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    store,
    wakeLoop,
    logBuffer,
    snapshotStore,
    nowFn: () => now,
  });
  const fakeButler = /** @type {any} */ ({
    run: async () => ({ ok: true, summary: "ok", outputFiles: [] }),
  });
  const engine = new ChatEngine({
    store,
    llmRouter,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({ endpoint: "", mode: "read_only" }),
    staticConfig: makeStaticConfig(),
    staticPrefixMessages: Object.freeze([
      Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_CORE" }),
    ]),
    getRuntimeConfig: () => runtimeCfg,
    projectRoot: PROJECT_ROOT,
    wakeLoop,
    selfInspector,
    snapshotStore,
    butlerRunner: fakeButler,
    nowFn: () => now,
    logger: { info() {}, warn() {}, error() {} },
  });
  selfInspector.attachRuntime({ chatEngine: engine });

  try {
    const res = await engine.handleInbound({
      eventId: "ev-v0219-inspect",
      channel: "webchat",
      channelChatId: "webchat:u-v0219",
      userId: "u-v0219",
      text: "你自查一下自己的能力边界吧",
      timestamp: now,
    });
    assert.equal(res.status, "handled");

    // Verify mounted tools are strictly the 3 lightweight tools (no write/shell tools)
    const toolNames = (capturedCalls[0].tools || []).map((t) => t.function.name);
    assert.deepEqual(toolNames, ["ask_butler", "my_wake_schedule", "inspect_self"]);

    // Verify inspect_self returned raw manifest directly in tool message
    const toolMsg = capturedCalls[1].messages.find((m) => m.role === "tool" && m.name === "inspect_self");
    assert.ok(toolMsg);
    const parsedTool = JSON.parse(String(toolMsg.content));
    assert.equal(parsedTool.ok, true);
    assert.equal(parsedTool.action, "manifest");
    assert.equal(parsedTool.readOnly, true);
    assert.match(parsedTool.version, /^\d+\.\d+\.\d+/);

    // Verify chat prompt snapshot was recorded with outboundCleaning and NO static persona or full history
    const snapRes = selfInspector.inspect({ action: "prompt_snapshot", kind: "chat" });
    assert.equal(snapRes.ok, true);
    assert.equal(snapRes.chat.length, 1);
    assert.equal(snapRes.chat[0].eventId, "ev-v0219-inspect");
    assert.ok(snapRes.chat[0].depth2Text.includes("当前时间（本轮以此为准，不依赖历史锚点）: "));
    assert.equal(snapRes.chat[0].outboundCleaning?.ranToolLoop, true);
    assert.equal(JSON.stringify(snapRes.chat[0]).includes("STATIC_CORE"), false);
    assert.equal(JSON.stringify(snapRes.chat[0]).includes("你自查一下自己的能力边界吧"), false);

    // Verify inspect_self raw return value is strictly ephemeral: NEVER saved to messages table or next turn history!
    const savedMessages = store.getSessionMessages(res.sessionId || "");
    const allSaved = savedMessages.map((m) => m.content).join("\n");
    assert.equal(allSaved.includes("inspect_self"), false);
    assert.equal(allSaved.includes("serverHardReadOnly"), false);
    assert.equal(allSaved.includes("humanConfirmationWriteOps"), false);

    // Turn 2: confirm next turn's promptMessages contains ZERO inspect_self raw payload from turn 1
    await engine.handleInbound({
      eventId: "ev-v0219-turn2",
      channel: "webchat",
      channelChatId: "webchat:u-v0219",
      userId: "u-v0219",
      text: "那就好，歇会儿吧",
      timestamp: now + 60_000,
    });
    const turn2PromptText = JSON.stringify(capturedCalls[2].messages);
    assert.equal(turn2PromptText.includes("serverHardReadOnly"), false);
    assert.equal(turn2PromptText.includes("humanConfirmationWriteOps"), false);
  } finally {
    store.close();
  }
});
