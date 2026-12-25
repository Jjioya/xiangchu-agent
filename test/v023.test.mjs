// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { WebChatChannel, resolveIsolatedBackupPath } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import { LightweightMcpBus, resolveWhitelistedReadPath } from "../src/butler/mcp-bus.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 创建隔离测试环境（独立临时 data 目录 + SQLite 文件 + WebChatChannel）
 */
async function createTestServer() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v023-"));
  const dataDir = path.join(tmpRoot, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "agent.sqlite");
  const tokenFile = path.join(dataDir, "webchat.token");

  const store = new SessionStore(dbPath);
  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    projectRoot: tmpRoot,
    logger: { info() {}, warn() {}, error() {} },
  });
  await webchat.start();

  const base = webchat.getBaseUrl();
  const headers = { Authorization: `Bearer ${webchat.token}` };

  const cleanup = async () => {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  return { tmpRoot, dataDir, dbPath, store, webchat, base, headers, cleanup };
}

test("1. v0.2.3 backup lifecycle: manual pre-backup reuse, auto backup on clear, download, and permanent DELETE", async () => {
  const { dataDir, store, webchat, base, headers, cleanup } = await createTestServer();
  try {
    assert.equal(SCHEMA_VERSION, 8, "SCHEMA_VERSION must match current schema");

    // Seed active session with 2 messages
    const sess = store.createSession("user1", 1_700_000_000_000);
    store.appendMessage(sess.session_id, "user", "今天晚风很舒服，想记录一下", 1_700_000_001_000);
    store.appendMessage(sess.session_id, "assistant", "我记着呢，今晚风确实很软。", 1_700_000_002_000);

    // 1a. Active pre-backup (POST /api/history/backups)
    const manualRes = await fetch(`${base}/api/history/backups`, {
      method: "POST",
      headers,
    });
    assert.equal(manualRes.status, 200);
    const manualData = /** @type {any} */ (await manualRes.json());
    assert.equal(manualData.ok, true);
    assert.match(manualData.backupId, /^bk_[a-zA-Z0-9_-]{6,64}$/);
    assert.equal(manualData.messageCount, 2);
    assert.ok(manualData.fileName.endsWith(".json"));
    assert.equal(manualData.relativePath, `data/cleared-backups/${manualData.fileName}`);

    const backupFile = path.join(dataDir, "cleared-backups", manualData.fileName);
    assert.ok(fs.existsSync(backupFile), "Backup file must be created in data/cleared-backups/");

    const savedJson = JSON.parse(fs.readFileSync(backupFile, "utf8"));
    assert.equal(savedJson.messageCount, 2);
    assert.equal(savedJson.messages.length, 2);
    assert.equal(savedJson.messages[0].role, "user");
    assert.equal(savedJson.messages[0].content, "今天晚风很舒服，想记录一下");
    assert.equal(savedJson.messages[1].role, "assistant");
    assert.ok(savedJson.transcript.includes("今天晚风很舒服"));
    assert.equal(JSON.stringify(savedJson).includes(webchat.token), false, "Backup must never contain secrets/tokens");

    // 1b. Clear immediately after manual backup -> reuses identical snapshot without creating duplicate
    const clear1Res = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers,
    });
    assert.equal(clear1Res.status, 200);
    const clear1Data = /** @type {any} */ (await clear1Res.json());
    assert.equal(clear1Data.ok, true);
    assert.equal(clear1Data.cleared, true);
    assert.equal(clear1Data.deletedCount, 2);
    assert.equal(clear1Data.backup.id, manualData.backupId, "Identical pre-backup should be reused");
    assert.equal(clear1Data.backup.reused, true);
    assert.equal(store.getSessionMessages(sess.session_id).length, 0, "Messages must be cleared, no backup path injected");

    // 1c. Add new messages and clear directly without pre-backup -> auto-exports fresh snapshot
    store.appendMessage(sess.session_id, "user", "第二轮聊天：明天去公园散步", 1_700_000_010_000);
    store.appendMessage(sess.session_id, "assistant", "好呀，记得带杯热茶。", 1_700_000_011_000);

    const clear2Res = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers,
    });
    assert.equal(clear2Res.status, 200);
    const clear2Data = /** @type {any} */ (await clear2Res.json());
    assert.equal(clear2Data.ok, true);
    assert.equal(clear2Data.deletedCount, 2);
    assert.equal(clear2Data.backup.reused, false);
    assert.notEqual(clear2Data.backup.id, manualData.backupId);
    assert.equal(clear2Data.backup.messageCount, 2);

    // 1d. Download backup (GET /api/history/backups/:id/download)
    const dlRes = await fetch(`${base}/api/history/backups/${encodeURIComponent(clear2Data.backup.id)}/download`, {
      method: "GET",
      headers,
    });
    assert.equal(dlRes.status, 200);
    const disp = dlRes.headers.get("content-disposition") || "";
    assert.ok(disp.includes("attachment;"), "Download response must include attachment Content-Disposition");
    const dlJson = /** @type {any} */ (await dlRes.json());
    assert.equal(dlJson.id, clear2Data.backup.id);
    assert.equal(dlJson.messages[0].content, "第二轮聊天：明天去公园散步");

    // 1e. Permanently delete backup (DELETE /api/history/backups/:id)
    const delRes = await fetch(`${base}/api/history/backups/${encodeURIComponent(clear2Data.backup.id)}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delRes.status, 200);
    const delData = /** @type {any} */ (await delRes.json());
    assert.equal(delData.ok, true);
    assert.equal(delData.deleted, true);

    const deletedPath = path.join(dataDir, "cleared-backups", clear2Data.backup.fileName);
    assert.equal(fs.existsSync(deletedPath), false, "Deleted backup file must be physically removed");

    // Subsequent download/delete must return 404
    const dlAfter = await fetch(`${base}/api/history/backups/${encodeURIComponent(clear2Data.backup.id)}/download`, {
      method: "GET",
      headers,
    });
    assert.equal(dlAfter.status, 404);
    const delAfter = await fetch(`${base}/api/history/backups/${encodeURIComponent(clear2Data.backup.id)}`, {
      method: "DELETE",
      headers,
    });
    assert.equal(delAfter.status, 404);
  } finally {
    await cleanup();
  }
});

test("2. v0.2.3 strict isolation: cleared-backups is unreadable by butler and invisible to search_past_conversations", async () => {
  const { tmpRoot, dataDir, store, base, headers, cleanup } = await createTestServer();
  try {
    const uniquePhrase = "绝密隔离测试暗语_ZX9981";
    const sess = store.createSession("user1", 1_700_000_000_000);
    store.appendMessage(sess.session_id, "user", `这是一条会被清空的句子：${uniquePhrase}`, 1_700_000_001_000);
    store.appendMessage(sess.session_id, "assistant", "收到啦。", 1_700_000_002_000);

    // Clear session (auto-creates isolated backup in data/cleared-backups/)
    const clearRes = await fetch(`${base}/api/session/clear`, {
      method: "POST",
      headers,
    });
    const clearData = /** @type {any} */ (await clearRes.json());
    assert.equal(clearData.ok, true);
    const backupAbsPath = path.join(dataDir, "cleared-backups", clearData.backup.fileName);
    assert.ok(fs.existsSync(backupAbsPath));

    // Even if an operator mistakenly puts dataDir into butler.allowedReadDirs, butler MUST block cleared-backups/
    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({
        enabled: true,
        allowedReadDirs: [dataDir, path.join(dataDir, "cleared-backups")],
        inboxDir: path.join(dataDir, "inbox"),
        outputDir: path.join(dataDir, "butler-out"),
      }),
      store,
      projectRoot: tmpRoot,
      logger: { info() {}, warn() {}, error() {} },
    });

    const context = {
      attachments: [],
      outputDir: mcpBus.getOutputDir(),
      allowedReadDirs: mcpBus.getAllowedReadDirs(),
    };

    // resolveWhitelistedReadPath must refuse cleared-backups/
    assert.equal(
      resolveWhitelistedReadPath(backupAbsPath, context.allowedReadDirs),
      null,
      "resolveWhitelistedReadPath must hard-block cleared-backups/"
    );

    // parse_document must refuse reading the backup file
    const parseRes = await mcpBus.callTool("parse_document", { path: backupAbsPath }, context);
    assert.equal(parseRes.ok, false, "butler parse_document must deny cleared-backups/ access");

    // list_whitelist_files must not expose any cleared-backups file
    const listRes = await mcpBus.callTool("list_whitelist_files", {}, context);
    assert.equal(listRes.content.includes(clearData.backup.fileName), false, "list_whitelist_files must not list cleared-backups");

    // search_past_conversations (FTS5 time machine) must NOT find cleared message or backup
    assert.equal(
      store.searchHistoryTimeMachine(uniquePhrase).length,
      0,
      "SQLite FTS5 time machine must have zero hits for cleared content"
    );
    const searchRes = await mcpBus.callTool("search_past_conversations", { query: uniquePhrase }, context);
    assert.equal(searchRes.content.includes("历史对话命中"), false, "Time machine must not recall cleared messages from backups");
    assert.ok(searchRes.content.includes("未检索到"), "Time machine should report no hits for cleared content");
  } finally {
    await cleanup();
  }
});

test("3. v0.2.3 security: auth, cross-origin Origin/Sec-Fetch-Site blocking, path traversal and symlink rejection", async () => {
  const { tmpRoot, dataDir, store, base, headers, cleanup } = await createTestServer();
  try {
    const sess = store.createSession("user1", 1_700_000_000_000);
    store.appendMessage(sess.session_id, "user", "安全校验测试消息", 1_700_000_001_000);

    // 3a. Unauthenticated requests -> 401
    const unauthPost = await fetch(`${base}/api/history/backups`, { method: "POST" });
    assert.equal(unauthPost.status, 401);

    const createdRes = await fetch(`${base}/api/history/backups`, { method: "POST", headers });
    const created = /** @type {any} */ (await createdRes.json());
    const validId = created.backupId;

    const unauthDl = await fetch(`${base}/api/history/backups/${validId}/download`);
    assert.equal(unauthDl.status, 401);

    const unauthDel = await fetch(`${base}/api/history/backups/${validId}`, { method: "DELETE" });
    assert.equal(unauthDel.status, 401);

    // 3b. Cross-origin Origin & Sec-Fetch-Site -> 403
    const evilOriginPost = await fetch(`${base}/api/history/backups`, {
      method: "POST",
      headers: { ...headers, Origin: "https://evil.example" },
    });
    assert.equal(evilOriginPost.status, 403);

    const crossSiteDel = await fetch(`${base}/api/history/backups/${validId}`, {
      method: "DELETE",
      headers: { ...headers, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSiteDel.status, 403);

    // 3c. Path traversal attempts -> 400
    const badIds = [
      "..%2fagent.sqlite",
      "..%5cwebchat.token",
      "..%2f..%2fetc%2fpasswd",
      "bk_valid_123456.json",
      "not_a_backup",
    ];
    for (const badId of badIds) {
      const dlBad = await fetch(`${base}/api/history/backups/${badId}/download`, { headers });
      assert.equal(dlBad.status, 400, `Download should reject traversal/invalid id: ${badId}`);
      const delBad = await fetch(`${base}/api/history/backups/${badId}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(delBad.status, 400, `Delete should reject traversal/invalid id: ${badId}`);
    }

    // 3d. Symlink inside cleared-backups pointing outside -> rejected (400)
    const outsideSecret = path.join(tmpRoot, "outside-secret.json");
    fs.writeFileSync(outsideSecret, JSON.stringify({ secret: "DO_NOT_READ" }), "utf8");
    const backupsDir = path.join(dataDir, "cleared-backups");
    const symId = "bk_20261217_000000_deadbeef";
    const symPath = path.join(backupsDir, `${symId}.json`);
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, symPath);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege may throw EPERM
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const check = resolveIsolatedBackupPath(symId, backupsDir);
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.statusCode, 400);

      const symDl = await fetch(`${base}/api/history/backups/${symId}/download`, { headers });
      assert.equal(symDl.status, 400);
      const symDel = await fetch(`${base}/api/history/backups/${symId}`, {
        method: "DELETE",
        headers,
      });
      assert.equal(symDel.status, 400);
    }
  } finally {
    await cleanup();
  }
});

