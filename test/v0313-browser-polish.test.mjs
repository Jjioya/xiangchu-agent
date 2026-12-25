// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CdpBrowserClient,
  MAX_LAST_OPENED_BY_TAB,
  detectBrowserRiskControl,
  normalizeBrowserOpenKey,
  RISK_CONTROL_HARD_STOP_NOTICE,
} from "../src/butler/cdp-browser.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import {
  ButlerRunner,
  DEFAULT_VISION_MAX_SUMMARY_CHARS,
  MAX_VISION_SUMMARY_CHARS,
} from "../src/butler/butler-runner.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { SCHEMA_VERSION } from "../src/core/session-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 构造最小合法 JPEG
 * @param {number} [padBytes]
 * @returns {Buffer}
 */
function buildSyntheticJpeg(padBytes = 2048) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const body = Buffer.alloc(Math.max(16, padBytes), 0x4c);
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([head, body, tail]);
}

/**
 * 构建可控动态导航 Mock CDP 环境（跟踪每次 Page.navigate 的真实 URL 与次数）
 * @param {{
 *   initialUrl?: string,
 *   pageTitle?: string,
 *   pageText?: string,
 *   imageUrls?: string[],
 *   totalFound?: number,
 *   skippedDuplicate?: number,
 *   skippedSmallOrMeta?: number
 * }} [opts]
 */
function createDynamicMockBrowserEnv(opts = {}) {
  let currentUrl =
    opts.initialUrl ??
    "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_TOK_1&xsec_source=pc_feed";
  let pageTitle = opts.pageTitle ?? "测试页面标题";
  let pageText = opts.pageText ?? "这是一段正常的测试页面正文内容，用于验证浏览器导航与读图逻辑。";
  const imageUrls =
    opts.imageUrls ??
    Array.from({ length: 9 }, (_, i) =>
      `https://sns-webpic-qc.xhscdn.com/20261225/pic_${i + 1}.jpg?xsec_token=IMG_SECRET_${i + 1}`
    );
  const totalFound = opts.totalFound ?? imageUrls.length;
  const skippedDuplicate = opts.skippedDuplicate ?? 0;
  const skippedSmallOrMeta = opts.skippedSmallOrMeta ?? 0;
  const tabs = [
    {
      id: "tab-main-0313",
      type: "page",
      title: pageTitle,
      url: currentUrl,
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-main-0313",
    },
  ];
  const defaultJpeg = buildSyntheticJpeg(2400);
  let navigateCount = 0;

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.endsWith("/json/version")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ Browser: "Chrome/134.0.0.0" }),
      };
    }
    if (s.endsWith("/json/list")) {
      tabs[0].url = currentUrl;
      tabs[0].title = pageTitle;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(tabs),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => defaultJpeg,
    };
  };

  class MockWebSocket {
    /** @param {string} wsUrl */
    constructor(wsUrl) {
      this.wsUrl = wsUrl;
      /** @type {Record<string, Array<(ev: any) => void>>} */
      this.listeners = { open: [], message: [], error: [], close: [] };
      setTimeout(() => {
        for (const fn of this.listeners.open) fn({});
      }, 0);
    }

    /** @param {string} type @param {(ev: any) => void} fn */
    addEventListener(type, fn) {
      if (this.listeners[type]) this.listeners[type].push(fn);
    }

    /** @param {string} raw */
    send(raw) {
      const msg = JSON.parse(raw);
      const respond = (result) => {
        const payload = JSON.stringify({ id: msg.id, result: result ?? {} });
        setTimeout(() => {
          for (const fn of this.listeners.message) fn({ data: payload });
        }, 0);
      };
      if (msg.method === "Page.navigate") {
        navigateCount += 1;
        if (typeof msg.params?.url === "string" && msg.params.url) {
          currentUrl = msg.params.url;
          tabs[0].url = currentUrl;
        }
        respond({});
        setTimeout(() => {
          const ev = JSON.stringify({ method: "Page.loadEventFired", params: {} });
          for (const fn of this.listeners.message) fn({ data: ev });
        }, 0);
        return;
      }
      if (msg.method === "Page.getFrameTree") {
        respond({ frameTree: { frame: { url: currentUrl } } });
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const expr = String(msg.params?.expression || "");
        if (expr.includes("textLen")) {
          respond({
            result: {
              value: {
                title: pageTitle,
                textLen: pageText.length,
                textPreview: pageText.slice(0, 500),
              },
            },
          });
          return;
        }
        if (expr.includes("CONTAINER_SELECTORS")) {
          respond({
            result: {
              value: {
                url: currentUrl,
                title: pageTitle,
                textPreview: pageText.slice(0, 500),
                imageUrls,
                totalFound,
                skippedDuplicate,
                skippedSmallOrMeta,
              },
            },
          });
          return;
        }
        respond({
          result: {
            value: {
              url: currentUrl,
              title: pageTitle,
              text: pageText,
              totalChars: pageText.length,
              truncated: false,
              links: [],
              elements: [],
              authSignals: {},
            },
          },
        });
        return;
      }
      respond({});
    }

    close() {
      for (const fn of this.listeners.close) fn({});
    }
  }

  const dnsLookup = async () => [{ address: "93.184.216.34", family: 4 }];
  return {
    tabs,
    fetchImpl,
    MockWebSocket,
    dnsLookup,
    getNavigateCount: () => navigateCount,
    setPageContent: (/** @type {{ title?: string, text?: string }} */ next) => {
      if (next.title !== undefined) pageTitle = next.title;
      if (next.text !== undefined) pageText = next.text;
    },
  };
}

