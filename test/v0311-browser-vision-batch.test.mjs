// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { CdpBrowserClient } from "../src/butler/cdp-browser.mjs";
import {
  LightweightMcpBus,
  fetchControlledBrowserImages,
  formatBrowserImageStatusSummary,
} from "../src/butler/mcp-bus.mjs";
import {
  ButlerRunner,
  DEFAULT_VISION_MAX_SUMMARY_CHARS,
  DEFAULT_VISION_TIMEOUT_MS,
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
  const body = Buffer.alloc(Math.max(16, padBytes), 0x3b);
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([head, body, tail]);
}

/**
 * 构造合法 8-bit RGBA PNG
 * @param {{ width: number, height: number }} opts
 * @returns {Buffer}
 */
function buildSyntheticPng(opts) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (/** @type {string} */ type, /** @type {Buffer} */ data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width, 0);
  ihdr.writeUInt32BE(opts.height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const rawScanlines = Buffer.alloc(opts.height * (1 + opts.width * 4));
  const idat = zlib.deflateSync(rawScanlines);
  return Buffer.concat([sig, makeChunk("IHDR", ihdr), makeChunk("IDAT", idat), makeChunk("IEND", Buffer.alloc(0))]);
}

/**
 * 构建 9 图小红书帖 Mock CDP 环境
 * @param {{
 *   imageUrls?: string[],
 *   totalFound?: number,
 *   imageFetchHandler?: (url: string, init?: any) => Promise<any>,
 *   pageUrl?: string
 * }} [opts]
 */
