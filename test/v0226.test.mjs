// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import {
  buildReadOnlySnapshotExpression,
  stripTrailingSiteFooter,
} from "../src/butler/cdp-browser.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { SCHEMA_VERSION } from "../src/core/session-store.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function makeBaseRuntimeConfig(overrides = {}) {
  return {
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "test-chat",
        temperature: 0.7,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "test-key",
        model: "test-worker",
        temperature: 0.2,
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
      unsupportedFallbackText: "unavailable",
      outboundTtsEnabled: false,
    },
    butler: {
      enabled: true,
      maxSteps: 3,
      timeoutMs: 10000,
      maxSummaryChars: 400,
      allowedReadDirs: [],
    },
    ...overrides,
  };
}

/**
 * 构建极简只读 Mock DOM 节点（支持 nodeType / tagName / childNodes / matches / getAttribute / style）
 */
function makeText(value) {
  return {
    nodeType: 3,
    nodeValue: value,
    textContent: value,
    childNodes: [],
  };
}

function makeEl(tagName, opts = {}, children = []) {
  const attrs = opts.attrs || {};
  const classes = String(attrs.class || "")
    .split(/\s+/)
    .filter(Boolean);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    nodeName: tagName.toUpperCase(),
    hidden: Boolean(opts.hidden),
    childNodes: children,
    style: opts.style || {},
    getAttribute: (name) => (name in attrs ? attrs[name] : null),
    matches: (selectorStr) => {
      const sels = String(selectorStr)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const id = String(attrs.id || "").toLowerCase();
      const cls = String(attrs.class || "").toLowerCase();
      for (const s of sels) {
        if (s.toLowerCase() === tagName.toLowerCase()) return true;
        if (s === "[hidden]" && Boolean(opts.hidden)) return true;
        if (s === "[aria-hidden='true']" && attrs["aria-hidden"] === "true") return true;
        const idContains = s.match(/^\[id\*='([^']+)' i\]$/);
        if (idContains && id.includes(idContains[1].toLowerCase())) return true;
        const clsContains = s.match(/^\[class\*='([^']+)' i\]$/);
        if (clsContains && cls.includes(clsContains[1].toLowerCase())) return true;
      }
      return false;
    },
    remove: () => {
      throw new Error(`read-only snapshot must NOT mutate live DOM (called remove on ${tagName})`);
    },
    cloneNode: () => {
      throw new Error(`read-only snapshot should not rely on detached clone.innerText (${tagName})`);
    },
    get classList() {
      return classes;
    },
  };
  return el;
}

test("v0.2.26 (0): package version bumped to 0.2.26 and SCHEMA_VERSION stays 8", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
});

test("v0.2.26 (1): stripTrailingSiteFooter never deletes 5060-char single line or prose mentioning footer keywords", () => {
  // 1a. 极端单行场景：5060 字正文 + 末尾紧跟「举报电话：010-84158300」
  const body5060 = "这是一段小黑盒评测长帖正文内容。".repeat(316).slice(0, 5060);
  const collapsedPayload = [
    "小黑盒",
    "帖子标题",
    "作者昵称",
    "2026-12-19",
    "浏览 1234",
    "标签 游戏",
    `${body5060} 举报电话：010-84158300`,
  ].join("\n");
  assert.equal(collapsedPayload.split("\n").length, 7);

  const resCollapsed = stripTrailingSiteFooter(collapsedPayload);
  assert.equal(resCollapsed.footerStripped, false);
  assert.equal(resCollapsed.strippedLines, 0);
  assert.equal(resCollapsed.footerStripFallback, "line_too_long");
  assert.equal(resCollapsed.text, collapsedPayload);
  assert.ok(resCollapsed.text.includes(body5060));

  // 1b. 正常 232 行多行场景，最后一行是超过 160 字的正文段落且末尾含「举报电话：010-84158300」
  const lines231 = Array.from({ length: 231 }, (_, i) => `第${i + 1}行正文内容`);
  const longLastLine = `${"详细评测总结。".repeat(30)}如遇诈骗可拨打举报电话：010-84158300`;
  const multi232 = [...lines231, longLastLine].join("\n");
  const res232 = stripTrailingSiteFooter(multi232);
  assert.equal(res232.footerStripped, false);
  assert.equal(res232.footerStripFallback, "line_too_long");
  assert.equal(res232.text, multi232);

  // 1c. 全部页脚正则均已锚定：短正文行内包含 ICP / 公网安备 / 举报电话 / 版权所有 也不得误删
  const proseCases = [
    "这篇文章讨论了京ICP备15012345号-1的申请流程",
    "我在网页底部看到京公网安备 11010502030001号这个编号",
    "如果看到不良内容可以拨打举报电话：010-84158300 反馈",
    "版权所有归原作者吗？今天大家来聊聊这个问题。",
  ];
  for (const line of proseCases) {
    const out = stripTrailingSiteFooter(`第一段正文\n${line}`);
    assert.equal(out.footerStripped, false, `must not strip prose line: ${line}`);
    assert.equal(out.text, `第一段正文\n${line}`);
  }
});

