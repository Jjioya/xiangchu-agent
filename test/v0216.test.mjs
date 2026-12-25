// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner, resolveActiveBookContext } from "../src/butler/butler-runner.mjs";
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
import { DEFAULT_FISH_TTS_CONFIG } from "../src/audio/tts-pipeline.mjs";
import {
  createStreamGuard,
  parseOutboundOutput,
  stripInlineVoiceTags,
} from "../src/llm/stream-guard.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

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
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "",
      outboundTtsEnabled: false,
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinutes: 45,
      quietHoursRespectSelfSchedule: true,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
    },
    butler: { enabled: true },
    ...overrides,
  };
}

function makeStaticConfig() {
  return {
    userId: "u-v0216",
    persona: {
      name: "助手",
      coreMdPath: "./config/persona-core.sample.md",
      hostManualPath: "./config/host-manual.md",
      fewShotPath: "./config/few-shots.json",
    },
    storage: {
      dbPath: ":memory:",
      runtimeConfigPath: "./config/runtime.json",
    },
    ecosystem: {
      memory: {
        mode: /** @type {'read_only'} */ ("read_only"),
        endpoint: "",
      },
    },
    channels: {
      feishu: { enabled: false },
      webchat: { enabled: false },
    },
  };
}

test("1. v0.2.16 ask_butler auto-attaches active book context without bloating main chat system prompt", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v0216-book-"));
  const store = new SessionStore(":memory:");
  try {
    const library = new BookLibrary({
      store,
      getBooksConfig: () => ({ uploadDir: path.join(tmpDir, "books") }),
      projectRoot: tmpDir,
    });

    const now = new Date(2026, 11, 17, 21, 0, 0).getTime();
    // 存入两本书，并把第二本书书签推进到较新时间戳，验证自动取最近在读的那本
    store.saveBookWithChapters({
      sha256: "v0216_book_older",
      title: "旧书示例",
      author: "甲",
      format: "txt",
      sourceType: "upload",
      filePath: path.join(tmpDir, "books", "old.txt"),
      fileSize: 512,
      chapters: [{ title: "第一章", paragraphs: ["旧书正文第一段。"] }],
      now: now - 60_000,
    });

    const activeSaved = store.saveBookWithChapters({
      sha256: "v0216_book_shoujie",
      title: "示例小说",
      author: "汪曾祺",
      format: "epub",
      sourceType: "upload",
      filePath: path.join(tmpDir, "books", "shoujie.epub"),
      fileSize: 2048,
      chapters: [
        { title: "序章·水乡", paragraphs: ["序章正文。"] },
        {
          title: "第一章·明海出家",
          paragraphs: [
            "明海出家已经四年了。他是十三岁那年来的，今年十七岁。",
            "荸荠庵在县城东门外，四周都是水，出门就得坐船。",
            "小英子每天撑着小划子去摘菱角，船桨点在水面上荡开涟漪。",
          ],
        },
        { title: "第二章·芦花荡", paragraphs: ["芦花荡里白茫茫一片。"] },
      ],
      now: now - 30_000,
    });
    store.upsertBookBookmark(activeSaved.book.id, 1, 1, now);

    const ctxObj = resolveActiveBookContext({ bookLibrary: library, store });
    assert.ok(ctxObj);
    assert.equal(ctxObj.title, "示例小说");
    assert.equal(ctxObj.chapterIndex, 1);
    assert.equal(ctxObj.chapterTitle, "第一章·明海出家");
    assert.equal(ctxObj.paragraphIndex, 1);
    assert.equal(ctxObj.totalChapters, 3);
    assert.match(ctxObj.summary, /《示例小说》/);
    assert.match(ctxObj.summary, /chapterIndex=1/);
    assert.match(ctxObj.summary, /第一章·明海出家/);
    assert.match(ctxObj.summary, /paragraphIndex=1/);
    assert.match(ctxObj.summary, /totalChapters=3/);

    const runtimeCfg = makeRuntimeConfig();
    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({
        outputDir: path.join(tmpDir, "out"),
        inboxDir: path.join(tmpDir, "inbox"),
        allowedReadDirs: [],
      }),
      bookLibrary: library,
      projectRoot: tmpDir,
    });

    /** @type {Array<Array<import('../src/types.mjs').PromptMessage>>} */
    const capturedChatPrompts = [];
    /** @type {Array<Array<import('../src/types.mjs').PromptMessage>>} */
    const capturedButlerPrompts = [];

    let chatStep = 0;
    let workerStep = 0;
    const router = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (role, messages) => {
        if (role === "worker") {
          workerStep += 1;
          capturedButlerPrompts.push(messages);
          if (workerStep === 1) {
            // 隔离 butler 看到自动附带的在读书籍上下文，一轮直接命中 read_book_passage
            const userMsg = String(messages[1]?.content || "");
            assert.match(userMsg, /当前在读书籍：《示例小说》/);
            assert.match(userMsg, /chapterIndex=1/);
            assert.match(userMsg, /第一章·明海出家/);
            assert.match(userMsg, /paragraphIndex=1/);
            assert.match(userMsg, /totalChapters=3/);
            return {
              content: "",
              toolCalls: [
                {
                  id: "butler_tc_1",
                  type: "function",
                  function: {
                    name: "read_book_passage",
                    arguments: JSON.stringify({ book: "示例小说", paragraphs: 1 }),
                  },
                },
              ],
            };
          }
          const toolReply = String(messages[messages.length - 1]?.content || "");
          assert.match(toolReply, /荸荠庵在县城东门外/);
          return {
            content: "已从《示例小说》第一章·明海出家续读一段：荸荠庵在县城东门外，四周都是水，出门就得坐船。",
          };
        }

        chatStep += 1;
        capturedChatPrompts.push(messages);
        if (chatStep === 1) {
          // 模拟主聊短句派单：不拼书名，直接传“再听一条”
          return {
            content: "",
            toolCalls: [
              {
                id: "chat_tc_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "再听一条" }),
                },
              },
            ],
          };
        }
        return { content: "好呀，接着给你念这一段：荸荠庵在县城东门外，四周都是水，出门就得坐船。" };
      },
    });

    const butlerRunner = new ButlerRunner({
      llmRouter: router,
      mcpBus,
      getRuntimeConfig: () => runtimeCfg,
      logger: { info() {}, warn() {}, error() {} },
    });

    const engine = new ChatEngine({
      staticConfig: makeStaticConfig(),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
      llmRouter: router,
      butlerRunner,
      mcpBus,
      bookLibrary: library,
      nowFn: () => now,
      logger: { info() {}, warn() {}, error() {} },
    });

    const res = await engine.handleInbound({
      eventId: "ev-v0216-book-1",
      channel: "webchat",
      channelChatId: "webchat:default",
      userId: "u-v0216",
      text: "再听一条",
      timestamp: now,
    });

    assert.equal(res.status, "handled");
    assert.equal(workerStep, 2);
    assert.match(String(res.action?.text || ""), /荸荠庵在县城东门外/);

    // 严禁把工具 Schema 或书架列表/在读书籍塞进主聊 System Prompt
    const firstChatSystemPrompt = capturedChatPrompts[0]
      .filter((m) => m.role === "system")
      .map((m) => String(m.content || ""))
      .join("\n");
    assert.equal(firstChatSystemPrompt.includes("示例小说"), false);
    assert.equal(firstChatSystemPrompt.includes("read_book_passage"), false);
    assert.equal(firstChatSystemPrompt.includes("当前在读书籍"), false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. v0.2.16 chat tool loop completes 3 tool rounds cleanly and preserves diagnostic fields when >4 rounds hit fallback", async () => {
  const store = new SessionStore(":memory:");
  try {
    const runtimeCfg = makeRuntimeConfig({ butler: { enabled: false } });
    const baseNow = new Date(2026, 11, 17, 21, 10, 0).getTime();

    /** @type {string[]} */
    const errorLogs = [];
    const captureLogger = {
      log() {},
      info() {},
      warn() {},
      error: (/** @type {string} */ msg) => errorLogs.push(String(msg)),
    };

    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: new LlmRouter(() => runtimeCfg, {
        mockResponder: async () => ({
          content: JSON.stringify({ action: "SILENT", activity: "看书", next_wake_minutes: 60 }),
        }),
      }),
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-v0216-rounds",
      nowFn: () => baseNow,
      logger: captureLogger,
    });

    // Part A: 3 轮工具调用正常收口（第 4 次 LLM 调用返回最终自然语言回复）
    let step3 = 0;
    /** @type {boolean[]} */
    const toolsEnabledHistory = [];
    const router3 = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, _messages, opts) => {
        step3 += 1;
        toolsEnabledHistory.push(Boolean(Array.isArray(opts?.tools) && opts.tools.length > 0));
        if (step3 <= 3) {
          return {
            content: "",
            toolCalls: [
              {
                id: `call_3r_${step3}`,
                type: "function",
                function: {
                  name: "my_wake_schedule",
                  arguments: JSON.stringify({ action: step3 === 2 ? "history" : "status" }),
                },
              },
            ],
          };
        }
        return { content: "三轮查完了，排期和历史都稳稳的。" };
      },
    });

    const engine3 = new ChatEngine({
      staticConfig: makeStaticConfig(),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
      llmRouter: router3,
      wakeLoop,
      nowFn: () => baseNow,
      logger: captureLogger,
    });

    const res3 = await engine3.handleInbound({
      eventId: "ev-v0216-3rounds",
      channel: "webchat",
      channelChatId: "webchat:default",
      userId: "u-v0216-rounds",
      text: "帮我多查几步排期",
      timestamp: baseNow,
    });

    assert.equal(res3.status, "handled");
    assert.equal(step3, 4);
    assert.deepEqual(toolsEnabledHistory, [true, true, true, true]);
    assert.equal(res3.action?.text, "三轮查完了，排期和历史都稳稳的。");
    assert.equal(
      errorLogs.some((l) => l.startsWith("[chat-engine/unresolved-tool-markup] ")),
      false
    );

    // Part B: 超过 4 轮上限仍输出未解 DSML 时，触发兜底并保留事件诊断字段
    const dsmlLoopPayload =
      '< | DSML | function_calls >< | DSML | invoke name="my_wake_schedule" >< | DSML | parameter name="action" string="true" >status< / | DSML | parameter >< / | DSML | invoke >< / | DSML | function_calls >';
    let stepCap = 0;
    const routerCap = new LlmRouter(() => runtimeCfg, {
      mockResponder: async () => {
        stepCap += 1;
        return { content: dsmlLoopPayload };
      },
    });

    const engineCap = new ChatEngine({
      staticConfig: makeStaticConfig(),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: new ReadOnlyMemoryClient({ mode: "read_only", endpoint: "" }),
      llmRouter: routerCap,
      wakeLoop,
      nowFn: () => baseNow + 1000,
      logger: captureLogger,
    });

    const resCap = await engineCap.handleInbound({
      eventId: "ev-v0216-overcap",
      channel: "feishu",
      channelChatId: "oc_chat_diag",
      userId: "u-v0216-rounds",
      text: "继续查",
      timestamp: baseNow + 1000,
    });

    assert.equal(resCap.status, "system_notice");
    assert.equal(stepCap, 6);
    assert.equal(resCap.action?.type, "system");
    const unresolvedLine = errorLogs.find((l) =>
      l.startsWith("[chat-engine/unresolved-tool-markup] ")
    );
    assert.ok(unresolvedLine);
    const parsed = JSON.parse(
      unresolvedLine.replace("[chat-engine/unresolved-tool-markup] ", "")
    );
    assert.equal(parsed.event, "unresolved_tool_markup");
    assert.equal(parsed.eventId, "ev-v0216-overcap");
    assert.equal(parsed.channel, "feishu");
    assert.ok(typeof parsed.sessionId === "string" && parsed.sessionId.length > 0);
    assert.equal(parsed.stage, "post_tool_loop");
    assert.equal(parsed.ranToolLoop, true);
    assert.equal(parsed.toolRounds, 4);
    assert.equal(parsed.maxToolRounds, 4);
    assert.equal(parsed.parsedToolCount, 1);
    assert.deepEqual(parsed.parsedTools, ["my_wake_schedule"]);
    assert.equal(unresolvedLine.includes("function_calls"), false);
  } finally {
    store.close();
  }
});