test("v0.3.13 (1): normalizeBrowserOpenKey preserves functional queries (keyword/p/page), normalizes param order, strips tracking params, evicts _lastOpenedByTab past 64, and never leaks xsec_token", async () => {
  // 1a. Unit tests for normalizeBrowserOpenKey
  assert.notEqual(
    normalizeBrowserOpenKey("https://www.xiaohongshu.com/search_result?keyword=a&source=web_explore_feed"),
    normalizeBrowserOpenKey("https://www.xiaohongshu.com/search_result?keyword=b&source=web_explore_feed"),
    "different search keywords must NOT collapse to same key"
  );
  assert.notEqual(
    normalizeBrowserOpenKey("https://www.bilibili.com/video/BV1abc?p=1&spm_id_from=333.1007"),
    normalizeBrowserOpenKey("https://www.bilibili.com/video/BV1abc?p=2&vd_source=xyz"),
    "different bilibili ?p= pages must NOT collapse"
  );
  assert.notEqual(
    normalizeBrowserOpenKey("https://example.com/list?page=1&utm_source=feed"),
    normalizeBrowserOpenKey("https://example.com/list?page=2&utm_medium=social"),
    "different ?page= values must NOT collapse"
  );
  assert.equal(
    normalizeBrowserOpenKey("https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=AAA&xsec_source=pc_feed"),
    normalizeBrowserOpenKey("https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=BBB&xhsshare=CopyLink#top"),
    "same XHS note with different xsec_token/hash must collapse to same key"
  );
  assert.equal(
    normalizeBrowserOpenKey("https://example.com/search?page=2&keyword=cake&utm_campaign=c1&from_spmid=s1"),
    normalizeBrowserOpenKey("https://example.com/search?keyword=cake&page=2#section-1"),
    "functional query params in different order must normalize identically"
  );

  // 1b. End-to-end browser_open: ?keyword=a -> ?keyword=b -> ?p=1 -> ?p=2 -> ?page=1 -> ?page=2 all navigate;
  // same /explore/<id> with different xsec_token short-circuits; logs & return text never leak xsec_token
  const env = createDynamicMockBrowserEnv();
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
    dnsLookup: env.dnsLookup,
    sleepFn: async () => {},
  });
  /** @type {string[]} */
  const logs = [];
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: {
      info: (m) => logs.push(String(m)),
      warn: (m) => logs.push(String(m)),
      error: (m) => logs.push(String(m)),
    },
  });
  const sharedCtx = { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [], browserOpenState: {} };

  const r1 = await bus.callTool("browser_open", { url: "https://www.xiaohongshu.com/search_result?keyword=a&source=web_explore_feed" }, sharedCtx);
  assert.equal(r1.ok, true);
  assert.equal(env.getNavigateCount(), 1);

  const r2 = await bus.callTool("browser_open", { url: "https://www.xiaohongshu.com/search_result?keyword=b&source=web_explore_feed" }, sharedCtx);
  assert.equal(r2.ok, true);
  assert.notEqual(r2.skippedDuplicateOpen, true);
  assert.equal(env.getNavigateCount(), 2, "search keyword change must navigate");

  const r3 = await bus.callTool("browser_open", { url: "https://www.bilibili.com/video/BV1abc?p=1&spm_id_from=333.1007" }, sharedCtx);
  assert.equal(r3.ok, true);
  assert.equal(env.getNavigateCount(), 3);

  const r4 = await bus.callTool("browser_open", { url: "https://www.bilibili.com/video/BV1abc?p=2&vd_source=xyz" }, sharedCtx);
  assert.equal(r4.ok, true);
  assert.notEqual(r4.skippedDuplicateOpen, true);
  assert.equal(env.getNavigateCount(), 4, "bilibili ?p=1 -> ?p=2 must navigate");

  const r5 = await bus.callTool("browser_open", { url: "https://example.com/list?page=1" }, sharedCtx);
  assert.equal(r5.ok, true);
  assert.equal(env.getNavigateCount(), 5);

  const r6 = await bus.callTool("browser_open", { url: "https://example.com/list?page=2" }, sharedCtx);
  assert.equal(r6.ok, true);
  assert.notEqual(r6.skippedDuplicateOpen, true);
  assert.equal(env.getNavigateCount(), 6, "pagination ?page=1 -> ?page=2 must navigate");

  const r7 = await bus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_TOKEN_ALPHA" },
    sharedCtx
  );
  assert.equal(r7.ok, true);
  assert.equal(env.getNavigateCount(), 7);
  assert.doesNotMatch(r7.content, /SECRET_TOKEN_ALPHA|\?xsec_token/);

  const r8 = await bus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_TOKEN_BETA" },
    sharedCtx
  );
  assert.equal(r8.ok, true);
  assert.equal(r8.skippedDuplicateOpen, true, "same XHS note with different xsec_token must short-circuit");
  assert.equal(env.getNavigateCount(), 7, "must NOT re-navigate on same XHS note");
  assert.doesNotMatch(r8.content, /SECRET_TOKEN_BETA|\?xsec_token/);
  assert.doesNotMatch(logs.join("\n"), /SECRET_TOKEN_ALPHA|SECRET_TOKEN_BETA|xsec_token|keyword=/);

  // 1c. _lastOpenedByTab cap (64): inserting 70 tabs evicts oldest 6
  assert.equal(MAX_LAST_OPENED_BY_TAB, 64);
  for (let i = 1; i <= 70; i += 1) {
    cdp._recordLastOpened(`tab-${i}`, {
      openKey: `https://example.com/item/${i}`,
      url: `https://example.com/item/${i}`,
      title: `Item ${i}`,
    });
  }
  assert.equal(cdp._lastOpenedByTab.size, 64);
  assert.equal(cdp._lastOpenedByTab.has("tab-1"), false, "oldest tab-1 must be evicted");
  assert.equal(cdp._lastOpenedByTab.has("tab-6"), false, "oldest tab-6 must be evicted");
  assert.equal(cdp._lastOpenedByTab.has("tab-7"), true, "tab-7 must remain");
  assert.equal(cdp._lastOpenedByTab.has("tab-70"), true, "newest tab-70 must remain");
});

