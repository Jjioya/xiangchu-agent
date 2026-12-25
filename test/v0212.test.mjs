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
  DEFAULT_MEMORY_MAX_RECALL_KEYWORDS,
  DEFAULT_MEMORY_MIN_RECALL_SCORE,
  extractRecallKeywords,
} from "../src/core/memory-client.mjs";
import {
  validateRuntimeConfig,
  loadRuntimeConfig,
} from "../src/core/config-loader.mjs";
import { DEFAULT_DEPTH2_MAX_MEMORY_CHARS } from "../src/core/prompt-slot.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";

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
    return `\\\\.\\pipe\\xc-v0212-${crypto.randomUUID()}`;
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

test("1. v0.2.12 natural sentence recall extracts 2~4 char keywords ('我感觉我现在胸口好多了' -> '胸口'), dedups by id, keeps direct short words & <=4000 char Depth-2 cap", async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(DEFAULT_MEMORY_RECALL_BUDGET_TOKENS, 2800);
  assert.equal(DEFAULT_MEMORY_RECALL_LIMIT, 2);
  assert.equal(DEFAULT_MEMORY_MAX_RECALL_KEYWORDS, 5);
  assert.equal(DEFAULT_MEMORY_MIN_RECALL_SCORE, 0.45);
  assert.equal(DEFAULT_DEPTH2_MAX_MEMORY_CHARS, 4000);

  // runtime.json.example validates cleanly with minRecallScore
  const exampleLoaded = loadRuntimeConfig(
    path.join(PROJECT_ROOT, "config", "runtime.json.example"),
    { env: {}, strict: false }
  );
  assert.equal(exampleLoaded.config.memory?.minRecallScore, 0.45);
  assert.equal(
    validateRuntimeConfig(buildRuntime({ memory: { minRecallScore: -0.1 } })).ok,
    false
  );
  assert.equal(
    validateRuntimeConfig(buildRuntime({ memory: { minRecallScore: 1.5 } })).ok,
    false
  );

  // 1a. Pure local keyword extractor checks
  assert.deepEqual(extractRecallKeywords("我感觉我现在胸口好多了"), ["胸口"]);
  assert.deepEqual(extractRecallKeywords("银屑病"), ["银屑病"]);
  assert.deepEqual(extractRecallKeywords("胸口"), ["胸口"]);
  assert.deepEqual(extractRecallKeywords("嗯嗯哈哈"), []);

  // Never chops long substantive terms into tiny 2-char fragments
  const longDrugKeywords = extractRecallKeywords("上次开的阿普米司特片和异维A酸还要继续吃吗");
  assert.ok(longDrugKeywords.length >= 2 && longDrugKeywords.length <= 5);
  assert.ok(!longDrugKeywords.includes("阿普") && !longDrugKeywords.includes("司特"));
  assert.ok(!longDrugKeywords.includes("上次") && !longDrugKeywords.includes("继续"));

  // Capped at max 5 keywords on long multi-topic sentences
  const cappedKeywords = extractRecallKeywords(
    "今天去医院查了银屑病、阿普米司特片、异维A酸、胆固醇、肝功能和胸口情况"
  );
  assert.ok(cappedKeywords.length <= 5 && cappedKeywords.length >= 3);

  // 1b. End-to-end with mock xiangchu-mem enforcing >=3 exact phrase matching on long sentences,
  //     plus 2-char keyword recall & id deduplication
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0212-extract-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-v0212\n", "utf8");

  const memChest =
    "[2026-11-28 胸口痛排查] 夜里胸口突然发闷去医院急诊排查心电图和心肌酶，结果正常，医生叮嘱别熬夜。";
  const memPsoriasis =
    "[2026-11-27 银屑病与用药原话] " +
    "阿普米司特片每天两次维持治疗银屑病，头皮基本干净，复查抽血要把药名报给医生。".repeat(20);
  const memExtra = "[2026-12-09 体检] 胆固醇稍微偏高，注意清淡饮食。";
  assert.ok(memChest.length + memPsoriasis.length <= 4000);

  const memoryCorpus = [
    { id: "mem_13", tier: "archive", kind: "event", body: memChest },
    { id: "mem_12", tier: "archive", kind: "event", body: memPsoriasis },
    { id: "mem_14", tier: "archive", kind: "event", body: memExtra },
  ];

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-v0212",
    onRpc: (frame) => {
      if (frame.method === "status") {
        return { id: frame.id, ok: true, result: { healthy: true, total: 14, updatedAt: "2026-12-09" } };
      }
      if (frame.method === "list") {
        return { id: frame.id, ok: false, error: { code: "FORBIDDEN", message: "role is not allowed" } };
      }
      if (frame.method === "recall") {
        const q = String(frame.params?.query || "").trim();
        const limit = Number(frame.params?.limit ?? 2);
        // Simulate xiangchu-mem exact substring behavior: long unextracted sentence matches 0
        const hits = memoryCorpus.filter((item) => item.body.includes(q)).slice(0, limit);
        return { id: frame.id, ok: true, result: { items: hits } };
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

    // Direct short word pass-through compatibility
    const directRes = await client.recallWithStatus("银屑病");
    assert.equal(directRes.ok, true);
    assert.equal(directRes.items.length, 1);
    assert.equal(directRes.items[0], memPsoriasis);

    const directChest = await client.recallWithStatus("胸口");
    assert.equal(directChest.ok, true);
    assert.equal(directChest.items[0], memChest);

    // ChatEngine with natural long sentence "我感觉我现在胸口好多了"
    const runtimeCfg = buildRuntime();
    /** @type {Array<any[]>} */
    const capturedPrompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        capturedPrompts.push(messages);
        return { content: "好多了就好，这几天也别熬夜。", usage: { prompt_tokens: 200 } };
      },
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

    const res1 = await engine.handleInbound(
      {
        eventId: "ev_v0212_chest_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "我感觉我现在胸口好多了",
        timestamp: Date.now(),
      },
      { send: async () => {} }
    );
    assert.equal(res1.status, "handled");

    const recallCallsTurn1 = mock.receivedFrames.filter((f) => f.method === "recall");
    assert.ok(recallCallsTurn1.some((f) => f.params?.query === "胸口"));

    const d2Msg1 = capturedPrompts[0].find(
      (m, idx) => idx > 0 && m.role === "system" && typeof m.content === "string"
    );
    assert.ok(d2Msg1);
    assert.match(d2Msg1.content, /夜里胸口突然发闷/);
    assert.ok((res1.diagnostics?.promptCharCounts?.memoryChars || 0) > 0);
    assert.ok((res1.diagnostics?.promptCharCounts?.memoryChars || 0) <= 4000);

    // Multi-keyword concurrent recall deduplicates by id & stays capped at limit=2 & <=4000 chars
    const res2 = await engine.handleInbound(
      {
        eventId: "ev_v0212_multi_2",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "上次说的阿普米司特片和银屑病还有胸口检查和胆固醇情况怎么样",
        timestamp: Date.now() + 2000,
      },
      { send: async () => {} }
    );
    assert.equal(res2.status, "handled");
    assert.ok((res2.diagnostics?.promptCharCounts?.memoryChars || 0) <= 4000);

    const d2Msg2 = capturedPrompts[1].find(
      (m, idx) => idx > 0 && m.role === "system" && typeof m.content === "string"
    );
    assert.ok(d2Msg2);
    // Deduplicated: mem_12 only injected once even if both "阿普米司" and "银屑病" matched it
    const occurrences = d2Msg2.content.split("阿普米司特片每天两次维持治疗银屑病").length - 1;
    assert.equal(occurrences, 20);
  } finally {
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. v0.2.12 minimum hit strength threshold refuses weak/tangential/low-info hits (returns 0 instead of force-padding to 2) and supports runtime config override", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0212-threshold-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-thresh\n", "utf8");

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-thresh",
    onRpc: (frame) => {
      if (frame.method === "status") {
        return { id: frame.id, ok: true, result: { healthy: true, total: 14 } };
      }
      if (frame.method === "list") {
        return { id: frame.id, ok: false, error: { message: "role is not allowed" } };
      }
      if (frame.method === "recall") {
        const q = String(frame.params?.query || "");
        if (q === "心情") {
          return {
            id: frame.id,
            ok: true,
            result: {
              items: [
                { id: "mem_weak_mood", body: "去年某个周二天气不错心情挺好", score: 0.7 },
              ],
            },
          };
        }
        if (q === "银屑病") {
          return {
            id: frame.id,
            ok: true,
            result: {
              items: [
                { id: "mem_strong", body: "2026-11-27 银屑病用药：阿普米司特片", score: 0.9 },
                { id: "mem_lowscore", body: "无关条目：周末买菜清单", score: 0.2 },
              ],
            },
          };
        }
        if (q === "胸口") {
          return {
            id: frame.id,
            ok: true,
            result: {
              items: [
                { id: "mem_tangential", body: "完全无关的公园散步记录", score: 0.22 },
              ],
            },
          };
        }
        return { id: frame.id, ok: true, result: { items: [] } };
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

    // 2a. Single low-info generic hit ("心情") rejected -> returns 0 items instead of padding
    const moodRes = await client.recallAutoWithStatus("今天心情还好，想睡个午觉");
    assert.equal(moodRes.ok, true);
    assert.equal(moodRes.items.length, 0);

    // 2b. Low server score + unrelated body -> rejected -> returns 0 items
    const weakRes = await client.recallAutoWithStatus("我感觉我现在胸口好多了");
    assert.equal(weakRes.ok, true);
    assert.equal(weakRes.items.length, 0);

    // 2c. One strong hit + one weak hit -> keeps ONLY the 1 strong hit (never pads to 2)
    const mixedRes = await client.recallAutoWithStatus("银屑病情况怎么样");
    assert.equal(mixedRes.ok, true);
    assert.equal(mixedRes.items.length, 1);
    assert.match(mixedRes.items[0], /阿普米司特片/);

    // 2d. Runtime config memory.minRecallScore override works cleanly via ChatEngine
    let runtimeCfg = buildRuntime({ memory: { minRecallScore: 0.45 } });
    /** @type {Array<any[]>} */
    const prompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        prompts.push(messages);
        return { content: "嗯嗯，早点休息。", usage: { prompt_tokens: 120 } };
      },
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

    const turnStrict = await engine.handleInbound(
      {
        eventId: "ev_v0212_thresh_strict",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "今天心情还好",
        timestamp: Date.now(),
      },
      { send: async () => {} }
    );
    assert.equal(turnStrict.diagnostics?.promptCharCounts?.memoryChars, 0);
    const strictD2 = prompts[0].find((m, idx) => idx > 0 && m.role === "system");
    assert.doesNotMatch(strictD2?.content || "", /- 突然想起：/);

    // Lowering threshold via config allows low-info match when explicitly configured
    runtimeCfg = buildRuntime({ memory: { minRecallScore: 0.2 } });
    const turnRelaxed = await engine.handleInbound(
      {
        eventId: "ev_v0212_thresh_relaxed",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "今天心情还好",
        timestamp: Date.now() + 1000,
      },
      { send: async () => {} }
    );
    assert.ok((turnRelaxed.diagnostics?.promptCharCounts?.memoryChars || 0) > 0);
  } finally {
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. v0.2.12 listMemories degrades gracefully on 'role is not allowed'/'not allowed'/'forbidden' via status, returns clean catalog when list opens, and keeps Depth-2 strictly single-line", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0212-list-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-list\n", "utf8");

  /** @type {'role_denied_with_stats' | 'not_allowed_no_stats' | 'forbidden_with_stats' | 'open_list'} */
  let mode = "role_denied_with_stats";

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-list",
    onRpc: (frame) => {
      if (frame.method === "status") {
        if (mode === "not_allowed_no_stats") {
          return { id: frame.id, ok: true, result: { healthy: true } };
        }
        return {
          id: frame.id,
          ok: true,
          result: {
            healthy: true,
            total: 14,
            updatedAt: "2026-12-09T11:20:00Z",
          },
        };
      }
      if (frame.method === "list") {
        if (mode === "role_denied_with_stats") {
          return {
            id: frame.id,
            ok: false,
            error: { code: "FORBIDDEN", message: "role is not allowed" },
          };
        }
        if (mode === "not_allowed_no_stats") {
          return {
            id: frame.id,
            ok: false,
            error: { code: "FORBIDDEN", message: "method list is not allowed for readonly" },
          };
        }
        if (mode === "forbidden_with_stats") {
          return {
            id: frame.id,
            ok: false,
            error: { code: "FORBIDDEN", message: "forbidden" },
          };
        }
        // mode === "open_list": returns 14 entries with full bodies & metadata
        const items = Array.from({ length: 14 }, (_, i) => ({
          id: `mem_${14 - i}`,
          date: i === 0 ? "2026-12-09" : `2026-11-${String(28 - i).padStart(2, "0")}`,
          title: i === 0 ? "用药与体检指标" : `私事记忆标题_${14 - i}`,
          body: `这是一整段隐私正文详情_${14 - i}_绝对不能塞进目录或Depth2概览`.repeat(12),
          sourceAnchor: `session-1434#${2442 + i}`,
        }));
        return {
          id: frame.id,
          ok: true,
          result: { total: 14, items },
        };
      }
      if (frame.method === "recall") {
        return { id: frame.id, ok: true, result: { items: [] } };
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

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true }),
      memoryClient: client,
      projectRoot: tmpDir,
      logger: SILENT_LOGGER,
    });

    // 3a. "role is not allowed" -> falls back to status (14 items, 2026-12-09)
    mode = "role_denied_with_stats";
    const fb1 = await client.listMemories({ limit: 5 });
    assert.equal(fb1.ok, true);
    assert.equal(fb1.sourceMethod, "status");
    assert.equal(fb1.total, 14);
    assert.equal(fb1.latestDate, "2026-12-09");

    // 3b. "forbidden" -> falls back to status
    mode = "forbidden_with_stats";
    const fb2 = await client.listMemories({ limit: 5 });
    assert.equal(fb2.ok, true);
    assert.equal(fb2.sourceMethod, "status");
    assert.equal(fb2.total, 14);

    // 3c. "not allowed" when status has no total -> gracefully returns ok:false without lying "共 0 条"
    mode = "not_allowed_no_stats";
    const fb3 = await client.listMemories({ limit: 5 });
    assert.equal(fb3.ok, false);
    assert.match(String(fb3.reason || ""), /not allowed/i);

    // 3d. ChatEngine Depth-2 stays strictly single-line during fallback AND after list opens
    const runtimeCfg = buildRuntime();
    /** @type {Array<any[]>} */
    const capturedPrompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        capturedPrompts.push(messages);
        return { content: "好的呀。", usage: { prompt_tokens: 150 } };
      },
    });
    let fakeNow = Date.parse("2026-12-17T19:00:00+08:00");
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
      nowFn: () => fakeNow,
      logger: SILENT_LOGGER,
    });

    // Turn 1: role is not allowed + status has stats -> Depth-2 single-line overview
    mode = "role_denied_with_stats";
    await engine.handleInbound(
      {
        eventId: "ev_v0212_ov_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "嗯嗯",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    const d2Fallback = capturedPrompts[0].find((m, idx) => idx > 0 && m.role === "system");
    assert.ok(d2Fallback);
    assert.match(d2Fallback.content, /- 记忆库：共 14 条（12-09 有更新）/);

    // Turn 2: not allowed + status has no stats -> Depth-2 omits overview line (never lies "共 0 条")
    fakeNow += 35_000;
    mode = "not_allowed_no_stats";
    await engine.handleInbound(
      {
        eventId: "ev_v0212_ov_2",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "嗯嗯",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    const d2NoStats = capturedPrompts[1].find((m, idx) => idx > 0 && m.role === "system");
    assert.ok(d2NoStats);
    assert.doesNotMatch(d2NoStats.content, /- 记忆库：/);

    // Turn 3: server opens `list` to readonly -> list_memories returns clean 14-item catalog,
    //         and Depth-2 STILL only injects the single minimal line without any titles or private details!
    fakeNow += 35_000;
    mode = "open_list";
    const listToolRes = await mcpBus.callTool("list_memories", { limit: 50 });
    assert.equal(listToolRes.ok, true);
    assert.match(listToolRes.content, /共 14 条/);
    assert.match(listToolRes.content, /\[ID:mem_14\] 2026-12-09 \| 用药与体检指标 \| 来源:session-1434#2442/);
    assert.match(listToolRes.content, /\[ID:mem_1\]/);
    assert.doesNotMatch(listToolRes.content, /绝对不能塞进目录或Depth2概览/);

    await engine.handleInbound(
      {
        eventId: "ev_v0212_ov_3",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "嗯嗯",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    const d2OpenList = capturedPrompts[2].find((m, idx) => idx > 0 && m.role === "system");
    assert.ok(d2OpenList);
    assert.match(d2OpenList.content, /- 记忆库：共 14 条（12-09 有更新）/);
    assert.doesNotMatch(d2OpenList.content, /用药与体检指标|私事记忆标题|绝对不能塞进目录/);
  } finally {
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
