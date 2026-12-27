// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseOutboundOutput,
  parseVoiceHeaderSpec,
  createStreamGuard,
} from "../src/llm/stream-guard.mjs";
import {
  FishAudioTtsPipeline,
  resolveDynamicTtsSpeed,
  parseOggOpusDurationMs,
  S3_INLINE_EXPRESSION_MAP,
} from "../src/audio/tts-pipeline.mjs";
import {
  parseSenseVoiceOutput,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { createRuntimeConfigManager } from "../src/core/config-loader.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import {
  REDACTED_ENV_VAR_NAMES,
  redactSensitiveString,
} from "../src/core/self-inspector.mjs";

const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

/**
 * 构造最小合法 Ogg 页
 * @param {{ granule: bigint, payload: Buffer, headerType?: number, seq?: number }} opts
 * @returns {Buffer}
 */
function buildOggPage(opts) {
  const payload = opts.payload;
  const segments = [];
  let remaining = payload.length;
  while (remaining >= 255) {
    segments.push(255);
    remaining -= 255;
  }
  segments.push(remaining);

  const header = Buffer.alloc(27 + segments.length);
  header.write("OggS", 0, "ascii");
  header[4] = 0; // version
  header[5] = opts.headerType ?? 0;
  header.writeBigUInt64LE(opts.granule, 6);
  header.writeUInt32LE(1, 14); // serial
  header.writeUInt32LE(opts.seq ?? 0, 18);
  header.writeUInt32LE(0, 22); // crc placeholder
  header[26] = segments.length;
  for (let i = 0; i < segments.length; i += 1) {
    header[27 + i] = segments[i];
  }
  return Buffer.concat([header, payload]);
}

/**
 * 构造合法最小 Ogg/Opus 缓冲区（OpusHead 页 + 末尾音频页）
 * @param {{ preSkip: number, granule: bigint }} opts
 * @returns {Buffer}
 */
function buildSyntheticOggOpus(opts) {
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "ascii");
  opusHead[8] = 1; // version
  opusHead[9] = 1; // channels
  opusHead.writeUInt16LE(opts.preSkip, 10);
  opusHead.writeUInt32LE(48000, 12);
  opusHead.writeInt16LE(0, 16);
  opusHead[18] = 0;

  const page0 = buildOggPage({
    granule: 0n,
    payload: opusHead,
    headerType: 0x02,
    seq: 0,
  });
  const page1 = buildOggPage({
    granule: opts.granule,
    payload: Buffer.from([0xf8, 0x01, 0x02, 0x03]),
    headerType: 0x04,
    seq: 1,
  });
  return Buffer.concat([page0, page1]);
}

