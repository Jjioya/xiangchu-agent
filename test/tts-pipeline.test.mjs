// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  mapVoiceStyleToFishTag,
  stripMarkdownForTts,
  cleanupExpiredAudioFiles,
  FishAudioTtsPipeline,
} from "../src/audio/tts-pipeline.mjs";
import { createStreamGuard } from "../src/llm/stream-guard.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";

test("mapVoiceStyleToFishTag enforces strict Fish S3 mapping and falls back to [softly]", () => {
  assert.equal(mapVoiceStyleToFishTag("温柔"), "[warmly]");
  assert.equal(mapVoiceStyleToFishTag("轻声"), "[softly]");
  assert.equal(mapVoiceStyleToFishTag("笑"), "[chuckling]");
  assert.equal(mapVoiceStyleToFishTag("耳语"), "[whispering]");
  assert.equal(mapVoiceStyleToFishTag("叹气"), "[sighing]");
  assert.equal(mapVoiceStyleToFishTag("害羞"), "[shy]");
  assert.equal(mapVoiceStyleToFishTag("轻快"), "[happy]");
  assert.equal(mapVoiceStyleToFishTag("打趣"), "[warmly, teasing with a light smile]");

  // Unknown / invented adjectives or empty values strictly fall back to [softly]
  assert.equal(mapVoiceStyleToFishTag("傲娇"), "[softly]");
  assert.equal(mapVoiceStyleToFishTag(""), "[softly]");
  assert.equal(mapVoiceStyleToFishTag(undefined), "[softly]");
});

test("stripMarkdownForTts cleans markdown symbols before synthesis", () => {
  const raw = "**晚安**，记得看 [这个链接](https://example.com) 哦~ `code` # 标题";
  const cleaned = stripMarkdownForTts(raw);
  assert.equal(cleaned, "晚安，记得看 这个链接 哦~ code # 标题");
});

test("FishAudioTtsPipeline locks s3-pro-free / ref_sample_voice_01 / 0.95 and degrades gracefully without key", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-tts-"));
  try {
    /** @type {Array<{ url: string, headers: any, body: any }>} */
    const calls = [];
    const mockFetch = async (url, init) => {
      calls.push({
        url: String(url),
        headers: init?.headers,
        body: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(Buffer.from("FAKE_OPUS_BYTES"), { status: 200 });
    };

    const pipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: {
          apiKey: "test-fish-key",
          speed: "0.95",
        },
      }),
      audioDir: tmpDir,
      fetchImpl: /** @type {any} */ (mockFetch),
    });

    const res = await pipeline.synthesize("**早点休息**呀", "温柔");
    assert.ok(res);
    assert.equal(res.fishTag, "[warmly]");
    assert.equal(res.format, "opus");
    assert.equal(res.mimeType, "audio/ogg");
    assert.match(res.audioId, /\.opus$/);
    assert.ok(fs.existsSync(res.filePath));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.fish.audio/v1/tts");
    assert.equal(calls[0].headers.model, "s3-pro-free");
    assert.equal(calls[0].body.model, "s3-pro-free");
    assert.equal(calls[0].body.reference_id, "");
    assert.equal(calls[0].body.speed, undefined);
    assert.equal(calls[0].body.prosody.speed, 0.95);
    assert.equal(calls[0].body.format, "opus");
    assert.equal(calls[0].body.text, "[warmly] 早点休息呀");

    // Missing FISH_API_KEY gracefully returns null
    const noKeyPipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: { apiKey: "" },
      }),
      audioDir: tmpDir,
      fetchImpl: /** @type {any} */ (mockFetch),
      logger: { info() {}, warn() {}, error() {} },
    });
    const fallbackRes = await noKeyPipeline.synthesize("你好", "笑");
    assert.equal(fallbackRes, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("createStreamGuard enforces 8-char first-chunk buffer gate and suppresses typing/text on [SILENT]", () => {
  let typingCount = 0;
  /** @type {string[]} */
  const chunks = [];
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => chunks.push(c),
  });

  // Leading whitespace + 7 chars (< 8): must stay buffered, 0 typing, 0 chunks
  guard.push("   一二三四五六七");
  assert.equal(typingCount, 0);
  assert.equal(chunks.length, 0);

  // 8th effective char releases typing once + buffered text
  guard.push("八");
  assert.equal(typingCount, 1);
  assert.deepEqual(chunks, ["一二三四五六七八"]);

  // [SILENT] split across chunks emits 0 typing and 0 chunks
  let silentTyping = 0;
  /** @type {string[]} */
  const silentChunks = [];
  const silentGuard = createStreamGuard({
    onTyping: () => {
      silentTyping += 1;
    },
    onCleanChunk: (c) => silentChunks.push(c),
  });
  silentGuard.push("  [SIL");
  silentGuard.push("ENT]");
  const action = silentGuard.finalize();
  assert.equal(action.type, "silent");
  assert.equal(silentTyping, 0);
  assert.equal(silentChunks.length, 0);
});

