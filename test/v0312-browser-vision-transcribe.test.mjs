// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CdpBrowserClient,
  detectBrowserRiskControl,
  normalizeBrowserOriginPathname,
  RISK_CONTROL_HARD_STOP_NOTICE,
} from "../src/butler/cdp-browser.mjs";
import {
  LightweightMcpBus,
  formatBrowserImageStatusSummary,
} from "../src/butler/mcp-bus.mjs";
import {
  ButlerRunner,
  DEFAULT_VISION_TIMEOUT_MS,
} from "../src/butler/butler-runner.mjs";
import { formatStructuredLog } from "../src/core/log-sanitizer.mjs";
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
 * 构建九图帖 Mock CDP 环境（支持统计 Page.navigate 次数与自定义页面正文/标题）
 * @param {{
 *   pageUrl?: string,
 *   pageTitle?: string,
 *   pageText?: string,
 *   imageUrls?: string[],
 *   imageFetchHandler?: (url: string, init?: any) => Promise<any>
 * }} [opts]
 */
function createMockBrowserEnv(opts = {}) {
  const pageUrl =
    opts.pageUrl ??
    "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_XSEC_TOK_0312&xsec_source=pc_feed";
  const pageTitle = opts.pageTitle ?? "九图戚风蛋糕详细配方";
  const pageText = opts.pageText ?? "图文九宫格，配方见图1到图9。";
  const imageUrls =
    opts.imageUrls ??
    Array.from({ length: 9 }, (_, i) =>
      `https://sns-webpic-qc.xhscdn.com/20261224/pic_${i + 1}.jpg?xsec_token=IMG_TOK_${i + 1}&sign=SIG_${i + 1}`
    );
  const tabs = [
    {
      id: "tab-xhs-0312",
      type: "page",
      title: pageTitle,
      url: pageUrl,
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-xhs-0312",
    },
  ];
  const defaultJpeg = buildSyntheticJpeg(3200);
  let navigateCount = 0;

  const fetchImpl = async (url, init = {}) => {
    const s = String(url);
    if (s.endsWith("/json/version")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ Browser: "Chrome/134.0.0.0" }),
      };
    }
    if (s.endsWith("/json/list")) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify(tabs),
      };
    }
    if (opts.imageFetchHandler) {
      return opts.imageFetchHandler(s, init);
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
        respond({});
        setTimeout(() => {
          const ev = JSON.stringify({ method: "Page.loadEventFired", params: {} });
          for (const fn of this.listeners.message) fn({ data: ev });
        }, 0);
        return;
      }
      if (msg.method === "Page.getFrameTree") {
        respond({ frameTree: { frame: { url: pageUrl } } });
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
                url: pageUrl,
                title: pageTitle,
                textPreview: pageText.slice(0, 500),
                imageUrls,
                totalFound: imageUrls.length,
                skippedSmallOrMeta: 2,
              },
            },
          });
          return;
        }
        respond({
          result: {
            value: {
              url: pageUrl,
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
    imageUrls,
    fetchImpl,
    MockWebSocket,
    dnsLookup,
    getNavigateCount: () => navigateCount,
  };
}

test("v0.3.12 (1): browser_read_images transcribes batches on the spot into role:tool text (1-4 then 5-9), retains BOTH batches in final subMessages with zero base64 re-upload, and logs transcribedChars/transcribeMs", async () => {
  const env = createMockBrowserEnv();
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

  /** @type {Array<{ msgs: any[], opts: any }>} */
  const llmCalls = [];
  const mockLlmRouter = {
    complete: async (route, msgs, opts) => {
      assert.equal(route, "worker");
      llmCalls.push({ msgs: structuredClone(msgs), opts: { timeoutMs: opts?.timeoutMs, tools: opts?.tools } });

      // Call 1: Butler requests batch 1 (1-4)
      if (llmCalls.length === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_b1",
              type: "function",
              function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 1, limit: 4 }) },
            },
          ],
        };
      }
      // Call 2: Internal transcribe for batch 1 (tools must be undefined, timeout >= 45000, carries 4 images)
      if (llmCalls.length === 2) {
        assert.equal(opts?.tools, undefined, "internal transcription must not pass tools");
        assert.equal(opts?.timeoutMs, DEFAULT_VISION_TIMEOUT_MS);
        const imgs = msgs[0].content.filter((p) => p.type === "image_url");
        assert.equal(imgs.length, 4);
        return {
          content: "#1 低筋面粉90g（王后牌）\n#2 牛奶60ml\n#3 玉米油50g\n#4 鸡蛋5个",
          toolCalls: [],
        };
      }
      // Call 3: Butler requests batch 2 (5-9)
      if (llmCalls.length === 3) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_b2",
              type: "function",
              function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 5, limit: 5 }) },
            },
          ],
        };
      }
      // Call 4: Internal transcribe for batch 2 (carries 5 images)
      if (llmCalls.length === 4) {
        assert.equal(opts?.tools, undefined);
        assert.equal(opts?.timeoutMs, DEFAULT_VISION_TIMEOUT_MS);
        const imgs = msgs[0].content.filter((p) => p.type === "image_url");
        assert.equal(imgs.length, 5);
        return {
          content: "#5 细砂糖55g分三次加入\n#6 蛋白打发至小弯钩\n#7 150度烤50分钟\n#8 出炉震热气倒扣\n#9 彻底放凉脱模",
          toolCalls: [],
        };
      }
      // Call 5: Final synthesis step — verify BOTH batch 1 and batch 2 transcriptions are intact in subMessages!
      return {
        content:
          "九图配方完整汇总：#1 王后牌低筋面粉90g；#2 牛奶60ml；#3 玉米油50g；#4 鸡蛋5个；#5 细砂糖55g分三次加入；#6 蛋白打发至小弯钩；#7 150度烤50分钟；#8 出炉震热气倒扣；#9 彻底放凉脱模。",
        toolCalls: [],
      };
    },
  };

  const runner = new ButlerRunner({
    llmRouter: /** @type {any} */ (mockLlmRouter),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, timeoutMs: 20000, maxSteps: 6 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const res = await runner.run({ task: "读取当前小红书九图配方并整理" });
  assert.equal(res.ok, true);
  assert.deepEqual(res.generatedImages, []);
  assert.equal(llmCalls.length, 5);
  assert.match(res.summary, /王后牌低筋面粉90g/);
  assert.match(res.summary, /彻底放凉脱模/);

  // Inspect final call's subMessages (Call 5):
  const finalMsgs = llmCalls[4].msgs;
  const finalDump = JSON.stringify(finalMsgs);
  assert.doesNotMatch(finalDump, /"type":"image_url"|data:image\//, "final step must contain zero base64 images");
  const toolMsgs = finalMsgs.filter((m) => m.role === "tool" && m.name === "browser_read_images");
  assert.equal(toolMsgs.length, 2);
  assert.match(String(toolMsgs[0].content), /#1 低筋面粉90g（王后牌）/);
  assert.match(String(toolMsgs[1].content), /#9 彻底放凉脱模/);

  // Verify [butler/read-images] logs include transcribedChars and transcribeMs
  const readLogs = infoLogs.filter((l) => l.includes("[butler/read-images]"));
  assert.equal(readLogs.length, 2);
  assert.match(readLogs[0], /"transcribedChars":[1-9]\d*/);
  assert.match(readLogs[0], /"transcribeMs":\d+/);
  assert.doesNotMatch(readLogs.join("\n"), /SECRET_XSEC_TOK|IMG_TOK_|SIG_/);
});

test("v0.3.12 (2): internal transcription handles 400/11133 & timeout gracefully without crashing other batches, and direct mcp-bus call without callback keeps legacy ephemeralImages fallback", async () => {
  const env = createMockBrowserEnv();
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

  // 2a. Legacy fallback when transcribeBrowserImages callback is NOT injected
  const directRes = await bus.callTool("browser_read_images", { startIndex: 1, limit: 3 }, {
    attachments: [],
    outputDir: os.tmpdir(),
    allowedReadDirs: [],
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.ephemeralImages?.length, 3, "must preserve legacy ephemeralImages fallback");

  // 2b. Batch 1 succeeds, Batch 2 fails with 400/11133 -> Batch 1 preserved, Batch 2 returns clean failure without crashing
  /** @type {string[]} */
  const warnLogs = [];
  let callSeq = 0;
  /** @type {any[]} */
  let finalSeenMsgs = [];
  const partialRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs) => {
        callSeq += 1;
        if (callSeq === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", type: "function", function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 1, limit: 4 }) } }],
          };
        }
        if (callSeq === 2) {
          return { content: "#1 面粉100g #2 糖30g #3 蛋2个 #4 牛奶80ml", toolCalls: [] };
        }
        if (callSeq === 3) {
          return {
            content: "",
            toolCalls: [{ id: "c2", type: "function", function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 5, limit: 5 }) } }],
          };
        }
        if (callSeq === 4) {
          throw new Error('LLM HTTP 400: {"code":11133,"msg":"invalid image"}');
        }
        finalSeenMsgs = structuredClone(msgs);
        return { content: "前4张已抄录（面粉100g等），第5-9张因接口400/11133未能识别。", toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({ butler: { maxSteps: 6 } }),
    logger: { info: () => {}, warn: (m) => warnLogs.push(String(m)), error: () => {} },
  });

  const partialRes = await partialRunner.run({ task: "读取九图配方" });
  assert.equal(partialRes.ok, true);
  assert.match(partialRes.summary, /前4张已抄录/);
  const toolsAfter = finalSeenMsgs.filter((m) => m.role === "tool" && m.name === "browser_read_images");
  assert.equal(toolsAfter.length, 2);
  assert.match(String(toolsAfter[0].content), /#1 面粉100g/);
  assert.match(String(toolsAfter[1].content), /本批视觉转录失败/);
  assert.match(String(toolsAfter[1].content), /sns-webpic-qc\.xhscdn\.com: #5=200/);
  assert.ok(warnLogs.some((l) => l.includes("butler/vision-degrade") && l.includes("11133")));
});

test("v0.3.12 (3): system prompt removes 300-char contradiction, vision tasks relax to 1200 chars while text-only tasks stay at 300 chars", async () => {
  const env = createMockBrowserEnv();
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

  let capturedSystemPrompt = "";
  const longOutput = "配料与步骤详情。".repeat(125); // 1000 chars

  // 3a. Text-only run -> prompt states conditional 300 / 1200, output clamped to <= 300
  const textRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs) => {
        capturedSystemPrompt = String(msgs[0]?.content || "");
        return { content: longOutput, toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, visionMaxSummaryChars: 1200, maxSteps: 4 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const textRes = await textRunner.run({ task: "纯文本查询" });
  assert.equal(textRes.ok, true);
  assert.ok(textRes.summary.length <= 300, `expected <= 300, got ${textRes.summary.length}`);
  assert.match(capturedSystemPrompt, /普通无图短查询严格控制在 300 字以内/);
  assert.match(capturedSystemPrompt, /一旦调用了 browser_read_images 或 browser_screenshot 读取图片，摘要上限自动放宽至 1200 字/);
  assert.match(capturedSystemPrompt, /严禁重复调用相同已成功区间/);

  // 3b. Vision run (transcribed) -> output NOT clamped to 300, keeps full 1000 chars (<= 1200)
  let step = 0;
  const visionRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async () => {
        step += 1;
        if (step === 1) {
          return {
            content: "",
            toolCalls: [{ id: "c1", type: "function", function: { name: "browser_read_images", arguments: JSON.stringify({ startIndex: 1, limit: 2 }) } }],
          };
        }
        if (step === 2) {
          return { content: "#1 配方详情 #2 烘焙步骤", toolCalls: [] };
        }
        return { content: longOutput, toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, visionMaxSummaryChars: 1200, maxSteps: 4 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const visionRes = await visionRunner.run({ task: "读图整理配方" });
  assert.equal(visionRes.ok, true);
  assert.equal(visionRes.summary.length, 1000, "vision task should relax summary cap to 1200");
});

test("v0.3.12 (4): 300011 / risk-control hard stop detection (without false positives on normal articles) and duplicate browser_open short-circuit without Page.navigate", async () => {
  // 4a. Unit checks on detectBrowserRiskControl
  const hit300011 = detectBrowserRiskControl({
    url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714",
    title: "小红书",
    text: "错误码 300011：账号异常，当前访问受限，请稍后再试。",
  });
  assert.equal(hit300011.riskControlBlocked, true);
  assert.equal(hit300011.riskControlSignal, "300011");
  assert.equal(hit300011.riskControlNotice, RISK_CONTROL_HARD_STOP_NOTICE);

  const hitSlider = detectBrowserRiskControl({
    url: "https://www.xiaohongshu.com/website-login/captcha",
    title: "安全限制",
    text: "请完成验证，拖动滑块验证以继续访问",
  });
  assert.equal(hitSlider.riskControlBlocked, true);

  // Normal long science article mentioning number 300011 casually must NOT false-positive
  const normalArticle = detectBrowserRiskControl({
    url: "https://science.example.com/asteroids/catalog",
    title: "太阳系小行星编目科普",
    text: "天文学家观测记录显示，编号 300011 的小行星位于主带外侧，轨道周期约四年半。".repeat(30),
  });
  assert.equal(normalArticle.riskControlBlocked, false);

  // 4b. End-to-end risk control hit via browser_open and browser_snapshot
  const blockedEnv = createMockBrowserEnv({
    pageTitle: "小红书 - 安全限制",
    pageText: "300011 账号异常，访问受限，请完成验证。",
  });
  const blockedCdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (blockedEnv.fetchImpl),
    WebSocketImpl: /** @type {any} */ (blockedEnv.MockWebSocket),
    dnsLookup: blockedEnv.dnsLookup,
    sleepFn: async () => {},
  });
  const blockedBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: blockedCdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const blockedOpenRes = await blockedBus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=TOK_1" },
    { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] }
  );
  assert.equal(blockedOpenRes.ok, false);
  assert.equal(blockedOpenRes.riskControlBlocked, true);
  assert.match(blockedOpenRes.content, /必须立即停止所有浏览器重试/);
  assert.doesNotMatch(blockedOpenRes.content, /TOK_1/);

  // 4c. Duplicate browser_open with stripped query params is short-circuited without calling Page.navigate again
  assert.equal(
    normalizeBrowserOriginPathname("https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=AAA"),
    normalizeBrowserOriginPathname("https://www.xiaohongshu.com/explore/69e1689e000000002301c714")
  );
  const okEnv = createMockBrowserEnv();
  const okCdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (okEnv.fetchImpl),
    WebSocketImpl: /** @type {any} */ (okEnv.MockWebSocket),
    dnsLookup: okEnv.dnsLookup,
    sleepFn: async () => {},
  });
  const okBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: okCdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const sharedCtx = { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [], browserOpenState: {} };

  const firstOpen = await okBus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_XSEC_TOK_0312" },
    sharedCtx
  );
  assert.equal(firstOpen.ok, true);
  assert.equal(okEnv.getNavigateCount(), 1);
  assert.doesNotMatch(firstOpen.content, /SECRET_XSEC_TOK_0312/, "must keep xsec_token stripped");
  assert.match(firstOpen.content, /严禁把脱敏后的无参数 URL 重新传给 browser_open/);

  // Second open with stripped URL (same origin+pathname) -> short-circuited, Page.navigate stays at 1!
  const secondOpen = await okBus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714" },
    sharedCtx
  );
  assert.equal(secondOpen.ok, true);
  assert.equal(secondOpen.skippedDuplicateOpen, true);
  assert.equal(okEnv.getNavigateCount(), 1, "must NOT trigger Page.navigate on duplicate open");
  assert.match(secondOpen.content, /当前标签页已停留在该页面/);

  // Even without sharedCtx.browserOpenState, CdpBrowserClient same-tab guard also blocks Page.navigate!
  const thirdOpen = await okBus.callTool(
    "browser_open",
    { url: "https://www.xiaohongshu.com/explore/69e1689e000000002301c714" },
    { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] }
  );
  assert.equal(thirdOpen.ok, true);
  assert.equal(thirdOpen.skippedDuplicateOpen, true);
  assert.equal(okEnv.getNavigateCount(), 1, "CdpBrowserClient same-tab guard must also prevent Page.navigate");
});

