// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import {
  WebChatChannel,
  WEBCHAT_SESSION_COOKIE,
  WEBCHAT_SESSION_MAX_AGE_SEC,
  isWildcardBindHost,
} from "../src/channels/webchat.mjs";
import {
  hashDeviceToken,
  issueDeviceToken,
  listDeviceTokens,
  revokeDeviceToken,
  verifyDeviceToken,
} from "../src/channels/webchat-devices.mjs";
import { runDoctor } from "../tools/doctor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

// ==================== 1. 设备令牌签发 / 仅 SHA-256 哈希落盘 / 校验 / 吊销 & CLI ====================

test("1. Device token lifecycle: issue, SHA-256 hash-only storage, verify, immediate revoke, and CLI", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v021-dev-"));
  const devFile = path.join(tmpDir, "webchat-devices.json");
  try {
    // 1a. Issue token via module
    const issued = issueDeviceToken(devFile, "MacBook-Air");
    assert.ok(issued.token.startsWith("xc_dev_"));
    assert.ok(issued.token.length >= 64);
    assert.equal(issued.device.name, "MacBook-Air");
    assert.equal(issued.device.status, "active");

    // 1b. File on disk NEVER contains plaintext token, ONLY SHA-256 hash
    const rawOnDisk = fs.readFileSync(devFile, "utf8");
    assert.equal(rawOnDisk.includes(issued.token), false, "Plaintext device token must never be stored on disk");
    assert.equal(rawOnDisk.includes(hashDeviceToken(issued.token)), true, "SHA-256 hash must be stored on disk");

    // 1c. Verify active token succeeds and updates lastUsedAt
    const checkOk = verifyDeviceToken(devFile, issued.token);
    assert.equal(checkOk.valid, true);
    assert.equal(checkOk.device?.id, issued.device.id);
    assert.ok(checkOk.device?.lastUsedAt);

    // 1d. Wrong token fails
    assert.equal(verifyDeviceToken(devFile, "xc_dev_wrong_token_000000000000").valid, false);

    // 1e. List masks hash/token
    const listed = listDeviceTokens(devFile);
    assert.equal(listed.length, 1);
    assert.equal("tokenHash" in listed[0], false);
    assert.equal(listed[0].name, "MacBook-Air");

    // 1f. Revoke immediately invalidates token
    const revoked = revokeDeviceToken(devFile, issued.device.id);
    assert.equal(revoked.ok, true);
    assert.equal(revoked.revokedCount, 1);
    assert.equal(verifyDeviceToken(devFile, issued.token).valid, false);

    // 1g. CLI --issue / --list / --revoke end-to-end
    const cliPath = path.join(PROJECT_ROOT, "tools", "webchat-devices.mjs");
    const issueCli = spawnSync(
      process.execPath,
      [cliPath, "--file", devFile, "--issue", "iPhone-16", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(issueCli.status, 0, issueCli.stderr);
    const cliIssued = JSON.parse(issueCli.stdout);
    assert.equal(cliIssued.ok, true);
    assert.ok(cliIssued.token.startsWith("xc_dev_"));
    assert.equal(cliIssued.device.name, "iPhone-16");

    const listCli = spawnSync(
      process.execPath,
      [cliPath, "--file", devFile, "--list", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(listCli.status, 0, listCli.stderr);
    const cliListed = JSON.parse(listCli.stdout);
    assert.equal(cliListed.count, 2);
    assert.equal(listCli.stdout.includes(cliIssued.token), false, "--list must never print plaintext token");

    const revokeCli = spawnSync(
      process.execPath,
      [cliPath, "--file", devFile, "--revoke", "iPhone-16", "--json"],
      { encoding: "utf8" }
    );
    assert.equal(revokeCli.status, 0, revokeCli.stderr);
    const cliRevoked = JSON.parse(revokeCli.stdout);
    assert.equal(cliRevoked.ok, true);
    assert.equal(cliRevoked.revokedCount, 1);
    assert.equal(verifyDeviceToken(devFile, cliIssued.token).valid, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 2. Cookie 持久化登录 / 登出 / 吊销即时失效 ====================

test("2. Cookie login (90d HttpOnly SameSite=Lax, Secure only on HTTPS), device auth, instant revoke, and logout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v021-cookie-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const devFile = path.join(tmpDir, "webchat-devices.json");
  const store = new SessionStore(":memory:");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    deviceTokensFile: devFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const { token: devToken, device } = issueDeviceToken(devFile, "iPad-Pro");

    // 2a. Login with device token over HTTP -> sets 90d HttpOnly SameSite=Lax without Secure
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: devToken }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = /** @type {any} */ (await loginRes.json());
    assert.equal(loginBody.ok, true);
    assert.equal(loginBody.authType, "device");
    assert.equal(loginBody.device.id, device.id);

    const setCookie = loginRes.headers.get("set-cookie") || "";
    assert.ok(setCookie.includes(`${WEBCHAT_SESSION_COOKIE}=`));
    assert.ok(setCookie.includes("HttpOnly"));
    assert.ok(setCookie.includes("SameSite=Lax"));
    assert.ok(setCookie.includes(`Max-Age=${WEBCHAT_SESSION_MAX_AGE_SEC}`));
    assert.equal(setCookie.includes("Secure"), false, "LAN HTTP cookie must not set Secure");

    // 2b. Login with X-Forwarded-Proto: https -> includes Secure
    const httpsLoginRes = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-Proto": "https",
      },
      body: JSON.stringify({ token: webchat.token }),
    });
    assert.equal(httpsLoginRes.status, 200);
    assert.ok((httpsLoginRes.headers.get("set-cookie") || "").includes("Secure"));

    // 2c. Extract cookie pair and access authenticated endpoints without Bearer header
    const cookiePair = setCookie.split(";")[0];
    const meRes = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(meRes.status, 200);
    const meData = /** @type {any} */ (await meRes.json());
    assert.equal(meData.authType, "device");
    assert.equal(meData.device.name, "iPad-Pro");

    const histRes = await fetch(`${base}/api/history`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(histRes.status, 200);

    // 2d. Revoke device token -> existing Cookie immediately becomes 401 without restart!
    revokeDeviceToken(devFile, device.id);
    const afterRevokeRes = await fetch(`${base}/api/auth/me`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(afterRevokeRes.status, 401);

    // 2e. Master Bearer token still works cleanly
    const masterRes = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(masterRes.status, 200);
    const masterData = /** @type {any} */ (await masterRes.json());
    assert.equal(masterData.authType, "master");

    // 2f. POST /api/auth/logout clears session cookie
    const logoutRes = await fetch(`${base}/api/auth/logout`, { method: "POST" });
    assert.equal(logoutRes.status, 200);
    const clearCookie = logoutRes.headers.get("set-cookie") || "";
    assert.ok(clearCookie.includes(`${WEBCHAT_SESSION_COOKIE}=`));
    assert.ok(clearCookie.includes("Max-Age=0"));
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 3. Origin 同源拦截 & 无 Origin Bearer curl 放行 ====================

test("3. State-changing POST enforces Origin/Host same-origin check while allowing no-Origin Bearer curl", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v021-origin-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 3a. Cross-origin POST blocked with 403 even with valid Bearer token
    const evilOriginRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        Origin: "http://evil.attacker.local",
      },
    });
    assert.equal(evilOriginRes.status, 403);

    // 3b. Sec-Fetch-Site: cross-site blocked with 403
    const crossSiteRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Sec-Fetch-Site": "cross-site",
      },
    });
    assert.equal(crossSiteRes.status, 403);

    // 3c. Same-origin POST succeeds
    const sameOriginRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        Origin: base,
      },
    });
    assert.equal(sameOriginRes.status, 200);

    // 3d. Non-browser curl-style POST (no Origin header) with Bearer succeeds
    const curlRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
      },
    });
    assert.equal(curlRes.status, 200);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 4. 0.0.0.0 / :: 通配监听警告（WebChat & doctor.mjs） ====================