test("FeishuChannel sends audio-only message on [voice] with file_type=opus and audio/ogg MIME", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-voice-"));
  const audioFile = path.join(tmpDir, "clip.opus");
  fs.writeFileSync(audioFile, Buffer.from("FAKE_OPUS"));

  try {
    /** @type {Array<{ url: string, body: any }>} */
    const apiCalls = [];
    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("tenant_access_token")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "t_tok", expire: 7200 }),
          { status: 200 }
        );
      }
      if (urlStr.includes("/im/v1/files")) {
        const form = /** @type {FormData} */ (init?.body);
        const uploadedFile = /** @type {File} */ (form.get("file"));
        apiCalls.push({
          url: urlStr,
          body: {
            file_type: form.get("file_type"),
            file_name: form.get("file_name"),
            file_mime: uploadedFile?.type,
          },
        });
        return new Response(
          JSON.stringify({ code: 0, data: { file_key: "file_v2_abc" } }),
          { status: 200 }
        );
      }
      apiCalls.push({
        url: urlStr,
        body: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const feishu = new FeishuChannel({
      appId: "app_1",
      appSecret: "sec_1",
      mappedUserId: "user1",
      fetchImpl: /** @type {any} */ (mockFetch),
    });

    await feishu.send("oc_chat_1", {
      type: "voice",
      text: "晚安呀",
      voiceStyle: "温柔",
      audioMimeType: "audio/ogg",
      filePath: audioFile,
      fileName: "clip.opus",
    });

    // Exactly 1 upload + 1 audio message send, ZERO text message sends
    assert.equal(apiCalls.length, 2);
    assert.ok(apiCalls[0].url.includes("/im/v1/files"));
    assert.equal(apiCalls[0].body.file_type, "opus");
    assert.equal(apiCalls[0].body.file_name, "clip.opus");
    assert.equal(apiCalls[0].body.file_mime, "audio/ogg");
    assert.equal(apiCalls[1].body.msg_type, "audio");
    assert.deepEqual(JSON.parse(apiCalls[1].body.content), {
      file_key: "file_v2_abc",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WebChat enforces Bearer auth + anti-traversal on /api/audio/:id, returns voice+text, and leaves 0 trace on [SILENT] SSE", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-wc-p2-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const audioDir = path.join(tmpDir, "audio");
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
      unsupportedFallbackText: "",
      outboundTtsEnabled: true,
      fishTts: {
        apiKey: "test-fish-key",
        model: "s3-pro-free",
        referenceId: "ref_sample_voice_01",
        speed: 0.95,
      },
    },
  };

  let nextReply = "[SILENT]";
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: nextReply,
      usage: { prompt_tokens: 100 },
    }),
  });
  const ttsPipeline = new FishAudioTtsPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    audioDir,
    fetchImpl: /** @type {any} */ (async () =>
      new Response(Buffer.from("MP3_DATA_OK"), { status: 200 })),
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
    staticPrefixMessages: [{ role: "system", content: "CORE" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient({
      mode: "read_only",
      socketPath: "",
      tokenFile: "",
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    }),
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

  try {
    await webchat.start();
    const base = webchat.getBaseUrl();

    // 1. SSE [SILENT] -> 0 typing events, 0 chunk events, 0 messages persisted in sqlite
    const silentRes = await fetch(`${base}/api/chat?stream=1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ text: "自言自语一下" }),
    });
    const sseText = await silentRes.text();
    const events = sseText
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => JSON.parse(l.slice(5).trim()));
    assert.equal(events.some((e) => e.type === "typing"), false);
    assert.equal(events.some((e) => e.type === "chunk"), false);
    assert.equal(events.find((e) => e.type === "done")?.status, "silent");
    const sess = store.getCurrentSession("user1");
    assert.ok(sess);
    assert.equal(store.getSessionMessages(sess.session_id).length, 0);

    // 2. [voice: 温柔] -> returns both audioUrl and caption text
    nextReply = "[voice: 温柔]今天辛苦啦，早点休息吧。";
    const voiceRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ text: "好累" }),
    });
    const voiceData = /** @type {any} */ (await voiceRes.json());
    assert.equal(voiceData.action.type, "voice");
    assert.equal(voiceData.action.text, "今天辛苦啦，早点休息吧。");
    assert.match(voiceData.action.audioUrl, /^\/api\/audio\/.+\.opus$/);
    assert.equal(voiceData.action.audioMimeType, "audio/ogg");

    // 3. /api/audio/:id requires Bearer token (401 without or with wrong token)
    const unauthAudio = await fetch(`${base}${voiceData.action.audioUrl}`);
    assert.equal(unauthAudio.status, 401);
    const badAuthAudio = await fetch(`${base}${voiceData.action.audioUrl}`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(badAuthAudio.status, 401);

    // 4. Path traversal blocked with 400
    const traversal = await fetch(`${base}/api/audio/..%2Fwebchat.token`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(traversal.status, 400);

    // 5. Valid Bearer token downloads audio bytes with audio/ogg MIME
    const okAudio = await fetch(`${base}${voiceData.action.audioUrl}`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(okAudio.status, 200);
    assert.equal(okAudio.headers.get("content-type"), "audio/ogg");
    assert.equal(await okAudio.text(), "MP3_DATA_OK");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cleanupExpiredAudioFiles removes synthesized audio older than TTL while keeping fresh & non-audio files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-audio-ttl-"));
  try {
    const now = Date.now();
    const eightDaysAgoSec = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
    const twoDaysAgoSec = (now - 2 * 24 * 60 * 60 * 1000) / 1000;

    const oldOpus = path.join(tmpDir, "old.opus");
    const freshOpus = path.join(tmpDir, "fresh.opus");
    const keepTxt = path.join(tmpDir, "README.txt");

    fs.writeFileSync(oldOpus, Buffer.from("OLD"));
    fs.writeFileSync(freshOpus, Buffer.from("FRESH"));
    fs.writeFileSync(keepTxt, "keep me");

    fs.utimesSync(oldOpus, eightDaysAgoSec, eightDaysAgoSec);
    fs.utimesSync(freshOpus, twoDaysAgoSec, twoDaysAgoSec);
    fs.utimesSync(keepTxt, eightDaysAgoSec, eightDaysAgoSec);

    const deleted = cleanupExpiredAudioFiles(tmpDir, now, 7);
    assert.equal(deleted, 1);
    assert.equal(fs.existsSync(oldOpus), false);
    assert.equal(fs.existsSync(freshOpus), true);
    assert.equal(fs.existsSync(keepTxt), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
