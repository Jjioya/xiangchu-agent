// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import {
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_UNSUPPORTED_AUDIO_FALLBACK,
  parseSenseVoiceOutput,
  validateAudioBuffer,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import { loadRuntimeConfig } from "../src/core/config-loader.mjs";

const VALID_OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 0x11)]);
const VALID_WEBM = Buffer.concat([
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]),
  Buffer.alloc(32, 0x22),
]);
const VALID_WAV = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVEfmt "),
  Buffer.alloc(16, 0x00),
]);

test("parseSenseVoiceOutput strips control tags and maps emotions & paralinguistic events to natural Chinese tone hints", () => {
  // Neutral -> no redundant tone hint
  const neutral = parseSenseVoiceOutput(
    "<|zh|><|NEUTRAL|><|Speech|><|woitn|>今天晚上吃什么呀"
  );
  assert.equal(neutral.text, "今天晚上吃什么呀");
  assert.equal(neutral.language, "zh");
  assert.equal(neutral.emotion, "NEUTRAL");
  assert.equal(neutral.acousticNote, "");

  // EMO_UNKNOWN -> no redundant tone hint
  const unknown = parseSenseVoiceOutput(
    "<|zh|><|EMO_UNKNOWN|><|Speech|><|withitn|>好的，我一会儿出发。"
  );
  assert.equal(unknown.text, "好的，我一会儿出发。");
  assert.equal(unknown.acousticNote, "");

  // Laughter only -> objective acoustic event label (no subjective emotion verdict)
  const laugh = parseSenseVoiceOutput(
    "<|zh|><|NEUTRAL|><|Laughter|><|Speech|>哈哈这也太好笑了吧"
  );
  assert.equal(laugh.text, "哈哈这也太好笑了吧");
  assert.equal(laugh.acousticNote, "[语音声学特征：声学事件：笑声]");

  // Breath only -> objective acoustic event label (no subjective "略显疲惫")
  const breath = parseSenseVoiceOutput(
    "<|zh|><|EMO_UNKNOWN|><|Breath|><|Speech|>终于下班了，好累呀"
  );
  assert.equal(breath.text, "终于下班了，好累呀");
  assert.match(breath.acousticNote, /换气\/停顿/);
  assert.equal(breath.acousticNote.includes("略显疲惫"), false);

  // Raw SenseVoice tag + paralinguistic event combined (no subjective "有些低落")
  const sadCry = parseSenseVoiceOutput(
    "<|zh|><|SAD|><|Cry|><|Speech|><|woitn|>今天项目又延期了"
  );
  assert.equal(sadCry.text, "今天项目又延期了");
  assert.equal(sadCry.emotion, "SAD");
  assert.ok(sadCry.events.includes("CRY"));
  assert.equal(sadCry.acousticNote, "[语音声学特征：声学事件：哭腔/抽泣；SenseVoice原始标签：SAD]");
  assert.equal(sadCry.acousticNote.includes("有些低落"), false);

  // All other raw tags passed objectively without subjective Chinese emotion verdicts
  assert.equal(
    parseSenseVoiceOutput("<|zh|><|HAPPY|><|Speech|>太棒了").acousticNote,
    "[语音声学特征：SenseVoice原始标签：HAPPY]"
  );
  assert.equal(
    parseSenseVoiceOutput("<|zh|><|ANGRY|><|Speech|>怎么又这样").acousticNote,
    "[语音声学特征：SenseVoice原始标签：ANGRY]"
  );
  assert.equal(
    parseSenseVoiceOutput("<|zh|><|FEARFUL|><|Speech|>有点担心").acousticNote,
    "[语音声学特征：SenseVoice原始标签：FEARFUL]"
  );
  assert.equal(
    parseSenseVoiceOutput("<|zh|><|DISGUSTED|><|Speech|>真无语").acousticNote,
    "[语音声学特征：SenseVoice原始标签：DISGUSTED]"
  );
  assert.equal(
    parseSenseVoiceOutput("<|zh|><|SURPRISED|><|Speech|>真的吗").acousticNote,
    "[语音声学特征：SenseVoice原始标签：SURPRISED]"
  );
});

