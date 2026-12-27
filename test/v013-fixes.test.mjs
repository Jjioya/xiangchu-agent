// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import {
  createDefaultRuntimeConfig,
  loadRuntimeConfig,
} from "../src/core/config-loader.mjs";
import {
  isFixedUtcPlus8TimeZone,
  getDatePartsInTimeZone,
  getWallClockCandidatesUtcMs,
  wallClockToUtcMs,
  computeNextWallClockInTimeZone,
} from "../src/core/clock.mjs";
import { formatMemoryOverviewHint } from "../src/core/prompt-slot.mjs";
import {
  WakeLoopWorker,
  parseWakeJson,
} from "../src/worker/wake-loop.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * @param {Record<string, unknown>} [wakeOverrides]
 */
function makeRuntimeConfig(wakeOverrides = {}) {
  const base = createDefaultRuntimeConfig();
  return /** @type {any} */ ({
    ...base,
    models: {
      ...base.models,
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "test-chat",
        temperature: 0.7,
        stripHistoryThinking: true,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "test-worker",
        temperature: 0.3,
      },
    },
    wakeLoop: {
      ...base.wakeLoop,
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      maxProactivePerDay: 3,
      dailyProactiveCap: 3,
      quietStartHour: 0,
      quietEndHour: 8,
      quietWakeMinute: 0,
      timezone: "Asia/Shanghai",
      ...wakeOverrides,
    },
  });
}

function makeMemoryLogger() {
  /** @type {string[]} */
  const infos = [];
  /** @type {string[]} */
  const warns = [];
  /** @type {string[]} */
  const errors = [];
  return {
    infos,
    warns,
    errors,
    log: (m) => infos.push(String(m)),
    info: (m) => infos.push(String(m)),
    warn: (m) => warns.push(String(m)),
    error: (m) => errors.push(String(m)),
  };
}

test("v0.1.3 (1): clock Asia/Urumqi IANA UTC+6 + DST spring-forward gap & fall-back overlap", () => {
  // 1a. Asia/Urumqi must NOT use fixed UTC+8 fast path; follows IANA UTC+6
  assert.equal(isFixedUtcPlus8TimeZone("Asia/Urumqi"), false);
  assert.equal(isFixedUtcPlus8TimeZone("Asia/Shanghai"), true);

  const utcNoon = Date.parse("2026-06-15T12:00:00Z");
  const urumqiParts = getDatePartsInTimeZone(utcNoon, "Asia/Urumqi");
  const shanghaiParts = getDatePartsInTimeZone(utcNoon, "Asia/Shanghai");
  assert.equal(urumqiParts?.hour, 18);
  assert.equal(shanghaiParts?.hour, 20);
  assert.equal(
    wallClockToUtcMs(2026, 6, 15, 18, 0, 0, "Asia/Urumqi"),
    Date.parse("2026-06-15T12:00:00Z")
  );

  // 1b. DST spring-forward gap: America/New_York 2026-03-08 skips 02:00..02:59 -> 03:00 EDT (UTC-4)
  const springGapUtc = wallClockToUtcMs(2026, 3, 8, 2, 30, 0, "America/New_York");
  assert.equal(springGapUtc, Date.parse("2026-03-08T07:00:00Z"));
  const springParts = getDatePartsInTimeZone(springGapUtc, "America/New_York");
  assert.equal(springParts?.hour, 3);
  assert.equal(springParts?.minute, 0);

  const beforeSpringGap = Date.parse("2026-03-08T06:30:00Z"); // 01:30 EST
  assert.equal(
    computeNextWallClockInTimeZone(beforeSpringGap, 2, 30, "America/New_York"),
    Date.parse("2026-03-08T07:00:00Z")
  );
  // At 03:00 EDT (07:00Z), next 02:30 must advance to next day 2026-03-09 02:30 EDT (06:30Z)
  assert.equal(
    computeNextWallClockInTimeZone(Date.parse("2026-03-08T07:00:00Z"), 2, 30, "America/New_York"),
    Date.parse("2026-03-09T06:30:00Z")
  );

  // 1c. DST fall-back overlap: America/New_York 2026-11-01 01:30 occurs twice (EDT 05:30Z and EST 06:30Z)
  const fallCandidates = getWallClockCandidatesUtcMs(2026, 11, 1, 1, 30, 0, "America/New_York");
  assert.deepEqual(fallCandidates, [
    Date.parse("2026-11-01T05:30:00Z"),
    Date.parse("2026-11-01T06:30:00Z"),
  ]);
  // From 01:15 EDT (05:15Z) -> first 01:30 (05:30Z)
  assert.equal(
    computeNextWallClockInTimeZone(Date.parse("2026-11-01T05:15:00Z"), 1, 30, "America/New_York"),
    Date.parse("2026-11-01T05:30:00Z")
  );
  // From first 01:30 EDT (05:30Z) -> second 01:30 EST (06:30Z)
  assert.equal(
    computeNextWallClockInTimeZone(Date.parse("2026-11-01T05:30:00Z"), 1, 30, "America/New_York"),
    Date.parse("2026-11-01T06:30:00Z")
  );
  // From second 01:30 EST (06:30Z) -> next day 2026-11-02 01:30 EST (06:30Z + 24h)
  assert.equal(
    computeNextWallClockInTimeZone(Date.parse("2026-11-01T06:30:00Z"), 1, 30, "America/New_York"),
    Date.parse("2026-11-02T06:30:00Z")
  );
});

