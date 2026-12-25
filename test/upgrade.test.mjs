// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  SessionStore,
  SCHEMA_VERSION,
  SchemaVersionError,
  createConsistentBackupFromFile,
} from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import {
  validateRuntimeConfig,
  createRuntimeConfigManager,
} from "../src/core/config-loader.mjs";
import { WebChatChannel, readPackageVersion } from "../src/channels/webchat.mjs";
import {
  runUpgrade,
  runRollback,
  resolveLayoutPaths,
  getCurrentReleasePath,
  probeHealth,
} from "../tools/upgrade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 分配一个当前空闲的 127.0.0.1 临时端口
 * @returns {Promise<number>}
 */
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

/**
 * 终止子进程并等待其彻底退出（兼容 Windows 与 POSIX，避免文件锁残留）
 * @param {import('node:child_process').ChildProcess | null} child
 */
async function stopChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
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

/**
 * 从当前工程复制一份干净的发布包目录到 destDir，并覆盖 package.json 版本号
 * @param {string} destDir
 * @param {string} version
 */
function buildTestPackage(destDir, version) {
  fs.mkdirSync(destDir, { recursive: true });
  const itemsToCopy = ["package.json", "src", "config", "tools"];
  for (const name of itemsToCopy) {
    const src = path.join(REPO_ROOT, name);
    const dst = path.join(destDir, name);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, dst, { recursive: true });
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

const VALID_RUNTIME_CONFIG = {
  models: {
    chat: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local/v1",
      apiKey: "mock-key",
      model: "mock-chat",
      temperature: 0.7,
      stripHistoryThinking: true,
    },
  },
  session: {
    unifiedConversation: true,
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

test("PRAGMA user_version schema gate migrates older DB and refuses to open newer DB", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-schema-gate-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");

  try {
    // 1. Simulate legacy v1 database (without processed_events.payload_json)
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE processed_events (
        event_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'processing',
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `);
    legacyDb.close();

    // Opening with current SessionStore idempotently migrates to SCHEMA_VERSION
    const store = new SessionStore(dbPath);
    assert.equal(store.getSchemaVersion(), SCHEMA_VERSION);
    assert.equal(store.ping().ok, true);
    const peCols = /** @type {Array<{ name: string }>} */ (
      store.db.prepare("PRAGMA table_info(processed_events)").all()
    ).map((r) => r.name);
    assert.ok(peCols.includes("payload_json"), "migrated DB should include payload_json column");
    store.close();

    // 2. Bump DB user_version higher than current code SCHEMA_VERSION (simulates rollback onto newer DB)
    const futureDb = new DatabaseSync(dbPath);
    futureDb.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2};`);
    futureDb.close();

    // Opening MUST throw SchemaVersionError immediately without modifying data
    assert.throws(
      () => new SessionStore(dbPath),
      (err) => {
        assert.ok(err instanceof SchemaVersionError);
        assert.equal(err.code, "SCHEMA_VERSION_MISMATCH");
        assert.equal(err.dbVersion, SCHEMA_VERSION + 2);
        assert.equal(err.codeVersion, SCHEMA_VERSION);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WAL mode VACUUM INTO backup produces self-contained consistent snapshot without file copying", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-wal-bak-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const bakFromInstance = path.join(tmpDir, "backups", "snap-instance.sqlite");
  const bakFromFile = path.join(tmpDir, "backups", "snap-file.sqlite");

  const store = new SessionStore(dbPath);
  try {
    const ping = store.ping();
    assert.equal(ping.ok, true);
    assert.equal(ping.journalMode.toLowerCase(), "wal");

    // Write live WAL transactions without closing store
    const sess = store.createSession("user1", 1_700_000_000_000);
    for (let i = 1; i <= 10; i++) {
      store.appendMessage(sess.session_id, "user", `WAL 第 ${i} 条用户消息`, 1_700_000_000_000 + i);
      store.appendMessage(sess.session_id, "assistant", `WAL 第 ${i} 条助手回复`, 1_700_000_000_100 + i);
    }
    store.addOpenLoop("测试 WAL 快照待办", 1_700_000_001_000, 14);

    // 1. Instance method VACUUM INTO backup while DB is open in WAL mode
    const res1 = store.createConsistentBackup(bakFromInstance);
    assert.ok(fs.existsSync(res1.destPath));
    assert.ok(res1.sizeBytes > 0);
    assert.equal(res1.schemaVersion, SCHEMA_VERSION);
    // Standalone snapshot needs no -wal/-shm sidecar files
    assert.equal(fs.existsSync(`${bakFromInstance}-wal`), false);

    // 2. Standalone helper VACUUM INTO backup from file path while primary writer is still open
    const res2 = createConsistentBackupFromFile(dbPath, bakFromFile);
    assert.ok(fs.existsSync(res2.destPath));
    assert.equal(res2.schemaVersion, SCHEMA_VERSION);

    // Verify both snapshots in isolation contain all 20 messages & 1 open loop
    for (const snapPath of [bakFromInstance, bakFromFile]) {
      const snapStore = new SessionStore(snapPath);
      try {
        const msgs = snapStore.getSessionMessages(sess.session_id);
        assert.equal(msgs.length, 20);
        assert.equal(msgs[19].content, "WAL 第 10 条助手回复");
        const loops = snapStore.listActiveOpenLoops(1_700_000_002_000, 10);
        assert.equal(loops.length, 1);
        assert.equal(loops[0].summary, "测试 WAL 快照待办");
      } finally {
        snapStore.close();
      }
    }
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChatEngine tracks activeTurns/waitForIdle and recovers interrupted processing events on restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-recover-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const store = new SessionStore(dbPath);

  const staticConfig = {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath, runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: false,
        appId: "",
        appSecret: "",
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

  /** @type {() => void} */
  let releaseSlowTurn = () => {};
  let slowTurnStarted = false;

  const slowLlm = new LlmRouter(() => VALID_RUNTIME_CONFIG, {
    mockResponder: async () => {
      slowTurnStarted = true;
      await new Promise((r) => {
        releaseSlowTurn = () => r(undefined);
      });
      return {
        content: "收尾完成了呀。",
        usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
      };
    },
  });

  const silentLogger = { info() {}, warn() {}, error() {} };
  const memClient = new ReadOnlyMemoryClient(staticConfig.ecosystem.memory, {
    logger: silentLogger,
  });

  const engine1 = new ChatEngine({
    staticConfig,
    getRuntimeConfig: () => VALID_RUNTIME_CONFIG,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: memClient,
    llmRouter: slowLlm,
    logger: silentLogger,
  });

  try {
    // 1. activeTurns + waitForIdle
    assert.equal(engine1.activeTurns, 0);
    const turnPromise = engine1.handleInbound({
      eventId: "ev_slow_1",
      channel: "webchat",
      channelChatId: "webchat:default",
      userId: "user1",
      text: "等我一会儿",
      timestamp: Date.now(),
    });

    while (!slowTurnStarted) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(engine1.activeTurns, 1);

    const idleWaitPromise = engine1.waitForIdle(5000);
    releaseSlowTurn();
    const [turnRes, idleRes] = await Promise.all([turnPromise, idleWaitPromise]);
    assert.equal(turnRes.status, "handled");
    assert.equal(idleRes.idle, true);
    assert.equal(idleRes.activeTurns, 0);
    assert.equal(engine1.activeTurns, 0);

    // 2. Simulate power loss mid-turn: event is stuck in processed_events with status='processing'
    const interruptedEvent = {
      eventId: "ev_powerloss_42",
      channel: "feishu",
      channelChatId: "oc_chat_1",
      userId: "user1",
      text: "断电前发的这句话别丢了",
      timestamp: Date.now(),
    };
    const claim = store.claimEvent(
      interruptedEvent.eventId,
      interruptedEvent.channel,
      interruptedEvent.timestamp,
      60_000,
      interruptedEvent
    );
    assert.equal(claim.action, "claimed");
    assert.equal(store.getProcessedEvent("ev_powerloss_42")?.status, "processing");

    // 3. New ChatEngine instance after process restart automatically recovers processing events
    const fastLlm = new LlmRouter(() => VALID_RUNTIME_CONFIG, {
      mockResponder: async () => ({
        content: "放心，没丢，我刚重启完就捞回来了！",
        usage: { prompt_tokens: 180, completion_tokens: 15, total_tokens: 195 },
      }),
    });
    const engine2 = new ChatEngine({
      staticConfig,
      getRuntimeConfig: () => VALID_RUNTIME_CONFIG,
      staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: memClient,
      llmRouter: fastLlm,
      logger: silentLogger,
    });

    /** @type {Array<{ chatId: string, text: string }>} */
    const sentReplies = [];
    const recRes = await engine2.recoverPendingEvents({
      resolveCallbacks: () => ({
        send: async (chatId, action) => {
          sentReplies.push({ chatId, text: action.text || "" });
        },
      }),
    });

    assert.equal(recRes.totalFound, 1);
    assert.equal(recRes.recovered, 1);
    assert.deepEqual(recRes.eventIds, ["ev_powerloss_42"]);
    assert.equal(sentReplies.length, 1);
    assert.equal(sentReplies[0].chatId, "oc_chat_1");
    assert.match(sentReplies[0].text, /捞回来了/);
    assert.equal(store.getProcessedEvent("ev_powerloss_42")?.status, "done");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runtime.json hot-reload rejects corrupted/invalid configs while keeping previous config active, and /api/health reports status", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-cfg-guard-"));
  const runtimeFile = path.join(tmpDir, "runtime.json");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const upgradeStateFile = path.join(tmpDir, "upgrade-state.json");
  const store = new SessionStore(":memory:");

  fs.writeFileSync(runtimeFile, JSON.stringify(VALID_RUNTIME_CONFIG, null, 2), "utf8");
  fs.writeFileSync(
    upgradeStateFile,
    JSON.stringify({
      status: "ok",
      lastAction: "upgrade",
      fromVersion: "0.1.0",
      toVersion: "0.2.0",
      previousRelease: "0.1.0",
      currentRelease: "0.2.0",
      updatedAt: "2026-12-16T00:00:00.000Z",
      error: null,
    }),
    "utf8"
  );

  /** @type {string[]} */
  const errorLogs = [];
  const manager = createRuntimeConfigManager(runtimeFile, {
    strict: false,
    logger: {
      info() {},
      warn() {},
      error(msg) {
        errorLogs.push(String(msg));
      },
    },
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    runtimeConfigManager: manager,
    projectRoot: REPO_ROOT,
    upgradeStateFile,
    logger: { info() {}, warn() {}, error() {} },
  });

  await webchat.start();
  try {
    // 1. Initial config is valid
    assert.equal(manager.get().rollover.hardTurnCap, 100);
    assert.equal(manager.getStatus().ok, true);

    // 2. Corrupt JSON syntax -> reload MUST fail and preserve previous valid config
    fs.writeFileSync(runtimeFile, "{ invalid json !!!", "utf8");
    assert.throws(() => manager.reload());
    assert.equal(manager.get().rollover.hardTurnCap, 100);
    assert.equal(manager.getStatus().ok, false);
    assert.ok(manager.getStatus().lastReloadError);
    assert.ok(errorLogs.length >= 1);

    // 3. Valid JSON with invalid field types -> validateRuntimeConfig & reload MUST reject and preserve previous config
    const badSchema = {
      ...VALID_RUNTIME_CONFIG,
      rollover: { ...VALID_RUNTIME_CONFIG.rollover, hardTurnCap: "one-hundred" },
      depthInjection: { ...VALID_RUNTIME_CONFIG.depthInjection, role: "assistant" },
      audio: { ...VALID_RUNTIME_CONFIG.audio, inboundSttEnabled: "yes" },
    };
    const check = validateRuntimeConfig(badSchema);
    assert.equal(check.ok, false);
    assert.ok(check.errors.some((e) => e.includes("rollover.hardTurnCap")));
    assert.ok(check.errors.some((e) => e.includes("depthInjection.role")));
    assert.ok(check.errors.some((e) => e.includes("audio.inboundSttEnabled")));

    fs.writeFileSync(runtimeFile, JSON.stringify(badSchema), "utf8");
    assert.throws(() => manager.reload(), /Invalid runtime\.json/);
    assert.equal(manager.get().rollover.hardTurnCap, 100);
    assert.equal(manager.getStatus().ok, false);

    // 4. GET /healthz is minimal unauthenticated liveness probe; GET /api/health requires Bearer token
    const base = webchat.getBaseUrl();
    const healthzRes = await fetch(`${base}/healthz`);
    assert.equal(healthzRes.status, 200);
    assert.deepEqual(await healthzRes.json(), { ok: true });

    const unauthHealthRes = await fetch(`${base}/api/health`);
    assert.equal(unauthHealthRes.status, 401);

    const healthRes = await fetch(`${base}/api/health`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(healthRes.status, 200);
    const health = /** @type {any} */ (await healthRes.json());
    assert.equal(health.ok, true);
    assert.equal(health.version, readPackageVersion(REPO_ROOT));
    assert.equal(health.schemaVersion, SCHEMA_VERSION);
    assert.equal(health.sqlite.ok, true);
    assert.equal(health.config.ok, false);
    assert.match(health.config.lastReloadError, /Invalid runtime\.json/);
    assert.equal(health.upgrade.status, "ok");
    assert.equal(health.upgrade.toVersion, "0.2.0");

    // 5. Restore valid updated config -> reload succeeds and /api/health config.ok flips back to true
    const goodUpdate = {
      ...VALID_RUNTIME_CONFIG,
      rollover: { ...VALID_RUNTIME_CONFIG.rollover, hardTurnCap: 120 },
    };
    fs.writeFileSync(runtimeFile, JSON.stringify(goodUpdate), "utf8");
    manager.reload();
    assert.equal(manager.get().rollover.hardTurnCap, 120);
    assert.equal(manager.getStatus().ok, true);

    const health2 = /** @type {any} */ (
      await (
        await fetch(`${base}/api/health`, {
          headers: { Authorization: `Bearer ${webchat.token}` },
        })
      ).json()
    );
    assert.equal(health2.config.ok, true);
    assert.equal(health2.config.lastReloadError, null);

    // 6. Strictly NO HTTP upgrade or rollback endpoints exposed
    const noHttpUpgrade = await fetch(`${base}/api/upgrade`, {
      method: "POST",
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(noHttpUpgrade.status, 404);
    const noHttpRollback = await fetch(`${base}/api/rollback`, {
      method: "POST",
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(noHttpRollback.status, 404);
  } finally {
    manager.close();
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tools/upgrade.mjs performs 4-gate atomic upgrade, auto-rollback on broken release with full stack trace in upgrade.log, and manual --rollback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-upgrade-sim-"));
  const baseDir = path.join(tmpDir, "opt-xiangchu");
  const pkgsDir = path.join(tmpDir, "packages");
  const layout = resolveLayoutPaths(baseDir);

  const port = await getFreePort();
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  const silentLogger = { info() {}, warn() {}, error() {} };

  /** @type {import('node:child_process').ChildProcess | null} */
  let runningChild = null;

  /**
   * 模拟 systemd restart：优雅停掉旧进程，然后从当前激活的 release 目录拉起新进程
   */
  const restartRunningService = async () => {
    await stopChildProcess(runningChild);
    runningChild = null;
    const activeDir = getCurrentReleasePath(layout.currentLink);
    assert.ok(activeDir, "current release pointer must be set before restart");
    const entry = path.join(activeDir, "src", "index.mjs");
    const child = spawn(process.execPath, [entry], {
      cwd: activeDir,
      env: {
        ...process.env,
        WEBCHAT_HOST: "127.0.0.1",
        WEBCHAT_PORT: String(port),
        FEISHU_ENABLED: "false",
        AGENT_DB_PATH: path.join(layout.sharedDataDir, "agent.sqlite"),
        AGENT_AUDIO_DIR: path.join(layout.sharedDataDir, "audio"),
        WEBCHAT_TOKEN_FILE: path.join(layout.sharedDataDir, "webchat.token"),
        RUNTIME_CONFIG_PATH: path.join(layout.sharedConfigDir, "runtime.json"),
        UPGRADE_STATE_FILE: layout.upgradeStatePath,
        PERSONA_CORE_PATH: path.join(layout.sharedConfigDir, "persona-core.sample.md"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    runningChild = child;
  };

  try {
    fs.mkdirSync(layout.sharedConfigDir, { recursive: true });
    fs.mkdirSync(layout.sharedDataDir, { recursive: true });
    fs.writeFileSync(
      layout.sharedEnvPath,
      `WEBCHAT_HOST=127.0.0.1\nWEBCHAT_PORT=${port}\nFEISHU_ENABLED=false\n`,
      "utf8"
    );

    // Seed pre-existing WAL database in shared/data so Stage 2 VACUUM INTO backup is exercised
    const sharedDbPath = path.join(layout.sharedDataDir, "agent.sqlite");
    const seedStore = new SessionStore(sharedDbPath);
    const seedSess = seedStore.createSession("user1", 1_700_100_000_000);
    seedStore.appendMessage(seedSess.session_id, "user", "升级前的珍贵对话记录", 1_700_100_000_001);
    seedStore.close();

    // Build release packages: v0.1.0 (initial), v0.2.0 (healthy upgrade), v0.2.1-syntax-err (Gate 1 fail), v0.3.0-crash (Gate 4 crash -> auto-rollback)
    const pkgV1 = path.join(pkgsDir, "pkg-0.1.0");
    const pkgV2 = path.join(pkgsDir, "pkg-0.2.0");
    const pkgBadSyntax = path.join(pkgsDir, "pkg-0.2.1-syntax-err");
    const pkgBadRuntime = path.join(pkgsDir, "pkg-0.3.0-crash");

    buildTestPackage(pkgV1, "0.1.0");
    buildTestPackage(pkgV2, "0.2.0");
    buildTestPackage(pkgBadSyntax, "0.2.1");
    buildTestPackage(pkgBadRuntime, "0.3.0");

    // Inject broken syntax in pkgBadSyntax so Gate 1 rejects it before touching running process
    fs.writeFileSync(
      path.join(pkgBadSyntax, "src", "core", "broken-syntax.mjs"),
      "// @ts-check\nexport function broken( { return 123;\n",
      "utf8"
    );

    // Inject runtime crash in pkgBadRuntime/src/index.mjs (valid syntax & exports pass Gate 1, crashes on boot -> triggers Gate 4 auto-rollback!)
    fs.writeFileSync(
      path.join(pkgBadRuntime, "src", "index.mjs"),
      `// @ts-check\nconsole.error("Simulated v0.3.0 startup fatal crash");\nthrow new Error("Simulated startup crash in release 0.3.0");\n`,
      "utf8"
    );

    // 1. Initial deployment v0.1.0
    const res1 = await runUpgrade({
      baseDir,
      packagePath: pkgV1,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 8000,
      logger: silentLogger,
    });
    assert.equal(res1.ok, true, `v0.1.0 deploy failed at ${res1.stage}: ${res1.error}`);
    assert.equal(res1.toVersion, "0.1.0");
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.1.0");

    const tokenFilePath = path.join(layout.sharedDataDir, "webchat.token");
    const h1 = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(h1.ok, true);
    assert.equal(h1.body?.version, "0.1.0");
    assert.equal(h1.body?.schemaVersion, SCHEMA_VERSION);

    // 2. Healthy atomic upgrade v0.1.0 -> v0.2.0
    const res2 = await runUpgrade({
      baseDir,
      packagePath: pkgV2,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 8000,
      logger: silentLogger,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.fromVersion, "0.1.0");
    assert.equal(res2.toVersion, "0.2.0");
    assert.ok(res2.backupPath && fs.existsSync(res2.backupPath), "Gate 2 VACUUM INTO backup must exist");
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.2.0");

    // Verify Gate 2 backup contains pre-upgrade conversation data
    const bakCheckStore = new SessionStore(res2.backupPath);
    assert.equal(bakCheckStore.getSessionMessages(seedSess.session_id)[0].content, "升级前的珍贵对话记录");
    bakCheckStore.close();

    const h2 = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(h2.ok, true);
    assert.equal(h2.body?.version, "0.2.0");
    assert.equal(h2.body?.upgrade?.status, "ok");

    // 3. Gate 1 preflight rejects broken syntax package WITHOUT touching running v0.2.0
    const runningPidBeforeGate1 = h2.body?.pid;
    const resBadSyntax = await runUpgrade({
      baseDir,
      packagePath: pkgBadSyntax,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 4000,
      logger: silentLogger,
    });
    assert.equal(resBadSyntax.ok, false);
    assert.equal(resBadSyntax.stage, "preflight");
    assert.equal(fs.existsSync(path.join(layout.releasesDir, "0.2.1")), false, "rejected slot must be cleaned up");
    const hStillV2 = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(hStillV2.ok, true);
    assert.equal(hStillV2.body?.pid, runningPidBeforeGate1, "Gate 1 failure must NOT touch running process");

    // 4. Gate 4 auto-rollback: v0.3.0 crashes on startup -> automatically reverts current -> 0.2.0 and restarts healthy!
    const resCrash = await runUpgrade({
      baseDir,
      packagePath: pkgBadRuntime,
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 2500,
      logger: silentLogger,
    });
    assert.equal(resCrash.ok, false);
    assert.equal(resCrash.stage, "health_check");
    assert.equal(resCrash.rolledBack, true);
    assert.equal(resCrash.status, "rolled_back");
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.2.0");

    const hAfterAutoRb = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(hAfterAutoRb.ok, true);
    assert.equal(hAfterAutoRb.body?.version, "0.2.0");
    assert.equal(hAfterAutoRb.body?.upgrade?.status, "rolled_back");
    assert.equal(hAfterAutoRb.body?.upgrade?.lastAction, "auto_rollback");

    const logContent = fs.readFileSync(layout.upgradeLogPath, "utf8");
    assert.match(logContent, /\[Gate 4 FAILED\]/);
    assert.match(logContent, /\[AUTO-ROLLBACK PASS\]/);
    assert.match(logContent, /Health verification failed/);

    // 5. Rollback-of-rollback error capture: verify rollback exception stack is ALSO written to upgrade.log
    const resDoubleFail = await runUpgrade({
      baseDir,
      packagePath: pkgBadRuntime,
      version: "0.3.5",
      healthUrl,
      restartFn: async ({ action }) => {
        if (action === "upgrade") {
          throw new Error("Simulated restart crash during upgrade");
        }
        throw new Error("Simulated restart crash during rollback");
      },
      healthTimeoutMs: 1000,
      logger: silentLogger,
    });
    assert.equal(resDoubleFail.ok, false);
    assert.equal(resDoubleFail.rolledBack, false);
    assert.equal(resDoubleFail.status, "rollback_failed");
    const logAfterDoubleFail = fs.readFileSync(layout.upgradeLogPath, "utf8");
    assert.match(logAfterDoubleFail, /Simulated restart crash during upgrade/);
    assert.match(logAfterDoubleFail, /\[AUTO-ROLLBACK FAILED\]/);
    assert.match(logAfterDoubleFail, /Simulated restart crash during rollback/);

    // Ensure current is back on 0.2.0 before manual --rollback test
    const rbBackToV2 = await runRollback({
      baseDir,
      targetSlot: "0.2.0",
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 8000,
      logger: silentLogger,
    });
    assert.equal(rbBackToV2.ok, true);

    // 6. Manual --rollback to v0.1.0
    const resManualRb = await runRollback({
      baseDir,
      targetSlot: "0.1.0",
      healthUrl,
      restartFn: restartRunningService,
      healthTimeoutMs: 8000,
      logger: silentLogger,
    });
    assert.equal(resManualRb.ok, true);
    assert.equal(resManualRb.toVersion, "0.1.0");
    assert.equal(path.basename(getCurrentReleasePath(layout.currentLink) || ""), "0.1.0");

    const hAfterManualRb = await probeHealth(healthUrl, 2000, { tokenFilePath });
    assert.equal(hAfterManualRb.ok, true);
    assert.equal(hAfterManualRb.body?.version, "0.1.0");
    assert.equal(hAfterManualRb.body?.upgrade?.lastAction, "manual_rollback");
  } finally {
    await stopChildProcess(runningChild);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
