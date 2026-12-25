// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  DEFAULT_WAKE_LOOP_TEMPERATURE,
  WakeLoopWorker,
  buildWakePromptContext,
  mapActionToWakeOutcome,
  resolveWakeTemperature,
} from "../src/worker/wake-loop.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * @param {Record<string, any>} [wakeLoopOverrides]
 * @returns {import('../src/types.mjs').RuntimeConfig}
 */
function makeRuntimeConfig(wakeLoopOverrides = {}) {
  return {
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://mock.local/v1",
        apiKey: "mock-key",
        model: "mock-chat",
        temperature: 0.75,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://mock.local/v1",
        apiKey: "mock-key",
        model: "mock-worker",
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
      cooldownMinutes: 25,
      maxProactivePerDay: 20,
      dailyProactiveCap: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
      ...wakeLoopOverrides,
    },
  };
}

test("1. v0.2.22 action='SPOKEN' (with trim + case) enters send path and records rawAction", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  /** @type {import('../src/types.mjs').OutboundAction[]} */
  const delivered = [];
  /** @type {string[]} */
  const infoLogs = [];
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({
      content: JSON.stringify({
        action: "  spoken  ",
        activity: "刚泡好一壶茶",
        next_wake_minutes: 60,
        message: "刚才突然想起你说过想买的那本画册。",
      }),
    }),
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "u-spoken",
    onProactiveSpeak: async (action) => {
      delivered.push(action);
      return true;
    },
    logger: {
      info: (m) => infoLogs.push(String(m)),
      warn: () => {},
      error: () => {},
    },
  });

  try {
    const now = new Date("2026-12-19T14:00:00+08:00").getTime();
    const res = await worker.tick(now);
    assert.equal(res.decision, "SPEAK");
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].text || "", /画册/);

    const status = worker.getWakeStatus(now);
    assert.equal(status.lastWakeOutcome, "spoken");
    const lastEv = status.recentEvents[status.recentEvents.length - 1];
    assert.equal(lastEv.outcome, "spoken");
    assert.equal(lastEv.rawAction, "SPOKEN");
    assert.equal(store.getWakeState("u-spoken")?.proactive_count_today, 1);

    const tickLog = infoLogs.find((l) => l.includes("[wake-loop/tick]"));
    assert.ok(tickLog, "expected wake-loop/tick summary log");
    assert.match(tickLog, /"rawAction":"SPOKEN"/);
    assert.match(tickLog, /"outcome":"spoken"/);
    // Must not log message body
    assert.equal(tickLog.includes("画册"), false);
  } finally {
    store.close();
  }
});

