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
import { FishAudioTtsPipeline } from "../src/audio/tts-pipeline.mjs";
import { SenseVoiceSttPipeline } from "../src/audio/stt-pipeline.mjs";
import { WebChatChannel, ensureWebChatToken } from "../src/channels/webchat.mjs";

const RUNTIME_CFG = {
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
};

test("WebChat binds 127.0.0.1, auto-generates persistent token file, enforces Bearer auth, and serves chat UI", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const memoryClient = new ReadOnlyMemoryClient(
    {
      mode: "read_only",
      socketPath: path.join(tmpDir, "missing.sock"),
      tokenFile: path.join(tmpDir, "missing.token"),
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    },
    { logger: { warn: () => {}, info: () => {}, error: () => {} } }
  );

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => ({
      content: "<think>内部思考</think>晚上好呀，今天过得怎么样？",
      usage: { prompt_tokens: 1234, completion_tokens: 20, total_tokens: 1254 },
    }),
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient,
    llmRouter,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    assert.equal(webchat.host, "127.0.0.1");
    assert.ok(fs.existsSync(tokenFile));
    assert.equal(ensureWebChatToken(tokenFile), webchat.token);
    assert.equal(webchat.token.length, 64);

    const base = webchat.getBaseUrl();

    // 1. Built-in HTML UI loads and NEVER leaks Bearer Token in HTML
    const uiRes = await fetch(`${base}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.match(html, /xiangchu-agent/);
    assert.equal(html.includes(webchat.token), false);

    // 2. Missing token -> 401
    const noAuth = await fetch(`${base}/api/history`);
    assert.equal(noAuth.status, 401);

    // 3. Wrong token -> 401
    const wrongAuth = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token-0000",
      },
      body: JSON.stringify({ text: "hello" }),
    });
    assert.equal(wrongAuth.status, 401);

    // 4. Valid Bearer token -> chat succeeds with <think> stripped & usage.prompt_tokens stored
    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ text: "下班了" }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = /** @type {any} */ (await chatRes.json());
    assert.equal(chatData.status, "handled");
    assert.equal(chatData.action.text, "晚上好呀，今天过得怎么样？");
    assert.equal(chatData.promptTokens, 1234);
    assert.equal(chatData.session.last_prompt_tokens, 1234);
    assert.equal(chatData.session.turn_count, 1);

    // 5. History API returns clean stored messages without <think>
    const histRes = await fetch(`${base}/api/history`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(histRes.status, 200);
    const histData = /** @type {any} */ (await histRes.json());
    assert.equal(histData.messages.length, 2);
    assert.equal(histData.messages[1].content, "晚上好呀，今天过得怎么样？");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("WebChat session action endpoints enforce Bearer auth and support tail rollover, blank rollover, and clear", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-actions-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const memoryClient = new ReadOnlyMemoryClient(
    {
      mode: "read_only",
      socketPath: path.join(tmpDir, "missing.sock"),
      tokenFile: path.join(tmpDir, "missing.token"),
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    },
    { logger: { warn: () => {}, info: () => {}, error: () => {} } }
  );

  let turnSeq = 0;
  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => {
      turnSeq += 1;
      return {
        content: `回复第 ${turnSeq} 轮`,
        usage: { prompt_tokens: 100 * turnSeq, completion_tokens: 10, total_tokens: 100 * turnSeq + 10 },
      };
    },
  });

  /** @type {Array<{ sessionId: string, reason: string, count: number }>} */
  const extractCalls = [];
  const rollover = new RolloverCoordinator(store, {
    onExtractBeforeSeal: async (session, tail, reason) => {
      extractCalls.push({
        sessionId: session.session_id,
        reason,
        count: tail.length,
      });
    },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
    store,
    rollover,
    memoryClient,
    llmRouter,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${webchat.token}`,
    };

    // 1. UI contains the three session action buttons & confirm dialog
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /切新会话（接上最近 8 轮）/);
    assert.match(html, /全新空白开始/);
    assert.match(html, /清空记录/);
    assert.match(html, /id="clearHistoryOverlay"/);

    // 2. Session action endpoints reject missing/wrong Bearer Token with 401
    const unauthNew = await fetch(`${base}/api/session/new`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inheritTail: true }),
    });
    assert.equal(unauthNew.status, 401);

    const wrongNew = await fetch(`${base}/api/session/new`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ inheritTail: false }),
    });
    assert.equal(wrongNew.status, 401);

    const unauthClear = await fetch(`${base}/api/session/clear`, {
      method: "POST",
    });
    assert.equal(unauthClear.status, 401);

    // 3. Seed 10 turns of conversation
    let firstSessionId = "";
    for (let i = 1; i <= 10; i++) {
      const res = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ text: `第 ${i} 轮用户消息` }),
      });
      assert.equal(res.status, 200);
      const data = /** @type {any} */ (await res.json());
      firstSessionId = data.session.session_id;
    }

    // 4. 「新会话（带尾窗）」: seals old session and inherits last 8 turns (16 messages)
    const tailRes = await fetch(`${base}/api/session/new`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ inheritTail: true }),
    });
    assert.equal(tailRes.status, 200);
    const tailData = /** @type {any} */ (await tailRes.json());
    assert.equal(tailData.ok, true);
    assert.equal(tailData.mode, "tail");
    assert.equal(tailData.rolledOver, true);
    assert.equal(tailData.previousSessionId, firstSessionId);
    assert.notEqual(tailData.session.session_id, firstSessionId);
    assert.equal(tailData.inheritedCount, 16);
    assert.equal(tailData.messages.length, 16);
    assert.equal(tailData.messages[0].content, "第 3 轮用户消息");
    assert.equal(tailData.messages[15].content, "回复第 10 轮");
    assert.equal(store.getSessionById(firstSessionId)?.status, "sealed");
    assert.equal(extractCalls.length, 1);
    assert.equal(extractCalls[0].sessionId, firstSessionId);

    const secondSessionId = tailData.session.session_id;

    // 5. 「清空记录」: keeps current session_id, deletes all messages, resets counters
    const clearRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(clearRes.status, 200);
    const clearData = /** @type {any} */ (await clearRes.json());
    assert.equal(clearData.ok, true);
    assert.equal(clearData.cleared, true);
    assert.equal(clearData.deletedCount, 16);
    assert.equal(clearData.session.session_id, secondSessionId);
    assert.equal(clearData.session.turn_count, 0);
    assert.equal(clearData.session.last_prompt_tokens, 0);
    assert.equal(clearData.messages.length, 0);
    assert.equal(store.getSessionMessages(secondSessionId).length, 0);

    // Send one message in second session so it has history before blank rollover
    const chat2Res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ text: "清空后的新消息" }),
    });
    assert.equal(chat2Res.status, 200);

    // 6. 「空白新会话」: seals second session and starts completely blank new session
    const blankRes = await fetch(`${base}/api/session/new`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ inheritTail: false }),
    });
    assert.equal(blankRes.status, 200);
    const blankData = /** @type {any} */ (await blankRes.json());
    assert.equal(blankData.ok, true);
    assert.equal(blankData.mode, "blank");
    assert.equal(blankData.rolledOver, true);
    assert.equal(blankData.previousSessionId, secondSessionId);
    assert.notEqual(blankData.session.session_id, secondSessionId);
    assert.equal(blankData.inheritedCount, 0);
    assert.equal(blankData.messages.length, 0);
    assert.equal(store.getSessionById(secondSessionId)?.status, "sealed");
    assert.equal(store.getSessionMessages(blankData.session.session_id).length, 0);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
