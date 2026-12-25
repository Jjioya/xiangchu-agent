// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

const PHASE3C_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-phase3c-test-"));
after(() => fs.rmSync(PHASE3C_TEST_TMP_DATA, { recursive: true, force: true }));

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { buildLateNightAmbientHint } from "../src/core/prompt-slot.mjs";
import { getBeijingDateParts } from "../src/core/clock.mjs";
import {
  PrivateWorkspace,
  checkPrivateWorkspaceIsolation,
} from "../src/core/private-workspace.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import { FishAudioTtsPipeline } from "../src/audio/tts-pipeline.mjs";
import { WakeLoopWorker, detectSleepSignal } from "../src/worker/wake-loop.mjs";
import {
  MaterialStashWorker,
  isWeeklyReportOrArticle,
} from "../src/worker/material-stash.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";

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
    session: {
      unifiedConversation: true,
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
      maxLingeringNotes: 2,
      lingeringNoteTtlDays: 7,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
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
      lateNightHintStartHour: 22,
      lateNightHintStartMinute: 30,
      watchdogGraceMinutes: 10,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
    },
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: path.join(PHASE3C_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
    ...overrides,
  };
}

function makeStaticConfig() {
  return {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: true,
        appId: "app",
        appSecret: "sec",
        connectionMode: /** @type {'websocket'} */ ("websocket"),
        eventDedupTtlHours: 24,
      },
      webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
    },
    ecosystem: {
      memory: {
        mode: /** @type {'read_only'} */ ("read_only"),
        socketPath: "",
        tokenFile: "",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
    },
  };
}

