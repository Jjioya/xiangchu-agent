// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { FeishuChannel } from "../src/channels/feishu.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { FishAudioTtsPipeline } from "../src/audio/tts-pipeline.mjs";
import { SenseVoiceSttPipeline } from "../src/audio/stt-pipeline.mjs";

test("FeishuChannel uploads voice with file_type=opus and audio/ogg MIME, and tracks lastChatId", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-test-"));
  const opusPath = path.join(tmpDir, "reply.opus");
  fs.writeFileSync(opusPath, Buffer.from("OggS_FAKE_OPUS"));

  try {
    /** @type {Array<{ url: string, form?: { file_type: any, file_name: any, file_mime: any }, json?: any }>} */
    const requests = [];

    const mockFetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("tenant_access_token")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "tok_feishu", expire: 7200 }),
          { status: 200 }
        );
      }
      if (urlStr.includes("/im/v1/files")) {
        const form = /** @type {FormData} */ (init?.body);
        const file = /** @type {File} */ (form.get("file"));
        requests.push({
          url: urlStr,
          form: {
            file_type: form.get("file_type"),
            file_name: form.get("file_name"),
            file_mime: file?.type,
          },
        });
        return new Response(
          JSON.stringify({ code: 0, data: { file_key: "file_v3_opus_1" } }),
          { status: 200 }
        );
      }
      requests.push({
        url: urlStr,
        json: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const feishu = new FeishuChannel({
      appId: "cli_app",
      appSecret: "cli_secret",
      mappedUserId: "user1",
      fetchImpl: /** @type {any} */ (mockFetch),
    });

    /** @type {import('../src/types.mjs').InboundEvent[]} */
    const received = [];
    feishu._onEvent = async (ev) => {
      received.push(ev);
    };

    await feishu.handleRawEvent({
      header: { event_id: "ev_1" },
      event: {
        message: {
          message_id: "msg_1",
          chat_id: "oc_live_chat_99",
          message_type: "text",
          content: JSON.stringify({ text: "在吗" }),
          create_time: String(Date.now()),
        },
      },
    });
    assert.equal(received.length, 1);
    assert.equal(feishu.getLastChatId(), "oc_live_chat_99");

    // Send voice without explicit audioMimeType -> inferred as audio/ogg from .opus
    await feishu.send("oc_live_chat_99", {
      type: "voice",
      text: "在呢",
      filePath: opusPath,
      fileName: "reply.opus",
    });

    assert.equal(requests.length, 2);
    assert.equal(requests[0].form?.file_type, "opus");
    assert.equal(requests[0].form?.file_name, "reply.opus");
    assert.equal(requests[0].form?.file_mime, "audio/ogg");
    assert.equal(requests[1].json?.msg_type, "audio");
    assert.equal(requests[1].json?.receive_id, "oc_live_chat_99");
    assert.deepEqual(JSON.parse(requests[1].json?.content), {
      file_key: "file_v3_opus_1",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Feishu + ChatEngine synthesizes [voice: 温柔] before sending audio-only, falls back to clean text on TTS failure, and skips TTS for mid-text [voice: 轻声]", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-e2e-"));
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
  /** @type {string[]} */
  const timeline = [];
  /** @type {Array<{ url: string, msgType?: string, content?: any }>} */
  const feishuMessages = [];

  const mockFeishuFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_fs", expire: 7200 }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/im/v1/files")) {
      timeline.push("feishu_upload");
      return new Response(
        JSON.stringify({ code: 0, data: { file_key: "file_v3_voice_ok" } }),
        { status: 200 }
      );
    }
    const body = JSON.parse(String(init?.body || "{}"));
    timeline.push(`feishu_send_${body.msg_type}`);
    feishuMessages.push({
      url: urlStr,
      msgType: body.msg_type,
      content: JSON.parse(body.content || "{}"),
    });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    fetchImpl: /** @type {any} */ (mockFeishuFetch),
  });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_profile, _messages, opts) => {
      for (const ch of nextChunks) {
        opts?.onRawChunk?.(ch);
      }
      return {
        content: "",
        usage: { prompt_tokens: 150 },
      };
    },
  });

  const ttsPipeline = new FishAudioTtsPipeline({
    getAudioConfig: () => runtimeCfg.audio,
    audioDir,
    fetchImpl: /** @type {any} */ (async () => {
      ttsCallCount += 1;
      timeline.push("tts_synthesize");
      if (ttsShouldFail) {
        return new Response("TTS fail", { status: 500 });
      }
      return new Response(Buffer.from("OggS_FAKE"), { status: 200 });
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
          enabled: true,
          appId: "cli_app",
          appSecret: "cli_secret",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    ttsPipeline,
  });

  try {
    // 1. Split [voice: 温柔] -> 0 onCleanChunk, TTS runs BEFORE feishu upload & audio-only send
    nextChunks = ["[voi", "ce: 温柔] ", "晚安呀，好梦。"];
    ttsShouldFail = false;
    /** @type {string[]} */
    const chunks1 = [];
    await engine.handleInbound(
      {
        eventId: "fs_ev_voice_1",
        channel: "feishu",
        channelChatId: "oc_chat_voice",
        userId: "user1",
        text: "睡啦",
        timestamp: Date.now(),
      },
      {
        onCleanChunk: (c) => chunks1.push(c),
        send: (chatId, action) => feishu.send(chatId, action),
      }
    );
    assert.equal(chunks1.length, 0);
    assert.deepEqual(timeline, ["tts_synthesize", "feishu_upload", "feishu_send_audio"]);
    assert.equal(feishuMessages.length, 1);
    assert.equal(feishuMessages[0].msgType, "audio");
    assert.deepEqual(feishuMessages[0].content, { file_key: "file_v3_voice_ok" });

    // 2. TTS failure -> falls back to clean text (stripped [voice: ...])
    nextChunks = ["[voi", "ce: 温柔] ", "明天见呀。"];
    ttsShouldFail = true;
    await engine.handleInbound(
      {
        eventId: "fs_ev_voice_2",
        channel: "feishu",
        channelChatId: "oc_chat_voice",
        userId: "user1",
        text: "明天见",
        timestamp: Date.now() + 1000,
      },
      {
        send: (chatId, action) => feishu.send(chatId, action),
      }
    );
    assert.equal(feishuMessages.length, 2);
    assert.equal(feishuMessages[1].msgType, "text");
    assert.deepEqual(feishuMessages[1].content, { text: "明天见呀。" });
    assert.equal(ttsCallCount, 2);

    // 3. [voice: 轻声] on second line -> NO TTS call, sent as plain text
    nextChunks = ["好的收到，", "\n[voice: 轻声] 马上到。"];
    ttsShouldFail = false;
    await engine.handleInbound(
      {
        eventId: "fs_ev_text_3",
        channel: "feishu",
        channelChatId: "oc_chat_voice",
        userId: "user1",
        text: "快点来",
        timestamp: Date.now() + 2000,
      },
      {
        send: (chatId, action) => feishu.send(chatId, action),
      }
    );
    assert.equal(ttsCallCount, 2);
    assert.equal(feishuMessages.length, 3);
    assert.equal(feishuMessages[2].msgType, "text");
    assert.deepEqual(feishuMessages[2].content, {
      text: "好的收到，\n马上到。",
    });
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Feishu msg_type=audio downloads resource, transcribes via SenseVoiceSmall with acousticNote, and degrades gracefully when disabled or offline", async () => {
  const store = new SessionStore(":memory:");
  const VALID_OPUS = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(48, 0x44)]);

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
      },
    },
  };

  /** @type {string[]} */
  const downloadedUrls = [];
  /** @type {Array<{ msgType: string, content: any }>} */
  const sentMessages = [];

  const mockFeishuFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_fs_audio", expire: 7200 }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/resources/") && urlStr.includes("type=file")) {
      downloadedUrls.push(urlStr);
      return new Response(VALID_OPUS, {
        status: 200,
        headers: { "Content-Type": "audio/opus" },
      });
    }
    const body = JSON.parse(String(init?.body || "{}"));
    sentMessages.push({
      msgType: body.msg_type,
      content: JSON.parse(body.content || "{}"),
    });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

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
              key: "feishu_voice",
              raw_text: "<|zh|><|NEUTRAL|><|Laughter|><|Speech|>哈哈我买到奶茶啦",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  /** @type {Array<import('../src/types.mjs').PromptMessage[]>} */
  const capturedPrompts = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return {
        content: "这么开心呀，买的什么口味？",
        usage: { prompt_tokens: 180 },
      };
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
          enabled: true,
          appId: "cli_app",
          appSecret: "cli_secret",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    sttPipeline,
  });

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    sttPipeline,
    fetchImpl: /** @type {any} */ (mockFeishuFetch),
    logger: { info() {}, warn() {}, error() {} },
  });

  feishu._onEvent = async (ev) => {
    await engine.handleInbound(ev, {
      send: (chatId, action) => feishu.send(chatId, action),
    });
  };

  try {
    // 1. Enabled & online -> downloads Feishu audio resource, transcribes with acousticNote, replies via ChatEngine
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_audio_ok" },
      event: {
        message: {
          message_id: "om_audio_1",
          chat_id: "oc_chat_audio",
          msg_type: "audio",
          content: JSON.stringify({ file_key: "file_v3_voice_in_1" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(downloadedUrls.length, 1);
    assert.match(
      downloadedUrls[0],
      /\/im\/v1\/messages\/om_audio_1\/resources\/file_v3_voice_in_1\?type=file/
    );
    assert.equal(capturedPrompts.length, 1);
    const lastMsg = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.equal(lastMsg.role, "user");
    assert.equal(lastMsg.content, "[语音声学特征：声学事件：笑声]\n哈哈我买到奶茶啦");
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].msgType, "text");
    assert.deepEqual(sentMessages[0].content, { text: "这么开心呀，买的什么口味？" });

    // 2. STT service offline -> gracefully replies unsupportedFallbackText
    sttOffline = true;
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_audio_offline" },
      event: {
        message: {
          message_id: "om_audio_2",
          chat_id: "oc_chat_audio",
          msg_type: "audio",
          content: JSON.stringify({ file_key: "file_v3_voice_in_2" }),
          create_time: String(Date.now() + 1000),
        },
      },
    });
    assert.equal(sentMessages.length, 2);
    assert.deepEqual(sentMessages[1].content, {
      text: `[系统提示] ${runtimeCfg.audio.unsupportedFallbackText}`,
    });

    // 3. inboundSttEnabled = false -> skips download & gracefully replies unsupportedFallbackText
    sttOffline = false;
    runtimeCfg.audio.inboundSttEnabled = false;
    const downloadsBefore = downloadedUrls.length;
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_audio_disabled" },
      event: {
        message: {
          message_id: "om_audio_3",
          chat_id: "oc_chat_audio",
          msg_type: "audio",
          content: JSON.stringify({ file_key: "file_v3_voice_in_3" }),
          create_time: String(Date.now() + 2000),
        },
      },
    });
    assert.equal(downloadedUrls.length, downloadsBefore);
    assert.equal(sentMessages.length, 3);
    assert.deepEqual(sentMessages[2].content, {
      text: `[系统提示] ${runtimeCfg.audio.unsupportedFallbackText}`,
    });
  } finally {
    store.close();
  }
});

