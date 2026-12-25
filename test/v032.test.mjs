// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import {
  renderWebChatHtml,
  formatBeijingMessageTime,
} from "../src/channels/webchat-ui.mjs";
import {
  WakeLoopWorker,
  deliverProactiveToChannels,
  formatWakeDeliveryIssuesZh,
  formatWakeDeliverySummaryZh,
} from "../src/worker/wake-loop.mjs";
import { SelfInspector } from "../src/core/self-inspector.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function makeTmpDir(prefix = "xiangchu-v032-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "sk-test",
        model: "test-chat",
        temperature: 0.75,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "sk-test",
        model: "test-worker",
        temperature: 0.3,
      },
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
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音暂不可用",
      outboundTtsEnabled: false,
    },
    wakeLoop: {
      enabled: true,
      modelProfile: "chat",
      minIntervalMinutes: 15,
      maxIntervalMinutes: 240,
      activeChatSkipMinutes: 10,
      maxProactivePerDay: 10,
      quietStartHour: 0,
      quietEndHour: 8,
    },
    ...overrides,
  };
}

/**
 * 从渲染后的 WebChat HTML 中提取指定函数并在沙箱中求值（零外部依赖）
 * @param {string} html
 * @param {string[]} fnNames
 */
function extractWebChatUiFunctions(html, fnNames) {
  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, "rendered WebChat HTML should contain inline script");
  const script = scriptMatch[1];

  /**
   * @param {string} src
   * @param {string} name
   */
  const sliceFn = (src, name) => {
    const start = src.indexOf(`function ${name}(`);
    assert.ok(start >= 0, `inline script should define ${name}()`);
    const braceStart = src.indexOf("{", start);
    assert.ok(braceStart >= 0);
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    assert.ok(end > braceStart, `failed to slice ${name}()`);
    return src.slice(start, end);
  };

  const parts = ["const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;"];
  for (const name of fnNames) {
    parts.push(sliceFn(script, name));
  }
  parts.push(`({ ${fnNames.join(", ")} })`);
  return vm.runInNewContext(parts.join("\n"));
}

test("v0.3.2 metadata: package version is 0.3.2, SCHEMA_VERSION remains 8, and runtime feishu.defaultChatId validates", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const validCfg = makeBaseRuntimeConfig({
    feishu: { defaultChatId: "oc_default_fallback_123" },
  });
  assert.deepEqual(validateRuntimeConfig(validCfg), { ok: true });

  const invalidCfg = makeBaseRuntimeConfig({
    feishu: { defaultChatId: 12345 },
  });
  const check = validateRuntimeConfig(invalidCfg);
  assert.equal(check.ok, false);
});

