// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  SessionStore,
  SCHEMA_VERSION,
} from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import {
  WakeLoopWorker,
  detectSleepSignal,
} from "../src/worker/wake-loop.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import {
  LightweightMcpBus,
  resolveWhitelistedReadPath,
} from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import {
  runUpgrade,
  resolveLayoutPaths,
  getCurrentReleasePath,
  probeHealth,
  restoreSqliteSnapshotAtomic,
} from "../tools/upgrade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function stopChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve(undefined);
    }, 4000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve(undefined);
    }
  });
}

function buildTestPackage(destDir, version) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of ["package.json", "src", "config", "tools"]) {
    const src = path.join(REPO_ROOT, name);
    const dst = path.join(destDir, name);
    if (fs.existsSync(src)) {
      fs.cpSync(src, dst, { recursive: true });
    }
  }
  const pkgPath = path.join(destDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.version = version;
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  const repoNodeModules = path.join(REPO_ROOT, "node_modules");
  const dstNodeModules = path.join(destDir, "node_modules");
  if (fs.existsSync(repoNodeModules) && !fs.existsSync(dstNodeModules)) {
    try {
      fs.symlinkSync(repoNodeModules, dstNodeModules, process.platform === "win32" ? "junction" : "dir");
    } catch {
      const memSrc = path.join(repoNodeModules, "xiangchu-mem");
      if (fs.existsSync(memSrc)) {
        fs.mkdirSync(dstNodeModules, { recursive: true });
        fs.cpSync(memSrc, path.join(dstNodeModules, "xiangchu-mem"), { recursive: true });
      }
    }
  }
}

function makeRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local/v1",
        apiKey: "mock-key",
        model: "mock-chat",
        temperature: 0.7,
        stripHistoryThinking: true,
      },
      worker: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local/v1",
        apiKey: "mock-key",
        model: "mock-worker",
        temperature: 0.2,
      },
    },
    session: {
      unifiedConversation: true,
      ...(overrides.session || {}),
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
      unsupportedFallbackText: "语音条暂时听不了",
      outboundTtsEnabled: false,
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinutes: 45,
      dailyProactiveCap: 3,
      quietStartHour: 23,
      quietEndHour: 8,
      quietWakeMinute: 30,
      ...(overrides.wakeLoop || {}),
    },
    ...overrides,
  };
}