test("4. Wildcard bind host (0.0.0.0 / ::) triggers prominent warning in doctor.mjs and helper check", async () => {
  assert.equal(isWildcardBindHost("0.0.0.0"), true);
  assert.equal(isWildcardBindHost("::"), true);
  assert.equal(isWildcardBindHost("[::]"), true);
  assert.equal(isWildcardBindHost("127.0.0.1"), false);
  assert.equal(isWildcardBindHost("192.0.2.10"), false);

  const reportWild = await runDoctor({
    projectRoot: PROJECT_ROOT,
    env: { ...process.env, WEBCHAT_HOST: "0.0.0.0" },
    probeNetFn: async () => ({ reachable: false, error: "mock" }),
    probeHttpFn: async () => ({ reachable: false, error: "mock" }),
  });
  const wildCheck = reportWild.checks.find((c) => c.id === "security.webchat_bind_host");
  assert.ok(wildCheck);
  assert.equal(wildCheck.status, "WARN");
  assert.match(wildCheck.message, /VPN|virtual NIC/i);

  const reportLan = await runDoctor({
    projectRoot: PROJECT_ROOT,
    env: { ...process.env, WEBCHAT_HOST: "192.0.2.10" },
    probeNetFn: async () => ({ reachable: false, error: "mock" }),
    probeHttpFn: async () => ({ reachable: false, error: "mock" }),
  });
  const lanCheck = reportLan.checks.find((c) => c.id === "security.webchat_bind_host");
  assert.ok(lanCheck);
  assert.equal(lanCheck.status, "PASS");
});