test("v0.1.3 (2): config-loader unset ${VAR} timezone fallback + formatMemoryOverviewHint explicit timezone", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v013-cfg-"));
  try {
    const cfgPath = path.join(tmpDir, "runtime.json");

    // 2a. Unset ${WAKE_TIMEZONE} smoothly falls back to Asia/Shanghai
    const base = makeRuntimeConfig({ timezone: "${WAKE_TIMEZONE}" });
    fs.writeFileSync(cfgPath, JSON.stringify(base, null, 2), "utf8");
    const loadedFallback = loadRuntimeConfig(cfgPath, { env: {} });
    assert.equal(loadedFallback.config.wakeLoop?.timezone, "Asia/Shanghai");

    // 2b. Set ${WAKE_TIMEZONE} resolves properly
    const loadedSet = loadRuntimeConfig(cfgPath, {
      env: { WAKE_TIMEZONE: "America/New_York" },
    });
    assert.equal(loadedSet.config.wakeLoop?.timezone, "America/New_York");

    // 2c. Literal empty string "" still throws validation error
    const emptyTz = makeRuntimeConfig({ timezone: "" });
    fs.writeFileSync(cfgPath, JSON.stringify(emptyTz, null, 2), "utf8");
    assert.throws(() => loadRuntimeConfig(cfgPath, { env: {} }), /wakeLoop\.timezone/);

    // 2d. Invalid IANA timezone still throws validation error
    const badTz = makeRuntimeConfig({ timezone: "Mars/Olympus" });
    fs.writeFileSync(cfgPath, JSON.stringify(badTz, null, 2), "utf8");
    assert.throws(() => loadRuntimeConfig(cfgPath, { env: {} }), /wakeLoop\.timezone/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2e. formatMemoryOverviewHint numeric timestamps use explicit timezone (zero drift under TZ=UTC)
  const boundaryMs = Date.parse("2026-12-26T16:30:00Z"); // 12-27 00:30 in Asia/Shanghai, 12-26 11:30 in America/New_York
  assert.equal(
    formatMemoryOverviewHint({ ok: true, total: 5, updatedAt: boundaryMs }, "Asia/Shanghai"),
    "共 5 条（12-27 有更新）"
  );
  assert.equal(
    formatMemoryOverviewHint({ ok: true, total: 5, updatedAt: Math.floor(boundaryMs / 1000) }, "America/New_York"),
    "共 5 条（12-26 有更新）"
  );
});

test("v0.1.3 (3): parseWakeJson hardening + tool-round forced-closure format retry", async () => {
  // 3a. parseWakeJson unit cases
  assert.deepEqual(parseWakeJson("[SILENT]"), { action: "SILENT" });
  assert.deepEqual(parseWakeJson("```\n[SILENT]\n```"), { action: "SILENT" });
  assert.equal(parseWakeJson('[{"action":"SILENT"}]'), null);
  assert.equal(parseWakeJson('```json\n[{"action":"SILENT"}]\n```'), null);

  // Reverse balanced extraction picks the final JSON object even when earlier prose has {...}
  const mixed =
    '先看个结构 {"ignored":true}，再收口：{"action":"SPEAK","activity":"整理书桌","next_wake_minutes":60,"message":"早安"}';
  assert.deepEqual(parseWakeJson(mixed), {
    action: "SPEAK",
    activity: "整理书桌",
    next_wake_minutes: 60,
    message: "早安",
  });

  // Bare newline inside string value is tolerated
  const bareNewline =
    '{"action":"LEAVE_NOTE","activity":"窗边喝茶","next_wake_minutes":90,"note":"第一行\n第二行"}';
  const parsedNl = parseWakeJson(bareNewline);
  assert.equal(parsedNl?.action, "LEAVE_NOTE");
  assert.equal(parsedNl?.note, "第一行\n第二行");

  // 3b. Forced-closure format retry after maxToolRounds=1
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({ maxToolRounds: 1 });
  let callIndex = 0;
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "list_memories",
                arguments: JSON.stringify({ limit: 5 }),
              },
            },
          ],
        };
      }
      if (callIndex === 2) {
        // Forced closure returns non-JSON prose -> triggers 1 format-correction retry
        return { content: "我刚翻了翻记事本，先安静待着吧。" };
      }
      return {
        content: JSON.stringify({
          action: "SILENT",
          activity: "翻完记事本发呆",
          next_wake_minutes: 60,
        }),
      };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-retry",
    logger: makeMemoryLogger(),
    memoryClient: /** @type {any} */ ({
      listMemories: async () => ({ ok: true, configured: true, total: 0, items: [] }),
    }),
  });

  try {
    const now = Date.parse("2026-12-26T10:00:00+08:00");
    const res = await worker.tick(now);
    assert.equal(callIndex, 3);
    assert.equal(res.decision, "SILENT");
    assert.equal(res.activity, "翻完记事本发呆");
  } finally {
    store.close();
  }
});