test("v0.3.13 (2): risk-control page is NOT recorded in _lastOpenedByTab or browserOpenState; duplicate browser_open still returns riskControlBlocked=true and hard-stop notice", async () => {
  const env = createDynamicMockBrowserEnv({
    pageTitle: "小红书",
    pageText: "错误码 300011：账号异常，访问受限，请稍后再试。",
  });
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
    dnsLookup: env.dnsLookup,
    sleepFn: async () => {},
  });
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const sharedCtx = { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [], browserOpenState: {} };
  const targetUrl = "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_RISK_TOK";

  const first = await bus.callTool("browser_open", { url: targetUrl }, sharedCtx);
  assert.equal(first.ok, false);
  assert.equal(first.riskControlBlocked, true);
  assert.match(first.content, /必须立即停止所有浏览器重试/);
  assert.equal(cdp._lastOpenedByTab.size, 0, "risk-control page must NOT be written to _lastOpenedByTab");
  assert.ok(!sharedCtx.browserOpenState.openKey, "risk-control page must NOT populate browserOpenState.openKey");

  // Second accidental browser_open must NOT silently take skippedDuplicateOpen without riskControlBlocked
  const second = await bus.callTool("browser_open", { url: targetUrl }, sharedCtx);
  assert.equal(second.ok, false);
  assert.equal(second.riskControlBlocked, true);
  assert.notEqual(second.skippedDuplicateOpen, true);
  assert.match(second.content, /必须立即停止所有浏览器重试/);
  assert.doesNotMatch(second.content, /SECRET_RISK_TOK/);
});

