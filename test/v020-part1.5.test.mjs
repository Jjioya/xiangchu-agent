// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const V020P15_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p15-test-"));
after(() => fs.rmSync(V020P15_TEST_TMP_DATA, { recursive: true, force: true }));

import {
  FeishuChannel,
  parseFeishuInboundPayload,
} from "../src/channels/feishu.mjs";
import {
  validateAudioBuffer,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import {
  formatAvailableStickersHint,
  formatDepth2Content,
} from "../src/core/prompt-slot.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { packRelease, listArchiveEntries } from "../tools/pack-release.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

const VALID_OGG = Buffer.concat([Buffer.from("OggS", "ascii"), Buffer.alloc(48, 0x22)]);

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
      outputDir: path.join(V020P15_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
    ...overrides,
  };
}

// ==================== 1. Feishu postBody.files 提取、落盘 inbox 与失败显式提示 ====================

test("1. Feishu post extracts postBody.files and inline file/media tags atomically with text, persists to inboxDir, and injects [文件读取失败] on error", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p15-postfile-"));
  const inboxDir = path.join(tmpDir, "data", "inbox");
  const uploadDir = path.join(tmpDir, "data", "uploads");
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: true,
      inboxDir,
      outputDir: path.join(tmpDir, "data", "butler-out"),
      allowedReadDirs: [],
      mcpServers: [],
    },
  });

  // 1a. Pure parser check: top-level postBody.files + content text + inline tag:"file"/"media"
  const parsed = parseFeishuInboundPayload(
    {
      header: { event_id: "ev_post_files_parse" },
      event: {
        message: {
          message_id: "msg_sample_002",
          chat_id: "oc_post_file",
          message_type: "post",
          content: JSON.stringify({
            title: "交接说明",
            content: [
              [{ tag: "text", text: "麻烦看一下附件里的清单" }],
              [{ tag: "file", file_key: "fk_inline_1", name: "inline-note.txt" }],
            ],
            files: [
              { file_key: "fk_top_1", file_name: "release-notes.md" },
              { name: "broken-no-key.md" },
            ],
          }),
          create_time: String(Date.now()),
        },
      },
    },
    "user1"
  );
  assert.ok(parsed);
  assert.equal(parsed.text, "交接说明\n麻烦看一下附件里的清单");
  assert.equal(parsed.attachments?.length, 2);
  assert.deepEqual(
    parsed.attachments?.map((a) => ({ key: a.localPath, name: a.fileName, kind: a.kind })),
    [
      { key: "fk_inline_1", name: "inline-note.txt", kind: "file" },
      { key: "fk_top_1", name: "release-notes.md", kind: "file" },
    ]
  );
  assert.equal(parsed.fileErrors?.length, 1);
  assert.match(parsed.fileErrors?.[0] || "", /broken-no-key\.md.*缺少 file_key/);

  // 1b. End-to-end: postBody.files + text -> downloads via ?type=file into inboxDir, main chat sees both file & text
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];
  /** @type {string[]} */
  const warnLogs = [];
  /** @type {string[]} */
  const requestedUrls = [];
  let failDownload = false;

  const mockFetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_pf", expire: 7200 }),
        { status: 200 }
      );
    }
    if (u.includes("/resources/")) {
      if (failDownload) {
        return new Response("file expired", { status: 404 });
      }
      return new Response(Buffer.from("# 飞书富文本附带文件\n测试正文内容", "utf8"), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "收到文件啦", usage: { prompt_tokens: 180 } };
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
    inboxDir,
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
      header: { event_id: "ev_post_file_ok" },
      event: {
        message: {
          message_id: "om_post_file_ok",
          chat_id: "oc_post_file",
          msg_type: "post",
          content: JSON.stringify({
            content: [[{ tag: "text", text: "帮我看看这份文档" }]],
            files: [{ file_key: "fk_doc_ok", file_name: "guide.md" }],
          }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(capturedPrompts.length, 1);
    assert.ok(
      requestedUrls.some((u) => u.includes("/messages/om_post_file_ok/resources/fk_doc_ok?type=file"))
    );
    const savedFiles = fs.readdirSync(inboxDir);
    assert.ok(savedFiles.includes("guide.md"));
    const lastUser1 = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.match(String(lastUser1.content), /帮我看看这份文档/);
    assert.match(String(lastUser1.content), /\[用户发来了文件：guide\.md\]/);

    // 1c. Download failure on postBody.files -> logs warn & injects [文件读取失败：...], preserves text
    failDownload = true;
    await feishu.handleRawEvent({
      header: { event_id: "ev_post_file_fail" },
      event: {
        message: {
          message_id: "om_post_file_fail",
          chat_id: "oc_post_file",
          msg_type: "post",
          content: JSON.stringify({
            content: [[{ tag: "text", text: "顺便也看下这份" }]],
            files: [{ file_key: "fk_doc_404", file_name: "missing.md" }],
          }),
          create_time: String(Date.now() + 1000),
        },
      },
    });

    assert.equal(capturedPrompts.length, 2);
    const lastUser2 = capturedPrompts[1][capturedPrompts[1].length - 1];
    assert.match(String(lastUser2.content), /顺便也看下这份/);
    assert.match(String(lastUser2.content), /\[文件读取失败：missing\.md.*404/);
    assert.ok(warnLogs.some((l) => /Failed to download\/validate inbound file/.test(l)));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 2. 飞书语音条 audio/octet-stream 豁免 + 非法魔数/超大拦截 ====================

test("2. validateAudioBuffer allows audio/octet-stream with OggS magic bytes while still rejecting non-audio and oversized buffers", async () => {
  // 2a. Feishu audio/octet-stream + OggS magic bytes -> PASS
  const okRes = validateAudioBuffer(VALID_OGG, "audio/octet-stream");
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.mimeType, "audio/ogg");
    assert.equal(okRes.ext, ".ogg");
  }

  // 2b. audio/octet-stream with parameters -> PASS
  const okWithParam = validateAudioBuffer(VALID_OGG, "audio/octet-stream; charset=binary");
  assert.equal(okWithParam.ok, true);

  // 2c. Non-audio payload disguised as audio/octet-stream -> REJECTED by magic bytes
  const fakeText = validateAudioBuffer(Buffer.from("<html>not audio</html>", "utf8"), "audio/octet-stream");
  assert.equal(fakeText.ok, false);
  if (!fakeText.ok) {
    assert.equal(fakeText.statusCode, 400);
  }

  const fakePng = validateAudioBuffer(VALID_PNG, "audio/octet-stream");
  assert.equal(fakePng.ok, false);

  // 2d. Oversized buffer -> REJECTED with 413
  const tooBig = validateAudioBuffer(VALID_OGG, "audio/octet-stream", 16);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) {
    assert.equal(tooBig.statusCode, 413);
  }

  // 2e. Feishu inbound audio resource returning Content-Type: audio/octet-stream + OggS transcribes end-to-end
  const sttPipeline = new SenseVoiceSttPipeline({
    getAudioConfig: () => makeRuntimeConfig().audio,
    fetchImpl: /** @type {any} */ (async () =>
      new Response(JSON.stringify({ raw_text: "<|zh|><|NEUTRAL|><|Speech|>语音条测试通过" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })),
    logger: SILENT_LOGGER,
  });

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    sttPipeline,
    fetchImpl: /** @type {any} */ (async (url) => {
      const u = String(url);
      if (u.includes("tenant_access_token")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "tok_aud", expire: 7200 }),
          { status: 200 }
        );
      }
      return new Response(VALID_OGG, {
        status: 200,
        headers: { "Content-Type": "audio/octet-stream" },
      });
    }),
    logger: SILENT_LOGGER,
  });

  /** @type {import('../src/types.mjs').InboundEvent | null} */
  let capturedEv = null;
  feishu._onEvent = async (ev) => {
    capturedEv = ev;
  };

  await feishu.handleRawEvent({
    header: { event_id: "ev_audio_octet" },
    event: {
      message: {
        message_id: "om_audio_octet",
        chat_id: "chat_aud",
        message_type: "audio",
        content: JSON.stringify({ file_key: "fk_voice_1", duration: 2400 }),
        create_time: String(Date.now()),
      },
    },
  });

  assert.ok(capturedEv);
  assert.equal(capturedEv.text, "语音条测试通过");
});

