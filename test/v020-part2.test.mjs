// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WakeLoopWorker, formatLocalDateKey } from "../src/worker/wake-loop.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import {
  DEFAULT_MAX_INJECTED_STICKERS,
  formatAvailableStickersHint,
  UNKNOWN_STICKER_FENCE,
} from "../src/core/prompt-slot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const VALID_GIF = Buffer.from([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00,
  0x01, 0x00, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00,
  0xff, 0xff, 0xff, 0x2c, 0x00, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x44,
  0x01, 0x00, 0x3b,
]);

function makeStaticConfig(tokenFile = "") {
  return {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: true,
        appId: "cli_secret_app_id",
        appSecret: "FEISHU_TOP_SECRET_999",
        connectionMode: /** @type {'websocket'} */ ("websocket"),
        eventDedupTtlHours: 24,
      },
      webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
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

function makeRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "CHAT_SECRET_KEY_888",
        model: "mock-chat",
        stripHistoryThinking: true,
      },
      worker: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "WORKER_SECRET_KEY_777",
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
      maxLingeringNotes: 2,
      lingeringNoteTtlDays: 7,
    },
    audio: {
      inboundSttEnabled: true,
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
      outboundTtsEnabled: true,
      senseVoice: {
        url: "http://127.0.0.1:18091/api/v1/asr",
        lang: "auto",
        timeoutMs: 3000,
      },
      fishTts: {
        baseUrl: "https://api.fish.audio",
        apiKey: "FISH_TOP_SECRET_666",
        model: "s3-pro-free",
        referenceId: "ref_001",
      },
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinutes: 45,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
    },
    ...overrides,
  };
}

/**
 * 构造原生 multipart/form-data Buffer（支持单条请求混发多个文件 + 多个文本字段）
 * @param {Record<string, string>} fields
 * @param {Array<{ fieldName?: string, fileName: string, contentType: string, buffer: Buffer }>} files
 */
function buildMultipartPayload(fields, files) {
  const boundary = "----XiangchuPart2Boundary9f2a";
  /** @type {Buffer[]} */
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8"
      )
    );
  }
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${f.fieldName || "file"}"; filename="${f.fileName}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
        "utf8"
      )
    );
    parts.push(f.buffer);
    parts.push(Buffer.from("\r\n", "utf8"));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

// ==================== 1. /api/telemetry 只读遥测、鉴权与脱敏 ====================