// ==================== 5. v0.2.1 信纸风静态页面契约 ====================

test("5. v0.2.1 Letter-Paper WebUI has zero external CDN/protocol-relative refs, exact palette, collapsed drawer, clean empty state, and short placeholder", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v021-ui-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const html = await (await fetch(`${webchat.getBaseUrl()}/`)).text();

    // 5a. Zero external CDN or protocol-relative URLs
    assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain http(s):// URLs");
    assert.equal(/(?:src|href)\s*=\s*["']\/\//i.test(html), false, "HTML must not contain protocol-relative // URLs");
    assert.equal(/url\(\s*["']?\/\//i.test(html), false, "CSS must not contain protocol-relative // URLs");

    // 5b. Key palette tokens & selective frosted glass
    for (const hex of ["#FCFBF8", "#1E1D1B", "#5C7A67", "#C86D51"]) {
      assert.ok(html.includes(hex), `Missing palette token: ${hex}`);
    }
    assert.ok(html.includes("backdrop-filter: blur("), "Expected selective frosted glass blur");

    // 5c. Slim topbar without engineering prefix, concise placeholder, default-collapsed drawer & empty diagnostics state
    assert.equal(html.includes("xiangchu-agent · assistant"), false, "Topbar must not display xiangchu-agent · assistant");
    assert.ok(html.includes('placeholder="发消息…"'), "Composer placeholder must be 发消息…");
    assert.ok(html.includes('id="consolePane" class="console-pane collapsed"'), "Right drawer must default to collapsed");
    assert.ok(html.includes('id="toggleConsoleBtn"'), "Drawer toggle button hook must exist");
    assert.ok(html.includes("发出新消息后，这里会显示本轮回执。"), "Empty diagnostics state copy must exist");
    assert.equal(html.includes("人设：--"), false, "Empty diagnostics state must not show raw -- dashes");
    assert.ok(html.includes("/api/auth/login"), "UI must wire Cookie login endpoint");
    assert.ok(html.includes("/api/auth/logout"), "UI must wire logout endpoint");

    // 5d. Zero smooth-scroll sweep, instant first-screen bottom snap, EventSource sync, smart jump pill & read-only copy
    assert.equal(/scroll-behavior\s*:\s*smooth/i.test(html), false, "chatList must NOT use scroll-behavior: smooth");
    assert.equal(/behavior\s*:\s*["']smooth["']/i.test(html), false, "JS must NOT use smooth scroll on history load");
    assert.ok(html.includes('new EventSource("/api/events")'), "UI must connect EventSource('/api/events')");
    assert.ok(html.includes("visibilitychange"), "UI must catch up missed messages on visibilitychange");
    assert.ok(html.includes("renderedMessageIds"), "UI must deduplicate realtime messages by ID");
    assert.ok(html.includes('id="newMsgJumpBtn"'), "Smart follow jump button must exist");
    assert.ok(html.includes("有新消息 ↓"), "Smart follow jump button label must be 有新消息 ↓");
    assert.ok(html.includes("此处状态仅作只读展示"), "Drawer presence label must clarify read-only display");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 6. GET /api/events 跨通道 SSE 实时同步、鉴权、心跳与断开清理 ====================

test("6. GET /api/events enforces auth (rejects 401 & query token), streams cross-channel messages/diagnostics/keepalive, and cleans up on disconnect", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v021-sse-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");

  /** @type {Set<(d: Record<string, any>) => void>} */
  const diagListeners = new Set();
  const mockChatEngine = /** @type {any} */ ({
    onDiagnostics(fn) {
      diagListeners.add(fn);
      return () => diagListeners.delete(fn);
    },
    getRecentDiagnostics() {
      return [];
    },
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: mockChatEngine,
    sseKeepaliveMs: 120,
    projectRoot: PROJECT_ROOT,
    logger: SILENT_LOGGER,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 6a. Unauthenticated and URL query ?token=... must both be rejected with 401
    assert.equal((await fetch(`${base}/api/events`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/events?token=${encodeURIComponent(webchat.token)}`)).status,
      401,
      "URL query token must NEVER be accepted"
    );

    // 6b. Obtain HttpOnly session Cookie via /api/auth/login and connect SSE with Cookie
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: webchat.token }),
    });
    assert.equal(loginRes.status, 200);
    const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";")[0];

    const ac = new AbortController();
    const sseRes = await fetch(`${base}/api/events`, {
      headers: { Cookie: cookiePair },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /text\/event-stream/);
    assert.ok(sseRes.body);

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    /** @type {Promise<ReadableStreamReadResult<Uint8Array>> | null} */
    let pendingRead = null;

    const readUntil = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(collected)) return;
        if (!pendingRead) pendingRead = reader.read();
        const chunk = await Promise.race([
          pendingRead,
          new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 50)),
        ]);
        if (/** @type {any} */ (chunk).timeout) continue;
        pendingRead = null;
        if (/** @type {any} */ (chunk).done) break;
        collected += decoder.decode(/** @type {any} */ (chunk).value, { stream: true });
      }
      assert.ok(predicate(collected), `SSE stream did not satisfy predicate. Collected:\n${collected}`);
    };

    // Wait for initial connected event & verify active client count
    await readUntil((txt) => txt.includes('"type":"connected"'));
    assert.equal(webchat._eventClients.size, 1);

    // 6c. Simulate Feishu cross-channel inbound + outbound messages, diagnostics, wake update, and keepalive
    const sess = store.createSession("user1");
    const msgId1 = store.appendMessage(sess.session_id, "user", "飞书发来的消息", Date.now(), {
      eventId: "feishu_ev_01",
    });
    const msgId2 = store.appendMessage(sess.session_id, "assistant", "飞书这边的回复", Date.now() + 1, {
      eventId: "feishu_ev_01",
    });
    for (const fn of diagListeners) {
      fn({ eventId: "feishu_ev_01", sessionId: sess.session_id, sticker: { requested: null } });
    }
    store.upsertWakeState({ user_id: "user1", activity: "在阳台看云" });

    await readUntil(
      (txt) =>
        txt.includes("飞书发来的消息") &&
        txt.includes("飞书这边的回复") &&
        txt.includes('"type":"diagnostics"') &&
        txt.includes('"type":"telemetry_updated"') &&
        txt.includes(": keepalive")
    );

    // 6d. Incremental /api/history?afterId=... returns only messages after msgId1
    const incRes = await fetch(`${base}/api/history?afterId=${msgId1}&sessionId=${sess.session_id}`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(incRes.status, 200);
    const incData = /** @type {any} */ (await incRes.json());
    assert.equal(incData.incremental, true);
    assert.equal(incData.messages.length, 1);
    assert.equal(incData.messages[0].id, msgId2);

    // 6e. Abort client -> server cleans up _eventClients promptly
    ac.abort();
    const cleanupDeadline = Date.now() + 1500;
    while (webchat._eventClients.size > 0 && Date.now() < cleanupDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(webchat._eventClients.size, 0, "Disconnected SSE client must be cleaned up");
  } finally {
    await webchat.stop();
    assert.equal(diagListeners.size, 0, "stop() must unsubscribe diagnostics listeners");
    assert.equal(store._changeListeners.size, 0, "stop() must unsubscribe store change listeners");
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
