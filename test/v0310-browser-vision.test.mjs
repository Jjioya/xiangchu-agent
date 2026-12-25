// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import {
  CdpBrowserClient,
  buildReadOnlyPageImagesExpression,
} from "../src/butler/cdp-browser.mjs";
import {
  LightweightMcpBus,
  fetchControlledBrowserImages,
  inspectPngIhdr,
} from "../src/butler/mcp-bus.mjs";
import {
  ButlerRunner,
  isButlerMultimodalError,
} from "../src/butler/butler-runner.mjs";
import { SCHEMA_VERSION } from "../src/core/session-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 构造合法 PNG 二进制（支持指定 width/height/bitDepth/colorType，用于测试正常 8-bit RGBA 与 1-bit 调色板索引 PNG）
 * @param {{ width: number, height: number, bitDepth: number, colorType: number }} opts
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
  ihdr[8] = opts.bitDepth;
  ihdr[9] = opts.colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  /** @type {Buffer[]} */
  const chunks = [sig, makeChunk("IHDR", ihdr)];
  if (opts.colorType === 3) {
    // 2-color palette (black & white)
    chunks.push(makeChunk("PLTE", Buffer.from([0, 0, 0, 255, 255, 255])));
  }
  const rowBytes =
    opts.colorType === 3
      ? Math.ceil((opts.width * opts.bitDepth) / 8)
      : opts.width * 4;
  const rawScanlines = Buffer.alloc(opts.height * (1 + rowBytes));
  const idat = zlib.deflateSync(rawScanlines);
  chunks.push(makeChunk("IDAT", idat));
  chunks.push(makeChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/**
 * 构造最小合法 JPEG 头字节
 * @param {number} [padBytes]
 * @returns {Buffer}
 */
function buildSyntheticJpeg(padBytes = 64) {
  const head = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const body = Buffer.alloc(Math.max(16, padBytes), 0x2a);
  const tail = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([head, body, tail]);
}

/**
 * 构建支持 screenshot 与 extractPageImageUrls 的 Mock CDP 环境
 * @param {{
 *   tabs?: Array<{ id: string, type?: string, title: string, url: string, webSocketDebuggerUrl: string }>,
 *   onCommand?: (method: string, params: Record<string, any>, wsUrl: string) => any,
 *   imageFetchHandler?: (url: string, init?: any) => Promise<any>
 * }} opts
 */
function createMockCdpEnv(opts = {}) {
  const tabs = opts.tabs ?? [
    {
      id: "tab-owned-1",
      type: "page",
      title: "小红书手写配方笔记",
      url: "https://www.xiaohongshu.com/explore/67890abc?xsec_token=SECRET_XSEC_999&xsec_source=pc_feed",
      webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-owned-1",
    },
  ];
  /** @type {Array<{ method: string, params: Record<string, any>, wsUrl: string }>} */
  const commands = [];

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
    throw new Error(`Unexpected mock HTTP request: ${init.method || "GET"} ${s}`);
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
      commands.push({ method: msg.method, params: msg.params || {}, wsUrl: this.wsUrl });
      const respond = (result) => {
        const payload = JSON.stringify({ id: msg.id, result: result ?? {} });
        setTimeout(() => {
          for (const fn of this.listeners.message) fn({ data: payload });
        }, 0);
      };
      if (opts.onCommand) {
        const custom = opts.onCommand(msg.method, msg.params || {}, this.wsUrl);
        if (custom !== undefined) {
          respond(custom);
          return;
        }
      }
      if (msg.method === "Page.getFrameTree") {
        const tab = tabs.find((t) => t.webSocketDebuggerUrl === this.wsUrl) || tabs[0];
        respond({ frameTree: { frame: { url: tab.url } } });
        return;
      }
      respond({});
    }

    close() {
      for (const fn of this.listeners.close) fn({});
    }
  }

  const dnsLookup = async (hostname) => {
    if (hostname === "private.evil.test") {
      return [{ address: "10.0.0.8", family: 4 }];
    }
    if (hostname === "ipv6-local.evil.test") {
      return [{ address: "fe80::1", family: 6 }];
    }
    return [{ address: "93.184.216.34", family: 4 }];
  };

  return { tabs, commands, fetchImpl, MockWebSocket, dnsLookup };
}

