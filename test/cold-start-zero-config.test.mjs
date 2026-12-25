// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from "../src/core/config-loader.mjs";
import { loadStaticPrefix } from "../src/core/prompt-slot.mjs";
import { resolveLorebookPath } from "../src/core/lorebook.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { createMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const SILENT_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

test("1. LlmRouter.isConfigured blocks empty/placeholder keys and exempts loopback addresses", () => {
  const mkRouter = (chat) =>
    new LlmRouter(() => /** @type {any} */ ({ models: { chat } }));

  assert.equal(
    mkRouter({ baseUrl: "", apiKey: "", model: "" }).isConfigured("chat"),
    false
  );
  assert.equal(
    mkRouter({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-your-chat-api-key",
      model: "gpt-4o-mini",
    }).isConfigured("chat"),
    false
  );
  assert.equal(
    mkRouter({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "${CHAT_API_KEY}",
      model: "gpt-4o-mini",
    }).isConfigured("chat"),
    false
  );
  assert.equal(
    mkRouter({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-4o-mini",
    }).isConfigured("chat"),
    false
  );

  // Local loopback (Ollama / vLLM) exempts empty apiKey
  assert.equal(
    mkRouter({
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      model: "qwen2.5",
    }).isConfigured("chat"),
    true
  );
  assert.equal(
    mkRouter({
      baseUrl: "http://localhost:8000/v1",
      apiKey: "",
      model: "local-model",
    }).isConfigured("chat"),
    true
  );
  assert.equal(
    mkRouter({
      baseUrl: "http://[::1]:11434/v1",
      apiKey: "",
      model: "local-v6",
    }).isConfigured("chat"),
    true
  );

  // Remote endpoint with valid key
  assert.equal(
    mkRouter({
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk-valid-key-123456",
      model: "gpt-4o-mini",
    }).isConfigured("chat"),
    true
  );
});