test("v0.3.7 (1): stream-guard parses half/full-width [voice: ...] with speed/tier, supports <=64 chars, and strips mid-text tags cleanly", () => {
  // Explicit speed (half-width)
  const a1 = parseOutboundOutput("[voice: 轻快, speed=1.12] 今天天气真好呀！");
  assert.equal(a1.type, "voice");
  assert.equal(a1.voiceStyle, "轻快");
  assert.equal(a1.voiceSpeedOverride, 1.12);
  assert.equal(a1.voiceSpeedTier, undefined);
  assert.equal(a1.text, "今天天气真好呀！");
  assert.equal(a1.text.includes("speed="), false);

  // Explicit speed (full-width punctuation + bare number)
  const a2 = parseOutboundOutput("  [voice：温柔，1.08] 早点休息哦");
  assert.equal(a2.type, "voice");
  assert.equal(a2.voiceStyle, "温柔");
  assert.equal(a2.voiceSpeedOverride, 1.08);
  assert.equal(a2.text, "早点休息哦");

  // Chinese 语速= syntax
  const a2b = parseOutboundOutput("[voice: 温柔, 语速=0.92] 慢慢说不着急");
  assert.equal(a2b.type, "voice");
  assert.equal(a2b.voiceStyle, "温柔");
  assert.equal(a2b.voiceSpeedOverride, 0.92);
  assert.equal(a2b.text, "慢慢说不着急");

  // Relative tiers: 慢 / 快
  const a3 = parseOutboundOutput("[voice: 温柔, 慢] 晚安啦");
  assert.equal(a3.type, "voice");
  assert.equal(a3.voiceStyle, "温柔");
  assert.equal(a3.voiceSpeedTier, "slow");
  assert.equal(a3.text, "晚安啦");

  const a4 = parseOutboundOutput("[voice: 急促, 快] 快来不及了！");
  assert.equal(a4.type, "voice");
  assert.equal(a4.voiceStyle, "急促");
  assert.equal(a4.voiceSpeedTier, "fast");
  assert.equal(a4.text, "快来不及了！");

  // Header length > 48 and <= 64 chars should still parse as voice
  const longHeader = "[voice: 温柔, speed=1.05, 补充说明凑够五十六个字符长度测试边界刚好超过四十八且不超过六十四]";
  assert.ok(longHeader.length > 48 && longHeader.length <= 64);
  const a5 = parseOutboundOutput(`${longHeader} 正文在这里`);
  assert.equal(a5.type, "voice");
  assert.equal(a5.voiceSpeedOverride, 1.05);
  assert.equal(a5.text, "正文在这里");

  // Mid-text [voice: ...] degrades to plain text and is stripped cleanly
  const a6 = parseOutboundOutput("先说两句，[voice: 轻快, speed=1.12] 后面还是纯文本");
  assert.equal(a6.type, "text");
  assert.equal(a6.text, "先说两句，后面还是纯文本");
  assert.equal(a6.text.includes("[voice"), false);
  assert.equal(a6.text.includes("speed="), false);

  // StreamGuard buffers <=64 char leading voice header with 0 chunks
  const chunks = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => chunks.push(c),
  });
  guard.push(longHeader.slice(0, 20));
  guard.push(longHeader.slice(20));
  guard.push(" 流式语音正文");
  const fin = guard.finalize();
  assert.equal(chunks.length, 0);
  assert.equal(fin.type, "voice");
  assert.equal(fin.voiceSpeedOverride, 1.05);
  assert.equal(fin.text, "流式语音正文");

  // parseVoiceHeaderSpec direct check
  assert.deepEqual(parseVoiceHeaderSpec("轻声, 放慢"), {
    voiceStyle: "轻声",
    voiceSpeedTier: "slow",
  });
});