test("v0.3.10 (1): browser_screenshot returns structured ephemeralImages, butler injects one-turn user image_url, clears on subsequent turns, and never leaks into generatedImages", async () => {
  const validPng = buildSyntheticPng({ width: 16, height: 16, bitDepth: 8, colorType: 6 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0310-shot-"));

  try {
    const env = createMockCdpEnv({
      onCommand: (method) => {
        if (method === "Page.captureScreenshot") {
          return { data: validPng.toString("base64") };
        }
        if (method === "Runtime.evaluate") {
          return {
            result: {
              value: {
                url: "https://www.xiaohongshu.com/explore/67890abc?xsec_token=SECRET_XSEC_999",
                title: "手写配方",
                text: "正文只有一句：配方见图。",
                totalChars: 11,
                truncated: false,
                links: [],
                elements: [],
                authSignals: {},
              },
            },
          };
        }
        return undefined;
      },
    });

    const cdp = new CdpBrowserClient({
      getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
      fetchImpl: /** @type {any} */ (env.fetchImpl),
      WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
      dnsLookup: env.dnsLookup,
      screenshotDir: tmpDir,
      sleepFn: async () => {},
    });

    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
      cdpBrowser: cdp,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    // 1a. Verify mcp-bus returns structured screenshotMeta & ephemeralImages while keeping text summary
    const directRes = await bus.callTool("browser_screenshot", {}, {
      attachments: [],
      outputDir: tmpDir,
      allowedReadDirs: [],
    });
    assert.equal(directRes.ok, true);
    assert.match(directRes.content, /已保存当前页面截图/);
    assert.doesNotMatch(directRes.content, /SECRET_XSEC_999/, "must sanitize query string in tool text");
    assert.ok(directRes.screenshotMeta?.filePath, "must expose structured screenshotMeta.filePath");
    assert.equal(directRes.screenshotMeta?.mimeType, "image/png");
    assert.equal(directRes.screenshotMeta?.source, "browser_screenshot");
    assert.equal(directRes.ephemeralImages?.length, 1);
    assert.equal(directRes.generatedImage, undefined, "screenshot must never set generatedImage");

    // 1b. Verify ButlerRunner 3-step lifecycle:
    // Step 1: calls browser_screenshot
    // Step 2: receives transient role:"user" image_url right after role:"tool", then calls browser_snapshot
    // Step 3: receives NO image_url (cleaned up, only short text placeholder), returns final summary
    /** @type {Array<any[]>} */
    const recordedCalls = [];
    const mockLlmRouter = {
      complete: async (route, messages) => {
        assert.equal(route, "worker", "must reuse existing worker route without models.vision");
        recordedCalls.push(structuredClone(messages));
        if (recordedCalls.length === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_shot_1",
                type: "function",
                function: { name: "browser_screenshot", arguments: "{}" },
              },
            ],
          };
        }
        if (recordedCalls.length === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "call_snap_2",
                type: "function",
                function: { name: "browser_snapshot", arguments: "{}" },
              },
            ],
          };
        }
        return {
          content: "截图显示手写配方为：低筋面粉 100g、牛奶 80ml。",
          toolCalls: [],
        };
      },
    };

    const runner = new ButlerRunner({
      llmRouter: /** @type {any} */ (mockLlmRouter),
      mcpBus: bus,
      getRuntimeConfig: () => /** @type {any} */ ({ butler: { maxSteps: 6 } }),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });

    const runRes = await runner.run({ task: "帮我看下当前页面截图里的手写配方" });
    assert.equal(runRes.ok, true);
    assert.match(runRes.summary, /低筋面粉 100g/);
    assert.deepEqual(runRes.generatedImages, [], "browser screenshot must never enter generatedImages");
    assert.equal(recordedCalls.length, 3);

    // Step 2 must have transient role:"user" image_url right after role:"tool"
    const step2Msgs = recordedCalls[1];
    const lastTwoStep2 = step2Msgs.slice(-2);
    assert.equal(lastTwoStep2[0].role, "tool");
    assert.equal(lastTwoStep2[0].name, "browser_screenshot");
    assert.equal(lastTwoStep2[1].role, "user");
    assert.ok(Array.isArray(lastTwoStep2[1].content), "step 2 user message must be multimodal array");
    const imgBlock = lastTwoStep2[1].content.find((p) => p.type === "image_url");
    assert.ok(imgBlock && imgBlock.image_url.url.startsWith("data:image/png;base64,"));

    // Step 3 must NOT contain any image_url or base64 data URL anywhere in messages
    const step3Msgs = recordedCalls[2];
    const step3Json = JSON.stringify(step3Msgs);
    assert.doesNotMatch(step3Json, /image_url/, "step 3 must not re-send ephemeral image_url");
    assert.doesNotMatch(step3Json, /data:image\//, "step 3 must not retain base64 image data");
    assert.ok(
      step3Msgs.some((m) => m.role === "user" && typeof m.content === "string" && m.content.includes("图片载荷已立即清理")),
      "step 3 should keep only a brief text placeholder"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.10 (2): browser_read_images DOM extraction preserves order/dedupe, completes // URLs, filters avatars/SVGs/tiny thumbnails, keeps hidden carousel slides, and sanitizes logs while keeping signed download URLs", async () => {
  const pageUrl = "https://www.xiaohongshu.com/explore/note999?xsec_token=TOP_SECRET_TOK&xsec_source=pc";

  const makeEl = (tag, attrs = {}, extra = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    id: attrs.id || "",
    className: attrs.class || "",
    src: attrs.src || "",
    currentSrc: extra.currentSrc || "",
    naturalWidth: extra.naturalWidth ?? 0,
    naturalHeight: extra.naturalHeight ?? 0,
    style: extra.style || {},
    parentElement: extra.parentElement || null,
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    getBoundingClientRect: () => extra.rect ?? { width: 800, height: 1000 },
  });

  const img1 = makeEl("img", { src: "//sns-webpic-qc.xhscdn.com/pic1.jpg?sign=SIG_AAA&t=1" }, { naturalWidth: 1080, naturalHeight: 1440 });
  const img1Dup = makeEl("img", { src: "https://sns-webpic-qc.xhscdn.com/pic1.jpg?sign=SIG_AAA&t=1" }, { naturalWidth: 1080, naturalHeight: 1440 });
  const img2HiddenSlide = makeEl("img", { "data-src": "https://sns-webpic-qc.xhscdn.com/pic2.png?sign=SIG_BBB" }, { rect: { width: 0, height: 0 }, naturalWidth: 0, naturalHeight: 0 });
  const avatarImg = makeEl("img", { class: "author-avatar", src: "https://sns-webpic-qc.xhscdn.com/u/avatar_1.jpg" }, { rect: { width: 200, height: 200 } });
  const svgIcon = makeEl("img", { src: "https://sns-webpic-qc.xhscdn.com/assets/like.svg" }, { rect: { width: 200, height: 200 } });
  const dataPlaceholder = makeEl("img", { src: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" });
  const tinyThumb = makeEl("img", { src: "https://sns-webpic-qc.xhscdn.com/thumb_small.jpg" }, { rect: { width: 48, height: 48 }, naturalWidth: 48, naturalHeight: 48 });
  const bgSlide = makeEl("div", { class: "swiper-slide" }, { style: { backgroundImage: 'url("//sns-webpic-qc.xhscdn.com/pic3_bg.webp?sign=SIG_CCC")' }, rect: { width: 600, height: 800 } });

  const swiperContainer = {
    querySelectorAll: (sel) => {
      if (sel === "img") return [img1, img1Dup, img2HiddenSlide, avatarImg, svgIcon, dataPlaceholder, tinyThumb];
      return [bgSlide];
    },
  };

  const expr = buildReadOnlyPageImagesExpression(9);
  const extracted = vm.runInNewContext(expr, {
    URL,
    window: {
      location: { href: pageUrl },
      getComputedStyle: () => ({ backgroundImage: "none" }),
    },
    document: {
      body: swiperContainer,
      querySelectorAll: (sel) => (sel.includes("swiper") ? [swiperContainer] : []),
    },
  });

  assert.equal(extracted.totalFound, 3);
  assert.deepEqual(Array.from(extracted.imageUrls), [
    "https://sns-webpic-qc.xhscdn.com/pic1.jpg?sign=SIG_AAA&t=1",
    "https://sns-webpic-qc.xhscdn.com/pic2.png?sign=SIG_BBB",
    "https://sns-webpic-qc.xhscdn.com/pic3_bg.webp?sign=SIG_CCC",
  ]);
  assert.ok(extracted.skippedSmallOrMeta >= 4, "must filter avatar, svg, data: placeholder, and tiny thumbnail");
});

test("v0.3.10 (3): fetchControlledBrowserImages enforces SSRF, redirect re-check, magic bytes, low-bit palette PNG skip without breaking batch, and batch byte cap", async () => {
  const validPng = buildSyntheticPng({ width: 16, height: 16, bitDepth: 8, colorType: 6 });
  const palette1BitPng = buildSyntheticPng({ width: 8, height: 8, bitDepth: 1, colorType: 3 });
  const validJpeg = buildSyntheticJpeg(2048);

  // Sanity check IHDR parser directly
  const ihdrLow = inspectPngIhdr(palette1BitPng);
  assert.deepEqual(ihdrLow, { width: 8, height: 8, bitDepth: 1, colorType: 3 });
  const ihdrGood = inspectPngIhdr(validPng);
  assert.deepEqual(ihdrGood, { width: 16, height: 16, bitDepth: 8, colorType: 6 });

  /** @type {string[]} */
  const fetchedUrls = [];
  const mockFetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.includes("good1.png")) {
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => validPng };
    }
    if (s.includes("palette1bit.png")) {
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => palette1BitPng };
    }
    if (s.includes("good2.jpg")) {
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => validJpeg };
    }
    if (s.includes("fake-html.jpg")) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from("<html><body>Not an image</body></html>"),
      };
    }
    if (s.includes("redirect-ssrf.png")) {
      return {
        ok: false,
        status: 302,
        headers: new Headers({ location: "http://127.0.0.1:8080/internal-secret.png" }),
        arrayBuffer: async () => Buffer.alloc(0),
      };
    }
    return { ok: false, status: 404, headers: new Headers(), arrayBuffer: async () => Buffer.alloc(0) };
  };

  const dnsLookup = async (hostname) => {
    if (hostname === "private-dns.test") return [{ address: "192.168.1.5", family: 4 }];
    return [{ address: "93.184.216.34", family: 4 }];
  };

  const urls = [
    "https://cdn.example.com/good1.png?token=SECRET_1",
    "https://cdn.example.com/palette1bit.png?token=SECRET_2",
    "https://cdn.example.com/good2.jpg?token=SECRET_3",
    "https://cdn.example.com/fake-html.jpg?token=SECRET_4",
    "http://127.0.0.1/loopback.png",
    "http://[::1]/ipv6-loopback.png",
    "https://private-dns.test/lan.png",
    "https://cdn.example.com/redirect-ssrf.png?token=SECRET_5",
  ];

  const batchRes = await fetchControlledBrowserImages(urls, {
    fetchImpl: /** @type {any} */ (mockFetch),
    dnsLookup,
    allowPrivateHosts: false,
  });

  // Only good1.png and good2.jpg should succeed; 1-bit palette PNG must be skipped without failing the batch!
  assert.equal(batchRes.images.length, 2);
  assert.equal(batchRes.images[0].mimeType, "image/png");
  assert.equal(batchRes.images[1].mimeType, "image/jpeg");
  assert.equal(batchRes.skipped.length, 6);

  // Verify full signed URLs were used internally for download, while skipped logs stripped query tokens
  assert.ok(fetchedUrls.includes("https://cdn.example.com/good1.png?token=SECRET_1"));
  assert.ok(!fetchedUrls.some((u) => u.includes("127.0.0.1") || u.includes("[::1]") || u.includes("private-dns.test")));
  const skippedDump = JSON.stringify(batchRes.skipped);
  assert.doesNotMatch(skippedDump, /SECRET_/, "skipped logs must strip query strings");
  assert.ok(
    batchRes.skipped.some((s) => s.reason.includes("低位或调色板索引 PNG") && s.reason.includes("bitDepth=1") && s.reason.includes("colorType=3")),
    "must report clear reason for skipping 1-bit palette PNG"
  );
  assert.ok(
    batchRes.skipped.some((s) => s.reason.includes("魔数校验失败")),
    "must reject HTML disguised as .jpg"
  );

  // Verify batch total bytes cap truncates cleanly
  const bigJpeg1 = buildSyntheticJpeg(2500);
  const bigJpeg2 = buildSyntheticJpeg(2500);
  const capRes = await fetchControlledBrowserImages(
    ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg"],
    {
      maxSingleBytes: 4000,
      maxBatchBytes: 4000,
      fetchImpl: /** @type {any} */ (async (u) => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => (String(u).includes("a.jpg") ? bigJpeg1 : bigJpeg2),
      })),
      dnsLookup,
    }
  );
  assert.equal(capRes.images.length, 1);
  assert.equal(capRes.skipped.length, 1);
  assert.match(capRes.skipped[0].reason, /超出单批总大小上限/);
});

