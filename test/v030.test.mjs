// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const V030_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v030-test-"));
after(() => fs.rmSync(V030_TEST_TMP_DATA, { recursive: true, force: true }));

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { formatDepth2ClockLine, getBeijingDateParts } from "../src/core/clock.mjs";
import { formatSelfPulseHint, loadStaticPrefix } from "../src/core/prompt-slot.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import {
  InMemoryLogBuffer,
  PromptSnapshotStore,
  SelfInspector,
  createCapturingLogger,
} from "../src/core/self-inspector.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { CdpBrowserClient } from "../src/butler/cdp-browser.mjs";
import { NcmPlaylistClient } from "../src/butler/ncm-client.mjs";
import {
  WakeLoopWorker,
  isQuietHours,
  computeNextMorningWakeAt,
  isBeijingBedtimeWindow,
  buildWakePromptContext,
  formatRecentChatLinesForWake,
} from "../src/worker/wake-loop.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";

const PROJECT_ROOT = path.resolve(".");
const MINUTE_MS = 60 * 1000;

function makeTempDir(prefix = "xc-v030-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRuntimeConfig(wakeOverrides = {}, extra = {}) {
  return /** @type {any} */ ({
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "sk-secret-chat-key-do-not-leak",
        model: "deepseek-chat",
        temperature: 0.75,
        stripHistoryThinking: true,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "sk-secret-worker-key-do-not-leak",
        model: "deepseek-worker",
        temperature: 0.3,
      },
    },
    session: { unifiedConversation: true },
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
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
      maxLingeringNotes: 2,
      lingeringNoteTtlDays: 7,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "",
      outboundTtsEnabled: false,
    },
    wakeLoop: {
      enabled: true,
      modelProfile: "chat",
      temperature: 0.7,
      recentChatTurns: 10,
      maxToolRounds: 5,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 240,
      activeChatSkipMinutes: 10,
      collisionRescheduleMinMinutes: 45,
      collisionRescheduleMaxMinutes: 75,
      quietHoursRespectSelfSchedule: true,
      maxProactivePerDay: 10,
      quietStartHour: 0,
      quietEndHour: 8,
      quietWakeMinute: 0,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
      ...wakeOverrides,
    },
    butler: {
      enabled: true,
      allowedReadDirs: [],
      inboxDir: path.join(V030_TEST_TMP_DATA, "inbox"),
      outputDir: path.join(V030_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
    ...extra,
  });
}