test("v0.1.3 (4): corrupted wake-ledger backup (.corrupt) + preserve in-memory ledger", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v013-ledger-"));
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  const logger = makeMemoryLogger();
  const cfg = makeRuntimeConfig();
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({ content: '{"action":"SILENT","activity":"发呆","next_wake_minutes":60}' }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-ledger",
    ledgerPath,
    logger,
  });

  try {
    const t0 = Date.parse("2026-12-26T10:00:00+08:00");
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 30, priority: "important", note: "别忘了喝水" },
      { now: t0 }
    );
    assert.equal(worker.getWakeStatus(t0).customWake?.note, "别忘了喝水");

    // Corrupt the file on disk with a newer mtime
    fs.writeFileSync(ledgerPath, "{ broken json !!!", "utf8");
    const futureTime = new Date(Date.now() + 5000);
    fs.utimesSync(ledgerPath, futureTime, futureTime);

    // Refresh should warn, back up to .corrupt, and preserve in-memory customWake
    const status = worker.getWakeStatus(t0 + MINUTE_MS);
    assert.equal(status.customWake?.note, "别忘了喝水");
    assert.equal(fs.existsSync(`${ledgerPath}.corrupt`), true);
    assert.equal(
      logger.warns.some((w) => w.includes("LEDGER_LOAD_CORRUPT")),
      true
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.1.3 (5): normal self-schedule respects dailyCap + SKIP_DAILY_CAP nextWakeAt anchors to midnight + unread lock waits for due gate", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({
    dailyProactiveCap: 2,
    maxProactivePerDay: 2,
    importantBypassLimits: true,
    timezone: "Asia/Shanghai",
  });
  const spoken = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SPEAK",
        activity: "看窗外",
        next_wake_minutes: 60,
        message: "提醒一下。",
      }),
    }),
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-cap-normal",
    logger: makeMemoryLogger(),
    onProactiveSpeak: async (act) => {
      spoken.push(act.text);
      return true;
    },
  });

  try {
    const t0 = Date.parse("2026-12-26T11:00:00+08:00");
    const expectedMidnight = Date.parse("2026-12-27T00:00:00+08:00");
    store.upsertWakeState({
      user_id: "u-cap-normal",
      activity: "看书",
      last_wake_at: t0 - HOUR_MS,
      next_wake_at: t0 + HOUR_MS,
      last_msg_at: t0 - HOUR_MS,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-26",
      proactive_count_today: 2,
      last_proactive_unread: true,
      updated_at: t0 - HOUR_MS,
    });

    // Unread lock does not fire before next_wake_at
    const beforeDue = await worker.tick(t0);
    assert.equal(beforeDue.decision, "SKIP_NOT_DUE");

    // Normal self-schedule is blocked when proactive_count_today >= dailyCap even with importantBypassLimits: true
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 10, priority: "normal", note: "普通提醒" },
      { now: t0 }
    );
    const normalRes = await worker.tick(t0 + 10 * MINUTE_MS);
    assert.equal(normalRes.decision, "SKIP_DAILY_CAP");
    assert.equal(normalRes.nextWakeAt, expectedMidnight);
    assert.equal(spoken.length, 0);

    // Important self-schedule still bypasses dailyCap
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 10, priority: "important", note: "重要提醒" },
      { now: t0 + 15 * MINUTE_MS }
    );
    const impRes = await worker.tick(t0 + 25 * MINUTE_MS);
    assert.equal(impRes.decision, "SPEAK");
    assert.equal(spoken.length, 1);
  } finally {
    store.close();
  }
});