test("v0.3.7 (2): tts-pipeline dynamic speed priority, clamping, S3 tags isolation, and ChatEngine diagnostics", async () => {
  const baseCfg = {
    speed: 1.0,
    dynamicSpeedEnabled: true,
    minSpeed: 0.8,
    maxSpeed: 1.25,
  };

  // Priority: explicit > tier > style_offset > default
  const rExplicit = resolveDynamicTtsSpeed(baseCfg, {
    voiceStyle: "温柔",
    voiceSpeedTier: "slow",
    voiceSpeedOverride: 1.18,
  });
  assert.equal(rExplicit.speed, 1.18);
  assert.equal(rExplicit.source, "explicit");

  // Clamp upper/lower bounds
  assert.equal(
    resolveDynamicTtsSpeed(baseCfg, { voiceSpeedOverride: 1.9 }).speed,
    1.25
  );
  assert.equal(
    resolveDynamicTtsSpeed(baseCfg, { voiceSpeedOverride: 0.55 }).speed,
    0.8
  );

  // Tier beats style_offset
  const rTier = resolveDynamicTtsSpeed(baseCfg, {
    voiceStyle: "温柔",
    voiceSpeedTier: "fast",
  });
  assert.equal(rTier.speed, 1.1);
  assert.equal(rTier.source, "tier");

  // Style offset disabled by default -> [voice: 温柔] stays at baseSpeed with source="default"
  const rStyleDisabled = resolveDynamicTtsSpeed(baseCfg, { voiceStyle: "温柔" });
  assert.equal(rStyleDisabled.speed, 1.0);
  assert.equal(rStyleDisabled.source, "default");
  assert.equal(rStyleDisabled.styleOffsetEnabled, false);

  // Style offset enabled -> ±0.03 amplitude, while explicit & tier still win
  const styleOnCfg = { ...baseCfg, styleOffsetEnabled: true };
  const rStyleSlow = resolveDynamicTtsSpeed(styleOnCfg, { voiceStyle: "温柔" });
  assert.equal(rStyleSlow.speed, 0.97);
  assert.equal(rStyleSlow.source, "style_offset");

  const rStyleFast = resolveDynamicTtsSpeed(styleOnCfg, { voiceStyle: "轻快" });
  assert.equal(rStyleFast.speed, 1.03);
  assert.equal(rStyleFast.source, "style_offset");

  const rExplicitOverStyle = resolveDynamicTtsSpeed(styleOnCfg, {
    voiceStyle: "温柔",
    voiceSpeedOverride: 1.15,
  });
  assert.equal(rExplicitOverStyle.speed, 1.15);
  assert.equal(rExplicitOverStyle.source, "explicit");

  const rTierOverStyle = resolveDynamicTtsSpeed(styleOnCfg, {
    voiceStyle: "温柔",
    voiceSpeedTier: "fast",
  });
  assert.equal(rTierOverStyle.speed, 1.1);
  assert.equal(rTierOverStyle.source, "tier");

  // Default fallback
  const rDefault = resolveDynamicTtsSpeed(baseCfg, { voiceStyle: "natural" });
  assert.equal(rDefault.speed, 1.0);
  assert.equal(rDefault.source, "default");

  // dynamicSpeedEnabled: false locks to baseSpeed
  const rLocked = resolveDynamicTtsSpeed(
    { ...baseCfg, dynamicSpeedEnabled: false, speed: 1.05 },
    { voiceStyle: "轻快", voiceSpeedOverride: 1.2, voiceSpeedTier: "fast" }
  );
  assert.equal(rLocked.speed, 1.05);
  assert.equal(rLocked.source, "default");

  // Verify S3 expression tag only enters TTS request body, never leaks to subtitle or SQLite history
  assert.equal(S3_INLINE_EXPRESSION_MAP["急促"], "[in a hurry tone]");
  assert.equal(S3_INLINE_EXPRESSION_MAP["耳语"], "[whispering]");
  assert.equal(S3_INLINE_EXPRESSION_MAP["停顿"], "[long-break]");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v037-tts-"));
  const store = new SessionStore(":memory:");
  try {
    assert.equal(SCHEMA_VERSION, 8);
    /** @type {any[]} */
    const fishRequests = [];
    const syntheticOpus = buildSyntheticOggOpus({
      preSkip: 312,
      granule: 48000n * 2n + 312n, // exact 2000ms
    });

    const ttsPipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: {
          baseUrl: "https://api.fish.audio",
          apiKey: "fish_secret_test_key_9999",
          model: "s3-pro-free",
          referenceId: "ref12345",
          speed: 1.0,
          dynamicSpeedEnabled: true,
          minSpeed: 0.8,
          maxSpeed: 1.25,
          format: "opus",
        },
      }),
      audioDir: tmpDir,
      fetchImpl: /** @type {any} */ (async (url, init) => {
        fishRequests.push({
          url: String(url),
          body: JSON.parse(String(init?.body || "{}")),
        });
        return new Response(syntheticOpus, {
          status: 200,
          headers: { "Content-Type": "audio/ogg" },
        });
      }),
      logger: SILENT_LOGGER,
    });

    const delivered = [];
    const runtimeCfg = /** @type {any} */ ({
      models: { chat: { provider: "openai-compatible", baseUrl: "http://x", apiKey: "k", model: "m" } },
      rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
      depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 0, maxOpenLoops: 0, openLoopTtlDays: 5, maxVerbalHabits: 0, verbalHabitTtlDays: 14 },
      audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: true },
    });
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({ agentId: "assistant", userId: "user_1" }),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "你是助手" }],
      store,
      rollover: new RolloverCoordinator(store),
      llmRouter: /** @type {any} */ ({
        async complete() {
          return {
            content: "[voice: 急促, speed=1.15] 马上出门啦别忘带伞！",
            usage: { prompt_tokens: 100 },
          };
        },
        async streamComplete(_profile, _msgs, opts) {
          opts?.onRawChunk?.("[voice: 急促, speed=1.15] 马上出门啦别忘带伞！");
          return {
            content: "[voice: 急促, speed=1.15] 马上出门啦别忘带伞！",
            usage: { prompt_tokens: 100 },
          };
        },
      }),
      ttsPipeline,
      logger: SILENT_LOGGER,
    });

    const res = await engine.handleInbound(
      {
        eventId: "ev_v037_voice_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "快点出发吧",
        timestamp: Date.now(),
      },
      {
        send: async (_chatId, action) => {
          delivered.push(action);
        },
      }
    );

    assert.equal(res.status, "handled");
    assert.equal(fishRequests.length, 1);
    assert.equal(fishRequests[0].body.prosody.speed, 1.15);
    assert.equal(fishRequests[0].body.latency, undefined); // never force latency field
    assert.equal(
      fishRequests[0].body.text,
      "[in a hurry tone] 马上出门啦别忘带伞！"
    );

    // Subtitle & DB history have zero [voice] or [in a hurry tone] artifacts
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].type, "voice");
    assert.equal(delivered[0].text, "马上出门啦别忘带伞！");
    assert.equal(delivered[0].audioDurationMs, 2000);
    assert.equal(delivered[0].voiceSpeed, 1.15);
    assert.equal(delivered[0].voiceSpeedSource, "explicit");

    const history = store.getSessionMessages(res.sessionId);
    const assistantMsg = history.find((m) => m.role === "assistant");
    assert.ok(assistantMsg);
    assert.equal(assistantMsg.content, "马上出门啦别忘带伞！");
    assert.equal(assistantMsg.content.includes("speed="), false);
    assert.equal(assistantMsg.content.includes("[in a hurry tone]"), false);

    // Diagnostics records voiceStyle, voiceSpeed, voiceSpeedSource
    assert.equal(res.diagnostics.outboundCleaning.voiceStyle, "急促");
    assert.equal(res.diagnostics.outboundCleaning.voiceSpeed, 1.15);
    assert.equal(res.diagnostics.outboundCleaning.voiceSpeedSource, "explicit");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.7 (3): pure JS Ogg/Opus duration parser and Feishu audio upload duration form field", async () => {
  // Exact 3.5s = 168000 samples + preSkip 384
  const opus35 = buildSyntheticOggOpus({
    preSkip: 384,
    granule: 168000n + 384n,
  });
  assert.equal(parseOggOpusDurationMs(opus35), 3500);

  // Corrupted / truncated / non-Ogg returns null gracefully
  assert.equal(parseOggOpusDurationMs(Buffer.from("not an ogg file")), null);
  assert.equal(parseOggOpusDurationMs(Buffer.from("OggS")), null);
  assert.equal(parseOggOpusDurationMs(opus35.subarray(0, 40)), null);

  // FeishuChannel uploads opus with duration field when valid, omits when unparseable
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v037-feishu-"));
  try {
    const validPath = path.join(tmpDir, "valid.opus");
    const brokenPath = path.join(tmpDir, "broken.opus");
    fs.writeFileSync(validPath, opus35);
    fs.writeFileSync(brokenPath, Buffer.from("corrupted-audio-bytes"));

    /** @type {Array<{ url: string, duration: FormDataEntryValue | null, fileType: FormDataEntryValue | null }>} */
    const uploads = [];
    const feishu = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "u1",
      fetchImpl: /** @type {any} */ (async (url, init) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_123", expire: 7200 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (u.includes("/im/v1/files")) {
          const form = /** @type {FormData} */ (init?.body);
          uploads.push({
            url: u,
            duration: form.get("duration"),
            fileType: form.get("file_type"),
          });
          return new Response(JSON.stringify({ code: 0, data: { file_key: "file_v2_abc" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: "msg_1" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
      logger: SILENT_LOGGER,
    });

    // Case A: valid opus (parsed directly from buffer)
    await feishu.send("oc_chat_1", {
      type: "voice",
      filePath: validPath,
      fileName: "valid.opus",
      audioMimeType: "audio/ogg",
    });
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].fileType, "opus");
    assert.equal(uploads[0].duration, "3500");

    // Case B: broken opus -> omits duration (never sends "0" or throws)
    await feishu.send("oc_chat_1", {
      type: "voice",
      filePath: brokenPath,
      fileName: "broken.opus",
      audioMimeType: "audio/ogg",
    });
    assert.equal(uploads.length, 2);
    assert.equal(uploads[1].fileType, "opus");
    assert.equal(uploads[1].duration, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.7 (4): GET/PUT /api/settings/tts and POST /api/settings/tts/test auth, same-origin, validation, atomic 0600 save, hot reload & zero key leak", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v037-tts-api-"));
  const envPath = path.join(tmpDir, ".env");
  const runtimePath = path.join(tmpDir, "runtime.json");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const prevEnv = {
    FISH_API_KEY: process.env.FISH_API_KEY,
    FISH_REFERENCE_ID: process.env.FISH_REFERENCE_ID,
    FISH_SPEED: process.env.FISH_SPEED,
    FISH_MODEL: process.env.FISH_MODEL,
  };
  /** @type {any} */
  let runtimeManager = null;
  /** @type {any} */
  let store = null;
  /** @type {any} */
  let webchat = null;

  try {
    fs.writeFileSync(
      envPath,
      "# existing comment\nFISH_API_KEY=fish_old_secret_1234\n",
      { encoding: "utf8", mode: 0o600 }
    );
    process.env.FISH_API_KEY = "fish_old_secret_1234";

  const baseRuntime = {
    models: {
      chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:11434/v1", apiKey: "k", model: "m" },
    },
    rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
    depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 5, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "fallback",
      outboundTtsEnabled: true,
      fishTts: {
        baseUrl: "https://api.fish.audio",
        apiKey: "${FISH_API_KEY}",
        model: "s3-pro-free",
        referenceId: "abcdef10355",
        speed: 0.95,
        dynamicSpeedEnabled: true,
        minSpeed: 0.8,
        maxSpeed: 1.25,
        format: "opus",
      },
    },
  };
  fs.writeFileSync(runtimePath, JSON.stringify(baseRuntime, null, 2), "utf8");

  runtimeManager = createRuntimeConfigManager(runtimePath, {
    logger: SILENT_LOGGER,
  });
  store = new SessionStore(":memory:");
  const syntheticOpus = buildSyntheticOggOpus({
    preSkip: 312,
    granule: 48000n + 312n, // 1000ms
  });
  /** @type {any[]} */
  const testCalls = [];

  webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    envFilePath: envPath,
    runtimeConfigPath: runtimePath,
    runtimeConfigManager: runtimeManager,
    agentId: "assistant",
    userId: "u1",
    store,
    chatEngine: /** @type {any} */ ({
      getRuntimeConfig: () => runtimeManager.get(),
    }),
    ttsFetchImpl: /** @type {any} */ (async (url, init) => {
      testCalls.push({
        url: String(url),
        auth: init?.headers?.Authorization || "",
        body: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(syntheticOpus, {
        status: 200,
        headers: { "Content-Type": "audio/ogg" },
      });
    }),
    logger: SILENT_LOGGER,
  });

  await webchat.start(async () => {});
    const base = webchat.getBaseUrl();
    const authHeaders = { Authorization: `Bearer ${webchat.token}` };

    // 1. Unauthenticated GET -> 401
    const unauth = await fetch(`${base}/api/settings/tts`);
    assert.equal(unauth.status, 401);

    // 2. Authenticated GET -> masked key only, never plaintext
    const getRes = await fetch(`${base}/api/settings/tts`, { headers: authHeaders });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.enabled, true);
    assert.equal(getJson.baseSpeed, 0.95);
    assert.equal(getJson.styleOffsetEnabled, false);
    assert.equal(getJson.hasApiKey, true);
    assert.equal(getJson.apiKeyMasked, "****1234");
    assert.equal(JSON.stringify(getJson).includes("fish_old_secret_1234"), false);

    // 3. Cross-origin PUT blocked -> 403
    const crossRes = await fetch(`${base}/api/settings/tts`, {
      method: "PUT",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Origin: "https://evil.example.com",
      },
      body: JSON.stringify({ enabled: true, referenceId: "abcdef10355", model: "s3-pro-free", baseSpeed: 1.0, minSpeed: 0.8, maxSpeed: 1.25 }),
    });
    assert.equal(crossRes.status, 403);

    // 4. Out-of-range baseSpeed / minSpeed > maxSpeed rejected -> 400
    const badRange = await fetch(`${base}/api/settings/tts`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        referenceId: "abcdef10355",
        model: "s3-pro-free",
        baseSpeed: 1.3,
        minSpeed: 0.8,
        maxSpeed: 1.2,
      }),
    });
    assert.equal(badRange.status, 400);

    const badMinMax = await fetch(`${base}/api/settings/tts`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        referenceId: "abcdef10355",
        model: "s3-pro-free",
        baseSpeed: 1.0,
        minSpeed: 1.2,
        maxSpeed: 0.9,
      }),
    });
    assert.equal(badMinMax.status, 400);

    // 5. Valid PUT leaving apiKey blank preserves old key, updates .env + runtime.json + hot-reloads
    const putRes = await fetch(`${base}/api/settings/tts`, {
      method: "PUT",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        referenceId: "f99999999999999999910355",
        model: "s3-pro",
        baseSpeed: 1.05,
        dynamicSpeedEnabled: true,
        styleOffsetEnabled: true,
        minSpeed: 0.85,
        maxSpeed: 1.2,
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.baseSpeed, 1.05);
    assert.equal(putJson.styleOffsetEnabled, true);
    assert.equal(runtimeManager.get().audio.fishTts.styleOffsetEnabled, true);
    assert.equal(putJson.minSpeed, 0.85);
    assert.equal(putJson.maxSpeed, 1.2);
    assert.equal(putJson.referenceId, "f99999999999999999910355");
    assert.equal(putJson.hasApiKey, true);
    assert.equal(putJson.apiKeyMasked, "****1234");

    // Verify .env preserves comment & syncs vars, runtime.json reloaded in memory
    const envAfter = fs.readFileSync(envPath, "utf8");
    assert.ok(envAfter.includes("# existing comment"));
    assert.ok(envAfter.includes("FISH_API_KEY=fish_old_secret_1234"));
    assert.ok(envAfter.includes("FISH_REFERENCE_ID=f99999999999999999910355"));
    assert.ok(envAfter.includes("FISH_SPEED=1.05"));
    assert.ok(envAfter.includes("FISH_MODEL=s3-pro"));
    assert.equal(runtimeManager.get().audio.fishTts.speed, 1.05);
    assert.equal(runtimeManager.get().audio.fishTts.referenceId, "f99999999999999999910355");

    // 6. POST /api/settings/tts/test uses temp params, returns playable data URL + durationMs, never leaks key
    const testRes = await fetch(`${base}/api/settings/tts/test`, {
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        referenceId: "temp_ref_888",
        model: "s3-pro-free",
        baseSpeed: 1.12,
        minSpeed: 0.8,
        maxSpeed: 1.25,
        apiKey: "fish_temp_secret_7777",
      }),
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.ok(testJson.audioDataUrl.startsWith("data:audio/ogg;base64,"));
    assert.equal(testJson.speed, 1.12);
    assert.equal(testJson.durationMs, 1000);
    assert.equal(JSON.stringify(testJson).includes("fish_temp_secret_7777"), false);
    assert.equal(testCalls.length, 1);
    assert.equal(testCalls[0].body.reference_id, "temp_ref_888");
    assert.equal(testCalls[0].body.prosody.speed, 1.12);

    // 7. self-inspector redacts FISH_API_KEY
    assert.ok(REDACTED_ENV_VAR_NAMES.includes("FISH_API_KEY"));
    assert.equal(
      redactSensitiveString("err with fish_old_secret_1234 leaked").includes("fish_old_secret_1234"),
      false
    );
  } finally {
    await webchat?.stop?.();
    runtimeManager?.close?.();
    store?.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("v0.3.7 (5): WebUI drawer Capabilities tab includes 语音与音色 card & subpage with zero external CDN", () => {
  const html = renderWebChatHtml("assistant");
  assert.equal(/<(?:script|link)\b[^>]+https?:\/\//i.test(html), false);
  assert.ok(html.includes('id="openTtsSubBtn"'));
  assert.ok(html.includes("语音与音色"));
  assert.ok(html.includes('id="subpageTts"'));
  assert.ok(html.includes("← 返回 · 语音与音色"));
  assert.ok(html.includes('id="ttsReferenceIdInput"'));
  assert.ok(html.includes('id="ttsBaseSpeedRange"'));
  assert.ok(html.includes('id="ttsBaseSpeedInput"'));
  assert.ok(html.includes('id="ttsDynamicSpeedInput"'));
  assert.ok(html.includes('id="ttsStyleOffsetInput"'));
  assert.ok(html.includes("语气词自动微调（±0.03）"));
  assert.ok(html.includes('id="ttsMinSpeedInput"'));
  assert.ok(html.includes('id="ttsMaxSpeedInput"'));
  assert.ok(html.includes('id="ttsApiKeyInput"'));
  assert.ok(html.includes('id="ttsPreviewAudio"'));
  assert.ok(html.includes('id="testTtsBtn"'));
  assert.ok(html.includes('id="saveTtsBtn"'));
});

test("v0.3.7 (6): stt-pipeline.mjs removes dead empty-shell acoustic branches and preserves real objective transcript/events", async () => {
  const sttSrc = fs.readFileSync(
    path.resolve("src/audio/stt-pipeline.mjs"),
    "utf8"
  );
  // Dead SenseVoiceSmall-absent shell branches are removed
  assert.equal(sttSrc.includes("extractRawAcousticFeaturesFromPayload"), false);
  assert.equal(sttSrc.includes("pitch_variation"), false);
  assert.equal(sttSrc.includes("pause_ratio"), false);

  const parsed = parseSenseVoiceOutput("<|zh|><|HAPPY|><|Laughter|><|Speech|>今天真不错", {
    durationSec: 2.0,
  });
  assert.equal(parsed.text, "今天真不错");
  assert.deepEqual(parsed.events, ["LAUGHTER", "SPEECH"]);
  assert.equal(parsed.emotion, "HAPPY");
  assert.match(parsed.acousticNote, /时长 2s/);
  assert.match(parsed.acousticNote, /声学事件：笑声/);
  assert.match(parsed.acousticNote, /SenseVoice原始标签：HAPPY/);

  const stt = new SenseVoiceSttPipeline({
    getAudioConfig: () => ({
      inboundSttEnabled: true,
      unsupportedFallbackText: "fallback",
      outboundTtsEnabled: false,
      senseVoice: { url: "http://127.0.0.1:8000/api/v1/asr" },
    }),
    fetchImpl: /** @type {any} */ (async () =>
      new Response(
        JSON.stringify({
          raw_text: "<|zh|><|NEUTRAL|><|Breath|><|Speech|>好累呀",
          prosody: { pitch_variation: "fake", stress: "fake", pauses: "fake" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )),
    logger: SILENT_LOGGER,
  });

  const res = await stt.transcribe(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 0x22)]), {
    durationSec: 1.5,
    enableFfprobe: false,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.text, "好累呀");
    assert.ok(res.acousticFeatures.some((f) => f.includes("声学事件：换气/停顿")));
    assert.equal(res.acousticFeatures.some((f) => f.includes("音高波动") || f.includes("重音") || f.includes("停顿：")), false);
  }
});
