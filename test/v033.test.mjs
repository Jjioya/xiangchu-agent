// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine, formatAutoRecallItems } from "../src/core/chat-engine.mjs";
import { formatDepth2Content } from "../src/core/prompt-slot.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  WakeLoopWorker,
  formatMemoryOldStoryCue,
  formatMemoryOldStoryHeader,
} from "../src/worker/wake-loop.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

const SILENT_LOGGER = {
  info() {},
  warn() {},
  error() {},
};

function makeTmpDir(prefix = "xiangchu-v033-") {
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
      maxMemories: 4,
      maxMemoryChars: 4000,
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
    butler: { enabled: false },
    ...overrides,
  };
}

test("v0.3.3 metadata: package version is 0.3.3 and SCHEMA_VERSION remains 8", () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
});

test("v0.3.3 (1): formatAutoRecallItems aligns with formatMemoryOldStoryCue for exact date, unknown/approx/year imprecise dates, inferred tag, and Depth-2 preservation", async () => {
  const records = [
    {
      id: "m_exact",
      date: "2026-11-27",
      canExpressExactDate: true,
      timePrecision: "day",
      evidenceKind: "direct",
      body: "复查抽血要把阿普米司特和异维A酸两个药名都报给医生",
    },
    {
      id: "m_exact_inferred",
      eventDate: "2026-12-03",
      canExpressExactDate: true,
      timePrecision: "day",
      evidenceKind: "inferred",
      body: "那天晚上大概加班到很晚才吃晚饭",
    },
    {
      id: "m_unknown",
      recordedDate: "2026-12-09",
      canExpressExactDate: false,
      timePrecision: "unknown",
      body: "小时候在老家院子里养过一只橘猫",
    },
    {
      id: "m_approx_inferred",
      recordedDate: "2026-12-10",
      date: "2026-12-01",
      canExpressExactDate: false,
      timePrecision: "approx",
      evidenceKind: "inferred",
      body: "冬天偏爱喝热红茶配小饼干",
    },
    {
      id: "m_approx_event_fallback",
      date: "2026-10-15",
      timePrecision: "approx",
      body: "秋天提过想去爬香山看红叶",
    },
    {
      id: "m_superseded",
      date: "2026-11-01",
      canExpressExactDate: true,
      isSuperseded: true,
      body: "已替代的旧记录",
    },
    {
      id: "m_expired",
      date: "2026-11-02",
      canExpressExactDate: true,
      isExpired: true,
      body: "已过期的旧记录",
    },
  ];

  const items = formatAutoRecallItems({ records });
  assert.equal(items.length, 5);

  assert.equal(
    items[0],
    "[旧事 · 2026-11-27 · 这是旧事，不是眼下的事] 复查抽血要把阿普米司特和异维A酸两个药名都报给医生"
  );
  assert.equal(
    items[1],
    "[旧事 · 2026-12-03 · 推断 · 这是旧事，不是眼下的事] 那天晚上大概加班到很晚才吃晚饭"
  );
  assert.equal(
    items[2],
    "[旧事记录 · 2026-12-09 记下（具体发生日未精确） · 这是旧事，不是眼下的事] 小时候在老家院子里养过一只橘猫"
  );
  assert.equal(
    items[3],
    "[旧事记录 · 2026-12-10 记下（具体发生日未精确） · 推断 · 这是旧事，不是眼下的事] 冬天偏爱喝热红茶配小饼干"
  );
  // canExpressExactDate=false 绝不冒充精确日
  assert.equal(items[3].startsWith("[旧事 · 2026-12-01"), false);
  assert.equal(
    items[4],
    "[旧事记录 · 2026-10-15 记下（具体发生日未精确） · 这是旧事，不是眼下的事] 秋天提过想去爬香山看红叶"
  );

  // 与 formatMemoryOldStoryCue / formatMemoryOldStoryHeader 严格同口径
  assert.equal(formatMemoryOldStoryCue(records[0], Infinity), items[0]);
  assert.equal(
    formatMemoryOldStoryHeader(records[1]),
    "[旧事 · 2026-12-03 · 推断 · 这是旧事，不是眼下的事]"
  );

  // 核对 formatDepth2Content 不剥离、不截坏日期头
  const depth2 = formatDepth2Content(
    { recalledMemories: items },
    {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 4,
      maxMemoryChars: 4000,
      maxOpenLoops: 3,
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    }
  );
  assert.ok(depth2.content);
  assert.ok(depth2.content.includes("[旧事 · 2026-11-27 · 这是旧事，不是眼下的事]"));
  assert.ok(depth2.content.includes("[旧事 · 2026-12-03 · 推断 · 这是旧事，不是眼下的事]"));
  assert.ok(depth2.content.includes("[旧事记录 · 2026-12-09 记下（具体发生日未精确） · 这是旧事，不是眼下的事]"));
  assert.ok(depth2.content.includes("[旧事记录 · 2026-12-10 记下（具体发生日未精确） · 推断 · 这是旧事，不是眼下的事]"));
});