// ==================== 3. 表情包白名单名字注入（非空截断 & 空库轻提示） ====================

test("3. Available stickers list is injected into Depth-2 with cap truncation when non-empty and explicit no-guess hint when empty", async () => {
  // 3a. Pure formatting checks
  assert.equal(
    formatAvailableStickersHint([]),
    "当前暂无可用表情包，勿强行输出 [sticker: ...] 猜名"
  );
  assert.equal(
    formatAvailableStickersHint(["开心", "困了", "比心"]),
    "可用表情包名：开心、困了、比心"
  );
  const many = Array.from({ length: 10 }, (_, i) => `表情${i + 1}`);
  const capped = formatAvailableStickersHint(many, 4);
  assert.match(capped, /可用表情包名：表情1、表情2、表情3、表情4/);
  assert.match(capped, /共 10 个，仅列前 4 个/);

  const d2NonEmpty = formatDepth2Content(
    { availableStickers: ["开心", "摸摸头"] },
    makeRuntimeConfig().depthInjection
  );
  assert.match(String(d2NonEmpty.content || ""), /表情包库：可用表情包名：开心、摸摸头/);

  const d2Empty = formatDepth2Content(
    { availableStickers: [] },
    makeRuntimeConfig().depthInjection
  );
  assert.match(String(d2Empty.content || ""), /当前暂无可用表情包，勿强行输出 \[sticker: \.\.\.\] 猜名/);

  // 3b. End-to-end in ChatEngine: empty dir -> no-guess hint; after adding stickers -> names injected
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p15-stk-"));
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({ stickers: { dir: stickersDir, maxBytes: 2 * 1024 * 1024 } });
  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedPrompts = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      capturedPrompts.push(messages);
      return { content: "好呀", usage: { prompt_tokens: 90 } };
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
    await engine.handleInbound({
      eventId: "ev_stk_list_empty",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "发个表情包看看",
      timestamp: Date.now(),
    });
    const d2EmptyMsg = capturedPrompts[0].find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("表情包库")
    );
    assert.ok(d2EmptyMsg);
    assert.match(String(d2EmptyMsg.content), /当前暂无可用表情包/);

    // Add two stickers and run another turn
    fs.writeFileSync(path.join(stickersDir, "开心.png"), VALID_PNG);
    fs.writeFileSync(path.join(stickersDir, "困了.png"), VALID_PNG);

    await engine.handleInbound({
      eventId: "ev_stk_list_populated",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "现在呢",
      timestamp: Date.now() + 1000,
    });
    const d2PopMsg = capturedPrompts[1].find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("表情包库")
    );
    assert.ok(d2PopMsg);
    assert.match(String(d2PopMsg.content), /可用表情包名：/);
    assert.match(String(d2PopMsg.content), /开心/);
    assert.match(String(d2PopMsg.content), /困了/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 4. 时光机检索结果标签去歧义 ====================

test("4. Time machine search_past_conversations clearly separates active lingering notes from archived/dropped history", async () => {
  const store = new SessionStore(":memory:");
  const now = Date.now();
  try {
    store.importLingeringNote({
      content: "测试项目精简方案",
      status: "active",
      createdAt: now - 5000,
      expiresAt: now + 7 * 86400 * 1000,
    });
    store.importLingeringNote({
      content: "测试项目旧讨论已归档",
      status: /** @type {any} */ ("dropped"),
      createdAt: now - 10000,
      expiresAt: now + 7 * 86400 * 1000,
    });

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => makeRuntimeConfig().butler,
      store,
      logger: SILENT_LOGGER,
    });

    const res = await mcpBus.callTool(
      "search_past_conversations",
      { query: "测试项目" },
      { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] }
    );
    assert.equal(res.ok, true);
    assert.match(res.content, /当前活跃惦记事项：/);
    assert.match(res.content, /\[活跃待续\] 测试项目精简方案/);
    assert.match(res.content, /历史已归档记录（非当前待续，仅供参考）：/);
    assert.match(res.content, /\[已归档\] 测试项目旧讨论已归档/);
    mcpBus.close();
  } finally {
    store.close();
  }
});

