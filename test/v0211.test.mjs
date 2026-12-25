// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ReadOnlyMemoryClient,
  DEFAULT_MEMORY_RECALL_BUDGET_TOKENS,
  DEFAULT_MEMORY_RECALL_LIMIT,
  extractMemoryListResult,
} from "../src/core/memory-client.mjs";
import {
  validateRuntimeConfig,
  loadRuntimeConfig,
} from "../src/core/config-loader.mjs";
import {
  DEFAULT_DEPTH2_MAX_MEMORY_CHARS,
  formatMemoryOverviewHint,
  formatDepth2Content,
} from "../src/core/prompt-slot.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine, formatAutoRecallItems } from "../src/core/chat-engine.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

/**
 * 跨平台构造 Unix Socket / Windows Named Pipe 测试路径
 * @param {string} tmpDir
 * @param {string} [name]
 */
function makeSocketPath(tmpDir, name = "memory.sock") {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-v0211-${crypto.randomUUID()}`;
  }
  return path.join(tmpDir, name);
}

/**
 * 启动模拟 xiangchu-mem NDJSON JSON-RPC 服务端
 * @param {string} socketPath
 * @param {{
 *   validToken: string,
 *   onRpc: (frame: Record<string, any>) => Record<string, any>
 * }} opts
 */
async function startMockMemServer(socketPath, opts) {
  /** @type {Array<Record<string, any>>} */
  const receivedFrames = [];
  const server = net.createServer((conn) => {
    let buf = "";
    let authed = false;
    conn.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const frame = JSON.parse(line);
          receivedFrames.push(frame);
          if (frame.method === "hello") {
            if (frame.params?.token === opts.validToken) {
              authed = true;
              conn.write(
                JSON.stringify({
                  id: frame.id,
                  ok: true,
                  result: {
                    ok: true,
                    identity: { clientId: frame.params?.clientId, role: "readonly" },
                  },
                }) + "\n"
              );
            } else {
              conn.write(
                JSON.stringify({
                  id: frame.id,
                  ok: false,
                  error: { code: "UNAUTHORIZED", message: "invalid token" },
                }) + "\n"
              );
              conn.end();
            }
          } else if (!authed) {
            conn.write(
              JSON.stringify({
                id: frame.id,
                ok: false,
                error: { code: "UNAUTHENTICATED", message: "hello required" },
              }) + "\n"
            );
          } else {
            const reply = opts.onRpc(frame);
            conn.write(JSON.stringify(reply) + "\n");
          }
        }
        idx = buf.indexOf("\n");
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  return {
    receivedFrames,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

/**
 * 构造基础合法 runtime 配置
 * @param {Record<string, any>} [overrides]
 */
function buildRuntime(overrides = {}) {
  return /** @type {any} */ ({
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://mock",
        apiKey: "k",
        model: "m",
        stripHistoryThinking: true,
      },
    },
    memory: {
      protocol: "ndjson",
      timeoutMs: 2500,
      ...(overrides.memory || {}),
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
      role: "system",
      maxMemories: 2,
      maxMemoryChars: 4000,
      maxOpenLoops: 3,
      openLoopTtlDays: 14,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
      ...(overrides.depthInjection || {}),
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "",
      outboundTtsEnabled: false,
    },
    ...overrides,
  });
}

test("1. v0.2.11 recall relaxes budgetTokens (2800) to fit 3.5KB single memory while tightening limit=2 and total Depth-2 char cap (4000)", async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(DEFAULT_MEMORY_RECALL_BUDGET_TOKENS, 2800);
  assert.equal(DEFAULT_MEMORY_RECALL_LIMIT, 2);
  assert.equal(DEFAULT_DEPTH2_MAX_MEMORY_CHARS, 4000);

  // runtime.json.example validates cleanly with memory.budgetTokens=2800, memory.limit=2, depthInjection.maxMemoryChars=4000
  const exampleLoaded = loadRuntimeConfig(
    path.join(PROJECT_ROOT, "config", "runtime.json.example"),
    { env: {}, strict: false }
  );
  assert.equal(exampleLoaded.config.memory?.budgetTokens, 2800);
  assert.equal(exampleLoaded.config.memory?.limit, 2);
  assert.equal(exampleLoaded.config.depthInjection?.maxMemories, 2);
  assert.equal(exampleLoaded.config.depthInjection?.maxMemoryChars, 4000);

  // Invalid memory.budgetTokens / memory.limit / depthInjection.maxMemoryChars rejected
  assert.equal(
    validateRuntimeConfig(buildRuntime({ memory: { budgetTokens: 50, limit: 2 } })).ok,
    false
  );
  assert.equal(
    validateRuntimeConfig(buildRuntime({ memory: { budgetTokens: 2800, limit: 0 } })).ok,
    false
  );
  assert.equal(
    validateRuntimeConfig(buildRuntime({ depthInjection: { maxMemoryChars: 50 } })).ok,
    false
  );

  // Single 3.5KB (~1,200+ Chinese chars) verbatim memory fits intact inside 4000-char cap
  const single3500ByteMemory =
    "[2026-11-27 银屑病与用药原话] " +
    "大夫问我吃的药，我说有在吃阿普米司特片治疗银屑病，和一个月前开始吃的异维A酸，她说就是胆固醇有点高，以后复查抽血要把两个药的名字一起报给医生。".repeat(18);
  const singleBytes = Buffer.byteLength(single3500ByteMemory, "utf8");
  assert.ok(singleBytes >= 3400 && singleBytes <= 4200, `expected ~3.5KB, got ${singleBytes} bytes`);

  const singleD2 = formatDepth2Content(
    { recalledMemories: [single3500ByteMemory] },
    {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 2,
      maxMemoryChars: 4000,
      maxOpenLoops: 3,
      openLoopTtlDays: 14,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    }
  );
  assert.equal(singleD2.counts.memories, 1);
  assert.equal(singleD2.memoryChars, single3500ByteMemory.length);

  // Huge multi-memory payload (>10KB / 3 items) strictly capped at maxMemories=2 & total <= 4000 chars
  const hugeA = "甲".repeat(3200);
  const hugeB = "乙".repeat(3200);
  const hugeC = "丙".repeat(3200);
  const cappedD2 = formatDepth2Content(
    { recalledMemories: [hugeA, hugeB, hugeC] },
    {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 2,
      maxMemoryChars: 4000,
      maxOpenLoops: 3,
      openLoopTtlDays: 14,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    }
  );
  assert.equal(cappedD2.counts.memories, 2);
  assert.ok(cappedD2.memoryChars <= 4000);
  assert.equal(cappedD2.memoryChars, 4000);
  assert.doesNotMatch(cappedD2.content || "", /丙/);

  // Mock xiangchu-mem that drops long verbatim memories when budgetTokens < 1800
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0211-budget-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-v0211\n", "utf8");

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-v0211",
    onRpc: (frame) => {
      if (frame.method === "recall") {
        const budget = Number(frame.params?.budgetTokens ?? 800);
        if (budget < 1800) {
          return { id: frame.id, ok: true, result: { items: [] } };
        }
        return {
          id: frame.id,
          ok: true,
          result: {
            items: [
              { id: "m-1127", tier: "archive", kind: "event", body: single3500ByteMemory },
            ],
          },
        };
      }
      return { id: frame.id, ok: true, result: { total: 0, items: [] } };
    },
  });

  try {
    // 1a. Default ReadOnlyMemoryClient sends budgetTokens=2800 & limit=2 -> recalls 3.5KB memory
    const client = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        protocol: "ndjson",
        socketPath: sockPath,
        tokenFile,
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: SILENT_LOGGER }
    );
    const res = await client.recallWithStatus("银屑病");
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0], single3500ByteMemory);

    const recallFrame = mock.receivedFrames.find((f) => f.method === "recall");
    assert.ok(recallFrame);
    assert.equal(recallFrame.params.budgetTokens, 2800);
    assert.equal(recallFrame.params.limit, 2);

    // 1b. ChatEngine respects runtime.json override for memory.budgetTokens & memory.limit
    const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
    try {
      const runtimeCfg = buildRuntime({
        memory: { budgetTokens: 2500, limit: 3 },
      });
      const llmRouter = new LlmRouter(() => runtimeCfg, {
        mockResponder: async () => ({
          content: "记得呀，复查的时候两个药名一起报给医生。",
          usage: { prompt_tokens: 200 },
        }),
      });
      const engine = new ChatEngine({
        staticConfig: /** @type {any} */ ({
          agentId: "assistant",
          userId: "user_1",
          channels: {
            feishu: { enabled: false, eventDedupTtlHours: 24 },
            webchat: { enabled: true },
          },
        }),
        getRuntimeConfig: () => runtimeCfg,
        staticPrefixMessages: [{ role: "system", content: "STATIC_CORE" }],
        store,
        rollover: new RolloverCoordinator(store),
        memoryClient: client,
        llmRouter,
        projectRoot: tmpDir,
        logger: SILENT_LOGGER,
      });

      await engine.handleInbound(
        {
          eventId: "ev_v0211_override_1",
          channel: "webchat",
          channelChatId: "webchat:default",
          userId: "user_1",
          text: "我上次跟你说银屑病吃什么药来着",
          timestamp: Date.now(),
        },
        { send: async () => {} }
      );

      const recallFrames = mock.receivedFrames.filter((f) => f.method === "recall");
      const lastRecall = recallFrames[recallFrames.length - 1];
      assert.equal(lastRecall.params.budgetTokens, 2500);
      assert.equal(lastRecall.params.limit, 3);
    } finally {
      store.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. v0.2.11 Depth-2 memory overview is minimal & privacy-sanitized (count + update date only, zero private details) with graceful offline degradation, and list_memories returns read-only catalog", async () => {
  // 2a. Unit checks on formatMemoryOverviewHint: NEVER leaks medication, disease, or checkup titles
  assert.equal(formatMemoryOverviewHint(null), "");
  assert.equal(formatMemoryOverviewHint({ ok: false, configured: true, total: 0, items: [] }), "");
  assert.equal(formatMemoryOverviewHint({ ok: true, configured: false, total: 0, items: [] }), "");
  assert.equal(formatMemoryOverviewHint({ ok: true, configured: true, total: 0, items: [] }), "共 0 条");

  const parsedCatalog = extractMemoryListResult(
    {
      total: 14,
      items: [
        {
          id: "mem_12",
          date: "2026-11-27",
          title: "银屑病与阿普米司特片",
          body: "吃阿普米司特片和异维A酸",
          sourceAnchor: "session-1434#2483",
        },
        {
          id: "mem_14",
          date: "2026-12-09",
          title: "用药与体检指标",
          body: "总胆固醇 5.30，一年做一次基础体检",
          sourceAnchor: "session-1434#2442",
        },
        {
          id: "mem_13",
          date: "2026-11-28",
          title: "胸口痛排查",
          body: "夜里胸口发闷去医院排查",
          sourceAnchor: "session-1434#2610",
        },
      ],
    },
    50
  );
  assert.equal(parsedCatalog.total, 14);
  assert.equal(parsedCatalog.items.length, 3);

  const sanitizedOverview = formatMemoryOverviewHint({
    ok: true,
    configured: true,
    ...parsedCatalog,
  });
  assert.equal(sanitizedOverview, "共 14 条（12-09 有更新）");
  assert.doesNotMatch(sanitizedOverview, /银屑病|阿普米司特|胸口痛|用药|体检|胆固醇/);

  // 2b. Integration with mock xiangchu-mem (sanitized Depth-2 overview + cache + list_memories catalog + empty + offline)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0211-overview-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-overview\n", "utf8");

  let listCallCount = 0;
  let serverMode = /** @type {'populated' | 'empty'} */ ("populated");
  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-overview",
    onRpc: (frame) => {
      if (frame.method === "status") {
        return { id: frame.id, ok: true, result: { healthy: true } };
      }
      if (frame.method === "recall") {
        return { id: frame.id, ok: true, result: { items: [] } };
      }
      if (frame.method === "list") {
        listCallCount += 1;
        if (serverMode === "empty") {
          return { id: frame.id, ok: true, result: { total: 0, items: [] } };
        }
        return {
          id: frame.id,
          ok: true,
          result: {
            total: 14,
            items: [
              {
                id: "mem_14",
                date: "2026-12-09",
                title: "用药与体检",
                body: "秘密完整正文绝不灌进目录清单".repeat(40),
                sourceAnchor: "session-1434#2442",
              },
              {
                id: "mem_13",
                date: "2026-11-28",
                title: "胸口痛",
                body: "夜里胸口发闷",
                sourceAnchor: "session-1434#2610",
              },
              {
                id: "mem_12",
                date: "2026-11-27",
                title: "银屑病",
                body: "阿普米司特片控制住了",
                sourceAnchor: "session-1434#2483",
              },
            ],
          },
        };
      }
      return { id: frame.id, ok: false, error: { message: "unknown method" } };
    },
  });

  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  try {
    const client = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        protocol: "ndjson",
        socketPath: sockPath,
        tokenFile,
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: SILENT_LOGGER }
    );

    // Check LightweightMcpBus list_memories read-only catalog (ID + date + title + source anchor, no full body)
    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true }),
      memoryClient: client,
      projectRoot: tmpDir,
      logger: SILENT_LOGGER,
    });
    const tools = await mcpBus.listTools({ allowedReadDirs: [] });
    assert.ok(tools.some((t) => t.function.name === "list_memories"));
    const listToolRes = await mcpBus.callTool("list_memories", { limit: 50 });
    assert.equal(listToolRes.ok, true);
    assert.match(listToolRes.content, /共 14 条/);
    assert.match(listToolRes.content, /ID:mem_14/);
    assert.match(listToolRes.content, /2026-12-09/);
    assert.match(listToolRes.content, /用药与体检/);
    assert.match(listToolRes.content, /来源:session-1434#2442/);
    assert.match(listToolRes.content, /ID:mem_12/);
    assert.match(listToolRes.content, /2026-11-27/);
    assert.match(listToolRes.content, /银屑病/);
    assert.match(listToolRes.content, /来源:session-1434#2483/);
    assert.doesNotMatch(listToolRes.content, /秘密完整正文绝不灌进目录清单/);

    // Check ChatEngine Depth-2 sanitized overview & 30s short cache
    const runtimeCfg = buildRuntime();
    /** @type {Array<any[]>} */
    const capturedPrompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        capturedPrompts.push(messages);
        return { content: "嗯，我心里有数。", usage: { prompt_tokens: 150 } };
      },
    });

    let fakeNow = Date.parse("2026-12-17T18:00:00+08:00");
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user_1",
        channels: {
          feishu: { enabled: false, eventDedupTtlHours: 24 },
          webchat: { enabled: true },
        },
      }),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "STATIC_LOCKED_PREFIX" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: client,
      llmRouter,
      projectRoot: tmpDir,
      nowFn: () => fakeNow,
      logger: SILENT_LOGGER,
    });

    const listCallsBeforeTurn1 = listCallCount;
    await engine.handleInbound(
      {
        eventId: "ev_v0211_ov_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "你在干嘛",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    assert.equal(listCallCount, listCallsBeforeTurn1 + 1);
    const turn1Messages = capturedPrompts[0];
    assert.equal(turn1Messages[0].content, "STATIC_LOCKED_PREFIX");
    const turn1Depth2 = turn1Messages.find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("记忆库：")
    );
    assert.ok(turn1Depth2);
    assert.match(turn1Depth2.content, /- 记忆库：共 14 条（12-09 有更新）/);
    assert.doesNotMatch(turn1Depth2.content, /银屑病|阿普米司特|胸口痛|用药与体检|秘密完整正文/);

    // Turn 2 within 30s reuses short cache (no duplicate list RPC)
    fakeNow += 5_000;
    await engine.handleInbound(
      {
        eventId: "ev_v0211_ov_2",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "晚上吃啥",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    assert.equal(listCallCount, listCallsBeforeTurn1 + 1);

    // Turn 3 after cache expires with empty library -> degrades gracefully with "共 0 条"
    serverMode = "empty";
    fakeNow += 35_000;
    await engine.handleInbound(
      {
        eventId: "ev_v0211_ov_3",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "喝杯茶吧",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    const turn3Depth2 = capturedPrompts[2].find(
      (m) => m.role === "system" && typeof m.content === "string" && m.content.includes("记忆库：")
    );
    assert.ok(turn3Depth2);
    assert.match(turn3Depth2.content, /- 记忆库：共 0 条/);

    // Turn 4 with offline/broken memory client -> gracefully omits overview line, no error thrown
    const offlineClient = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        protocol: "ndjson",
        socketPath: makeSocketPath(tmpDir, "missing.sock"),
        tokenFile: path.join(tmpDir, "missing.token"),
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: SILENT_LOGGER }
    );
    const offlineEngine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user_2",
        channels: {
          feishu: { enabled: false, eventDedupTtlHours: 24 },
          webchat: { enabled: true },
        },
      }),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "STATIC_LOCKED_PREFIX" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: offlineClient,
      llmRouter,
      projectRoot: tmpDir,
      nowFn: () => fakeNow,
      logger: SILENT_LOGGER,
    });
    const offlineRes = await offlineEngine.handleInbound(
      {
        eventId: "ev_v0211_offline_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_2",
        text: "今天天气不错",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    assert.equal(offlineRes.status, "handled");
    const offlineDepth2 = capturedPrompts[3].find(
      (m, idx) => idx > 0 && m.role === "system"
    );
    assert.ok(offlineDepth2);
    assert.doesNotMatch(offlineDepth2.content, /- 记忆库：/);
  } finally {
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. v0.2.11 pipeline diagnostics accurately counts injected recall memoryChars across ChatEngine & WebChat /api/diagnostics", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0211-diag-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-diag\n", "utf8");

  // One ~3.5KB verbatim memory (~1,200 chars) + one short memory -> both fit intact under limit=2 & 4000-char cap
  const mem1 =
    "2026-11-27 银屑病复诊记录：" +
    "阿普米司特片每天两次维持，头皮已经干净，复查抽血要把两个药一起报给医生。".repeat(32);
  const mem2 = "2026-12-09 用药与体检：医生提醒注意防晒，一年做一次基础体检。";
  assert.ok(Buffer.byteLength(mem1, "utf8") >= 3300);

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-diag",
    onRpc: (frame) => {
      if (frame.method === "status") {
        return { id: frame.id, ok: true, result: { healthy: true } };
      }
      if (frame.method === "list") {
        return {
          id: frame.id,
          ok: true,
          result: {
            total: 14,
            items: [
              { id: "m14", date: "2026-12-09", title: "用药与体检", body: mem2, sourceAnchor: "s1#1" },
              { id: "m12", date: "2026-11-27", title: "银屑病", body: mem1, sourceAnchor: "s1#2" },
            ],
          },
        };
      }
      if (frame.method === "recall") {
        const budget = Number(frame.params?.budgetTokens ?? 800);
        if (budget < 1800) {
          return { id: frame.id, ok: true, result: { items: [] } };
        }
        return {
          id: frame.id,
          ok: true,
          result: {
            items: [
              { id: "m12", tier: "archive", kind: "event", body: mem1 },
              { id: "m14", tier: "archive", kind: "event", body: mem2 },
            ],
          },
        };
      }
      return { id: frame.id, ok: false, error: { message: "unknown method" } };
    },
  });

  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  const webchatTokenFile = path.join(tmpDir, "webchat.token");
  let webchat = null;

  try {
    const client = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        protocol: "ndjson",
        socketPath: sockPath,
        tokenFile,
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: SILENT_LOGGER }
    );

    const runtimeCfg = buildRuntime();
    /** @type {any[]} */
    let lastPromptMessages = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        lastPromptMessages = messages;
        return { content: "记着呢，复查别忘了两个药一起说，也记得防晒。", usage: { prompt_tokens: 420 } };
      },
    });

    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user_diag",
        channels: {
          feishu: { enabled: false, eventDedupTtlHours: 24 },
          webchat: { enabled: true },
        },
      }),
      getRuntimeConfig: () => runtimeCfg,
      staticPrefixMessages: [{ role: "system", content: "STATIC_CORE" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: client,
      llmRouter,
      projectRoot: tmpDir,
      logger: SILENT_LOGGER,
    });

    webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile: webchatTokenFile,
      audioDir: path.join(tmpDir, "audio"),
      agentId: "assistant",
      userId: "user_diag",
      store,
      chatEngine: engine,
      memoryClient: client,
      projectRoot: tmpDir,
    });
    await webchat.start(async () => {});

    const base = webchat.getBaseUrl();
    const bearer = fs.readFileSync(webchatTokenFile, "utf8").trim();
    const headers = {
      Authorization: `Bearer ${bearer}`,
      "Content-Type": "application/json",
    };

    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "上次医生说银屑病和体检注意啥来着" }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();

    const expectedInjectedMemoryChars = formatAutoRecallItems({
      records: [
        { id: "m12", tier: "archive", kind: "event", body: mem1 },
        { id: "m14", tier: "archive", kind: "event", body: mem2 },
      ],
    }).reduce((sum, item) => sum + item.length, 0);
    assert.ok(expectedInjectedMemoryChars <= 4000);
    assert.equal(
      chatData.diagnostics?.promptCharCounts?.memoryChars,
      expectedInjectedMemoryChars
    );
    assert.ok((chatData.diagnostics?.promptCharCounts?.memoryChars || 0) > 0);

    // Depth-2 message actually contains the recalled memories & externalInjectChars is exact
    const d2Msg = lastPromptMessages.find(
      (m, idx) => idx > 0 && m.role === "system" && typeof m.content === "string"
    );
    assert.ok(d2Msg);
    assert.match(d2Msg.content, /- 突然想起：/);
    assert.match(d2Msg.content, /- 记忆库：共 14 条（12-09 有更新）/);
    assert.ok(d2Msg.content.length >= expectedInjectedMemoryChars);
    assert.equal(
      chatData.diagnostics?.promptCharCounts?.externalInjectChars,
      d2Msg.content.length - expectedInjectedMemoryChars
    );

    // GET /api/diagnostics returns identical memoryChars
    const diagRes = await fetch(`${base}/api/diagnostics?limit=5`, {
      headers: { Authorization: `Bearer ${bearer}` },
    });
    assert.equal(diagRes.status, 200);
    const diagData = await diagRes.json();
    assert.equal(
      diagData.latest?.promptCharCounts?.memoryChars,
      expectedInjectedMemoryChars
    );

    // Verify host-manual.md documents sanitized overview & read-only catalog
    const hostManual = fs.readFileSync(
      path.join(PROJECT_ROOT, "config", "host-manual.md"),
      "utf8"
    );
    assert.match(hostManual, /长期记忆知情权/);
    assert.match(hostManual, /目录清单/);
    assert.match(hostManual, /绝不常驻挂私事细节/);
  } finally {
    if (webchat) await webchat.stop();
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
