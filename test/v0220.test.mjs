// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine, detectUnactedToolPromise } from "../src/core/chat-engine.mjs";
import {
  SelfInspector,
  foldConsecutiveCooldownSkips,
} from "../src/core/self-inspector.mjs";
import {
  MY_WAKE_SCHEDULE_TOOL_DEFINITION,
  buildWakePromptContext,
  evaluateWakeWatchdog,
  WakeLoopWorker,
} from "../src/worker/wake-loop.mjs";
import {
  CdpBrowserClient,
  isGenericShellTitle,
} from "../src/butler/cdp-browser.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 极简 Mock WebSocket（供 CDP 单测使用）
 * @param {(cmd: any, emitEvent: (method: string, params: any) => void) => any} handler
 */
function createMockWebSocketClass(handler) {
  return class MockWebSocket {
    /** @param {string} url */
    constructor(url) {
      this.url = url;
      /** @type {Map<string, Set<Function>>} */
      this.listeners = new Map();
      setTimeout(() => this._emit("open", {}), 2);
    }
    /** @param {string} type @param {Function} fn */
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)?.add(fn);
    }
    /** @param {string} type @param {any} ev */
    _emit(type, ev) {
      for (const fn of this.listeners.get(type) || []) fn(ev);
    }
    /** @param {string} method @param {any} params */
    _emitEvent(method, params) {
      this._emit("message", { data: JSON.stringify({ method, params }) });
    }
    /** @param {string} raw */
    send(raw) {
      const msg = JSON.parse(raw);
      Promise.resolve()
        .then(() => handler(msg, (m, p) => this._emitEvent(m, p)))
        .then(
          (result) => {
            this._emit("message", {
              data: JSON.stringify({ id: msg.id, result: result ?? {} }),
            });
          },
          (err) => {
            this._emit("message", {
              data: JSON.stringify({
                id: msg.id,
                error: { message: err instanceof Error ? err.message : String(err) },
              }),
            });
          }
        );
    }
    close() {
      this._emit("close", {});
    }
  };
}