test("v0.3.13 (3): 300011 detection does NOT false-positive on long articles (>500 chars) mentioning '300011' and '错误码', while short error pages and error URLs still hard-stop", () => {
  // 3a. Long science/troubleshooting article (>500 chars) mentioning both "300011" and "错误码" -> NOT blocked
  const longGuideText =
    "很多创作者在整理接口文档时会遇到错误码 300011 的排查说明。本文从请求头、签名时效、网络代理和缓存策略四个维度详细分析常见原因与排查步骤，帮助开发者理解协议交互原理。".repeat(8);
  assert.ok(longGuideText.length > 500, `expected > 500 chars, got ${longGuideText.length}`);
  const longGuideRes = detectBrowserRiskControl({
    url: "https://tech.example.com/articles/http-troubleshooting-guide",
    title: "接口错误码 300011 排查科普长文",
    text: longGuideText,
  });
  assert.equal(longGuideRes.riskControlBlocked, false, "long article (>500 chars) with 300011 + 错误码 must NOT trigger hard stop");

  // 3b. Short error page (<=500 chars) with 300011 -> blocked
  const shortErrRes = detectBrowserRiskControl({
    url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714",
    title: "小红书",
    text: "错误码 300011，请稍后重试",
  });
  assert.equal(shortErrRes.riskControlBlocked, true);
  assert.equal(shortErrRes.riskControlSignal, "300011");
  assert.equal(shortErrRes.riskControlNotice, RISK_CONTROL_HARD_STOP_NOTICE);

  // 3c. Error URL path (/website-login/error or /error or /verify) with 300011 even if body > 500 chars -> blocked
  const errorUrlRes = detectBrowserRiskControl({
    url: "https://www.xiaohongshu.com/website-login/error?code=300011",
    title: "小红书",
    text: "页面错误 300011。" + "详细说明内容。".repeat(90),
  });
  assert.equal(errorUrlRes.riskControlBlocked, true);
  assert.equal(errorUrlRes.riskControlSignal, "300011");

  // 3d. Strong risk-control phrases still trigger on short/normal risk pages
  for (const phrase of ["账号异常", "安全限制", "访问受限", "请完成验证", "滑块验证"]) {
    const res = detectBrowserRiskControl({
      url: "https://www.xiaohongshu.com/explore/123",
      title: "提示",
      text: `当前状态：${phrase}，请处理后重试。`,
    });
    assert.equal(res.riskControlBlocked, true, `strong phrase "${phrase}" must still block`);
  }
});