test("WebChat SSE buffers [voice: 温柔] with 0 chunks before TTS, falls back to clean text on TTS failure, and streams mid-text [voice: 轻声] as text", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-voice-sse-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const audioDir = path.join(tmpDir, "audio");
  const store = new SessionStore(":memory:");

  const runtimeCfg = {
    ...RUNTIME_CFG,
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
      outboundTtsEnabled: true,
      fishTts: {
        apiKey: "test-fish-key",
        model: "s3-pro-free",
        referenceId: "ref_sample_voice_01",
        speed: 0.95,
        format: "opus",
      },
    },
  };

  /** @type {string[]} */
  let nextChunks = [];
  let ttsShouldFail = false;
  let ttsCallCount = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_profile, _messages, opts) => {
      for (const ch of nextChunks) {
        opts?.onRawChunk?.(ch);
      }
      return {
        content: "",
        usage: { prompt_tokens: 120 },
      };
    },
  });

  const ttsPipeline = new FishAudioTtsPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    audioDir,
    fetchImpl: /** @type {any} */ (async () => {
      ttsCallCount += 1;
      if (ttsShouldFail) {
        return new Response("TTS upstream error", { status: 500 });
      }
      return new Response(Buffer.from("OggS_OPUS_BYTES"), { status: 200 });
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "", audioDir },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    ttsPipeline,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    audioDir,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  /**
   * @param {string} base
   * @param {string} text
   */
  async function postSse(base, text) {
    const res = await fetch(`${base}/api/chat?stream=1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    return raw
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()));
  }

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. Split [voice: 温柔] -> 0 typing, 0 chunk during stream; single done event with voice audioUrl + caption
    nextChunks = ["[voi", "ce: 温柔] ", "辛苦啦，", "早点休息吧。"];
    ttsShouldFail = false;
    const voiceEvents = await postSse(base, "好累");
    assert.equal(voiceEvents.some((e) => e.type === "typing"), false);
    assert.equal(voiceEvents.some((e) => e.type === "chunk"), false);
    const voiceDone = voiceEvents.find((e) => e.type === "done");
    assert.equal(voiceDone?.status, "handled");
    assert.equal(voiceDone?.action?.type, "voice");
    assert.equal(voiceDone?.action?.text, "辛苦啦，早点休息吧。");
    assert.match(voiceDone?.action?.audioUrl, /^\/api\/audio\/.+\.opus$/);
    assert.equal(ttsCallCount, 1);

    // 2. TTS failure -> gracefully falls back to clean text (stripped [voice: ...]), still 0 streaming chunks
    nextChunks = ["[voi", "ce: 温柔] ", "抱抱你，明天会更好的。"];
    ttsShouldFail = true;
    const fallbackEvents = await postSse(base, "有点难过");
    assert.equal(fallbackEvents.some((e) => e.type === "typing"), false);
    assert.equal(fallbackEvents.some((e) => e.type === "chunk"), false);
    const fallbackDone = fallbackEvents.find((e) => e.type === "done");
    assert.equal(fallbackDone?.status, "handled");
    assert.equal(fallbackDone?.action?.type, "text");
    assert.equal(fallbackDone?.action?.text, "抱抱你，明天会更好的。");
    assert.equal(fallbackDone?.action?.audioUrl, undefined);
    assert.equal(ttsCallCount, 2);

    // 3. [voice: 轻声] on second line -> normal streaming text, NO TTS call
    nextChunks = ["先喝口热水，慢慢说。", "\n[voice: 轻声] ", "我一直听着呢。"];
    ttsShouldFail = false;
    const textEvents = await postSse(base, "今天发生好多事");
    assert.equal(textEvents.some((e) => e.type === "typing"), true);
    const streamedText = textEvents
      .filter((e) => e.type === "chunk")
      .map((e) => e.text)
      .join("");
    assert.equal(streamedText, "先喝口热水，慢慢说。\n我一直听着呢。");
    const textDone = textEvents.find((e) => e.type === "done");
    assert.equal(textDone?.action?.type, "text");
    assert.equal(ttsCallCount, 2);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WebChat /api/audio/in enforces Bearer auth (401), 10MB/size limit (413), format check (400), STT+acousticNote E2E, and graceful fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-audio-in-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const VALID_WEBM = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
    Buffer.alloc(64, 0x33),
  ]);

  const runtimeCfg = {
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
      senseVoice: {
        url: "http://127.0.0.1:8000/api/v1/asr",
        lang: "auto",
        timeoutMs: 3000,
        maxAudioBytes: 2048,
      },
    },
  };

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const capturedPrompts = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return {
        content: "听起来你今天挺累的，早点歇着吧。",
        usage: { prompt_tokens: 210, completion_tokens: 15, total_tokens: 225 },
      };
    },
  });

  let sttOffline = false;
  const sttPipeline = new SenseVoiceSttPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    fetchImpl: /** @type {any} */ (async () => {
      if (sttOffline) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(
        JSON.stringify({
          result: [
            {
              key: "voice",
              raw_text: "<|zh|><|EMO_UNKNOWN|><|Breath|><|Speech|>刚加班回家",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    sttPipeline,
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
    maxAudioBytes: 2048,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. HTML contains microphone button, recording status bar, cancel button, and MediaRecorder wiring
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="micBtn"/);
    assert.match(html, /id="recordingBar"/);
    assert.match(html, /id="cancelRecordBtn"/);
    assert.match(html, /MediaRecorder/);
    assert.match(html, /\/api\/audio\/in/);

    // 2. Missing Bearer Token -> 401
    const noAuth = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: VALID_WEBM,
    });
    assert.equal(noAuth.status, 401);

    // 3. Wrong Bearer Token -> 401
    const wrongAuth = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: "Bearer invalid-token",
      },
      body: VALID_WEBM,
    });
    assert.equal(wrongAuth.status, 401);

    // 4. Oversized audio -> 413
    const oversizedBuf = Buffer.concat([VALID_WEBM, Buffer.alloc(3000, 0x01)]);
    const bigRes = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: oversizedBuf,
    });
    assert.equal(bigRes.status, 413);

    // 5. Invalid format / fake magic bytes -> 400
    const badMagic = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: Buffer.from("not-an-audio-file"),
    });
    assert.equal(badMagic.status, 400);

    // 6. Valid audio upload (JSON mode) -> STT -> unified InboundEvent with acousticNote -> LLM
    const okRes = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        "X-File-Name": encodeURIComponent("voice.webm"),
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_WEBM,
    });
    assert.equal(okRes.status, 200);
    const okData = /** @type {any} */ (await okRes.json());
    assert.equal(okData.status, "handled");
    assert.equal(okData.transcript, "刚加班回家");
    assert.match(okData.acousticNote, /换气\/停顿/);
    assert.equal(okData.action.text, "听起来你今天挺累的，早点歇着吧。");

    // Current-turn LLM prompt includes acousticNote + clean transcript
    assert.equal(capturedPrompts.length, 1);
    const lastUserMsg = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.equal(lastUserMsg.role, "user");
    assert.match(String(lastUserMsg.content), /\[语音声学特征：.*换气\/停顿.*\]/);
    assert.match(String(lastUserMsg.content), /刚加班回家/);

    // SQLite stores clean transcript without raw SenseVoice tags
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    assert.equal(msgs[0].content, "刚加班回家");

    // 7. Valid audio upload (SSE stream mode) -> emits transcript event + done
    const sseRes = await fetch(`${base}/api/audio/in?stream=1`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_WEBM,
    });
    assert.equal(sseRes.status, 200);
    const sseText = await sseRes.text();
    const sseEvents = sseText
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    const transcriptEv = sseEvents.find((e) => e.type === "transcript");
    assert.equal(transcriptEv?.text, "刚加班回家");
    assert.match(transcriptEv?.acousticNote || "", /换气\/停顿/);
    const doneEv = sseEvents.find((e) => e.type === "done");
    assert.equal(doneEv?.status, "handled");

    // 8. STT offline -> graceful audio_fallback with unsupportedFallbackText
    sttOffline = true;
    const offlineRes = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_WEBM,
    });
    assert.equal(offlineRes.status, 200);
    const offlineData = /** @type {any} */ (await offlineRes.json());
    assert.equal(offlineData.status, "audio_fallback");
    assert.equal(
      offlineData.action.text,
      runtimeCfg.audio.unsupportedFallbackText
    );

    // 9. Hot-reload disable inboundSttEnabled -> graceful audio_fallback
    sttOffline = false;
    runtimeCfg.audio.inboundSttEnabled = false;
    const disabledRes = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        "Content-Type": "audio/webm",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_WEBM,
    });
    assert.equal(disabledRes.status, 200);
    const disabledData = /** @type {any} */ (await disabledRes.json());
    assert.equal(disabledData.status, "audio_fallback");
    assert.equal(
      disabledData.action.text,
      runtimeCfg.audio.unsupportedFallbackText
    );
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WebChat UI exposes file upload button and SSE done delivers whitelist sticker imageUrl & controlled output fileUrl", async () => {
  const { LightweightMcpBus } = await import("../src/butler/mcp-bus.mjs");
  const { ButlerRunner } = await import("../src/butler/butler-runner.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-3b-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const outDir = path.join(tmpDir, "butler-out");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  const VALID_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  fs.writeFileSync(path.join(stickersDir, "加油.png"), VALID_PNG);

  const store = new SessionStore(":memory:");
  const runtimeCfg = {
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
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 3,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: outDir,
      mcpServers: [],
    },
    images: {
      whitelistDir: stickersDir,
    },
  };

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      if (role === "chat") {
        if (Array.isArray(opts?.tools) && opts.tools.length > 0) {
          return {
            content: "",
            usage: { prompt_tokens: 90 },
            toolCalls: [
              {
                id: "call_out_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "生成一份清单文件 todo.md" }),
                },
              },
            ],
          };
        }
        return {
          content: "清单帮你整理好啦，点下面卡片就能下载哦 [img: 加油]",
          usage: { prompt_tokens: 120 },
        };
      }
      const wrote = messages.some((m) => m.role === "tool" && m.name === "write_output_file");
      if (!wrote) {
        return {
          content: "",
          usage: { prompt_tokens: 70 },
          toolCalls: [
            {
              id: "w_out_1",
              type: "function",
              function: {
                name: "write_output_file",
                arguments: JSON.stringify({ fileName: "todo.md", content: "- 喝水\n- 休息\n" }),
              },
            },
          ],
        };
      }
      return { content: "已生成 todo.md。", usage: { prompt_tokens: 90 } };
    },
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeCfg.butler,
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });
  const butlerRunner = new ButlerRunner({
    llmRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeCfg,
    logger: { info() {}, warn() {}, error() {} },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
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
    butlerRunner,
    mcpBus,
    projectRoot: tmpDir,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    butlerOutputDir: outDir,
    stickerWhitelistDir: stickersDir,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. HTML includes file upload button & file-card renderer
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="fileBtn"/);
    assert.match(html, /\/api\/attachments\/file/);

    // 2. SSE done event includes cleaned text, sticker imageUrl, and controlled fileUrl
    const sseRes = await fetch(`${base}/api/chat?stream=1`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: "帮我导出一份清单" }),
    });
    assert.equal(sseRes.status, 200);
    const events = (await sseRes.text())
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()));
    const done = events.find((e) => e.type === "done");
    assert.ok(done);
    assert.equal(done.action.text, "清单帮你整理好啦，点下面卡片就能下载哦");
    assert.equal(done.action.imageName, "加油.png");
    assert.match(done.action.imageUrl, /^\/api\/stickers\//);
    assert.equal(done.action.fileName, "todo.md");
    assert.match(done.action.fileUrl, /^\/api\/attachments\/out\//);

    // 3. Download output file through authenticated endpoint
    const dlRes = await fetch(`${base}${done.action.fileUrl}`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), "- 喝水\n- 休息\n");
  } finally {
    await webchat.stop();
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WebChat UI exposes sticker panel, send-as-sticker checkbox (auto-checked for GIF), and compact sticker bubbles", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-stk-ui-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const stickersDir = path.join(tmpDir, "stickers");
  const store = new SessionStore(":memory:");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    stickerWhitelistDir: stickersDir,
    agentId: "assistant",
    userId: "user1",
    store,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="stickerBtn"/);
    assert.match(html, /id="stickerPanel"/);
    assert.match(html, /id="stickerGrid"/);
    assert.match(html, /id="sendAsStickerCheckbox"/);
    assert.match(html, /作为表情包发送/);
    assert.match(html, /sticker-bubble/);
    assert.match(html, /\/api\/stickers/);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});




test("v0.2.17 WebChat renders system notices as centered system-note (not assistant bubble) and audio fallback returns type=system", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-wc-v0217-"));
  const store = new SessionStore(":memory:");
  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile: path.join(tmpDir, "webchat.token"),
    userId: "user1",
    store,
    projectRoot: path.resolve(import.meta.dirname, ".."),
  });
  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const html = await (await fetch(`${base}/`)).text();
    // 渲染系统条为 system-note，且抽屉有口癖退热入口、无「忙/累/顺心」角标
    assert.match(html, /action\.type === "system"/);
    assert.match(html, /id="verbalHabitsSection"/);
    assert.equal(html.includes("顺心"), false);

    // 音频 STT 未启用时返回 action.type === "system" 且为客观系统文案
    const wavBuf = Buffer.concat([
      Buffer.from("RIFF"),
      Buffer.alloc(4, 0),
      Buffer.from("WAVEfmt "),
      Buffer.alloc(32, 0),
    ]);
    const res = await fetch(`${base}/api/audio/in`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "audio/wav",
      },
      body: wavBuf,
    });
    assert.equal(res.status, 200);
    const data = /** @type {any} */ (await res.json());
    assert.equal(data.status, "audio_fallback");
    assert.equal(data.action?.type, "system");
    assert.equal(data.action?.text, "语音识别服务暂不可用，请先发送文字消息。");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
