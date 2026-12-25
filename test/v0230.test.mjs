// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const V0230_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0230-test-"));
after(() => fs.rmSync(V0230_TEST_TMP_DATA, { recursive: true, force: true }));

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import {
  DEFAULT_OPEN_LOOP_TTL_DAYS,
  computeOpenLoopSemanticExpiresAt,
  computeOpenLoopExpiresAt,
} from "../src/core/clock.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import { extractMemoryListResult } from "../src/core/memory-client.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
  formatMemoryOldStoryCue,
  formatBookReadingCue,
  pickAutoWakeLightCue,
  DEFAULT_AUTO_WAKE_CUE_BLANK_RATE,
  MAX_WAKE_EVENT_ACTIVITY_CHARS,
} from "../src/worker/wake-loop.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function makeRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1", apiKey: "k", model: "m" },
      worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:1", apiKey: "k", model: "m" },
    },
    depthInjection: {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 2,
      maxOpenLoops: 3,
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinMinutes: 25,
      cooldownMaxMinutes: 45,
      temperature: 0.7,
      maxProactivePerDay: 10,
      dailyProactiveCap: 10,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      quietHoursRespectSelfSchedule: true,
      importantYieldWindowMinutes: 15,
      importantBypassLimits: true,
      importantCollisionTimeoutMs: 45000,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
      ...(overrides.wakeLoop || {}),
    },
    books: {
      uploadDir: overrides.booksUploadDir || path.join(V0230_TEST_TMP_DATA, "books"),
      externalDir: "",
      maxBookBytes: 5 * 1024 * 1024,
    },
    ...(overrides.extra || {}),
  };
}

function makeSilentLogger() {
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
    info: (msg) => infos.push(String(msg)),
    log: (msg) => infos.push(String(msg)),
    warn: (msg) => warns.push(String(msg)),
    error: (msg) => errors.push(String(msg)),
  };
}

test("v0.2.30 (1): neutral silent wording without 暂不打扰 + host-manual.md alignment + version/schema check", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  // Check whole src/ and config/ has zero 暂不打扰 hardcode
  const scanDirs = [path.join(PROJECT_ROOT, "src"), path.join(PROJECT_ROOT, "config")];
  for (const dir of scanDirs) {
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile()) {
          const text = fs.readFileSync(full, "utf8");
          assert.equal(
            text.includes("暂不打扰"),
            false,
            `Unexpected residual 暂不打扰 in ${full}`
          );
        }
      }
    }
  }

  // host-manual.md synced: daily cap 10, no old 优先开口 or 打扰
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.match(manual, /每天主动上限 `10` 次/);
  assert.doesNotMatch(manual, /每天主动上限 `20` 次/);
  assert.doesNotMatch(manual, /只要此刻想到一件具体的事、一个小念头或想顺嘴说的话，就直接自然发消息/);
  assert.doesNotMatch(manual, /打扰/);
  assert.match(manual, /三项完全平等，没有默认首选/);

  // runtime.json.example openLoopTtlDays = 5
  const rtExample = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(rtExample.depthInjection.openLoopTtlDays, 5);
  assert.match(String(rtExample.depthInjection.openLoopTtlDaysNote || ""), /3~5/);

  // WakeLoopWorker default silent reason is 安静待着（未发消息）
  const store = new SessionStore(":memory:");
  const logger = makeSilentLogger();
  const noon = new Date("2026-12-20T14:00:00+08:00").getTime();
  const worker = new WakeLoopWorker({
    store,
    llmRouter: /** @type {any} */ ({
      complete: async () => ({
        content: JSON.stringify({
          action: "SILENT",
          activity: "整理书桌上的旧明信片",
          next_wake_minutes: 45,
        }),
      }),
    }),
    getRuntimeConfig: () => makeRuntimeConfig(),
    userId: "u_v0230_1",
    nowFn: () => noon,
    randomFn: () => 0.1, // triggers blank cue (< 0.38)
    logger,
  });

  const res = await worker.tick(noon);
  assert.equal(res.decision, "SILENT");
  const status = worker.getWakeStatus(noon);
  assert.equal(status.lastWakeReason, "安静待着（未发消息）");
  assert.equal(status.lastReason, "安静待着（未发消息）");
  assert.equal(status.lastWakeReason.includes("暂不打扰"), false);
  store.close();
});

