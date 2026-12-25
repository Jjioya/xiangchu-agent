// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatDurationZh,
  isCrossDay,
  shouldAttachHistoryTimeAnchor,
  formatHistoryTimeAnchor,
  formatDepth2ClockLine,
  formatWakeContextClockHint,
  MAX_DEPTH2_CLOCK_LINE_CHARS,
} from "../src/core/clock.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
  COOLDOWN_FRAGMENT_TTL_MS,
} from "../src/worker/wake-loop.mjs";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

test("clock: formatDurationZh renders plain Chinese elapsed durations accurately", () => {
  assert.equal(formatDurationZh(0), "不到1分钟");
  assert.equal(formatDurationZh(45 * 1000), "不到1分钟");
  assert.equal(formatDurationZh(5 * MINUTE_MS), "5分钟");
  assert.equal(formatDurationZh(15 * MINUTE_MS), "15分钟");
  assert.equal(formatDurationZh(2 * HOUR_MS), "2小时");
  assert.equal(formatDurationZh(2 * HOUR_MS + 15 * MINUTE_MS), "2小时15分");
  assert.equal(formatDurationZh(11 * HOUR_MS), "11小时");
  assert.equal(formatDurationZh(DAY_MS), "1天");
  assert.equal(formatDurationZh(2 * DAY_MS + 3 * HOUR_MS), "2天3小时");
});

test("clock: sparse history anchor threshold enforces >= 15 min or cross-day and stays immutable", () => {
  const base = new Date(2026, 11, 18, 8, 40, 0).getTime();
  // < 15 分钟同日不加
  assert.equal(shouldAttachHistoryTimeAnchor(base, base + 14 * MINUTE_MS), false);
  assert.equal(shouldAttachHistoryTimeAnchor(base, base + 14 * MINUTE_MS + 59 * 1000), false);
  // >= 15 分钟加
  assert.equal(shouldAttachHistoryTimeAnchor(base, base + 15 * MINUTE_MS), true);
  assert.equal(shouldAttachHistoryTimeAnchor(base, base + 11 * HOUR_MS), true);

  // 跨天即使间隔 2 分钟也加
  const beforeMidnight = new Date(2026, 11, 17, 23, 59, 0).getTime();
  const afterMidnight = new Date(2026, 11, 18, 0, 1, 0).getTime();
  assert.equal(isCrossDay(beforeMidnight, afterMidnight), true);
  assert.equal(shouldAttachHistoryTimeAnchor(beforeMidnight, afterMidnight), true);

  // 静态不可变锚点格式：绝不含“前”等相对时间
  const anchor = formatHistoryTimeAnchor(base, base + 11 * HOUR_MS);
  assert.match(anchor, /^\[12-18 19:40 · 距上一条 11 小时\]$/);
  assert.equal(anchor.includes("前"), false);
});

