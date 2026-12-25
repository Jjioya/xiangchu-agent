// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
import {
  stripToolCalls,
  parseDsmlToolCalls,
  parseXmlToolCalls,
  createStreamGuard,
} from "../src/llm/stream-guard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const RUNTIME_CFG = {
  models: {
    chat: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local",
      apiKey: "mock",
      model: "mock-chat",
      stripHistoryThinking: true,
    },
    worker: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local",
      apiKey: "mock",
      model: "mock-worker",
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
    role: /** @type {'system'} */ ("system"),
    maxMemories: 2,
    maxOpenLoops: 3,
    openLoopTtlDays: 14,
    maxVerbalHabits: 2,
    verbalHabitTtlDays: 14,
  },
  audio: {
    inboundSttEnabled: false,
    unsupportedFallbackText: "",
    outboundTtsEnabled: false,
  },
  wakeLoop: {
    enabled: true,
    minIntervalMinutes: 15,
    maxIntervalMinutes: 180,
    cooldownMinutes: 45,
    quietHoursRespectSelfSchedule: true,
    maxProactivePerDay: 20,
    quietStartHour: 22,
    quietEndHour: 8,
    quietWakeMinute: 0,
    fragmentTtlDays: 3,
    maxInjectedFragments: 2,
  },
};

function makeStaticConfig() {
  return /** @type {any} */ ({
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: true,
        appId: "",
        appSecret: "",
        connectionMode: "websocket",
        eventDedupTtlHours: 24,
      },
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
}

test("1. v0.2.6 DSML spaced half-width '|' calling my_wake_schedule executes cleanly, schedules wake, and leaks 0 DSML chars", async () => {
  assert.equal(SCHEMA_VERSION, 8);
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);

  const screenshotDsml = [
    "< | DSML | calls>",
    '< | DSML | invoke name="my_wake_schedule">',
    '< | DSML | parameter name="action" string="true">set</ | DSML | parameter>',
    '< | DSML | parameter name="delayMinutes" string="false">2</ | DSML | parameter>',
    '< | DSML | parameter name="note" string="true">问他喝水没</ | DSML | parameter>',
    "</ | DSML | invoke>",
    "</ | DSML | calls>",
  ].join("\n");

  // Streaming guard test across split chunks
  /** @type {string[]} */
  const streamedChunks = [];
  let typingCount = 0;
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => streamedChunks.push(c),
  });
  for (const piece of [
    "< ",
    "| DS",
    "ML | calls>\n",
    '< | DSML | invoke name="my_wake_schedule">\n',
    '< | DSML | parameter name="action" string="true">set</ | DSML | parameter>\n',
    "</ | DSML | invoke>\n</ | DSML | calls>",
  ]) {
    guard.push(piece);
  }
  assert.equal(guard.isToolCallHeld(), true);
  assert.equal(typingCount, 0);
  assert.equal(streamedChunks.join(""), "");
  const guardFinal = guard.finalize();
  assert.equal(guardFinal.type, "silent");
  assert.equal(guardFinal.text, "");

  // End-to-end ChatEngine dispatch
  const store = new SessionStore(":memory:");
  const tNow = new Date("2026-06-10T14:30:00+08:00").getTime();
  let callIndex = 0;
  /** @type {any[]} */
  const sentOutbound = [];
  /** @type {string[]} */
  const liveChunks = [];

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => {
      callIndex += 1;
      if (callIndex === 1) {
        return {
          content: screenshotDsml,
          usage: { prompt_tokens: 100 },
        };
      }
      return {
        content: "好呀，两分钟后我再喊你记得喝水。",
        usage: { prompt_tokens: 130 },
      };
    },
  });

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => RUNTIME_CFG,
    userId: "user1",
    nowFn: () => tNow,
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: /** @type {any} */ ({
      async recallWithStatus() {
        return { ok: true, configured: false, items: [] };
      },
      async recall() {
        return [];
      },
    }),
    llmRouter,
    wakeLoop,
    nowFn: () => tNow,
  });

  try {
    const res = await engine.handleInbound(
      {
        eventId: "ev_dsml_1",
        channel: "feishu",
        channelChatId: "oc_test_1",
        userId: "user1",
        text: "2分钟后叫我喝水",
        timestamp: tNow,
      },
      {
        onCleanChunk: (c) => liveChunks.push(c),
        send: async (_chatId, action) => {
          sentOutbound.push(action);
        },
      }
    );

    assert.equal(res.status, "handled");
    assert.equal(callIndex, 2);
    assert.equal(sentOutbound.length, 1);
    assert.equal(sentOutbound[0].text, "好呀，两分钟后我再喊你记得喝水。");
    assert.equal(liveChunks.join("").includes("DSML"), false);
    assert.equal(liveChunks.join("").includes("my_wake_schedule"), false);

    // WakeLoop actually scheduled the self wake 2 minutes later with the exact note!
    const wakeStatus = wakeLoop.getWakeStatus(tNow);
    assert.equal(wakeStatus.queuedWakeCount, 1);
    assert.equal(wakeStatus.nextWakeSource, "self");
    assert.equal(wakeStatus.nextWakeAt, tNow + 2 * 60_000);
    assert.equal(wakeStatus.customWake?.note, "问他喝水没");

    // SQLite history contains zero DSML markup
    const msgs = store.getSessionMessages(String(res.sessionId));
    for (const m of msgs) {
      assert.equal(m.content.includes("DSML"), false);
      assert.equal(m.content.includes("invoke"), false);
    }
  } finally {
    store.close();
  }
});

