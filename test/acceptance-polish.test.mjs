// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_STT_HOTWORDS,
  applySttHotwordCorrections,
  parseAudioDurationFromBuffer,
  detectAudioDurationSec,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import { loadRuntimeConfig, validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine, formatAcousticNoteForPrompt } from "../src/core/chat-engine.mjs";
import { UNKNOWN_STICKER_FENCE } from "../src/core/prompt-slot.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

/**
 * 构造一个合法的 16kHz / 16-bit / mono PCM WAV 缓冲区（指定时长秒数）
 * @param {number} durationSec
 * @returns {Buffer}
 */
function buildTestWavBuffer(durationSec) {
  const sampleRate = 16000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const dataSize = Math.round(byteRate * durationSec);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE((numChannels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, Buffer.alloc(dataSize, 0x00)]);
}

/**
 * 构造一个合法的双页 OGG/Opus 缓冲区（OpusHead + 尾页 granule）
 * @param {number} durationSec
 * @returns {Buffer}
 */
function buildTestOggOpusBuffer(durationSec) {
  const preSkip = 312;
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "ascii");
  opusHead[8] = 1; // version
  opusHead[9] = 1; // channels
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(48000, 12);

  const page1 = Buffer.alloc(27 + 1 + opusHead.length);
  page1.write("OggS", 0, "ascii");
  page1.writeBigInt64LE(0n, 6);
  page1[26] = 1;
  page1[27] = opusHead.length;
  opusHead.copy(page1, 28);

  const granule = BigInt(Math.round(durationSec * 48000) + preSkip);
  const audioPayload = Buffer.alloc(32, 0x2a);
  const page2 = Buffer.alloc(27 + 1 + audioPayload.length);
  page2.write("OggS", 0, "ascii");
  page2.writeBigInt64LE(granule, 6);
  page2[26] = 1;
  page2[27] = audioPayload.length;
  audioPayload.copy(page2, 28);

  return Buffer.concat([page1, page2]);
}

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
      inboundSttEnabled: true,
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
      outboundTtsEnabled: false,
      sttHotwords: ["星河", "助手", "助手"],
      senseVoice: {
        url: "http://127.0.0.1:18091/api/v1/asr",
        lang: "auto",
        timeoutMs: 3000,
      },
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