test("3. v0.2.16 DEFAULT_FISH_TTS_CONFIG.timeoutMs defaults to 60000", () => {
  assert.equal(DEFAULT_FISH_TTS_CONFIG.timeoutMs, 60000);
});

test("4. v0.2.16 strips stray mid-text closed [voice: 温柔] tags without triggering TTS while preserving leading [voice: ...]", () => {
  // 1) 正文中间误放 [voice: 温柔]：不触发语音合成，且剥离标签避免裸露在气泡中
  const midSingleLine = parseOutboundOutput("我先给你倒杯水，[voice: 温柔] 慢慢喝别着急。");
  assert.equal(midSingleLine.type, "text");
  assert.equal(midSingleLine.voiceStyle, undefined);
  assert.equal(midSingleLine.text, "我先给你倒杯水，慢慢喝别着急。");
  assert.equal(midSingleLine.text.includes("[voice:"), false);

  // 2) 第二行误放全角冒号 [voice：温柔] 同样剥离
  const midSecondLine = parseOutboundOutput("晚安啦。\n[voice：温柔] 明天见。");
  assert.equal(midSecondLine.type, "text");
  assert.equal(midSecondLine.voiceStyle, undefined);
  assert.equal(midSecondLine.text, "晚安啦。\n明天见。");

  // 3) 流式 createStreamGuard 在跨 chunk 切分下同样不透出正文中间的 [voice: 温柔]
  /** @type {string[]} */
  const streamedChunks = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => streamedChunks.push(c),
  });
  for (const part of ["今晚先听这一段，", "[voi", "ce: 温柔] ", "明海出家已经四年了。"]) {
    guard.push(part);
  }
  const streamedFinal = guard.finalize();
  assert.equal(streamedFinal.type, "text");
  assert.equal(streamedFinal.text, "今晚先听这一段，明海出家已经四年了。");
  assert.equal(streamedChunks.join(""), "今晚先听这一段，明海出家已经四年了。");

  // 4) 句首合法 [voice: 温柔] 仍正常触发语音合成，且正文中多余的闭合 [voice: 轻声] 也会被剥离
  const leadingVoice = parseOutboundOutput("[voice: 温柔] 今晚早点睡，[voice: 轻声] 别熬夜。");
  assert.equal(leadingVoice.type, "voice");
  assert.equal(leadingVoice.voiceStyle, "温柔");
  assert.equal(leadingVoice.text, "今晚早点睡，别熬夜。");

  // 5) 未闭合标签保持原样不误吞正文
  const unclosed = "这里有个未闭合的 [voice: 温柔 不会误删后面内容";
  assert.equal(stripInlineVoiceTags(unclosed), unclosed);
});