test("v0.2.30 (2): auto light cues respect ~38% blank rate, enforce old-story date headers, respect canExpressExactDate=false, filter superseded/expired, and split currentPresence vs previousActivity", async () => {
  assert.equal(DEFAULT_AUTO_WAKE_CUE_BLANK_RATE, 0.38);

  // 2a. formatMemoryOldStoryCue checks
  const exactCue = formatMemoryOldStoryCue({
    id: "m1",
    date: "2026-12-09",
    hasEventDate: true,
    canExpressExactDate: true,
    timePrecision: "day",
    evidenceKind: "heard",
    body: "那天一起去城南买了桂花糕",
  });
  assert.ok(exactCue);
  assert.match(exactCue, /^\[旧事 · 2026-12-09 · 这是旧事，不是眼下的事\]/);
  assert.ok(exactCue.includes("桂花糕"));

  const inferredExactCue = formatMemoryOldStoryCue({
    id: "m2",
    date: "2026-12-09",
    hasEventDate: true,
    canExpressExactDate: true,
    timePrecision: "day",
    evidenceKind: "inferred",
    body: "大概偏爱微糖热饮",
  });
  assert.ok(inferredExactCue);
  assert.match(inferredExactCue, /^\[旧事 · 2026-12-09 · 推断 · 这是旧事，不是眼下的事\]/);

  // canExpressExactDate === false must NEVER present recordedDate as exact occurrence date
  const listExtracted = extractMemoryListResult(
    {
      items: [
        {
          id: "m3",
          created_at: "2026-12-09T10:00:00Z",
          can_express_exact_date: false,
          time_precision: "approx",
          evidence_kind: "inferred",
          title: "冬天喜欢热红茶",
          body: "冬天喜欢喝热红茶配小饼干",
        },
      ],
    },
    10
  );
  assert.equal(listExtracted.items.length, 1);
  assert.equal(listExtracted.items[0].date, "");
  assert.equal(listExtracted.items[0].recordedDate, "2026-12-09");

  const impreciseCue = formatMemoryOldStoryCue(listExtracted.items[0]);
  assert.ok(impreciseCue);
  assert.match(
    impreciseCue,
    /^\[旧事记录 · 2026-12-09 记下（具体发生日未精确） · 推断 · 这是旧事，不是眼下的事\]/
  );
  assert.equal(impreciseCue.startsWith("[旧事 · 2026-12-09"), false);

  // Superseded / expired must be filtered out
  assert.equal(
    formatMemoryOldStoryCue({ id: "m4", date: "2026-12-01", isSuperseded: true, body: "旧版" }),
    null
  );
  assert.equal(
    formatMemoryOldStoryCue({ id: "m5", date: "2026-12-01", isExpired: true, body: "已过期" }),
    null
  );

  // 2b. Blank rate statistical check across 100 deterministic draws in [0, 1)
  const memPool = [
    { id: "m_ok_1", date: "2026-12-05", hasEventDate: true, canExpressExactDate: true, body: "旧事一" },
    { id: "m_ok_2", date: "2026-12-06", hasEventDate: true, canExpressExactDate: true, body: "旧事二" },
    { id: "m_sup", date: "2026-12-07", isSuperseded: true, body: "已替代" },
    { id: "m_exp", date: "2026-12-08", isExpired: true, body: "已过期" },
  ];
  let blankCount = 0;
  let cueCount = 0;
  for (let i = 0; i < 100; i += 1) {
    let step = 0;
    const r = pickAutoWakeLightCue({
      memoryItems: memPool,
      recentMemoryIds: ["m_ok_1"],
      randomFn: () => {
        step += 1;
        return step === 1 ? i / 100 : 0.1;
      },
    });
    if (r.blank) {
      blankCount += 1;
    } else {
      cueCount += 1;
      assert.equal(r.cue?.kind, "memory");
      // Must avoid recent m_ok_1 and filter superseded/expired -> picks m_ok_2
      assert.equal(r.cue?.memoryId, "m_ok_2");
      assert.match(r.cue?.text || "", /这是旧事，不是眼下的事/);
    }
  }
  assert.equal(blankCount, 38);
  assert.equal(cueCount, 62);

  // 2c. v0.3.0 buildWakePromptContext renders currentPresence with Beijing time & drops forced blind-box lightCue
  const now = new Date("2026-12-20T15:30:00+08:00").getTime();
  const updatedAt = new Date("2026-12-20T14:15:20+08:00").getTime();
  const prompt = buildWakePromptContext({
    now,
    wakeSource: "auto",
    presenceActivity: "在阳台给多肉浇水",
    presenceUpdatedAt: updatedAt,
    previousActivity: "上午泡了一壶乌龙茶",
    proactiveRemainingToday: 8,
  });
  const userText = String(prompt[1].content);
  assert.match(userText, /在阳台给多肉浇水/);
  assert.match(userText, /更新于 12-20 14:15/);
  assert.equal(userText.includes("轻引子"), false);

  // When presenceActivity is empty and previousActivity is empty, shows 暂无记录
  const promptNoPresence = buildWakePromptContext({
    now,
    wakeSource: "auto",
    presenceActivity: "",
    previousActivity: "",
    proactiveRemainingToday: 8,
  });
  assert.match(String(promptNoPresence[1].content), /暂无记录/);
});