test("1. v0.2.20 wake-loop ice-breaker: cooldownMinutes=25 defaults, maxProactivePerDay=20, prompt & host-manual updates", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.wakeLoop.activeChatSkipMinutes, 10);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMinMinutes, 45);
  assert.equal(exampleCfg.wakeLoop.collisionRescheduleMaxMinutes, 75);
  assert.equal(exampleCfg.wakeLoop.maxProactivePerDay, 10);
  assert.equal(exampleCfg.wakeLoop.dailyProactiveCap, 10);

  // Code default cooldown in evaluateWakeWatchdog
  const wd = evaluateWakeWatchdog({ enabled: true, now: Date.now() });
  assert.equal(wd.thresholdMinutes, 180);

  const store = new SessionStore(":memory:");
  const wakeWorker = new WakeLoopWorker({
    store,
    llmRouter: new LlmRouter(() => ({
      models: {
        chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
        worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
      },
      wakeLoop: { enabled: true, cooldownMinutes: 25 },
    })),
    getRuntimeConfig: () => ({
      models: {
        chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
        worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
      },
      wakeLoop: { enabled: true, cooldownMinutes: 25 },
    }),
    userId: "u1",
  });
  const now = new Date(2026, 11, 19, 14, 0, 0).getTime();
  // User chatted 30 min ago (> 25m cooldown) -> should NOT be deferred by cooldown
  store.upsertWakeState({
    user_id: "u1",
    activity: "看书",
    last_wake_at: now - 60 * 60_000,
    next_wake_at: now + 10 * 60_000,
    last_msg_at: now - 30 * 60_000,
    last_action: "SILENT",
    last_reason: "",
    last_proactive_unread: false,
    proactive_date: "2026-12-19",
    proactive_count_today: 0,
    sleep_lock_until: 0,
    updated_at: now,
  });
  assert.equal(wakeWorker.getWakeStatus(now, "u1").autoDeferredByInbound, false);

  // Prompt wording & tool schema reminder (v0.3.0 natural persona + neutral options in user message)
  const msgs = buildWakePromptContext({
    now,
    wakeSource: "auto",
    proactiveRemainingToday: 10,
  });
  const userText = String(msgs[1].content);
  assert.match(userText, /在以下三种收口里任选一种/);
  assert.match(userText, /在忙吗/);

  const noteDesc = MY_WAKE_SCHEDULE_TOOL_DEFINITION.function.parameters.properties.note.description;
  assert.match(noteDesc, /醒来具体要干什么|醒来要干什么/);

  // host-manual.md updates (both wake ice-breaker and self-inspector widen scope)
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.match(manual, /三项完全平等，没有默认首选/);
  assert.doesNotMatch(manual, /怕打扰/);
  assert.match(manual, /在忙吗/);
  assert.match(manual, /note` 里把醒来要干什么写清/);
  assert.match(manual, /日常被问起某段时间、默认范围没覆盖时，自己放大范围或按关键词再查一遍/);
});

test("2. v0.2.20 CDP SPA readiness wait, snapshotPage retry, and mcp-bus empty-body explicit failure + sanitized log", async () => {
  assert.equal(isGenericShellTitle(""), true);
  assert.equal(isGenericShellTitle("Loading..."), true);
  assert.equal(isGenericShellTitle("加载中"), true);
  assert.equal(isGenericShellTitle("一篇真实文章标题"), false);

  // openUrl polls until body grows / title settles
  let probeCount = 0;
  let snapCount = 0;
  const MockWS = createMockWebSocketClass((cmd, emitEvent) => {
    if (cmd.method === "Page.navigate") {
      setTimeout(() => emitEvent("Page.loadEventFired", {}), 2);
      return { frameId: "f1" };
    }
    if (cmd.method === "Page.getFrameTree") {
      return { frameTree: { frame: { url: "https://spa.example.com/post?token=secret123" } } };
    }
    if (cmd.method === "Runtime.evaluate") {
      const expr = String(cmd.params?.expression || "");
      if (expr.includes("MAX_CHARS")) {
        snapCount += 1;
        if (snapCount < 3) {
          return {
            result: {
              value: {
                url: "https://spa.example.com/post?token=secret123",
                title: "Loading...",
                text: "",
                totalChars: 0,
                truncated: false,
                links: [],
                authSignals: {},
              },
            },
          };
        }
        return {
          result: {
            value: {
              url: "https://spa.example.com/post?token=secret123",
              title: "SPA 正文已加载",
              text: "这是异步渲染出来的真实正文内容，长度足够。",
              totalChars: 22,
              truncated: false,
              links: [],
              authSignals: {},
            },
          },
        };
      }
      // _waitForContentReady probe
      probeCount += 1;
      if (probeCount < 3) {
        return { result: { value: { title: "Loading...", textLen: 0 } } };
      }
      return { result: { value: { title: "SPA 正文已加载", textLen: 120 } } };
    }
    return {};
  });

  const mockFetch = async (url) => {
    if (String(url).endsWith("/json/list")) {
      return new Response(
        JSON.stringify([
          {
            id: "tab-spa",
            type: "page",
            title: "Loading...",
            url: "https://spa.example.com/post?token=secret123",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-spa",
          },
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (mockFetch),
    WebSocketImpl: /** @type {any} */ (MockWS),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
    sleepFn: async () => {},
    spaWaitMs: 900,
  });

  const openRes = await cdp.openUrl({ url: "https://spa.example.com/post?token=secret123" });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.title, "SPA 正文已加载");
  assert.equal(openRes.bodyTextLength, 120);
  assert.equal(probeCount, 3);

  const snapRes = await cdp.snapshotPage();
  assert.equal(snapRes.ok, true);
  assert.equal(snapRes.title, "SPA 正文已加载");
  assert.equal(snapCount, 3);

  // mcp-bus rejects empty body for both _runBrowserOpen and _runBrowserSnapshot and logs sanitized URL
  /** @type {string[]} */
  const warnLogs = [];
  const fakeEmptyCdp = {
    isEnabled: () => true,
    openUrl: async () => ({
      ok: true,
      tabId: "t1",
      url: "https://spa.example.com/private?token=TOP_SECRET_VALUE",
      title: "Loading...",
      bodyTextLength: 0,
    }),
    snapshotPage: async () => ({
      ok: true,
      tabId: "t1",
      url: "https://spa.example.com/private?token=TOP_SECRET_VALUE",
      title: "Loading...",
      text: "   ",
      totalChars: 0,
      truncated: false,
      links: [],
    }),
  };
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true }),
    cdpBrowser: /** @type {any} */ (fakeEmptyCdp),
    logger: {
      info: () => {},
      warn: (msg) => warnLogs.push(String(msg)),
      error: () => {},
    },
  });

  const openOut = await bus._runBrowserOpen({
    url: "https://spa.example.com/private?token=TOP_SECRET_VALUE",
  });
  assert.equal(openOut.ok, false);
  assert.match(openOut.content, /正文为空/);

  const snapOut = await bus._runBrowserSnapshot({ tabId: "t1" });
  assert.equal(snapOut.ok, false);
  assert.match(snapOut.content, /正文为空/);

  assert.equal(warnLogs.length, 2);
  for (const line of warnLogs) {
    assert.match(line, /EMPTY_BODY/);
    assert.equal(line.includes("TOP_SECRET_VALUE"), false);
    assert.match(line, /https:\/\/spa\.example\.com\/private/);
  }
});

test("3. v0.2.20 self-inspector folds consecutive cooldown_skip & chat-engine logs unacted promise read-only", async () => {
  const mkTs = (hh, mm) => new Date(2026, 11, 19, hh, mm, 0).getTime();
  const rawEvents = [
    { at: mkTs(19, 10), source: "auto", outcome: "silent", reason: "无话" },
    { at: mkTs(19, 21), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 22), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 24), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 25), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 27), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 28), source: "auto", outcome: "cooldown_skip", reason: "冷却跳过" },
    { at: mkTs(19, 40), source: "self", outcome: "spoken", reason: "提醒" },
    { at: mkTs(19, 50), source: "auto", outcome: "cooldown_skip", reason: "单次" },
  ];
  const folded = foldConsecutiveCooldownSkips(rawEvents);
  assert.equal(folded.length, 4);
  assert.equal(folded[0].outcome, "silent");
  assert.equal(folded[1].folded, true);
  assert.equal(folded[1].count, 6);
  assert.equal(folded[1].summary, "19:21–19:28 冷却跳过 6 次（未进模型）");
  assert.equal(folded[2].outcome, "spoken");
  assert.equal(folded[3].outcome, "cooldown_skip");
  assert.equal(folded[3].folded, undefined);

  const inspector = new SelfInspector({
    projectRoot: PROJECT_ROOT,
    wakeLoop: /** @type {any} */ ({
      getWakeStatus: () => ({ recentEvents: rawEvents }),
    }),
  });
  const ledgerRes = inspector.inspect({ action: "wake_ledger" });
  assert.equal(ledgerRes.ok, true);
  assert.equal(ledgerRes.status.rawRecentEventsCount, 9);
  assert.equal(ledgerRes.status.recentEvents.length, 4);
  assert.equal(
    ledgerRes.status.recentEvents[1].summary,
    "19:21–19:28 冷却跳过 6 次（未进模型）"
  );

  // Pure helper checks for unacted promise detection
  assert.equal(detectUnactedToolPromise("我现在去看一眼书架").matched, true);
  assert.equal(detectUnactedToolPromise("我顺手再读一眼").matched, true);
  assert.equal(detectUnactedToolPromise("好呀，再听一条").matched, true);
  assert.equal(detectUnactedToolPromise("刚翻了下，今天挺凉快的").matched, false);

  // ChatEngine logs single sanitized line on unacted promise without changing reply
  const store = new SessionStore(":memory:");
  /** @type {string[]} */
  const infoLogs = [];
  let replyText = "好呀，我现在去看一下刚才那页";
  const engine = new ChatEngine({
    store,
    llmRouter: new LlmRouter(
      () => ({
        models: {
          chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
          worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
        },
        butler: { enabled: true },
      }),
      {
        mockResponder: async () => ({ content: replyText }),
      }
    ),
    memoryClient: /** @type {any} */ ({ recall: async () => [], getStatus: async () => null }),
    rollover: /** @type {any} */ ({
      ensureActiveSessionForInbound: async (uid, _cfg, now) => ({
        session: store.getCurrentSession(uid) || store.createSession(uid, now),
        rolledOver: false,
        reason: null,
      }),
      handlePostTurn: async () => {},
    }),
    staticConfig: {
      agentId: "assistant",
      userId: "u1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "", audioDir: "" },
      persona: { coreMdPath: "", fallbackCoreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: { enabled: false, appId: "", appSecret: "", verificationToken: "", encryptKey: "", connectionMode: "websocket", webhookHost: "127.0.0.1", webhookPort: 18092, eventDedupTtlHours: 24 },
        webchat: { enabled: true, host: "127.0.0.1", port: 18090, tokenFile: "", deviceTokensFile: "" },
      },
      ecosystem: {
        memory: { mode: "read_only", protocol: "ndjson", clientId: "c", socketPath: "", tokenFile: "", owner: "o", namespace: "n", persona: "p", timeoutMs: 1000, budgetTokens: 100, limit: 2, minRecallScore: 0.5 },
      },
    },
    getRuntimeConfig: () => ({
      models: {
        chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
        worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
      },
      depthInjection: {
        positionFromEnd: 2,
        role: "system",
        maxMemories: 2,
        maxMemoryChars: 4000,
        maxOpenLoops: 3,
        openLoopTtlDays: 14,
        maxVerbalHabits: 2,
        verbalHabitTtlDays: 14,
        maxLingeringNotes: 2,
        lingeringNoteTtlDays: 7,
      },
      butler: { enabled: true },
    }),
    staticPrefixMessages: Object.freeze([
      Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_CORE" }),
    ]),
    projectRoot: PROJECT_ROOT,
    logger: {
      info: (m) => infoLogs.push(String(m)),
      warn: () => {},
      error: () => {},
    },
  });

  const turnRes = await engine.handleInbound({
    eventId: "ev-promise-1",
    channel: "webchat",
    channelChatId: "c1",
    userId: "u1",
    text: "帮我看看那页写了啥",
    receivedAt: Date.now(),
  });
  assert.equal(turnRes.status, "handled");
  assert.equal(turnRes.action?.text, replyText);
  const promiseLines = infoLogs.filter((l) => l.includes("chat-engine/unacted-promise"));
  assert.equal(promiseLines.length, 1);
  assert.match(promiseLines[0], /"ranToolLoop":false/);
  assert.match(promiseLines[0], /我现在去看一下/);

  // Does not log when reply contains no promise
  infoLogs.length = 0;
  replyText = "嗯嗯，晚上早点休息。";
  await engine.handleInbound({
    eventId: "ev-promise-2",
    channel: "webchat",
    channelChatId: "c1",
    userId: "u1",
    text: "晚点聊",
    receivedAt: Date.now() + 1000,
  });
  assert.equal(infoLogs.filter((l) => l.includes("chat-engine/unacted-promise")).length, 0);
});
