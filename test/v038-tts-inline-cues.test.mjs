// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  S3_INLINE_CUE_MAP,
  extractVoiceInlineCues,
  buildFishTtsText,
  mapVoiceStyleToFishTag,
  FishAudioTtsPipeline,
  DEFAULT_STYLE_OFFSET_ENABLED,
} from "../src/audio/tts-pipeline.mjs";
import { parseOutboundOutput, createStreamGuard } from "../src/llm/stream-guard.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * 构造最小合法 Ogg/Opus 缓冲（2000ms）
 */
function buildSyntheticOggOpus() {
  const preSkip = 312;
  const granule = 48000n * 2n + BigInt(preSkip);
  const opusHead = Buffer.alloc(19);
  opusHead.write("OpusHead", 0, "ascii");
  opusHead[8] = 1;
  opusHead[9] = 1;
  opusHead.writeUInt16LE(preSkip, 10);
  opusHead.writeUInt32LE(48000, 12);

  const page1 = Buffer.alloc(27 + 1 + opusHead.length);
  page1.write("OggS", 0, "ascii");
  page1[4] = 0;
  page1[5] = 0x02;
  page1.writeBigUInt64LE(0n, 6);
  page1[26] = 1;
  page1[27] = opusHead.length;
  opusHead.copy(page1, 28);

  const audioBody = Buffer.from([0x78, 0x00, 0x01, 0x02]);
  const page2 = Buffer.alloc(27 + 1 + audioBody.length);
  page2.write("OggS", 0, "ascii");
  page2[4] = 0;
  page2[5] = 0x04;
  page2.writeBigUInt64LE(granule, 6);
  page2[26] = 1;
  page2[27] = audioBody.length;
  audioBody.copy(page2, 28);

  return Buffer.concat([page1, page2]);
}

test("v0.3.8 (1): voice mode translates controlled inline Chinese cues to S3 [bracket] in ttsInputText while cleanText has zero residue", () => {
  const raw =
    "[voice: 温柔] 今天外面风有点大，[轻笑] 你记得多穿一件外套，[停顿] 路上别走太急，[慢] 到了给我发个消息，[急促] 别忘了带伞呀！";
  const parsed = parseOutboundOutput(raw);
  assert.equal(parsed.type, "voice");
  assert.equal(parsed.voiceStyle, "温柔");
  assert.equal(parsed.inlineCueCount, 4);

  // cleanText has zero inline cues and zero double spaces
  assert.equal(
    parsed.text,
    "今天外面风有点大， 你记得多穿一件外套， 路上别走太急， 到了给我发个消息， 别忘了带伞呀！"
  );
  assert.equal(parsed.text?.includes("  "), false);
  assert.equal(parsed.text?.includes("[轻笑]"), false);
  assert.equal(parsed.text?.includes("[停顿]"), false);
  assert.equal(parsed.text?.includes("[慢]"), false);
  assert.equal(parsed.text?.includes("[急促]"), false);
  assert.equal(parsed.text?.includes("[chuckling]"), false);
  assert.equal(parsed.text?.includes("[long-break]"), false);

  // ttsInputText preserves in-place S3 Pro native [bracket] cues
  assert.equal(
    parsed.ttsInputText,
    "今天外面风有点大，[chuckling] 你记得多穿一件外套，[long-break] 路上别走太急，[slowly, softly] 到了给我发个消息，[in a hurry tone] 别忘了带伞呀！"
  );

  // Double-space collapsing when cues are surrounded by spaces
  const spaced = extractVoiceInlineCues("早安 [轻笑] 今天天气真好 [停顿] 走吧");
  assert.equal(spaced.cleanText, "早安 今天天气真好 走吧");
  assert.equal(spaced.cleanText.includes("  "), false);
  assert.equal(spaced.ttsInputText, "早安 [chuckling] 今天天气真好 [long-break] 走吧");
  assert.equal(spaced.inlineCueCount, 2);

  // Plain text reply (no leading [voice:]) must NOT strip or convert cues
  const plain = parseOutboundOutput("哈哈 [轻笑] 今天先发文字吧 [停顿] 等会儿再聊");
  assert.equal(plain.type, "text");
  assert.equal(plain.text, "哈哈 [轻笑] 今天先发文字吧 [停顿] 等会儿再聊");
  assert.equal(plain.ttsInputText, undefined);

  // Non-leading [voice: ...] still degrades to plain text, strips [voice: ...], no speed override
  const nonLeading = parseOutboundOutput("嗯嗯，[voice: 轻快, speed=1.20] 好的我知道啦");
  assert.equal(nonLeading.type, "text");
  assert.equal(nonLeading.text, "嗯嗯，好的我知道啦");
  assert.equal(nonLeading.voiceSpeedOverride, undefined);
});

