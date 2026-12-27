// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  validateRuntimeConfig,
  createDefaultRuntimeConfig,
} from "../src/core/config-loader.mjs";
import {
  DEFAULT_APP_TIMEZONE,
  computeNextWallClockInTimeZone,
  formatClockHHMM,
  formatClockHHMMSS,
  formatLocalDateTimeSec,
  formatShortDateClock,
  isCrossDay,
  formatHistoryTimeAnchor,
  formatDepth2ClockLine,
  formatWakeContextClockHint,
  computeOpenLoopSemanticExpiresAt,
} from "../src/core/clock.mjs";
import { formatCurrentDateTimeAnchor } from "../src/core/prompt-slot.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import {
  WakeLoopWorker,
  isBeijingBedtimeWindow,
  buildWakePromptContext,
  evaluateWakeWatchdog,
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

test("v0.1.2 (1): daily cap waits for due gate (no premature ledger/log spam for 10m), folds in-place with fixed midnight anchor, and does not block self/important wakes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v012-cap-"));
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  const logger = makeMemoryLogger();
  const cfg = makeRuntimeConfig({
    maxIntervalMinutes: 180,
    maxProactivePerDay: 3,
    dailyProactiveCap: 3,
    timezone: "Asia/Shanghai",
  });

  let llmCalls = 0;
  const spoken = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => {
      llmCalls += 1;
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "整理桌上的备忘",
          next_wake_minutes: 60,
          message: "到点提醒你喝口热水。",
        }),
      };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-cap-fold",
    ledgerPath,
    logger,
    onProactiveSpeak: async (act) => {
      spoken.push(act.text);
      return true;
    },
  });

  try {
    const t0 = Date.parse("2026-12-26T10:00:00+08:00");
    const futureDue = t0 + 30 * MINUTE_MS;

    // Seed state: daily cap already reached (3/3), next_wake_at is 30m in the future
    store.upsertWakeState({
      user_id: "u-cap-fold",
      activity: "在看书",
      last_wake_at: t0 - 60 * MINUTE_MS,
      next_wake_at: futureDue,
      last_msg_at: t0 - 60 * MINUTE_MS,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-26",
      proactive_count_today: 3,
      last_proactive_unread: false,
      updated_at: t0 - 60 * MINUTE_MS,
    });

    // Poll every minute for 10 minutes before next_wake_at -> SKIP_NOT_DUE, zero ledger events, zero logs
    for (let m = 0; m < 10; m += 1) {
      const res = await worker.tick(t0 + m * MINUTE_MS);
      assert.equal(res.decision, "SKIP_NOT_DUE");
      assert.equal(res.nextWakeAt, futureDue);
    }
    assert.equal(worker.getWakeStatus(t0 + 10 * MINUTE_MS).recentEvents.length, 0);
    assert.equal(logger.infos.length, 0);
    assert.equal(llmCalls, 0);

    // Due at 10:30 -> 1st SKIP_DAILY_CAP hits, scheduledAt anchored to next day 00:00:00+08:00
    const expectedMidnight = Date.parse("2026-12-27T00:00:00+08:00");
    assert.equal(
      computeNextWallClockInTimeZone(futureDue, 0, 0, "Asia/Shanghai"),
      expectedMidnight
    );

    const cap1 = await worker.tick(futureDue);
    assert.equal(cap1.decision, "SKIP_DAILY_CAP");
    assert.equal(cap1.nextWakeAt, expectedMidnight);
    assert.equal(logger.infos.length, 1);

    const stAfter1 = worker.getWakeStatus(futureDue);
    assert.equal(stAfter1.lastWakeOutcome, "silent");
    assert.equal(stAfter1.recentEvents.length, 1);
    assert.equal(stAfter1.recentEvents[0].outcome, "silent");
    assert.equal(stAfter1.recentEvents[0].scheduledAt, expectedMidnight);
    assert.equal(stAfter1.recentEvents[0].repeatCount, 1);
    assert.equal(stAfter1.recentEvents[0].firstAt, futureDue);
    assert.equal(stAfter1.recentEvents[0].lastAt, futureDue);

    // Polling 10 minutes after cap1 while nextWakeAt (midnight) is in future -> SKIP_NOT_DUE, zero new logs
    for (let m = 1; m <= 10; m += 1) {
      const r = await worker.tick(futureDue + m * MINUTE_MS);
      assert.equal(r.decision, "SKIP_NOT_DUE");
    }
    assert.equal(logger.infos.length, 1);
    assert.equal(worker.getWakeStatus(futureDue + 10 * MINUTE_MS).recentEvents.length, 1);

    // If next_wake_at is manually pulled earlier on the same day, subsequent daily-cap hits still fold in-place (repeatCount = 2, then 3)
    const due2 = futureDue + 180 * MINUTE_MS;
    store.upsertWakeState({
      ...store.getWakeState("u-cap-fold"),
      next_wake_at: due2,
    });
    const cap2 = await worker.tick(due2);
    assert.equal(cap2.decision, "SKIP_DAILY_CAP");
    assert.equal(cap2.nextWakeAt, expectedMidnight);

    const due3 = due2 + 180 * MINUTE_MS;
    store.upsertWakeState({
      ...store.getWakeState("u-cap-fold"),
      next_wake_at: due3,
    });
    const cap3 = await worker.tick(due3);
    assert.equal(cap3.decision, "SKIP_DAILY_CAP");
    assert.equal(cap3.nextWakeAt, expectedMidnight);

    const stAfter3 = worker.getWakeStatus(due3);
    assert.equal(stAfter3.recentEvents.length, 1, "same-day daily cap hits must fold in-place");
    assert.equal(stAfter3.recentEvents[0].outcome, "silent");
    assert.equal(stAfter3.recentEvents[0].scheduledAt, expectedMidnight);
    assert.equal(stAfter3.recentEvents[0].repeatCount, 3);
    assert.equal(stAfter3.recentEvents[0].firstAt, futureDue);
    assert.equal(stAfter3.recentEvents[0].lastAt, due3);
    assert.equal(logger.infos.length, 1, "folded hits before 30th should not spam logs");

    // Persistence check on disk
    const persisted = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    assert.equal(persisted.users["u-cap-fold"].recentEvents[0].repeatCount, 3);
    assert.equal(persisted.users["u-cap-fold"].recentEvents[0].scheduledAt, expectedMidnight);

    // Important custom wake still bypasses daily cap and fires on time
    const tSet = due3 + 5 * MINUTE_MS;
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 5, priority: "important", note: "重要吃药提醒" },
      { now: tSet }
    );
    const beforeSelf = await worker.tick(tSet + 2 * MINUTE_MS);
    assert.equal(beforeSelf.decision, "SKIP_NOT_DUE");
    const onSelf = await worker.tick(tSet + 5 * MINUTE_MS);
    assert.equal(onSelf.decision, "SPEAK");
    assert.equal(spoken.length, 1);
    assert.equal(llmCalls, 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.1.2 (2): unread_skip only defers and never shortens a later next_wake_at or autoNextWakeAt", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({
    minIntervalMinutes: 15,
    maxIntervalMinutes: 240,
  });
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify({ action: "SILENT", activity: "看书", next_wake_minutes: 60 }),
    }),
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-unread-mono",
    logger: makeMemoryLogger(),
  });

  try {
    const now = Date.parse("2026-12-26T10:00:00+08:00");
    const laterStateWake = now + 180 * MINUTE_MS; // 13:00 (later than now + 60m = 11:00)

    // Case A: state.next_wake_at is in the future -> due gate returns SKIP_NOT_DUE without shortening
    store.upsertWakeState({
      user_id: "u-unread-mono",
      activity: "泡茶",
      last_wake_at: now - 30 * MINUTE_MS,
      next_wake_at: laterStateWake,
      last_msg_at: now - 90 * MINUTE_MS,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-26",
      proactive_count_today: 1,
      last_proactive_unread: true,
      updated_at: now - 30 * MINUTE_MS,
    });

    const r1 = await worker.tick(now);
    assert.equal(r1.decision, "SKIP_NOT_DUE");
    assert.equal(r1.nextWakeAt, laterStateWake);
    assert.equal(store.getWakeState("u-unread-mono")?.next_wake_at, laterStateWake);

    // Case B: once due (now >= state.next_wake_at), ledger.autoNextWakeAt is later (14:00) -> SKIP_UNREAD_LOCK preserves 14:00
    const laterLedgerWake = now + 240 * MINUTE_MS; // 14:00
    worker._updateLedgerEntry("u-unread-mono", { autoNextWakeAt: laterLedgerWake });
    store.upsertWakeState({
      ...store.getWakeState("u-unread-mono"),
      next_wake_at: now + 5 * MINUTE_MS,
    });

    const r2 = await worker.tick(now + 10 * MINUTE_MS);
    assert.equal(r2.decision, "SKIP_UNREAD_LOCK");
    assert.equal(r2.nextWakeAt, laterLedgerWake);
    assert.equal(store.getWakeState("u-unread-mono")?.next_wake_at, laterLedgerWake);

    // Case C: when both existing timestamps are earlier than now + 60m, it pushes forward to now + 60m
    const tLater = laterLedgerWake + 10 * MINUTE_MS;
    const r3 = await worker.tick(tLater);
    assert.equal(r3.decision, "SKIP_UNREAD_LOCK");
    assert.equal(r3.nextWakeAt, tLater + 60 * MINUTE_MS);
  } finally {
    store.close();
  }
});