test("v0.3.12 (5): compact same-host image status summary keeps all 9 images intact in log-sanitizer without 120-char truncation or query leaks, and red-line files remain untouched", async () => {
  const nineStatuses = Array.from({ length: 9 }, (_, i) => ({
    index: i + 1,
    host: "sns-webpic-qc.xhscdn.com",
    status: 200,
    bytes: (100 + i * 15) * 1024,
    ok: true,
    reason: "",
  }));

  const summary = formatBrowserImageStatusSummary(nineStatuses);
  assert.match(summary, /^sns-webpic-qc\.xhscdn\.com: #1=200\(100KB\) .* #9=200\(220KB\)$/);
  assert.doesNotMatch(summary, /xsec_token|\?|&/);

  const logLine = formatStructuredLog("butler/read-images", {
    ok: true,
    items: summary,
    otherField: "a".repeat(200),
  });
  assert.match(logLine, /#9=200\(220KB\)/, "all 9 images must NOT be truncated at 120 chars");
  // Other generic fields must still be truncated at 120 chars
  const parsedJson = JSON.parse(logLine.slice("[butler/read-images] ".length));
  assert.equal(parsedJson.otherField.length, 120);

  // Multi-host grouping
  const mixed = formatBrowserImageStatusSummary([
    { index: 1, host: "sns-webpic-qc.xhscdn.com", status: 200, bytes: 109 * 1024, ok: true, reason: "" },
    { index: 2, host: "sns-webpic-qc.xhscdn.com", status: 200, bytes: 236 * 1024, ok: true, reason: "" },
    { index: 3, host: "cdn.other.test", status: 403, bytes: 0, ok: false, reason: "http_403" },
  ]);
  assert.equal(mixed, "sns-webpic-qc.xhscdn.com: #1=200(109KB) #2=200(236KB); cdn.other.test: #3=403(skip)");

  // Red-line checks
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  const wakeLoopSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/worker/wake-loop.mjs"), "utf8");
  const hostManualSrc = fs.readFileSync(path.join(PROJECT_ROOT, "config/host-manual.md"), "utf8");
  assert.doesNotMatch(wakeLoopSrc, /transcribeBrowserImages|riskControlBlocked/);
  assert.doesNotMatch(hostManualSrc, /transcribeBrowserImages|riskControlBlocked/);
});