test("2. v0.2.22 blocked/failed SPEAK and JSON parse error emit distinct outcomes/reasons without falling into silent or leaking message body", async () => {
  assert.equal(mapActionToWakeOutcome("BLOCKED_WORDING"), "blocked_wording");
  assert.equal(mapActionToWakeOutcome("BLOCKED_EMPTY"), "blocked_empty");
  assert.equal(mapActionToWakeOutcome("DELIVERY_FAILED"), "delivery_failed");
  assert.equal(mapActionToWakeOutcome("PROACTIVE_DELIVERY_FAILED"), "delivery_failed");
  assert.equal(mapActionToWakeOutcome("PROACTIVE_NO_CHANNEL"), "delivery_failed");
  assert.equal(mapActionToWakeOutcome("NO_CALLBACK"), "no_callback");
  assert.equal(mapActionToWakeOutcome("PARSE_ERROR"), "parse_error");

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig();
  /** @type {string[]} */
  const infoLogs = [];
  /** @type {string[]} */
  const warnLogs = [];
  /** @type {string[]} */
  const errorLogs = [];
  const logger = {
    info: (m) => infoLogs.push(String(m)),
    warn: (m) => warnLogs.push(String(m)),
    error: (m) => errorLogs.push(String(m)),
  };

  let mockReply = "";
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => ({ content: mockReply }),
  });

  const baseNow = new Date("2026-12-19T10:00:00+08:00").getTime();

  try {
    // 2a. Forbidden proactive wording redline -> blocked_wording (no message body in logs!)
    const workerDeliverOk = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-blocks",
      onProactiveSpeak: async () => true,
      logger,
    });
    const secretPhrase = "SECRET_WORDING_SNIPPET_42";
    mockReply = JSON.stringify({
      action: "SPEAK",
      activity: "看窗外",
      next_wake_minutes: 60,
      message: `定时器刚响了，${secretPhrase}`,
    });
    const rWording = await workerDeliverOk.tick(baseNow);
    assert.equal(rWording.decision, "SILENT");
    let st = workerDeliverOk.getWakeStatus(baseNow);
    assert.equal(st.lastWakeOutcome, "blocked_wording");
    assert.equal(st.lastAction, "BLOCKED_WORDING");
    assert.equal(st.consecutiveSilentCount, 0);
    assert.equal(st.recentEvents.at(-1)?.outcome, "blocked_wording");
    assert.equal(st.recentEvents.at(-1)?.rawAction, "SPEAK");
    assert.equal(store.getWakeState("u-blocks")?.proactive_count_today, 0);
    const allLogsAfterWording = [...infoLogs, ...warnLogs, ...errorLogs].join("\n");
    assert.equal(allLogsAfterWording.includes(secretPhrase), false);

    // 2b. Empty outbound after parseOutboundOutput() -> blocked_empty
    mockReply = JSON.stringify({
      action: "SPOKEN",
      activity: "泡茶",
      next_wake_minutes: 60,
      message: "<think>only thinking</think>",
    });
    const t2 = baseNow + 65 * 60_000;
    const rEmpty = await workerDeliverOk.tick(t2);
    assert.equal(rEmpty.decision, "SILENT");
    st = workerDeliverOk.getWakeStatus(t2);
    assert.equal(st.lastWakeOutcome, "blocked_empty");
    assert.equal(st.lastAction, "BLOCKED_EMPTY");
    assert.equal(st.consecutiveSilentCount, 0);
    assert.equal(st.recentEvents.at(-1)?.outcome, "blocked_empty");
    assert.equal(st.recentEvents.at(-1)?.rawAction, "SPOKEN");

    // 2c. Missing onProactiveSpeak callback -> no_callback
    const workerNoCb = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-blocks",
      logger,
    });
    mockReply = JSON.stringify({
      action: "SPEAK",
      activity: "整理照片",
      next_wake_minutes: 60,
      message: "下午阳光挺好的。",
    });
    const t3 = t2 + 65 * 60_000;
    const rNoCb = await workerNoCb.tick(t3);
    assert.equal(rNoCb.decision, "SILENT");
    st = workerNoCb.getWakeStatus(t3);
    assert.equal(st.lastWakeOutcome, "no_callback");
    assert.equal(st.lastAction, "NO_CALLBACK");
    assert.equal(st.recentEvents.at(-1)?.outcome, "no_callback");
    assert.equal(st.recentEvents.at(-1)?.rawAction, "SPEAK");

    // 2d. Delivery returns false (PROACTIVE_NO_CHANNEL) -> delivery_failed
    const workerNoChan = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-blocks",
      onProactiveSpeak: async () => false,
      logger,
    });
    const t4 = t3 + 65 * 60_000;
    const rNoChan = await workerNoChan.tick(t4);
    assert.equal(rNoChan.decision, "SILENT");
    st = workerNoChan.getWakeStatus(t4);
    assert.equal(st.lastWakeOutcome, "delivery_failed");
    assert.equal(st.lastAction, "DELIVERY_FAILED");
    assert.equal(st.recentEvents.at(-1)?.outcome, "delivery_failed");
    assert.equal(st.recentEvents.at(-1)?.rawAction, "SPEAK");

    // 2e. Delivery throws (PROACTIVE_DELIVERY_FAILED) -> delivery_failed + recentErrors entry
    const workerThrow = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      userId: "u-blocks",
      onProactiveSpeak: async () => {
        throw new Error("socket down");
      },
      logger,
    });
    const t5 = t4 + 65 * 60_000;
    const rThrow = await workerThrow.tick(t5);
    assert.equal(rThrow.decision, "SILENT");
    st = workerThrow.getWakeStatus(t5);
    assert.equal(st.lastWakeOutcome, "delivery_failed");
    assert.equal(st.lastAction, "DELIVERY_FAILED");
    assert.equal(st.recentEvents.at(-1)?.outcome, "delivery_failed");
    assert.equal(st.recentEvents.at(-1)?.rawAction, "SPEAK");
    assert.ok(st.recentErrors.some((e) => e.code === "PROACTIVE_DELIVERY_FAILED"));

    // 2f. Invalid JSON output -> parse_error (not silent!)
    mockReply = "这不是合法JSON，模型跑偏了";
    const t6 = t5 + 65 * 60_000;
    const rParse = await workerDeliverOk.tick(t6);
    assert.equal(rParse.decision, "SILENT");
    st = workerDeliverOk.getWakeStatus(t6);
    assert.equal(st.lastWakeOutcome, "parse_error");
    assert.equal(st.lastAction, "PARSE_ERROR");
    assert.equal(st.consecutiveSilentCount, 0);
    assert.equal(st.recentEvents.at(-1)?.outcome, "parse_error");
    assert.match(st.recentEvents.at(-1)?.reason || "", /JSON/);

    // Verify all 6 tick logs recorded distinct non-silent outcomes
    const tickLogs = infoLogs.filter((l) => l.includes("[wake-loop/tick]"));
    assert.ok(tickLogs.some((l) => l.includes('"outcome":"blocked_wording"')));
    assert.ok(tickLogs.some((l) => l.includes('"outcome":"blocked_empty"')));
    assert.ok(tickLogs.some((l) => l.includes('"outcome":"no_callback"')));
    assert.ok(tickLogs.some((l) => l.includes('"outcome":"delivery_failed"')));
    assert.ok(tickLogs.some((l) => l.includes('"outcome":"parse_error"')));
    assert.equal(tickLogs.some((l) => l.includes('"outcome":"silent"')), false);
  } finally {
    store.close();
  }
});