test("clock: formatDepth2ClockLine includes 5 fields, stays <= 80 chars, and matches wake-loop nextWakeAt", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-clock-test-"));
  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  try {
    const now = new Date(2026, 11, 18, 10, 0, 0).getTime();
    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: /** @type {any} */ ({
        complete: async () => ({ content: '{"action":"SILENT","activity":"在泡茶","next_wake_minutes":60}', usage: null }),
      }),
      getRuntimeConfig: () =>
        /** @type {any} */ ({
          wakeLoop: {
            enabled: true,
            minIntervalMinutes: 15,
            maxIntervalMinutes: 180,
            cooldownMinutes: 30,
            quietStartHour: 22,
            quietEndHour: 8,
            quietWakeMinute: 0,
            maxProactivePerDay: 20,
          },
          depthInjection: { maxOpenLoops: 3 },
        }),
      userId: "user_clock",
      nowFn: () => now,
    });

    // v0.3.0: onUserMessage 不再顺延/改写 autoNextWakeAt，仅刷新 last_msg_at 与 presence
    const presetNextWake = now + 30 * MINUTE_MS;
    store.upsertWakeState({
      user_id: "user_clock",
      activity: "看书",
      last_wake_at: now - 50 * MINUTE_MS,
      next_wake_at: presetNextWake,
      last_msg_at: now - 10 * MINUTE_MS,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-18",
      proactive_count_today: 0,
      last_proactive_unread: false,
      updated_at: now - 10 * MINUTE_MS,
    });
    wakeLoop.onUserMessage("user_clock", now, { userText: "早呀" });
    const wakeStatus = wakeLoop.getWakeStatus(now, "user_clock");
    assert.equal(wakeStatus.nextWakeAt, presetNextWake);

    const line = formatDepth2ClockLine({
      nowMs: now,
      lastUserMsgAt: now - 10 * MINUTE_MS,
      lastInteractionAt: now - 5 * MINUTE_MS,
      lastAssistantMsgAt: now - 5 * MINUTE_MS,
      lastWakeAt: now - 50 * MINUTE_MS,
      lastWakeOutcome: "silent",
      nextWakeAt: wakeStatus.nextWakeAt,
      nextWakeSource: wakeStatus.nextWakeSource,
      wakeEnabled: wakeStatus.enabled,
    });

    assert.ok(line.length <= MAX_DEPTH2_CLOCK_LINE_CHARS, `clock line exceeded 120 chars: ${line.length} (${line})`);
    const parts = line.split("｜");
    assert.equal(parts.length, 5, `expected 5 fields in clock line: ${line}`);
    assert.match(line, /12-18/);
    assert.match(line, /距对方10分/);
    assert.match(line, /前次互动5分/);
    assert.match(line, /距己开口5分/);
    assert.match(line, /上次09:10静默\/下次10:30自动/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("clock & wake-loop: wake context injects elapsed time + anti-assumption boundary and 2h cooldown fragment expires cleanly", async () => {
  const now = new Date(2026, 11, 18, 14, 0, 0).getTime();
  const lastUserMsgAt = now - 3 * HOUR_MS;
  const clockHint = formatWakeContextClockHint({
    nowMs: now,
    lastUserMsgAt,
    lastWakeAt: now - HOUR_MS,
  });
  assert.match(clockHint.boundaryNote, /距对方上次发消息已过 3小时/);
  assert.match(clockHint.boundaryNote, /不代表对方在睡觉或在家/);

  const wakeMsgs = buildWakePromptContext({
    now,
    wakeSource: "auto",
    lastUserMsgAt,
    lastWakeAt: now - HOUR_MS,
    presenceActivity: "在整理书桌",
  });
  assert.match(String(wakeMsgs[1].content), /距对方上次说话：3小时/);
  assert.match(String(wakeMsgs[1].content), /在整理书桌/);

  // 2h 留白碎片复用 fragments 表，过期自动丢弃（撞车聊天中跳过时同样支持留存短时碎片）
  const store = new SessionStore(":memory:");
  try {
    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: /** @type {any} */ ({
        complete: async () => ({ content: '{"action":"SILENT","activity":"在喝茶","next_wake_minutes":60}', usage: null }),
      }),
      getRuntimeConfig: () =>
        /** @type {any} */ ({
          wakeLoop: {
            enabled: true,
            activeChatSkipMinutes: 10,
            quietStartHour: 0,
            quietEndHour: 8,
            maxProactivePerDay: 10,
            fragmentTtlDays: 3,
          },
          depthInjection: { maxOpenLoops: 3 },
        }),
      userId: "user_frag",
      nowFn: () => now,
    });

    // 用户 5 分钟前刚发消息 -> 到点触发活跃对话撞车静默跳过
    wakeLoop.onUserMessage("user_frag", now - 5 * MINUTE_MS, { userText: "刚下班" });
    const tickRes = await wakeLoop.tick(now, {
      pendingThought: "刚路过花店看到栀子花，晚点顺嘴提一句",
    });
    assert.equal(tickRes.decision, "SKIP_CHAT_COLLISION");
    assert.ok(tickRes.fragmentId);

    // 1 小时后仍在有效期
    const active1h = store.listActiveFragments(now + HOUR_MS, 5);
    assert.equal(active1h.length, 1);
    assert.equal(active1h[0].expires_at, now + COOLDOWN_FRAGMENT_TTL_MS);

    // 2 小时 1 分钟后自动过期丢弃
    const activeAfter2h = store.listActiveFragments(now + 2 * HOUR_MS + MINUTE_MS, 5);
    assert.equal(activeAfter2h.length, 0);
  } finally {
    store.close();
  }
});
