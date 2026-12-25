// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { deriveSystemctlStopCommand } from "../tools/upgrade.mjs";
import {
  packRelease,
  collectWhitelistedFiles,
  detectForbiddenReleaseEntry,
  computeFileSha256,
  listArchiveEntries,
} from "../tools/pack-release.mjs";
import { runDoctor, formatDoctorReport } from "../tools/doctor.mjs";
import { runApproveCli } from "../tools/approve-memories.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import {
  FeishuChannel,
  verifyFeishuWebhookSignature,
  isFeishuWebhookTimestampFresh,
} from "../src/channels/feishu.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const SILENT_LOGGER = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * 获取本机空闲 TCP 端口
 * @returns {Promise<number>}
 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = /** @type {import('node:net').AddressInfo} */ (srv.address());
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

// ==================== P2-1: systemctl restart 正则兼容 sudo 前缀 ====================

test("P2-1: deriveSystemctlStopCommand supports optional sudo prefixes and rejects non-systemctl commands", () => {
  assert.equal(
    deriveSystemctlStopCommand("systemctl restart xiangchu-agent"),
    "systemctl stop xiangchu-agent"
  );
  assert.equal(
    deriveSystemctlStopCommand("sudo systemctl restart xiangchu-agent"),
    "sudo systemctl stop xiangchu-agent"
  );
  assert.equal(
    deriveSystemctlStopCommand("  sudo -n systemctl restart xiangchu-agent.service  "),
    "sudo -n systemctl stop xiangchu-agent.service"
  );
  assert.equal(deriveSystemctlStopCommand("pm2 restart xiangchu-agent"), null);
  assert.equal(deriveSystemctlStopCommand("true"), null);
  assert.equal(deriveSystemctlStopCommand(""), null);
});

// ==================== P2-2: WebChat 广播队列容量上限与 TTL 清理 ====================