test("v0.2.30 (3): Pathway B reads bookmark excerpt natively via book-library.mjs with char cap and without advancing bookmark", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0230-book-"));
  const store = new SessionStore(":memory:");
  try {
    const bookLib = new BookLibrary({
      store,
      getBooksConfig: () => ({
        uploadDir: tmpDir,
        externalDir: "",
        maxBookBytes: 5 * 1024 * 1024,
      }),
    });

    const longPara =
      "冬日的午后阳光斜斜落在木桌上，茶壶里冒出细细的白气。".repeat(20);
    const txt = `第一章 窗边旧事\n\n${longPara}\n\n第二段安静地接着往下写。\n`;
    const ingested = bookLib.ingestUpload(Buffer.from(txt, "utf8"), "冬日随笔.txt");
    assert.equal(ingested.ok, true);

    const bmBefore = store.getBookBookmark(ingested.book.id);
    const peek = bookLib.peekBookmarkExcerpt("冬日随笔", { maxChars: 260 });
    assert.equal(peek.ok, true);
    assert.equal(peek.title, "冬日随笔");
    assert.ok((peek.excerpt || "").length > 0);
    assert.ok((peek.excerpt || "").length <= 260);

    // Bookmark must NOT advance
    const bmAfter = store.getBookBookmark(ingested.book.id);
    assert.deepEqual(bmAfter, bmBefore);

    const formatted = formatBookReadingCue(peek);
    assert.ok(formatted);
    assert.match(formatted, /《冬日随笔》/);
    assert.match(formatted, /仅作阅读背景/);

    // End-to-end auto wake tick attaches Pathway B cue when memoryClient is absent and random >= blankRate
    const noon = new Date("2026-12-20T15:00:00+08:00").getTime();
    /** @type {any[]} */
    const capturedPrompts = [];
    const worker = new WakeLoopWorker({
      store,
      bookLibrary: bookLib,
      llmRouter: /** @type {any} */ ({
        complete: async (_role, msgs) => {
          capturedPrompts.push(msgs);
          return {
            content: JSON.stringify({
              action: "SILENT",
              activity: "继续翻看《冬日随笔》",
              next_wake_minutes: 60,
            }),
          };
        },
      }),
      getRuntimeConfig: () => makeRuntimeConfig({ booksUploadDir: tmpDir }),
      userId: "u_book_cue",
      nowFn: () => noon,
      randomFn: () => 0.8, // >= 0.38 -> non-blank
      logger: makeSilentLogger(),
    });

    await worker.tick(noon);
    assert.equal(capturedPrompts.length, 1);
    const userMsg = String(capturedPrompts[0][1].content);
    assert.match(userMsg, /《冬日随笔》/);
    assert.match(userMsg, /未翻开正文前不编造具体情节/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.30 (4): open_loops defaults to 5-day TTL and expires relative-time loops deterministically in local timezone", () => {
  assert.equal(DEFAULT_OPEN_LOOP_TTL_DAYS, 5);

  const created1219 = new Date(2026, 11, 19, 10, 0, 0).getTime();
  const dayMs = 24 * 60 * 60 * 1000;

  // Semantic deadline helper checks
  const expTomorrowManual = computeOpenLoopSemanticExpiresAt("明天把手册收进 v0.2.20", created1219);
  assert.equal(expTomorrowManual, new Date(2026, 11, 20, 23, 59, 59, 999).getTime());

  const expTomorrowClockZh = computeOpenLoopSemanticExpiresAt(
    "明天十六点四十六之后再说正事",
    created1219
  );
  assert.equal(expTomorrowClockZh, new Date(2026, 11, 20, 18, 46, 0, 0).getTime());

  const expTomorrowClockAr = computeOpenLoopSemanticExpiresAt("明天 16:46 提醒我看邮件", created1219);
  assert.equal(expTomorrowClockAr, new Date(2026, 11, 20, 18, 46, 0, 0).getTime());

  const expTonight = computeOpenLoopSemanticExpiresAt("今晚一起听完这章", created1219);
  assert.equal(expTonight, new Date(2026, 11, 20, 4, 0, 0, 0).getTime());

  const expToday = computeOpenLoopSemanticExpiresAt("今天记得回电话", created1219);
  assert.equal(expToday, new Date(2026, 11, 19, 23, 59, 59, 999).getTime());

  const expDayAfter = computeOpenLoopSemanticExpiresAt("后天把快递寄出去", created1219);
  assert.equal(expDayAfter, new Date(2026, 11, 21, 23, 59, 59, 999).getTime());

  const expPlain = computeOpenLoopSemanticExpiresAt("有空整理一下老照片", created1219);
  assert.equal(expPlain, null);
  assert.equal(computeOpenLoopExpiresAt("有空整理一下老照片", created1219), created1219 + 5 * dayMs);

  // Store-level behavior: including legacy 14-day TTL rows already in DB!
  const store = new SessionStore(":memory:");
  try {
    const rManual = store.addOpenLoop("明天把手册收进 v0.2.20", created1219);
    const rClock = store.addOpenLoop("明天十六点四十六之后再说正事", created1219);
    const rPlain = store.addOpenLoop("有空整理一下老照片", created1219);

    assert.equal(rPlain.record.expires_at, created1219 + 5 * dayMs);

    // Also simulate a legacy pre-v0.2.30 row with 14-day expires_at in SQLite
    store.db
      .prepare(
        `INSERT INTO open_loops (id, summary, status, close_reason, created_at, expires_at)
         VALUES (?, ?, 'open', NULL, ?, ?)`
      )
      .run("loop_legacy_1219", "明天把旧版遗留待办清掉", created1219, created1219 + 14 * dayMs);

    // At 12-20 17:30: all 4 are still active (clock loop has +2h grace until 18:46)
    const at1220_1730 = new Date(2026, 11, 20, 17, 30, 0).getTime();
    const active1730 = store.listActiveOpenLoops(at1220_1730, 10);
    assert.equal(active1730.length, 4);

    // At 12-20 19:00: "明天十六点四十六之后再说正事" has expired; other 3 remain active
    const at1220_1900 = new Date(2026, 11, 20, 19, 0, 0).getTime();
    const active1900 = store.listActiveOpenLoops(at1220_1900, 10);
    assert.equal(
      active1900.some((x) => x.id === rClock.record.id),
      false
    );
    assert.equal(
      active1900.some((x) => x.id === rManual.record.id),
      true
    );
    assert.equal(
      active1900.some((x) => x.id === rPlain.record.id),
      true
    );

    // At 12-21 00:05: both 12-19 "明天..." loops (new & legacy) are expired; plain loop stays active
    const at1221_0005 = new Date(2026, 11, 21, 0, 5, 0).getTime();
    const active1221 = store.listActiveOpenLoops(at1221_0005, 10);
    assert.deepEqual(
      active1221.map((x) => x.summary),
      ["有空整理一下老照片"]
    );

    // At 12-24 09:00 (4d23h): plain loop still active; at 12-24 10:01 (5d+1m): expired
    const at4d23h = created1219 + 5 * dayMs - 60 * 60 * 1000;
    assert.equal(store.listActiveOpenLoops(at4d23h, 10).length, 1);
    const at5d1m = created1219 + 5 * dayMs + 60 * 1000;
    assert.equal(store.listActiveOpenLoops(at5d1m, 10).length, 0);
  } finally {
    store.close();
  }
});

test("v0.2.30 (5): recentEvents and wake-loop/tick log record truncated activity; _syncPresence warns when writePresenceFile skips or fails", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0230-obs-"));
  const store = new SessionStore(":memory:");
  try {
    const logger = makeSilentLogger();
    const longActivity =
      "在窗边一边泡着刚拆封的岩茶一边慢慢翻看上个月拍的银杏照片顺便把桌角收拾干净准备待会儿看书";
    assert.ok(longActivity.length > MAX_WAKE_EVENT_ACTIVITY_CHARS);

    // 5a. Read-only PrivateWorkspace triggers warn in _syncPresence
    const roWorkspace = new PrivateWorkspace({
      getConfig: () => ({
        sharedWorkspaceReadOnly: true,
        dir: path.join(tmpDir, "private"),
        presencePath: path.join(tmpDir, "presence.json"),
      }),
      projectRoot: tmpDir,
    });

    const ledgerPath = path.join(tmpDir, "wake-ledger.json");
    const noon = new Date("2026-12-20T16:00:00+08:00").getTime();
    const worker = new WakeLoopWorker({
      store,
      privateWorkspace: roWorkspace,
      ledgerPath,
      llmRouter: /** @type {any} */ ({
        complete: async () => ({
          content: JSON.stringify({
            action: "SILENT",
            activity: longActivity,
            next_wake_minutes: 50,
          }),
        }),
      }),
      getRuntimeConfig: () => makeRuntimeConfig(),
      userId: "u_obs",
      nowFn: () => noon,
      randomFn: () => 0.1,
      logger,
    });

    await worker.tick(noon);

    // Verify recentEvents has truncated activity <= 40 chars
    const status = worker.getWakeStatus(noon);
    assert.equal(status.recentEvents.length, 1);
    const ev = status.recentEvents[0];
    assert.ok(typeof ev.activity === "string" && ev.activity.length > 0);
    assert.ok(ev.activity.length <= MAX_WAKE_EVENT_ACTIVITY_CHARS);
    assert.ok(ev.activity.startsWith("在窗边一边泡着刚拆封的岩茶"));

    // Verify wake-ledger.json persisted the activity field
    const persisted = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    assert.equal(persisted.users.u_obs.recentEvents[0].activity, ev.activity);

    // Verify wake-loop/tick log line contains truncated activity
    const tickLog = logger.infos.find((l) => l.includes("wake-loop/tick"));
    assert.ok(tickLog, "expected wake-loop/tick info log");
    assert.ok(
      tickLog.includes(`"activity":"${ev.activity}"`),
      `expected "activity" in tick log: ${tickLog}`
    );

    // Verify warn log was emitted because sharedWorkspaceReadOnly=true
    assert.ok(
      logger.warns.some((w) => w.includes("Skipped writing presence file")),
      `expected read-only presence skip warn, got: ${JSON.stringify(logger.warns)}`
    );

    // 5b. Non-read-only PrivateWorkspace returning { ok: false, error } (e.g., missing presencePath) also warns
    const logger2 = makeSilentLogger();
    const missingPathWorkspace = new PrivateWorkspace({
      getConfig: () => ({
        sharedWorkspaceReadOnly: false,
        dir: path.join(tmpDir, "private2"),
        presencePath: "",
      }),
      projectRoot: tmpDir,
    });
    const worker2 = new WakeLoopWorker({
      store,
      privateWorkspace: missingPathWorkspace,
      llmRouter: /** @type {any} */ ({ complete: async () => ({ content: "{}" }) }),
      getRuntimeConfig: () => makeRuntimeConfig(),
      userId: "u_obs_2",
      nowFn: () => noon,
      logger: logger2,
    });
    const ok = worker2._syncPresence("u_obs_2", "在书桌前整理笔记", "wake_loop", noon);
    assert.equal(ok, true);
    assert.ok(
      logger2.warns.some((w) => w.includes("Failed to write presence file")),
      `expected failed writePresenceFile warn, got: ${JSON.stringify(logger2.warns)}`
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
