// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadStaticPrefix,
  assemblePromptMessages,
  formatDepth2Content,
} from "../src/core/prompt-slot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DEPTH_CFG = {
  positionFromEnd: 2,
  role: /** @type {'system'} */ ("system"),
  maxMemories: 2,
  maxOpenLoops: 3,
  openLoopTtlDays: 14,
  maxVerbalHabits: 2,
  verbalHabitTtlDays: 14,
};

test("loadStaticPrefix falls back to local sample core persona and locks byte-identical prefix", () => {
  const fewShotPath = path.join(PROJECT_ROOT, "config", "few-shots.example.json");
  const fewShots = JSON.parse(fs.readFileSync(fewShotPath, "utf8"));
  const { staticMessages, coreSourcePath } = loadStaticPrefix({
    coreMdPath: path.join(PROJECT_ROOT, "config", "__nonexistent_persona__.md"),
    fallbackCoreMdPath: path.join(PROJECT_ROOT, "config", "persona-core.sample.md"),
    hostManualPath: path.join(PROJECT_ROOT, "config", "host-manual.md"),
    fewShotPath,
  });

  assert.ok(coreSourcePath.endsWith("persona-core.sample.md"));
  // 1 system (core + manual) + N few-shot pairs (N * 2 msgs)
  assert.equal(staticMessages.length, fewShots.length * 2 + 1);
  assert.equal(staticMessages[0].role, "system");
  assert.match(staticMessages[0].content, /核心人设底色/);
  assert.match(staticMessages[0].content, /xiangchu-agent 宿主行为手册/);
  assert.equal(staticMessages[1].role, "user");
  assert.equal(staticMessages[2].role, "assistant");
});

test("Depth-2 inserts role='system' precisely before messages[messages.length - 2] while preserving locked static prefix", () => {
  const staticMessages = [
    { role: /** @type {'system'} */ ("system"), content: "CORE+MANUAL" },
    { role: /** @type {'user'} */ ("user"), content: "fs-u1" },
    { role: /** @type {'assistant'} */ ("assistant"), content: "fs-a1" },
  ];

  const conversation = [
    { role: /** @type {'user'} */ ("user"), content: "u1" },
    { role: /** @type {'assistant'} */ ("assistant"), content: "<think>secret</think>a1" },
    { role: /** @type {'user'} */ ("user"), content: "u2" },
    { role: /** @type {'assistant'} */ ("assistant"), content: "a2" },
    { role: /** @type {'user'} */ ("user"), content: "u3-current" },
  ];

  const res = assemblePromptMessages({
    staticMessages,
    conversationMessages: conversation,
    depth2Payload: {
      currentActivity: "刚泡了杯热茶",
      openLoops: ["床垫到货要验"],
      recalledMemories: ["喝美式不加糖"],
      verbalHabits: ["最近别总说「受着就好」"],
    },
    depthConfig: DEPTH_CFG,
    stripHistoryThinking: true,
  });

  // Total: 3 static + 5 conversation + 1 depth2 = 9
  assert.equal(res.messages.length, 9);

  // Prefix Cache bytes locked at indices 0..2
  assert.deepEqual(res.messages.slice(0, 3), staticMessages);

  // Historical <think> stripped from a1
  assert.equal(res.messages[4].content, "a1");

  // Depth-2 inserted right before the last 2 messages (index 6; followed by index 7 "a2" and index 8 "u3-current")
  assert.equal(res.depth2InsertedAt, 6);
  assert.equal(res.messages[6].role, "system");
  assert.match(res.messages[6].content, /床垫到货要验/);
  assert.match(res.messages[6].content, /喝美式不加糖/);
  assert.equal(res.messages[7].content, "a2");
  assert.equal(res.messages[8].content, "u3-current");
  assert.equal(res.messages.length - 1 - 6, 2);
});

