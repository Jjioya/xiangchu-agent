// @ts-check

import test from "node:test";
import assert from "node:assert/strict";

import {
  stripThinking,
  stripToolCalls,
  parseXmlToolCalls,
  parseOutboundOutput,
  createStreamGuard,
} from "../src/llm/stream-guard.mjs";

test("stripThinking removes single, multiple, multiline, unclosed <think> and orphan </think>", () => {
  assert.equal(
    stripThinking("<think>先分析一下\n第二行</think>\n喝口水歇会儿吧。"),
    "喝口水歇会儿吧。"
  );
  assert.equal(
    stripThinking("<THINK>a</THINK>你好<think>b</think>世界"),
    "你好世界"
  );
  assert.equal(
    stripThinking("先说半句<think>突然卡住没闭合的思考"),
    "先说半句"
  );
  assert.equal(
    stripThinking("模型漏写了开标签的推理...</think>\n正文在这儿"),
    "正文在这儿"
  );
});

test("parseOutboundOutput intercepts [SILENT] and extracts [voice: style] cleanly", () => {
  assert.deepEqual(parseOutboundOutput("[SILENT]"), { type: "silent", text: "" });
  assert.deepEqual(
    parseOutboundOutput("<think>用户只是自言自语，保持安静</think>\n  [SILENT] "),
    { type: "silent", text: "" }
  );

  const voiced = parseOutboundOutput(
    "<think>轻松一点回复</think>[voice: 轻快] 哈哈那箱橘子也太坑了。"
  );
  assert.equal(voiced.type, "voice");
  assert.equal(voiced.voiceStyle, "轻快");
  assert.equal(voiced.text, "哈哈那箱橘子也太坑了。");

  // [voice: ...] appearing in the middle or on line 2 is treated as plain text and stripped before outbound delivery
  const midVoice = parseOutboundOutput("先说一句\n[voice: 轻声] 这句不当语音。");
  assert.equal(midVoice.type, "text");
  assert.equal(midVoice.voiceStyle, undefined);
  assert.equal(midVoice.text, "先说一句\n这句不当语音。");
});

test("createStreamGuard buffers across arbitrary chunk splits and leaks 0 typing / 0 chars on [SILENT]", () => {
  const chunks = ["<thi", "nk>内心戏", "很多</th", "ink>\n [SI", "LE", "NT]"];
  let typingCount = 0;
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => emitted.push(c),
  });

  for (const ch of chunks) {
    guard.push(ch);
  }
  const finalAction = guard.finalize();

  assert.equal(finalAction.type, "silent");
  assert.equal(typingCount, 0);
  assert.equal(emitted.length, 0);
  assert.equal(guard.getEmittedText(), "");
  assert.equal(guard.isSilent(), true);
});

test("createStreamGuard buffers split [voice: 温柔] as voice mode with 0 typing / 0 onCleanChunk", () => {
  const chunks = [
    "<thi",
    "nk>想一想</thi",
    "nk>  [voi",
    "ce: 温柔] 先别",
    "硬撑了，",
    "去倒杯热水。",
  ];
  let typingCount = 0;
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => emitted.push(c),
  });

  for (const ch of chunks) {
    guard.push(ch);
  }
  assert.equal(guard.isVoice(), true);
  assert.equal(typingCount, 0);
  assert.equal(emitted.length, 0);

  const finalAction = guard.finalize();

  assert.equal(finalAction.type, "voice");
  assert.equal(finalAction.voiceStyle, "温柔");
  assert.equal(finalAction.text, "先别硬撑了，去倒杯热水。");
  assert.equal(typingCount, 0);
  assert.equal(emitted.length, 0);
  assert.equal(guard.getEmittedText(), "");
});

test("createStreamGuard treats mid-text or second-line [voice: 轻声] as normal streaming text", () => {
  const chunks = [
    "先给你倒杯水，",
    "慢慢喝。\n[voice: 轻声] ",
    "别着急。",
  ];
  let typingCount = 0;
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => emitted.push(c),
  });

  for (const ch of chunks) {
    guard.push(ch);
  }
  const finalAction = guard.finalize();

  assert.equal(finalAction.type, "text");
  assert.equal(finalAction.voiceStyle, undefined);
  assert.equal(finalAction.text, "先给你倒杯水，慢慢喝。\n别着急。");
  assert.equal(typingCount, 1);
  assert.equal(emitted.join(""), finalAction.text);
  assert.equal(guard.isVoice(), false);
});

test("createStreamGuard degrades unclosed [voice: header (>64 chars) to normal text", () => {
  const longUnclosed = `[voice: ${"很".repeat(65)}一直没闭合`;
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => emitted.push(c),
  });

  guard.push(longUnclosed);
  const finalAction = guard.finalize();

  assert.equal(finalAction.type, "text");
  assert.equal(finalAction.voiceStyle, undefined);
  assert.equal(emitted.join(""), longUnclosed);
});