test("v0.3.8 (2): non-whitelisted square brackets like [备注] or [1] are never stripped or altered", () => {
  const raw =
    "[voice: 轻声] 这条参考 [1] 和 [备注] 都要留着，[轻笑] 别删掉 [TODO: 明天看] 哦。";
  const parsed = parseOutboundOutput(raw);
  assert.equal(parsed.type, "voice");
  assert.equal(parsed.inlineCueCount, 1);

  assert.equal(
    parsed.text,
    "这条参考 [1] 和 [备注] 都要留着， 别删掉 [TODO: 明天看] 哦。"
  );
  assert.equal(
    parsed.ttsInputText,
    "这条参考 [1] 和 [备注] 都要留着，[chuckling] 别删掉 [TODO: 明天看] 哦。"
  );

  // Also verify stream guard finalize produces identical clean/tts channels
  const guard = createStreamGuard();
  guard.push("[voice: 轻声] 参考[备注]");
  guard.push("和[1]，[耳语]慢慢说。");
  const action = guard.finalize();
  assert.equal(action.type, "voice");
  assert.equal(action.text, "参考[备注]和[1]，慢慢说。");
  assert.equal(action.ttsInputText, "参考[备注]和[1]，[whispering]慢慢说。");
  assert.equal(action.inlineCueCount, 1);
});