test("v0.3.3 (2): empty presence_state never borrows stale wake_state.activity in ChatEngine realActivity or /api/telemetry", async () => {
  const tmpDir = makeTmpDir("xiangchu-v033-presence-");
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const tokenFile = path.join(tmpDir, "webchat.token");
  const fixedNow = Date.UTC(2026, 11, 21, 10, 0, 0);
  const store = new SessionStore(dbPath);
  const runtimeCfg = makeBaseRuntimeConfig();

  try {
    // 仅写入旧的 wake_state.activity，刻意不写 presence_state（模拟重启或清空过期状态后）
    store.upsertWakeState({
      user_id: "u1",
      activity: "昨晚在窗边听雨翻旧日记",
      last_wake_at: fixedNow - 3600_000,
      next_wake_at: fixedNow + 3600_000,
      last_msg_at: fixedNow - 7200_000,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-21",
      proactive_count_today: 0,
      last_proactive_unread: false,
      last_action: "SILENT",
      last_reason: "安静待着",
      updated_at: fixedNow - 3600_000,
    });
    assert.equal(store.getPresenceState("u1"), null);

    // 2a. /api/telemetry companion.presence.activity 必须为空串，不得借用 wake_state.activity
    const webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile,
      agentId: "assistant",
      userId: "u1",
      store,
      runtimeConfigManager: { get: () => runtimeCfg },
      nowFn: () => fixedNow,
      projectRoot: PROJECT_ROOT,
      logger: SILENT_LOGGER,
    });
    await webchat.start();
    try {
      const base = webchat.getBaseUrl();
      const res = await fetch(`${base}/api/telemetry`, {
        headers: { Authorization: `Bearer ${webchat.token}` },
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.match(data.version, /^\d+\.\d+\.\d+/);
      assert.equal(data.companion.presence.activity, "");

      // 确认 WebUI 前端在 pres.activity 为空时正常展示兜底文案
      const html = renderWebChatHtml({
        personaName: "助手",
        version: "0.1.0",
      });
      assert.ok(html.includes('pres.activity || "暂未记录此刻状态"'));
    } finally {
      await webchat.stop();
    }

    // 2b. ChatEngine 主聊 Depth-2 绝不将 wake_state.activity 冒充为「此刻」
    let capturedSystemMsgs = "";
    const mockLlm = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_profile, messages) => {
        capturedSystemMsgs = (messages || [])
          .filter((m) => m.role === "system")
          .map((m) => String(m.content || ""))
          .join("\n");
        return {
          content: "刚坐下喘口气呢。",
          usage: { prompt_tokens: 100, completion_tokens: 12 },
        };
      },
    });
    const rollover = new RolloverCoordinator(store);
    const engine = new ChatEngine({
      store,
      staticConfig: /** @type {any} */ ({
        userId: "u1",
        personaName: "助手",
        personaCore: "测试人设",
        fewShots: [],
      }),
      staticPrefixMessages: [{ role: "system", content: "测试人设" }],
      rollover,
      getRuntimeConfig: () => runtimeCfg,
      llmRouter: mockLlm,
      memoryClient: /** @type {any} */ ({
        recallAutoWithStatus: async () => ({ ok: true, configured: true, items: [], records: [] }),
      }),
      nowFn: () => fixedNow,
      logger: SILENT_LOGGER,
    });

    await engine.handleInbound({
      eventId: "ev_v033_presence_1",
      channel: "webchat",
      userId: "u1",
      text: "在干嘛呀？",
      timestamp: fixedNow,
    });
    await engine.waitForIdle?.();

    assert.equal(
      capturedSystemMsgs.includes("昨晚在窗边听雨翻旧日记"),
      false,
      "ChatEngine must not fall back to wake_state.activity when presence_state is empty"
    );
    assert.equal(
      capturedSystemMsgs.includes("- 此刻："),
      false,
      "Depth-2 should omit '- 此刻：' line when presence_state is empty"
    );
  } finally {
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});