test("v0.2.26 (2): stripTrailingSiteFooter strips real standalone footers and falls back on extreme ratios/fragments", async () => {
  // 2a. 正常多行末尾独立短行页脚仍能正确剥离
  const bodyLines = Array.from({ length: 12 }, (_, i) => `这是正常正文第 ${i + 1} 段，内容扎实完整。`);
  const withFooter = [
    ...bodyLines,
    "关于我们 | 联系我们 | 用户协议 | 隐私政策",
    "立即下载小黑盒 APP",
    "京ICP备15012345号-1 | 京公网安备 11010502030001号",
    "违法和不良信息举报电话：010-84158300",
    "Copyright © 2026 Xiaoheihe All Rights Reserved.",
  ].join("\n");
  const stripped = stripTrailingSiteFooter(withFooter);
  assert.equal(stripped.footerStripped, true);
  assert.equal(stripped.strippedLines, 5);
  assert.equal(stripped.footerStripFallback, undefined);
  assert.equal(stripped.text, bodyLines.join("\n"));

  // 2b. 安全阀：原文 > 400 字符且剥离比例 > 40% -> 回退原文
  const mediumBody = "有效正文段落。".repeat(32); // 224 chars
  const fakeHugeFooter = Array.from(
    { length: 12 },
    () => "关于我们 | 联系我们 | 用户协议 | 隐私政策"
  ).join("\n"); // > 200 chars -> > 45% removed, total > 400
  const ratioInput = `${mediumBody}\n${fakeHugeFooter}`;
  assert.ok(ratioInput.length > 400);
  const ratioRes = stripTrailingSiteFooter(ratioInput);
  assert.equal(ratioRes.footerStripped, false);
  assert.equal(ratioRes.strippedLines, 0);
  assert.equal(ratioRes.footerStripFallback, "ratio_exceeded");
  assert.equal(ratioRes.text, ratioInput);

  // 2c. 安全阀：剥离后仅剩极短残片（原文 > 40 字符，剩余 < 20 字符）-> 回退原文
  const tinyFragmentInput = [
    "标题",
    "立即下载小黑盒 APP",
    "京ICP备15012345号-1",
    "违法和不良信息举报电话：010-84158300",
  ].join("\n");
  assert.ok(tinyFragmentInput.length > 40);
  const fragRes = stripTrailingSiteFooter(tinyFragmentInput);
  assert.equal(fragRes.footerStripped, false);
  assert.equal(fragRes.strippedLines, 0);
  assert.equal(fragRes.footerStripFallback, "remaining_too_short");
  assert.equal(fragRes.text, tinyFragmentInput);

  // 2d. mcp-bus _runBrowserSnapshot 在诊断行透传 footerStripFallback
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({}),
    cdpBrowser: /** @type {any} */ ({
      isEnabled: () => true,
      snapshotPage: async () => ({
        ok: true,
        tabId: "tab-x",
        url: "https://www.xiaoheihe.cn/app/bbs/link/999?x=1",
        title: "测试帖",
        text: "保留下来的完整正文",
        totalChars: 9,
        truncated: false,
        waitMs: 50,
        retries: 0,
        footerStripped: false,
        footerStripFallback: "line_too_long",
        links: [],
      }),
    }),
  });
  const snapRes = await bus.callTool(
    "browser_snapshot",
    {},
    { attachments: [], outputDir: "", allowedReadDirs: [] }
  );
  assert.equal(snapRes.ok, true);
  assert.match(
    snapRes.content,
    /waitMs=50, retries=0, footerStripped=false, footerStripFallback=line_too_long/
  );
});