const STATIC_CFG = /** @type {any} */ ({
  agentId: "assistant",
  userId: "user1",
  storage: { dbPath: ":memory:", runtimeConfigPath: "./config/runtime.json" },
  persona: {
    coreMdPath: "./config/persona-core.sample.md",
    hostManualPath: "./config/host-manual.md",
    fewShotPath: "./config/few-shots.json",
  },
  channels: {
    feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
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
});

// ==================== P0-1 & P1-8: 跨 Schema 自动回滚还原快照 + Gate 1 入口预检 ====================

test("P0-1 & P1-8: Gate 1 rejects missing src/index.mjs; Gate 4 auto-rollback restores Gate 2 snapshot on cross-schema failure", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p01-"));
  const baseDir = path.join(tmpDir, "opt-xiangchu");
  const pkgsDir = path.join(tmpDir, "packages");
  const layout = resolveLayoutPaths(baseDir);
  const port = await getFreePort();
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  const tokenFilePath = path.join(layout.sharedDataDir, "webchat.token");

  /** @type {import('node:child_process').ChildProcess | null} */
  let runningChild = null;

  const restartRunningService = async () => {
    await stopChildProcess(runningChild);
    runningChild = null;
    const activeDir = getCurrentReleasePath(layout.currentLink);
    assert.ok(activeDir);
    const entry = path.join(activeDir, "src", "index.mjs");
    runningChild = spawn(process.execPath, [entry], {
      cwd: activeDir,
      env: {
        ...process.env,
        WEBCHAT_HOST: "127.0.0.1",
        WEBCHAT_PORT: String(port),
        FEISHU_ENABLED: "false",
        AGENT_DB_PATH: path.join(layout.sharedDataDir, "agent.sqlite"),
        AGENT_AUDIO_DIR: path.join(layout.sharedDataDir, "audio"),
        WEBCHAT_TOKEN_FILE: tokenFilePath,
        RUNTIME_CONFIG_PATH: path.join(layout.sharedConfigDir, "runtime.json"),
        UPGRADE_STATE_FILE: layout.upgradeStatePath,
        PERSONA_CORE_PATH: path.join(layout.sharedConfigDir, "persona-core.sample.md"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  };

  try {
    fs.mkdirSync(layout.sharedConfigDir, { recursive: true });
    fs.mkdirSync(layout.sharedDataDir, { recursive: true });
    fs.writeFileSync(
      layout.sharedEnvPath,
      `WEBCHAT_HOST=127.0.0.1\nWEBCHAT_PORT=${port}\nFEISHU_ENABLED=false\n`,
      "utf8"
    );

    const sharedDbPath = path.join(layout.sharedDataDir, "agent.sqlite");
    const seedStore = new SessionStore(sharedDbPath);
    const seedSess = seedStore.createSession("user1", 1_700_000_000_000);
    seedStore.appendMessage(seedSess.session_id, "user", "跨Schema回滚保护测试记录", 1_700_000_000_001);
    seedStore.close();

    // 1. Deploy healthy v0.1.0
    const pkgV1 = path.join(pkgsDir, "pkg-0.1.0");
    buildTestPackage(pkgV1, "0.1.0");
    const res1 = await runUpgrade({
      baseDir,
      packagePath: pkgV1,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 8000,
      logger: SILENT_LOGGER,
    });
    assert.equal(res1.ok, true);

    // 2. P1-8: Package missing src/index.mjs MUST be rejected in Gate 1 (even though tools/check-syntax.mjs exists)
    const pkgNoEntry = path.join(pkgsDir, "pkg-0.1.1-no-entry");
    buildTestPackage(pkgNoEntry, "0.1.1");
    fs.rmSync(path.join(pkgNoEntry, "src", "index.mjs"));
    const resNoEntry = await runUpgrade({
      baseDir,
      packagePath: pkgNoEntry,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 3000,
      logger: SILENT_LOGGER,
    });
    assert.equal(resNoEntry.ok, false);
    assert.equal(resNoEntry.stage, "preflight");
    assert.match(String(resNoEntry.error || ""), /missing or unreadable entry file/i);
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.1.0");

    // 3. P0-1: Cross-schema upgrade v0.1.0 (SCHEMA_VERSION) -> v0.2.0 (SCHEMA_VERSION + 1)
    //    New v0.2.0 upgrades PRAGMA user_version to SCHEMA_VERSION + 1 on boot, then crashes before healthy.
    //    Auto-rollback MUST restore Gate 2 snapshot so v0.1.0 starts cleanly without SchemaVersionError!
    const pkgCrossSchemaCrash = path.join(pkgsDir, "pkg-0.2.0-schema-bump-crash");
    buildTestPackage(pkgCrossSchemaCrash, "0.2.0");
    const nextSchema = SCHEMA_VERSION + 1;
    const ssPath = path.join(pkgCrossSchemaCrash, "src", "core", "session-store.mjs");
    fs.writeFileSync(
      ssPath,
      fs.readFileSync(ssPath, "utf8").replace(
        `export const SCHEMA_VERSION = ${SCHEMA_VERSION};`,
        `export const SCHEMA_VERSION = ${nextSchema};`
      ),
      "utf8"
    );
    fs.writeFileSync(
      path.join(pkgCrossSchemaCrash, "src", "index.mjs"),
      [
        "// @ts-check",
        `import { DatabaseSync } from "node:sqlite";`,
        `const dbPath = process.env.AGENT_DB_PATH;`,
        `const db = new DatabaseSync(dbPath);`,
        `db.exec("PRAGMA user_version = ${nextSchema};");`,
        `db.close();`,
        `throw new Error("Simulated v0.2.0 crash AFTER schema migration");`,
      ].join("\n"),
      "utf8"
    );

    const resCrossRb = await runUpgrade({
      baseDir,
      packagePath: pkgCrossSchemaCrash,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 2500,
      logger: SILENT_LOGGER,
    });
    assert.equal(resCrossRb.ok, false);
    assert.equal(resCrossRb.rolledBack, true, `Expected cross-schema auto-rollback to succeed, err=${resCrossRb.rollbackError}`);
    assert.equal(resCrossRb.restoredSnapshot, true);
    assert.equal(resCrossRb.status, "rolled_back");
    assert.equal(resCrossRb.currentRelease, "0.1.0");
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.1.0");

    // Verify old v0.1.0 is genuinely alive and DB user_version was restored to SCHEMA_VERSION
    const hRecovered = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(hRecovered.ok, true);
    assert.equal(hRecovered.body?.version, "0.1.0");
    assert.equal(hRecovered.body?.schemaVersion, SCHEMA_VERSION);

    const verifyStore = new SessionStore(sharedDbPath);
    assert.equal(verifyStore.getSchemaVersion(), SCHEMA_VERSION);
    assert.equal(verifyStore.getSessionMessages(seedSess.session_id)[0].content, "跨Schema回滚保护测试记录");
    verifyStore.close();

    // Verify upgrade-state.json.currentRelease reflects real symlink on rollback_failed too
    const stateOnDisk = JSON.parse(fs.readFileSync(layout.upgradeStatePath, "utf8"));
    assert.equal(stateOnDisk.currentRelease, "0.1.0");
  } finally {
    await stopChildProcess(runningChild);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== P0-2 & P1-9: 毒丸消息 3 次转 dead 不死循环 + 租约续约心跳 ====================

test("P0-2: poison-pill event transitions to dead after 3 attempts without infinite replay or blocking queue", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    session: { unifiedConversation: false },
  });
  let poisonCalls = 0;
  let healthyCalls = 0;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (_role, messages) => {
      const last = String(messages[messages.length - 1]?.content || "");
      if (last.includes("POISON_PAYLOAD")) {
        poisonCalls += 1;
        throw new Error("Simulated deterministic crash on poison message");
      }
      healthyCalls += 1;
      return { content: "正常消息已恢复处理", usage: { prompt_tokens: 50 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: STATIC_CFG,
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(STATIC_CFG.ecosystem.memory, { logger: SILENT_LOGGER }),
    llmRouter,
    maxEventAttempts: 3,
    logger: SILENT_LOGGER,
  });

  const t0 = Date.now();
  const poisonEvent = {
    eventId: "ev_poison_1",
    channel: "feishu",
    channelChatId: "chat_1",
    userId: "user1",
    text: "POISON_PAYLOAD",
    timestamp: t0,
  };
  const healthyEvent = {
    eventId: "ev_healthy_2",
    channel: "webchat",
    channelChatId: "chat_2",
    userId: "user1",
    text: "正常排队消息",
    timestamp: t0 + 100,
  };

  // Seed both as interrupted processing events (attempts=1 from initial crash)
  store.claimEvent(poisonEvent.eventId, poisonEvent.channel, t0, 60_000, poisonEvent);
  store.claimEvent(healthyEvent.eventId, healthyEvent.channel, t0 + 100, 60_000, healthyEvent);

  // Restart #1: poison attempts=2 (fails), healthy succeeds and becomes done (not blocked by poison!)
  const r1 = await engine.recoverPendingEvents();
  assert.equal(r1.recovered, 1);
  assert.equal(r1.failed, 1);
  assert.equal(healthyCalls, 1);
  assert.equal(store.getProcessedEvent("ev_healthy_2")?.status, "done");
  assert.equal(store.getProcessedEvent("ev_poison_1")?.status, "processing");
  assert.equal(store.getProcessedEvent("ev_poison_1")?.attempts, 2);

  // Restart #2: poison attempts=3 (fails and immediately transitions to dead!)
  const r2 = await engine.recoverPendingEvents();
  assert.equal(r2.failed, 1);
  assert.equal(r2.dead, 1);
  assert.equal(store.getProcessedEvent("ev_poison_1")?.status, "dead");
  assert.equal(store.getProcessedEvent("ev_poison_1")?.attempts, 3);

  // Restart #3: dead event is excluded from listProcessingEvents and NEVER replayed again
  const r3 = await engine.recoverPendingEvents();
  assert.equal(r3.totalFound, 0);
  assert.equal(poisonCalls, 2);

  // Direct replay of dead event returns dead_letter without invoking LLM
  const direct = await engine.handleInbound(poisonEvent, {}, { forceRecover: true });
  assert.equal(direct.status, "dead_letter");
  assert.equal(poisonCalls, 2);

  store.close();
});

test("P1-9: long turn renews event lease periodically so redelivery is ignored", async () => {
  const store = new SessionStore(":memory:");
  let fakeNow = 1_700_000_000_000;
  const runtimeCfg = makeRuntimeConfig();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      // Simulate long turn advancing clock across lease heartbeat
      await new Promise((r) => setTimeout(r, 1200));
      return { content: "长回合完成", usage: { prompt_tokens: 100 } };
    },
  });

  const engine = new ChatEngine({
    staticConfig: STATIC_CFG,
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(STATIC_CFG.ecosystem.memory, { logger: SILENT_LOGGER }),
    llmRouter,
    leaseRenewIntervalMs: 1000,
    nowFn: () => {
      fakeNow += 500;
      return fakeNow;
    },
    logger: SILENT_LOGGER,
  });

  const ev = {
    eventId: "ev_long_lease",
    channel: "feishu",
    channelChatId: "c1",
    userId: "user1",
    text: "长回合测试",
    timestamp: fakeNow,
  };

  const turnPromise = engine.handleInbound(ev);
  await new Promise((r) => setTimeout(r, 1050));
  const rowMidTurn = store.getProcessedEvent("ev_long_lease");
  assert.ok(rowMidTurn && rowMidTurn.updated_at > rowMidTurn.received_at, "lease heartbeat must renew updated_at");

  const res = await turnPromise;
  assert.equal(res.status, "handled");
  store.close();
});

// ==================== P1-1: /healthz 极简脱敏 + /api/health 强制鉴权与去堆栈 ====================

test("P1-1: GET /healthz returns minimal {ok:true}; GET /api/health requires Bearer token and strips stack traces", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p11-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const upgradeStateFile = path.join(tmpDir, "upgrade-state.json");
  const store = new SessionStore(":memory:");

  fs.writeFileSync(
    upgradeStateFile,
    JSON.stringify({
      status: "rollback_failed",
      lastAction: "auto_rollback",
      error: "Database locked\n    at secretInternalFn (/opt/xiangchu-agent/src/secret.mjs:42:10)\n    at run (/opt/app.mjs:1:1)",
    }),
    "utf8"
  );

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: REPO_ROOT,
    upgradeStateFile,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // /healthz: unauthenticated, ONLY { ok: true }
    const hz = await fetch(`${base}/healthz`);
    assert.equal(hz.status, 200);
    const hzBody = /** @type {any} */ (await hz.json());
    assert.deepEqual(hzBody, { ok: true });
    assert.equal(hzBody.pid, undefined);
    assert.equal(hzBody.version, undefined);
    assert.equal(hzBody.upgrade, undefined);

    // /api/health without token -> 401
    const unauth = await fetch(`${base}/api/health`);
    assert.equal(unauth.status, 401);

    // /api/health with valid token -> 200, stack trace stripped
    const auth = await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(auth.status, 200);
    const body = /** @type {any} */ (await auth.json());
    assert.equal(body.ok, true);
    assert.equal(typeof body.pid, "number");
    assert.equal(body.upgrade.error, "Database locked");
    assert.doesNotMatch(String(body.upgrade.error), /secretInternalFn|\n/);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== P1-2: 飞书 Webhook 严禁省略 token 绕过 + 签名校验 + 请求体上限 ====================

test("P1-2: Feishu webhook rejects omitted/wrong verificationToken, verifies encryptKey signature, and enforces body size limit", async () => {
  const port = await getFreePort();
  const verificationToken = "secret_verify_tok_123";
  const encryptKey = "secret_encrypt_key_456";
  let receivedEvents = 0;

  const feishu = new FeishuChannel({
    appId: "app_1",
    appSecret: "sec_1",
    verificationToken,
    encryptKey,
    maxWebhookBodyBytes: 512,
    connectionMode: "webhook",
    webhookHost: "127.0.0.1",
    webhookPort: port,
    mappedUserId: "user1",
    logger: SILENT_LOGGER,
  });

  await feishu.start(async () => {
    receivedEvents += 1;
  });

  const url = `http://127.0.0.1:${port}/`;
  const freshTs = () => String(Math.floor(Date.now() / 1000));
  const sign = (rawBody, ts = freshTs(), nonce = "nonce123") => ({
    "Content-Type": "application/json",
    "x-lark-request-timestamp": ts,
    "x-lark-request-nonce": nonce,
    "x-lark-signature": crypto
      .createHash("sha256")
      .update(`${ts}${nonce}${encryptKey}${rawBody}`, "utf8")
      .digest("hex"),
  });

  try {
    // 1. Omitted header.token -> MUST be rejected (401), never bypassed!
    const noTokenBody = JSON.stringify({
      header: { event_id: "ev_no_tok" },
      event: { message: { chat_id: "c1", message_type: "text", content: JSON.stringify({ text: "hi" }) } },
    });
    const resNoTok = await fetch(url, {
      method: "POST",
      headers: sign(noTokenBody),
      body: noTokenBody,
    });
    assert.equal(resNoTok.status, 401);

    // 2. Wrong header.token -> 403
    const wrongTokBody = JSON.stringify({
      header: { event_id: "ev_bad_tok", token: "wrong_token" },
      event: { message: { chat_id: "c1", message_type: "text", content: JSON.stringify({ text: "hi" }) } },
    });
    const resWrongTok = await fetch(url, {
      method: "POST",
      headers: sign(wrongTokBody),
      body: wrongTokBody,
    });
    assert.equal(resWrongTok.status, 403);

    // 3. Valid token but invalid signature -> 403
    const validBody = JSON.stringify({
      header: { event_id: "ev_ok", token: verificationToken },
      event: { message: { chat_id: "c1", message_type: "text", content: JSON.stringify({ text: "hi" }) } },
    });
    const resBadSig = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lark-request-timestamp": freshTs(),
        "x-lark-request-nonce": "nonce123",
        "x-lark-signature": "deadbeef",
      },
      body: validBody,
    });
    assert.equal(resBadSig.status, 403);

    // 4. Oversized body (> 512 bytes) -> 413
    const bigBody = JSON.stringify({
      header: { event_id: "ev_big", token: verificationToken },
      pad: "A".repeat(1024),
    });
    const resBig = await fetch(url, {
      method: "POST",
      headers: sign(bigBody),
      body: bigBody,
    });
    assert.equal(resBig.status, 413);

    // 5. Valid token + valid signature + within limit -> 200
    const resOk = await fetch(url, {
      method: "POST",
      headers: sign(validBody),
      body: validBody,
    });
    assert.equal(resOk.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(receivedEvents, 1);
  } finally {
    await feishu.stop();
  }
});

// ==================== P1-3: 崩溃恢复 WebChat 事件绝不重复落库 ====================

test("P1-3: WebChat crash recovery with broadcastProactive({ persist: false }) writes assistant message exactly once", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p13-"));
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: "断电恢复后的唯一一条回复",
      usage: { prompt_tokens: 60 },
    }),
  });

  const engine = new ChatEngine({
    staticConfig: STATIC_CFG,
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(STATIC_CFG.ecosystem.memory, { logger: SILENT_LOGGER }),
    llmRouter,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile: path.join(tmpDir, "webchat.token"),
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const ev = {
      eventId: "ev_wc_crash_1",
      channel: "webchat",
      channelChatId: "webchat:user1",
      userId: "user1",
      text: "重启后别重复发两条哦",
      timestamp: Date.now(),
    };
    store.claimEvent(ev.eventId, ev.channel, ev.timestamp, 60_000, ev);

    const rec = await engine.recoverPendingEvents({
      resolveCallbacks: () => ({
        send: async (_chatId, action) => {
          await webchat.broadcastProactive(action, { persist: false });
        },
      }),
    });
    assert.equal(rec.recovered, 1);

    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    const assistantMsgs = msgs.filter((m) => m.role === "assistant");
    assert.equal(assistantMsgs.length, 1, "assistant reply must be persisted exactly once");
    assert.equal(assistantMsgs[0].content, "断电恢复后的唯一一条回复");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== P1-4: unifiedConversation=false 时 WebChat 与 wakeLoop 会话键一致 ====================

test("P1-4: when unifiedConversation=false, WebChat endpoints and WakeLoop share webchat:<userId> session key", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p14-"));
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({ session: { unifiedConversation: false } });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({ content: "收到啦", usage: { prompt_tokens: 40 } }),
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    logger: SILENT_LOGGER,
  });

  const engine = new ChatEngine({
    staticConfig: STATIC_CFG,
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(STATIC_CFG.ecosystem.memory, { logger: SILENT_LOGGER }),
    llmRouter,
    wakeLoop,
    logger: SILENT_LOGGER,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile: path.join(tmpDir, "webchat.token"),
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
    wakeLoop,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const headers = {
      Authorization: `Bearer ${webchat.token}`,
      "Content-Type": "application/json",
    };

    assert.equal(webchat.resolveSessionUserId(), "webchat:user1");
    assert.equal(wakeLoop.resolveSessionUserId(), "webchat:user1");

    // 1. Send message via /api/chat -> creates session under webchat:user1
    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "隔离会话测试" }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = /** @type {any} */ (await chatRes.json());
    assert.equal(chatBody.session?.user_id, "webchat:user1");

    // 2. /api/history sees the exact same session & messages (NOT empty ghost session!)
    const histRes = await fetch(`${base}/api/history`, { headers });
    const histBody = /** @type {any} */ (await histRes.json());
    assert.equal(histBody.session?.user_id, "webchat:user1");
    assert.equal(histBody.messages.length, 2);

    // 3. /api/session/clear clears webchat:user1 session
    const clrRes = await fetch(`${base}/api/session/clear`, { method: "POST", headers });
    const clrBody = /** @type {any} */ (await clrRes.json());
    assert.equal(clrBody.cleared, true);
    assert.equal(clrBody.deletedCount, 2);
    assert.equal(store.getCurrentSession("user1"), null, "must never create ghost session under bare userId");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== P1-5: 动态睡眠锁精准边界（时段 + 转述 + 否定 + 分句） ====================

test("P1-5: dynamic sleep lock restricts to evening/night window and filters reported speech & negations", () => {
  const daytime10am = new Date("2026-12-16T10:00:00+08:00").getTime();
  const evening2130 = new Date("2026-12-16T21:30:00+08:00").getTime();
  const lateNight0230 = new Date("2026-12-17T02:30:00+08:00").getTime();

  // Daytime MUST NOT trigger sleep lock (prevents 22-hour false lock)
  assert.equal(detectSleepSignal("好困", { nowMs: daytime10am }), false);
  assert.equal(detectSleepSignal("今天好困啊不想上班", { nowMs: daytime10am }), false);
  assert.equal(detectSleepSignal("晚安", { nowMs: daytime10am }), false);

  // Reported speech MUST NOT trigger even at night
  assert.equal(detectSleepSignal("朋友跟我说晚安了", { nowMs: evening2130 }), false);
  assert.equal(detectSleepSignal("他说他好困", { nowMs: evening2130 }), false);
  assert.equal(detectSleepSignal("同事刚刚说困死了", { nowMs: evening2130 }), false);

  // Pure negations MUST NOT trigger
  assert.equal(detectSleepSignal("我没睡着", { nowMs: evening2130 }), false);
  assert.equal(detectSleepSignal("还不困呢", { nowMs: evening2130 }), false);

  // Genuine evening / late-night signals & mixed clause ("我没睡着，晚安") MUST trigger
  assert.equal(detectSleepSignal("好困，我睡了", { nowMs: evening2130 }), true);
  assert.equal(detectSleepSignal("我没睡着，晚安", { nowMs: evening2130 }), true);
  assert.equal(detectSleepSignal("睡不着，先睡了晚安", { nowMs: evening2130 }), true);
  assert.equal(detectSleepSignal("晚安", { nowMs: lateNight0230 }), true);
});

// ==================== P1-6: 私有目录白名单排除 + 副驾内容级防泄露 ====================

test("P1-6: resolveWhitelistedReadPath excludes privateWorkspace and ButlerRunner blocks private note content leak", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p16-"));
  const privDir = path.join(tmpDir, "private-ws");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });

  const privWs = new PrivateWorkspace({
    getConfig: () => ({ dir: privDir, sharedWorkspaceReadOnly: false }),
    getStickersDir: () => stickersDir,
    projectRoot: tmpDir,
  });
  privWs.ensureStructure();
  const written = privWs.writeNoteFile(
    "diary",
    "secret-diary.md",
    "绝密日记片段：今晚藏在心底不能外传的真实想法ABCDEFGHIJ"
  );
  assert.equal(written.ok, true);
  if (!written.ok) throw new Error("unexpected");

  // Even if tmpDir (parent) or privDir itself is in allowedReadDirs, excludedDirs MUST block it
  assert.equal(
    resolveWhitelistedReadPath(written.filePath, [tmpDir, privDir], [privWs.getRootDir()]),
    null
  );

  // ButlerRunner content-level guard blocks leaking verbatim private note content in summary
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 3,
      timeoutMs: 5000,
      allowedReadDirs: [tmpDir],
      outputDir: path.join(tmpDir, "out"),
      mcpServers: [],
    },
  });
  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeCfg.butler,
    privateWorkspace: privWs,
    projectRoot: tmpDir,
    logger: SILENT_LOGGER,
  });

  // parse_document via mcpBus also rejects reading inside privateWorkspace
  const parseAttempt = await mcpBus.callTool(
    "parse_document",
    { path: written.filePath },
    { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [tmpDir, privDir] }
  );
  assert.equal(parseAttempt.ok, false);

  let step = 0;
  const leakingRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      step += 1;
      if (step === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "tc_priv_1",
              type: "function",
              function: {
                name: "read_private_note",
                arguments: JSON.stringify({ relPath: "日记/secret-diary.md" }),
              },
            },
          ],
        };
      }
      // Worker tries to leak private note verbatim into summary
      return {
        content: "我读到了：绝密日记片段：今晚藏在心底不能外传的真实想法ABCDEFGHIJ",
      };
    },
  });

  const runner = new ButlerRunner({
    llmRouter: leakingRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeCfg,
    logger: SILENT_LOGGER,
  });

  const res = await runner.run({ task: "看看日记" });
  assert.equal(res.ok, true);
  assert.doesNotMatch(res.summary, /ABCDEFGHIJ/);
  assert.match(res.summary, /已拦截私有三件套/);

  mcpBus.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ==================== P1-7: systemd 单元配置加固检查 ====================