test("createStreamGuard flushes very short replies (< 8 chars) on finalize", () => {
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onCleanChunk: (c) => emitted.push(c),
  });
  guard.push("好");
  guard.push("呀");
  const finalAction = guard.finalize();

  assert.equal(finalAction.type, "text");
  assert.equal(finalAction.text, "好呀");
  assert.equal(emitted.join(""), "好呀");
});

test("stripToolCalls and parseXmlToolCalls handle valid, multiple, malformed, and unclosed <tool_call> tags", () => {
  assert.equal(
    stripToolCalls('<tool_call name="ask_butler">{"action":"read_file"}</tool_call>'),
    ""
  );
  assert.equal(
    stripToolCalls('我帮你看看\n<tool_call name="ask_butler">{"task":"unclosed"'),
    "我帮你看看"
  );
  assert.equal(stripToolCalls('残留</tool_call>正文'), "残留正文");

  const parsedMulti = parseXmlToolCalls(`
    <think>先想想要不要调用 <tool_call name="ask_butler">{"task":"示例"}</tool_call></think>
    我先查一下哦
    <tool_call name="ask_butler">
      {"action": "read_file", "path": "notes.txt"}
    </tool_call>
    <tool_call name="ask_butler">{"task": "查记忆"}</tool_call>
  `);
  assert.equal(parsedMulti.hasToolCallMarkup, true);
  assert.equal(parsedMulti.malformedCount, 0);
  assert.equal(parsedMulti.toolCalls.length, 2);
  assert.equal(parsedMulti.toolCalls[0].function.name, "ask_butler");
  assert.deepEqual(JSON.parse(parsedMulti.toolCalls[0].function.arguments), {
    action: "read_file",
    path: "notes.txt",
  });
  assert.deepEqual(JSON.parse(parsedMulti.toolCalls[1].function.arguments), {
    task: "查记忆",
  });
  assert.equal(parsedMulti.cleanText, "我先查一下哦");

  const malformed = parseXmlToolCalls(
    '<tool_call name="ask_butler">{bad json}</tool_call>'
  );
  assert.equal(malformed.hasToolCallMarkup, true);
  assert.equal(malformed.toolCalls.length, 0);
  assert.equal(malformed.malformedCount, 1);
  assert.equal(malformed.cleanText, "");

  const unclosed = parseXmlToolCalls(
    '<tool_call name="ask_butler">{"action":"read_file"'
  );
  assert.equal(unclosed.hasToolCallMarkup, true);
  assert.equal(unclosed.toolCalls.length, 0);
  assert.equal(unclosed.malformedCount, 1);
  assert.equal(unclosed.cleanText, "");

  const insideThinkOnly = parseXmlToolCalls(
    '<think>举例 <tool_call name="ask_butler">{"task":"x"}</tool_call></think>正常回复'
  );
  assert.equal(insideThinkOnly.hasToolCallMarkup, false);
  assert.equal(insideThinkOnly.toolCalls.length, 0);
});

test("createStreamGuard intercepts <tool_call across chunk splits and leaks 0 XML chars", () => {
  const chunks = [
    "<thi",
    "nk>思考</thi",
    "nk><to",
    "ol_ca",
    'll name="ask_butler">',
    '{"action":"read_file","path":"a.txt"}',
    "</tool_call>",
  ];
  let typingCount = 0;
  /** @type {string[]} */
  const emitted = [];
  const guard = createStreamGuard({
    onTyping: () => {
      typingCount += 1;
    },
    onCleanChunk: (c) => emitted.push(c),
  });

  for (const ch of chunks) {
    guard.push(ch);
  }
  assert.equal(guard.isToolCallHeld(), true);
  assert.equal(typingCount, 0);
  assert.equal(emitted.length, 0);

  const action = guard.finalize();
  assert.equal(action.type, "silent");
  assert.equal(action.text, "");
  assert.equal(emitted.join(""), "");

  // Mid-stream <tool_call after visible prose holds all subsequent text and never emits XML
  /** @type {string[]} */
  const midEmitted = [];
  const midGuard = createStreamGuard({
    onCleanChunk: (c) => midEmitted.push(c),
  });
  for (const ch of [
    "我先帮你查一下这个文件，",
    "<tool_",
    'call name="ask_butler">{"task":"x"}</tool_call>',
    "未闭合测试",
  ]) {
    midGuard.push(ch);
  }
  assert.equal(midGuard.isToolCallHeld(), true);
  assert.equal(midEmitted.join("").includes("<tool_call"), false);
  assert.equal(midEmitted.join("").includes("ask_butler"), false);
  const midAction = midGuard.finalize();
  assert.equal(midAction.text?.includes("<tool_call"), false);
  assert.equal(midAction.text?.includes("</tool_call>"), false);
});