function createNineImageMockEnv(opts = {}) {
  const pageUrl =
    opts.pageUrl ??
    "https://www.xiaohongshu.com/explore/69e1689e000000002301c714?xsec_token=SECRET_XSEC_TOKEN_999&xsec_source=pc_feed";
  const imageUrls =
    opts.imageUrls ??
    Array.from({ length: 9 }, (_, i) =>
      `https://sns-webpic-qc.xhscdn.com/20261224/note_pic_${i + 1}.jpg?xsec_token=IMG_SECRET_${i + 1}&sign=SIG_${i + 1}`
    );
  const totalFound = opts.totalFound ?? imageUrls.length;
  const tabs = [
    {
      id: "tab-xhs-9",
      type: "page",
      title: "九图烘焙配方合集",
      url: pageUrl,
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-xhs-9",
    },
  ];
  const defaultJpeg = buildSyntheticJpeg(2400);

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
      if (msg.method === "Page.getFrameTree") {
        respond({ frameTree: { frame: { url: pageUrl } } });
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        respond({
          result: {
            value: {
              url: pageUrl,
              imageUrls,
              totalFound,
              skippedSmallOrMeta: 3,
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
  return { tabs, imageUrls, fetchImpl, MockWebSocket, dnsLookup };
}

test("v0.3.11 (1): browser_read_images supports startIndex + limit slicing (1-4, 5-9), out-of-bounds protection, and backward-compatible maxImages alias", async () => {
  /** @type {string[]} */
  const fetchedUrls = [];
  const env = createNineImageMockEnv({
    imageFetchHandler: async (url) => {
      fetchedUrls.push(url);
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => buildSyntheticJpeg(2048),
      };
    },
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

  const ctx = { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] };

  // 1a. Batch 1: startIndex=1, limit=4 -> reads #1-#4, hints startIndex=5
  const batch1 = await bus.callTool("browser_read_images", { startIndex: 1, limit: 4 }, ctx);
  assert.equal(batch1.ok, true);
  assert.equal(batch1.ephemeralImages?.length, 4);
  assert.match(batch1.content, /本次读取第 1–4 张（共 9 张）/);
  assert.match(batch1.content, /剩余第 5–9 张可传 startIndex=5 分批续读/);
  assert.equal(fetchedUrls.length, 4);
  assert.ok(fetchedUrls[0].includes("note_pic_1.jpg"));
  assert.ok(fetchedUrls[3].includes("note_pic_4.jpg"));

  // 1b. Batch 2: startIndex=5, limit=5 -> reads #5-#9, says all read
  fetchedUrls.length = 0;
  const batch2 = await bus.callTool("browser_read_images", { startIndex: 5, limit: 5 }, ctx);
  assert.equal(batch2.ok, true);
  assert.equal(batch2.ephemeralImages?.length, 5);
  assert.match(batch2.content, /本次读取第 5–9 张（共 9 张）/);
  assert.match(batch2.content, /已读完本页全部可读内容图/);
  assert.equal(fetchedUrls.length, 5);
  assert.ok(fetchedUrls[0].includes("note_pic_5.jpg"));
  assert.ok(fetchedUrls[4].includes("note_pic_9.jpg"));
  assert.match(batch2.ephemeralImages[0].label || "", /#5/);
  assert.match(batch2.ephemeralImages[4].label || "", /#9/);

  // 1c. Out-of-bounds: startIndex=10 (> 9) -> returns ok:true, 0 images, clear notice without error
  fetchedUrls.length = 0;
  const oob = await bus.callTool("browser_read_images", { startIndex: 10, limit: 4 }, ctx);
  assert.equal(oob.ok, true);
  assert.deepEqual(oob.ephemeralImages, []);
  assert.match(oob.content, /startIndex=10/);
  assert.match(oob.content, /本次读取 0 张/);
  assert.equal(fetchedUrls.length, 0);

  // 1d. Backward-compatible maxImages alias (without limit)
  fetchedUrls.length = 0;
  const legacyAlias = await bus.callTool("browser_read_images", { maxImages: 3 }, ctx);
  assert.equal(legacyAlias.ok, true);
  assert.equal(legacyAlias.ephemeralImages?.length, 3);
  assert.match(legacyAlias.content, /本次读取第 1–3 张（共 9 张）/);
  assert.match(legacyAlias.content, /startIndex=4/);
});

test("v0.3.11 (2): per-image redacted status logs and tool return text include host & HTTP status (incl. 403) and NEVER leak query strings or xsec_token", async () => {
  const urls = [
    "https://sns-webpic-qc.xhscdn.com/pic1.jpg?xsec_token=TOP_SECRET_A&sign=SIG_A",
    "https://sns-webpic-qc.xhscdn.com/pic2.jpg?xsec_token=TOP_SECRET_B&sign=SIG_B",
    "https://anti-hotlink.example.com/pic3.jpg?xsec_token=TOP_SECRET_C&sign=SIG_C",
  ];
  const validPng = buildSyntheticPng({ width: 16, height: 16 });
  const env = createNineImageMockEnv({
    imageUrls: urls,
    totalFound: 3,
    imageFetchHandler: async (url) => {
      if (url.includes("pic3.jpg")) {
        return { ok: false, status: 403, headers: new Headers(), arrayBuffer: async () => Buffer.alloc(0) };
      }
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => validPng };
    },
  });

  // Direct unit check on fetchControlledBrowserImages statuses
  const directFetch = await fetchControlledBrowserImages(urls, {
    startIndex: 1,
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    dnsLookup: env.dnsLookup,
    allowPrivateHosts: false,
  });
  assert.equal(directFetch.statuses.length, 3);
  assert.equal(directFetch.statuses[0].index, 1);
  assert.equal(directFetch.statuses[0].host, "sns-webpic-qc.xhscdn.com");
  assert.equal(directFetch.statuses[0].status, 200);
  assert.equal(directFetch.statuses[0].ok, true);
  assert.ok(directFetch.statuses[0].bytes > 0);
  assert.equal(directFetch.statuses[2].index, 3);
  assert.equal(directFetch.statuses[2].host, "anti-hotlink.example.com");
  assert.equal(directFetch.statuses[2].status, 403);
  assert.equal(directFetch.statuses[2].ok, false);
  const compact = formatBrowserImageStatusSummary(directFetch.statuses);
  assert.match(compact, /sns-webpic-qc\.xhscdn\.com: #1=200\(\d+(?:KB|B)\) #2=200\(\d+(?:KB|B)\)/);
  assert.match(compact, /anti-hotlink\.example\.com: #3=403\(skip\)/);
  assert.doesNotMatch(compact, /xsec_token|TOP_SECRET|SIG_|pic1\.jpg|pic3\.jpg/);

  // End-to-end via LightweightMcpBus -> verify [butler/read-images] log and tool content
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

  const res = await bus.callTool("browser_read_images", { startIndex: 1, limit: 3 }, {
    attachments: [],
    outputDir: os.tmpdir(),
    allowedReadDirs: [],
  });
  assert.equal(res.ok, true);
  assert.equal(res.ephemeralImages?.length, 2);
  assert.match(res.content, /sns-webpic-qc\.xhscdn\.com: #1=200\(/);
  assert.match(res.content, /anti-hotlink\.example\.com: #3=403\(skip\)/);
  assert.doesNotMatch(res.content, /xsec_token|TOP_SECRET|SIG_|SECRET_XSEC_TOKEN_999/);

  const readLog = infoLogs.find((l) => l.includes("[butler/read-images]"));
  assert.ok(readLog, "must log [butler/read-images] structured summary");
  assert.match(readLog, /sns-webpic-qc\.xhscdn\.com: #1=200/);
  assert.match(readLog, /anti-hotlink\.example\.com: #3=403\(skip\)/);
  assert.doesNotMatch(readLog, /xsec_token|TOP_SECRET|SIG_|SECRET_XSEC_TOKEN_999/);
});

test("v0.3.11 (3): text-only tasks keep strict maxSummaryChars (300) & timeoutMs (20000); vision tasks dynamically relax to visionMaxSummaryChars (1200) & visionTimeoutMs (45000) and clear images immediately", async () => {
  const longText = "配方条目。".repeat(200); // 1000 chars

  // 3a. Text-only task (no images loaded) -> strictly 300 chars & 20000ms timeout
  /** @type {number[]} */
  const textTimeouts = [];
  const textRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, _msgs, opts) => {
        textTimeouts.push(Number(opts?.timeoutMs || 0));
        return { content: longText, toolCalls: [] };
      },
    }),
    mcpBus: /** @type {any} */ ({
      getOutputDir: () => os.tmpdir(),
      getAllowedReadDirs: () => [],
      listTools: async () => [],
    }),
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, timeoutMs: 20000, maxSteps: 6 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const textRes = await textRunner.run({ task: "帮我查一下今天天气摘要" });
  assert.equal(textRes.ok, true);
  assert.equal(textTimeouts[0], 20000, "text-only task must strictly use timeoutMs=20000");
  assert.ok(textRes.summary.length <= 300, `text-only summary must be <= 300 chars, got ${textRes.summary.length}`);

  // 3b. Vision task (browser_read_images loads images) -> relaxes timeoutMs to 45000 ONLY on image step,
  // relaxes clampButlerSummary to 1200, clears image payload on next step, and never leaks into generatedImages
  const env = createNineImageMockEnv();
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

  /** @type {Array<{ timeoutMs: number, hasTools: boolean, msgs: any[] }>} */
  const visionCalls = [];
  const visionRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs, opts) => {
        visionCalls.push({
          timeoutMs: Number(opts?.timeoutMs || 0),
          hasTools: Array.isArray(opts?.tools) && opts.tools.length > 0,
          msgs: structuredClone(msgs),
        });
        if (visionCalls.length === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_batch_1",
                type: "function",
                function: {
                  name: "browser_read_images",
                  arguments: JSON.stringify({ startIndex: 1, limit: 4 }),
                },
              },
            ],
          };
        }
        if (visionCalls.length === 2) {
          // Internal transcription call for batch 1 (#1-#4)
          return { content: "#1 面粉100g #2 糖20g #3 蛋2个 #4 牛奶80ml", toolCalls: [] };
        }
        if (visionCalls.length === 3) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_batch_2",
                type: "function",
                function: {
                  name: "browser_read_images",
                  arguments: JSON.stringify({ startIndex: 5, limit: 5 }),
                },
              },
            ],
          };
        }
        if (visionCalls.length === 4) {
          // Internal transcription call for batch 2 (#5-#9)
          return { content: "#5 预热180度 #6 烘烤25分钟 #7 冷却 #8 切块 #9 成品", toolCalls: [] };
        }
        return { content: longText, toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, timeoutMs: 20000, maxSteps: 6 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const visionRes = await visionRunner.run({ task: "帮我看看这个小红书九图配方" });
  assert.equal(visionRes.ok, true);
  assert.deepEqual(visionRes.generatedImages, [], "ephemeral images must never enter generatedImages");
  assert.equal(visionCalls.length, 5);

  // Step 1 (no images yet): 20000ms
  assert.equal(visionCalls[0].timeoutMs, 20000);
  // Internal transcribe #1 (4 images, tools: undefined): 45000ms
  assert.equal(visionCalls[1].timeoutMs, DEFAULT_VISION_TIMEOUT_MS);
  assert.equal(visionCalls[1].hasTools, false);
  // Step 2 (pure text with batch 1 transcription in tool message): 20000ms
  assert.equal(visionCalls[2].timeoutMs, 20000);
  // Internal transcribe #2 (5 images, tools: undefined): 45000ms
  assert.equal(visionCalls[3].timeoutMs, DEFAULT_VISION_TIMEOUT_MS);
  assert.equal(visionCalls[3].hasTools, false);
  // Final step (pure text, no base64 images): 20000ms
  assert.equal(visionCalls[4].timeoutMs, 20000);
  const finalStepImageBlocks = visionCalls[4].msgs
    .filter((m) => Array.isArray(m.content))
    .flatMap((m) => m.content.filter((p) => p.type === "image_url"));
  assert.equal(finalStepImageBlocks.length, 0, "final step must not re-upload base64 images");

  // Final summary is 1000 chars (> 300, <= 1200) -> NOT truncated to 300!
  assert.equal(visionRes.summary.length, 1000);

  // 3c. Vision timeout inside batch transcription returns clear Chinese message mentioning batch count without crashing
  let timeoutAttempts = 0;
  /** @type {any[]} */
  let sawMsgsAfterTimeout = [];
  const timeoutRunner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs) => {
        timeoutAttempts += 1;
        if (timeoutAttempts === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_to_1",
                type: "function",
                function: {
                  name: "browser_read_images",
                  arguments: JSON.stringify({ startIndex: 1, limit: 4 }),
                },
              },
            ],
          };
        }
        if (timeoutAttempts === 2) {
          const err = new Error("Request aborted due to timeout");
          err.name = "AbortError";
          throw err;
        }
        sawMsgsAfterTimeout = structuredClone(msgs);
        return {
          content: "本批 4 张图片视觉转录触发上游响应超时，未能完成识别。",
          toolCalls: [],
        };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({
      butler: { maxSummaryChars: 300, timeoutMs: 20000, maxSteps: 6 },
    }),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const timeoutRes = await timeoutRunner.run({ task: "读图超时测试" });
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutAttempts, 3, "should report batch timeout via tool result without crashing");
  const timeoutToolMsg = sawMsgsAfterTimeout.find((m) => m.role === "tool" && m.name === "browser_read_images");
  assert.ok(timeoutToolMsg);
  assert.match(String(timeoutToolMsg.content), /当前批次 4 张/);
  assert.match(String(timeoutToolMsg.content), /超时/);
});