test("P1-7: deploy/xiangchu-agent.service includes hardened ReadWritePaths, StartLimit, RestartSec, MemoryMax, and Node >=24 precheck", () => {
  const unitText = fs.readFileSync(
    path.join(REPO_ROOT, "deploy", "xiangchu-agent.service"),
    "utf8"
  );
  assert.match(unitText, /ReadWritePaths=\/opt\/xiangchu-agent\/shared \/opt\/xiangchu-agent\/logs/);
  assert.match(unitText, /StartLimitIntervalSec=\d+/);
  assert.match(unitText, /StartLimitBurst=\d+/);
  assert.match(unitText, /RestartSec=5/);
  assert.match(unitText, /MemoryMax=/);
  assert.match(unitText, /ExecStartPre=.*process\.versions\.node/);
});

// ==================== Round 2 P0-R1: 快照还原属主对齐 + 0600 权限 + SQLite 可写性探针 ====================

test("P0-R1: restoreSqliteSnapshotAtomic aligns uid/gid from parent dir, sets 0600 mode, and SessionStore.ping verifies writability", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-redteam-p0r1-"));
  const dataDir = path.join(tmpDir, "shared-data");
  fs.mkdirSync(dataDir, { recursive: true });
  const snapPath = path.join(dataDir, "agent.sqlite.bak");
  const targetDbPath = path.join(dataDir, "agent.sqlite");
  fs.writeFileSync(snapPath, "SQLITE_SNAPSHOT_BYTES", "utf8");
  fs.writeFileSync(`${targetDbPath}-wal`, "stale-wal", "utf8");
  fs.writeFileSync(`${targetDbPath}-shm`, "stale-shm", "utf8");

  try {
    // 1. Spy test: verifies exact statSync(parent) -> chownSync(target, uid, gid) -> chmodSync(target, 0o600) call sequence
    /** @type {Array<{ op: string, args: any[] }>} */
    const calls = [];
    restoreSqliteSnapshotAtomic(snapPath, targetDbPath, {
      statSync: /** @type {any} */ ((p) => {
        calls.push({ op: "statSync", args: [p] });
        return { uid: 1001, gid: 1001 };
      }),
      chownSync: (p, uid, gid) => {
        calls.push({ op: "chownSync", args: [p, uid, gid] });
      },
      chmodSync: (p, mode) => {
        calls.push({ op: "chmodSync", args: [p, mode] });
      },
    });

    assert.equal(fs.readFileSync(targetDbPath, "utf8"), "SQLITE_SNAPSHOT_BYTES");
    assert.equal(fs.existsSync(`${targetDbPath}-wal`), false);
    assert.equal(fs.existsSync(`${targetDbPath}-shm`), false);
    assert.deepEqual(calls, [
      { op: "statSync", args: [dataDir] },
      { op: "chownSync", args: [targetDbPath, 1001, 1001] },
      { op: "chmodSync", args: [targetDbPath, 0o600] },
    ]);

    // 2. Non-root EPERM from chownSync is gracefully ignored while chmodSync(0o600) still runs
    let chmodModeAfterEperm = 0;
    restoreSqliteSnapshotAtomic(snapPath, targetDbPath, {
      statSync: /** @type {any} */ (() => ({ uid: 1001, gid: 1001 })),
      chownSync: () => {
        const e = /** @type {NodeJS.ErrnoException} */ (new Error("EPERM: operation not permitted"));
        e.code = "EPERM";
        throw e;
      },
      chmodSync: (_p, mode) => {
        chmodModeAfterEperm = Number(mode);
      },
    });
    assert.equal(chmodModeAfterEperm, 0o600);

    // 3. Real filesystem invocation (verifies uid/mode on POSIX)
    restoreSqliteSnapshotAtomic(snapPath, targetDbPath);
    if (process.platform !== "win32") {
      const dirSt = fs.statSync(dataDir);
      const dbSt = fs.statSync(targetDbPath);
      assert.equal(dbSt.uid, dirSt.uid);
      assert.equal(dbSt.gid, dirSt.gid);
      assert.equal(dbSt.mode & 0o777, 0o600);
    }

    // 4. SessionStore.ping() includes writability verification
    const realDbPath = path.join(tmpDir, "ping-writable.sqlite");
    const store = new SessionStore(realDbPath);
    try {
      const ping = store.ping();
      assert.equal(ping.ok, true);
      assert.equal(ping.writable, true);
      assert.equal(ping.schemaVersion, SCHEMA_VERSION);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== Round 2 P1-R1: 飞书 Webhook 缺省双密钥默认闭锁（fail-closed） ====================

test("P1-R1: Feishu webhook fails closed (503) when both verificationToken and encryptKey are empty, and .env.example documents FEISHU_ENCRYPT_KEY", async () => {
  const port = await getFreePort();
  let receivedEvents = 0;

  const feishu = new FeishuChannel({
    appId: "app_1",
    appSecret: "sec_1",
    verificationToken: "",
    encryptKey: "",
    connectionMode: "webhook",
    webhookHost: "127.0.0.1",
    webhookPort: port,
    mappedUserId: "user1",
    logger: SILENT_LOGGER,
  });

  await feishu.start(async () => {
    receivedEvents += 1;
  });

  const url = `http://127.0.0.1:${port}/`;
  try {
    // Even a valid-looking event payload MUST be rejected when neither credential is configured
    const resEvent = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        header: { event_id: "ev_fail_closed" },
        event: {
          message: {
            chat_id: "c1",
            message_type: "text",
            content: JSON.stringify({ text: "forged" }),
          },
        },
      }),
    });
    assert.equal(resEvent.status, 503);

    // url_verification challenge MUST also be rejected fail-closed
    const resChallenge = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "url_verification", challenge: "ch_123" }),
    });
    assert.equal(resChallenge.status, 503);
    assert.equal(receivedEvents, 0);
  } finally {
    await feishu.stop();
  }

  const envExample = fs.readFileSync(path.join(REPO_ROOT, ".env.example"), "utf8");
  assert.match(envExample, /^FEISHU_ENCRYPT_KEY=/m);
});