test("v0.1.3 (6): _sampleAutoWakeLightCue fetches extra random-offset page when memories > 100", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig();
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({ content: '{"action":"SILENT","activity":"发呆","next_wake_minutes":60}' }),
  });

  /** @type {Array<{ limit?: number, offset?: number }>} */
  const calls = [];
  const allItems = Array.from({ length: 150 }, (_, idx) => ({
    id: `mem-${idx}`,
    date: "2026-11-01",
    title: `旧事条目 #${idx}`,
    snippet: `这是第 ${idx} 条回忆内容。`,
  }));

  const memoryClient = /** @type {any} */ ({
    listMemories: async (opts = {}) => {
      calls.push({ limit: opts.limit, offset: opts.offset });
      const offset = Number(opts.offset || 0);
      const limit = Number(opts.limit || 100);
      return {
        ok: true,
        configured: true,
        total: allItems.length,
        items: allItems.slice(offset, offset + limit),
      };
    },
  });

  // Deterministic random sequence:
  // 1) blank check -> 0.99 (>= blankRate)
  // 2) randomOffset -> 0.5 -> offset = 100 + floor(0.5 * (50 - 100? -> max(100, 150-100)=100 -> offset=100))
  // 3) pickAutoWakeLightCue -> 0.99 (picks from tail of merged pool, i.e., second page item >= 100)
  const seq = [0.99, 0.5, 0.99, 0.99];
  let seqIdx = 0;
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-page",
    memoryClient,
    randomFn: () => seq[seqIdx++] ?? 0.99,
    logger: makeMemoryLogger(),
  });

  try {
    const cue = await worker._sampleAutoWakeLightCue("u-page", [], { autoCueBlankRate: 0 });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { limit: 100, offset: 0 });
    assert.equal(calls[1].limit, 100);
    assert.ok((calls[1].offset ?? 0) >= 100);
    assert.equal(cue?.kind, "memory");
    assert.match(cue?.text || "", /1[0-4]\d/);
  } finally {
    store.close();
  }
});

