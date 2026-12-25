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
  extractMemoryListResult,
} from "../src/core/memory-client.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";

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
    return `\\\\.\\pipe\\xc-v0213-${crypto.randomUUID()}`;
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
 */
function buildRuntime() {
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
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "",
      outboundTtsEnabled: false,
    },
  });
}

test("1. v0.2.13 extractMemoryListResult ignores paginated 'count' and only trusts explicit 'total'/'totalCount'", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const pageItems = Array.from({ length: 5 }, (_, i) => ({
    id: `mem_${50 - i}`,
    date: i === 0 ? "2026-12-17" : `2026-12-${String(16 - i).padStart(2, "0")}`,
    title: `记忆条目_${50 - i}`,
    body: `正文_${50 - i}`,
  }));

  // Paginated list response with only `count: 5` (no total / totalCount)
  const paged = extractMemoryListResult({ count: 5, items: pageItems }, 5);
  assert.equal(paged.hasExplicitTotal, false);
  assert.equal(paged.items.length, 5);

  const nestedPaged = extractMemoryListResult({ data: { count: 5, items: pageItems } }, 5);
  assert.equal(nestedPaged.hasExplicitTotal, false);

  // Explicit `total` / `totalCount` is trusted
  const withTotal = extractMemoryListResult({ total: 50, count: 5, items: pageItems }, 5);
  assert.equal(withTotal.hasExplicitTotal, true);
  assert.equal(withTotal.total, 50);

  const withTotalCount = extractMemoryListResult(
    { totalCount: 50, count: 5, items: pageItems },
    5
  );
  assert.equal(withTotalCount.hasExplicitTotal, true);
  assert.equal(withTotalCount.total, 50);
});

test("2. v0.2.13 Depth-2 memory overview prefers status() total (50) combined with list({ limit: 5 }) latest date (12-17) instead of paginated count (5)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0213-overview-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "ro-token-v0213\n", "utf8");

  const pageItems = Array.from({ length: 5 }, (_, i) => ({
    id: `mem_${50 - i}`,
    date: i === 0 ? "2026-12-17" : `2026-12-${String(15 - i).padStart(2, "0")}`,
    title: `私事标题_${50 - i}`,
    body: `私事详情_${50 - i}`,
  }));

  const mock = await startMockMemServer(sockPath, {
    validToken: "ro-token-v0213",
    onRpc: (frame) => {
      if (frame.method === "status") {
        // Real daemon status returns total: 50 (no items / no updatedAt)
        return {
          id: frame.id,
          ok: true,
          result: { healthy: true, total: 50 },
        };
      }
      if (frame.method === "list") {
        // Real daemon list({ limit: 5 }) returns paginated count: 5 (NO total) + 5 items
        const limit = Number(frame.params?.limit ?? 5);
        const slice = pageItems.slice(0, limit);
        return {
          id: frame.id,
          ok: true,
          result: { count: slice.length, items: slice },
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

    // Direct listMemories({ limit: 5 }) marks hasExplicitTotal = false
    const directList = await client.listMemories({ limit: 5 });
    assert.equal(directList.ok, true);
    assert.equal(directList.hasExplicitTotal, false);
    assert.equal(directList.items.length, 5);

    const runtimeCfg = buildRuntime();
    /** @type {Array<any[]>} */
    const capturedPrompts = [];
    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_role, messages) => {
        capturedPrompts.push(messages);
        return { content: "嗯，收到啦。", usage: { prompt_tokens: 150 } };
      },
    });

    const fakeNow = Date.parse("2026-12-17T19:40:00+08:00");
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

    const res = await engine.handleInbound(
      {
        eventId: "ev_v0213_ov_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "嗯嗯",
        timestamp: fakeNow,
      },
      { send: async () => {} }
    );
    assert.equal(res.status, "handled");

    const d2Msg = capturedPrompts[0].find(
      (m, idx) => idx > 0 && m.role === "system" && typeof m.content === "string"
    );
    assert.ok(d2Msg);
    assert.match(d2Msg.content, /- 记忆库：共 50 条（12-17 有更新）/);
    assert.doesNotMatch(d2Msg.content, /- 记忆库：共 5 条/);
    assert.doesNotMatch(d2Msg.content, /私事标题|私事详情/);
  } finally {
    store.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