test("v0.3.0 (1): onUserMessage() never defers/rewrites autoNextWakeAt or customWake, and legacy runtime.json cooldown fields stay compatible", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  // Backward compatibility: legacy runtime.json with cooldownMinMinutes/cooldownMaxMinutes/cooldownMinutes still validates cleanly
  const legacyCfg = makeRuntimeConfig({
    cooldownMinutes: 30,
    cooldownMinMinutes: 25,
    cooldownMaxMinutes: 45,
  });
  assert.equal(validateRuntimeConfig(legacyCfg).ok, true);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(validateRuntimeConfig(exampleCfg).ok, true);
  assert.equal(exampleCfg.wakeLoop.modelProfile, "chat");
  assert.equal(exampleCfg.wakeLoop.recentChatTurns, 10);
  assert.equal(exampleCfg.wakeLoop.maxToolRounds, 5);
  assert.equal(exampleCfg.wakeLoop.activeChatSkipMinutes, 10);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMinMinutes, 45);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMaxMinutes, 75);
  assert.equal(exampleCfg.wakeLoop.quietStartHour, 0);
  assert.equal(exampleCfg.wakeLoop.quietEndHour, 8);

  const tmpDir = makeTempDir("xc-v030-onuser-");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig();
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "SILENT",
        activity: "翻书",
        next_wake_minutes: 60,
      }),
    }),
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-zero-interfere",
    ledgerPath,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const t0 = new Date("2026-12-21T14:00:00+08:00").getTime();
    const w1 = await worker.tick(t0);
    assert.equal(w1.decision, "SILENT");
    const plannedAutoAt = t0 + 60 * MINUTE_MS;
    assert.equal(w1.nextWakeAt, plannedAutoAt);

    // User messages repeatedly at 14:10, 14:40, 14:55 -> NEVER modifies autoNextWakeAt or next_wake_at!
    for (const mins of [10, 40, 55]) {
      const ts = t0 + mins * MINUTE_MS;
      const st = worker.onUserMessage("u-zero-interfere", ts, { userText: `消息 ${mins}` });
      assert.equal(st.last_msg_at, ts);
      assert.equal(st.last_proactive_unread, false);
      assert.equal(st.next_wake_at, plannedAutoAt);
      const status = worker.getWakeStatus(ts, "u-zero-interfere");
      assert.equal(status.nextWakeAt, plannedAutoAt);
      assert.equal(status.autoDeferredByInbound, false);
    }

    // Clock line & selfPulse distinguish only 自动 vs 自排 (never 顺延)
    const clockAuto = formatDepth2ClockLine({
      nowMs: t0 + 55 * MINUTE_MS,
      nextWakeAt: plannedAutoAt,
      nextWakeSource: "auto",
      wakeEnabled: true,
    });
    assert.ok(clockAuto.includes("自动"));
    assert.equal(clockAuto.includes("顺延"), false);
    const pulseAuto = formatSelfPulseHint({
      wakeEnabled: true,
      nextWakeAt: plannedAutoAt,
      nextWakeSource: "auto",
    });
    assert.ok(pulseAuto.includes("(自动)"));
    assert.equal(pulseAuto.includes("顺延"), false);

    // Self customWake is also never modified by onUserMessage
    const setRes = worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 20, note: "提醒喝水" },
      { now: t0 + 55 * MINUTE_MS }
    );
    assert.equal(setRes.ok, true);
    const customTarget = setRes.effectiveScheduledAt;
    worker.onUserMessage("u-zero-interfere", t0 + 58 * MINUTE_MS, { userText: "继续聊" });
    const stSelf = worker.getWakeStatus(t0 + 58 * MINUTE_MS, "u-zero-interfere");
    assert.equal(stSelf.nextWakeSource, "self");
    assert.equal(stSelf.nextWakeAt, customTarget);
    assert.equal(stSelf.customWake?.note, "提醒喝水");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.0 (2): active-chat collision (< activeChatSkipMinutes) emits single chat_collision_skip and pushes next beat 45-75m without per-minute spam; non-active wakes on time; self is exempt", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({
    activeChatSkipMinutes: 10,
    collisionRescheduleMinMinutes: 45,
    collisionRescheduleMaxMinutes: 75,
  });
  let llmCalls = 0;
  const spoken = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async () => {
      llmCalls += 1;
      return {
        content: JSON.stringify({
          action: "SPEAK",
          activity: "在窗边泡茶",
          next_wake_minutes: 60,
          message: "茶刚泡好，香味飘满屋子了。",
        }),
      };
    },
  });

  // randomFn returns 0.5 -> 45 + floor(0.5 * 31) = 60 minutes
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-collision",
    randomFn: () => 0.5,
    onProactiveSpeak: async (act) => {
      spoken.push(act.text);
      return true;
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const t0 = new Date("2026-12-21T14:00:00+08:00").getTime();
    // Seed an auto wake due at 15:00
    store.upsertWakeState({
      user_id: "u-collision",
      activity: "看书",
      last_wake_at: t0,
      next_wake_at: t0 + 60 * MINUTE_MS,
      last_msg_at: t0,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-21",
      proactive_count_today: 0,
      last_proactive_unread: false,
      updated_at: t0,
    });

    // User chats at 14:55 (5m before 15:00 -> active chat!)
    worker.onUserMessage("u-collision", t0 + 55 * MINUTE_MS, { userText: "正在热聊" });

    // At 15:00 -> single chat_collision_skip, advances nextWakeAt by 60m to 16:00 (0 LLM calls)
    const rSkip = await worker.tick(t0 + 60 * MINUTE_MS);
    assert.equal(rSkip.decision, "SKIP_CHAT_COLLISION");
    assert.equal(llmCalls, 0);
    assert.equal(rSkip.nextWakeAt, t0 + 120 * MINUTE_MS);
    assert.equal(worker.getWakeStatus(t0 + 60 * MINUTE_MS).lastWakeOutcome, "chat_collision_skip");

    // Polling every minute from 15:01 to 15:05 -> all SKIP_NOT_DUE (zero spam!)
    for (let m = 61; m <= 65; m += 1) {
      const rPoll = await worker.tick(t0 + m * MINUTE_MS);
      assert.equal(rPoll.decision, "SKIP_NOT_DUE");
    }
    const skipEvents = worker
      .getWakeStatus(t0 + 65 * MINUTE_MS)
      .recentEvents.filter((e) => e.outcome === "chat_collision_skip");
    assert.equal(skipEvents.length, 1);

    // At 16:00 (last user message was 65m ago >= 10m) -> wakes right on time!
    const rWake = await worker.tick(t0 + 120 * MINUTE_MS);
    assert.equal(rWake.decision, "SPEAK");
    assert.equal(llmCalls, 1);
    assert.equal(spoken.length, 1);

    // Self customWake is EXEMPT from activeChatSkipMinutes even if user spoke 1m ago
    worker.onUserMessage("u-collision", t0 + 125 * MINUTE_MS, { userText: "五分钟后提醒我" });
    worker.handleSelfSchedule(
      { action: "set", minutesFromNow: 5, note: "提醒关火" },
      { now: t0 + 125 * MINUTE_MS }
    );
    worker.onUserMessage("u-collision", t0 + 129 * MINUTE_MS, { userText: "还在聊" });
    const rSelf = await worker.tick(t0 + 130 * MINUTE_MS);
    assert.equal(rSelf.decision, "SPEAK");
    assert.equal(llmCalls, 2);
  } finally {
    store.close();
  }
});

test("v0.3.0 (3): isQuietHours() handles 0..8 and 23..8 accurately; Beijing 22:00-23:50 injects neutral bedtime choice hint unless sleep-locked", async () => {
  // Same-day 00:00-08:00
  assert.equal(isQuietHours(new Date("2026-12-21T00:00:00+08:00").getTime(), 0, 8, 0), true);
  assert.equal(isQuietHours(new Date("2026-12-21T03:30:00+08:00").getTime(), 0, 8, 0), true);
  assert.equal(isQuietHours(new Date("2026-12-21T07:59:00+08:00").getTime(), 0, 8, 0), true);
  assert.equal(isQuietHours(new Date("2026-12-21T08:00:00+08:00").getTime(), 0, 8, 0), false);
  assert.equal(isQuietHours(new Date("2026-12-21T23:30:00+08:00").getTime(), 0, 8, 0), false);

  // computeNextMorningWakeAt at 03:30 under 0..8 -> same day 08:00 (not next day!)
  const early0330 = new Date("2026-12-21T03:30:00+08:00").getTime();
  const morning0800 = computeNextMorningWakeAt(early0330, 0, 8, 0);
  const mp = getBeijingDateParts(morning0800);
  assert.equal(mp?.day, 21);
  assert.equal(mp?.hour, 8);
  assert.equal(mp?.minute, 0);

  // Cross-midnight 23:00-08:00
  assert.equal(isQuietHours(new Date("2026-12-21T22:59:00+08:00").getTime(), 23, 8, 0), false);
  assert.equal(isQuietHours(new Date("2026-12-21T23:00:00+08:00").getTime(), 23, 8, 0), true);
  assert.equal(isQuietHours(new Date("2026-12-22T02:00:00+08:00").getTime(), 23, 8, 0), true);
  assert.equal(isQuietHours(new Date("2026-12-22T08:00:00+08:00").getTime(), 23, 8, 0), false);

  // Beijing bedtime window 22:00 - 23:50 (UTC+8 explicit ISO timestamps)
  const bj2159 = Date.parse("2026-12-21T21:59:00+08:00");
  const bj2200 = Date.parse("2026-12-21T22:00:00+08:00");
  const bj2315 = Date.parse("2026-12-21T23:15:00+08:00");
  const bj2350 = Date.parse("2026-12-21T23:50:00+08:00");
  const bj2351 = Date.parse("2026-12-21T23:51:00+08:00");
  assert.equal(isBeijingBedtimeWindow(bj2159), false);
  assert.equal(isBeijingBedtimeWindow(bj2200), true);
  assert.equal(isBeijingBedtimeWindow(bj2315), true);
  assert.equal(isBeijingBedtimeWindow(bj2350), true);
  assert.equal(isBeijingBedtimeWindow(bj2351), false);

  // End-to-end: at Beijing 22:30 without sleep lock -> bedtime hint injected; after user says "晚安" -> SKIP_SLEEP_LOCK
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig({ quietStartHour: 0, quietEndHour: 8 });
  const captured = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async (_role, messages) => {
      captured.push(messages);
      return {
        content: JSON.stringify({ action: "SILENT", activity: "看晚间散文", next_wake_minutes: 30 }),
      };
    },
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-bedtime",
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const bj2230 = Date.parse("2026-12-21T22:30:00+08:00");
    await worker.tick(bj2230);
    assert.equal(captured.length, 1);
    assert.match(String(captured[0][1].content), /夜深提醒/);
    assert.match(String(captured[0][1].content), /道声晚安/);
    assert.match(String(captured[0][1].content), /不强求、不打卡/);

    // User says goodnight at 22:45 -> triggers dynamic sleep lock
    const bj2245 = Date.parse("2026-12-21T22:45:00+08:00");
    worker.onUserMessage("u-bedtime", bj2245, { userText: "困了，我先睡了晚安" });
    const bj2310 = Date.parse("2026-12-21T23:10:00+08:00");
    const lockedRes = await worker.tick(bj2310);
    assert.equal(lockedRes.decision, "SKIP_SLEEP_LOCK");
    assert.equal(captured.length, 1, "sleep lock must prevent LLM call");
  } finally {
    store.close();
  }
});

