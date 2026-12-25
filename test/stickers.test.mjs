// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { UNKNOWN_STICKER_FENCE } from "../src/core/prompt-slot.mjs";
import {
  ensureStickerLibrary,
  saveStickerToLibrary,
  listStickers,
  resolveSticker,
} from "../src/core/sticker-store.mjs";
import { createStreamGuard, parseOutboundOutput } from "../src/llm/stream-guard.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");

function makeRuntimeConfig(stickersDir) {
  return {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "mock",
        model: "mock-chat",
        stripHistoryThinking: true,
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
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
      outboundTtsEnabled: false,
    },
    stickers: {
      dir: stickersDir,
      maxBytes: 2 * 1024 * 1024,
    },
  };
}

function makeStaticConfig(tokenFile = "") {
  return {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: false,
        appId: "",
        appSecret: "",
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

test("Known local-library sticker inbound uses ZERO multimodal image tokens, injects emotion hint, and persists clean [表情包：名称]", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-stk-known-"));
  const stickersDir = path.join(tmpDir, "stickers");
  ensureStickerLibrary(stickersDir);

  const saved = saveStickerToLibrary(stickersDir, {
    buffer: VALID_GIF,
    name: "摸鱼狂喜",
    meaning: "开心到原地转圈",
    originalFileName: "happy.gif",
  });
  assert.equal(saved.ok, true);
  if (!saved.ok) throw new Error("unexpected save failure");

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(stickersDir);
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedCalls = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_profile, messages) => {
      capturedCalls.push(messages);
      return {
        content: "看把你乐的，今天提前收工啦？",
        usage: { prompt_tokens: 120 },
      };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PREFIX" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: { info() {}, warn() {}, error() {} },
    }),
    llmRouter,
    projectRoot: tmpDir,
  });

  try {
    // Turn 1: send known sticker by stickerId (engine enriches stickerName & meaning, ZERO image_url)
    const res1 = await engine.handleInbound({
      eventId: "ev_known_stk_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "",
      attachments: [
        {
          type: "sticker",
          kind: "sticker",
          stickerId: saved.sticker.id,
          localPath: path.join(stickersDir, saved.sticker.fileName),
        },
      ],
      timestamp: Date.now(),
    });
    assert.equal(res1.status, "handled");
    assert.equal(capturedCalls.length, 1);

    const turn1LastMsg = capturedCalls[0][capturedCalls[0].length - 1];
    assert.equal(turn1LastMsg.role, "user");
    // Must be plain string (NO multimodal image_url array!)
    assert.equal(typeof turn1LastMsg.content, "string");
    assert.match(
      String(turn1LastMsg.content),
      /\[用户发来一个表情包：摸鱼狂喜（开心到原地转圈），请直接顺着这个情绪自然接话，严禁描述画面细节\]/
    );
    assert.equal(String(turn1LastMsg.content).includes("data:image/"), false);

    // Verify agent.sqlite persisted clean placeholder without hint or base64
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const savedMsgs = store.getSessionMessages(session.session_id);
    assert.equal(savedMsgs[0].role, "user");
    assert.equal(savedMsgs[0].content, "[表情包：摸鱼狂喜]");
    assert.equal(savedMsgs[0].content.includes("严禁描述画面细节"), false);

    // Turn 2: follow-up turn sees clean [表情包：摸鱼狂喜] in history
    await engine.handleInbound({
      eventId: "ev_known_stk_2",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "对呀刚下班",
      timestamp: Date.now() + 1000,
    });
    assert.equal(capturedCalls.length, 2);
    const turn2HistoryUser = capturedCalls[1].find(
      (m) => m.role === "user" && m.content === "[表情包：摸鱼狂喜]"
    );
    assert.ok(turn2HistoryUser);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Temporary/external unknown sticker inbound injects ephemeralImage + anti-captioning fence and persists clean [表情包]", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-stk-unknown-"));
  const stickersDir = path.join(tmpDir, "stickers");
  const tempGifPath = path.join(tmpDir, "meme.gif");
  fs.writeFileSync(tempGifPath, VALID_GIF);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(stickersDir);
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedCalls = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_profile, messages) => {
      capturedCalls.push(messages);
      return {
        content: "哈哈这图太真实了",
        usage: { prompt_tokens: 210 },
      };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PREFIX" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: { info() {}, warn() {}, error() {} },
    }),
    llmRouter,
    projectRoot: tmpDir,
  });

  try {
    // Turn 1: unknown temporary sticker -> ephemeralImage + anti-captioning fence
    const res1 = await engine.handleInbound({
      eventId: "ev_unknown_stk_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "",
      attachments: [
        {
          type: "sticker",
          kind: "sticker",
          localPath: tempGifPath,
          mimeType: "image/gif",
          fileName: "meme.gif",
          ephemeralImage: true,
        },
      ],
      timestamp: Date.now(),
    });
    assert.equal(res1.status, "handled");
    assert.equal(capturedCalls.length, 1);

    const turn1LastMsg = capturedCalls[0][capturedCalls[0].length - 1];
    assert.equal(turn1LastMsg.role, "user");
    assert.ok(Array.isArray(turn1LastMsg.content));
    const textPart = turn1LastMsg.content.find((p) => p.type === "text");
    const imgPart = turn1LastMsg.content.find((p) => p.type === "image_url");
    assert.ok(textPart && textPart.type === "text");
    assert.ok(textPart.text.includes(UNKNOWN_STICKER_FENCE));
    assert.ok(imgPart && imgPart.type === "image_url");
    assert.match(imgPart.image_url.url, /^data:image\/gif;base64,/);

    // Persisted history in agent.sqlite must be clean "[表情包]" with ZERO base64 or fence text
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const savedMsgs = store.getSessionMessages(session.session_id);
    assert.equal(savedMsgs[0].content, "[表情包]");
    assert.equal(savedMsgs[0].content.includes("data:image/"), false);
    assert.equal(savedMsgs[0].content.includes("看图说话"), false);

    // Turn 2: subsequent turn has NO image_url and clean [表情包] in history
    await engine.handleInbound({
      eventId: "ev_unknown_stk_2",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "笑死我了",
      timestamp: Date.now() + 1000,
    });
    assert.equal(capturedCalls.length, 2);
    assert.equal(
      capturedCalls[1].some((m) => Array.isArray(m.content)),
      false
    );
    assert.ok(
      capturedCalls[1].some((m) => m.role === "user" && m.content === "[表情包]")
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("stream-guard strips [sticker: 名字] and [img: 名字] cleanly across chunk splits without leaking raw tags", () => {
  const parsedSticker = parseOutboundOutput("好呀没问题 [sticker: 摸鱼狂喜]");
  assert.equal(parsedSticker.type, "text");
  assert.equal(parsedSticker.text, "好呀没问题");
  assert.equal(parsedSticker.requestedSticker, "摸鱼狂喜");

  const parsedImg = parseOutboundOutput("收到啦 [img: 开心]");
  assert.equal(parsedImg.type, "text");
  assert.equal(parsedImg.text, "收到啦");
  assert.equal(parsedImg.requestedSticker, "开心");

  const stickerOnly = parseOutboundOutput("  [sticker: 抱抱]  ");
  assert.equal(stickerOnly.type, "text");
  assert.equal(stickerOnly.text, "");
  assert.equal(stickerOnly.requestedSticker, "抱抱");

  /** @type {string[]} */
  const streamedChunks = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => streamedChunks.push(c),
  });
  for (const ch of ["今天真开心，", "给你发个图 [sti", "cker: 开心", "] 哈哈"]) {
    guard.push(ch);
  }
  const finalAction = guard.finalize();
  assert.equal(finalAction.text, "今天真开心，给你发个图 哈哈");
  assert.equal(finalAction.requestedSticker, "开心");
  assert.equal(streamedChunks.join("").includes("[sticker:"), false);
});