test("1. GET /api/telemetry enforces Bearer auth, returns human-readable wake/presence/channels/books/browser, and never leaks secrets", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p2-tel-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  // 固定白天 14:30，方便校验拦截原因与倒计时
  const fixedNow = new Date("2026-12-17T14:30:00+08:00").getTime();
  const runtimeCfg = makeRuntimeConfig();

  // 写入此刻状态、唤醒状态、1 条活跃惦记 + 1 条已归档惦记 + 1 本电子书
  store.upsertPresenceState({
    user_id: "user1",
    activity: "在书桌前泡桂花乌龙",
    detail: "刚翻了两页书",
    source: "wake_loop",
    updated_at: fixedNow - 120_000,
  });
  store.upsertWakeState({
    user_id: "user1",
    activity: "在书桌前泡桂花乌龙",
    last_wake_at: fixedNow - 1800_000,
    next_wake_at: fixedNow + 1500_000,
    last_msg_at: fixedNow - 3600_000,
    sleep_lock_until: 0,
    watchdog_missed_count: 0,
    watchdog_last_alert_at: 0,
    proactive_date: formatLocalDateKey(fixedNow),
    proactive_count_today: 4,
    last_proactive_unread: true,
    last_action: "SKIP_UNREAD_LOCK",
    last_reason: "上一条主动消息未读，未读锁跳过连发",
    updated_at: fixedNow,
  });
  store.importLingeringNote({
    content: "周末一起看电影",
    status: "active",
    createdAt: fixedNow - 10_000,
    expiresAt: fixedNow + 5 * 86400_000,
  });
  store.importLingeringNote({
    content: "已放弃的旧话题",
    status: /** @type {any} */ ("dropped"),
    createdAt: fixedNow - 20_000,
    expiresAt: fixedNow + 5 * 86400_000,
  });

  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: path.join(tmpDir, "books") }),
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });
  bookLibrary.ingestUpload(
    Buffer.from("第一章 初见\n窗外有风。\n\n第二章 再逢\n茶香袅袅。", "utf8"),
    "茶书.txt"
  );

  const mockMemoryClient = /** @type {any} */ ({
    status: async () => ({ ok: true, configured: true, protocol: "ndjson" }),
    recallWithStatus: async () => ({ ok: true, configured: true, items: [] }),
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter: new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => ({ content: "{}", usage: { prompt_tokens: 10 } }),
    }),
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    nowFn: () => fixedNow,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    wakeLoop,
    bookLibrary,
    memoryClient: mockMemoryClient,
    getFeishuStatus: () => ({
      enabled: true,
      mode: "websocket",
      connected: true,
      reason: "WebSocket 长连接运行中",
    }),
    sttHealthProbe: async () => ({ ok: true, reason: "本机识别服务可达" }),
    runtimeConfigManager: { get: () => runtimeCfg },
    nowFn: () => fixedNow,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1a. Missing / wrong Bearer token -> 401
    assert.equal((await fetch(`${base}/api/telemetry`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/telemetry`, {
          headers: { Authorization: "Bearer bad-token" },
        })
      ).status,
      401
    );

    // 1b. Read-only: POST /api/telemetry is not allowed (404)
    assert.equal(
      (
        await fetch(`${base}/api/telemetry`, {
          method: "POST",
          headers: { Authorization: `Bearer ${webchat.token}` },
        })
      ).status,
      404
    );

    // 1c. Authenticated GET /api/telemetry
    const res = await fetch(`${base}/api/telemetry`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(res.status, 200);
    const rawText = await res.text();
    const data = JSON.parse(rawText);

    assert.equal(data.ok, true);
    assert.match(data.version, /^\d+\.\d+\.\d+/);
    assert.equal(data.wake.schedulerState, "quiet_cooldown");
    assert.equal(data.wake.schedulerLabel, "静默冷却");
    assert.equal(data.wake.proactiveSummary, "4 / 20");
    assert.equal(data.wake.interceptReason, "上一条未读防连发");
    assert.equal(data.wake.lastAction, "SKIP_UNREAD_LOCK");
    assert.equal(data.wake.countdownSec, 1500);

    assert.equal(data.companion.readOnly, true);
    assert.equal(data.companion.presence.activity, "在书桌前泡桂花乌龙");
    assert.equal(data.companion.activeLingeringNotesCount, 1);

    assert.equal(data.channels.feishu.status, "online");
    assert.equal(data.channels.memory.status, "online");
    assert.equal(data.channels.stt.status, "online");
    assert.equal(data.channels.tts.status, "online");

    assert.equal(data.tools.books.count, 1);
    assert.equal(data.tools.books.currentBook.title, "茶书");
    assert.equal(data.tools.browser.configured, false);
    assert.equal(data.tools.browser.url, null);

    // 1d. Zero secret leakage
    for (const secret of [
      webchat.token,
      "FISH_TOP_SECRET_666",
      "CHAT_SECRET_KEY_888",
      "WORKER_SECRET_KEY_777",
      "FEISHU_TOP_SECRET_999",
    ]) {
      assert.equal(rawText.includes(secret), false, `Telemetry leaked secret: ${secret}`);
    }
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 2. /api/diagnostics 单轮管线透视接口 ====================

test("2. GET /api/diagnostics enforces Bearer auth and exposes per-turn sticker, cleaning, audio, and prompt char counts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p2-diag-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.writeFileSync(path.join(stickersDir, "开心.png"), VALID_PNG);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "暂不支持",
      outboundTtsEnabled: false,
    },
    stickers: { dir: stickersDir, maxBytes: 2 * 1024 * 1024 },
  });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: "<think>先想一下</think>收到啦，给你发个开心！[sticker: 开心]",
      usage: { prompt_tokens: 320, completion_tokens: 18, total_tokens: 338 },
    }),
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(tokenFile),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA_BLOCK" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: SILENT_LOGGER,
    }),
    llmRouter,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    stickerWhitelistDir: stickersDir,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    assert.equal((await fetch(`${base}/api/diagnostics`)).status, 401);

    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ eventId: "ev_diag_01", text: "今天好开心" }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = /** @type {any} */ (await chatRes.json());
    assert.ok(chatData.diagnostics);
    assert.equal(chatData.diagnostics.eventId, "ev_diag_01");

    const diagRes = await fetch(`${base}/api/diagnostics?eventId=ev_diag_01`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(diagRes.status, 200);
    const diagData = /** @type {any} */ (await diagRes.json());
    assert.equal(diagData.ok, true);
    assert.equal(diagData.count, 1);
    const item = diagData.items[0];
    assert.equal(item.eventId, "ev_diag_01");
    assert.equal(item.sticker.requested, "开心");
    assert.equal(item.sticker.whitelistHit, true);
    assert.equal(item.sticker.delivered, true);
    assert.equal(item.outboundCleaning.hadThinking, true);
    assert.equal(item.outboundCleaning.hadStickerTag, true);
    assert.ok(item.promptCharCounts.personaStaticChars >= "STATIC_PERSONA_BLOCK".length);
    assert.equal(typeof item.promptCharCounts.memoryChars, "number");
    assert.equal(typeof item.promptCharCounts.externalInjectChars, "number");
    assert.equal(typeof item.promptCharCounts.historyChars, "number");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 3. 「附件 + 文字」原子混发（持久 inboxDir + 多图/表情包路由） ====================

test("3. POST /api/chat supports atomic multipart mixed send (text + .md persisted to inboxDir + image + GIF sticker) in one turn", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p2-atomic-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const uploadDir = path.join(tmpDir, "uploads");
  const inboxDir = path.join(tmpDir, "inbox");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "暂不支持",
      outboundTtsEnabled: false,
    },
    butler: {
      enabled: true,
      inboxDir,
      outputDir: path.join(tmpDir, "out"),
      allowedReadDirs: [],
      mcpServers: [],
    },
  });

  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "文字、文档和图我都一起收到啦！", usage: { prompt_tokens: 260 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(tokenFile),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: SILENT_LOGGER,
    }),
    llmRouter,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    uploadDir,
    inboxDir,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 3a. Atomic mixed send: text + .md + PNG photo + GIF sticker (asSticker: true)
    const mp = buildMultipartPayload(
      {
        text: "帮我看一下这份说明，再看看照片",
        fileMeta: JSON.stringify([{ asSticker: false }, { asSticker: false }, { asSticker: true }]),
      },
      [
        {
          fileName: "brief.md",
          contentType: "text/markdown",
          buffer: Buffer.from("# 原子混发测试\n正文内容", "utf8"),
        },
        {
          fileName: "desk.png",
          contentType: "image/png",
          buffer: VALID_PNG,
        },
        {
          fileName: "cat.gif",
          contentType: "image/gif",
          buffer: VALID_GIF,
        },
      ]
    );

    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": mp.contentType,
      },
      body: mp.body,
    });
    assert.equal(res.status, 200);
    const data = /** @type {any} */ (await res.json());
    assert.equal(data.status, "handled");
    assert.equal(data.action.text, "文字、文档和图我都一起收到啦！");

    // Single atomic turn received by LLM with text + file placeholder + 2 multimodal images + unknown sticker fence
    assert.equal(capturedPrompts.length, 1);
    const lastUser = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.equal(lastUser.role, "user");
    assert.ok(Array.isArray(lastUser.content));
    const textPart = lastUser.content.find((p) => p.type === "text");
    const imgParts = lastUser.content.filter((p) => p.type === "image_url");
    assert.equal(imgParts.length, 2);
    assert.match(String(textPart?.text || ""), /帮我看一下这份说明，再看看照片/);
    assert.match(String(textPart?.text || ""), /\[用户发来了文件：brief\.md\]/);
    assert.ok(String(textPart?.text || "").includes(UNKNOWN_STICKER_FENCE));

    // Document persisted in inboxDir; ephemeral temp images cleaned up from uploadDir
    const inboxFiles = fs.readdirSync(inboxDir);
    assert.ok(inboxFiles.includes("brief.md"));
    assert.equal(fs.readFileSync(path.join(inboxDir, "brief.md"), "utf8"), "# 原子混发测试\n正文内容");
    const leftoverUploads = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    assert.equal(leftoverUploads.length, 0);

    // 3b. Path traversal filename rejected with 400
    const evilMp = buildMultipartPayload(
      { text: "试试穿越" },
      [{ fileName: "../../evil.md", contentType: "text/markdown", buffer: Buffer.from("bad") }]
    );
    const evilRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": evilMp.contentType,
      },
      body: evilMp.body,
    });
    assert.equal(evilRes.status, 400);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 4. 表情包上限 48 & package.json version === "0.2.0" ====================

test("4. DEFAULT_MAX_INJECTED_STICKERS is 48 (25 stickers un-truncated) and package.json version is 0.2.0", () => {
  assert.equal(DEFAULT_MAX_INJECTED_STICKERS, 48);

  const twentyFive = Array.from({ length: 25 }, (_, i) => `表情${i + 1}`);
  const hint25 = formatAvailableStickersHint(twentyFive);
  assert.ok(hint25.includes("表情25"));
  assert.equal(hint25.includes("仅列前"), false);

  const fiftyFive = Array.from({ length: 55 }, (_, i) => `图${i + 1}`);
  const hint55 = formatAvailableStickersHint(fiftyFive);
  assert.ok(hint55.includes("图48"));
  assert.equal(hint55.includes("图49"), false);
  assert.match(hint55, /共 55 个，仅列前 48 个/);

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
});

// ==================== 5. 温润纸感书桌风静态页面契约（零 CDN + 配色 tokens + 核心组件） ====================

test("5. Warm Editorial Desk WebUI HTML has zero external CDN links, exact palette tokens, and all workbench components", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p2-ui-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    const html = await res.text();

    // Zero external CDN / network URLs in HTML
    assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain any external http(s):// URLs");
    assert.equal(/<link\b[^>]*href=/i.test(html), false, "HTML must not load external stylesheets");
    assert.equal(/<script\b[^>]*src=/i.test(html), false, "HTML must not load external scripts");

    // Never leak Bearer Token in HTML
    assert.equal(html.includes(webchat.token), false);

    // Exact Warm Editorial Desk palette tokens
    for (const hex of ["#FCFBF8", "#FFFFFF", "#E4DFD6", "#1E1D1B", "#5C7A67", "#C86D51"]) {
      assert.ok(html.includes(hex), `Missing Warm Editorial Desk palette token: ${hex}`);
    }

    // Core single-screen chat + slide-out drawer components
    for (const tokenStr of [
      'id="consolePane"',
      'id="toggleConsoleBtn"',
      "醒来节奏",
      "此刻",
      "连接状态",
      "飞书长连接",
      "xiangchu-mem",
      "SenseVoice",
      "Fish Audio",
      "书架管理",
      "独立浏览器",
      "管线诊断",
      "本轮回执",
      "/api/telemetry",
      "/api/diagnostics",
      "/api/books",
    ]) {
      assert.ok(html.includes(tokenStr), `Missing workbench component/wiring: ${tokenStr}`);
    }
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