test("v0.1.2 (3): explicit timezone handling has zero 8h drift under TZ=UTC across config-loader, clock, prompt-slot, book-library, wake-loop history/body/watchdog", async () => {
  // 3a. Package version & config-loader defaults/validation
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^0\.1\.[2-9]\d*$/);

  const defaultCfg = createDefaultRuntimeConfig();
  assert.equal(defaultCfg.wakeLoop.timezone, "Asia/Shanghai");
  assert.equal(validateRuntimeConfig(defaultCfg).ok, true);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.wakeLoop.timezone, "Asia/Shanghai");
  assert.equal(validateRuntimeConfig(exampleCfg).ok, true);

  // Valid custom IANA timezone passes; invalid or empty fails
  assert.equal(
    validateRuntimeConfig(makeRuntimeConfig({ timezone: "America/New_York" })).ok,
    true
  );
  assert.equal(
    validateRuntimeConfig(makeRuntimeConfig({ timezone: "UTC" })).ok,
    true
  );
  const invalidTz = validateRuntimeConfig(makeRuntimeConfig({ timezone: "Mars/Olympus" }));
  assert.equal(invalidTz.ok, false);
  const emptyTz = validateRuntimeConfig(makeRuntimeConfig({ timezone: "   " }));
  assert.equal(emptyTz.ok, false);
  const nonStrTz = validateRuntimeConfig(makeRuntimeConfig({ timezone: 8 }));
  assert.equal(nonStrTz.ok, false);

  // 3b. Clock functions: 2026-12-26T16:30:45Z == 2026-12-27 00:30:45 Asia/Shanghai == 2026-12-26 11:30:45 America/New_York
  const utc163045 = Date.parse("2026-12-26T16:30:45Z");
  assert.equal(DEFAULT_APP_TIMEZONE, "Asia/Shanghai");
  assert.equal(formatClockHHMM(utc163045), "00:30");
  assert.equal(formatClockHHMMSS(utc163045), "00:30:45");
  assert.equal(formatLocalDateTimeSec(utc163045), "2026-12-27 00:30:45");
  assert.equal(formatShortDateClock(utc163045), "12-27 00:30");
  assert.equal(formatCurrentDateTimeAnchor(utc163045), "2026年12月27日 星期日 00:30");

  // Custom timezone America/New_York (UTC-5 in December)
  assert.equal(formatClockHHMM(utc163045, "America/New_York"), "11:30");
  assert.equal(formatClockHHMMSS(utc163045, "America/New_York"), "11:30:45");
  assert.equal(formatLocalDateTimeSec(utc163045, "America/New_York"), "2026-12-26 11:30:45");
  assert.equal(formatShortDateClock(utc163045, "America/New_York"), "12-26 11:30");
  assert.equal(
    formatCurrentDateTimeAnchor(utc163045, "America/New_York"),
    "2026年12月26日 星期六 11:30"
  );

  // isCrossDay around Beijing midnight (15:59Z = 23:59+08 vs 16:01Z = 00:01+08)
  const bj2359 = Date.parse("2026-12-26T15:59:00Z");
  const bj0001 = Date.parse("2026-12-26T16:01:00Z");
  assert.equal(isCrossDay(bj2359, bj0001), true);
  assert.equal(isCrossDay(bj2359, bj0001, "UTC"), false);
  assert.equal(isCrossDay(bj2359, bj0001, "America/New_York"), false);
  assert.equal(formatHistoryTimeAnchor(bj2359, bj0001), "[12-27 00:01 · 距上一条 2 分]");
  assert.equal(
    formatHistoryTimeAnchor(bj2359, bj0001, "America/New_York"),
    "[12-26 11:01 · 距上一条 2 分]"
  );

  // Depth-2 clock line & wake context clock hint
  const d2Bj = formatDepth2ClockLine({
    nowMs: utc163045,
    lastWakeAt: utc163045 - HOUR_MS,
    lastWakeOutcome: "silent",
    nextWakeAt: utc163045 + HOUR_MS,
    nextWakeSource: "auto",
    wakeEnabled: true,
  });
  assert.match(d2Bj, /^12-27 周日 00:30｜/);
  assert.match(d2Bj, /上次23:30静默\/下次01:30自动/);

  const d2Ny = formatDepth2ClockLine({
    nowMs: utc163045,
    lastWakeAt: utc163045 - HOUR_MS,
    lastWakeOutcome: "silent",
    nextWakeAt: utc163045 + HOUR_MS,
    nextWakeSource: "auto",
    wakeEnabled: true,
    timeZone: "America/New_York",
  });
  assert.match(d2Ny, /^12-26 周六 11:30｜/);
  assert.match(d2Ny, /上次10:30静默\/下次12:30自动/);

  const hintBj = formatWakeContextClockHint({ nowMs: utc163045 });
  assert.equal(hintBj.currentTimeText, "2026-12-27 周日 00:30");
  const hintNy = formatWakeContextClockHint({
    nowMs: utc163045,
    timeZone: "America/New_York",
  });
  assert.equal(hintNy.currentTimeText, "2026-12-26 周六 11:30");

  // computeOpenLoopSemanticExpiresAt in Asia/Shanghai vs America/New_York
  // At 2026-12-26T16:30:00Z -> Asia/Shanghai is 2026-12-27, America/New_York is 2026-12-26
  const expTodayBj = computeOpenLoopSemanticExpiresAt("今天记得喝水", utc163045);
  assert.equal(expTodayBj, Date.parse("2026-12-27T23:59:59.999+08:00"));
  const expTodayNy = computeOpenLoopSemanticExpiresAt(
    "今天记得喝水",
    utc163045,
    "America/New_York"
  );
  assert.equal(expTodayNy, Date.parse("2026-12-26T23:59:59.999-05:00"));

  // 3c. BookLibrary late-night soft voice uses explicit timezone (not process TZ)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v012-book-"));
  const store = new SessionStore(":memory:");
  try {
    const bookLib = new BookLibrary({
      store,
      getBooksConfig: () => ({ uploadDir: tmpDir, externalDir: "", maxBookBytes: 5 * 1024 * 1024 }),
      projectRoot: tmpDir,
    });
    const ingested = bookLib.ingestUpload(
      Buffer.from("第一章 冬夜\n窗外起风了，屋里的台灯很暖和。\n桌上放着刚沏好的热茶。", "utf8"),
      "winter.txt",
      { now: utc163045 }
    );
    assert.equal(ingested.ok, true);

    // At 16:30Z -> 00:30 in Asia/Shanghai (late night -> 轻声), 11:30 in America/New_York (daytime -> 温柔)
    const readBj = bookLib.readNextPassage("winter", {
      advanceBookmark: false,
      now: utc163045,
    });
    assert.equal(readBj.ok, true);
    assert.equal(readBj.recommendedVoice, "[voice: 轻声]");

    const readNy = bookLib.readNextPassage("winter", {
      advanceBookmark: false,
      now: utc163045,
      timeZone: "America/New_York",
    });
    assert.equal(readNy.ok, true);
    assert.equal(readNy.recommendedVoice, "[voice: 温柔]");

    // 3d. isBeijingBedtimeWindow & buildWakePromptContext custom timezone (no mismatched "北京时间" label)
    // 2026-12-27T03:30:00Z == 2026-12-26 22:30 America/New_York == 2026-12-27 11:30 Asia/Shanghai
    const ny2230 = Date.parse("2026-12-27T03:30:00Z");
    assert.equal(isBeijingBedtimeWindow(ny2230), false);
    assert.equal(isBeijingBedtimeWindow(ny2230, "America/New_York"), true);

    const promptNy = buildWakePromptContext({
      now: ny2230,
      wakeSource: "auto",
      timeZone: "America/New_York",
      bedtimeChoiceHint: true,
      recentChatLines: ["[12-26 22:10] 对方：刚忙完"],
    });
    const nyBody = String(promptNy[1].content);
    assert.match(nyBody, /\[此刻时间（America\/New_York）\] 2026-12-26 周六 22:30/);
    assert.match(nyBody, /夜里十点后（America\/New_York）/);
    assert.match(nyBody, /\[近期对话（只读参考，America\/New_York）\]/);
    assert.equal(nyBody.includes("北京时间"), false, "custom timezone prompt must not hardcode 北京时间");

    // Default Asia/Shanghai prompt keeps 北京时间 wording unchanged
    const bj2230 = Date.parse("2026-12-26T14:30:00Z");
    assert.equal(isBeijingBedtimeWindow(bj2230), true);
    const promptBj = buildWakePromptContext({
      now: bj2230,
      wakeSource: "auto",
      bedtimeChoiceHint: true,
      recentChatLines: ["[12-26 22:10] 对方：刚忙完"],
    });
    const bjBody = String(promptBj[1].content);
    assert.match(bjBody, /\[此刻北京时间\] 2026-12-26 周六 22:30/);
    assert.match(bjBody, /北京时间夜里十点后/);

    // 3e. wake-loop history + cross-day anchor + finalizeLedger -> evaluateWakeWatchdog timezone propagation
    const nyCfg = makeRuntimeConfig({
      timezone: "America/New_York",
      quietStartHour: 0,
      quietEndHour: 8,
    });
    const nyLogger = makeMemoryLogger();
    const failingRouter = new LlmRouter(() => nyCfg, {
      mockResponder: async () => {
        throw new Error("simulated network outage");
      },
    });
    const nyWorker = new WakeLoopWorker({
      store,
      llmRouter: failingRouter,
      getRuntimeConfig: () => nyCfg,
      userId: "u-ny-tz",
      logger: nyLogger,
    });

    // Tick 3 times at 11:30, 12:40, 13:50 New York time (16:30Z, 17:40Z, 18:50Z) -> triggers 3 consecutive errors & watchdog alert
    const ny1130 = Date.parse("2026-12-26T16:30:45Z");
    await nyWorker.tick(ny1130);
    await nyWorker.tick(ny1130 + 70 * MINUTE_MS);
    await nyWorker.tick(ny1130 + 140 * MINUTE_MS);

    const hist = nyWorker.handleSelfSchedule(
      { action: "history", limit: 5 },
      { now: ny1130 + 145 * MINUTE_MS, userId: "u-ny-tz" }
    );
    assert.equal(hist.ok, true);
    assert.equal(hist.recentEvents[0].atTime, "2026-12-26 11:30:45");
    assert.equal(hist.recentEvents[0].atClock, "11:30:45");
    assert.equal(hist.lastWakeTime, "2026-12-26 13:50:45");
    assert.equal(hist.lastWakeClock, "13:50:45");
    assert.ok(
      nyLogger.warns.some((w) => w.includes("wake_watchdog_alert") && w.includes('"status":"error"')),
      "expected watchdog alert log after 3 consecutive errors"
    );

    // evaluateWakeWatchdog respects explicit timezone for quiet hours (16:30Z is 00:30 Beijing [quiet -> healthy], 11:30 NY [awake -> stale])
    const wdBj = evaluateWakeWatchdog({
      enabled: true,
      now: ny1130,
      quietStartHour: 0,
      quietEndHour: 8,
      timeZone: "Asia/Shanghai",
      lastWakeAt: ny1130 - 5 * HOUR_MS,
      lastHeartbeatAt: ny1130 - 5 * HOUR_MS,
    });
    assert.equal(wdBj.status, "healthy");

    const wdNy = evaluateWakeWatchdog({
      enabled: true,
      now: ny1130,
      quietStartHour: 0,
      quietEndHour: 8,
      timeZone: "America/New_York",
      lastWakeAt: ny1130 - 5 * HOUR_MS,
      lastHeartbeatAt: ny1130 - 5 * HOUR_MS,
    });
    assert.equal(wdNy.status, "stale");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