test("formatAcousticNoteForPrompt wraps bare tone labels and injects acousticNote into LLM current-turn user prompt without polluting SQLite history", async () => {
  assert.equal(formatAcousticNoteForPrompt(""), "");
  assert.equal(formatAcousticNoteForPrompt("轻快"), "（语音语气：轻快）");
  assert.equal(formatAcousticNoteForPrompt("疲惫、叹气"), "（语音语气：疲惫、叹气）");
  assert.equal(
    formatAcousticNoteForPrompt("[对方语音语气：开心轻快]"),
    "[对方语音语气：开心轻快]"
  );
  assert.equal(
    formatAcousticNoteForPrompt("（语音语气：平静）"),
    "（语音语气：平静）"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-polish-acoustic-"));
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(path.join(tmpDir, "stickers"));
  runtimeCfg.audio.sttHotwords = ["星河"];
  runtimeCfg.audio.sttHomophoneMap = { 牧阳: "星河" };
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "听出来你今天挺累的。", usage: { prompt_tokens: 110 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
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

  try {
    await engine.handleInbound({
      eventId: "ev_bare_acoustic_1",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "刚忙完准备歇会",
      acousticNote: "疲惫、叹气",
      timestamp: Date.now(),
    });

    assert.equal(capturedPrompts.length, 1);
    const lastUser = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.equal(lastUser.role, "user");
    assert.equal(lastUser.content, "（语音语气：疲惫、叹气）\n刚忙完准备歇会");

    // SQLite history stores clean text only
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    assert.equal(msgs[0].content, "刚忙完准备歇会");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Inbound audio duration is parsed from client headers or audio container headers (WAV/OGG) and returned on /api/audio/in with duration > 0", async () => {
  const wav4s = buildTestWavBuffer(4);
  const ogg3_5s = buildTestOggOpusBuffer(3.5);

  assert.equal(parseAudioDurationFromBuffer(wav4s, "audio/wav"), 4);
  assert.equal(parseAudioDurationFromBuffer(ogg3_5s, "audio/opus"), 3.5);
  assert.equal(
    await detectAudioDurationSec(Buffer.from("OggS12345678"), {
      clientDurationMs: 4200,
      enableFfprobe: false,
    }),
    4.2
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-polish-dur-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(path.join(tmpDir, "stickers"));
  runtimeCfg.audio.sttHotwords = ["星河"];
  runtimeCfg.audio.sttHomophoneMap = { 牧阳: "星河" };
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];

  const sttPipeline = new SenseVoiceSttPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    fetchImpl: /** @type {any} */ (async () =>
      new Response(
        JSON.stringify({
          result: [
            {
              raw_text: "<|zh|><|HAPPY|><|Laughter|><|Speech|>牧阳，今天天气不错",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )),
    logger: { info() {}, warn() {}, error() {} },
  });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "是呀，出去走走挺舒服的。", usage: { prompt_tokens: 130 } };
    },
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
    sttPipeline,
    projectRoot: tmpDir,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    sttPipeline,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. WAV upload WITHOUT client duration header -> server parses 4s from WAV header
    const resWav = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "audio/wav",
        "X-File-Name": "test4s.wav",
      },
      body: wav4s,
    });
    assert.equal(resWav.status, 200);
    const dataWav = /** @type {any} */ (await resWav.json());
    assert.equal(dataWav.status, "handled");
    assert.equal(dataWav.transcript, "星河，今天天气不错");
    assert.equal(dataWav.durationSec, 4);
    assert.equal(dataWav.duration, 4);
    assert.equal(dataWav.attachments?.[0]?.durationSec, 4);
    assert.equal(dataWav.attachments?.[0]?.duration, 4);

    // LLM current-turn user prompt received acousticNote + hotword-corrected transcript (no "[附件 audio:...]")
    assert.equal(capturedPrompts.length, 1);
    const lastUser1 = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.equal(lastUser1.role, "user");
    assert.equal(
      lastUser1.content,
      "[语音声学特征：时长 4s；语速约 2 字/秒；声学事件：笑声；SenseVoice原始标签：HAPPY]\n星河，今天天气不错"
    );

    // 2. WebM upload WITH X-Audio-Duration-Ms header via SSE -> transcript & done both carry duration > 0
    const fakeWebm = Buffer.concat([
      Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
      Buffer.alloc(32, 0x22),
    ]);
    const resSse = await fetch(`${base}/api/audio/in?stream=1`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "audio/webm",
        "X-Audio-Duration-Ms": "4300",
      },
      body: fakeWebm,
    });
    assert.equal(resSse.status, 200);
    const sseEvents = (await resSse.text())
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()));
    const trEv = sseEvents.find((e) => e.type === "transcript");
    const doneEv = sseEvents.find((e) => e.type === "done");
    assert.equal(trEv?.durationSec, 4.3);
    assert.equal(trEv?.duration, 4.3);
    assert.equal(doneEv?.durationSec, 4.3);
    assert.equal(doneEv?.duration, 4.3);

    // 3. WebChat HTML includes duration header + bubble duration renderer
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /X-Audio-Duration-Ms/);
    assert.match(html, /voice-duration-badge/);
    assert.match(html, /formatBubbleDuration/);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("External non-whitelist sticker guardrail injects finalized wording while persisting clean [表情包]", async () => {
  assert.equal(
    UNKNOWN_STICKER_FENCE,
    "[不用提「表情包」三个字，也别说画面里画了什么，直接接这一下的情绪。]"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-polish-stk-"));
  const tempPng = path.join(tmpDir, "external.png");
  fs.writeFileSync(
    tempPng,
    Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    ])
  );

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig(path.join(tmpDir, "stickers"));
  runtimeCfg.audio.sttHotwords = ["星河"];
  runtimeCfg.audio.sttHomophoneMap = { 牧阳: "星河" };
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "哈哈懂你意思！", usage: { prompt_tokens: 150 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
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

  try {
    const res = await engine.handleInbound({
      eventId: "ev_ext_stk_guardrail",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "",
      attachments: [
        {
          type: "sticker",
          kind: "sticker",
          localPath: tempPng,
          mimeType: "image/png",
          fileName: "external.png",
          ephemeralImage: true,
        },
      ],
      timestamp: Date.now(),
    });
    assert.equal(res.status, "handled");
    assert.equal(capturedPrompts.length, 1);

    const lastUser = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.ok(Array.isArray(lastUser.content));
    const textPart = lastUser.content.find((p) => p.type === "text");
    assert.ok(textPart && textPart.type === "text");
    assert.ok(
      textPart.text.includes(
        "[不用提「表情包」三个字，也别说画面里画了什么，直接接这一下的情绪。]"
      )
    );

    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    assert.equal(msgs[0].content, "[表情包]");
    assert.equal(msgs[0].content.includes("不用提"), false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("STT hotwords and homophone corrections default to empty and validate custom overrides in runtime.json.example", () => {
  assert.deepEqual([...DEFAULT_STT_HOTWORDS], []);

  // Custom hotword subset & custom homophoneMap override
  assert.equal(
    applySttHotwordCorrections("牧阳和知下去了深海", {
      hotwords: ["星河"],
      homophoneMap: { 牧阳: "星河", 深海: "上海" },
    }),
    "星河和知下去了上海"
  );

  // runtime.json.example loads and validates cleanly with empty neutral defaults
  const examplePath = path.resolve("config", "runtime.json.example");
  const loaded = loadRuntimeConfig(examplePath, {
    env: {
      CHAT_API_BASE: "http://mock.local/v1",
      CHAT_API_KEY: "k",
      CHAT_MODEL: "m",
      WORKER_API_BASE: "",
      WORKER_API_KEY: "",
      WORKER_MODEL: "",
      FISH_API_KEY: "",
    },
  });
  assert.deepEqual(loaded.config.audio.sttHotwords, []);
  assert.deepEqual(loaded.config.audio.sttHomophoneMap, {});

  // Invalid sttHotwords rejected by validateRuntimeConfig
  const badCfg = structuredClone(loaded.config);
  /** @type {any} */ (badCfg.audio).sttHotwords = "not-an-array";
  const badCheck = validateRuntimeConfig(badCfg);
  assert.equal(badCheck.ok, false);
});