function makePipeOrSocketPath(tmpDir) {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-mem-3c-${crypto.randomUUID()}`;
  }
  return path.join(tmpDir, "memory.sock");
}

test("Cross-channel unifiedConversation routes Feishu and WebChat into one shared timeline when enabled, and isolates when disabled", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({ session: { unifiedConversation: true } });

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const captured = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      captured.push(structuredClone(messages));
      return { content: "接住了！", usage: { prompt_tokens: 120 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        socketPath: "",
        tokenFile: "",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: { info() {}, warn() {}, error() {} } }
    ),
    llmRouter,
  });

  try {
    const baseTs = new Date(2026, 6, 10, 14, 0, 0).getTime();
    // 1. Feishu turn with channel-specific userId -> routed to unified staticConfig.userId
    const rFeishu = await engine.handleInbound({
      eventId: "ev_uni_fs_1",
      channel: "feishu",
      channelChatId: "chat_123",
      userId: "feishu_ou_999",
      text: "刚在飞书上买了两杯拿铁",
      timestamp: baseTs,
    });
    // 2. WebChat follow-up -> seamlessly shares same sessionId & sees Feishu message in prompt
    const rWeb = await engine.handleInbound({
      eventId: "ev_uni_wc_1",
      channel: "webchat",
      channelChatId: "wc:default",
      userId: "web_user_1",
      text: "我切到电脑网页继续聊",
      timestamp: baseTs + 5000,
    });

    assert.equal(rFeishu.sessionId, rWeb.sessionId);
    const webPromptText = captured[1].map((m) => String(m.content || "")).join("\n");
    assert.match(webPromptText, /刚在飞书上买了两杯拿铁/);

    // 3. When unifiedConversation = false -> channels route to separate sessions
    runtimeCfg.session.unifiedConversation = false;
    const rFsIso = await engine.handleInbound({
      eventId: "ev_iso_fs_1",
      channel: "feishu",
      channelChatId: "chat_123",
      userId: "user1",
      text: "飞书独立会话",
      timestamp: baseTs + 10_000,
    });
    const rWcIso = await engine.handleInbound({
      eventId: "ev_iso_wc_1",
      channel: "webchat",
      channelChatId: "wc:default",
      userId: "user1",
      text: "网页独立会话",
      timestamp: baseTs + 15_000,
    });
    assert.notEqual(rFsIso.sessionId, rWcIso.sessionId);
  } finally {
    store.close();
  }
});

test("Honest failure notices inject explicit system hints for xiangchu-mem unavailable, ask_butler failure, and Fish Audio TTS fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-honest-"));
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音条暂不支持",
      outboundTtsEnabled: true,
      fishTts: {
        apiKey: "test-key",
        model: "s3-pro-free",
        referenceId: "ref_1",
        speed: 0.95,
        format: "opus",
      },
    },
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 3,
      timeoutMs: 5000,
      allowedReadDirs: [],
      outputDir: path.join(tmpDir, "out"),
      mcpServers: [],
    },
  });

  // Unreachable xiangchu-mem (configured socket + missing token -> ok=false)
  const memoryClient = new ReadOnlyMemoryClient(
    {
      mode: "read_only",
      socketPath: path.join(tmpDir, "missing.sock"),
      tokenFile: path.join(tmpDir, "missing.token"),
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    },
    { logger: { info() {}, warn() {}, error() {} } }
  );

  // Failing Fish Audio TTS pipeline
  const ttsPipeline = new FishAudioTtsPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    audioDir: path.join(tmpDir, "audio"),
    fetchImpl: /** @type {any} */ (async () => new Response("upstream down", { status: 503 })),
    logger: { info() {}, warn() {}, error() {} },
  });

  // Failing ButlerRunner
  const failingButler = /** @type {any} */ ({
    async run() {
      return {
        ok: false,
        summary: "副驾查库超时",
        outputFiles: [],
        error: "MCP timeout 5000ms",
      };
    },
  });

  /** @type {Array<{ messages: import('../src/types.mjs').PromptMessage[], tools: any }>} */
  const chatPrompts = [];
  let turnIndex = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages, opts) => {
      chatPrompts.push({ messages: structuredClone(messages), tools: opts?.tools });
      turnIndex += 1;
      if (turnIndex === 1) {
        // Trigger ask_butler
        return {
          content: "",
          usage: { prompt_tokens: 100 },
          toolCalls: [
            {
              id: "call_fail_1",
              type: "function",
              function: {
                name: "ask_butler",
                arguments: JSON.stringify({ task: "查一下那份报告" }),
              },
            },
          ],
        };
      }
      if (turnIndex === 2) {
        // Return [voice: 温柔] so TTS triggers & fails (HTTP 503)
        return {
          content: "[voice: 温柔] 抱歉刚才没查成。",
          usage: { prompt_tokens: 150 },
        };
      }
      return {
        content: "嗯，刚才语音也没发出去，只能打字跟你说啦。",
        usage: { prompt_tokens: 160 },
      };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient,
    llmRouter,
    ttsPipeline,
    butlerRunner: failingButler,
    projectRoot: tmpDir,
  });

  try {
    const t0 = new Date(2026, 6, 10, 15, 0, 0).getTime();
    const res1 = await engine.handleInbound({
      eventId: "ev_honest_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "帮我查一下那份报告",
      timestamp: t0,
    });

    // 1. Main chat STILL only mounts ask_butler
    assert.equal(chatPrompts[0].tools.length, 1);
    assert.equal(chatPrompts[0].tools[0].function.name, "ask_butler");

    // 2. xiangchu-mem unavailable injected into turn 1 Depth-2 prompt
    const firstPromptText = chatPrompts[0].messages.map((m) => String(m.content || "")).join("\n");
    assert.match(firstPromptText, /xiangchu-mem.*不可用/);

    // 3. ask_butler failure injected explicitly as system message into turn 1 follow-up prompt
    const followUpSystems = chatPrompts[1].messages
      .filter((m) => m.role === "system")
      .map((m) => String(m.content || ""))
      .join("\n");
    assert.match(followUpSystems, /后台查阅失败/);
    assert.match(followUpSystems, /MCP timeout 5000ms/);

    // 4. Fish Audio TTS 503 degraded cleanly to text AND marked degradedFromVoice
    assert.equal(res1.action?.type, "text");
    assert.equal(res1.action?.text, "抱歉刚才没查成。");
    assert.equal(res1.action?.degradedFromVoice, true);
    assert.match(String(res1.action?.degradeReason || ""), /503/);

    // 5. Next turn receives honest Fish Audio TTS failure notice in Depth-2
    await engine.handleInbound({
      eventId: "ev_honest_2",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "怎么发成文字啦？",
      timestamp: t0 + 5000,
    });
    const turn2Text = chatPrompts[2].messages.map((m) => String(m.content || "")).join("\n");
    assert.match(turn2Text, /Fish Audio TTS 合成失败/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("PrivateWorkspace enforces isolation from stickers, blocks Feishu uploads, and butler mounts read-only recall_memory", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-priv-"));
  const privDir = path.join(tmpDir, "private-ws");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });

  // Verify isolation check rejects overlapping paths
  assert.equal(checkPrivateWorkspaceIsolation(privDir, stickersDir).isolated, true);
  assert.equal(checkPrivateWorkspaceIsolation(privDir, path.join(privDir, "剪贴本")).isolated, false);

  const privWs = new PrivateWorkspace({
    getConfig: () => ({ dir: privDir, sharedWorkspaceReadOnly: false }),
    getStickersDir: () => stickersDir,
    projectRoot: tmpDir,
  });
  const ensured = privWs.ensureStructure();
  assert.equal(ensured.ok, true);
  if (!ensured.ok) throw new Error("unexpected");
  assert.ok(fs.existsSync(ensured.dirs.notebook));
  assert.ok(fs.existsSync(ensured.dirs.scrapbook));
  assert.ok(fs.existsSync(ensured.dirs.diary));

  const noteWrite = privWs.writeNoteFile("diary", "secret.md", "PRIVATE_DIARY_SECRET_XYZ");
  assert.equal(noteWrite.ok, true);
  if (!noteWrite.ok) throw new Error("unexpected");

  // FeishuChannel hard-blocks uploading any file inside privateWorkspace.dir
  let feishuUploadAttempted = false;
  const feishu = new FeishuChannel({
    appId: "app",
    appSecret: "sec",
    mappedUserId: "user1",
    butlerOutputDir: privDir, // even if misconfigured, privateWorkspace guard MUST block!
    privateWorkspaceDir: privDir,
    fetchImpl: /** @type {any} */ (async (url) => {
      const s = String(url);
      if (s.includes("tenant_access_token")) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok", expire: 3600 }));
      }
      if (s.includes("/im/v1/files") || s.includes("/im/v1/images")) {
        feishuUploadAttempted = true;
      }
      return new Response(JSON.stringify({ code: 0 }));
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  await feishu.send("chat_chat", {
    type: "file",
    text: "",
    filePath: noteWrite.filePath,
    fileName: "secret.md",
  });
  assert.equal(feishuUploadAttempted, false);

  // Butler mounts read-only recall_memory against mock xiangchu-mem socket
  const sockPath = makePipeOrSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "ro.token");
  fs.writeFileSync(tokenFile, "ro-tok-3c\n", "utf8");
  const memServer = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [{ content: "去年秋天一起去看过银杏" }] }));
  });
  await new Promise((resolve) => memServer.listen(sockPath, () => resolve(undefined)));

  const memClient = new ReadOnlyMemoryClient({
    mode: "read_only",
    protocol: "http",
    socketPath: sockPath,
    tokenFile,
    owner: "assistant",
    namespace: "personal",
    persona: "assistant",
  });

  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, outputDir: path.join(tmpDir, "out") }),
    memoryClient: memClient,
    privateWorkspace: privWs,
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    const names = tools.map((t) => t.function.name);
    assert.equal(names.includes("recall_memory"), true);
    assert.equal(names.includes("list_private_workspace"), true);
    assert.equal(names.includes("read_private_note"), true);

    const recallRes = await bus.callTool("recall_memory", { query: "银杏" }, ctx);
    assert.equal(recallRes.ok, true);
    assert.match(recallRes.content, /去年秋天一起去看过银杏/);

    const readPriv = await bus.callTool("read_private_note", { relPath: "日记/secret.md" }, ctx);
    assert.equal(readPriv.ok, true);
    assert.match(readPriv.content, /PRIVATE_DIARY_SECRET_XYZ/);
    assert.equal(readPriv.outputFile, undefined);
  } finally {
    await new Promise((resolve) => memServer.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Lingering notes mentioned_count state machine (1st cooldown -> next day 2nd -> auto-archive still searchable) and Milestones day-before/same-day Depth-2 hint", async () => {
  const store = new SessionStore(":memory:");
  try {
    // --- Lingering Notes state machine ---
    const day1Morning = new Date(2026, 6, 10, 10, 0, 0).getTime();
    const { record: note } = store.addLingeringNote("上次你说想换一把机械键盘", day1Morning, 7);
    assert.equal(note.mentioned_count, 0);
    assert.equal(note.status, "active");

    // 0 mentions -> mentionable immediately
    assert.equal(store.listMentionableLingeringNotes(day1Morning, 5).length, 1);

    // 1st mention -> enters cooldown on same day
    const after1 = store.markLingeringNoteMentioned(note.id, day1Morning);
    assert.equal(after1?.mentioned_count, 1);
    assert.equal(after1?.status, "active");
    const day1Afternoon = day1Morning + 3 * 60 * 60 * 1000;
    assert.equal(store.listMentionableLingeringNotes(day1Afternoon, 5).length, 0);

    // Next day -> eligible to naturally mention one more time
    const day2Morning = new Date(2026, 6, 11, 10, 0, 0).getTime();
    assert.equal(store.listMentionableLingeringNotes(day2Morning, 5).length, 1);

    // 2nd mention -> auto-archives immediately (no longer proactively mentioned, but searchable!)
    const after2 = store.markLingeringNoteMentioned(note.id, day2Morning);
    assert.equal(after2?.mentioned_count, 2);
    assert.equal(after2?.status, "archived");
    const day3Morning = new Date(2026, 6, 12, 10, 0, 0).getTime();
    assert.equal(store.listMentionableLingeringNotes(day3Morning, 5).length, 0);
    const searched = store.searchLingeringNotes("机械键盘");
    assert.equal(searched.length, 1);
    assert.equal(searched[0].status, "archived");

    // Expired note also auto-archives while remaining searchable
    const { record: expNote } = store.addLingeringNote("想看那部老电影", day1Morning, 2);
    const after3Days = day1Morning + 3 * 24 * 60 * 60 * 1000;
    assert.equal(store.listMentionableLingeringNotes(after3Days, 5).length, 0);
    assert.equal(store.getLingeringNote(expNote.id)?.status, "archived");
    assert.equal(store.searchLingeringNotes("老电影").length, 1);

    // --- Milestones: ONLY day-before or same-day, yearly recurring ---
    store.addMilestone({
      title: "小默生日",
      month: 10,
      day: 1,
      recurring: true,
      note: "喜欢抹茶蛋糕",
    });

    const sep29 = new Date(2026, 8, 29, 12, 0, 0).getTime();
    const sep30 = new Date(2026, 8, 30, 12, 0, 0).getTime();
    const oct01 = new Date(2026, 9, 1, 12, 0, 0).getTime();
    const oct02 = new Date(2026, 9, 2, 12, 0, 0).getTime();
    const nextYearSep30 = new Date(2027, 8, 30, 12, 0, 0).getTime();

    assert.equal(store.listUpcomingMilestones(sep29).length, 0);
    const mTomorrow = store.listUpcomingMilestones(sep30);
    assert.equal(mTomorrow.length, 1);
    assert.equal(mTomorrow[0].timing, "tomorrow");
    assert.match(mTomorrow[0].hint, /明天是小默生日/);

    const mToday = store.listUpcomingMilestones(oct01);
    assert.equal(mToday.length, 1);
    assert.equal(mToday[0].timing, "today");
    assert.match(mToday[0].hint, /今天是小默生日/);

    assert.equal(store.listUpcomingMilestones(oct02).length, 0);
    assert.equal(store.listUpcomingMilestones(nextYearSep30).length, 1);
  } finally {
    store.close();
  }
});

test("Real presence_state, Watchdog overdue detection, late-night soft hint (no forced [voice: 轻声]), dynamic goodnight sleep lock, and 02:30 AM instant reply", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-presence-sleep-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    wakeLoop: {
      ...makeRuntimeConfig().wakeLoop,
      modelProfile: "worker",
    },
  });

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const chatPrompts = [];
  let wakeWorkerCalls = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages) => {
      if (role === "worker") {
        wakeWorkerCalls += 1;
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "在台灯下翻《夜航船小记》",
            next_wake_minutes: 60,
          }),
          usage: { prompt_tokens: 60 },
        };
      }
      chatPrompts.push(structuredClone(messages));
      return { content: "刚才在台灯下看书呢，你还没睡呀？", usage: { prompt_tokens: 120 } };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    logger: { info() {}, warn() {}, error() {} },
  });

  let fakeNow = new Date("2026-07-10T16:00:00+08:00").getTime();
  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        socketPath: "",
        tokenFile: "",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: { info() {}, warn() {}, error() {} } }
    ),
    llmRouter,
    wakeLoop,
    nowFn: () => fakeNow,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    wakeLoop,
  });

  await webchat.start();
  try {
    // 1. Background wakeLoop tick writes real presence_state + lastWakeAt + nextWakeAt
    const tick1 = await wakeLoop.tick(fakeNow);
    assert.equal(tick1.decision, "SILENT");
    assert.equal(tick1.lastWakeAt, fakeNow);
    assert.equal(tick1.nextWakeAt, fakeNow + 60 * 60_000);
    assert.equal(store.getPresenceState("user1")?.activity, "在台灯下翻《夜航船小记》");

    // 2. Watchdog detects overdue wake (past nextWakeAt + 10m grace)
    const wdNotOverdue = wakeLoop.checkWatchdog(fakeNow + 65 * 60_000);
    assert.equal(wdNotOverdue.overdue, false);
    const wdOverdue = wakeLoop.checkWatchdog(fakeNow + 75 * 60_000);
    assert.equal(wdOverdue.overdue, true);
    assert.equal(wdOverdue.missedCount, 1);

    // 3. WebChat header status & slide-out drawer + /api/status display wake info cleanly
    const base = webchat.getBaseUrl();
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="topStatusText"/);
    assert.match(html, /id="wakeNextVal"/);
    assert.match(html, /下次唤醒/);
    const statusRes = await fetch(`${base}/api/status`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    const statusData = /** @type {any} */ (await statusRes.json());
    assert.equal(statusData.wakeStatus.lastWakeAt, fakeNow);
    assert.equal(statusData.wakeStatus.nextWakeAt, fakeNow + 60 * 60_000);

    // 4. User asks "在干嘛" at 21:15 -> Depth-2 faithfully reads real presence_state from wakeLoop
    fakeNow = new Date("2026-07-10T21:15:00+08:00").getTime();
    await engine.handleInbound({
      eventId: "ev_presence_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "在干嘛呢？",
      timestamp: fakeNow,
    });
    const prompt1Text = chatPrompts[0].map((m) => String(m.content || "")).join("\n");
    assert.match(prompt1Text, /在台灯下翻《夜航船小记》/);
    // 21:15 is before 22:30 -> NO late-night hint
    assert.equal(buildLateNightAmbientHint(fakeNow, runtimeCfg.wakeLoop), "");

    // 5. Dynamic goodnight sleep lock: user says "好困，晚安先睡了" at 21:20 (before 23:00!)
    assert.equal(detectSleepSignal("好困，晚安先睡了"), true);
    assert.equal(detectSleepSignal("昨晚没睡好"), false);
    fakeNow = new Date("2026-07-10T21:20:00+08:00").getTime();
    await engine.handleInbound({
      eventId: "ev_sleep_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "好困，晚安先睡了",
      timestamp: fakeNow,
    });
    const wakeStateLocked = store.getWakeState("user1");
    assert.ok(wakeStateLocked && wakeStateLocked.sleep_lock_until > fakeNow);
    const lockParts = getBeijingDateParts(wakeStateLocked.sleep_lock_until);
    assert.equal(lockParts?.day, 11);
    assert.equal(lockParts?.hour, 8);
    assert.equal(lockParts?.minute, 30);

    // Background proactive wake at 22:15 MUST be silenced by dynamic sleep lock (no LLM call)
    const callsBeforeLock = wakeWorkerCalls;
    const lockedTick = await wakeLoop.tick(new Date("2026-07-10T22:15:00+08:00").getTime());
    assert.equal(lockedTick.decision, "SKIP_SLEEP_LOCK");
    assert.equal(wakeWorkerCalls, callsBeforeLock);

    // 6. Late-night 02:30 AM: user actively sends a message -> replies IMMEDIATELY + soft time hint WITHOUT forced [voice: 轻声]
    const lateNightTs = new Date("2026-07-11T02:30:00+08:00").getTime();
    fakeNow = lateNightTs;
    const lateRes = await engine.handleInbound({
      eventId: "ev_late_230am",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "半夜醒了喝口水",
      timestamp: lateNightTs,
    });
    assert.equal(lateRes.status, "handled");
    assert.ok(lateRes.action?.text);
    const latePromptText = chatPrompts[2].map((m) => String(m.content || "")).join("\n");
    assert.match(latePromptText, /02:30/);
    assert.match(latePromptText, /夜深了/);
    // CRITICAL: NEVER hardcode or mandate [voice: 轻声] in the ambient hint
    const lateHint = buildLateNightAmbientHint(lateNightTs, runtimeCfg.wakeLoop);
    assert.equal(lateHint.includes("[voice:"), false);
    assert.equal(lateHint.includes("轻声]"), false);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Time Machine FTS5 searches past sealed sessions on-demand via butler (never auto-injected) and MaterialStash rejects weekly reports/articles", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-fts-stash-"));
  const privDir = path.join(tmpDir, "private");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    privateWorkspace: { dir: privDir },
  });

  try {
    // 1. Seed a sealed past session with unique keywords
    const oldTs = new Date(2026, 6, 1, 18, 0, 0).getTime();
    const oldSess = store.createSession("user1", oldTs);
    store.appendMessage(oldSess.session_id, "user", "去年冬天在哈尔滨松花江边吃马迭尔冰棍太爽了", oldTs);
    store.appendMessage(oldSess.session_id, "assistant", "大冷天吃冰棍确实带劲！", oldTs + 1000);
    store.setSessionStatus(oldSess.session_id, "sealed");

    // 2. Direct FTS5 Time Machine search finds both >=3 char Chinese terms and 2-char terms
    const hits3 = store.searchHistoryTimeMachine("马迭尔冰棍");
    assert.equal(hits3.length, 1);
    assert.match(hits3[0].content, /哈尔滨松花江/);

    const hits2 = store.searchHistoryTimeMachine("冰棍");
    assert.ok(hits2.length >= 1);

    // 3. Butler mounts search_past_conversations tool and retrieves sealed history
    const bus = new LightweightMcpBus({
      getButlerConfig: () => runtimeCfg.butler,
      store,
      projectRoot: tmpDir,
      logger: { info() {}, warn() {}, error() {} },
    });
    const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    assert.equal(tools.some((t) => t.function.name === "search_past_conversations"), true);

    const ftsToolRes = await bus.callTool("search_past_conversations", { query: "松花江" }, ctx);
    assert.equal(ftsToolRes.ok, true);
    assert.match(ftsToolRes.content, /马迭尔冰棍/);

    // 4. Normal ChatEngine turn NEVER auto-injects old sealed session content (绝不主动翻旧账)
    /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
    const normalPrompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (role, messages) => {
        if (role === "chat") {
          normalPrompts.push(structuredClone(messages));
          return { content: "今天吃面条呀。", usage: { prompt_tokens: 80 } };
        }
        // Mock worker trying to write a forbidden weekly report!
        return {
          content: JSON.stringify({
            keywords: ["哈尔滨", "本周总结"],
            raw_fragments: [
              "本周总结：一、完成了很多事情。二、下周计划继续努力。",
              "松花江边吃马迭尔冰棍",
            ],
          }),
          usage: { prompt_tokens: 90 },
        };
      },
    });

    const engine = new ChatEngine({
      staticConfig: makeStaticConfig(),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "STATIC" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: new ReadOnlyMemoryClient(
        {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
        { logger: { info() {}, warn() {}, error() {} } }
      ),
      llmRouter,
    });

    const curTs = new Date(2026, 6, 12, 12, 0, 0).getTime();
    await engine.handleInbound({
      eventId: "ev_no_dig_up_past",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "午饭吃什么好",
      timestamp: curTs,
    });
    const normalText = normalPrompts[0].map((m) => String(m.content || "")).join("\n");
    assert.equal(normalText.includes("马迭尔冰棍"), false);

    // 5. Weekly MaterialStashWorker strictly rejects weekly-report/article prose and stores ONLY raw fragments & keywords
    assert.equal(isWeeklyReportOrArticle("本周总结：工作进展顺利，下周计划如下"), true);
    assert.equal(isWeeklyReportOrArticle("傍晚在江边吹了半小时风，顺手买了烤红薯"), false);

    store.addFragment("雨后路边的栀子花香", curTs - 1000, 3);
    const privWs = new PrivateWorkspace({
      getConfig: () => ({ dir: privDir, sharedWorkspaceReadOnly: false }),
      projectRoot: tmpDir,
    });
    const stashWorker = new MaterialStashWorker({
      store,
      llmRouter,
      privateWorkspace: privWs,
    });

    const stashRes = await stashWorker.runWeeklyStash(curTs);
    assert.equal(stashRes.ok, true);
    assert.equal(stashRes.skipped, false);
    assert.ok(stashRes.rejectedProseCount >= 2); // rejected "本周总结" keyword and weekly report paragraph!
    assert.ok(stashRes.record);
    assert.equal(
      stashRes.record.raw_fragments.some((f) => /本周总结|下周计划/.test(f)),
      false
    );
    assert.equal(
      stashRes.record.raw_fragments.includes("松花江边吃马迭尔冰棍"),
      true
    );
    assert.ok(stashRes.record.keywords.includes("哈尔滨"));
    assert.equal(stashRes.record.keywords.includes("本周总结"), false);
    assert.ok(stashRes.record.note_file_path && fs.existsSync(stashRes.record.note_file_path));

    // Written private notebook markdown contains raw fragments & keywords, NO weekly report prose
    const noteContent = fs.readFileSync(stashRes.record.note_file_path, "utf8");
    assert.match(noteContent, /攒料盒/);
    assert.match(noteContent, /松花江边吃马迭尔冰棍/);
    assert.equal(noteContent.includes("下周计划"), false);

    // Weekly idempotency: second run in same week skips cleanly
    const stashRes2 = await stashWorker.runWeeklyStash(curTs + 3600_000);
    assert.equal(stashRes2.skipped, true);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