test("2. v0.2.6 DSML full-width pipe '｜' without spaces and multiple invokes parse with typed values", () => {
  const fullWidthDsml = [
    "我先看一眼",
    "<｜DSML｜function_calls>",
    '<｜DSML｜invoke name="my_wake_schedule">',
    '<｜DSML｜parameter name="action" string="true">set</｜DSML｜parameter>',
    '<｜DSML｜parameter name="minutesFromNow" string="false">15</｜DSML｜parameter>',
    '<｜DSML｜parameter name="urgent" string="false">false</｜DSML｜parameter>',
    '<｜DSML｜parameter name="note" string="true">起身走走</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    '<｜DSML｜invoke name="ask_butler">',
    '<｜DSML｜parameter name="task" string="true">查一下书架</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    "</｜DSML｜function_calls>",
  ].join("\n");

  const parsed = parseXmlToolCalls(fullWidthDsml);
  assert.equal(parsed.hasToolCallMarkup, true);
  assert.equal(parsed.malformedCount, 0);
  assert.equal(parsed.toolCalls.length, 2);
  assert.equal(parsed.cleanText, "我先看一眼");

  assert.equal(parsed.toolCalls[0].function.name, "my_wake_schedule");
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), {
    action: "set",
    minutesFromNow: 15,
    urgent: false,
    note: "起身走走",
  });

  assert.equal(parsed.toolCalls[1].function.name, "ask_butler");
  assert.deepEqual(JSON.parse(parsed.toolCalls[1].function.arguments), {
    task: "查一下书架",
  });

  // Stream guard splits across full-width pipe boundary without leaking
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({ onCleanChunk: (c) => emitted.push(c) });
  for (const ch of ["好呀，我先记下来，", "<｜", "DS", "ML｜calls>", '<｜DSML｜invoke name="x"></｜DSML｜invoke>']) {
    guard.push(ch);
  }
  assert.equal(guard.isToolCallHeld(), true);
  assert.equal(emitted.join("").includes("DSML"), false);
  assert.equal(emitted.join("").includes("｜"), false);
  const out = guard.finalize();
  assert.equal(out.text, "好呀，我先记下来，");
});

test("3. v0.2.6 malformed or unclosed DSML markup strips cleanly and degrades safely without leaking raw source", async () => {
  const unclosedDsml =
    '我先给你记着\n< | DSML | calls>\n< | DSML | invoke name="my_wake_schedule">\n< | DSML | parameter name="action" string="true">set';

  const parsedUnclosed = parseDsmlToolCalls(unclosedDsml);
  assert.equal(parsedUnclosed.hasToolCallMarkup, true);
  assert.equal(parsedUnclosed.toolCalls.length, 0);
  assert.ok(parsedUnclosed.malformedCount >= 1);
  assert.equal(parsedUnclosed.cleanText, "我先给你记着");
  assert.equal(stripToolCalls(unclosedDsml).includes("DSML"), false);

  // Invalid non-string parameter JSON value
  const badParamDsml = [
    "<｜DSML｜calls>",
    '<｜DSML｜invoke name="my_wake_schedule">',
    '<｜DSML｜parameter name="delayMinutes" string="false">not_a_number</｜DSML｜parameter>',
    "</｜DSML｜invoke>",
    "</｜DSML｜calls>",
  ].join("\n");
  const parsedBadParam = parseXmlToolCalls(badParamDsml);
  assert.equal(parsedBadParam.hasToolCallMarkup, true);
  assert.equal(parsedBadParam.toolCalls.length, 0);
  assert.ok(parsedBadParam.malformedCount >= 1);
  assert.equal(parsedBadParam.cleanText, "");

  // End-to-end ChatEngine degrades safely with 0 raw DSML leaked
  const store = new SessionStore(":memory:");
  const tNow = new Date("2026-06-10T14:30:00+08:00").getTime();
  /** @type {any[]} */
  const sentOutbound = [];
  /** @type {string[]} */
  const liveChunks = [];

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async () => ({
      content: unclosedDsml,
      usage: { prompt_tokens: 90 },
    }),
  });
  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => RUNTIME_CFG,
    userId: "user1",
    nowFn: () => tNow,
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: /** @type {any} */ ({
      async recallWithStatus() {
        return { ok: true, configured: false, items: [] };
      },
      async recall() {
        return [];
      },
    }),
    llmRouter,
    wakeLoop,
    nowFn: () => tNow,
  });

  try {
    const res = await engine.handleInbound(
      {
        eventId: "ev_dsml_malformed",
        channel: "feishu",
        channelChatId: "oc_test_1",
        userId: "user1",
        text: "帮我定个闹钟",
        timestamp: tNow,
      },
      {
        onCleanChunk: (c) => liveChunks.push(c),
        send: async (_chatId, action) => {
          sentOutbound.push(action);
        },
      }
    );
    assert.equal(res.status, "handled");
    assert.equal(sentOutbound.length, 1);
    assert.equal(sentOutbound[0].text.includes("DSML"), false);
    assert.equal(sentOutbound[0].text.includes("invoke"), false);
    assert.equal(sentOutbound[0].text.includes("parameter"), false);
    assert.equal(sentOutbound[0].text.includes("刚才查东西那一下没调起来"), false);
    assert.ok(sentOutbound[0].text.length > 0);
    assert.equal(liveChunks.join("").includes("DSML"), false);

    // SQLite also has zero DSML traces
    const msgs = store.getSessionMessages(String(res.sessionId));
    for (const m of msgs) {
      assert.equal(m.content.includes("DSML"), false);
    }
  } finally {
    store.close();
  }
});