test("P2-2: WebChat broadcast queue enforces max capacity and TTL auto-cleanup", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-p2-webchat-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(dbPath);
  let now = 1_700_000_000_000;

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: /** @type {any} */ ({ getRuntimeConfig: () => ({ session: { unifiedConversation: true } }) }),
    broadcastQueueMaxLength: 5,
    broadcastQueueTtlMs: 10_000,
    nowFn: () => now,
    logger: SILENT_LOGGER,
  });

  try {
    // 1. Push 12 broadcast messages -> capped at latest 5
    for (let i = 1; i <= 12; i += 1) {
      now += 100;
      await webchat.send("webchat:broadcast", { type: "text", text: `msg-${i}` });
    }
    const afterCap = webchat._pendingReplies.get("webchat:broadcast") ?? [];
    assert.equal(afterCap.length, 5);
    assert.deepEqual(
      afterCap.map((a) => a.text),
      ["msg-8", "msg-9", "msg-10", "msg-11", "msg-12"]
    );

    // 2. Advance clock past TTL -> prune removes all expired items
    now += 15_000;
    const remaining = webchat.pruneBroadcastQueue(now);
    assert.equal(remaining, 0);
    assert.equal(webchat._pendingReplies.has("webchat:broadcast"), false);

    // 3. New broadcast after TTL only retains fresh item
    await webchat.send("webchat:broadcast", { type: "text", text: "fresh-msg" });
    const afterFresh = webchat._pendingReplies.get("webchat:broadcast") ?? [];
    assert.equal(afterFresh.length, 1);
    assert.equal(afterFresh[0].text, "fresh-msg");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== P2-3: 飞书 Webhook 签名时间戳新鲜度窗口 ====================

test("P2-3: Feishu webhook signature rejects stale/future timestamps outside 300s window", async () => {
  const encryptKey = "enc_key_freshness_test";
  const nonce = "nonce_abc";
  const rawBody = JSON.stringify({
    header: { event_id: "ev_fresh_1" },
    event: { message: { chat_id: "c_1", message_type: "text", content: JSON.stringify({ text: "hi" }) } },
  });
  const baseNowSec = 1_750_000_000;
  const baseNowMs = baseNowSec * 1000;

  const signForTs = (/** @type {number} */ tsSec) =>
    crypto
      .createHash("sha256")
      .update(`${tsSec}${nonce}${encryptKey}${rawBody}`, "utf8")
      .digest("hex");

  // Pure function checks
  assert.equal(isFeishuWebhookTimestampFresh(String(baseNowSec), { nowMs: baseNowMs }), true);
  assert.equal(isFeishuWebhookTimestampFresh(String(baseNowSec - 300), { nowMs: baseNowMs }), true);
  assert.equal(isFeishuWebhookTimestampFresh(String(baseNowSec - 301), { nowMs: baseNowMs }), false);
  assert.equal(isFeishuWebhookTimestampFresh(String(baseNowSec + 301), { nowMs: baseNowMs }), false);
  assert.equal(isFeishuWebhookTimestampFresh("not-a-timestamp", { nowMs: baseNowMs }), false);

  assert.equal(
    verifyFeishuWebhookSignature({
      timestamp: String(baseNowSec - 301),
      nonce,
      encryptKey,
      rawBody,
      signature: signForTs(baseNowSec - 301),
      nowMs: baseNowMs,
    }),
    false
  );
  assert.equal(
    verifyFeishuWebhookSignature({
      timestamp: String(baseNowSec - 60),
      nonce,
      encryptKey,
      rawBody,
      signature: signForTs(baseNowSec - 60),
      nowMs: baseNowMs,
    }),
    true
  );

  // Live HTTP webhook check with injected nowFn
  const port = await getFreePort();
  let received = 0;
  const feishu = new FeishuChannel({
    appId: "app_1",
    appSecret: "sec_1",
    encryptKey,
    connectionMode: "webhook",
    webhookHost: "127.0.0.1",
    webhookPort: port,
    mappedUserId: "user1",
    nowFn: () => baseNowMs,
    logger: SILENT_LOGGER,
  });
  await feishu.start(async () => {
    received += 1;
  });

  try {
    const url = `http://127.0.0.1:${port}/`;

    // Stale replay (305s old) -> 403
    const staleTs = baseNowSec - 305;
    const resStale = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lark-request-timestamp": String(staleTs),
        "x-lark-request-nonce": nonce,
        "x-lark-signature": signForTs(staleTs),
      },
      body: rawBody,
    });
    assert.equal(resStale.status, 403);

    // Future replay (305s ahead) -> 403
    const futureTs = baseNowSec + 305;
    const resFuture = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lark-request-timestamp": String(futureTs),
        "x-lark-request-nonce": nonce,
        "x-lark-signature": signForTs(futureTs),
      },
      body: rawBody,
    });
    assert.equal(resFuture.status, 403);

    // Fresh request (within window) -> 200
    const freshTs = baseNowSec - 10;
    const resFresh = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-lark-request-timestamp": String(freshTs),
        "x-lark-request-nonce": nonce,
        "x-lark-signature": signForTs(freshTs),
      },
      body: rawBody,
    });
    assert.equal(resFresh.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(received, 1);
  } finally {
    await feishu.stop();
  }
});

// ==================== P2-4: unifiedConversation=false 且飞书为主通道时唤醒键对齐 ====================

