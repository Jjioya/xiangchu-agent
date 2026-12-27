// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const V020P1_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p1-test-"));
after(() => fs.rmSync(V020P1_TEST_TMP_DATA, { recursive: true, force: true }));

import {
  FeishuChannel,
  parseFeishuInboundPayload,
  MAX_INBOUND_POST_IMAGES,
} from "../src/channels/feishu.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import {
  assemblePromptMessages,
  formatCurrentDateTimeAnchor,
  formatDepth2Content,
  UNKNOWN_STICKER_FENCE,
} from "../src/core/prompt-slot.mjs";
import {
  ButlerRunner,
  clampButlerSummary,
  isLongDocumentTask,
  normalizeButlerCallArgs,
} from "../src/butler/butler-runner.mjs";
import { LightweightMcpBus, resolveWhitelistedReadPath } from "../src/butler/mcp-bus.mjs";
import {
  PrivateWorkspace,
  collectProtectedPrivatePaths,
  collectWorkspaceAllowedReadDirs,
} from "../src/core/private-workspace.mjs";
import {
  createStreamGuard,
  parseOutboundOutput,
  stripOutboundStickerTags,
} from "../src/llm/stream-guard.mjs";
import { extractAndResolveStickerTag } from "../src/core/file-utils.mjs";
import {
  parseSenseVoiceOutput,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
import { isExecutedAsMainModule } from "../tools/upgrade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

function makeStaticConfig() {
  return {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: true,
        appId: "cli_app",
        appSecret: "cli_secret",
        connectionMode: /** @type {'websocket'} */ ("websocket"),
        eventDedupTtlHours: 24,
      },
      webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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
      outboundTtsEnabled: false,
      sttHotwords: ["星河", "助手", "助手"],
      senseVoice: {
        url: "http://127.0.0.1:18091/api/v1/asr",
        lang: "auto",
        timeoutMs: 3000,
      },
    },
    butler: {
      enabled: true,
      maxSummaryChars: 400,
      longDocMaxSummaryChars: 6000,
      maxSteps: 4,
      timeoutMs: 20000,
      longDocTimeoutMs: 50000,
      allowedReadDirs: [],
      outputDir: path.join(V020P1_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
    ...overrides,
  };
}

test("1. Feishu post extracts multiple img nodes, enforces cap, persists zero base64, and injects explicit failure notice instead of silent drop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-post-"));
  const uploadDir = path.join(tmpDir, "uploads");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();

  // 1a. Pure 3-image post (like msg_sample_001)
  const parsed3 = parseFeishuInboundPayload(
    {
      header: { event_id: "ev_post_3imgs" },
      event: {
        message: {
          message_id: "msg_sample_001",
          chat_id: "oc_post_chat",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              title: "",
              content: [
                [{ tag: "img", image_key: "img_k1" }],
                [{ tag: "img", image_key: "img_k2" }, { tag: "img", image_key: "img_k3" }],
              ],
            },
          }),
          create_time: String(Date.now()),
        },
      },
    },
    "user1"
  );
  assert.ok(parsed3);
  assert.equal(parsed3.rawMessageType, "post");
  assert.equal(parsed3.text, "");
  assert.equal(parsed3.attachments?.length, 3);
  assert.deepEqual(
    parsed3.attachments?.map((a) => a.localPath),
    ["img_k1", "img_k2", "img_k3"]
  );
  assert.equal(parsed3.attachments?.every((a) => a.ephemeralImage === true), true);

  // 1b. Cap enforcement (> MAX_INBOUND_POST_IMAGES)
  const manyImgs = Array.from({ length: MAX_INBOUND_POST_IMAGES + 3 }, (_, i) => ({
    tag: "img",
    image_key: `img_cap_${i + 1}`,
  }));
  const parsedCapped = parseFeishuInboundPayload(
    {
      header: { event_id: "ev_post_cap" },
      event: {
        message: {
          message_id: "msg_cap",
          chat_id: "oc_post_chat",
          message_type: "post",
          content: JSON.stringify({ content: [manyImgs] }),
        },
      },
    },
    "user1"
  );
  assert.equal(parsedCapped?.attachments?.length, MAX_INBOUND_POST_IMAGES);
  assert.match(String(parsedCapped?.text || ""), /已读取前/);

  // 1c. End-to-end: 3 images download -> LLM gets 3 image_url parts, SQLite stores zero base64
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];
  /** @type {string[]} */
  const warnLogs = [];
  let failAllDownloads = false;

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_post", expire: 7200 }),
        { status: 200 }
      );
    }
    if (u.includes("/resources/")) {
      if (failAllDownloads) {
        return new Response("upstream 502", { status: 502 });
      }
      return new Response(VALID_PNG, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "收到这几张图啦", usage: { prompt_tokens: 200 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: SILENT_LOGGER,
    }),
    llmRouter,
    logger: { info() {}, warn: (m) => warnLogs.push(String(m)), error() {} },
    projectRoot: tmpDir,
  });

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    uploadDir,
    fetchImpl: /** @type {any} */ (mockFetch),
    logger: { info() {}, warn: (m) => warnLogs.push(String(m)), error() {} },
  });

  feishu._onEvent = async (ev) => {
    await engine.handleInbound(ev, {
      send: (chatId, action) => feishu.send(chatId, action),
    });
  };

  try {
    await feishu.handleRawEvent({
      header: { event_id: "ev_post_e2e_ok" },
      event: {
        message: {
          message_id: "om_post_e2e_ok",
          chat_id: "oc_post_chat",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              content: [
                [{ tag: "img", image_key: "img_1" }],
                [{ tag: "img", image_key: "img_2" }],
                [{ tag: "img", image_key: "img_3" }],
              ],
            },
          }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(capturedPrompts.length, 1);
    const userMsg1 = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.ok(Array.isArray(userMsg1.content));
    const imgParts = userMsg1.content.filter((p) => p.type === "image_url");
    assert.equal(imgParts.length, 3);

    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const dbMsgs = store.getSessionMessages(session.session_id);
    assert.equal(dbMsgs[0].content, "[用户发了 3 张图片]");
    assert.equal(dbMsgs[0].content.includes("data:image"), false);

    // 1d. Download failure on post -> NEVER silently dropped; injects explicit [图片读取失败：...] & logs warning
    failAllDownloads = true;
    await feishu.handleRawEvent({
      header: { event_id: "ev_post_e2e_fail" },
      event: {
        message: {
          message_id: "om_post_e2e_fail",
          chat_id: "oc_post_chat",
          message_type: "post",
          content: JSON.stringify({
            zh_cn: {
              content: [[{ tag: "img", image_key: "img_broken" }]],
            },
          }),
          create_time: String(Date.now() + 1000),
        },
      },
    });

    assert.equal(capturedPrompts.length, 2);
    const userMsg2 = capturedPrompts[1][capturedPrompts[1].length - 1];
    assert.equal(typeof userMsg2.content, "string");
    assert.match(String(userMsg2.content), /\[图片读取失败：.*502/);
    assert.ok(warnLogs.some((l) => /Failed to download\/validate inbound image/.test(l)));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. Feishu inbound .md file auto-saves to whitelisted inboxDir and is readable by mcpBus parse_document", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-inbox-"));
  const inboxDir = path.join(tmpDir, "data", "inbox");
  const uploadDir = path.join(tmpDir, "data", "uploads");
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: true,
      inboxDir,
      outputDir: path.join(tmpDir, "data", "butler-out"),
      allowedReadDirs: [],
      mcpServers: [],
    },
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeCfg.butler,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_inbox", expire: 7200 }),
        { status: 200 }
      );
    }
    if (u.includes("/resources/fk_handover")) {
      return new Response(Buffer.from("# 交接文档\n请完整阅读这份交接说明。", "utf8"), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    uploadDir,
    inboxDir: () => mcpBus.getInboxDir(),
    fetchImpl: /** @type {any} */ (mockFetch),
    logger: SILENT_LOGGER,
  });

  /** @type {import('../src/types.mjs').InboundEvent | null} */
  let capturedEvent = null;
  feishu._onEvent = async (ev) => {
    capturedEvent = ev;
  };

  try {
    await feishu.handleRawEvent({
      header: { event_id: "ev_inbox_md" },
      event: {
        message: {
          message_id: "om_inbox_md",
          chat_id: "chat_inbox",
          msg_type: "file",
          content: JSON.stringify({ file_key: "fk_handover", file_name: "handover.md" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.ok(capturedEvent?.attachments?.[0]);
    const savedPath = capturedEvent.attachments[0].inboxPath;
    assert.ok(savedPath && fs.existsSync(savedPath));
    assert.equal(path.dirname(savedPath), inboxDir);

    // Persisted in inboxDir and readable via mcpBus allowedReadDirs even after turn finishes
    const allowedDirs = mcpBus.getAllowedReadDirs();
    assert.ok(allowedDirs.includes(inboxDir));

    const parseRes = await mcpBus.callTool(
      "parse_document",
      { path: "handover.md" },
      { attachments: [], outputDir: mcpBus.getOutputDir(), allowedReadDirs: allowedDirs }
    );
    assert.equal(parseRes.ok, true);
    assert.match(parseRes.content, /请完整阅读这份交接说明/);
  } finally {
    mcpBus.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Copilot wording removed from prompts/code, ask_butler normalizes {action, path} & workspace/ relative prefix", async () => {
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.match(manual, /第一人称自然口语/);
  assert.match(manual, /严禁说出「副驾」「工具」「调接口」「`ask_butler`」/);
  assert.match(manual, /不要额外套 Markdown 反引号/);

  const norm1 = normalizeButlerCallArgs({ action: "read", path: "workspace/notes/readme.md" });
  assert.equal(norm1.action, "read");
  assert.equal(norm1.path, "workspace/notes/readme.md");
  assert.match(norm1.task, /workspace\/notes\/readme\.md/);

  // workspace/ relative prefix path mapping + private subdir exclusion
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-ws-"));
  const wsRoot = path.join(tmpDir, "workspace");
  const normalDir = path.join(wsRoot, "资料库");
  const notebookDir = path.join(wsRoot, "本子");
  const momentDir = path.join(wsRoot, "此刻");
  fs.mkdirSync(normalDir, { recursive: true });
  fs.mkdirSync(notebookDir, { recursive: true });
  fs.mkdirSync(momentDir, { recursive: true });
  fs.writeFileSync(path.join(normalDir, "guide.md"), "# 公开资料\n可以读取的内容。", "utf8");
  fs.writeFileSync(path.join(notebookDir, "本子.md"), "私密本子内容", "utf8");
  fs.writeFileSync(path.join(momentDir, "state.md"), "私密此刻内容", "utf8");
  fs.writeFileSync(path.join(wsRoot, "presence.json"), '{"activity":"看书"}', "utf8");

  const pwCfg = {
    sharedWorkspaceReadOnly: true,
    dir: wsRoot,
    diaryDir: path.join(tmpDir, "data", "助手", "日记"),
    notebookPath: path.join(notebookDir, "本子.md"),
    scrapbookPath: path.join(wsRoot, "剪贴本", "剪贴本.md"),
    presencePath: path.join(wsRoot, "presence.json"),
    booksDir: path.join(wsRoot, "书"),
  };

  const privateWs = new PrivateWorkspace({
    getConfig: () => pwCfg,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [], outputDir: path.join(tmpDir, "out") }),
    privateWorkspace: privateWs,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  try {
    const protectedDirs = collectProtectedPrivatePaths(pwCfg, tmpDir);
    const allowedDirs = collectWorkspaceAllowedReadDirs(pwCfg, tmpDir);
    assert.ok(allowedDirs.includes(wsRoot));
    assert.equal(protectedDirs.includes(wsRoot), false);

    // Normal subdir under workspace is ALLOWED via relative prefix
    const okRes = await mcpBus.callTool(
      "parse_document",
      { path: "workspace/资料库/guide.md" },
      { attachments: [], outputDir: mcpBus.getOutputDir(), allowedReadDirs: mcpBus.getAllowedReadDirs() }
    );
    assert.equal(okRes.ok, true);
    assert.match(okRes.content, /可以读取的内容/);

    // Private subdirs (本子 / 此刻 / presence.json) are STRICTLY BLOCKED
    for (const privPath of [
      "workspace/本子/本子.md",
      "workspace/此刻/state.md",
      "workspace/presence.json",
    ]) {
      const blocked = await mcpBus.callTool(
        "parse_document",
        { path: privPath },
        { attachments: [], outputDir: mcpBus.getOutputDir(), allowedReadDirs: mcpBus.getAllowedReadDirs() }
      );
      assert.equal(blocked.ok, false, `Expected ${privPath} to be blocked`);
    }

    assert.equal(
      resolveWhitelistedReadPath(path.join(notebookDir, "本子.md"), allowedDirs, protectedDirs),
      null
    );
  } finally {
    mcpBus.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. ButlerRunner splits short vs long-document limits/timeouts and clamps on semantic sentence boundary", async () => {
  // Semantic boundary clamp: no ugly mid-sentence "..."
  const longText = "第一句完整的话。第二句完整的话。第三句非常非常长的话这里会被裁掉";
  const clamped = clampButlerSummary(longText, 20);
  assert.equal(clamped, "第一句完整的话。第二句完整的话。");
  assert.equal(clamped.endsWith("…"), false);

  assert.equal(isLongDocumentTask("查一下今天几点了"), false);
  assert.equal(isLongDocumentTask("请完整读取这份交接文档全文"), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-butler-tier-"));
  const runtimeCfg = makeRuntimeConfig();
  /** @type {Array<{ timeoutMs?: number, systemPrompt: string }>} */
  const calls = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages, opts) => {
      calls.push({
        timeoutMs: /** @type {number | undefined} */ (opts?.timeoutMs),
        systemPrompt: String(messages[0]?.content || ""),
      });
      return {
        content: "这是完整的一段总结。".repeat(80), // 800 chars
        usage: { prompt_tokens: 100 },
      };
    },
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeCfg.butler,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const runner = new ButlerRunner({
    llmRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeCfg,
    logger: SILENT_LOGGER,
  });

  try {
    // Short query -> 400 chars & 20000ms timeout
    const shortRes = await runner.run({ task: "查一下昨天聊到的餐厅名字" });
    assert.equal(shortRes.ok, true);
    assert.ok(shortRes.summary.length <= 400);
    assert.equal(calls[0].timeoutMs, 20000);

    // Explicit long document task -> 6000 chars & 50000ms timeout (800 chars preserved in full)
    const longRes = await runner.run({ task: "请通读这份交接文档全文并整理完整要点" });
    assert.equal(longRes.ok, true);
    assert.equal(longRes.summary.length, 800);
    assert.ok((calls[1].timeoutMs ?? 0) >= 45000);
  } finally {
    mcpBus.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. Inbound STT passes raw physical acoustic features without subjective emotion labeling", async () => {
  const parsed = parseSenseVoiceOutput("<|zh|><|SAD|><|Breath|><|Speech|>今天有点晚了", {
    durationSec: 2.5,
  });
  assert.equal(parsed.text, "今天有点晚了");
  assert.match(parsed.acousticNote, /时长 2\.5s/);
  assert.match(parsed.acousticNote, /语速约 2\.4 字\/秒/);
  assert.match(parsed.acousticNote, /声学事件：换气\/停顿/);
  assert.match(parsed.acousticNote, /SenseVoice原始标签：SAD/);
  // Must NOT inject subjective Chinese emotion verdicts
  assert.equal(parsed.acousticNote.includes("有些低落"), false);
  assert.equal(parsed.acousticNote.includes("略显疲惫"), false);
  assert.equal(parsed.acousticNote.includes("开心轻快"), false);

  const stt = new SenseVoiceSttPipeline({
    getAudioConfig: () => ({
      ...makeRuntimeConfig().audio,
      sttHotwords: ["星河"],
      sttHomophoneMap: { 牧阳: "星河" },
    }),
    fetchImpl: /** @type {any} */ (async () =>
      new Response(
        JSON.stringify({
          raw_text: "<|zh|><|HAPPY|><|Laughter|><|Speech|>牧阳你好呀",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )),
    logger: SILENT_LOGGER,
  });
  const res = await stt.transcribe(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 0x11)]), {
    durationSec: 2,
    enableFfprobe: false,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.text, "星河你好呀"); // hotword preserved
    assert.ok(res.acousticFeatures.some((f) => f.includes("声学事件：笑声")));
    assert.ok(res.acousticFeatures.some((f) => f.includes("SenseVoice原始标签：HAPPY")));
    assert.equal(res.acousticNote.includes("开心轻快"), false);
  }
});

test("6. Depth-2 injects current datetime anchor and strictly filters dropped open_loops & lingering_notes", () => {
  const now = Date.parse("2026-12-17T10:35:00+08:00"); // 2026-12-17 10:35 Thu
  const anchor = formatCurrentDateTimeAnchor(now);
  assert.equal(anchor, "2026年12月17日 星期四 10:35");

  const store = new SessionStore(":memory:");
  try {
    // Import one active note and one dropped note (like "喜人奇妙夜3")
    store.importLingeringNote({
      content: "DSH 精简 profile 进展",
      status: "active",
      createdAt: now - 1000,
      expiresAt: now + 7 * 86400 * 1000,
    });
    store.importLingeringNote({
      content: "喜人奇妙夜3 已丢弃记录",
      status: /** @type {any} */ ("dropped"),
      createdAt: now - 1000,
      expiresAt: now + 7 * 86400 * 1000,
    });
    const mentionable = store.listMentionableLingeringNotes(now, 5);
    assert.equal(mentionable.length, 1);
    assert.equal(mentionable[0].content, "DSH 精简 profile 进展");

    // Also test Depth-2 formatting directly with datetime + dropped objects filtered
    const depth2 = formatDepth2Content(
      {
        currentDateTime: anchor,
        openLoops: /** @type {any} */ ([
          { summary: "买咖啡豆", status: "open" },
          { summary: "喜人已丢弃", status: "dropped" },
        ]),
        lingeringNotes: /** @type {any} */ ([
          { content: "继续看书", status: "active" },
          { content: "喜人奇妙夜3", status: "dropped" },
        ]),
      },
      makeRuntimeConfig().depthInjection
    );
    assert.ok(depth2.content);
    assert.match(depth2.content, /当前时间（本轮以此为准，不依赖历史锚点）: 2026年12月17日 星期四 10:35/);
    assert.match(depth2.content, /买咖啡豆/);
    assert.match(depth2.content, /继续看书/);
    assert.equal(depth2.content.includes("喜人"), false);
  } finally {
    store.close();
  }
});

test("7. Sticker syntax strips backtick-wrapped tags cleanly with zero orphan `` and returns delivery receipts", async () => {
  // Backtick-wrapped [sticker: ...] must not leave orphan ``
  const stripped = stripOutboundStickerTags("好呀 `[sticker: 开心]` 明天见");
  assert.equal(stripped.requestedSticker, "开心");
  assert.equal(stripped.cleanText, "好呀 明天见");
  assert.equal(stripped.cleanText.includes("`"), false);

  const parsed = parseOutboundOutput("抱抱你 `[sticker: 抱抱]`");
  assert.equal(parsed.type, "text");
  assert.equal(parsed.text, "抱抱你");
  assert.equal(parsed.requestedSticker, "抱抱");

  // Stream guard also strips backtick-wrapped sticker across chunk splits without leaking ``
  /** @type {string[]} */
  const streamedChunks = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => streamedChunks.push(c),
  });
  for (const part of ["哈哈今天挺开心的呀 ", "`[sti", "cker: 开心]", "` 晚点聊"]) {
    guard.push(part);
  }
  const finalAction = guard.finalize();
  assert.equal(finalAction.requestedSticker, "开心");
  assert.equal(finalAction.text.includes("`"), false);
  assert.equal(streamedChunks.join("").includes("`"), false);

  // Whitelist hit + miss delivery receipt fed back to main chat on next turn
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-stk-"));
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.writeFileSync(path.join(stickersDir, "开心.png"), VALID_PNG);

  const extracted = extractAndResolveStickerTag("收到啦 `[sticker: 开心]`", stickersDir);
  assert.equal(extracted.cleanText, "收到啦");
  assert.equal(extracted.sticker?.name, "开心");

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({ stickers: { dir: stickersDir, maxBytes: 2 * 1024 * 1024 } });
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];
  let turnIdx = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      turnIdx += 1;
      if (turnIdx === 1) {
        return { content: "太棒啦 `[sticker: 开心]`", usage: { prompt_tokens: 100 } };
      }
      if (turnIdx === 2) {
        return { content: "试一个不存在的 `[sticker: 不存在]`", usage: { prompt_tokens: 120 } };
      }
      return { content: "知道啦", usage: { prompt_tokens: 130 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: SILENT_LOGGER,
    }),
    llmRouter,
    projectRoot: tmpDir,
  });

  try {
    // Turn 1: whitelist hit -> stickerReceipt delivered=true + diagnostics populated
    const r1 = await engine.handleInbound(
      {
        eventId: "ev_stk_hit",
        channel: "webchat",
        channelChatId: "wc:1",
        userId: "user1",
        text: "今天好开心",
        timestamp: Date.now(),
      },
      { send: async () => {} }
    );
    assert.equal(r1.action?.stickerReceipt?.matched, true);
    assert.equal(r1.action?.stickerReceipt?.delivered, true);
    assert.equal(r1.diagnostics?.sticker?.whitelistHit, true);
    assert.equal(r1.diagnostics?.sticker?.delivered, true);

    // Turn 2: Depth-2 carries Turn 1 success receipt; Turn 2 misses whitelist
    const r2 = await engine.handleInbound(
      {
        eventId: "ev_stk_miss",
        channel: "webchat",
        channelChatId: "wc:1",
        userId: "user1",
        text: "发到了吗",
        timestamp: Date.now() + 1000,
      },
      { send: async () => {} }
    );
    const depth2Turn2 = capturedPrompts[1].find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("发送回执")
    );
    assert.ok(depth2Turn2);
    assert.match(String(depth2Turn2.content), /表情包「开心」已成功发出/);
    assert.equal(r2.action?.stickerReceipt?.matched, false);
    assert.equal(r2.action?.stickerReceipt?.delivered, false);

    // Turn 3: Depth-2 carries Turn 2 failure receipt
    await engine.handleInbound({
      eventId: "ev_stk_check_miss",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "刚才那个呢",
      timestamp: Date.now() + 2000,
    });
    const depth2Turn3 = capturedPrompts[2].find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("发送回执")
    );
    assert.ok(depth2Turn3);
    assert.match(String(depth2Turn3.content), /表情包「不存在」未命中白名单/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("8. Packaging deps, systemd service, upgrade.mjs symlink main check, and UNKNOWN_STICKER_FENCE preserved", () => {
  // UNKNOWN_STICKER_FENCE preserved
  assert.equal(
    UNKNOWN_STICKER_FENCE,
    "[不用提「表情包」三个字，也别说画面里画了什么，直接接这一下的情绪。]"
  );

  // package.json formally includes @larksuiteoapi/node-sdk in dependencies
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.ok(pkg.dependencies?.["@larksuiteoapi/node-sdk"]);

  // deploy/xiangchu-agent.service has hardened ReadWritePaths & xiangchu user
  const unit = fs.readFileSync(
    path.join(PROJECT_ROOT, "deploy", "xiangchu-agent.service"),
    "utf8"
  );
  assert.match(unit, /^User=xiangchu$/m);
  assert.match(unit, /^Group=xiangchu$/m);
  assert.match(unit, /ReadWritePaths=\/opt\/xiangchu-agent\/shared \/opt\/xiangchu-agent\/logs/);
  assert.match(unit, /NO_PROXY=127\.0\.0\.1,localhost/);

  // tools/upgrade.mjs isExecutedAsMainModule resolves symlinks via fs.realpathSync
  const upgradePath = path.join(PROJECT_ROOT, "tools", "upgrade.mjs");
  assert.equal(isExecutedAsMainModule(upgradePath, pathToFileURL(upgradePath).href), true);
  assert.equal(isExecutedAsMainModule("", pathToFileURL(upgradePath).href), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020-symlink-"));
  try {
    const linkDir = path.join(tmpDir, "current");
    try {
      fs.symlinkSync(PROJECT_ROOT, linkDir, process.platform === "win32" ? "junction" : "dir");
      const linkedUpgrade = path.join(linkDir, "tools", "upgrade.mjs");
      assert.equal(
        isExecutedAsMainModule(linkedUpgrade, pathToFileURL(upgradePath).href),
        true
      );
    } catch (err) {
      // On restricted Windows environments without junction permission, skip only the symlink creation
      if (!(err && typeof err === "object" && "code" in err && err.code === "EPERM")) {
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("9. Long-gap rollover tailMsgs=16 (8 turns) preserves exact user/assistant role boundaries without swapping", async () => {
  const store = new SessionStore(":memory:");
  const rollover = new RolloverCoordinator(store);
  const cfg = makeRuntimeConfig().rollover;
  const baseTs = 1_765_000_000_000;

  try {
    const s1 = store.createSession("user1", baseTs);
    for (let i = 1; i <= 10; i += 1) {
      store.appendMessage(s1.session_id, "user", `用户第${i}句：没打扰我`, baseTs + i * 2000);
      store.appendMessage(s1.session_id, "assistant", `助手第${i}句：那就好`, baseTs + i * 2000 + 1000);
    }

    // Trigger long_gap (> 6h) rollover
    const rolled = await rollover.ensureActiveSessionForInbound(
      "user1",
      cfg,
      baseTs + 8 * 3600 * 1000
    );
    assert.equal(rolled.rolledOver, true);
    assert.equal(rolled.reason, "long_gap");
    assert.equal(rolled.inheritedCount, 16); // 8 turns = 16 messages

    const inherited = store.getSessionMessages(rolled.session.session_id);
    assert.equal(inherited.length, 16);
    for (let idx = 0; idx < 16; idx += 1) {
      const turnNum = 3 + Math.floor(idx / 2);
      const expectedRole = idx % 2 === 0 ? "user" : "assistant";
      assert.equal(inherited[idx].role, expectedRole);
      assert.ok(
        inherited[idx].content.startsWith(
          expectedRole === "user" ? `用户第${turnNum}句` : `助手第${turnNum}句`
        )
      );
    }

    // Verify assemblePromptMessages keeps exact alternating roles with Depth-2 system message cleanly inserted
    const assembled = assemblePromptMessages({
      staticMessages: [{ role: "system", content: "STATIC" }],
      conversationMessages: [
        ...inherited.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: "第11句新消息" },
      ],
      depth2Payload: { currentDateTime: "2026年12月17日 星期四 10:35" },
      depthConfig: makeRuntimeConfig().depthInjection,
    });
    const convOnly = assembled.messages.filter(
      (m) => m.role === "user" || m.role === "assistant"
    );
    assert.equal(convOnly.length, 17);
    assert.equal(convOnly[0].role, "user");
    assert.equal(convOnly[15].role, "assistant");
    assert.equal(convOnly[16].role, "user");
    assert.equal(convOnly[16].content, "第11句新消息");
  } finally {
    store.close();
  }
});

test("10. Part 2 telemetry: WakeLoopWorker records last_action/last_reason and ChatEngine exposes structured diagnostics", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    wakeLoop: {
      enabled: true,
      modelProfile: "worker",
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      activeChatSkipMinutes: 10,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
    },
  });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role) => {
      if (role === "worker") {
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "在桌边泡了一杯热茶",
            next_wake_minutes: 60,
          }),
          usage: { prompt_tokens: 50 },
        };
      }
      return { content: "<think>想一下</think>收到啦", usage: { prompt_tokens: 120 } };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    logger: SILENT_LOGGER,
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(makeStaticConfig().ecosystem.memory, {
      logger: SILENT_LOGGER,
    }),
    llmRouter,
    wakeLoop,
  });

  try {
    const noon = new Date("2026-12-17T14:00:00+08:00").getTime();
    const tickRes = await wakeLoop.tick(noon);
    assert.equal(tickRes.decision, "SILENT");

    const status = wakeLoop.getWakeStatus(noon);
    assert.equal(status.lastAction, "SILENT");
    assert.match(status.lastReason, /安静待着（未发消息）/);

    // Trigger active-chat collision skip when auto wake is due within 10m of user message
    const dueAt = noon + 60 * 60 * 1000;
    wakeLoop.onUserMessage("user1", dueAt - 5 * 60 * 1000, { userText: "在吗" });
    const skipRes = await wakeLoop.tick(dueAt);
    assert.equal(skipRes.decision, "SKIP_CHAT_COLLISION");
    const status2 = wakeLoop.getWakeStatus(dueAt);
    assert.equal(status2.lastAction, "SKIP_CHAT_COLLISION");
    assert.match(status2.lastReason, /聊天中跳过/);

    // ChatEngine structured diagnostics
    const chatRes = await engine.handleInbound({
      eventId: "ev_diag_1",
      channel: "webchat",
      channelChatId: "wc:diag",
      userId: "user1",
      text: "你好呀",
      acousticNote: "[语音声学特征：时长 3s；语速约 2 字/秒]",
      acousticFeatures: ["时长 3s", "语速约 2 字/秒"],
      timestamp: noon + 2000,
    });
    assert.equal(chatRes.status, "handled");
    assert.ok(chatRes.diagnostics);
    assert.equal(chatRes.diagnostics.outboundCleaning.hadThinking, true);
    assert.deepEqual(chatRes.diagnostics.inboundAudio.acousticFeatures, [
      "时长 3s",
      "语速约 2 字/秒",
    ]);
    assert.ok(chatRes.diagnostics.promptCharCounts.personaStaticChars > 0);
    assert.equal(engine.getRecentDiagnostics(5).length, 1);
  } finally {
    store.close();
  }
});