test("v0.3.13 (4): visionMaxSummaryChars defaults to 2400 (1327-char vision summary stays intact without 1200-char truncation; text-only stays at 300 chars; runtime.json override still works)", async () => {
  assert.equal(DEFAULT_VISION_MAX_SUMMARY_CHARS, 2400);
  assert.equal(MAX_VISION_SUMMARY_CHARS, 4000);

  const env = createDynamicMockBrowserEnv();
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
    dnsLookup: env.dnsLookup,
    sleepFn: async () => {},
  });
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  // Construct an exact 1327-char vision summary (matching real-world 9-image transcription length)
  const visionSummary1327 = `${"配方细节记录。".repeat(189)}结束。`;
  assert.equal(visionSummary1327.length, 1326);
  const exact1327 = `${visionSummary1327}！`;
  assert.equal(exact1327.length, 1327);

  // 4a. Default visionMaxSummaryChars (not explicitly set in runtime.json) -> 2400, keeps full 1327 chars!
  let step = 0;
  let seenSystemPrompt = "";
  const visionRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs) => {
        step += 1;
        if (step === 1) {
          seenSystemPrompt = String(msgs[0]?.content || "");
          return {
            content: "",
            toolCalls: [
              {
                id: "c1",
                type: "function",
                function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 1, limit: 4 }) },
              },
            ],
          };
        }
        if (step === 2) {
          return { content: "#1 面粉90g #2 牛奶60ml #3 玉米油50g #4 鸡蛋5个", toolCalls: [] };
        }
        return { content: exact1327, toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, maxSteps: 4 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const visionRes = await visionRunner.run({ task: "整理九图配方" });
  assert.equal(visionRes.ok, true);
  assert.equal(visionRes.summary.length, 1327, "1327-char vision summary must NOT be truncated at 1200");
  assert.match(seenSystemPrompt, /摘要上限自动放宽至 2400 字/);

  // 4b. Text-only run without images -> still strictly clamped to 300 chars
  const textRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async () => ({ content: exact1327, toolCalls: [] }),
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, maxSteps: 4 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const textRes = await textRunner.run({ task: "普通纯文本查询" });
  assert.equal(textRes.ok, true);
  assert.ok(textRes.summary.length <= 300, `text-only summary must stay <= 300, got ${textRes.summary.length}`);

  // 4c. Explicit runtime.json override (e.g. visionMaxSummaryChars: 1500) still respected & validated
  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.butler.visionMaxSummaryChars, 2400);
  assert.equal(validateRuntimeConfig(exampleCfg).ok, true);
  assert.equal(validateRuntimeConfig({ ...exampleCfg, butler: { ...exampleCfg.butler, visionMaxSummaryChars: 3000 } }).ok, true);
});

test("v0.3.13 (5): [butler/read-images] logs non-sensitive pre-filter/cap reconciliation counts (cappedOverLimit & skippedDuplicate) and red-line contracts remain untouched", async () => {
  // Simulate totalFound=12, effectiveTotal=9 (cappedOverLimit=3), skippedDuplicate=4, skippedSmallOrMeta=0
  const env = createDynamicMockBrowserEnv({
    totalFound: 12,
    skippedDuplicate: 4,
    skippedSmallOrMeta: 0,
  });
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
    dnsLookup: env.dnsLookup,
    sleepFn: async () => {},
  });
  /** @type {string[]} */
  const infoLogs = [];
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: (m) => infoLogs.push(String(m)), warn: () => {}, error: () => {} },
  });

  const res = await bus.callTool(
    "browser_read_images",
    { startIndex: 1, limit: 4 },
    { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] }
  );
  assert.equal(res.ok, true);

  const readLog = infoLogs.find((l) => l.includes("[butler/read-images]"));
  assert.ok(readLog, "must emit [butler/read-images] structured log");
  const parsed = JSON.parse(readLog.slice("[butler/read-images] ".length));
  assert.equal(parsed.totalFound, 12);
  assert.equal(parsed.effectiveTotal, 9);
  assert.equal(parsed.cappedOverLimit, 3, "cappedOverLimit must reconcile 12 - 9 = 3");
  assert.equal(parsed.skippedDuplicate, 4, "skippedDuplicate must report DOM/dedup count");
  assert.doesNotMatch(readLog, /IMG_SECRET_|SECRET_TOK_|xsec_token/);

  // Red-line checks
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  const wakeLoopSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/worker/wake-loop.mjs"), "utf8");
  const hostManualSrc = fs.readFileSync(path.join(PROJECT_ROOT, "config/host-manual.md"), "utf8");
  assert.doesNotMatch(wakeLoopSrc, /normalizeBrowserOpenKey|cappedOverLimit|visionMaxSummaryChars/);
  assert.doesNotMatch(hostManualSrc, /normalizeBrowserOpenKey|cappedOverLimit|visionMaxSummaryChars/);
});