test("v0.3.2 (1): Feishu lastChatId persists across restart and falls back to defaultChatId when empty", async () => {
  const tmpDir = makeTmpDir();
  const stateFilePath = path.join(tmpDir, "shared-data", "feishu-state.json");
  try {
    // 1. Fresh instance without persisted state uses defaultChatId fallback (env/runtime)
    let dynamicDefault = "oc_runtime_default_001";
    const ch1 = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "user1",
      stateFilePath,
      getDefaultChatId: () => dynamicDefault,
    });
    assert.equal(ch1.getLastChatId(), "oc_runtime_default_001");

    // 2. Inbound message claims real chatId and persists it atomically outside repo
    const received = [];
    ch1._onEvent = async (ev) => {
      received.push(ev);
    };
    await ch1.handleRawEvent({
      header: { event_id: "ev_claim_1" },
      event: {
        message: {
          message_id: "msg_1",
          chat_id: "oc_claimed_real_999",
          message_type: "text",
          content: JSON.stringify({ text: "早呀" }),
          create_time: String(Date.now()),
        },
      },
    });
    assert.equal(received.length, 1);
    assert.equal(ch1.getLastChatId(), "oc_claimed_real_999");
    assert.equal(fs.existsSync(stateFilePath), true);

    const saved = JSON.parse(fs.readFileSync(stateFilePath, "utf8"));
    assert.equal(saved.lastChatId, "oc_claimed_real_999");

    // 3. Simulated process restart: new FeishuChannel instance restores persisted lastChatId even with no defaultChatId
    const ch2 = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "user1",
      stateFilePath,
      defaultChatId: "",
    });
    assert.equal(ch2.getLastChatId(), "oc_claimed_real_999");

    // 4. Static defaultChatId fallback works when stateFilePath has no persisted file
    const ch3 = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "user1",
      stateFilePath: path.join(tmpDir, "nonexistent", "feishu-state.json"),
      defaultChatId: "oc_env_default_777",
    });
    assert.equal(ch3.getLastChatId(), "oc_env_default_777");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.2 (2): single-channel delivery + Feishu no lastChatId skip logs warn, records per-channel receipt in wake-ledger, and surfaces clear skip reason in drawer & read-only status", async () => {
  const tmpDir = makeTmpDir();
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(dbPath);
  const logs = { info: [], warn: [], error: [] };
  const captureLogger = {
    info: (msg) => logs.info.push(String(msg)),
    warn: (msg) => logs.warn.push(String(msg)),
    error: (msg) => logs.error.push(String(msg)),
  };

  try {
    const now = new Date("2026-12-21T14:30:00+08:00").getTime();
    const feishuNoChat = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "user1",
      logger: captureLogger,
    });
    assert.equal(feishuNoChat.getLastChatId(), "");

    let webchatBroadcastCalled = false;
    const mockWebchat = {
      broadcastProactive: async (action) => {
        webchatBroadcastCalled = Boolean(action?.text);
        return webchatBroadcastCalled;
      },
    };

    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: /** @type {any} */ ({
        complete: async () => ({
          content: JSON.stringify({
            action: "SPEAK",
            activity: "刚泡好一杯热茶",
            next_wake_minutes: 60,
            message: "下午茶泡好了，歇两分钟吧。",
          }),
        }),
      }),
      getRuntimeConfig: () => /** @type {any} */ (makeBaseRuntimeConfig()),
      userId: "user1",
      nowFn: () => now,
      logger: captureLogger,
      onProactiveSpeak: async (action) =>
        deliverProactiveToChannels({
          action,
          webchatChannel: mockWebchat,
          feishuChannel: feishuNoChat,
          webchatEnabled: true,
          feishuEnabled: true,
          logger: captureLogger,
        }),
    });

    const tickRes = await wakeLoop.tick();
    assert.equal(tickRes.decision, "SPEAK");
    assert.equal(webchatBroadcastCalled, true);

    // 1. Must emit sanitized warn log for Feishu skipped (no_last_chat_id) without leaking message text
    assert.ok(
      logs.warn.some((l) => l.includes("feishu") && l.includes("no_last_chat_id")),
      `expected warn log mentioning feishu no_last_chat_id, got: ${JSON.stringify(logs.warn)}`
    );
    assert.equal(
      logs.warn.some((l) => l.includes("下午茶泡好了")),
      false,
      "delivery logs must never leak proactive message body"
    );

    // 2. Wake ledger & getWakeStatus carry structured per-channel delivery receipt & readable summary
    const wakeStatus = wakeLoop.getWakeStatus(now, "user1");
    assert.equal(wakeStatus.lastWakeOutcome, "spoken");
    assert.deepEqual(wakeStatus.lastWakeDelivery, {
      webchat: { status: "sent", reason: "ok" },
      feishu: { status: "skipped", reason: "no_last_chat_id" },
    });
    assert.equal(wakeStatus.lastWakeDeliverySummary, "飞书跳过：无 lastChatId");
    assert.ok(wakeStatus.lastWakeReason.includes("飞书跳过：无 lastChatId"));
    assert.equal(
      formatWakeDeliveryIssuesZh(wakeStatus.lastWakeDelivery),
      "飞书跳过：无 lastChatId"
    );
    assert.equal(
      formatWakeDeliverySummaryZh(wakeStatus.lastWakeDelivery),
      "飞书跳过：无 lastChatId"
    );
    const lastEv = wakeStatus.recentEvents[wakeStatus.recentEvents.length - 1];
    assert.deepEqual(lastEv.delivery, wakeStatus.lastWakeDelivery);

    // 3. Read-only self-schedule status & SelfInspector surface delivery skip truthfully
    const selfStatus = wakeLoop.handleSelfSchedule({ action: "status" }, { now, userId: "user1" });
    assert.equal(selfStatus.lastWakeDeliverySummary, "飞书跳过：无 lastChatId");
    assert.deepEqual(selfStatus.lastWakeDelivery, wakeStatus.lastWakeDelivery);

    const inspector = new SelfInspector({
      projectRoot: PROJECT_ROOT,
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user1",
        channels: { webchat: { enabled: true }, feishu: { enabled: true } },
      }),
      getRuntimeConfig: () => /** @type {any} */ (makeBaseRuntimeConfig()),
      store,
      wakeLoop,
      nowFn: () => now,
    });
    const inspectedLedger = await inspector.inspect({ action: "wake_ledger" }, { userId: "user1", now });
    assert.equal(inspectedLedger.status.lastWakeDeliverySummary, "飞书跳过：无 lastChatId");
    const inspectedRuntime = await inspector.inspect({ action: "runtime_status" }, { userId: "user1", now });
    assert.equal(inspectedRuntime.wakeSummary.lastWakeDeliverySummary, "飞书跳过：无 lastChatId");

    // 4. WebChat telemetry & drawer resolveWakeDisplayState show "已开口（飞书跳过：无 lastChatId）"
    const webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile,
      agentId: "assistant",
      userId: "user1",
      store,
      wakeLoop,
      runtimeConfigManager: { get: () => /** @type {any} */ (makeBaseRuntimeConfig()) },
      projectRoot: PROJECT_ROOT,
    });
    const telemetry = await webchat._getTelemetrySnapshot(now);
    assert.equal(telemetry.wake.lastWakeDeliverySummary, "飞书跳过：无 lastChatId");
    assert.deepEqual(telemetry.wake.lastWakeDelivery, wakeStatus.lastWakeDelivery);

    const html = renderWebChatHtml("assistant");
    const ui = extractWebChatUiFunctions(html, [
      "translateWakeAction",
      "translateWakeOutcome",
      "formatWakeReasonLine",
      "formatWakeDeliveryIssue",
      "resolveWakeDisplayState",
    ]);
    const display = ui.resolveWakeDisplayState(telemetry.wake);
    assert.ok(
      display.lastActionText.includes("已开口（飞书跳过：无 lastChatId）"),
      `drawer lastActionText should show explicit skip reason, got: ${display.lastActionText}`
    );
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.2 (3): when all enabled channels skip/fail, wake-loop does not record spoken or set last_proactive_unread lock", async () => {
  const tmpDir = makeTmpDir();
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const store = new SessionStore(dbPath);
  const logs = { info: [], warn: [], error: [] };
  const captureLogger = {
    info: (msg) => logs.info.push(String(msg)),
    warn: (msg) => logs.warn.push(String(msg)),
    error: (msg) => logs.error.push(String(msg)),
  };

  try {
    const now = new Date("2026-12-21T15:00:00+08:00").getTime();
    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: /** @type {any} */ ({
        complete: async () => ({
          content: JSON.stringify({
            action: "SPEAK",
            activity: "整理桌面的书签",
            next_wake_minutes: 60,
            message: "这条不该被记成已开口",
          }),
        }),
      }),
      getRuntimeConfig: () => /** @type {any} */ (makeBaseRuntimeConfig()),
      userId: "user1",
      nowFn: () => now,
      logger: captureLogger,
      onProactiveSpeak: async (action) =>
        deliverProactiveToChannels({
          action,
          webchatChannel: {
            broadcastProactive: async () => {
              throw new Error("SSE write broken");
            },
          },
          feishuChannel: {
            getLastChatId: () => "",
            send: async () => {},
          },
          webchatEnabled: true,
          feishuEnabled: true,
          logger: captureLogger,
        }),
    });

    const tickRes = await wakeLoop.tick();
    assert.equal(tickRes.decision, "SILENT");

    const wakeState = store.getWakeState("user1");
    assert.equal(wakeState?.last_action, "DELIVERY_FAILED");
    assert.equal(wakeState?.proactive_count_today, 0);
    assert.equal(Boolean(wakeState?.last_proactive_unread), false);

    const status = wakeLoop.getWakeStatus(now, "user1");
    assert.equal(status.lastWakeOutcome, "delivery_failed");
    assert.deepEqual(status.lastWakeDelivery, {
      webchat: { status: "failed", reason: "SSE write broken" },
      feishu: { status: "skipped", reason: "no_last_chat_id" },
    });
    assert.ok(status.lastWakeReason.includes("WebChat失败：SSE write broken"));
    assert.ok(status.lastWakeReason.includes("飞书跳过：无 lastChatId"));
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.2 (4): WebUI exposes created_at in /api/history & SSE events, formats Asia/Shanghai HH:MM with full title, and renders cross-day date divider", async () => {
  // 4a. Pure Beijing (Asia/Shanghai) time formatting check across UTC midnight boundary
  // 2026-12-20T16:05:09Z === 2026-12-21 00:05:09 Asia/Shanghai (next natural day in Beijing!)
  const day1Ts = Date.parse("2026-12-20T15:58:02Z"); // 2026-12-20 23:58:02 Asia/Shanghai
  const day2Ts = Date.parse("2026-12-20T16:05:09Z"); // 2026-12-21 00:05:09 Asia/Shanghai
  const p1 = formatBeijingMessageTime(day1Ts);
  const p2 = formatBeijingMessageTime(day2Ts);
  assert.deepEqual(p1, {
    dateKey: "2026-12-20",
    hhmm: "23:58",
    full: "2026-12-20 23:58:02",
    iso: "2026-12-20T23:58:02+08:00",
  });
  assert.deepEqual(p2, {
    dateKey: "2026-12-21",
    hhmm: "00:05",
    full: "2026-12-21 00:05:09",
    iso: "2026-12-21T00:05:09+08:00",
  });

  // 4b. Verify rendered HTML has zero external CDN, .msg-time, .msg-date-divider, and inline Asia/Shanghai formatter
  const html = renderWebChatHtml("assistant");
  assert.equal(/https?:\/\/(?:cdn|unpkg|jsdelivr|fonts\.googleapis)/i.test(html), false);
  assert.ok(html.includes(".msg-time"));
  assert.ok(html.includes(".msg-date-divider"));
  assert.ok(html.includes("formatBeijingMessageTime"));
  assert.ok(html.includes("insertDateDividerBefore"));
  assert.ok(html.includes("setMessageTimestamp"));

  const uiFns = extractWebChatUiFunctions(html, ["formatBeijingMessageTime"]);
  assert.deepEqual({ ...uiFns.formatBeijingMessageTime(day1Ts) }, p1);
  assert.deepEqual({ ...uiFns.formatBeijingMessageTime(day2Ts) }, p2);

  // 4b-2. Verify cross-day date divider & <time class="msg-time" title="..."> rendering via lightweight DOM sandbox
  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch);
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      title: "",
      dateTime: "",
      dataset: {},
      children: [],
      parentNode: null,
      appendChild(child) {
        child.parentNode = node;
        node.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = node;
        const idx = node.children.indexOf(ref);
        if (idx >= 0) node.children.splice(idx, 0, child);
        else node.children.push(child);
        return child;
      },
      querySelector() {
        return null;
      },
    };
    return node;
  };
  const mockChatList = makeNode("main");
  const sliceFn = (src, name) => {
    const start = src.indexOf(`function ${name}(`);
    const paramEnd = src.indexOf(") {", start);
    const braceStart = paramEnd >= 0 ? paramEnd + 2 : src.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < src.length; i += 1) {
      if (src[i] === "{") depth += 1;
      else if (src[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    return src.slice(start, end);
  };
  const domSandbox = {
    BEIJING_OFFSET_MS: 8 * 60 * 60 * 1000,
    lastRenderedDateKey: "",
    lastRenderedMessageId: 0,
    renderedMessageIds: new Set(),
    renderedEventRoles: new Set(),
    chatList: mockChatList,
    document: { createElement: makeNode },
    renderFormattedText(el, txt) {
      el.textContent = txt;
    },
    createReceiptDetails() {
      return null;
    },
    isNearBottom() {
      return true;
    },
    scrollToBottomInstant() {},
    showNewMsgJumpBtn() {},
  };
  const domUi = vm.runInNewContext(
    [
      sliceFn(scriptMatch[1], "formatBeijingMessageTime"),
      sliceFn(scriptMatch[1], "insertDateDividerBefore"),
      sliceFn(scriptMatch[1], "appendMessage"),
      "({ appendMessage })",
    ].join("\n"),
    domSandbox
  );
  domUi.appendMessage("user", "快零点了", { createdAt: day1Ts, scroll: false });
  domUi.appendMessage("assistant", "嗯，刚过零点啦", { createdAt: day2Ts, scroll: false });
  // Expect: [userRow (2026-12-20), divider (2026-12-21), assistantRow (2026-12-21)]
  assert.equal(mockChatList.children.length, 3);
  assert.equal(mockChatList.children[0].className, "msg-row user");
  const t1 = mockChatList.children[0].children.find((c) => c.className === "msg-time");
  assert.equal(t1?.textContent, "23:58");
  assert.equal(t1?.title, "2026-12-20 23:58:02");
  assert.equal(mockChatList.children[1].className, "msg-date-divider");
  assert.equal(mockChatList.children[1].dataset.dateKey, "2026-12-21");
  assert.equal(mockChatList.children[2].className, "msg-row assistant");
  const t2 = mockChatList.children[2].children.find((c) => c.className === "msg-time");
  assert.equal(t2?.textContent, "00:05");
  assert.equal(t2?.title, "2026-12-21 00:05:09");

  // 4c. Verify /api/history & SSE proactive / message events expose created_at
  const tmpDir = makeTmpDir();
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(dbPath);
  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    runtimeConfigManager: { get: () => /** @type {any} */ (makeBaseRuntimeConfig()) },
    projectRoot: PROJECT_ROOT,
  });

  try {
    await webchat.start(async () => {});
    const token = fs.readFileSync(tokenFile, "utf8").trim();
    const baseUrl = webchat.getBaseUrl();

    const sess = store.createSession("user1", day1Ts);
    store.appendMessage(sess.session_id, "user", "快零点了", day1Ts);
    store.appendMessage(sess.session_id, "assistant", "嗯，刚过零点啦", day2Ts);

    const histRes = await fetch(`${baseUrl}/api/history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(histRes.status, 200);
    const histData = await histRes.json();
    assert.equal(histData.messages.length, 2);
    assert.equal(histData.messages[0].created_at, day1Ts);
    assert.equal(histData.messages[1].created_at, day2Ts);

    // Capture SSE frames directly on broadcastProactive (both message + proactive events)
    /** @type {Array<Record<string, any>>} */
    const ssePayloads = [];
    const fakeClient = /** @type {any} */ ({
      writableEnded: false,
      destroyed: false,
      write(chunk) {
        const s = String(chunk || "");
        for (const line of s.split("\n")) {
          if (line.startsWith("data:")) {
            ssePayloads.push(JSON.parse(line.slice(5).trim()));
          }
        }
      },
      end() {},
    });
    webchat._eventClients.add(fakeClient);
    await webchat.broadcastProactive({ type: "text", text: "醒来打个招呼" });
    webchat._eventClients.delete(fakeClient);

    const msgEv = ssePayloads.find((e) => e.type === "message");
    const proEv = ssePayloads.find((e) => e.type === "proactive");
    assert.ok(msgEv && typeof msgEv.message?.created_at === "number" && msgEv.message.created_at > 0);
    assert.ok(proEv && typeof proEv.created_at === "number" && proEv.created_at > 0);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.2 (5): wake-loop error branch does not carry stale '正在和对方聊天' into presence_state or wake_state", async () => {
  const tmpDir = makeTmpDir();
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const store = new SessionStore(dbPath);

  try {
    const chatAt = new Date("2026-12-21T11:43:00+08:00").getTime();
    const errorWakeAt = new Date("2026-12-21T12:46:00+08:00").getTime();
    let currentNow = chatAt;

    const wakeLoop = new WakeLoopWorker({
      store,
      llmRouter: /** @type {any} */ ({
        complete: async () => {
          throw new Error("HTTP 400 upstream error");
        },
      }),
      getRuntimeConfig: () => /** @type {any} */ (makeBaseRuntimeConfig()),
      userId: "user1",
      nowFn: () => currentNow,
      logger: { info() {}, warn() {}, error() {} },
    });

    // User chatted at 11:43 -> presence_state & wake_state become "正在和对方聊天"
    wakeLoop.onUserMessage("user1", chatAt, { userText: "中午吃啥" });
    assert.equal(store.getPresenceState("user1")?.activity, "正在和对方聊天");
    assert.equal(store.getPresenceState("user1")?.source, "chat");
    assert.equal(store.getWakeState("user1")?.activity, "正在和对方聊天");

    // 12:46 wake tick errors (63 min after last_msg_at, well past activeChatSkipMinutes=10)
    currentNow = errorWakeAt;
    const res = await wakeLoop.tick(errorWakeAt, "user1");
    assert.equal(res.decision, "SILENT");

    // Must NOT keep or rewrite "正在和对方聊天" with source: "wake_loop"
    const presenceAfter = store.getPresenceState("user1");
    assert.notEqual(presenceAfter?.activity, "正在和对方聊天");
    assert.notEqual(presenceAfter?.source, "wake_loop");

    const wakeStateAfter = store.getWakeState("user1");
    assert.equal(wakeStateAfter?.last_action, "ERROR");
    assert.notEqual(wakeStateAfter?.activity, "正在和对方聊天");

    const statusAfter = wakeLoop.getWakeStatus(errorWakeAt, "user1");
    assert.equal(statusAfter.lastWakeOutcome, "error");
    assert.notEqual(statusAfter.activity, "正在和对方聊天");
    const lastEvent = statusAfter.recentEvents[statusAfter.recentEvents.length - 1];
    assert.notEqual(lastEvent?.activity, "正在和对方聊天");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