test("validateAudioBuffer accepts valid audio containers and rejects empty, fake, or oversized buffers", () => {
  const okOgg = validateAudioBuffer(VALID_OGG, "audio/opus");
  assert.equal(okOgg.ok, true);
  if (okOgg.ok) {
    assert.equal(okOgg.mimeType, "audio/opus");
    assert.equal(okOgg.ext, ".opus");
  }

  const okWebm = validateAudioBuffer(VALID_WEBM, "audio/webm;codecs=opus");
  assert.equal(okWebm.ok, true);
  if (okWebm.ok) {
    assert.equal(okWebm.mimeType, "audio/webm");
    assert.equal(okWebm.ext, ".webm");
  }

  const okWav = validateAudioBuffer(VALID_WAV, "audio/wav");
  assert.equal(okWav.ok, true);

  // Empty -> 400
  const empty = validateAudioBuffer(Buffer.alloc(0), "audio/ogg");
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.equal(empty.statusCode, 400);

  // Fake text/HTML pretending to be audio -> 400
  const fake = validateAudioBuffer(Buffer.from("<html>not audio</html>"), "audio/ogg");
  assert.equal(fake.ok, false);
  if (!fake.ok) assert.equal(fake.statusCode, 400);

  // Disallowed MIME -> 400
  const badMime = validateAudioBuffer(VALID_OGG, "text/plain");
  assert.equal(badMime.ok, false);
  if (!badMime.ok) assert.equal(badMime.statusCode, 400);

  // Oversized -> 413
  const bigBuf = Buffer.concat([VALID_OGG, Buffer.alloc(1024)]);
  const oversized = validateAudioBuffer(bigBuf, "audio/ogg", 512);
  assert.equal(oversized.ok, false);
  if (!oversized.ok) assert.equal(oversized.statusCode, 413);
});