test("v0.3.0 (4): background wake loads persona-core.md prefix on chat modelProfile, injects timestamped pure chat (stripped <think>/base64), and lists private workspace filenames without body", async () => {
  const tmpDir = makeTempDir("xc-v030-eyes-");
  const privDir = path.join(tmpDir, "private");
  const store = new SessionStore(":memory:");
  const privateWorkspace = new PrivateWorkspace({
    getConfig: () => ({
      dir: privDir,
      sharedWorkspaceReadOnly: false,
      subdirs: { notebook: "本子", scrapbook: "剪贴本", diary: "日记" },
    }),
    getStickersDir: () => path.join(tmpDir, "stickers"),
    projectRoot: tmpDir,
  });
  privateWorkspace.ensureStructure();
  fs.writeFileSync(
    path.join(privDir, "本子", "随笔本.md"),
    "绝密本子正文内容_DO_NOT_INJECT_DIRECTLY",
    "utf8"
  );

  // Seed active session messages with <think>, <tool_call>, and data:image base64
  const sess = store.createSession("u-eyes", Date.parse("2026-12-21T13:00:00+08:00"));
  store.appendMessage(
    sess.session_id,
    "user",
    "我下午三点要去开个评审会 data:image/png;base64,AAAAABBBBBCCCCC",
    Date.parse("2026-12-21T13:10:00+08:00")
  );
  store.appendMessage(
    sess.session_id,
    "assistant",
    "<think>内部思考绝不能出现</think><tool_call>{\"name\":\"ask_butler\"}</tool_call>好呀，开会顺利，忙完跟我说。",
    Date.parse("2026-12-21T13:11:00+08:00")
  );

  // Pure formatter check
  const formattedLines = formatRecentChatLinesForWake(store.getSessionMessages(sess.session_id));
  assert.equal(formattedLines.length, 2);
  assert.match(formattedLines[0], /^\[12-21 13:10\] 对方：我下午三点要去开个评审会 \[图片\]$/);
  assert.match(formattedLines[1], /^\[12-21 13:11\] 你：好呀，开会顺利，忙完跟我说。$/);
  assert.equal(formattedLines.join("\n").includes("内部思考绝不能出现"), false);
  assert.equal(formattedLines.join("\n").includes("AAAAABBBBBCCCCC"), false);

  const staticLoaded = loadStaticPrefix({
    coreMdPath: path.join(PROJECT_ROOT, "config", "persona-core.sample.md"),
    hostManualPath: path.join(PROJECT_ROOT, "config", "host-manual.md"),
    fewShotPath: path.join(PROJECT_ROOT, "config", "few-shots.json"),
  });
  assert.ok(staticLoaded.coreMd.length > 20);

  const cfg = makeRuntimeConfig({ modelProfile: "chat", recentChatTurns: 10 });
  /** @type {Array<{ role: string, messages: any[] }>} */
  const calls = [];
  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async (role, messages) => {
      calls.push({ role, messages });
      return {
        content: JSON.stringify({ action: "SILENT", activity: "泡茶看书", next_wake_minutes: 90 }),
      };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-eyes",
    personaCoreText: staticLoaded.coreMd,
    privateWorkspace,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    await worker.tick(Date.parse("2026-12-21T15:30:00+08:00"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].role, "chat");
    // Static system prefix is persona-core, NOT mechanical decision-maker
    assert.equal(calls[0].messages[0].role, "system");
    assert.equal(calls[0].messages[0].content, staticLoaded.coreMd.trim());
    assert.equal(String(calls[0].messages[0].content).includes("无状态自唤醒决策器"), false);

    // User prompt has timestamped recent chat & private filename (but NOT private file body!)
    const userMsg = String(calls[0].messages[1].content);
    assert.match(userMsg, /\[12-21 13:10\] 对方：我下午三点要去开个评审会/);
    assert.match(userMsg, /\[12-21 13:11\] 你：好呀，开会顺利，忙完跟我说。/);
    assert.equal(userMsg.includes("内部思考绝不能出现"), false);
    assert.match(userMsg, /本子\/随笔本\.md/);
    assert.equal(userMsg.includes("绝密本子正文内容_DO_NOT_INJECT_DIRECTLY"), false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.0 (5): all 5 background wake tool categories run in multi-step loop, enforce every redline, cap rounds cleanly, leave 0 pollution in messages, and log sanitized toolCalls", async () => {
  const tmpDir = makeTempDir("xc-v030-tools-");
  const booksDir = path.join(tmpDir, "books");
  const privDir = path.join(tmpDir, "private");
  const butlerReadDir = path.join(tmpDir, "butler-read");
  const archivesDir = path.join(butlerReadDir, "archives", "legacy-dsh");
  const clearedDir = path.join(butlerReadDir, "cleared-backups");
  fs.mkdirSync(booksDir, { recursive: true });
  fs.mkdirSync(archivesDir, { recursive: true });
  fs.mkdirSync(clearedDir, { recursive: true });

  fs.writeFileSync(
    path.join(archivesDir, "2026-08.md"),
    "<!-- src:dsh session:sess-old-1 ts_start:2026-08-01 ts_end:2026-08-01 -->\n## 2026-08-01\n用户：夏天喝冰绿豆汤最舒服了。\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(clearedDir, "bk_secret_001.json"),
    JSON.stringify({ secret: "CLEARED_BACKUP_FORBIDDEN_BODY" }),
    "utf8"
  );

  const store = new SessionStore(":memory:");
  const mainSess = store.createSession("u-tools", Date.parse("2026-12-21T10:00:00+08:00"));
  store.appendMessage(mainSess.session_id, "user", "我出门买菜啦", Date.parse("2026-12-21T10:00:00+08:00"));

  // 1) Books
  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: booksDir }),
    projectRoot: tmpDir,
  });
  bookLibrary.ingestUpload(
    Buffer.from("第一章 秋风\n\n秋风吹过梧桐叶，窗台上的茶杯还冒着热气。\n\n第二段慢慢展开。", "utf8"),
    "秋日散记.txt"
  );

  // 2) Read-only CDP Browser (real SSRF block + mocked public snapshot)
  const cdpBrowser = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222", allowPrivateHosts: false }),
  });
  // Stub snapshotPage for public page test while keeping real SSRF check in openUrl
  cdpBrowser.snapshotPage = async () => ({
    ok: true,
    tabId: "t1",
    url: "https://example.org/essay",
    title: "秋日随笔",
    text: "网页正文秘密片段_WEBPAGE_BODY_NEVER_IN_LOG",
    totalChars: 24,
    truncated: false,
    links: [],
  });

  // 3) Locked NCM Playlist client (add-only, single playlist, dedup store)
  const ncmEnvPath = path.join(tmpDir, "ncm.env");
  fs.writeFileSync(ncmEnvPath, 'NCM_COOKIE="MUSIC_U=secret_cookie_val_999999"\n', "utf8");
  const ncmRecPath = path.join(tmpDir, "ncm-recommended.json");
  const ncmClient = new NcmPlaylistClient({
    getNcmConfig: () => ({
      enabled: true,
      apiBase: "http://127.0.0.1:4000",
      targetPlaylistId: "900001002",
      envFile: ncmEnvPath,
      recommendedStorePath: ncmRecPath,
      timeoutMs: 5000,
    }),
    projectRoot: tmpDir,
    fetchImpl: /** @type {any} */ (async (url) => {
      const u = String(url);
      const makeRes = (body) => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(body),
        json: async () => body,
      });
      if (u.includes("/playlist/track/all")) {
        return makeRes({
          code: 200,
          songs: [{ id: 1001, name: "老歌", ar: [{ name: "歌手A" }], al: { name: "专辑" } }],
        });
      }
      if (u.includes("/cloudsearch") || u.includes("/search")) {
        return makeRes({
          code: 200,
          result: { songs: [{ id: 2002, name: "晴天", ar: [{ name: "周杰伦" }], al: { name: "叶惠美" } }] },
        });
      }
      if (u.includes("/playlist/tracks")) {
        return makeRes({ status: 200, body: { code: 200 } });
      }
      return { ok: false, status: 404, text: async () => "{}", json: async () => ({}) };
    }),
    logger: { info() {}, warn() {}, error() {} },
  });

  // 4) Private Workspace (start read-only to test block, then toggle writable)
  let sharedReadOnly = true;
  const privateWorkspace = new PrivateWorkspace({
    getConfig: () => ({
      dir: privDir,
      sharedWorkspaceReadOnly: sharedReadOnly,
      subdirs: { notebook: "本子", scrapbook: "剪贴本", diary: "日记" },
    }),
    getStickersDir: () => path.join(tmpDir, "stickers"),
    projectRoot: tmpDir,
  });
  privateWorkspace.ensureStructure();

  // 5) Read-only Memory & Archives via mcpBus
  const memoryClient = /** @type {any} */ ({
    recallWithStatus: async () => ({
      ok: true,
      configured: true,
      items: [],
      records: [
        {
          id: "m1",
          date: "2026-05-01",
          canExpressExactDate: true,
          hasEventDate: true,
          body: "一起去植物园看郁金香",
        },
        {
          id: "m2",
          date: "2026-06-01",
          recordedDate: "2026-06-02",
          canExpressExactDate: false,
          timePrecision: "approx",
          body: "聊过想买手冲壶",
        },
        {
          id: "m3",
          date: "2026-04-01",
          canExpressExactDate: true,
          isSuperseded: true,
          body: "旧的已替代记忆_MUST_BE_FILTERED",
        },
      ],
    }),
    listMemories: async () => ({
      ok: true,
      configured: true,
      total: 1,
      items: [{ id: "m1", date: "2026-05-01", canExpressExactDate: true, title: "植物园郁金香" }],
    }),
  });

  const cfg = makeRuntimeConfig(
    { maxToolRounds: 6 },
    {
      butler: {
        enabled: true,
        allowedReadDirs: [butlerReadDir],
        inboxDir: path.join(tmpDir, "inbox"),
        outputDir: path.join(tmpDir, "out"),
        mcpServers: [],
      },
    }
  );
  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => cfg.butler,
    bookLibrary,
    memoryClient,
    store,
    privateWorkspace,
    cdpBrowser,
    ncmClient,
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  const logBuffer = new InMemoryLogBuffer();
  const snapshotStore = new PromptSnapshotStore();
  const logger = createCapturingLogger({ info() {}, warn() {}, error() {} }, logBuffer);

  /** @type {Array<{ round: number, messages: any[], tools: any }>} */
  const llmTrace = [];
  let roundSeq = 0;

  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async (_role, messages, opts) => {
      roundSeq += 1;
      llmTrace.push({ round: roundSeq, messages: structuredClone(messages), tools: opts?.tools });

      if (roundSeq === 1) {
        // Round 1: read book + SSRF attempt + browser snapshot (real nested LlmToolCall shape per types.mjs:479-486)
        return {
          content: "",
          toolCalls: [
            { id: "c1", type: "function", function: { name: "read_book_passage", arguments: JSON.stringify({ book: "秋日散记", paragraphs: 1 }) } },
            { id: "c2", type: "function", function: { name: "browser_open", arguments: JSON.stringify({ url: "http://127.0.0.1:8080/admin" }) } },
            { id: "c3", type: "function", function: { name: "browser_snapshot", arguments: JSON.stringify({}) } },
          ],
        };
      }
      if (roundSeq === 2) {
        // Round 2: NCM forbidden del + foreign playlist + legal add
        return {
          content: "",
          toolCalls: [
            { id: "c4", type: "function", function: { name: "ncm_add_songs", arguments: JSON.stringify({ op: "del", songIds: ["1001"] }) } },
            { id: "c5", type: "function", function: { name: "ncm_add_songs", arguments: JSON.stringify({ playlistId: "999999999", songIds: ["2002"] }) } },
            { id: "c6", type: "function", function: { name: "ncm_add_songs", arguments: JSON.stringify({ songs: [{ id: "2002", name: "晴天", artists: ["周杰伦"] }] }) } },
          ],
        };
      }
      if (roundSeq === 3) {
        // Round 3: Private workspace traversal + read-only block (while sharedReadOnly=true)
        return {
          content: "",
          toolCalls: [
            { id: "c7", type: "function", function: { name: "read_private_note", arguments: JSON.stringify({ relPath: "../../.env" }) } },
            { id: "c8", type: "function", function: { name: "append_private_note", arguments: JSON.stringify({ target: "diary", content: "只读锁测试" }) } },
          ],
        };
      }
      if (roundSeq === 4) {
        // Round 4: Now flip sharedReadOnly=false and test legal diary append + memory recall + archives + cleared-backups block
        sharedReadOnly = false;
        return {
          content: "",
          toolCalls: [
            { id: "c9", type: "function", function: { name: "append_private_note", arguments: JSON.stringify({ target: "diary", content: "私密日记正文_DIARY_BODY_NEVER_IN_LOG" }) } },
            { id: "c10", type: "function", function: { name: "memory_recall", arguments: JSON.stringify({ query: "郁金香" }) } },
            { id: "c11", type: "function", function: { name: "search_archives", arguments: JSON.stringify({ query: "绿豆汤" }) } },
            { id: "c12", type: "function", function: { name: "search_archives", arguments: JSON.stringify({ query: "FORBIDDEN", subDir: "cleared-backups" }) } },
          ],
        };
      }
      // Round 5: Final JSON close (with stray <think> to test stripping)
      return {
        content: `<think>内部独白绝不落库</think>{"action":"SPEAK","activity":"翻《秋日散记》顺手加了首歌","next_wake_minutes":75,"message":"刚翻到一段写秋风梧桐的句子，顺手往歌单里加了首《晴天》。"}`,
      };
    },
  });

  const spoken = [];
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-tools",
    personaCoreText: "你是助手。",
    bookLibrary,
    cdpBrowser,
    ncmClient,
    privateWorkspace,
    memoryClient,
    mcpBus,
    ledgerPath,
    snapshotStore,
    onProactiveSpeak: async (act) => {
      spoken.push(act.text);
      return true;
    },
    logger,
  });

  try {
    const tWake = Date.parse("2026-12-21T14:00:00+08:00");
    const res = await worker.tick(tWake);
    assert.equal(res.decision, "SPEAK");
    assert.equal(spoken.length, 1);
    assert.match(spoken[0], /秋风梧桐/);

    // Verify main chat messages table has ZERO tool traces, thinking, webpage text, or diary body!
    const mainMsgs = store.getSessionMessages(mainSess.session_id);
    assert.equal(mainMsgs.length, 1, "background wake must NEVER write tool traces or thinking into messages table");
    assert.equal(mainMsgs[0].content, "我出门买菜啦");

    // Inspect all tool results delivered to LLM in round 5 conversation
    const toolMsgs = llmTrace[4].messages.filter((m) => m.role === "tool");
    const byId = Object.fromEntries(toolMsgs.map((m) => [m.tool_call_id, String(m.content)]));

    // ① Book read succeeded & advanced bookmark
    assert.match(byId.c1, /秋风吹过梧桐叶/);
    assert.equal(bookLibrary.listBooks()[0].bookmark.paragraph_index, 1);

    // ② Browser SSRF blocked & snapshot succeeded
    assert.match(byId.c2, /拒绝|内网|禁止|私网|blocked|private|loopback/i);
    assert.match(byId.c3, /WEBPAGE_BODY_NEVER_IN_LOG/);

    // ③ NCM blocked del & foreign playlist, succeeded on locked playlist
    assert.match(byId.c4, /拒绝|严禁删除/);
    assert.match(byId.c5, /拒绝|硬锁/);
    assert.match(byId.c6, /已追加|晴天/);

    // ④ Private workspace blocked traversal & sharedWorkspaceReadOnly=true, succeeded when writable
    assert.match(byId.c7, /拒绝/);
    assert.match(byId.c8, /拒绝|只读/);
    assert.match(byId.c9, /已追加写入/);

    // ⑤ Memory forced old-story date header, never faked imprecise date, filtered superseded; archives hit & cleared-backups rejected
    assert.match(byId.c10, /\[旧事 · 2026-05-01 · 这是旧事，不是眼下的事\]/);
    assert.match(byId.c10, /具体发生日未精确）\s*·\s*这是旧事，不是眼下的事/);
    assert.equal(byId.c10.includes("OLD_"), false);
    assert.equal(byId.c10.includes("MUST_BE_FILTERED"), false);
    assert.match(byId.c11, /冰绿豆汤/);
    assert.match(byId.c12, /拒绝|cleared-backups/i);

    // Observability: ledger, logs, snapshotStore, and SelfInspector record sanitized toolCalls & NEVER leak bodies/secrets
    const ledgerDiskText = fs.readFileSync(ledgerPath, "utf8");
    const status = worker.getWakeStatus(tWake + MINUTE_MS);
    assert.ok(status.lastWakeToolCalls.includes("read_book_passage×1"));
    assert.ok(status.lastWakeToolCalls.includes("ncm_add_songs×3"));
    assert.ok(status.lastWakeToolCalls.includes("append_private_note×2"));
    assert.equal(ledgerDiskText.includes("WEBPAGE_BODY_NEVER_IN_LOG"), false);
    assert.equal(ledgerDiskText.includes("DIARY_BODY_NEVER_IN_LOG"), false);
    assert.equal(ledgerDiskText.includes("secret_cookie_val_999999"), false);
    assert.equal(ledgerDiskText.includes("sk-secret-chat-key"), false);

    const inspector = new SelfInspector({
      projectRoot: PROJECT_ROOT,
      getRuntimeConfig: () => cfg,
      store,
      wakeLoop: worker,
      logBuffer,
      snapshotStore,
    });
    const snapRes = inspector.inspect({ action: "prompt_snapshot", kind: "wake" });
    assert.equal(snapRes.ok, true);
    assert.ok(Array.isArray(snapRes.wake) && snapRes.wake.length === 1);
    assert.ok(snapRes.wake[0].toolCalls.includes("read_book_passage×1"));
    const snapJson = JSON.stringify(snapRes);
    assert.equal(snapJson.includes("WEBPAGE_BODY_NEVER_IN_LOG"), false);
    assert.equal(snapJson.includes("DIARY_BODY_NEVER_IN_LOG"), false);

    const logsRes = inspector.inspect({ action: "logs", query: "read_book_passage" });
    assert.equal(logsRes.ok, true);
    assert.ok(logsRes.items.length >= 1);
    const logsJson = JSON.stringify(logsRes);
    assert.equal(logsJson.includes("WEBPAGE_BODY_NEVER_IN_LOG"), false);
    assert.equal(logsJson.includes("DIARY_BODY_NEVER_IN_LOG"), false);
    assert.equal(logsJson.includes("secret_cookie_val_999999"), false);

    const ledgerRes = inspector.inspect({ action: "wake_ledger" });
    assert.equal(ledgerRes.ok, true);
    assert.ok(ledgerRes.status.lastWakeToolCalls.includes("memory_recall×1"));

    // Verify maxToolRounds cap: when LLM keeps issuing tools past maxToolRounds=2, final call disables tools (tools === undefined)
    const capCfg = makeRuntimeConfig({ maxToolRounds: 2 });
    /** @type {Array<{ hasTools: boolean }>} */
    const capCalls = [];
    const capRouter = new LlmRouter(() => capCfg, {
      mockResponder: async (_role, _msgs, opts) => {
        capCalls.push({ hasTools: Array.isArray(opts?.tools) && opts.tools.length > 0 });
        if (capCalls.length <= 2) {
          return {
            content: "",
            toolCalls: [{ id: `cap_${capCalls.length}`, type: "function", function: { name: "list_books", arguments: "{}" } }],
          };
        }
        return {
          content: JSON.stringify({ action: "SILENT", activity: "合上书休息", next_wake_minutes: 60 }),
        };
      },
    });
    const capWorker = new WakeLoopWorker({
      store,
      llmRouter: capRouter,
      getRuntimeConfig: () => capCfg,
      userId: "u-cap-rounds",
      bookLibrary,
      logger: { info() {}, warn() {}, error() {} },
    });
    const capRes = await capWorker.tick(tWake + 2 * MINUTE_MS);
    assert.equal(capRes.decision, "SILENT");
    assert.equal(capCalls.length, 3);
    assert.equal(capCalls[0].hasTools, true);
    assert.equal(capCalls[1].hasTools, true);
    assert.equal(capCalls[2].hasTools, false, "call after maxToolRounds must disable tools to force JSON close");
  } finally {
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.0 (6): main chat keeps exact 3 light tools unchanged, WebUI supports chat_collision_skip & background action summary with zero external CDN, and host-manual.md synced", async () => {
  const store = new SessionStore(":memory:");
  const cfg = makeRuntimeConfig();
  /** @type {string[]} */
  let mainChatToolNames = [];

  const llmRouter = new LlmRouter(() => cfg, {
    mockResponder: async (_role, _msgs, opts) => {
      mainChatToolNames = (opts?.tools || []).map((t) => t.function.name);
      return { content: "我在呢，怎么啦？", usage: { prompt_tokens: 100 } };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => cfg,
    userId: "u-main-3tools",
    logger: { info() {}, warn() {}, error() {} },
  });
  const selfInspector = new SelfInspector({
    projectRoot: PROJECT_ROOT,
    getRuntimeConfig: () => cfg,
    store,
    wakeLoop,
  });
  const engine = new ChatEngine({
    staticConfig: /** @type {any} */ ({
      agentId: "assistant",
      userId: "u-main-3tools",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
      },
      ecosystem: { memory: { mode: "read_only" } },
    }),
    getRuntimeConfig: () => cfg,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: /** @type {any} */ ({
      recallAutoWithStatus: async () => ({ ok: true, configured: false, items: [], records: [] }),
    }),
    llmRouter,
    wakeLoop,
    selfInspector,
    butlerRunner: /** @type {any} */ ({ runTask: async () => ({ ok: true, summary: "" }) }),
  });

  try {
    await engine.handleInbound({
      eventId: "ev-3tools-1",
      channel: "webchat",
      channelChatId: "webchat:default",
      userId: "u-main-3tools",
      text: "午好呀",
      timestamp: Date.parse("2026-12-21T12:00:00+08:00"),
    });
    assert.deepEqual(
      mainChatToolNames.slice().sort(),
      ["ask_butler", "inspect_self", "my_wake_schedule"],
      "main chat MUST keep strictly the 3 light tools"
    );

    // WebUI HTML checks
    const html = renderWebChatHtml("assistant");
    assert.ok(html.includes("chat_collision_skip"));
    assert.ok(html.includes("聊天中跳过"));
    assert.ok(html.includes("wakeToolCallsRow"));
    assert.ok(html.includes("后台行动"));
    assert.equal(
      /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|cdnjs\.|fonts\.googleapis\.com)/i.test(html),
      false,
      "WebUI must contain zero external CDN references"
    );

    // host-manual.md v0.3.0 sync (natural first-person, no wake tool names leaked)
    const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
    assert.match(manual, /00:00`–`08:00/);
    assert.match(manual, /道声晚安/);
    assert.match(manual, /撞上正在热聊/);
    assert.equal(manual.includes("read_book_passage"), false);
    assert.equal(manual.includes("ncm_add_songs"), false);
    assert.equal(manual.includes("browser_snapshot"), false);
    assert.equal(manual.includes("memory_recall"), false);
  } finally {
    store.close();
  }
});