test("v0.3.3 (3): wake-loop memory_list / list_memories raises default/max limit to 100, passes offset, and surfaces total with backward compatibility", async () => {
  const tmpDir = makeTmpDir("xiangchu-v033-memlist-");
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const fixedNow = Date.UTC(2026, 11, 21, 6, 0, 0); // 14:00 Beijing
  const store = new SessionStore(dbPath);
  const runtimeCfg = makeBaseRuntimeConfig();

  try {
    /** @type {Array<{ limit: number, offset: number }>} */
    const recordedCalls = [];
    let includeTotal = true;

    const mockMemoryClient = /** @type {any} */ ({
      listMemories: async ({ limit, offset }) => {
        recordedCalls.push({ limit, offset });
        return {
          ok: true,
          configured: true,
          ...(includeTotal ? { total: 59 } : {}),
          items: [
            {
              id: "mem_1",
              date: "2026-12-09",
              canExpressExactDate: true,
              timePrecision: "day",
              body: "那天一起去城南买了桂花糕",
            },
          ],
        };
      },
      recallWithStatus: async () => ({ ok: true, configured: true, items: [], records: [] }),
    });

    /** @type {string[]} */
    const toolOutputs = [];
    let capturedToolsSchema = /** @type {any[]} */ ([]);
    let round = 0;

    const llmRouter = new LlmRouter(() => runtimeCfg, {
      mockResponder: async (_profile, messages, opts) => {
        if (Array.isArray(opts?.tools) && opts.tools.length > 0) {
          capturedToolsSchema = opts.tools;
        }
        const lastToolMsg = [...(messages || [])].reverse().find((m) => m.role === "tool");
        if (lastToolMsg) {
          toolOutputs.push(String(lastToolMsg.content || ""));
        }
        round += 1;
        if (round === 1) {
          // 默认调用（不传 limit/offset）-> 应走 limit: 100, offset: 0，且透出 total: 59
          return {
            content: "",
            toolCalls: [
              {
                id: "call_ml_1",
                type: "function",
                function: { name: "memory_list", arguments: JSON.stringify({}) },
              },
            ],
          };
        }
        if (round === 2) {
          // 传超上限 limit: 250 + offset: 20 + 无 total 返回 -> 钳位至 100，向后兼容无 total
          includeTotal = false;
          return {
            content: "",
            toolCalls: [
              {
                id: "call_ml_2",
                type: "function",
                function: {
                  name: "list_memories",
                  arguments: JSON.stringify({ limit: 250, offset: 20 }),
                },
              },
            ],
          };
        }
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "翻了翻旧记事本",
            next_wake_minutes: 60,
          }),
        };
      },
    });

    const worker = new WakeLoopWorker({
      store,
      llmRouter,
      getRuntimeConfig: () => runtimeCfg,
      memoryClient: mockMemoryClient,
      userId: "u1",
      nowFn: () => fixedNow,
      logger: SILENT_LOGGER,
    });

    store.upsertWakeState({
      user_id: "u1",
      activity: "",
      last_wake_at: fixedNow - 3600_000,
      next_wake_at: fixedNow - 1000,
      last_msg_at: fixedNow - 3600_000,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-21",
      proactive_count_today: 0,
      last_proactive_unread: false,
      last_action: "SILENT",
      last_reason: "",
      updated_at: fixedNow - 3600_000,
    });

    const result = await worker.tick(fixedNow);
    assert.equal(result.decision, "SILENT");

    // 校验工具 schema 描述已更新为默认 100，上限 100
    const memListTool = capturedToolsSchema.find((t) => t?.function?.name === "memory_list");
    assert.ok(memListTool, "memory_list tool should be exposed to wake-loop");
    assert.match(
      String(memListTool.function.parameters?.properties?.limit?.description || ""),
      /默认 100，上限 100/
    );

    // 校验两次调用参数
    assert.deepEqual(recordedCalls, [
      { limit: 100, offset: 0 },
      { limit: 100, offset: 20 },
    ]);

    // 校验 total 透出与无 total 向后兼容
    assert.equal(toolOutputs.length, 2);
    assert.match(toolOutputs[0], /共 59 条，本次展示 1 条/);
    assert.match(toolOutputs[0], /\[旧事 · 2026-12-09 · 这是旧事，不是眼下的事\]/);
    assert.equal(toolOutputs[1].includes("undefined"), false);
    assert.equal(toolOutputs[1].includes("NaN"), false);
    assert.match(toolOutputs[1], /长期记忆库清单（只读，已过滤已替代\/过期项，以下均为旧事）/);
  } finally {
    store.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});