test("2. Missing runtime.json / host-manual / few-shots / lorebook fall back quietly without ENOENT", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-cold-cfg-"));
  try {
    // 2a. Missing runtime.json -> built-in defaults when no .example exists
    const missingRuntime = path.join(tmpDir, "config", "runtime.json");
    const loadedBuiltIn = loadRuntimeConfig(missingRuntime, {
      strict: false,
      allowFallback: true,
      logger: SILENT_LOGGER,
    });
    assert.equal(loadedBuiltIn.usedFallback, true);
    assert.equal(loadedBuiltIn.config.audio.outboundTtsEnabled, false);
    assert.equal(loadedBuiltIn.config.browser?.enabled, false);
    assert.equal(loadedBuiltIn.config.memory?.backend, "embedded");

    // 2b. Missing runtime.json with runtime.json.example present -> loads .example
    const mgr = createRuntimeConfigManager(
      path.join(PROJECT_ROOT, "config", "runtime.json"),
      { strict: false, allowFallback: true, logger: SILENT_LOGGER }
    );
    try {
      const cfg = mgr.get();
      assert.equal(cfg.audio.outboundTtsEnabled, false);
      assert.equal(cfg.browser?.enabled, false);
      assert.equal(cfg.memory?.backend, "embedded");
    } finally {
      mgr.close();
    }

    // 2c. Missing hostManualPath & fewShotPath -> quiet fallback
    const coreSample = path.join(PROJECT_ROOT, "config", "persona-core.sample.md");
    const prefixMissing = loadStaticPrefix(
      {
        coreMdPath: path.join(tmpDir, "missing-core.md"),
        fallbackCoreMdPath: coreSample,
        hostManualPath: path.join(tmpDir, "missing-host-manual.md"),
        fewShotPath: path.join(tmpDir, "missing-few-shots.json"),
      },
      { logger: SILENT_LOGGER }
    );
    assert.equal(prefixMissing.staticMessages.length, 1);

    // 2d. Missing few-shots.json falls back to few-shots.example.json
    const prefixExample = loadStaticPrefix(
      {
        coreMdPath: path.join(tmpDir, "missing-core.md"),
        fallbackCoreMdPath: coreSample,
        hostManualPath: path.join(PROJECT_ROOT, "config", "host-manual.md"),
        fewShotPath: path.join(PROJECT_ROOT, "config", "few-shots.json"),
      },
      { logger: SILENT_LOGGER }
    );
    assert.ok(prefixExample.staticMessages.length >= 3);

    // 2e. Missing lorebook.json falls back to lorebook.example.json
    const lorePath = resolveLorebookPath(PROJECT_ROOT);
    assert.ok(lorePath && lorePath.endsWith("lorebook.example.json"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. Zero-config cold start handles non-streaming & streaming /api/chat with gentle Chinese notice, HTTP 200, and markEventDone", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-cold-e2e-"));
  const runtimePath = path.join(tmpDir, "runtime.json");
  const agentDb = path.join(tmpDir, "agent.sqlite");
  const memDb = path.join(tmpDir, "memory.sqlite");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const stickersDir = path.join(tmpDir, "stickers");

  const mgr = createRuntimeConfigManager(runtimePath, {
    strict: false,
    allowFallback: true,
    env: { CHAT_API_BASE: "https://api.openai.com/v1", CHAT_API_KEY: "sk-your-chat-api-key", CHAT_MODEL: "gpt-4o-mini" },
    logger: SILENT_LOGGER,
  });
  const cfg = mgr.get();
  cfg.images = { whitelistDir: stickersDir };
  cfg.stickers = { dir: stickersDir, maxBytes: 2097152 };

  const store = new SessionStore(agentDb);
  const memoryClient = createMemoryClient(
    {
      mode: "read_only",
      backend: "embedded",
      dbPath: memDb,
      socketPath: "",
      tokenFile: "",
      owner: "owner-1",
      namespace: "personal",
      persona: "xiangchu-mem",
    },
    { logger: SILENT_LOGGER, projectRoot: tmpDir }
  );

  let upstreamCalled = false;
  const llmRouter = new LlmRouter(() => cfg, {
    fetchImpl: /** @type {any} */ (async () => {
      upstreamCalled = true;
      throw new Error("Upstream fetch must never be called when unconfigured");
    }),
  });
  assert.equal(llmRouter.isConfigured("chat"), false);

  const prefix = loadStaticPrefix(
    {
      coreMdPath: path.join(tmpDir, "persona-core.md"),
      fallbackCoreMdPath: path.join(PROJECT_ROOT, "config", "persona-core.sample.md"),
      hostManualPath: path.join(PROJECT_ROOT, "config", "host-manual.md"),
      fewShotPath: path.join(PROJECT_ROOT, "config", "few-shots.json"),
    },
    { logger: SILENT_LOGGER }
  );

  const staticConfig = /** @type {any} */ ({
    agentId: "assistant",
    userId: "user",
    storage: { dbPath: agentDb, runtimeConfigPath: runtimePath },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
      webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
    },
    ecosystem: { memory: { mode: "read_only", backend: "embedded", dbPath: memDb } },
  });

  const chatEngine = new ChatEngine({
    staticConfig,
    getRuntimeConfig: () => cfg,
    staticPrefixMessages: prefix.staticMessages,
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient,
    llmRouter,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user",
    store,
    chatEngine,
    memoryClient,
    getRuntimeConfig: () => cfg,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  try {
    await webchat.start();
    const baseUrl = webchat.getBaseUrl();
    const token = fs.readFileSync(tokenFile, "utf8").trim();

    // /healthz returns 200 without auth
    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    // Non-streaming POST /api/chat returns 200 with gentle system notice
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: baseUrl,
      },
      body: JSON.stringify({ text: "你好，测试冷启动" }),
    });
    assert.equal(chatRes.status, 200);
    const chatJson = await chatRes.json();
    assert.equal(chatJson.status, "system_notice");
    assert.equal(chatJson.action?.type, "system");
    assert.ok(String(chatJson.action?.text || "").includes("CHAT_API_BASE"));
    assert.equal(upstreamCalled, false);

    // Verify processed_events is marked done (not stuck in processing)
    const ev1 = store.db
      .prepare("SELECT status FROM processed_events WHERE event_id = ?")
      .get(chatJson.eventId);
    assert.equal(ev1?.status, "done");

    // Streaming POST /api/chat?stream=1 returns 200 SSE done event with gentle notice
    const sseRes = await fetch(`${baseUrl}/api/chat?stream=1`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        Origin: baseUrl,
      },
      body: JSON.stringify({ text: "流式冷启动测试" }),
    });
    assert.equal(sseRes.status, 200);
    const sseBody = await sseRes.text();
    assert.match(sseBody, /"type":"done"/);
    assert.match(sseBody, /CHAT_API_BASE/);
    assert.doesNotMatch(sseBody, /"type":"error"/);
    assert.equal(upstreamCalled, false);

    const stuckCount = store.db
      .prepare("SELECT COUNT(*) AS n FROM processed_events WHERE status <> 'done'")
      .get();
    assert.equal(stuckCount?.n, 0);
  } finally {
    await webchat.stop();
    memoryClient.close();
    mgr.close();
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore Windows SQLite handle release delay
    }
  }
});