test("/api/stickers enforces Bearer auth (401), magic bytes (400), 2MB limit (413), anti-traversal (400), and supports [sticker: 名字] + [img: 名字] outbound", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-stk-api-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.writeFileSync(path.join(tmpDir, "outside_secret.png"), VALID_PNG);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(stickersDir);
  let replyMode = "sticker";

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content:
        replyMode === "sticker"
          ? "太棒了 [sticker: 庆祝]"
          : replyMode === "img"
            ? "给你比心 [img: 庆祝]"
            : "找不到图也没事 [sticker: ../outside_secret.png]",
      usage: { prompt_tokens: 90 },
    }),
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(tokenFile),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: { info() {}, warn() {}, error() {} },
    }),
    llmRouter,
    projectRoot: tmpDir,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    stickerWhitelistDir: stickersDir,
    maxStickerBytes: 1024, // small cap for fast 413 test
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // Auto-created stickers directory & stickers.json manifest
    assert.equal(fs.existsSync(path.join(stickersDir, "stickers.json")), true);

    // 1. Auth checks -> 401
    assert.equal((await fetch(`${base}/api/stickers`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/stickers`, { method: "POST", body: VALID_PNG })).status,
      401
    );

    // 2. Invalid magic bytes -> 400
    const badMagic = await fetch(`${base}/api/stickers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "image/png",
        "X-Sticker-Name": encodeURIComponent("伪造图"),
      },
      body: Buffer.from("not-an-image"),
    });
    assert.equal(badMagic.status, 400);

    // 3. Oversized (> maxStickerBytes) -> 413
    const oversized = await fetch(`${base}/api/stickers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "image/png",
      },
      body: Buffer.concat([VALID_PNG, Buffer.alloc(2048, 0x00)]),
    });
    assert.equal(oversized.status, 413);

    // 4. Valid GIF upload via POST /api/stickers
    const uploadRes = await fetch(`${base}/api/stickers`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "image/gif",
        "X-File-Name": "celebrate.gif",
        "X-Sticker-Name": encodeURIComponent("庆祝"),
        "X-Sticker-Meaning": encodeURIComponent("开心撒花"),
      },
      body: VALID_GIF,
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = /** @type {any} */ (await uploadRes.json());
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.sticker.name, "庆祝");
    assert.equal(uploaded.sticker.meaning, "开心撒花");
    assert.equal(uploaded.sticker.mimeType, "image/gif");

    // 5. GET /api/stickers returns the uploaded sticker
    const listRes = await fetch(`${base}/api/stickers`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(listRes.status, 200);
    const listData = /** @type {any} */ (await listRes.json());
    assert.equal(listData.stickers.length, 1);
    assert.equal(listData.stickers[0].id, uploaded.sticker.id);
    assert.equal(listStickers(stickersDir).length, 1);
    assert.ok(resolveSticker("庆祝", stickersDir));

    // 6. GET /api/stickers/:id serves image & blocks path traversal
    const getOk = await fetch(`${base}${uploaded.sticker.url}`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.headers.get("content-type"), "image/gif");

    const getTrav = await fetch(`${base}/api/stickers/..%2Foutside_secret.png`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(getTrav.status, 400);

    // 7. Outbound [sticker: 庆祝] resolves whitelist sticker & strips tag
    replyMode = "sticker";
    const r1 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "发个庆祝表情" }),
    });
    const d1 = /** @type {any} */ (await r1.json());
    assert.equal(d1.action.text, "太棒了");
    assert.equal(d1.action.isSticker, true);
    assert.equal(d1.action.stickerName, "庆祝");
    assert.equal(d1.action.imageUrl, uploaded.sticker.url);

    // 8. Outbound [img: 庆祝] backward compatibility
    replyMode = "img";
    const r2 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "再来一个" }),
    });
    const d2 = /** @type {any} */ (await r2.json());
    assert.equal(d2.action.text, "给你比心");
    assert.equal(d2.action.isSticker, true);
    assert.equal(d2.action.stickerId, uploaded.sticker.id);

    // 9. Outbound path traversal [sticker: ../outside_secret.png] is stripped without error
    replyMode = "traversal";
    const r3 = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "测试越权" }),
    });
    const d3 = /** @type {any} */ (await r3.json());
    assert.equal(d3.action.text, "找不到图也没事");
    assert.equal(d3.action.imagePath, undefined);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