test("SenseVoiceSttPipeline supports hot-reload toggle, calls SenseVoiceSmall HTTP API, and degrades gracefully on disabled/offline/timeout/empty", async () => {
  /** @type {import('../src/types.mjs').AudioConfig} */
  const audioCfg = {
    inboundSttEnabled: false,
    unsupportedFallbackText: DEFAULT_UNSUPPORTED_AUDIO_FALLBACK,
    outboundTtsEnabled: false,
    senseVoice: {
      url: "http://127.0.0.1:8000/api/v1/asr",
      lang: "auto",
      timeoutMs: 80,
      maxAudioBytes: DEFAULT_MAX_AUDIO_BYTES,
    },
  };

  let fetchCalls = 0;
  /** @type {'ok'|'offline'|'http500'|'timeout'|'empty'} */
  let mode = "ok";
  let lastUrl = "";
  let lastLang = "";

  const mockFetch = async (url, init) => {
    fetchCalls += 1;
    lastUrl = String(url);
    const form = /** @type {FormData} */ (init?.body);
    lastLang = String(form?.get?.("lang") || "");

    if (mode === "offline") {
      throw new Error("fetch failed: ECONNREFUSED 127.0.0.1:8000");
    }
    if (mode === "http500") {
      return new Response("Internal Server Error", { status: 500 });
    }
    if (mode === "timeout") {
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
    if (mode === "empty") {
      return new Response(
        JSON.stringify({
          result: [{ key: "voice", raw_text: "<|zh|><|NEUTRAL|><|Speech|>" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        result: [
          {
            key: "voice",
            raw_text: "<|zh|><|HAPPY|><|Laughter|><|Speech|><|woitn|>今天天气真好呀",
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const pipeline = new SenseVoiceSttPipeline({
    getAudioConfig: () => audioCfg,
    fetchImpl: /** @type {any} */ (mockFetch),
    logger: { info() {}, warn() {}, error() {} },
  });

  // 1. Disabled -> graceful fallback, 0 network calls
  const disabledRes = await pipeline.transcribe(VALID_OGG, {
    fileName: "a.opus",
    mimeType: "audio/opus",
  });
  assert.equal(disabledRes.ok, false);
  if (!disabledRes.ok) {
    assert.equal(disabledRes.reason, "disabled");
    assert.equal(disabledRes.fallbackText, DEFAULT_UNSUPPORTED_AUDIO_FALLBACK);
  }
  assert.equal(fetchCalls, 0);

  // 2. Hot-reload enable -> calls SenseVoiceSmall and parses text + acousticNote
  audioCfg.inboundSttEnabled = true;
  mode = "ok";
  const okRes = await pipeline.transcribe(VALID_OGG, {
    fileName: "a.opus",
    mimeType: "audio/opus",
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.text, "今天天气真好呀");
    assert.equal(okRes.acousticNote, "[语音声学特征：声学事件：笑声；SenseVoice原始标签：HAPPY]");
  }
  assert.equal(lastUrl, "http://127.0.0.1:8000/api/v1/asr");
  assert.equal(lastLang, "auto");

  // 3. Offline -> graceful fallback
  mode = "offline";
  const offlineRes = await pipeline.transcribe(VALID_OGG);
  assert.equal(offlineRes.ok, false);
  if (!offlineRes.ok) {
    assert.equal(offlineRes.reason, "network_error");
    assert.equal(offlineRes.fallbackText, DEFAULT_UNSUPPORTED_AUDIO_FALLBACK);
  }

  // 4. HTTP 500 -> graceful fallback
  mode = "http500";
  const httpErrRes = await pipeline.transcribe(VALID_OGG);
  assert.equal(httpErrRes.ok, false);
  if (!httpErrRes.ok) {
    assert.equal(httpErrRes.reason, "http_error");
    assert.equal(httpErrRes.fallbackText, DEFAULT_UNSUPPORTED_AUDIO_FALLBACK);
  }

  // 5. Timeout -> graceful fallback
  mode = "timeout";
  const timeoutRes = await pipeline.transcribe(VALID_OGG);
  assert.equal(timeoutRes.ok, false);
  if (!timeoutRes.ok) {
    assert.equal(timeoutRes.reason, "timeout");
    assert.equal(timeoutRes.fallbackText, DEFAULT_UNSUPPORTED_AUDIO_FALLBACK);
  }

  // 6. Empty transcript (only tags) -> graceful fallback
  mode = "empty";
  const emptyRes = await pipeline.transcribe(VALID_OGG);
  assert.equal(emptyRes.ok, false);
  if (!emptyRes.ok) {
    assert.equal(emptyRes.reason, "empty_transcript");
    assert.equal(emptyRes.fallbackText, DEFAULT_UNSUPPORTED_AUDIO_FALLBACK);
  }
});

test("runtime.json interpolates SENSEVOICE_URL and SENSEVOICE_LANG with defaults and overrides", () => {
  const runtimePath = path.resolve("config", "runtime.json.example");

  const defaults = loadRuntimeConfig(runtimePath, {
    env: {
      CHAT_API_BASE: "https://chat.local",
      CHAT_API_KEY: "k",
      CHAT_MODEL: "m",
      WORKER_API_BASE: "",
      WORKER_API_KEY: "",
      WORKER_MODEL: "",
      FISH_API_KEY: "",
    },
    strict: true,
  });

  assert.equal(defaults.missingVars.length, 0);
  assert.equal(
    defaults.config.audio.senseVoice?.url,
    "http://127.0.0.1:8000/api/v1/asr"
  );
  assert.equal(defaults.config.audio.senseVoice?.lang, "auto");
  assert.equal(defaults.config.audio.senseVoice?.timeoutMs, 15000);

  const custom = loadRuntimeConfig(runtimePath, {
    env: {
      CHAT_API_BASE: "https://chat.local",
      CHAT_API_KEY: "k",
      CHAT_MODEL: "m",
      WORKER_API_BASE: "",
      WORKER_API_KEY: "",
      WORKER_MODEL: "",
      FISH_API_KEY: "",
      SENSEVOICE_URL: "http://127.0.0.1:18000/api/v1/asr",
      SENSEVOICE_LANG: "zh",
    },
    strict: true,
  });

  assert.equal(
    custom.config.audio.senseVoice?.url,
    "http://127.0.0.1:18000/api/v1/asr"
  );
  assert.equal(custom.config.audio.senseVoice?.lang, "zh");
});


test("v0.2.17 DEFAULT_UNSUPPORTED_AUDIO_FALLBACK uses neutral system notice wording (no ghostwriting)", () => {
  assert.equal(DEFAULT_UNSUPPORTED_AUDIO_FALLBACK, "语音识别服务暂不可用，请先发送文字消息。");
  assert.equal(DEFAULT_UNSUPPORTED_AUDIO_FALLBACK.includes("发我吧"), false);
});