test("v0.2.26 (3): buildReadOnlySnapshotExpression preserves block-level newlines without mutating DOM", () => {
  const articleRoot = makeEl("article", {}, [
    makeEl("h1", {}, [makeText("文章主标题")]),
    makeEl("p", {}, [
      makeText("第一段"),
      makeEl("span", {}, [makeText("行内重点")]),
      makeText("结束。"),
    ]),
    makeEl("div", {}, [
      makeText("第二段前"),
      makeEl("br"),
      makeText("第二段后"),
    ]),
    makeEl("section", {}, [
      makeEl("ul", {}, [
        makeEl("li", {}, [makeText("列表项一")]),
        makeEl("li", {}, [makeText("列表项二")]),
      ]),
    ]),
    makeEl("table", {}, [
      makeEl("tr", {}, [
        makeEl("td", {}, [makeText("单元格A")]),
        makeEl("td", {}, [makeText("单元格B")]),
      ]),
      makeEl("tr", {}, [
        makeEl("td", {}, [makeText("单元格C")]),
        makeEl("td", {}, [makeText("单元格D")]),
      ]),
    ]),
    makeEl("div", { style: { whiteSpace: "pre-wrap" } }, [
      makeText("预格式行1\n预格式行2"),
    ]),
    makeEl("div", { attrs: { class: "comment-list" } }, [makeText("应被过滤的评论")]),
    makeEl("div", { style: { display: "none" } }, [makeText("应被过滤的隐藏内容")]),
    makeEl("footer", {}, [makeText("立即下载小黑盒 APP")]),
  ]);

  const sandbox = {
    window: {
      location: { href: "https://example.com/post/1" },
      getComputedStyle: (el) => ({
        display: el.style?.display || "block",
        visibility: el.style?.visibility || "visible",
        opacity: el.style?.opacity || "1",
        whiteSpace: el.style?.whiteSpace || "normal",
      }),
    },
    document: {
      title: "Mock 文章",
      body: articleRoot,
      querySelector: (sel) => (sel.includes("article") ? articleRoot : null),
      querySelectorAll: () => [],
    },
  };

  const expr = buildReadOnlySnapshotExpression(6000);
  assert.match(expr, /const MAX_CHARS = 6000;/);
  const val = vm.runInNewContext(expr, sandbox);
  const lines = String(val.text || "").split("\n");

  assert.ok(lines.length >= 9, `expected multi-line output, got ${lines.length} lines: ${val.text}`);
  assert.deepEqual(lines, [
    "文章主标题",
    "第一段行内重点结束。",
    "第二段前",
    "第二段后",
    "列表项一",
    "列表项二",
    "单元格A 单元格B",
    "单元格C 单元格D",
    "预格式行1",
    "预格式行2",
  ]);
  assert.doesNotMatch(val.text, /应被过滤的评论|应被过滤的隐藏内容|立即下载小黑盒/);
});