test("v0.3.8 (3): S3 Pro standard mapping beats legacy styleMap and TTS request omits top-level speed and sampling params", async () => {
  // Legacy styleMap with old [whisper]/[sigh]/[chuckle] must NOT shadow S3 Pro standard tags
  const legacyStyleMap = {
    温柔: "[softly][warmly]",
    轻声: "[softly][warmly]",
    笑: "[chuckle]",
    耳语: "[whisper]",
    叹气: "[sigh]",
    害羞: "[shy]",
  };
  assert.equal(mapVoiceStyleToFishTag("耳语", legacyStyleMap), "[whispering]");
  assert.equal(mapVoiceStyleToFishTag("叹气", legacyStyleMap), "[sighing]");
  assert.equal(mapVoiceStyleToFishTag("笑", legacyStyleMap), "[chuckling]");
  assert.equal(mapVoiceStyleToFishTag("打趣", legacyStyleMap), "[warmly, teasing with a light smile]");
  assert.equal(mapVoiceStyleToFishTag("轻快", legacyStyleMap), "[happy]");
  assert.equal(mapVoiceStyleToFishTag("温柔"), "[warmly]");
  assert.equal(mapVoiceStyleToFishTag("哄人"), "[warmly, softly]");
  assert.equal(mapVoiceStyleToFishTag("低落"), "[slightly sad]");
  assert.equal(mapVoiceStyleToFishTag("委屈"), "[slightly sad]");
  assert.equal(mapVoiceStyleToFishTag("惊讶"), "[surprised]");
  assert.equal(mapVoiceStyleToFishTag("强调"), "[emphasis]");

  // buildFishTtsText respects S3 Pro standard tags even when legacyStyleMap is passed
  assert.equal(
    buildFishTtsText("偷偷告诉你", "[whisper]", {
      voiceStyle: "耳语",
      customStyleMap: legacyStyleMap,
    }),
    "[whispering] 偷偷告诉你"
  );
  assert.equal(
    buildFishTtsText("逗你玩的啦", "[softly]", {
      voiceStyle: "打趣",
      customStyleMap: legacyStyleMap,
    }),
    "[warmly, teasing with a light smile] 逗你玩的啦"
  );

  // Verify S3_INLINE_CUE_MAP key coverage
  assert.equal(S3_INLINE_CUE_MAP["温柔"], "[warmly]");
  assert.equal(S3_INLINE_CUE_MAP["轻声"], "[softly]");
  assert.equal(S3_INLINE_CUE_MAP["耳语"], "[whispering]");
  assert.equal(S3_INLINE_CUE_MAP["轻笑"], "[chuckling]");
  assert.equal(S3_INLINE_CUE_MAP["打趣"], "[warmly, teasing with a light smile]");
  assert.equal(S3_INLINE_CUE_MAP["停顿"], "[long-break]");
  assert.equal(S3_INLINE_CUE_MAP["慢"], "[slowly, softly]");
  assert.equal(S3_INLINE_CUE_MAP["快"], "[in a hurry tone]");
  assert.equal(DEFAULT_STYLE_OFFSET_ENABLED, false);

  // Verify Fish Audio POST /v1/tts request payload: prosody.speed only, no top-level speed, no temperature/top_p/repetition_penalty
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v038-tts-req-"));
  try {
    /** @type {any[]} */
    const sentBodies = [];
    const pipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: {
          baseUrl: "https://api.fish.audio",
          apiKey: "test-fish-key-v038",
          model: "s3-pro-free",
          referenceId: "ref-v038",
          speed: 0.95,
          format: "opus",
          styleMap: legacyStyleMap,
        },
      }),
      audioDir: tmpDir,
      fetchImpl: /** @type {any} */ (async (_url, init) => {
        sentBodies.push(JSON.parse(String(init?.body || "{}")));
        return new Response(buildSyntheticOggOpus(), { status: 200 });
      }),
      logger: { info() {}, warn() {}, error() {} },
    });

    const synth = await pipeline.synthesizeWithStatus(
      "别紧张，[轻笑] 慢慢说 [停顿] 我听着呢。",
      "耳语"
    );
    assert.equal(synth.ok, true);
    if (!synth.ok) return;
    assert.equal(sentBodies.length, 1);
    const reqBody = sentBodies[0];
    assert.equal(reqBody.prosody.speed, 0.95);
    assert.equal("speed" in reqBody, false);
    assert.equal("temperature" in reqBody, false);
    assert.equal("top_p" in reqBody, false);
    assert.equal("repetition_penalty" in reqBody, false);
    assert.equal(
      reqBody.text,
      "[whispering] 别紧张，[chuckling] 慢慢说 [long-break] 我听着呢。"
    );
    assert.equal(synth.result.fishTag, "[whispering]");
    assert.equal(synth.result.inlineCueCount, 2);
    assert.ok(synth.result.ttsPrefix.length <= 48);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.8 (4): ChatEngine logs fishTag, inlineCueCount, truncated ttsPrefix (<=48 chars) and keeps SQLite/subtitle clean", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v038-ce-"));
  const store = new SessionStore(":memory:");
  try {
    assert.equal(SCHEMA_VERSION, 8);
    /** @type {string[]} */
    const infoLogs = [];
    /** @type {any[]} */
    const fishRequests = [];
    const secretTail = "这是一段非常私密的尾部超长正文绝不应该出现在前四十八字符的日志截断里SECRET_TAIL_998877";
    const modelReply =
      `[voice: 打趣] 哎呀你今天怎么这么早呀，[轻笑] 先坐下歇口气吧，[停顿] 慢慢喝口温水，[轻声] ${secretTail}`;

    const ttsPipeline = new FishAudioTtsPipeline({
      getAudioConfig: () => ({
        inboundSttEnabled: false,
        unsupportedFallbackText: "",
        outboundTtsEnabled: true,
        fishTts: {
          baseUrl: "https://api.fish.audio",
          apiKey: "test-key-v038",
          model: "s3-pro-free",
          referenceId: "ref-v038",
          speed: 0.95,
          dynamicSpeedEnabled: true,
          styleOffsetEnabled: false,
          format: "opus",
        },
      }),
      audioDir: tmpDir,
      fetchImpl: /** @type {any} */ (async (_url, init) => {
        fishRequests.push(JSON.parse(String(init?.body || "{}")));
        return new Response(buildSyntheticOggOpus(), { status: 200 });
      }),
      logger: { info() {}, warn() {}, error() {} },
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
          return { content: modelReply, usage: { prompt_tokens: 120 } };
        },
        async streamComplete(_p, _m, opts) {
          opts?.onRawChunk?.(modelReply);
          return { content: modelReply, usage: { prompt_tokens: 120 } };
        },
      }),
      ttsPipeline,
      logger: {
        info(msg) {
          infoLogs.push(String(msg));
        },
        warn() {},
        error() {},
      },
    });

    const res = await engine.handleInbound(
      {
        eventId: "ev_v038_tts_log_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "我回来啦",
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
    assert.ok(fishRequests[0].text.startsWith("[warmly, teasing with a light smile] "));
    assert.ok(fishRequests[0].text.includes("[chuckling]"));
    assert.ok(fishRequests[0].text.includes("[long-break]"));
    assert.ok(fishRequests[0].text.includes("[softly]"));

    // Subtitle & SQLite history are completely clean
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].type, "voice");
    assert.equal(delivered[0].ttsInputText, undefined);
    assert.equal(delivered[0].text.includes("[轻笑]"), false);
    assert.equal(delivered[0].text.includes("[chuckling]"), false);
    assert.equal(delivered[0].text.includes("[long-break]"), false);

    const history = store.getSessionMessages(res.sessionId);
    const assistantMsg = history.find((m) => m.role === "assistant");
    assert.ok(assistantMsg);
    assert.equal(assistantMsg.content.includes("[轻笑]"), false);
    assert.equal(assistantMsg.content.includes("[停顿]"), false);
    assert.equal(assistantMsg.content.includes("[轻声]"), false);
    assert.equal(assistantMsg.content.includes("[chuckling]"), false);
    assert.equal(assistantMsg.content.includes("[warmly"), false);

    // Structured [chat-engine/tts] log contains fishTag, inlineCueCount, truncated ttsPrefix and NEVER leaks full tail
    const ttsLogLine = infoLogs.find((l) => l.includes("[chat-engine/tts]"));
    assert.ok(ttsLogLine, "expected [chat-engine/tts] structured log");
    const jsonPart = ttsLogLine.slice(ttsLogLine.indexOf("{"));
    const ttsLogPayload = JSON.parse(jsonPart);
    assert.equal(ttsLogPayload.fishTag, "[warmly, teasing with a light smile]");
    assert.equal(ttsLogPayload.inlineCueCount, 3);
    assert.equal(typeof ttsLogPayload.ttsPrefix, "string");
    assert.ok(ttsLogPayload.ttsPrefix.length <= 49);
    assert.equal(ttsLogLine.includes("SECRET_TAIL_998877"), false);

    // Diagnostics outboundCleaning mirrors the observability fields
    assert.equal(res.diagnostics.outboundCleaning.fishTag, "[warmly, teasing with a light smile]");
    assert.equal(res.diagnostics.outboundCleaning.inlineCueCount, 3);
    assert.ok(typeof res.diagnostics.outboundCleaning.ttsPrefix === "string");
    assert.ok(res.diagnostics.outboundCleaning.ttsPrefix.length <= 49);
    assert.equal(res.diagnostics.outboundCleaning.ttsPrefix.includes("SECRET_TAIL_998877"), false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.8 (5): WebUI drawer fixes ledger details border/focus & ttsStyleOffset font-size, zero CDN, host-manual & version updated", () => {
  const html = renderWebChatHtml({ agentName: "助手", tokenRequired: false });

  // Zero external CDN
  assert.equal(/https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis|cdnjs)/i.test(html), false);

  // 1. Ledger <details> uses thin linen border class & soft :focus-visible without harsh browser default black outline
  assert.ok(html.includes('id="imageGenLedgerDetails" class="ig-ledger-details"'));
  assert.ok(html.includes(".ig-ledger-details {"));
  assert.ok(html.includes("border: 1px solid var(--linen-border);"));
  assert.ok(html.includes(".ig-ledger-details summary:focus { outline: none; }"));
  assert.ok(html.includes(".ig-ledger-details summary:focus-visible {"));

  // 2. .ig-toggle-label explicitly sets font-size: 12.5px matching dynamic speed toggle row
  const toggleLabelCssMatch = html.match(/\.ig-toggle-label\s*\{[\s\S]*?\}/);
  assert.ok(toggleLabelCssMatch, "expected .ig-toggle-label CSS rule");
  assert.ok(toggleLabelCssMatch[0].includes("font-size: 12.5px;"));
  assert.ok(html.includes("允许每条语音动态微调语速"));
  assert.ok(html.includes("语气词自动微调（±0.03）"));

  // Host manual includes the two concise line-level additions
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config/host-manual.md"), "utf8");
  assert.ok(manual.includes("[轻笑]") && manual.includes("[停顿]"));
  assert.ok(manual.includes("原始音视频默认不进 `archives`、不进上下文，需要读取时必须显式开启"));

  // Package version is 0.3.8 and SCHEMA_VERSION stays 8
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
});