test("P2-4: WakeLoop and ChatEngine align on feishu:<userId> when unifiedConversation=false and primaryChannel=feishu", async () => {
  const store = new SessionStore(":memory:");
  const runtime = /** @type {any} */ ({
    models: {
      chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1", apiKey: "k", model: "m" },
    },
    session: {
      unifiedConversation: false,
      primaryChannel: "feishu",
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
      maxOpenLoops: 3,
      openLoopTtlDays: 14,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "fallback",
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
    },
  });

  const now = new Date(2026, 11, 16, 14, 0, 0).getTime();
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter: /** @type {any} */ ({}),
    getRuntimeConfig: () => runtime,
    userId: "user1",
    // Even if constructor fallback was default "webchat", runtime.session.primaryChannel="feishu" takes precedence
    nowFn: () => now,
    logger: SILENT_LOGGER,
  });

  const staticConfig = /** @type {any} */ ({
    agentId: "assistant",
    userId: "user1",
    channels: {
      feishu: { enabled: true, eventDedupTtlHours: 24 },
      webchat: { enabled: false },
    },
  });

  const engine = new ChatEngine({
    staticConfig,
    getRuntimeConfig: () => runtime,
    staticPrefixMessages: [{ role: "system", content: "sys" }],
    store,
    rollover: new RolloverCoordinator({ store }),
    memoryClient: /** @type {any} */ ({ recall: async () => ({ ok: true, items: [] }) }),
    llmRouter: /** @type {any} */ ({}),
    wakeLoop,
    nowFn: () => now,
    logger: SILENT_LOGGER,
  });

  const feishuKey = engine.resolveSessionUserId(
    /** @type {any} */ ({ channel: "feishu", userId: "user1" }),
    runtime
  );
  assert.equal(feishuKey, "feishu:user1");
  assert.equal(wakeLoop.resolveSessionUserId(), "feishu:user1");
  assert.equal(engine.resolvePrimarySessionUserId(runtime), "feishu:user1");

  // Feishu user message writes wake state on feishu:user1; WakeLoop reads the exact same key
  wakeLoop.onUserMessage(feishuKey, now, { userText: "在忙吗" });
  const loaded = wakeLoop._loadState(now);
  assert.equal(loaded.user_id, "feishu:user1");
  assert.equal(loaded.last_msg_at, now);
  assert.equal(store.getWakeState("webchat:user1"), null);

  store.close();
});

// ==================== P2-5: uncaughtException 优雅退出 + SessionStore.ping() 写锁探测缓存 ====================