test("Feishu supports msg_type=file inbound download/validation and outbound controlled file + whitelist sticker image", async () => {
  const { LightweightMcpBus } = await import("../src/butler/mcp-bus.mjs");
  const { ButlerRunner } = await import("../src/butler/butler-runner.mjs");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-3b-"));
  const uploadDir = path.join(tmpDir, "uploads");
  const outDir = path.join(tmpDir, "butler-out");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  const VALID_PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  fs.writeFileSync(path.join(stickersDir, "点赞.png"), VALID_PNG);
  fs.writeFileSync(path.join(tmpDir, "outside.txt"), "OUTSIDE_SECRET", "utf8");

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
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: outDir,
      mcpServers: [],
    },
    images: {
      whitelistDir: stickersDir,
    },
  };

  /** @type {Array<{ msgType: string, content: any }>} */
  const sentMessages = [];
  /** @type {string[]} */
  const uploadEndpoints = [];

  const mockFeishuFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_fs_3b", expire: 7200 }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/resources/") && urlStr.includes("type=file")) {
      return new Response(Buffer.from("FEISHU_DOC_BODY: 明天上午10点开会。", "utf8"), {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }
    if (urlStr.includes("/im/v1/files")) {
      uploadEndpoints.push("files");
      return new Response(
        JSON.stringify({ code: 0, data: { file_key: "file_out_key_1" } }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/im/v1/images")) {
      uploadEndpoints.push("images");
      return new Response(
        JSON.stringify({ code: 0, data: { image_key: "img_out_key_1" } }),
        { status: 200 }
      );
    }
    const body = JSON.parse(String(init?.body || "{}"));
    sentMessages.push({
      msgType: body.msg_type,
      content: JSON.parse(body.content || "{}"),
    });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      if (role === "chat") {
        if (Array.isArray(opts?.tools) && opts.tools.length > 0) {
          return {
            content: "",
            usage: { prompt_tokens: 100 },
            toolCalls: [
              {
                id: "call_fs_doc",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "读取飞书发来的 memo.txt 并输出 digest.md" }),
                },
              },
            ],
          };
        }
        return {
          content: "记下来啦，明天上午十点开会，摘要文档也发你了 [img: 点赞]",
          usage: { prompt_tokens: 130 },
        };
      }
      const parsed = messages.some((m) => m.role === "tool" && m.name === "parse_document");
      const wrote = messages.some((m) => m.role === "tool" && m.name === "write_output_file");
      if (!parsed) {
        return {
          content: "",
          usage: { prompt_tokens: 80 },
          toolCalls: [
            {
              id: "w_fs_1",
              type: "function",
              function: { name: "parse_document", arguments: JSON.stringify({}) },
            },
          ],
        };
      }
      if (!wrote) {
        return {
          content: "",
          usage: { prompt_tokens: 100 },
          toolCalls: [
            {
              id: "w_fs_2",
              type: "function",
              function: {
                name: "write_output_file",
                arguments: JSON.stringify({
                  fileName: "digest.md",
                  content: "# 会议提醒\n明天上午10点开会。\n",
                }),
              },
            },
          ],
        };
      }
      return { content: "明天上午10点开会，已生成 digest.md。", usage: { prompt_tokens: 110 } };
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
          enabled: true,
          appId: "cli_app",
          appSecret: "cli_secret",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    uploadDir,
    butlerOutputDir: outDir,
    stickerWhitelistDir: stickersDir,
    fetchImpl: /** @type {any} */ (mockFeishuFetch),
    logger: { info() {}, warn() {}, error() {} },
  });

  feishu._onEvent = async (ev) => {
    await engine.handleInbound(ev, {
      send: (chatId, action) => feishu.send(chatId, action),
    });
  };

  try {
    // 1. Valid msg_type="file" -> downloads, parses via ask_butler, sends text + whitelist image + controlled file
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_file_ok" },
      event: {
        message: {
          message_id: "om_file_1",
          chat_id: "oc_chat_file",
          msg_type: "file",
          content: JSON.stringify({ file_key: "fk_memo_1", file_name: "memo.txt" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(sentMessages.length, 3);
    assert.equal(sentMessages[0].msgType, "text");
    assert.deepEqual(sentMessages[0].content, {
      text: "记下来啦，明天上午十点开会，摘要文档也发你了",
    });
    assert.equal(sentMessages[1].msgType, "image");
    assert.deepEqual(sentMessages[1].content, { image_key: "img_out_key_1" });
    assert.equal(sentMessages[2].msgType, "file");
    assert.deepEqual(sentMessages[2].content, { file_key: "file_out_key_1" });
    assert.deepEqual(uploadEndpoints, ["images", "files"]);

    // Verify temp upload dir was cleaned after turn
    const remainingUploads = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    assert.equal(remainingUploads.length, 0);

    // 2. Illegal extension / path traversal in Feishu file message -> gracefully blocked with friendly notice
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_file_bad" },
      event: {
        message: {
          message_id: "om_file_bad",
          chat_id: "oc_chat_file",
          msg_type: "file",
          content: JSON.stringify({ file_key: "fk_bad_1", file_name: "../evil.exe" }),
          create_time: String(Date.now() + 1000),
        },
      },
    });
    assert.equal(sentMessages.length, 4);
    assert.equal(sentMessages[3].msgType, "text");
    assert.match(sentMessages[3].content.text, /暂时无法接收/);

    // 3. Direct send() blocks filePath outside controlled outputDir
    const sentBefore = sentMessages.length;
    await feishu.send("oc_chat_file", {
      type: "file",
      filePath: path.join(tmpDir, "outside.txt"),
      fileName: "outside.txt",
    });
    assert.equal(sentMessages.length, sentBefore);
  } finally {
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Feishu msg_type=sticker downloads sticker as type=sticker with anti-captioning fence and sends outbound [sticker: 名字] as image", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-stk-"));
  const uploadDir = path.join(tmpDir, "uploads");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });

  const validGif = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1");
  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  ]);
  fs.writeFileSync(path.join(stickersDir, "抱抱.png"), validPng);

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
    stickers: {
      dir: stickersDir,
      maxBytes: 2 * 1024 * 1024,
    },
  };

  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedCalls = [];
  /** @type {Array<{ msgType: string, content: any }>} */
  const sentMessages = [];

  const mockFeishuFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_stk", expire: 7200 }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/resources/fk_sticker_1")) {
      return new Response(validGif, {
        status: 200,
        headers: { "Content-Type": "image/gif" },
      });
    }
    if (urlStr.includes("/im/v1/images") && init?.method === "POST") {
      return new Response(
        JSON.stringify({ code: 0, data: { image_key: "img_sticker_out_1" } }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/im/v1/messages") && init?.method === "POST") {
      const body = JSON.parse(String(init?.body || "{}"));
      sentMessages.push({
        msgType: body.msg_type,
        content: JSON.parse(body.content || "{}"),
      });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_profile, messages) => {
      capturedCalls.push(messages);
      return {
        content: "摸摸头呀 [sticker: 抱抱]",
        usage: { prompt_tokens: 180 },
      };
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
          enabled: true,
          appId: "cli_app",
          appSecret: "cli_secret",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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
    projectRoot: tmpDir,
  });

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    uploadDir,
    stickerWhitelistDir: stickersDir,
    fetchImpl: /** @type {any} */ (mockFeishuFetch),
    logger: { info() {}, warn() {}, error() {} },
  });

  feishu._onEvent = async (ev) => {
    await engine.handleInbound(ev, {
      send: (chatId, action) => feishu.send(chatId, action),
    });
  };

  try {
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_stk_1" },
      event: {
        message: {
          message_id: "om_stk_1",
          chat_id: "oc_chat_stk",
          msg_type: "sticker",
          content: JSON.stringify({ file_key: "fk_sticker_1" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(capturedCalls.length, 1);
    const lastUser = capturedCalls[0][capturedCalls[0].length - 1];
    assert.ok(Array.isArray(lastUser.content));
    const textPart = lastUser.content.find((p) => p.type === "text");
    const imgPart = lastUser.content.find((p) => p.type === "image_url");
    assert.ok(textPart && textPart.type === "text");
    assert.match(textPart.text, /不用提「表情包」三个字，也别说画面里画了什么，直接接这一下的情绪。/);
    assert.ok(imgPart && imgPart.type === "image_url");
    assert.match(imgPart.image_url.url, /^data:image\/gif;base64,/);

    // Outbound text + sticker image sent to Feishu
    assert.equal(sentMessages.length, 2);
    assert.equal(sentMessages[0].msgType, "text");
    assert.deepEqual(sentMessages[0].content, { text: "摸摸头呀" });
    assert.equal(sentMessages[1].msgType, "image");
    assert.deepEqual(sentMessages[1].content, { image_key: "img_sticker_out_1" });

    // History stores clean [表情包]
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    assert.equal(msgs[0].content, "[表情包]");

    // Temp sticker file cleaned up
    const remaining = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    assert.equal(remaining.length, 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