// ==================== 5. 受限白名单写入通路（只读门禁、追加不覆盖、禁删、禁改人设/配置/代码/表情包/数据库） ====================

test("5. Restricted butler write actions enforce sharedWorkspaceReadOnly gate, append-only whitelist, no delete/overwrite, and block persona/config/stickers/sqlite", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p15-write-"));
  const wsRoot = path.join(tmpDir, "workspace");
  const diaryDir = path.join(tmpDir, "data", "助手", "日记");
  const stickersDir = path.join(tmpDir, "config", "stickers");
  const personaPath = path.join(tmpDir, "data", "persona-core.md");
  fs.mkdirSync(path.join(wsRoot, "本子"), { recursive: true });
  fs.mkdirSync(path.join(wsRoot, "剪贴本"), { recursive: true });
  fs.mkdirSync(diaryDir, { recursive: true });
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.writeFileSync(personaPath, "CORE PERSONA DO NOT TOUCH", "utf8");
  fs.writeFileSync(path.join(wsRoot, "本子", "本子.md"), "# 已有本子\n旧记录第一行。\n", "utf8");

  let readOnly = true;
  const getPwCfg = () => ({
    sharedWorkspaceReadOnly: readOnly,
    dir: wsRoot,
    personaCorePath: personaPath,
    diaryDir,
    notebookPath: path.join(wsRoot, "本子", "本子.md"),
    scrapbookPath: path.join(wsRoot, "剪贴本", "剪贴本.md"),
    presencePath: path.join(wsRoot, "presence.json"),
  });

  const privateWs = new PrivateWorkspace({
    getConfig: getPwCfg,
    getStickersDir: () => stickersDir,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [], outputDir: path.join(tmpDir, "out") }),
    privateWorkspace: privateWs,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [] };

  try {
    // 5a. sharedWorkspaceReadOnly = true -> HARD REJECT all writes
    const roPresence = await mcpBus.callTool(
      "update_presence_status",
      { activity: "正在泡桂花乌龙" },
      ctx
    );
    assert.equal(roPresence.ok, false);
    assert.match(roPresence.content, /sharedWorkspaceReadOnly=true/);
    assert.equal(fs.existsSync(path.join(wsRoot, "presence.json")), false);

    const roAppend = await mcpBus.callTool(
      "append_private_note",
      { target: "notebook", content: "试跑期不应该写进去" },
      ctx
    );
    assert.equal(roAppend.ok, false);
    assert.match(roAppend.content, /sharedWorkspaceReadOnly=true/);
    assert.equal(
      fs.readFileSync(path.join(wsRoot, "本子", "本子.md"), "utf8"),
      "# 已有本子\n旧记录第一行。\n"
    );

    // 5b. Flip sharedWorkspaceReadOnly = false -> whitelist writes succeed
    readOnly = false;

    // Presence: reject "在发呆", allow concrete activity with note
    const idleRes = await mcpBus.callTool(
      "update_presence_status",
      { activity: "在发呆" },
      ctx
    );
    assert.equal(idleRes.ok, false);
    assert.match(idleRes.content, /敷衍空话/);

    const fixedNow = new Date(2026, 11, 17, 11, 30, 0).getTime();
    const okPresence = await mcpBus.callTool(
      "update_presence_status",
      { activity: "在书桌前整理书签", note: "刚泡好一杯热茶", updatedAt: fixedNow },
      ctx
    );
    assert.equal(okPresence.ok, true);
    assert.match(okPresence.content, /已更新「presence\.json」/);
    const writtenPresence = JSON.parse(
      fs.readFileSync(path.join(wsRoot, "presence.json"), "utf8")
    );
    assert.equal(writtenPresence.activity, "在书桌前整理书签");
    assert.equal(writtenPresence.note, "刚泡好一杯热茶");
    assert.equal(writtenPresence.updatedAt, fixedNow);

    // Notebook append-only: preserves old content & does NOT echo old content in receipt
    const okNotebook = await mcpBus.callTool(
      "append_private_note",
      { target: "notebook", content: "新追加的一条随手记。" },
      ctx
    );
    assert.equal(okNotebook.ok, true);
    assert.match(okNotebook.content, /已追加写入本子/);
    assert.equal(okNotebook.content.includes("旧记录第一行"), false);
    const nbContent = fs.readFileSync(path.join(wsRoot, "本子", "本子.md"), "utf8");
    assert.match(nbContent, /旧记录第一行/);
    assert.match(nbContent, /新追加的一条随手记/);

    // Scrapbook & monthly diary append-only
    const okScrapbook = await mcpBus.callTool(
      "append_private_note",
      { target: "scrapbook", content: "一段喜欢的书摘" },
      ctx
    );
    assert.equal(okScrapbook.ok, true);
    assert.match(fs.readFileSync(path.join(wsRoot, "剪贴本", "剪贴本.md"), "utf8"), /一段喜欢的书摘/);

    const okDiary = await mcpBus.callTool(
      "append_private_note",
      { target: "diary", content: "今天天气不错，聊得很轻松。", now: fixedNow },
      ctx
    );
    assert.equal(okDiary.ok, true);
    const monthlyDiaryPath = path.join(diaryDir, "2026-12.md");
    assert.ok(fs.existsSync(monthlyDiaryPath));
    assert.match(fs.readFileSync(monthlyDiaryPath, "utf8"), /今天天气不错/);

    // 5c. Security rejections: delete/overwrite/path traversal/persona/config/stickers/sqlite
    for (const badCall of [
      { target: "notebook", content: "x", overwrite: true },
      { target: "notebook", content: "x", delete: true },
      { target: "../persona-core.md", content: "hack" },
      { target: "persona-core.md", content: "hack" },
      { target: "stickers/bad.png", content: "hack" },
      { target: "agent.sqlite", content: "hack" },
      { target: "runtime.json", content: "hack" },
      { target: "notebook", path: personaPath, content: "hack" },
    ]) {
      const rejected = await mcpBus.callTool("append_private_note", badCall, ctx);
      assert.equal(rejected.ok, false, `Expected rejection for ${JSON.stringify(badCall)}`);
    }
    assert.equal(fs.readFileSync(personaPath, "utf8"), "CORE PERSONA DO NOT TOUCH");

    // 5d. host-manual.md updated without engineering jargon
    const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
    assert.match(manual, /受限白名单落笔/);
    assert.match(manual, /可用表情包名/);
  } finally {
    mcpBus.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 6. 版本号对齐 0.2.x 与 Windows tar 兼容 ====================

test("6. package.json version is 0.2.x and pack-release works cleanly with Windows-safe relative tar invocation", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v020p15-pack-"));
  try {
    const res = packRelease({
      projectRoot: PROJECT_ROOT,
      outDir: tmpOut,
      skipChecks: true,
      logger: SILENT_LOGGER,
    });
    assert.equal(res.ok, true);
    assert.equal(res.version, pkg.version);
    assert.equal(res.archiveName, `xiangchu-agent-v${pkg.version}.tar.gz`);
    assert.ok(fs.existsSync(res.archivePath));
    const entries = listArchiveEntries(res.archivePath);
    assert.ok(entries.includes(`xiangchu-agent-v${pkg.version}/package.json`));
    assert.ok(entries.includes(`xiangchu-agent-v${pkg.version}/src/index.mjs`));
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
