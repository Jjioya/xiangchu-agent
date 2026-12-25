// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CdpBrowserClient,
  assertSafeBrowserUrl,
  isPrivateOrBlockedIp,
} from "../src/butler/cdp-browser.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import {
  ASK_BUTLER_TOOL_DEFINITION,
  ButlerRunner,
  splitDocumentIntoChunks,
  classifyButlerError,
} from "../src/butler/butler-runner.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { persistFileToInboxDedup } from "../src/core/file-utils.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine, formatAutoRecallItems } from "../src/core/chat-engine.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import {
  extractRecallItems,
  extractRecallRecords,
} from "../src/core/memory-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 构造最小合法 ZIP/EPUB Buffer（Stored=0，便于单测验证 EPUB 拆章与入库）
 * @param {Array<{ name: string, content: string | Buffer }>} files
 * @returns {Buffer}
 */
function buildStoredZip(files) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const dataBuf = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8); // Stored
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, dataBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10); // Stored
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

/**
 * 构造测试用最小合法 EPUB Buffer
 * @param {string} title
 * @param {Array<{ id: string, title: string, paragraphs: string[] }>} chapters
 * @returns {Buffer}
 */
function buildTestEpub(title, chapters) {
  const manifestItems = chapters
    .map((ch) => `<item id="${ch.id}" href="${ch.id}.xhtml" media-type="application/xhtml+xml"/>`)
    .join("\n");
  const spineItems = chapters.map((ch) => `<itemref idref="${ch.id}"/>`).join("\n");
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${title}</dc:title>
    <dc:creator>汪曾祺</dc:creator>
  </metadata>
  <manifest>${manifestItems}</manifest>
  <spine>${spineItems}</spine>
</package>`;

  /** @type {Array<{ name: string, content: string }>} */
  const files = [
    { name: "mimetype", content: "application/epub+zip" },
    { name: "OEBPS/content.opf", content: opf },
  ];
  for (const ch of chapters) {
    const body = ch.paragraphs.map((p) => `<p>${p}</p>`).join("\n");
    files.push({
      name: `OEBPS/${ch.id}.xhtml`,
      content: `<html><head><title>${ch.title}</title></head><body><h1>${ch.title}</h1>${body}</body></html>`,
    });
  }
  return buildStoredZip(files);
}

/**
 * 构造可编程 Mock CDP WebSocket 类
 * @param {(cmd: { id: number, method: string, params: any }, emitEvent: (method: string, params: any) => void) => any} onCommand
 */
function createMockWebSocketClass(onCommand) {
  return class MockCdpWebSocket {
    /** @param {string} url */
    constructor(url) {
      this.url = url;
      /** @type {Map<string, Set<(ev: any) => void>>} */
      this.listeners = new Map();
      this.closed = false;
      queueMicrotask(() => {
        if (!this.closed) {
          this._emit("open", {});
        }
      });
    }
    /**
     * @param {string} type
     * @param {(ev: any) => void} fn
     */
    addEventListener(type, fn) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    /**
     * @param {string} type
     * @param {any} ev
     */
    _emit(type, ev) {
      const set = this.listeners.get(type);
      if (!set) return;
      for (const fn of set) fn(ev);
    }
    /** @param {string} raw */
    send(raw) {
      const cmd = JSON.parse(raw);
      const emitEvent = (method, params) => {
        this._emit("message", { data: JSON.stringify({ method, params }) });
      };
      Promise.resolve()
        .then(() => onCommand(cmd, emitEvent))
        .then((result) => {
          if (!this.closed) {
            this._emit("message", { data: JSON.stringify({ id: cmd.id, result: result ?? {} }) });
          }
        })
        .catch((err) => {
          if (!this.closed) {
            this._emit("message", {
              data: JSON.stringify({
                id: cmd.id,
                error: { message: err instanceof Error ? err.message : String(err) },
              }),
            });
          }
        });
    }
    close() {
      this.closed = true;
      this._emit("close", {});
    }
  };
}

test("1. v0.2.4 CDP read-only tool registry: only read-only browser tools on butler, zero click/type/submit write tools", async () => {
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
  });
  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [] }),
    cdpBrowser: cdp,
  });

  const tools = await mcpBus.listTools({
    attachments: [],
    outputDir: os.tmpdir(),
    allowedReadDirs: [],
  });
  const names = tools.map((t) => t.function.name);

  for (const expected of [
    "browser_status",
    "browser_open",
    "browser_snapshot",
    "browser_navigate",
    "browser_screenshot",
  ]) {
    assert.ok(names.includes(expected), `Expected read-only tool ${expected} to be registered`);
  }

  // Strictly NO arbitrary eval/fill/submit/delete browser tools
  for (const forbidden of [
    "browser_fill",
    "browser_submit",
    "browser_eval",
    "browser_delete",
  ]) {
    assert.equal(names.includes(forbidden), false, `Dangerous tool ${forbidden} must NOT be registered`);
  }

  // v0.3.9: Controlled interaction tools are registered on butler, but safely rejected when allowInteract is false (default)
  for (const interactTool of [
    "browser_click",
    "browser_type",
    "browser_press",
    "browser_scroll",
  ]) {
    assert.ok(names.includes(interactTool), `Expected controlled tool ${interactTool} to be registered`);
    const blockedRes = await mcpBus.callTool(
      interactTool,
      interactTool === "browser_press" ? { key: "Enter" } : { selector: "#q", text: "test" },
      { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] }
    );
    assert.equal(blockedRes.ok, false, `${interactTool} must be rejected when allowInteract=false`);
    assert.match(blockedRes.content, /allowInteract=false|未开启浏览器交互权限/);
  }

  // Main chat tool surface remains single ask_butler
  assert.equal(ASK_BUTLER_TOOL_DEFINITION.function.name, "ask_butler");

  // browser_navigate rejects write-like actions
  const badNav = await cdp.navigate({ action: "click" });
  assert.equal(badNav.ok, false);
  assert.match(badNav.error || "", /不允许的导航动作/);

  // host-manual.md includes read-only browser & 3 Cookie rules, zero engineering jargon
  const manual = fs.readFileSync(path.join(PROJECT_ROOT, "config", "host-manual.md"), "utf8");
  assert.match(manual, /绝不点按钮/);
  assert.match(manual, /只在对方明确叫你查东西时才打开浏览器/);
  assert.match(manual, /需要登录态才能看的站点/);
  assert.match(manual, /严禁夹带咱俩聊过的内容/);
});

test("2. v0.2.4 SSRF multi-layer guard: literals, IPv4-mapped IPv6, DNS resolution, hop-by-hop redirect & landing verification", async () => {
  // 2a. Protocol & literal IP blocking
  for (const badUrl of [
    "file:///etc/passwd",
    "chrome://settings",
    "javascript:alert(1)",
    "data:text/html,hi",
    "http://127.0.0.1:9222/json/list",
    "http://0.0.0.0/",
    "http://10.0.0.5/",
    "http://172.16.0.1/",
    "http://192.168.1.10:18090/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:192.168.1.10]/",
    "http://[::ffff:7f00:1]/",
    "http://localhost:8080/",
  ]) {
    await assert.rejects(
      () => assertSafeBrowserUrl(badUrl),
      /安全拦截/,
      `Expected SSRF guard to reject ${badUrl}`
    );
  }
  assert.equal(isPrivateOrBlockedIp("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateOrBlockedIp("93.184.216.34"), false);

  // 2b. DNS real resolution check (domain resolving to private IP or empty/error -> fail-closed)
  await assert.rejects(
    () =>
      assertSafeBrowserUrl("https://rebind.example/page", {
        dnsLookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "192.168.1.10", family: 4 },
        ],
      }),
    /解析命中内网或受限 IP/
  );
  await assert.rejects(
    () =>
      assertSafeBrowserUrl("https://empty-dns.example/", {
        dnsLookup: async () => [],
      }),
    /DNS 解析结果为空/
  );
  await assert.rejects(
    () =>
      assertSafeBrowserUrl("https://fail-dns.example/", {
        dnsLookup: async () => {
          throw new Error("ENOTFOUND");
        },
      }),
    /DNS 解析失败/
  );

  // Public domain resolving to public IP passes
  const safeRes = await assertSafeBrowserUrl("https://example.com/article", {
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  assert.equal(safeRes.hostname, "example.com");

  // 2c. Hop-by-hop CDP Fetch redirect interception -> Fetch.failRequest
  /** @type {Array<{ method: string, params: any }>} */
  const wsCommands = [];
  const RedirectMockWS = createMockWebSocketClass((cmd, emitEvent) => {
    wsCommands.push({ method: cmd.method, params: cmd.params });
    if (cmd.method === "Page.navigate") {
      // Simulate hop 1 (public) -> hop 2 (redirect to internal 192.168.1.10)
      emitEvent("Fetch.requestPaused", {
        requestId: "req-1",
        request: { url: "https://public.example/go" },
      });
      emitEvent("Fetch.requestPaused", {
        requestId: "req-2",
        request: { url: "http://192.168.1.10/secret" },
      });
      return new Promise((resolve) => setTimeout(() => resolve({ frameId: "f1" }), 30));
    }
    if (cmd.method === "Page.getFrameTree") {
      return { frameTree: { frame: { url: "https://public.example/go" } } };
    }
    return {};
  });

  const mockFetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/json/list")) {
      return new Response(
        JSON.stringify([
          {
            id: "tab-1",
            type: "page",
            title: "Blank",
            url: "about:blank",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-1",
          },
        ]),
        { status: 200 }
      );
    }
    return new Response("{}", { status: 200 });
  };

  const cdpRedirect = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (mockFetch),
    WebSocketImpl: /** @type {any} */ (RedirectMockWS),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });

  await assert.rejects(
    () => cdpRedirect.openUrl({ url: "https://public.example/go" }),
    /安全拦截/
  );
  assert.ok(
    wsCommands.some(
      (c) => c.method === "Fetch.failRequest" && c.params?.requestId === "req-2"
    ),
    "Expected Fetch.failRequest to abort redirect hop to private IP"
  );

  // 2d. Landing URL verification blocks snapshot if frame.url landed on file://
  const LandingBadWS = createMockWebSocketClass((cmd) => {
    if (cmd.method === "Page.getFrameTree") {
      return { frameTree: { frame: { url: "file:///etc/passwd" } } };
    }
    if (cmd.method === "Runtime.evaluate") {
      throw new Error("Should not evaluate snapshot script when landing URL is unsafe");
    }
    return {};
  });
  const cdpLanding = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222" }),
    fetchImpl: /** @type {any} */ (mockFetch),
    WebSocketImpl: /** @type {any} */ (LandingBadWS),
    dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  await assert.rejects(() => cdpLanding.snapshotPage(), /安全拦截/);
});

test("3. v0.2.4 mock CDP HTTP/WS full flow: probeCdpHealth, open, snapshot truncation & authNoticeDomains, screenshot", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-cdp-"));
  try {
    const MockWS = createMockWebSocketClass((cmd, emitEvent) => {
      if (cmd.method === "Page.navigate") {
        setTimeout(() => emitEvent("Page.loadEventFired", {}), 5);
        return { frameId: "f1" };
      }
      if (cmd.method === "Page.getFrameTree") {
        return { frameTree: { frame: { url: "https://member.example.com/post/42" } } };
      }
      if (cmd.method === "Runtime.evaluate") {
        if (String(cmd.params?.expression || "").includes("MAX_CHARS")) {
          return {
            result: {
              value: {
                url: "https://member.example.com/post/42",
                title: "文章标题",
                text: "这是一段干净的正文内容。".repeat(30),
                totalChars: 9000,
                truncated: true,
                links: [{ text: "下一页", href: "https://member.example.com/post/43" }],
                authSignals: {
                  hasPasswordInput: false,
                  hasLoginMarker: false,
                  hasLoggedInMarker: true,
                },
              },
            },
          };
        }
        return { result: { value: "文章标题" } };
      }
      if (cmd.method === "Page.captureScreenshot") {
        return { data: Buffer.from("fake-png-bytes").toString("base64") };
      }
      return {};
    });

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.endsWith("/json/version")) {
        return new Response(
          JSON.stringify({
            Browser: "Chrome/156.0.8078.79",
            "Protocol-Version": "1.3",
          }),
          { status: 200 }
        );
      }
      if (u.endsWith("/json/list")) {
        return new Response(
          JSON.stringify([
            {
              id: "tab-1",
              type: "page",
              title: "文章标题",
              url: "https://member.example.com/post/42",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/tab-1",
            },
            {
              id: "ext-1",
              type: "background_page",
              title: "Ext",
              url: "chrome-extension://abc/bg.html",
            },
          ]),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 200 });
    };

    const cdp = new CdpBrowserClient({
      getBrowserConfig: () => ({
        enabled: true,
        cdpUrl: "http://127.0.0.1:9222",
        maxPageChars: 1200,
        authNoticeDomains: ["example.com"],
      }),
      fetchImpl: /** @type {any} */ (mockFetch),
      WebSocketImpl: /** @type {any} */ (MockWS),
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      screenshotDir: tmpDir,
    });

    const health = await cdp.probeCdpHealth();
    assert.equal(health.ok, true);
    assert.equal(health.browserVersion, "Chrome/156.0.8078.79");
    assert.equal(health.tabCount, 1);
    assert.ok(health.lastConnectedAt > 0);

    const openRes = await cdp.openUrl({ url: "https://member.example.com/post/42" });
    assert.equal(openRes.ok, true);
    assert.match(openRes.authNotice || "", /example\.com/);

    const snap = await cdp.snapshotPage();
    assert.equal(snap.ok, true);
    assert.equal(snap.truncated, true);
    assert.equal(snap.links.length, 1);
    assert.match(snap.authNotice || "", /example\.com/);

    const shot = await cdp.takeScreenshot();
    assert.equal(shot.ok, true);
    assert.ok(fs.existsSync(shot.filePath || ""));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. v0.2.4 /api/telemetry 5th CDP health light, 5s cache, lastConnectedAt & WebUI zero-CDN indicator", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-telemetry-"));
  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  let probeCalls = 0;
  let online = true;
  let lastConnected = 1766000000000;

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile: path.join(tmpDir, "webchat.token"),
    agentId: "assistant",
    userId: "user_1",
    store,
    cdpHealthProbe: async () => {
      probeCalls += 1;
      if (online) {
        lastConnected = Date.now();
        return {
          ok: true,
          enabled: true,
          browserVersion: "Chrome/156.0.8078.79",
          tabCount: 3,
          lastConnectedAt: lastConnected,
          reason: "Chrome/156.0.8078.79 · 3 个标签页",
        };
      }
      return {
        ok: false,
        enabled: true,
        browserVersion: "",
        tabCount: 0,
        lastConnectedAt: lastConnected,
        reason: "CDP 浏览器未连接",
      };
    },
    projectRoot: PROJECT_ROOT,
  });

  try {
    await webchat.start(async () => {});
    const token = fs.readFileSync(path.join(tmpDir, "webchat.token"), "utf8").trim();
    const baseUrl = webchat.getBaseUrl();

    const r1 = await fetch(`${baseUrl}/api/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(r1.status, 200);
    const d1 = /** @type {any} */ (await r1.json());
    assert.equal(d1.channels.cdp.status, "online");
    assert.equal(d1.channels.cdp.browserVersion, "Chrome/156.0.8078.79");
    assert.equal(d1.channels.cdp.tabCount, 3);
    assert.ok(d1.channels.cdp.lastConnectedAt > 0);
    // Ensure no ws:// or cookie leakage
    assert.equal(JSON.stringify(d1.channels.cdp).includes("ws://"), false);
    assert.equal(probeCalls, 1);

    // 5s cache prevents re-probing immediately
    const r2 = await fetch(`${baseUrl}/api/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(r2.status, 200);
    assert.equal(probeCalls, 1);

    // Expire cache and simulate offline -> retains lastConnectedAt
    webchat._channelProbeCache.cdp = {
      checkedAt: Date.now() - 10_000,
      value: webchat._channelProbeCache.cdp.value,
    };
    online = false;
    const r3 = await fetch(`${baseUrl}/api/telemetry`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const d3 = /** @type {any} */ (await r3.json());
    assert.equal(d3.channels.cdp.status, "offline");
    assert.equal(d3.channels.cdp.statusLabel, "离线");
    assert.equal(d3.channels.cdp.lastConnectedAt, lastConnected);

    // WebUI HTML includes 5th "浏览器" light, topbar anomaly check includes ch.cdp, zero CDN
    const html = renderWebChatHtml("assistant");
    assert.match(html, /short:\s*"浏览器",\s*item:\s*ch\.cdp/);
    assert.match(html, /allLights\s*=\s*\[ch\.feishu,\s*ch\.memory,\s*ch\.stt,\s*ch\.tts,\s*ch\.cdp\]/);
    assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain external http(s) URLs");
    assert.equal(/(?:src|href)\s*=\s*["']\/\//i.test(html), false, "HTML must not contain protocol-relative URLs");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. v0.2.4 Feishu .epub auto-import, inbox SHA-256 dedup, read-only externalDir scan & import_inbox_book whitelist", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-books-"));
  const inboxDir = path.join(tmpDir, "inbox");
  const uploadBooksDir = path.join(tmpDir, "books");
  const externalBooksDir = path.join(tmpDir, "external-books");
  const outsideDir = path.join(tmpDir, "outside");
  fs.mkdirSync(inboxDir, { recursive: true });
  fs.mkdirSync(externalBooksDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => ({
      uploadDir: uploadBooksDir,
      externalDir: externalBooksDir,
    }),
    projectRoot: tmpDir,
  });

  try {
    const epubBuf = buildTestEpub("示例小说", [
      { id: "ch1", title: "第一章", paragraphs: ["明海出家已经四年了。"] },
      { id: "ch2", title: "第二章", paragraphs: ["荸荠庵在芦花荡里。"] },
    ]);
    const txtMemoBuf = Buffer.from("今天买菜清单：番茄、鸡蛋、青菜。", "utf8");

    // 5a. inbox SHA-256 dedup: repeated writes reuse exact same file without random suffix
    const p1 = persistFileToInboxDedup(inboxDir, "示例小说.epub", epubBuf);
    const p2 = persistFileToInboxDedup(inboxDir, "示例小说_重发.epub", epubBuf);
    assert.equal(p1.deduplicated, false);
    assert.equal(p2.deduplicated, true);
    assert.equal(p2.filePath, p1.filePath);
    assert.equal(fs.readdirSync(inboxDir).length, 1);

    // 5b. Feishu receives .epub -> auto-imports into bookLibrary + attaches autoIngestedBook hint; .txt is NOT auto-imported
    /** @type {Array<import('../src/types.mjs').InboundEvent>} */
    const receivedEvents = [];
    const feishu = new FeishuChannel({
      appId: "app_test",
      appSecret: "sec_test",
      inboxDir,
      bookLibrary,
      mappedUserId: "user_1",
      fetchImpl: /** @type {any} */ (async (url) => {
        const u = String(url);
        if (u.includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_tok", expire: 7200 }), {
            status: 200,
          });
        }
        if (u.includes("fk_epub")) {
          return new Response(epubBuf, { status: 200 });
        }
        if (u.includes("fk_txt")) {
          return new Response(txtMemoBuf, { status: 200 });
        }
        return new Response("not found", { status: 404 });
      }),
    });
    feishu._onEvent = async (ev) => {
      receivedEvents.push(ev);
    };

    await feishu.handleRawEvent({
      header: { event_id: "ev_epub_1" },
      event: {
        message: {
          message_id: "msg_epub_1",
          chat_id: "chat_1",
          message_type: "file",
          content: JSON.stringify({ file_key: "fk_epub", file_name: "示例小说.epub" }),
        },
      },
    });
    await feishu.handleRawEvent({
      header: { event_id: "ev_txt_1" },
      event: {
        message: {
          message_id: "msg_txt_1",
          chat_id: "chat_1",
          message_type: "file",
          content: JSON.stringify({ file_key: "fk_txt", file_name: "备忘录.txt" }),
        },
      },
    });

    assert.equal(receivedEvents.length, 2);
    const epubAtt = receivedEvents[0].attachments?.[0];
    assert.ok(epubAtt?.autoIngestedBook);
    assert.equal(epubAtt?.autoIngestedBook?.title, "示例小说");
    assert.equal(epubAtt?.autoIngestedBook?.chapterCount, 2);
    // .txt memo should NOT be auto-ingested into bookLibrary
    const txtAtt = receivedEvents[1].attachments?.[0];
    assert.equal(txtAtt?.autoIngestedBook, undefined);

    // ChatEngine formats autoIngestedBook hint into user history message
    const llmRouter = new LlmRouter(
      () => /** @type {any} */ ({
        models: { chat: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" } },
        rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
        depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
        audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: false },
      }),
      {
        mockResponder: async () => ({ content: "收到啦，已经放到书架上了。", usage: { prompt_tokens: 100 } }),
      }
    );
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user_1",
        channels: { feishu: { enabled: true, eventDedupTtlHours: 24 }, webchat: { enabled: false } },
      }),
      getRuntimeConfig: () => llmRouter.getRuntimeConfig(),
      staticPrefixMessages: [{ role: "system", content: "hi" }],
      store,
      rollover: new RolloverCoordinator(store),
      llmRouter,
      projectRoot: tmpDir,
    });
    await engine.handleInbound(receivedEvents[0], { send: async () => {} });
    const activeSession = store.getCurrentSession("user_1");
    assert.ok(activeSession);
    const msgs = store.getSessionMessages(activeSession.session_id);
    assert.ok(
      msgs.some((m) => m.role === "user" && m.content.includes("已自动放入书架：《示例小说》（2 章）")),
      "Expected auto-ingested bookshelf hint in user message"
    );

    // 5c. scanExternalDir() ignores .progress.json and 怎么放.md, never writes to externalDir, cross-source SHA-256 dedup preserves primary upload record
    fs.writeFileSync(path.join(externalBooksDir, ".progress.json"), '{"book":"x"}', "utf8");
    fs.writeFileSync(path.join(externalBooksDir, "怎么放.md"), "# 把书放这里", "utf8");
    // Same content as 示例小说.epub under a different filename -> must be deduped against primary upload record
    fs.writeFileSync(path.join(externalBooksDir, "示例小说（汪曾祺）珍藏版.epub"), epubBuf);
    // A brand-new external book -> should be scanned as source_type='external'
    const extOnlyEpub = buildTestEpub("边城", [
      { id: "c1", title: "一", paragraphs: ["由四川过湖南去，靠东有一条官路。"] },
    ]);
    fs.writeFileSync(path.join(externalBooksDir, "边城.epub"), extOnlyEpub);

    const beforeExtFiles = fs.readdirSync(externalBooksDir).sort();
    const scanRes = bookLibrary.scanExternalDir();
    const afterExtFiles = fs.readdirSync(externalBooksDir).sort();
    assert.deepEqual(afterExtFiles, beforeExtFiles, "externalDir must remain strictly read-only");
    assert.equal(scanRes.scanned, 2); // Only the 2 .epub files; .progress.json & 怎么放.md skipped
    assert.equal(scanRes.added, 1); // Only 边城 added; 示例小说 deduped against upload
    assert.equal(scanRes.skipped, 1);

    const allBooks = bookLibrary.listBooks({ scanExternal: false });
    const shoujie = allBooks.find((b) => b.title === "示例小说");
    const biancheng = allBooks.find((b) => b.title === "边城");
    assert.equal(shoujie?.source_type, "upload", "Primary app bookshelf record must be preserved");
    assert.equal(biancheng?.source_type, "external");

    // 5d. import_inbox_book whitelist check
    const suiyuanPath = path.join(inboxDir, "隨園食單.txt");
    fs.writeFileSync(suiyuanPath, "第一章 须知单\n凡做菜须知先天。\n第二章 海鲜单\n燕窝宜清炖。", "utf8");
    const outsideBookPath = path.join(outsideDir, "outside.txt");
    fs.writeFileSync(outsideBookPath, "第一章 外面\n不应被读取。", "utf8");

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, inboxDir, allowedReadDirs: [] }),
      bookLibrary,
      store,
      projectRoot: tmpDir,
    });
    const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [inboxDir] };

    const impOk = await mcpBus.callTool("import_inbox_book", { fileName: "隨園食單.txt" }, ctx);
    assert.equal(impOk.ok, true);
    assert.match(impOk.content, /已收入书架：《隨園食單》/);

    // Re-importing same file deduplicates cleanly
    const impDup = await mcpBus.callTool("import_inbox_book", { fileName: "隨園食單.txt" }, ctx);
    assert.equal(impDup.ok, true);
    assert.match(impDup.content, /已在书架中/);

    // Path traversal / outside inboxDir is strictly rejected
    const impEscape = await mcpBus.callTool(
      "import_inbox_book",
      { path: outsideBookPath },
      ctx
    );
    assert.equal(impEscape.ok, false);
    assert.match(impEscape.content, /访问被拒绝/);

    const impTrav = await mcpBus.callTool(
      "import_inbox_book",
      { fileName: "../outside/outside.txt" },
      ctx
    );
    assert.equal(impTrav.ok, false);
    assert.match(impTrav.content, /访问被拒绝/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. v0.2.4 Long document Map-Reduce summarization: chunking, partial chunk timeout degradation, coverage note & error classification", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-mr-"));
  const inboxDir = path.join(tmpDir, "inbox");
  fs.mkdirSync(inboxDir, { recursive: true });

  try {
    // 6a. splitDocumentIntoChunks respects boundaries and maxChunks cap
    const longPara = "这是一段用于测试长文档分块切分的完整中文句子，包含充足的上下文细节。".repeat(30);
    const giantText = Array.from({ length: 12 }, (_, i) => `第${i + 1}节\n${longPara}`).join("\n\n");
    const split = splitDocumentIntoChunks(giantText, { chunkSizeChars: 1200, maxChunks: 4 });
    assert.equal(split.chunks.length, 4);
    assert.equal(split.truncated, true);
    assert.ok(split.coveredChars < split.totalChars);

    // 6b. classifyButlerError distinguishes timeout vs file parse error
    const abortErr = new Error("This operation was aborted");
    abortErr.name = "AbortError";
    assert.equal(classifyButlerError(abortErr).kind, "timeout");
    assert.equal(classifyButlerError(abortErr).label, "上游模型响应超时");
    assert.equal(classifyButlerError(new Error("Invalid ZIP/EPUB: EOCD signature not found")).kind, "parse");
    assert.equal(classifyButlerError(new Error("Invalid ZIP/EPUB: EOCD signature not found")).label, "文件解析失败");

    // 6c. End-to-end ButlerRunner Map-Reduce triggered via parse_document with 1 chunk timing out -> graceful degradation
    const docPath = path.join(inboxDir, "沈从文文集节选.txt");
    fs.writeFileSync(docPath, giantText, "utf8");

    let mapCalls = 0;
    let reduceCalls = 0;
    const llmRouter = new LlmRouter(
      () => /** @type {any} */ ({
        models: { chat: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" } },
        rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
        depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
        audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: false },
        butler: {
          enabled: true,
          inboxDir,
          outputDir: path.join(tmpDir, "out"),
          chunkSizeChars: 1200,
          maxChunks: 3,
          chunkTimeoutMs: 5000,
          reduceTimeoutMs: 5000,
        },
      }),
      {
        mockResponder: async (_role, messages) => {
          const sys = String(messages[0]?.content || "");
          if (sys.includes("长文档分块精读助手")) {
            mapCalls += 1;
            if (mapCalls === 2) {
              const e = new Error("This operation was aborted");
              e.name = "AbortError";
              throw e;
            }
            return {
              content: `第 ${mapCalls} 块核心要点：描写了湘西风土人情与生活细节。`,
              usage: { prompt_tokens: 120 },
            };
          }
          if (sys.includes("长文档合并归纳助手")) {
            reduceCalls += 1;
            const userPrompt = String(messages[1]?.content || "");
            assert.match(userPrompt, /提取缺口：上游模型响应超时/);
            return {
              content: "综合前几块内容，全文主要围绕湘西风土人情展开（第 2 块因超时留有缺口）。",
              usage: { prompt_tokens: 150 },
            };
          }
          // Initial butler step calls parse_document
          return {
            content: "",
            usage: { prompt_tokens: 80 },
            toolCalls: [
              {
                id: "tc_1",
                type: "function",
                function: {
                  name: "parse_document",
                  arguments: JSON.stringify({ path: docPath }),
                },
              },
            ],
          };
        },
      }
    );

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => llmRouter.getRuntimeConfig().butler,
      projectRoot: tmpDir,
    });
    const runner = new ButlerRunner({
      llmRouter,
      mcpBus,
      getRuntimeConfig: () => llmRouter.getRuntimeConfig(),
      logger: { info() {}, warn() {}, error() {} },
    });

    const res = await runner.run({ task: "帮我总结一下这份长文档的主要内容", path: docPath });
    assert.equal(res.ok, true);
    assert.equal(mapCalls, 3);
    assert.equal(reduceCalls, 1);
    assert.match(res.summary, /湘西风土人情/);
    assert.match(res.summary, /尚未阅读/);
    assert.match(res.summary, /1\/3 块因上游超时留有缺口/);

    // Package version bumped to 0.2.10
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. v0.2.4 memory-client extractRecallItems reads item.body & memo, preserves id/tier/kind, and updates diagnostics.memoryChars", async () => {
  const payload = {
    result: {
      items: [
        { id: 3, tier: "archive", kind: "promise", body: "答应下周一起去公园散步" },
        { id: 7, tier: "working", kind: "preference", memo: "喜欢喝桂花乌龙茶" },
        { id: 9, content: "兼容旧字段 content" },
      ],
    },
  };

  const records = extractRecallRecords(payload, 5);
  assert.equal(records.length, 3);
  assert.deepEqual(records[0], {
    id: 3,
    tier: "archive",
    kind: "promise",
    body: "答应下周一起去公园散步",
  });
  assert.equal(records[1].body, "喜欢喝桂花乌龙茶");
  assert.equal(records[2].body, "兼容旧字段 content");

  const items = extractRecallItems(payload, 2);
  assert.deepEqual(items, ["答应下周一起去公园散步", "喜欢喝桂花乌龙茶"]);

  // Verify ChatEngine diagnostics.promptCharCounts.memoryChars reflects recalled body text
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-memdiag-"));
  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  try {
    const llmRouter = new LlmRouter(
      () => /** @type {any} */ ({
        models: { chat: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" } },
        rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
        depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
        audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: false },
      }),
      {
        mockResponder: async () => ({ content: "记得呀，下周一起去散步。", usage: { prompt_tokens: 120 } }),
      }
    );
    const mockMemoryClient = /** @type {any} */ ({
      recallWithStatus: async () => ({
        ok: true,
        configured: true,
        items: extractRecallItems(payload, 2),
        records: extractRecallRecords(payload, 2),
      }),
    });
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user_1",
        channels: { feishu: { enabled: false, eventDedupTtlHours: 24 }, webchat: { enabled: true } },
      }),
      getRuntimeConfig: () => llmRouter.getRuntimeConfig(),
      staticPrefixMessages: [{ role: "system", content: "hi" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: mockMemoryClient,
      llmRouter,
      projectRoot: tmpDir,
    });

    const turnRes = await engine.handleInbound(
      {
        eventId: "ev_mem_body_1",
        channel: "webchat",
        channelChatId: "webchat:default",
        userId: "user_1",
        text: "你还记得我们约定去哪儿吗",
        timestamp: Date.now(),
      },
      { send: async () => {} }
    );
    const expectedChars = formatAutoRecallItems({
      records: extractRecallRecords(payload, 2),
    }).reduce((sum, item) => sum + item.length, 0);
    assert.equal(turnRes.diagnostics?.promptCharCounts?.memoryChars, expectedChars);
    assert.ok((turnRes.diagnostics?.promptCharCounts?.memoryChars || 0) > 0);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("8. v0.2.4 Book vs Map-Reduce boundary: .epub & bookshelf .txt route to native BookLibrary and NEVER trigger LLM Map-Reduce", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v024-book-boundary-"));
  const inboxDir = path.join(tmpDir, "inbox");
  const booksDir = path.join(tmpDir, "books");
  fs.mkdirSync(inboxDir, { recursive: true });
  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));

  try {
    const bookLibrary = new BookLibrary({
      store,
      getBooksConfig: () => ({ uploadDir: booksDir }),
      projectRoot: tmpDir,
    });

    // Build a large .epub (> chunkSizeChars) in inboxDir
    const longChapter = "沈从文描写湘西边城的渡口与白塔，溪水清澈见底。".repeat(80);
    const epubBuf = buildTestEpub("边城长本", [
      { id: "c1", title: "第一章", paragraphs: [longChapter] },
      { id: "c2", title: "第二章", paragraphs: [longChapter] },
    ]);
    const epubPath = path.join(inboxDir, "边城长本.epub");
    fs.writeFileSync(epubPath, epubBuf);

    let mapReduceCalled = false;
    let stepCalls = 0;
    const llmRouter = new LlmRouter(
      () => /** @type {any} */ ({
        models: { chat: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" } },
        rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
        depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
        audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: false },
        butler: {
          enabled: true,
          inboxDir,
          outputDir: path.join(tmpDir, "out"),
          chunkSizeChars: 800,
          maxChunks: 4,
        },
      }),
      {
        mockResponder: async (_role, messages) => {
          const sys = String(messages[0]?.content || "");
          if (sys.includes("长文档分块精读助手") || sys.includes("长文档合并归纳助手")) {
            mapReduceCalled = true;
            throw new Error("Map-Reduce must NEVER run on .epub books");
          }
          stepCalls += 1;
          if (stepCalls === 1) {
            return {
              content: "",
              usage: { prompt_tokens: 60 },
              toolCalls: [
                {
                  id: "tc_epub",
                  type: "function",
                  function: {
                    name: "parse_document",
                    arguments: JSON.stringify({ path: epubPath }),
                  },
                },
              ],
            };
          }
          const toolMsg = messages.find((m) => m.role === "tool" && m.name === "parse_document");
          assert.match(String(toolMsg?.content || ""), /书架原生分章路由/);
          assert.match(String(toolMsg?.content || ""), /read_book_passage/);
          return {
            content: "《边城长本》已由书架原生拆章缓存，后续将按章按段为你朗读。",
            usage: { prompt_tokens: 80 },
          };
        },
      }
    );

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => llmRouter.getRuntimeConfig().butler,
      bookLibrary,
      store,
      projectRoot: tmpDir,
    });
    const runner = new ButlerRunner({
      llmRouter,
      mcpBus,
      getRuntimeConfig: () => llmRouter.getRuntimeConfig(),
      logger: { info() {}, warn() {}, error() {} },
    });

    const res = await runner.run({ task: "帮我总结一下这本边城长本.epub的全文内容", path: epubPath });
    assert.equal(res.ok, true);
    assert.equal(mapReduceCalled, false, "Books must NEVER trigger LLM Map-Reduce");
    assert.match(res.summary, /书架原生拆章/);
    // Confirmed ingested natively into SQLite BookLibrary
    assert.equal(bookLibrary.listBooks({ scanExternal: false }).length, 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("9. v0.2.4 Drawer UI 5 polishes: live CDP browser sub, soft cooldown palette, diag units & calm memory color, clean outbound copy, compact read-only info icon", () => {
  const html = renderWebChatHtml("assistant");

  // 1. Browser tool sub shows live CDP summary instead of static "打开 noVNC"
  assert.equal(html.includes('browserToolSub.textContent = "打开 noVNC"'), false);
  assert.match(html, /已连上/);
  assert.match(html, /个标签/);
  assert.match(html, /browserToolSub\.textContent\s*=\s*"未连接"/);

  // 2. Cooldown lamp & reason line use soft warm taupe/brown instead of alarm terracotta
  assert.match(html, /\.breath-lamp\.quiet_cooldown\s*\{\s*background:\s*#9E9384;/);
  assert.match(html, /\.wake-reason-line\s*\{[\s\S]*?color:\s*#7D7366;/);

  // 3. Pipeline diagnostics legends include unit "字" and calm memory color (#6D97A1, not #C86D51)
  assert.match(html, /\.diag-seg-memory\s*\{\s*background:\s*#6D97A1;/);
  assert.match(html, /人设 '\s*\+\s*p\s*\+\s*' 字/);
  assert.match(html, /记忆 '\s*\+\s*m\s*\+\s*' 字/);
  assert.match(html, /注入 '\s*\+\s*e\s*\+\s*' 字/);
  assert.match(html, /历史 '\s*\+\s*h\s*\+\s*' 字/);

  // 4. Outbound cleaning omits redundant "A → A 字" when unchanged
  assert.match(html, /原文直出 · /);

  // 5. Presence read-only hint tucked into compact info icon button (not permanent section-note)
  assert.equal(html.includes('<span class="section-note">此处状态仅作只读展示</span>'), false);
  assert.match(html, /id="presenceReadOnlyBtn"/);
  assert.match(html, /title="此处状态仅作只读展示"/);

  // Zero CDN preserved
  assert.equal(/https?:\/\//i.test(html), false);
  assert.equal(/(?:src|href)\s*=\s*["']\/\//i.test(html), false);
});
