// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { BackgroundExtractor } from "../src/worker/extractor.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";

const RUNTIME_CFG = {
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
      temperature: 0.2,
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

function makePipeOrSocketPath(tmpDir) {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-mem-test-${crypto.randomUUID()}`;
  }
  return path.join(tmpDir, "memory.sock");
}

test("End-to-end Phase 1 ChatEngine: Feishu audio fallback, read-only memory recall, [SILENT] zero-leak, crash recovery, and rollover extraction", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-e2e-"));
  const readOnlyTokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(readOnlyTokenFile, "ro-xiangchu-agent-token\n", "utf8");
  const sockPath = makePipeOrSocketPath(tmpDir);

  /** @type {Array<{ url: string, auth: string | undefined, body: any }>} */
  const memRequests = [];
  const mockMemServer = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      memRequests.push({
        url: req.url || "",
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          items: [
            { content: "用户平时喝冰美式从不加糖" },
            { content: "周末喜欢去公园散步" },
            { content: "第三条超预算应被裁剪" },
          ],
        })
      );
    });
  });

  await new Promise((resolve) => mockMemServer.listen(sockPath, () => resolve(undefined)));

  const store = new SessionStore(":memory:");
  let fakeNow = 1_700_000_000_000;

  try {
    const memoryClient = new ReadOnlyMemoryClient({
      mode: "read_only",
      protocol: "http",
      socketPath: sockPath,
      tokenFile: readOnlyTokenFile,
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    });

    // Runtime client strictly exposes NO write/save methods
    assert.equal("write" in memoryClient, false);
    assert.equal("save" in memoryClient, false);

    /** @type {Array<{ role: string, messages: import('../src/types.mjs').PromptMessage[] }>} */
    const llmCalls = [];
    let nextChatReply = "<think>先想一下</think>好呀，刚忙完就歇会儿。";
    let nextPromptTokens = 5200;

    const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
      mockResponder: async (role, messages) => {
        llmCalls.push({ role, messages });
        if (role === "worker") {
          return {
            content: JSON.stringify({
              open_loops: ["床垫到货要验"],
              close_open_loop_ids: [],
              verbal_habits: ["最近别总说「受着就好」"],
              memory_candidates: [
                {
                  kind: "preference",
                  dedup_key: "coffee_no_sugar",
                  summary: "喝美式不加糖",
                  source_quote: "我喝美式从来不加糖",
                  reason: "稳定的饮食偏好",
                },
              ],
            }),
            usage: { prompt_tokens: 400 },
          };
        }
        return {
          content: nextChatReply,
          usage: { prompt_tokens: nextPromptTokens, completion_tokens: 30, total_tokens: nextPromptTokens + 30 },
        };
      },
    });

    const extractor = new BackgroundExtractor(store, llmRouter, () => RUNTIME_CFG);
    const rollover = new RolloverCoordinator(store, {
      onExtractBeforeSeal: async (_session, tail) => {
        await extractor.extractFromMessages(tail, fakeNow);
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
            appId: "app",
            appSecret: "sec",
            connectionMode: "websocket",
            eventDedupTtlHours: 24,
          },
          webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
        },
        ecosystem: {
          memory: {
            mode: "read_only",
            socketPath: sockPath,
            tokenFile: readOnlyTokenFile,
            owner: "assistant",
            namespace: "personal",
            persona: "assistant",
          },
        },
      },
      getRuntimeConfig: () => RUNTIME_CFG,
      staticPrefixMessages: [{ role: "system", content: "STATIC_CORE" }],
      store,
      rollover,
      memoryClient,
      llmRouter,
      nowFn: () => fakeNow,
    });

    /** @type {Array<{ chatId: string, action: import('../src/types.mjs').OutboundAction }>} */
    const sent = [];
    const feishu = new FeishuChannel({
      appId: "app",
      appSecret: "sec",
      mappedUserId: "user1",
    });
    await feishu.start(async (ev) => {
      await engine.handleInbound(ev, {
        send: async (chatId, action) => {
          sent.push({ chatId, action });
        },
      });
    });

    // 1. Feishu audio message -> immediate friendly fallback, never silently dropped, event marked done
    await feishu.handleRawEvent({
      header: { event_id: "fs_audio_1" },
      event: {
        message: {
          message_id: "m_audio_1",
          chat_id: "oc_chat_1",
          message_type: "audio",
          content: JSON.stringify({ file_key: "file_voice_123" }),
          create_time: String(fakeNow),
        },
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].action.text, RUNTIME_CFG.audio.unsupportedFallbackText);
    assert.equal(store.getProcessedEvent("fs_audio_1")?.status, "done");

    // 2. Normal text message -> verifies read-only memory recall scope + clean <think> stripping + strict usage.prompt_tokens
    fakeNow += 5000;
    await feishu.handleRawEvent({
      header: { event_id: "fs_text_1" },
      event: {
        message: {
          message_id: "m_text_1",
          chat_id: "oc_chat_1",
          message_type: "text",
          content: JSON.stringify({ text: "刚下班，点杯美式" }),
          create_time: String(fakeNow),
        },
      },
    });
    assert.equal(sent.length, 2);
    assert.equal(sent[1].action.text, "好呀，刚忙完就歇会儿。");
    const recallRequests = memRequests.filter((r) => r.url === "/recall");
    assert.ok(recallRequests.length >= 1 && recallRequests.length <= 5);
    for (const req of recallRequests) {
      assert.equal(req.auth, "Bearer ro-xiangchu-agent-token");
      assert.equal(req.body.owner, "assistant");
      assert.equal(req.body.namespace, "personal");
      assert.equal(req.body.persona, "assistant");
    }
    assert.equal(store.getCurrentSession("user1")?.last_prompt_tokens, 5200);

    // 3. [SILENT] response -> not sent to user AND 0 assistant characters persisted to history
    fakeNow += 5000;
    nextChatReply = "<think>不用接话</think>[SILENT]";
    nextPromptTokens = 5500;
    const silentRes = await engine.handleInbound(
      {
        eventId: "ev_silent_1",
        channel: "webchat",
        channelChatId: "wc_1",
        userId: "user1",
        text: "嗯嗯",
        timestamp: fakeNow,
      },
      {
        send: async (chatId, action) => {
          sent.push({ chatId, action });
        },
      }
    );
    assert.equal(silentRes.status, "silent");
    assert.equal(sent.length, 2); // No outbound sent!
    const currentSess = store.getCurrentSession("user1");
    assert.ok(currentSess);
    const msgsAfterSilent = store.getSessionMessages(currentSess.session_id);
    assert.equal(msgsAfterSilent.filter((m) => m.role === "assistant").length, 1);

    // 4. Crash recovery: simulate send failure -> event remains 'processing'; after 61s retry recovers & completes!
    fakeNow += 5000;
    nextChatReply = "收到了，放心吧。";
    await assert.rejects(
      () =>
        engine.handleInbound(
          {
            eventId: "ev_crash_1",
            channel: "feishu",
            channelChatId: "oc_chat_1",
            userId: "user1",
            text: "测试崩溃恢复",
            timestamp: fakeNow,
          },
          {
            send: async () => {
              throw new Error("Simulated network crash during send");
            },
          }
        ),
      /Simulated network crash/
    );
    assert.equal(store.getProcessedEvent("ev_crash_1")?.status, "processing");

    fakeNow += 61_000;
    const recoveredRes = await engine.handleInbound(
      {
        eventId: "ev_crash_1",
        channel: "feishu",
        channelChatId: "oc_chat_1",
        userId: "user1",
        text: "测试崩溃恢复",
        timestamp: fakeNow,
      },
      {
        send: async (chatId, action) => {
          sent.push({ chatId, action });
        },
      }
    );
    assert.equal(recoveredRes.status, "handled");
    assert.equal(store.getProcessedEvent("ev_crash_1")?.status, "done");

    // 5. Long gap (>= 6h) triggers rollover + isolated extractor populating local open_loops, verbal_habits, memory_candidates (NEVER writing mem-v2!)
    fakeNow += 6 * 60 * 60 * 1000 + 1000;
    nextChatReply = "早安呀！";
    const rolledRes = await engine.handleInbound({
      eventId: "ev_after_6h",
      channel: "webchat",
      channelChatId: "wc_1",
      userId: "user1",
      text: "早上好",
      timestamp: fakeNow,
    });
    assert.equal(rolledRes.rolledOver, true);
    assert.equal(rolledRes.rolloverReason, "long_gap");
    assert.equal(store.listActiveOpenLoops(fakeNow, 5).length, 1);
    assert.equal(store.listActiveVerbalHabits(fakeNow, 5).length, 1);
    const pendingCandidates = store.listMemoryCandidates({ status: "pending" });
    assert.equal(pendingCandidates.length, 1);
    assert.equal(pendingCandidates[0].summary, "喝美式不加糖");
    assert.equal(pendingCandidates[0].source_quote, "我喝美式从来不加糖");

    // Confirm mockMemServer only ever received /recall (zero writes from runtime host)
    assert.ok(
      memRequests.every((r) => r.url === "/recall" || r.url === "/list" || r.url === "/status")
    );
  } finally {
    store.close();
    await new Promise((resolve) => mockMemServer.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test("v0.2.17 anti-ghostwriting: removes hardcoded fallback constants, attaches [第 N/4 步] stepHint, retries without tools on cap, and isolates system notice", async () => {
  // 1. 源码级断言：彻底移除冒充助手口吻的硬编码常量
  const chatEngineSrc = fs.readFileSync(
    path.resolve(import.meta.dirname, "../src/core/chat-engine.mjs"),
    "utf8"
  );
  assert.equal(chatEngineSrc.includes("TOOL_CALL_DEGRADED_FALLBACK_TEXT"), false);
  assert.equal(chatEngineSrc.includes("MULTIMODAL_UNSUPPORTED_FALLBACK_TEXT"), false);
  assert.equal(chatEngineSrc.includes("刚才查东西那一下没调起来"), false);

  // 2. 4 轮工具调用附带 [第 N/4 步]，满轮仍输出工具标记时剥掉 tools 再推理一轮，由模型亲自开口
  const store = new SessionStore(":memory:");
  const rollover = new RolloverCoordinator(store);
  const memoryClient = new ReadOnlyMemoryClient(
    {
      mode: "read_only",
      socketPath: "",
      tokenFile: "",
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
    },
    { logger: { info() {}, warn() {}, error() {} } }
  );

  /** @type {any[]} */
  const seenToolResults = [];
  let callIndex = 0;
  let recoveryHadTools = true;
  const mockRouter = /** @type {any} */ ({
    streamComplete: async (_role, messages, opts) => {
      callIndex += 1;
      for (const m of messages) {
        if (m.role === "tool" && typeof m.content === "string") {
          seenToolResults.push(m.content);
        }
      }
      if (callIndex <= 5) {
        const raw =
          '<｜DSML｜function_calls><｜DSML｜invoke name="my_wake_schedule"><｜DSML｜parameter name="action" string="true">status</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>';
        opts?.onRawChunk?.(raw);
        return { content: raw, usage: { prompt_tokens: 100 } };
      }
      // 第 6 次：无工具收尾重推，不应携带 tools，模型用自己的话坦诚回复
      recoveryHadTools = Boolean(opts?.tools && opts.tools.length > 0);
      const reply = "刚才来回查了好几趟没够着，这事儿我直接跟你说吧。";
      opts?.onRawChunk?.(reply);
      return { content: reply, usage: { prompt_tokens: 120 } };
    },
  });

  const mockWakeLoop = /** @type {any} */ ({
    onUserMessage() {},
    triggerSleepLock() {},
    getWakeStatus: () => ({
      enabled: true,
      nextWakeAt: Date.now() + 30 * 60_000,
      nextWakeSource: "auto",
      lastWakeAt: Date.now() - 60 * 60_000,
      lastEventAt: Date.now() - 60 * 60_000,
      lastWakeOutcome: "silent",
      queuedWakeCount: 0,
    }),
    handleSelfSchedule: () => ({ ok: true, action: "status", queuedWakeCount: 0 }),
    recordError() {},
  });

  try {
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
      getRuntimeConfig: () => RUNTIME_CFG,
      staticPrefixMessages: [{ role: "system", content: "STATIC" }],
      store,
      rollover,
      memoryClient,
      llmRouter: mockRouter,
      wakeLoop: mockWakeLoop,
      logger: { info() {}, warn() {}, error() {} },
    });

    const res = await engine.handleInbound({
      eventId: "ev_v0217_notool_recovery",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "帮我看看排期",
      timestamp: Date.now(),
    });

    assert.equal(res.status, "handled");
    assert.equal(callIndex, 6);
    assert.equal(recoveryHadTools, false);
    assert.equal(res.action?.type, "text");
    assert.equal(res.action?.text, "刚才来回查了好几趟没够着，这事儿我直接跟你说吧。");
    assert.ok(seenToolResults.some((s) => s.includes("[第 1/4 步]")));
    assert.ok(seenToolResults.some((s) => s.includes("[第 4/4 步")));

    // 3. 当二次无工具收尾也彻底失联（抛错）时，走 system 提示条而非助手气泡，且不落盘 assistant
    let failCalls = 0;
    const failingEngine = new ChatEngine({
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
      getRuntimeConfig: () => RUNTIME_CFG,
      staticPrefixMessages: [{ role: "system", content: "STATIC" }],
      store,
      rollover,
      memoryClient,
      llmRouter: /** @type {any} */ ({
        streamComplete: async (_r, _m, opts) => {
          failCalls += 1;
          if (failCalls === 1) {
            const bad = '<tool_call>{"name": "ask_butler", bad_json}</tool_call>';
            opts?.onRawChunk?.(bad);
            return { content: bad, usage: { prompt_tokens: 50 } };
          }
          throw new Error("upstream 503");
        },
      }),
      wakeLoop: mockWakeLoop,
      logger: { info() {}, warn() {}, error() {} },
    });

    const failRes = await failingEngine.handleInbound({
      eventId: "ev_v0217_system_notice",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "再查一次",
      timestamp: Date.now() + 2000,
    });
    assert.equal(failRes.status, "system_notice");
    assert.equal(failRes.action?.type, "system");
    assert.equal(store.hasMessageForEvent("ev_v0217_system_notice", "assistant"), false);
  } finally {
    store.close();
  }
});