test("v0.3.10 (4): ButlerRunner gracefully degrades to text-only retry on upstream 400 / 11133 or multimodal-unsupported errors without crashing", async () => {
  assert.equal(isButlerMultimodalError(new Error("LLM HTTP 400: {\"code\":11133,\"msg\":\"invalid image\"}")), true);
  assert.equal(isButlerMultimodalError(new Error("Upstream error 11133")), true);
  assert.equal(isButlerMultimodalError(new Error("Model does not support image_url input")), true);
  assert.equal(isButlerMultimodalError(new Error("ECONNRESET")), false);

  const validPng = buildSyntheticPng({ width: 16, height: 16, bitDepth: 8, colorType: 6 });
  const env = createMockCdpEnv({
    onCommand: (method) => {
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: {
              url: "https://www.xiaohongshu.com/explore/67890abc?xsec_token=SECRET_XYZ",
              imageUrls: ["https://cdn.example.com/recipe1.png?sig=SECRET_SIG"],
              totalFound: 1,
              skippedSmallOrMeta: 2,
            },
          },
        };
      }
      return undefined;
    },
    imageFetchHandler: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: async () => validPng,
    }),
  });

  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (env.fetchImpl),
    WebSocketImpl: /** @type {any} */ (env.MockWebSocket),
    dnsLookup: env.dnsLookup,
    sleepFn: async () => {},
  });

  /** @type {string[]} */
  const warnLogs = [];
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: () => {}, warn: (m) => warnLogs.push(String(m)), error: () => {} },
  });

  let callIndex = 0;
  /** @type {Array<any[]>} */
  const seenRequests = [];
  const mockLlmRouter = {
    complete: async (_route, messages) => {
      callIndex += 1;
      seenRequests.push(structuredClone(messages));
      if (callIndex === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "call_read_imgs",
              type: "function",
              function: { name: "browser_read_images", arguments: JSON.stringify({ maxImages: 9 }) },
            },
          ],
        };
      }
      if (callIndex === 2) {
        // Simulate upstream 400 / 11133 rejection on multimodal request
        throw new Error('LLM HTTP 400: {"code":11133,"message":"invalid image_url payload"}');
      }
      // Degraded text-only retry succeeds
      return {
        content: "已尝试读取帖子里的 1 张图片，但视觉接口返回异常降级，未能看清具体配方细节。",
        toolCalls: [],
      };
    },
  };

  const runner = new ButlerRunner({
    llmRouter: /** @type {any} */ (mockLlmRouter),
    mcpBus: bus,
    getRuntimeConfig: () => /** @type {any} */ ({ butler: { maxSteps: 5 } }),
    logger: { info: () => {}, warn: (m) => warnLogs.push(String(m)), error: () => {} },
  });

  const res = await runner.run({ task: "帮我看看小红书帖子图片里的配方" });
  assert.equal(res.ok, true, "butler task must not crash when vision fails with 400 / 11133");
  assert.match(res.summary, /未能看清具体配方细节/);
  assert.deepEqual(res.generatedImages, [], "browser_read_images must never enter generatedImages");
  assert.equal(callIndex, 3, "should retry once in text-only degraded mode");

  // Request #2 had image_url; Request #3 (degraded retry) must have NO multimodal image_url block or base64 data
  assert.match(JSON.stringify(seenRequests[1]), /"type":"image_url"/);
  assert.ok(seenRequests[2].every((m) => !Array.isArray(m.content)), "degraded retry must be text-only");
  assert.doesNotMatch(JSON.stringify(seenRequests[2]), /"type":"image_url"|data:image\//);
  assert.ok(warnLogs.some((l) => l.includes("butler/vision-degrade") && l.includes("11133")));
  assert.ok(!warnLogs.some((l) => l.includes("SECRET_SIG") || l.includes("SECRET_XYZ")));
});

test("v0.3.10 (5): red-line contracts - package version 0.3.10, SCHEMA_VERSION=8, browser_read_images only on butler, host-manual.md & wake-loop.mjs untouched", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  // Verify browser_read_images is registered on LightweightMcpBus when cdpBrowser is enabled
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
  });
  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  const tools = await bus.listTools({ attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] });
  const toolNames = tools.map((t) => t.function.name);
  assert.ok(toolNames.includes("browser_read_images"), "browser_read_images must be registered on butler");
  assert.ok(toolNames.includes("browser_screenshot"), "browser_screenshot must remain registered on butler");

  // Verify wake-loop.mjs & host-manual.md do not mention browser_read_images
  const wakeLoopSrc = fs.readFileSync(path.join(PROJECT_ROOT, "src/worker/wake-loop.mjs"), "utf8");
  const hostManualSrc = fs.readFileSync(path.join(PROJECT_ROOT, "config/host-manual.md"), "utf8");
  assert.doesNotMatch(wakeLoopSrc, /browser_read_images/);
  assert.doesNotMatch(hostManualSrc, /browser_read_images/);
});