test("P2-5: SessionStore.ping caches write-lock probe within TTL and index.mjs exits gracefully on uncaughtException", () => {
  const store = new SessionStore(":memory:");
  try {
    const t0 = 1_700_000_000_000;
    const p1 = store.ping({ nowMs: t0, writeProbeCacheMs: 2000 });
    assert.equal(p1.ok, true);
    assert.equal(p1.writable, true);
    assert.equal(p1.cachedWriteProbe, false);

    // Within 2000ms cache window -> uses cached write probe without re-acquiring BEGIN IMMEDIATE
    const p2 = store.ping({ nowMs: t0 + 500, writeProbeCacheMs: 2000 });
    assert.equal(p2.ok, true);
    assert.equal(p2.writable, true);
    assert.equal(p2.cachedWriteProbe, true);

    // After 2000ms window expires -> re-probes write lock
    const p3 = store.ping({ nowMs: t0 + 2500, writeProbeCacheMs: 2000 });
    assert.equal(p3.ok, true);
    assert.equal(p3.writable, true);
    assert.equal(p3.cachedWriteProbe, false);

    // forceWriteProbe bypasses cache
    const p4 = store.ping({ nowMs: t0 + 2600, writeProbeCacheMs: 2000, forceWriteProbe: true });
    assert.equal(p4.ok, true);
    assert.equal(p4.writable, true);
    assert.equal(p4.cachedWriteProbe, false);
  } finally {
    store.close();
  }

  // Verify index.mjs uncaughtException handler logs fatal JSON and triggers graceful shutdown + process.exit(1)
  const indexSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src", "index.mjs"), "utf8");
  assert.match(indexSrc, /process\.on\("uncaughtException"/);
  assert.match(indexSrc, /level:\s*"fatal"/);
  assert.match(indexSrc, /activeShutdown\("uncaughtException",\s*1\)/);
  assert.match(indexSrc, /process\.exit\(1\)/);
});

// ==================== pack-release.mjs: 纯净白名单打包与零隐私泄露验证 ====================

test("tools/pack-release.mjs produces clean tar.gz + sha256 with zero private/env/data/test files", () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "xc-pack-test-"));
  try {
    // Unit-check forbidden detector
    assert.ok(detectForbiddenReleaseEntry(".env"));
    assert.equal(detectForbiddenReleaseEntry(".env.example"), null);
    assert.ok(detectForbiddenReleaseEntry("config/runtime.json"));
    assert.equal(detectForbiddenReleaseEntry("config/runtime.json.example"), null);
    assert.ok(detectForbiddenReleaseEntry("config/persona-core.md"));
    assert.ok(detectForbiddenReleaseEntry("config/stickers/stickers.json"));
    assert.ok(detectForbiddenReleaseEntry("data/agent.sqlite"));
    assert.ok(detectForbiddenReleaseEntry("test/webchat.test.mjs"));
    assert.ok(detectForbiddenReleaseEntry("node_modules/pkg/index.js"));
    assert.ok(detectForbiddenReleaseEntry(".git/config"));

    const res = packRelease({
      projectRoot: PROJECT_ROOT,
      outDir: tmpOut,
      skipChecks: true,
      logger: SILENT_LOGGER,
    });

    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(res.archivePath));
    assert.ok(fs.existsSync(res.sha256Path));
    assert.equal(computeFileSha256(res.archivePath), res.sha256);

    const shaLine = fs.readFileSync(res.sha256Path, "utf8").trim();
    assert.equal(shaLine, `${res.sha256}  ${res.archiveName}`);

    // Inspect actual tar.gz contents via cross-platform `tar -tzf` (cwd + relative filename)
    const entries = listArchiveEntries(res.archivePath);

    const prefix = `xiangchu-agent-v${res.version}/`;
    const relEntries = entries.map((e) => (e.startsWith(prefix) ? e.slice(prefix.length) : e));

    // Must include essential runtime files
    assert.ok(relEntries.includes("package.json"));
    assert.ok(relEntries.includes("src/index.mjs"));
    assert.ok(relEntries.includes("tools/upgrade.mjs"));
    assert.ok(relEntries.includes("tools/doctor.mjs"));
    assert.ok(relEntries.includes("tools/pack-release.mjs"));
    assert.ok(relEntries.includes("config/agent.config.mjs"));
    assert.ok(relEntries.includes("config/runtime.json.example"));
    assert.ok(relEntries.includes("README.md"));
    assert.ok(relEntries.includes(".env.example"));

    // Must NEVER include any secret, runtime data, stickers, tests, or git files
    for (const rel of relEntries) {
      assert.equal(
        detectForbiddenReleaseEntry(rel),
        null,
        `Forbidden entry leaked into release archive: ${rel}`
      );
    }
    assert.equal(relEntries.includes(".env"), false);
    assert.equal(relEntries.includes("config/runtime.json"), false);
    assert.equal(relEntries.includes("config/persona-core.md"), false);
    assert.equal(relEntries.some((e) => e.startsWith("config/stickers/")), false);
    assert.equal(relEntries.some((e) => e.startsWith("data/")), false);
    assert.equal(relEntries.some((e) => e.startsWith("test/")), false);
    assert.equal(relEntries.some((e) => e.includes(".sqlite")), false);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

// ==================== doctor.mjs: 环境体检脚本（PASS / WARN / FAIL） ====================