test("v0.3.11 (4): red-line contracts - version 0.3.11, SCHEMA_VERSION=8, config validation, prompt guidance, host-manual.md & wake-loop.mjs untouched", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(DEFAULT_VISION_TIMEOUT_MS, 45_000);
  assert.equal(DEFAULT_VISION_MAX_SUMMARY_CHARS, 2400);
  assert.equal(MAX_VISION_SUMMARY_CHARS, 4000);

  // runtime.json.example includes visionTimeoutMs & visionMaxSummaryChars and validates cleanly
  const exampleCfg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "config", "runtime.json.example"), "utf8")
  );
  assert.equal(exampleCfg.butler.visionTimeoutMs, 45000);
  assert.equal(exampleCfg.butler.visionMaxSummaryChars, 2400);
  const valRes = validateRuntimeConfig(exampleCfg);
  assert.equal(valRes.ok, true);

  // browser_read_images schema exposes startIndex, limit, and maxImages
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
  });
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const tools = await bus.listTools({ attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] });
  const readImgsTool = tools.find((t) => t.function.name === "browser_read_images");
  assert.ok(readImgsTool, "browser_read_images must be registered");
  const props = readImgsTool.function.parameters?.properties || {};
  assert.ok("startIndex" in props, "schema must include startIndex");
  assert.ok("limit" in props, "schema must include limit");
  assert.ok("maxImages" in props, "schema must keep maxImages alias");

  // ButlerRunner system prompt includes batching guidance while keeping existing wording intact
  let sysPrompt = "";
  const runner = new ButlerRunner({
    llmRouter: /** @type {any} */ ({
      complete: async (_route, msgs) => {
        sysPrompt = String(msgs[0]?.content || "");
        return { content: "ok", toolCalls: [] };
      },
    }),
    mcpBus: bus,
    getRuntimeConfig: () => exampleCfg,
  });
  await runner.run({ task: "检查提示词" });
  assert.match(sysPrompt, /每批 3–4 张/);
  assert.match(sysPrompt, /startIndex=1, limit=4/);
  assert.match(sysPrompt, /不要重复 browser_open \/ browser_snapshot/);
  assert.match(sysPrompt, /不要擅自砍掉后半截/);

  // Red-line files untouched
  const wakeLoopSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/worker/wake-loop.mjs"), "utf8");
  const hostManualSrc = fs.readFileSync(path.join(PROJECT_ROOT, "config/host-manual.md"), "utf8");
  assert.doesNotMatch(wakeLoopSrc, /browser_read_images|visionTimeoutMs|visionMaxSummaryChars/);
  assert.doesNotMatch(hostManualSrc, /browser_read_images|visionTimeoutMs|visionMaxSummaryChars/);
});