test("v0.2.26 (4): butler-runner browser reading order rule and maxSteps final-step closing directive", async () => {
  /** @type {Array<{ msgs: any[], tools: any }>} */
  const calls = [];
  const fakeMcpBus = {
    getOutputDir: () => "",
    getAllowedReadDirs: () => [],
    listTools: async () => [
      {
        type: "function",
        function: {
          name: "browser_open",
          description: "open",
          parameters: { type: "object", properties: {} },
        },
      },
      {
        type: "function",
        function: {
          name: "browser_snapshot",
          description: "snap",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    callTool: async (name) => ({ ok: true, content: `mock result for ${name}` }),
  };

  // 4a. maxSteps = 2：第 1 步调用工具，第 2 步（最后一步）移除 tools 并注入收尾指令
  const runner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_profile, msgs, opts) => {
        calls.push({ msgs: msgs.map((m) => ({ ...m })), tools: opts?.tools });
        if (calls.length === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_open_1",
                type: "function",
                function: { name: "browser_open", arguments: "{}" },
              },
            ],
            usage: null,
          };
        }
        return {
          content: "仅打开了网页，步数已用尽尚未拿到正文。",
          usage: null,
        };
      },
    }),
    mcpBus: /** @type {any} */ (fakeMcpBus),
    getRuntimeConfig: () =>
      /** @type {any} */ (makeBaseRuntimeConfig({ butler: { enabled: true, maxSteps: 2 } })),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const res = await runner.run({ task: "读一篇小黑盒帖子" });
  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);

  // 检查系统提示词包含 browser_open → browser_snapshot 优先、限制 browser_screenshot 及防重复重抓
  const sysPrompt = String(calls[0].msgs[0].content || "");
  assert.match(sysPrompt, /browser_open\s*→\s*browser_snapshot/);
  assert.match(sysPrompt, /除非用户明确要求查看页面排版\/图片或\s*snapshot\s*确为空，否则不要调用\s*browser_screenshot/);
  assert.match(sysPrompt, /避免对同一页反复无意义重抓\s*snapshot/);

  // 第 1 步有 tools，且尚未注入末步收尾指令
  assert.ok(Array.isArray(calls[0].tools) && calls[0].tools.length > 0);
  assert.equal(
    calls[0].msgs.some((m) => String(m.content || "").includes("工具调用步数已用尽")),
    false
  );

  // 第 2 步（maxSteps 末步）移除 tools 且注入防 XML/JSON 与防编造后台步骤提示
  assert.equal(calls[1].tools, undefined);
  const lastMsg = calls[1].msgs[calls[1].msgs.length - 1];
  assert.equal(lastMsg.role, "system");
  assert.match(lastMsg.content, /工具调用步数已用尽，本轮已无可用工具/);
  assert.match(lastMsg.content, /严禁输出任何\s*XML\/JSON\s*工具调用标记/);
  assert.match(lastMsg.content, /勿编造后续后台步骤/);

  // 4b. maxSteps = 1 边界：首步即末步，同样移除 tools 并注入收尾指令
  /** @type {Array<{ msgs: any[], tools: any }>} */
  const oneStepCalls = [];
  const oneStepRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_profile, msgs, opts) => {
        oneStepCalls.push({ msgs: msgs.map((m) => ({ ...m })), tools: opts?.tools });
        return { content: "当前无可用工具，直接汇报。", usage: null };
      },
    }),
    mcpBus: /** @type {any} */ (fakeMcpBus),
    getRuntimeConfig: () =>
      /** @type {any} */ (makeBaseRuntimeConfig({ butler: { enabled: true, maxSteps: 1 } })),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  await oneStepRunner.run({ task: "单步边界测试" });
  assert.equal(oneStepCalls.length, 1);
  assert.equal(oneStepCalls[0].tools, undefined);
  assert.match(
    String(oneStepCalls[0].msgs[oneStepCalls[0].msgs.length - 1].content || ""),
    /工具调用步数已用尽，本轮已无可用工具/
  );
});