test("Depth-2 clamps after static prefix on first-turn single-message conversation (never splits Prefix Cache)", () => {
  const staticMessages = [
    { role: /** @type {'system'} */ ("system"), content: "STATIC_SYS" },
    { role: /** @type {'user'} */ ("user"), content: "FS_U" },
    { role: /** @type {'assistant'} */ ("assistant"), content: "FS_A" },
  ];

  const res = assemblePromptMessages({
    staticMessages,
    conversationMessages: [{ role: "user", content: "first-hello" }],
    depth2Payload: { openLoops: ["明晚取快递"] },
    depthConfig: DEPTH_CFG,
  });

  assert.deepEqual(res.messages.slice(0, 3), staticMessages);
  assert.equal(res.depth2InsertedAt, 3);
  assert.equal(res.messages[3].role, "system");
  assert.equal(res.messages[4].content, "first-hello");
});

test("Depth-2 strictly enforces budget caps (maxMemories=2, maxOpenLoops=3, maxVerbalHabits=2) and skips empty payload", () => {
  const formatted = formatDepth2Content(
    {
      recalledMemories: ["m1", "m2", "m3", "m4"],
      openLoops: ["l1", "l2", "l3", "l4", "l5"],
      verbalHabits: ["h1", "h2", "h3"],
    },
    DEPTH_CFG
  );

  assert.ok(formatted.content);
  assert.deepEqual(formatted.counts, {
    memories: 2,
    openLoops: 3,
    verbalHabits: 2,
  });
  assert.match(formatted.content, /m1/);
  assert.match(formatted.content, /m2/);
  assert.doesNotMatch(formatted.content, /m3/);
  assert.match(formatted.content, /l3/);
  assert.doesNotMatch(formatted.content, /l4/);
  assert.match(formatted.content, /h2/);
  assert.doesNotMatch(formatted.content, /h3/);

  const empty = formatDepth2Content(
    { recalledMemories: [], openLoops: [], verbalHabits: [] },
    DEPTH_CFG
  );
  assert.equal(empty.content, null);
});


test("v0.2.17 sparse static history anchors: <15m skipped, >=15m & cross-day attached, byte-identical on re-assembly, static prefix untouched", () => {
  const staticMessages = Object.freeze([
    Object.freeze({ role: /** @type {'system'} */ ("system"), content: "STATIC_CORE_LOCKED" }),
  ]);
  const t0 = new Date(2026, 11, 17, 21, 40, 0).getTime();
  const t1 = t0 + 5 * 60_000; // +5m (<15m, same day -> no anchor)
  const t2 = t1 + 15 * 60_000; // +15m (>=15m -> anchor)
  const t3 = new Date(2026, 11, 18, 8, 54, 0).getTime(); // cross-day + ~11h -> anchor

  const conv = [
    { role: /** @type {'user'} */ ("user"), content: "第一句", created_at: t0 },
    { role: /** @type {'assistant'} */ ("assistant"), content: "第二句", created_at: t1 },
    { role: /** @type {'user'} */ ("user"), content: "隔了十五分钟回来", created_at: t2 },
    { role: /** @type {'assistant'} */ ("assistant"), content: "早呀", created_at: t3 },
  ];

  const run1 = assemblePromptMessages({
    staticMessages,
    conversationMessages: conv,
    depth2Payload: null,
    depthConfig: DEPTH_CFG,
  });
  const run2 = assemblePromptMessages({
    staticMessages,
    conversationMessages: conv,
    depth2Payload: null,
    depthConfig: DEPTH_CFG,
  });

  // 缓存稳态：重复组装两次字节完全一致
  assert.equal(JSON.stringify(run1.messages), JSON.stringify(run2.messages));
  // 静态前缀零改动
  assert.equal(run1.messages[0].content, "STATIC_CORE_LOCKED");
  // 第 1 条无前置锚点，第 2 条间隔 5 分钟无锚点
  assert.equal(run1.messages[1].content, "第一句");
  assert.equal(run1.messages[2].content, "第二句");
  // 第 3 条间隔 15 分钟加静态锚点
  assert.match(String(run1.messages[3].content), /^\[12-17 22:00 · 距上一条 15 分\]\n隔了十五分钟回来$/);
  // 第 4 条跨天且隔了近 11 小时加静态锚点，不含相对时间“前”
  assert.match(String(run1.messages[4].content), /^\[12-18 08:54 · 距上一条 10 小时 54 分\]\n早呀$/);
  assert.equal(String(run1.messages[4].content).includes("前"), false);
});