test("v0.1.3 (7): Feishu AbortError fallback + markEventDead + temp attachment preservation + stale recovery skip + markEventDead done guard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v013-feishu-"));
  const store = new SessionStore(":memory:");
  try {
    // 7a. markEventDead must NOT downgrade an already-done event
    store.claimEvent("evt-done-guard", "feishu", 1000, 60_000, null);
    store.markEventDone("evt-done-guard", 1100);
    store.markEventDead("evt-done-guard", 1200);
    assert.equal(store.getProcessedEvent("evt-done-guard")?.status, "done");

    // 7b. Feishu handleRawEvent on AbortError sends fallback notice and marks event dead
    const sent = [];
    const feishu = new FeishuChannel({
      appId: "app",
      appSecret: "sec",
      mappedUserId: "u-feishu",
      store,
      uploadDir: tmpDir,
      logger: makeMemoryLogger(),
    });
    feishu.send = async (chatId, action) => {
      sent.push({ chatId, action });
    };
    feishu._onEvent = async (ev) => {
      store.claimEvent(ev.eventId, "feishu", 2000, 60_000, ev);
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    };

    await feishu.handleRawEvent({
      header: { event_id: "evt-abort-1", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "om_1",
          chat_id: "oc_chat_1",
          message_type: "text",
          content: JSON.stringify({ text: "你好" }),
          create_time: "2000",
        },
      },
    });
    assert.equal(sent.length, 1);
    assert.match(sent[0].action.text, /超时/);
    assert.equal(store.getProcessedEvent("evt-abort-1")?.status, "dead");

    // 7c. finally preserves temp attachment referenced by payload_json when event stays processing
    const tempFile = path.join(tmpDir, "temp-doc.txt");
    fs.writeFileSync(tempFile, "hello attachment", "utf8");
    const feishu2 = new FeishuChannel({
      appId: "app",
      appSecret: "sec",
      mappedUserId: "u-feishu",
      store,
      uploadDir: tmpDir,
      logger: makeMemoryLogger(),
    });
    feishu2._downloadFileResource = async () => ({
      localPath: tempFile,
      attachmentId: "att_1",
      mimeType: "text/plain",
      fileName: "temp-doc.txt",
      size: 16,
    });
    feishu2._onEvent = async (ev) => {
      store.claimEvent(ev.eventId, "feishu", 3000, 60_000, ev);
      // Throw a non-abort transient error -> event remains 'processing'
      throw new Error("ECONNRESET");
    };

    await feishu2.handleRawEvent({
      header: { event_id: "evt-keep-att", event_type: "im.message.receive_v1" },
      event: {
        sender: { sender_id: { open_id: "ou_1" } },
        message: {
          message_id: "om_2",
          chat_id: "oc_chat_1",
          message_type: "file",
          content: JSON.stringify({ file_key: "fk_1", file_name: "temp-doc.txt" }),
          create_time: "3000",
        },
      },
    });
    assert.equal(store.getProcessedEvent("evt-keep-att")?.status, "processing");
    assert.equal(fs.existsSync(tempFile), true, "temp attachment must be preserved while event is processing");

    // 7d. ChatEngine.recoverPendingEvents skips stale event when newer message exists in session
    const cfg = makeRuntimeConfig();
    const llmRouter = new LlmRouter(() => cfg, {
      mockResponder: async () => ({ content: "回复" }),
    });
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "a1",
        userId: "u-feishu",
        storage: {},
        persona: {},
        ecosystem: {},
        channels: { webchat: { enabled: false }, feishu: { enabled: false } },
      }),
      getRuntimeConfig: () => cfg,
      staticPrefixMessages: [{ role: "system", content: "sys" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: /** @type {any} */ ({ recallAutoWithStatus: async () => ({ ok: true, items: [] }) }),
      llmRouter,
      nowFn: () => 5000,
      logger: makeMemoryLogger(),
    });

    const sess = store.createSession("u-feishu", 3000);
    // Newer user message arrived at 4000 > evt-keep-att received_at (3000)
    store.appendMessage(sess.session_id, "user", "我后来又发了新消息", 4000, "evt-newer");

    const rec = await engine.recoverPendingEvents();
    assert.equal(rec.totalFound, 1);
    assert.equal(rec.recovered, 0);
    assert.equal(rec.skipped, 1);
    assert.equal(rec.dead, 1);
    assert.equal(store.getProcessedEvent("evt-keep-att")?.status, "dead");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