test("3. v0.2.22/v0.2.29 auto wake system prompt is neutral/equal with all 3 actions, and aligns host-manual.md", () => {
  const now = new Date("2026-12-19T15:00:00+08:00").getTime();
  const msgs = buildWakePromptContext({
    now,
    wakeSource: "auto",
    presenceActivity: "翻一本旧画册",
    previousActivity: "刚喝完水",
    proactiveRemainingToday: 10,
  });
  const userMsg = String(msgs[1].content);
  assert.ok(userMsg.includes('"SPEAK"'), "expected SPEAK option");
  assert.ok(userMsg.includes('"LEAVE_NOTE"'), "expected LEAVE_NOTE option");
  assert.ok(userMsg.includes('"SILENT"'), "expected SILENT option");
  assert.equal(userMsg.includes("（优先）"), false);
  assert.equal(userMsg.includes("避风港"), false);
  assert.match(userMsg, /在以下三种收口里任选一种/);

  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.equal(manual.includes("怕打扰"), false);
  assert.equal(manual.includes("打扰"), false);
});

test("4. v0.2.22/v0.2.29 wakeLoop.temperature defaults to 0.7, validates 0~1.5, and supports hot reload", async () => {
  assert.equal(DEFAULT_WAKE_LOOP_TEMPERATURE, 0.7);
  assert.equal(resolveWakeTemperature(undefined), 0.7);
  assert.equal(resolveWakeTemperature(0), 0);
  assert.equal(resolveWakeTemperature(0.45), 0.45);
  assert.equal(resolveWakeTemperature(1.5), 1.5);
  assert.equal(resolveWakeTemperature(-0.1), 0.7);
  assert.equal(resolveWakeTemperature(1.6), 0.7);

  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.wakeLoop.temperature, 0.7);

  assert.equal(validateRuntimeConfig(makeRuntimeConfig({ temperature: 0.45 })).ok, true);
  assert.equal(validateRuntimeConfig(makeRuntimeConfig({ temperature: 0 })).ok, true);
  assert.equal(validateRuntimeConfig(makeRuntimeConfig({ temperature: 1.5 })).ok, true);
  assert.equal(validateRuntimeConfig(makeRuntimeConfig({ temperature: -0.1 })).ok, false);
  assert.equal(validateRuntimeConfig(makeRuntimeConfig({ temperature: 1.6 })).ok, false);

  const store = new SessionStore(":memory:");
  let liveCfg = makeRuntimeConfig();
  /** @type {Array<number | undefined>} */
  const seenTemps = [];
  const llmRouter = new LlmRouter(() => liveCfg, {
    mockResponder: async (_role, _messages, opts) => {
      seenTemps.push(/** @type {number | undefined} */ (opts?.temperature));
      return {
        content: JSON.stringify({
          action: "SILENT",
          activity: "在听雨声",
          next_wake_minutes: 60,
        }),
      };
    },
  });
  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => liveCfg,
    userId: "u-temp",
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  try {
    const t0 = new Date("2026-12-19T13:00:00+08:00").getTime();
    await worker.tick(t0);
    // Hot-reload temperature to 0.45
    liveCfg = makeRuntimeConfig({ temperature: 0.45 });
    await worker.tick(t0 + 65 * 60_000);
    // Hot-reload temperature to 0
    liveCfg = makeRuntimeConfig({ temperature: 0 });
    await worker.tick(t0 + 130 * 60_000);

    assert.deepEqual(seenTemps, [0.7, 0.45, 0]);
  } finally {
    store.close();
  }
});