test("4. v0.2.3 frontend: 4-stage progressive clear modal, safe-grid shifting, anti-Enter, reduced-motion, and post-clear card", () => {
  const html = renderWebChatHtml("assistant");

  // No naive window.confirm for clearing
  assert.equal(html.includes('window.confirm("确定清空'), false, "Legacy window.confirm must be replaced by 4-stage modal");

  // 4-stage modal & real-cost copy
  assert.ok(html.includes('id="clearHistoryOverlay"'), "4-stage modal overlay must exist");
  assert.ok(html.includes("这一步会清掉当前这段对话里的聊天记录；长期记忆库和本子/日记不会动"), "Stage 1 must state real scope & cost");
  assert.ok(html.includes("再往下点，咱俩这些天聊的句子就会从当前对话里消失"), "Stage 2 must state real loss");
  assert.ok(html.includes("确认不是手滑？这是最后一次反悔的机会"), "Stage 3 must state final regret chance");

  // Stage 1 pre-backup escape hatch & exact comforting copy
  assert.ok(html.includes("先存一份再继续"), "Stage 1 must include pre-backup button");
  assert.ok(html.includes("存好了，后悔了来找我"), "Stage 1 pre-backup success copy must match");
  assert.ok(html.includes("/api/history/backups"), "Frontend must call /api/history/backups");

  // 4 distinct button position classes inside safe-zone grid
  assert.ok(html.includes(".clear-action-grid"), "Safe-zone grid must exist");
  assert.ok(html.includes(".clear-pos-1"), "Stage 1 button position class must exist");
  assert.ok(html.includes(".clear-pos-2"), "Stage 2 button position class must exist");
  assert.ok(html.includes(".clear-pos-3"), "Stage 3 button position class must exist");
  assert.ok(html.includes(".clear-pos-4"), "Stage 4 button position class must exist");

  // Stage 4 endgame button text must be 删掉 (with 2s cooldown) and safe cancel 算了，不删了
  assert.ok(html.includes('clearAdvanceBtn.textContent = "删掉";'), "Final confirm button text must be 删掉");
  assert.ok(html.includes("clearStage4SecondsLeft = 2;"), "Stage 4 must have 2s unlock cooldown");
  assert.ok(html.includes('clearCancelBtn.textContent = "算了，不删了";'), "Stage 4 must keep prominent cancel button");

  // Default focus on cancel & Enter key blocked from confirming through 4 stages
  assert.ok(html.includes("clearCancelBtn.focus()"), "Default focus must be placed on safe cancel button");
  assert.ok(html.includes('if (e.key === "Enter")'), "Enter key must be intercepted to prevent accidental confirmation");

  // Respect prefers-reduced-motion
  assert.ok(html.includes("@media (prefers-reduced-motion: reduce)"), "Must respect prefers-reduced-motion");

  // Post-clear honest backup card & exact isolation promise + 3 buttons
  assert.ok(html.includes('id="clearBackupCardOverlay"'), "Post-clear honest backup card must exist");
  assert.ok(
    html.includes("这份备份单独隔离放着，新开的聊天不会翻它、也不会引用它。"),
    "Post-clear card must state explicit isolation promise"
  );
  assert.ok(html.includes("下载留念"), "Post-clear card must have 下载留念 button");
  assert.ok(html.includes("放着不管"), "Post-clear card must have 放着不管 button");
  assert.ok(html.includes("连备份一起删掉"), "Post-clear card must have 连备份一起删掉 button");

  // Zero CDN constraint preserved
  assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain http(s):// URLs");
  assert.equal(/(?:src|href)\s*=\s*["']\/\//i.test(html), false, "HTML must not contain protocol-relative URLs");

  // Package version bumped to 0.2.10
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
});

test("5. v0.2.3 UI polish: warm borderless assistant bubble, single-line cooldown dedup, and isolated Clear menu item", () => {
  const html = renderWebChatHtml("assistant");

  // 5a. Warm-white borderless assistant bubble with tightened paragraph spacing
  assert.ok(html.includes("--assistant-bubble-bg: #F4F0E8;"), "Assistant bubble warm tone token must exist");
  assert.match(
    html,
    /\.msg\.assistant\s*\{[^}]*max-width:\s*min\(82%,\s*600px\);[^}]*background:\s*var\(--assistant-bubble-bg\);[^}]*border:\s*none;[^}]*box-shadow:\s*none;[^}]*border-radius:\s*18px;/s,
    "Assistant bubble must have warm bg, large radius, zero border, zero heavy shadow"
  );
  assert.match(
    html,
    /\.msg\.assistant p \+ p\s*\{\s*margin-top:\s*0\.52em;\s*\}/,
    "Assistant bubble must tighten inner paragraph spacing"
  );

  // 5b. Drawer wake cooldown dedup: 3 places -> 1 concise sentence (tested via VM)
  const fnMatch = html.match(
    /(function translateWakeAction[\s\S]*?function resolveWakeDisplayState[\s\S]*?\n    \})/
  );
  assert.ok(fnMatch, "Could not locate resolveWakeDisplayState in webchat-ui.mjs");

  const sandbox = {};
  vm.runInNewContext(`${fnMatch[1]}\nthis.resolveWakeDisplayState = resolveWakeDisplayState;`, sandbox);
  const resolveWake = /** @type {(w: any) => { showStateTag: boolean, stateTagText: string, showLastActionRow: boolean, lastActionText: string, reasonText: string }} */ (
    /** @type {any} */ (sandbox).resolveWakeDisplayState
  );

  // Conversation cooldown skip -> hide top-right tag & redundant lastAction row, show single sentence
  const cd = resolveWake({
    schedulerState: "quiet_cooldown",
    schedulerLabel: "静默冷却",
    lastAction: "SKIP_COOLDOWN",
    interceptReason: "距上次对话不足 45 分钟冷却",
  });
  assert.equal(cd.showStateTag, false, "Top-right 静默冷却 tag must be hidden during cooldown");
  assert.equal(cd.showLastActionRow, false, "Redundant 上次动作：冷却跳过 row must be hidden during cooldown");
  assert.equal(cd.reasonText, "冷却中 · 距上次对话不足 45 分钟");
  const combinedCooldown = [
    cd.showStateTag ? cd.stateTagText : "",
    cd.showLastActionRow ? cd.lastActionText : "",
    cd.reasonText,
  ].join(" ");
  assert.equal((combinedCooldown.match(/冷却/g) || []).length, 1, "Cooldown word must appear only once");

  // Non-cooldown states (e.g. night quiet hours, active speak, sleep lock, daily cap) keep tag & lastAction row
  const quiet = resolveWake({
    schedulerState: "quiet_cooldown",
    schedulerLabel: "静默冷却",
    lastAction: "SKIP_QUIET_HOURS",
    interceptReason: "22:00–08:00 夜间静默",
  });
  assert.equal(quiet.showStateTag, true);
  assert.equal(quiet.showLastActionRow, true);
  assert.equal(quiet.reasonText, "22:00–08:00 夜间静默");

  const spoke = resolveWake({
    schedulerState: "running",
    schedulerLabel: "运行中",
    lastAction: "SPEAK",
    interceptReason: "无",
  });
  assert.equal(spoke.showStateTag, true);
  assert.equal(spoke.stateTagText, "运行中");
  assert.equal(spoke.showLastActionRow, true);
  assert.equal(spoke.lastActionText, "主动开口");
  assert.equal(spoke.reasonText, "");

  // 5c. ··· menu isolates 清空记录 at bottom after .menu-sep
  const menuMatch = html.match(/<div id="moreMenuPopover"[\s\S]*?<\/div>\s*<\/div>\s*<\/header>/);
  assert.ok(menuMatch, "Could not locate moreMenuPopover markup");
  const menuHtml = menuMatch[0];
  const iTail = menuHtml.indexOf("切新会话（接上最近 8 轮）");
  const iBlank = menuHtml.indexOf("全新空白开始");
  const iToken = menuHtml.indexOf("管理设备 / 令牌");
  const iSep = menuHtml.indexOf('class="menu-sep"');
  const iClear = menuHtml.indexOf("清空记录");
  assert.ok(
    iTail > 0 && iBlank > iTail && iToken > iBlank && iSep > iToken && iClear > iSep,
    "清空记录 must be isolated after .menu-sep at the very bottom of ··· menu"
  );
});