test("tools/doctor.mjs reports PASS/WARN/FAIL accurately and formats human/JSON output", async () => {
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "xc-doctor-test-"));
  try {
    fs.mkdirSync(path.join(tmpProj, "config"), { recursive: true });
    fs.mkdirSync(path.join(tmpProj, "data"), { recursive: true });
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "runtime.json.example"),
      path.join(tmpProj, "config", "runtime.json")
    );

    // 1. Healthy config + credentials + mocked reachable optional services -> READY (0 FAIL)
    const healthyReport = await runDoctor({
      projectRoot: tmpProj,
      env: {
        CHAT_API_BASE: "https://api.example.com/v1",
        CHAT_API_KEY: "sk-test-123",
        CHAT_MODEL: "gpt-4o-mini",
        FISH_API_KEY: "fish-key-123",
        FEISHU_ENABLED: "false",
      },
      probeNetFn: async () => ({ reachable: true }),
      probeHttpFn: async () => ({ reachable: true, status: 200, body: "{}" }),
    });
    assert.equal(healthyReport.ok, true);
    assert.equal(healthyReport.summary.fail, 0);
    const rendered = formatDoctorReport(healthyReport);
    assert.match(rendered, /\[PASS\] Node\.js Version/);
    assert.match(rendered, /\[PASS\] Native node:sqlite/);
    assert.match(rendered, /-> READY/);

    // 2. Feishu webhook mode without verificationToken/encryptKey -> FAIL (BLOCKED)
    const blockedReport = await runDoctor({
      projectRoot: tmpProj,
      env: {
        CHAT_API_BASE: "https://api.example.com/v1",
        CHAT_API_KEY: "sk-test-123",
        CHAT_MODEL: "gpt-4o-mini",
        FEISHU_ENABLED: "true",
        FEISHU_APP_ID: "cli_123",
        FEISHU_APP_SECRET: "sec_123",
        FEISHU_CONNECTION_MODE: "webhook",
      },
      probeNetFn: async () => ({ reachable: false, error: "ECONNREFUSED" }),
      probeHttpFn: async () => ({ reachable: false, error: "ECONNREFUSED" }),
    });
    assert.equal(blockedReport.ok, false);
    assert.ok(blockedReport.summary.fail >= 1);
    const feishuCheck = blockedReport.checks.find((c) => c.id === "credentials.feishu");
    assert.equal(feishuCheck?.status, "FAIL");
    assert.match(formatDoctorReport(blockedReport), /-> BLOCKED/);
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

// ==================== approve-memories.mjs: 离线签批导出 JSON + --list --json + --reject ====================

test("tools/approve-memories.mjs supports --list --json, offline --approve --export-json, and --reject", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-approve-export-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const exportPath = path.join(tmpDir, "approved-export.json");

  const store = new SessionStore(dbPath);
  store.addMemoryCandidate({
    id: "cand_exp_1",
    kind: "preference",
    dedupKey: "tea_oolong",
    summary: "晚上喜欢喝无糖乌龙茶",
    sourceQuote: "晚上我一般喝无糖乌龙茶。",
    reason: "长期饮品习惯",
    createdAt: 1_750_000_000_000,
  });
  store.addMemoryCandidate({
    id: "cand_exp_2",
    kind: "fact",
    dedupKey: "one_off_noise",
    summary: "今天快递晚到了半小时",
    sourceQuote: "快递晚到了半小时。",
    reason: "一次性琐事",
    createdAt: 1_750_000_010_000,
  });
  store.close();

  try {
    // 1. --list --json
    /** @type {string[]} */
    const jsonLines = [];
    const listCode = await runApproveCli(["--db", dbPath, "--list", "--json"], {
      writeOut: (l) => jsonLines.push(l),
      writeErr: () => {},
    });
    assert.equal(listCode, 0);
    const listed = JSON.parse(jsonLines.join("\n"));
    assert.equal(listed.length, 2);

    // 2. --approve --export-json (offline, no socket/admin token needed)
    const approveCode = await runApproveCli(
      ["--db", dbPath, "--approve", "cand_exp_1", "--export-json", exportPath, "--evidence-kind", "heard"],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(approveCode, 0);
    assert.ok(fs.existsSync(exportPath));
    const exported = JSON.parse(fs.readFileSync(exportPath, "utf8"));
    assert.equal(Array.isArray(exported), true);
    assert.equal(exported.length, 1);
    assert.equal(exported[0].id, "cand_exp_1");
    assert.equal(exported[0].dedup_key, "preference:tea oolong");
    assert.equal(exported[0].summary, "晚上喜欢喝无糖乌龙茶");
    assert.equal(exported[0].owner, "owner-1");

    // 3. --reject
    const rejectCode = await runApproveCli(
      ["--db", dbPath, "--reject", "cand_exp_2"],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(rejectCode, 0);

    const verifyStore = new SessionStore(dbPath);
    assert.equal(verifyStore.getMemoryCandidate("cand_exp_1")?.status, "approved");
    assert.equal(verifyStore.getMemoryCandidate("cand_exp_2")?.status, "rejected");
    verifyStore.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