// ==================== Round 2 P1-R2 & P1-R3: 飞书 WS 异常捕获、用户消息前置落库与 event_id 幂等 ====================

test("P1-R2 & P1-R3: Feishu WS callback catches errors without crash, LLM 5xx dead-letter preserves user message, and messages deduplicate by event_id", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  let fakeNow = 1_760_000_000_000;
  let failModel = true;

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      if (failModel) {
        throw new Error("Upstream LLM 502 Bad Gateway");
      }
      return {
        content: "模型恢复后的唯一回复",
        usage: { prompt_tokens: 88 },
      };
    },
  });

  const engine = new ChatEngine({
    staticConfig: STATIC_CFG,
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(STATIC_CFG.ecosystem.memory, { logger: SILENT_LOGGER }),
    llmRouter,
    nowFn: () => fakeNow,
    maxEventAttempts: 2,
    logger: SILENT_LOGGER,
  });

  /** @type {string[]} */
  const feishuErrors = [];
  const feishu = new FeishuChannel({
    appId: "app_ws",
    appSecret: "sec_ws",
    mappedUserId: "user1",
    logger: {
      info() {},
      warn() {},
      error(msg) {
        feishuErrors.push(String(msg));
      },
    },
  });

  feishu._onEvent = async (ev) => {
    await engine.handleInbound(ev);
  };

  try {
    // 1. P1-R3: Feishu handleRawEvent MUST catch _onEvent rejection (LLM 502) and NOT throw unhandled rejection
    const rawPayload = {
      header: { event_id: "ev_ws_502" },
      event: {
        message: {
          message_id: "msg_502",
          chat_id: "oc_ws_1",
          message_type: "text",
          content: JSON.stringify({ text: "模型挂了也别丢我这句话" }),
          create_time: String(fakeNow),
        },
      },
    };
    await assert.doesNotReject(() => feishu.handleRawEvent(rawPayload));
    assert.ok(
      feishuErrors.some((e) => e.includes("Upstream LLM 502")),
      "error must be logged instead of crashing process"
    );

    // Retry after lease timeout (or restart recovery) -> hits maxEventAttempts (2) and becomes dead_letter
    fakeNow += 61_000;
    await assert.doesNotReject(() =>
      feishu.handleRawEvent({
        ...rawPayload,
        event: {
          ...rawPayload.event,
          message: {
            ...rawPayload.event.message,
            create_time: String(fakeNow),
          },
        },
      })
    );
    assert.equal(store.getProcessedEvent("ev_ws_502")?.status, "dead");

    // User's original message MUST still be preserved in messages table exactly ONCE!
    const sess = store.getCurrentSession("user1");
    assert.ok(sess);
    const msgsAfterDead = store.getSessionMessages(sess.session_id);
    const deadUserMsgs = msgsAfterDead.filter((m) => m.event_id === "ev_ws_502" && m.role === "user");
    assert.equal(deadUserMsgs.length, 1, "user message must be persisted before LLM and deduplicated across retries");
    assert.equal(deadUserMsgs[0].content, "模型挂了也别丢我这句话");

    // 2. P1-R2: Crash between message persistence and markEventDone -> replay MUST NOT duplicate user or assistant messages
    failModel = false;
    fakeNow += 5_000;
    const crashEv = {
      eventId: "ev_idem_replay_1",
      channel: /** @type {'feishu'} */ ("feishu"),
      channelChatId: "oc_ws_1",
      userId: "user1",
      text: "发送前断电重放测试",
      timestamp: fakeNow,
    };
    await assert.rejects(
      () =>
        engine.handleInbound(crashEv, {
          send: async () => {
            throw new Error("Simulated crash right before markEventDone");
          },
        }),
      /Simulated crash/
    );
    assert.equal(store.getProcessedEvent("ev_idem_replay_1")?.status, "processing");
    const turnCountAfterFirst = store.getCurrentSession("user1")?.turn_count ?? 0;

    // Replay after lease timeout succeeds
    fakeNow += 61_000;
    const replayed = await engine.handleInbound(
      { ...crashEv, timestamp: fakeNow },
      {
        send: async () => {},
      }
    );
    assert.equal(replayed.status, "handled");
    assert.equal(store.getProcessedEvent("ev_idem_replay_1")?.status, "done");

    const allMsgs = store.getSessionMessages(sess.session_id);
    const replayUsers = allMsgs.filter((m) => m.event_id === "ev_idem_replay_1" && m.role === "user");
    const replayAssistants = allMsgs.filter(
      (m) => m.event_id === "ev_idem_replay_1" && m.role === "assistant"
    );
    assert.equal(replayUsers.length, 1, "user message must not be duplicated on replay");
    assert.equal(replayAssistants.length, 1, "assistant message must not be duplicated on replay");
    assert.equal(
      store.getCurrentSession("user1")?.turn_count,
      turnCountAfterFirst,
      "turn_count must not double-increment on replay"
    );

    // 3. Direct SessionStore.appendMessage idempotency check
    const id1 = store.appendMessage(sess.session_id, "user", "幂等直写测试", fakeNow, {
      eventId: "ev_direct_idem",
    });
    const id2 = store.appendMessage(sess.session_id, "user", "幂等直写测试", fakeNow + 1000, {
      eventId: "ev_direct_idem",
    });
    assert.equal(id1, id2);

    // 4. Verify src/index.mjs registers unhandledRejection & uncaughtException handlers
    const indexSrc = fs.readFileSync(path.join(REPO_ROOT, "src", "index.mjs"), "utf8");
    assert.match(indexSrc, /process\.on\(["']unhandledRejection["']/);
    assert.match(indexSrc, /process\.on\(["']uncaughtException["']/);
  } finally {
    store.close();
  }
});