test("v0.3.1 (7): background wake preserves nested tool_calls through real normalizeToolCalls() and parseXmlToolCalls() across round 1/2 with system message", async () => {
  const tmpDir = makeTempDir("xc-v031-nested-tc-");
  const booksDir = path.join(tmpDir, "books");
  const privDir = path.join(tmpDir, "private");
  fs.mkdirSync(booksDir, { recursive: true });

  const store = new SessionStore(":memory:");
  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: booksDir }),
    projectRoot: tmpDir,
  });
  bookLibrary.ingestUpload(
    Buffer.from("第一章 冬日晴窗\n\n午后的阳光落在书页边缘，风吹得窗帘轻轻晃动。\n\n第二段续写。", "utf8"),
    "冬日手记.txt"
  );

  const privateWorkspace = new PrivateWorkspace({
    getConfig: () => ({
      dir: privDir,
      sharedWorkspaceReadOnly: false,
      subdirs: { notebook: "本子", scrapbook: "剪贴本", diary: "日记" },
    }),
    getStickersDir: () => path.join(tmpDir, "stickers"),
    projectRoot: tmpDir,
  });
  privateWorkspace.ensureStructure();
  const wrote = privateWorkspace.appendWhitelistEntry("notebook", "窗台上的绿萝又抽了一片新叶。", {
    now: new Date("2026-12-21T10:00:00+08:00").getTime(),
  });
  assert.equal(wrote.ok, true);
  assert.ok(wrote.filePath);
  const noteRelPath = path.relative(privDir, wrote.filePath).replace(/\\/g, "/");

  const cfg = makeRuntimeConfig({ maxToolRounds: 4 });
  const tWake = Date.parse("2026-12-21T14:30:00+08:00");

  try {
    // Part A: Real LlmRouter.complete() HTTP path -> executes real normalizeToolCalls() inside router.mjs
    /** @type {Array<{ messages: any[], tools?: any[] }>} */
    const httpRequests = [];
    const httpLogBuffer = new InMemoryLogBuffer();
    const httpLogger = createCapturingLogger({ info() {}, warn() {}, error() {} }, httpLogBuffer);
    let httpRound = 0;

    const httpRouter = new LlmRouter(() => cfg, {
      fetchImpl: /** @type {any} */ (async (_url, init) => {
        httpRound += 1;
        const body = JSON.parse(String(init?.body || "{}"));
        httpRequests.push(body);

        // Strict OpenAI-compatible validation simulating host HTTP 400 when function.name is missing or arguments is invalid JSON
        const hasSystem = Array.isArray(body.messages) && body.messages.some((m) => m.role === "system");
        assert.equal(hasSystem, true, `round ${httpRound} must carry system message`);
        for (const msg of body.messages) {
          if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
            for (const tc of msg.tool_calls) {
              if (tc?.type !== "function" || typeof tc?.function?.name !== "string" || !tc.function.name.trim()) {
                return new Response(JSON.stringify({ error: "missing function.name" }), { status: 400 });
              }
              if (typeof tc?.function?.arguments !== "string") {
                return new Response(JSON.stringify({ error: "arguments must be JSON string" }), { status: 400 });
              }
              try {
                JSON.parse(tc.function.arguments);
              } catch {
                return new Response(JSON.stringify({ error: "arguments must be valid JSON" }), { status: 400 });
              }
            }
          }
        }

        if (httpRound === 1) {
          return new Response(
            JSON.stringify({
              model: "deepseek-chat",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: "",
                    tool_calls: [
                      {
                        id: "call_real_book_1",
                        type: "function",
                        function: {
                          name: "read_book_passage",
                          arguments: JSON.stringify({ book: "冬日手记", paragraphs: 1 }),
                        },
                      },
                      {
                        id: "call_real_note_2",
                        type: "function",
                        function: {
                          name: "read_private_note",
                          arguments: JSON.stringify({ relPath: noteRelPath }),
                        },
                      },
                      {
                        id: "call_bad_json_3",
                        type: "function",
                        function: {
                          name: "read_book_passage",
                          arguments: '{"book":"冬日手记',
                        },
                      },
                      {
                        id: "call_empty_name_4",
                        type: "function",
                        function: {
                          name: "   ",
                          arguments: JSON.stringify({ book: "冬日手记" }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }

        return new Response(
          JSON.stringify({
            model: "deepseek-chat",
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    action: "SILENT",
                    activity: "翻看《冬日手记》和小本子",
                    next_wake_minutes: 60,
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }),
    });

    const httpWorker = new WakeLoopWorker({
      store,
      llmRouter: httpRouter,
      getRuntimeConfig: () => cfg,
      userId: "u-v031-http",
      personaCoreText: "你是助手。",
      bookLibrary,
      privateWorkspace,
      logger: httpLogger,
    });

    const httpRes = await httpWorker.tick(tWake);
    assert.equal(httpRes.decision, "SILENT");
    assert.equal(httpRequests.length, 2, "round 2 must succeed without HTTP 400");

    const r2Msgs = httpRequests[1].messages;
    const asstMsg = r2Msgs.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(asstMsg, "round 2 must contain assistant message with tool_calls");
    assert.equal(asstMsg.tool_calls.length, 3, "empty-name tool call must be filtered out before round 2");

    assert.deepEqual(asstMsg.tool_calls[0], {
      id: "call_real_book_1",
      type: "function",
      function: {
        name: "read_book_passage",
        arguments: JSON.stringify({ book: "冬日手记", paragraphs: 1 }),
      },
    });
    assert.deepEqual(asstMsg.tool_calls[1], {
      id: "call_real_note_2",
      type: "function",
      function: {
        name: "read_private_note",
        arguments: JSON.stringify({ relPath: noteRelPath }),
      },
    });
    assert.equal(asstMsg.tool_calls[2].id, "call_bad_json_3");
    assert.equal(asstMsg.tool_calls[2].type, "function");
    assert.equal(asstMsg.tool_calls[2].function.name, "read_book_passage");
    assert.doesNotThrow(() => JSON.parse(asstMsg.tool_calls[2].function.arguments));

    const r2ToolMsgs = r2Msgs.filter((m) => m.role === "tool");
    assert.equal(r2ToolMsgs.length, 3);
    assert.equal(r2ToolMsgs[0].tool_call_id, "call_real_book_1");
    assert.equal(r2ToolMsgs[0].name, "read_book_passage");
    assert.match(r2ToolMsgs[0].content, /午后的阳光落在书页边缘/);
    assert.equal(r2ToolMsgs[1].tool_call_id, "call_real_note_2");
    assert.equal(r2ToolMsgs[1].name, "read_private_note");
    assert.match(r2ToolMsgs[1].content, /窗台上的绿萝又抽了一片新叶/);
    assert.equal(r2ToolMsgs[2].tool_call_id, "call_bad_json_3");
    assert.equal(r2ToolMsgs[2].name, "read_book_passage");
    assert.match(r2ToolMsgs[2].content, /参数解析失败/);

    // Part B: Direct empty-name guard (even if mockResponder bypasses router.normalizeToolCalls)
    const emptyLogBuffer = new InMemoryLogBuffer();
    const emptyLogger = createCapturingLogger({ info() {}, warn() {}, error() {} }, emptyLogBuffer);
    /** @type {any[]} */
    const emptyTrace = [];
    const emptyRouter = new LlmRouter(() => cfg, {
      mockResponder: async (_role, messages) => {
        emptyTrace.push(structuredClone(messages));
        if (emptyTrace.length === 1) {
          return {
            content: "",
            toolCalls: /** @type {any} */ ([
              { id: "bad_empty_1", type: "function", function: { name: "", arguments: "{}" } },
              { id: "good_note_2", type: "function", function: { name: "read_private_note", arguments: JSON.stringify({ relPath: noteRelPath }) } },
            ]),
          };
        }
        return {
          content: JSON.stringify({ action: "SILENT", activity: "合上小本子", next_wake_minutes: 60 }),
        };
      },
    });
    const emptyWorker = new WakeLoopWorker({
      store,
      llmRouter: emptyRouter,
      getRuntimeConfig: () => cfg,
      userId: "u-v031-empty",
      personaCoreText: "你是助手。",
      privateWorkspace,
      logger: emptyLogger,
    });
    const emptyRes = await emptyWorker.tick(tWake + MINUTE_MS);
    assert.equal(emptyRes.decision, "SILENT");
    const emptyAsst = emptyTrace[1].find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.equal(emptyAsst.tool_calls.length, 1);
    assert.equal(emptyAsst.tool_calls[0].id, "good_note_2");
    assert.equal(emptyAsst.tool_calls[0].function.name, "read_private_note");
    assert.ok(
      emptyLogBuffer.query({ query: "WAKE_EMPTY_TOOL_NAME", level: "warn" }).items.length >= 1,
      "dropped empty tool name must emit sanitized warn log"
    );

    // Part C: Real parseXmlToolCalls() fallback path (XML <tool_call> in content, no structured toolCalls)
    /** @type {any[]} */
    const xmlTrace = [];
    const xmlRouter = new LlmRouter(() => cfg, {
      mockResponder: async (_role, messages) => {
        xmlTrace.push(structuredClone(messages));
        if (xmlTrace.length === 1) {
          return {
            content: `<tool_call>${JSON.stringify({ name: "read_book_passage", arguments: { book: "冬日手记", paragraphs: 1 } })}</tool_call>`,
          };
        }
        return {
          content: JSON.stringify({ action: "SILENT", activity: "看完第二段合书", next_wake_minutes: 60 }),
        };
      },
    });
    const xmlWorker = new WakeLoopWorker({
      store,
      llmRouter: xmlRouter,
      getRuntimeConfig: () => cfg,
      userId: "u-v031-xml",
      personaCoreText: "你是助手。",
      bookLibrary,
      logger: { info() {}, warn() {}, error() {} },
    });
    const xmlRes = await xmlWorker.tick(tWake + 2 * MINUTE_MS);
    assert.equal(xmlRes.decision, "SILENT");
    assert.equal(xmlTrace.length, 2);
    const xmlAsst = xmlTrace[1].find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
    assert.ok(xmlAsst);
    assert.equal(xmlAsst.tool_calls.length, 1);
    assert.equal(xmlAsst.tool_calls[0].type, "function");
    assert.equal(xmlAsst.tool_calls[0].function.name, "read_book_passage");
    assert.deepEqual(JSON.parse(xmlAsst.tool_calls[0].function.arguments), { book: "冬日手记", paragraphs: 1 });
    const xmlTool = xmlTrace[1].find((m) => m.role === "tool");
    assert.equal(xmlTool.tool_call_id, xmlAsst.tool_calls[0].id);
    assert.equal(xmlTool.name, "read_book_passage");
    assert.match(xmlTool.content, /第二段续写/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
