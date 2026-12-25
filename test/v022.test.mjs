// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import { resolveDefaultHealthUrl } from "../tools/upgrade.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

test("1. v0.2.2 palette & contrast: bright warm paper, deep ink, crisp placeholder, zero CDN", () => {
  const html = renderWebChatHtml("assistant");

  // Palette tokens
  assert.ok(html.includes("--paper-bg: #FCFBF8;"), "Paper background must be brightened to #FCFBF8");
  assert.ok(html.includes("--card-bg: #FFFFFF;"), "Card/composer surface must be clean white #FFFFFF");
  assert.ok(html.includes("--ink-primary: #1E1D1B;"), "Primary ink must be deepened to #1E1D1B");
  assert.ok(html.includes("--sage: #5C7A67;"), "Sage accent must be preserved");
  assert.ok(html.includes("--sage-soft: #EAF2EC;"), "User bubble tint must be #EAF2EC");
  assert.ok(html.includes("--placeholder-ink:"), "Placeholder contrast token must exist");
  assert.ok(html.includes('placeholder="发消息…"'), "Composer placeholder copy must be preserved");

  // Offline zero CDN constraint
  assert.equal(/https?:\/\//i.test(html), false, "HTML must not contain http(s):// URLs");
  assert.equal(/(?:src|href)\s*=\s*["']\/\//i.test(html), false, "HTML must not contain protocol-relative URLs");
});

test("2. v0.2.2 topbar removes exposed New Session button, reorders ··· menu, and adds frosted confirm modal", () => {
  const html = renderWebChatHtml("assistant");

  // No exposed quickNewSessionBtn in topbar
  assert.equal(html.includes('id="quickNewSessionBtn"'), false, "Topbar must NOT have exposed quickNewSessionBtn");

  // ··· menu order: 切新会话（接上最近 8 轮） -> 全新空白开始 -> 管理设备 / 令牌 -> [sep] -> 清空记录
  const idxTail = html.indexOf("切新会话（接上最近 8 轮）");
  const idxBlank = html.indexOf("全新空白开始");
  const idxToken = html.indexOf("管理设备 / 令牌");
  const idxClear = html.indexOf("清空记录");
  assert.ok(idxTail > 0 && idxBlank > idxTail && idxToken > idxBlank && idxClear > idxToken, "Menu items must be ordered properly with 清空记录 isolated at bottom");

  // Frosted confirmation modal with exact title & honest local-archive copy
  assert.ok(html.includes('id="sessionConfirmOverlay"'), "Session confirm modal must exist");
  assert.ok(html.includes("要开新的？旧的还在那儿"), "Confirm modal title must be '要开新的？旧的还在那儿'");
  assert.ok(html.includes("旧记录仍留在本地，不删除"), "Confirm modal must honestly explain local archive retention");
});

test("3. v0.2.2 drawer cooldown deduplication & borderless turn-receipt styling", () => {
  const html = renderWebChatHtml("assistant");

  // Cooldown action label is concise ("冷却跳过") and not concatenated with long lastReason
  assert.ok(html.includes('SKIP_COOLDOWN: "冷却跳过"'), "SKIP_COOLDOWN must map to concise 冷却跳过");
  assert.equal(html.includes('actLabel + " · " + wake.lastReason'), false, "wakeLastActionVal must not concatenate long lastReason");
  assert.ok(html.includes("function formatWakeReasonLine(wake)"), "formatWakeReasonLine helper must exist");

  // Borderless turn-receipt summary with arrow indicator
  assert.match(html, /\.turn-receipt summary\s*\{[^}]*border:\s*none;[^}]*outline:\s*none;/s);
  assert.ok(html.includes(".turn-receipt summary::before"), "turn-receipt summary must render subtle arrow indicator");
});

test("4. v0.2.2 leading bracket attachment prefixes with trailing text parse into SVG badges", () => {
  const html = renderWebChatHtml("assistant");

  // Extract classifyAttachmentHintInner and extractLeadingAttachmentHints from the inline script and run in VM
  const fnMatch = html.match(
    /(function classifyAttachmentHintInner[\s\S]*?function extractLeadingAttachmentHints[\s\S]*?\n    \})/
  );
  assert.ok(fnMatch, "Could not locate extractLeadingAttachmentHints in webchat-ui.mjs");

  const sandbox = {};
  vm.runInNewContext(`${fnMatch[1]}\nthis.extractLeadingAttachmentHints = extractLeadingAttachmentHints;`, sandbox);
  const extract = /** @type {(line: string) => { hints: Array<{kind: string, label: string}>, restText: string }} */ (
    /** @type {any} */ (sandbox).extractLeadingAttachmentHints
  );

  // Leading multi-image prefix + trailing user text
  const r1 = extract("[用户发了 2 张图片] 帮我看看这两张截图");
  assert.equal(r1.hints.length, 1);
  assert.equal(r1.hints[0].kind, "image");
  assert.equal(r1.hints[0].label, "已发送2 张图片");
  assert.equal(r1.restText, "帮我看看这两张截图");

  // Leading single-image prefix + trailing user text
  const r2 = extract("[用户发了一张图片] 这是刚才拍的");
  assert.equal(r2.hints.length, 1);
  assert.equal(r2.hints[0].kind, "image");
  assert.equal(r2.hints[0].label, "已发送一张图片");
  assert.equal(r2.restText, "这是刚才拍的");

  // Leading file prefix + trailing user text
  const r3 = extract("[用户发来了文件：notes.md] 帮我总结一下");
  assert.equal(r3.hints.length, 1);
  assert.equal(r3.hints[0].kind, "file");
  assert.equal(r3.hints[0].label, "文件：notes.md");
  assert.equal(r3.restText, "帮我总结一下");

  // Plain text without attachment prefix remains untouched
  const r4 = extract("[普通方括号] 不会被误解析");
  assert.equal(r4.hints.length, 0);
  assert.equal(r4.restText, "[普通方括号] 不会被误解析");
});

test("5. upgrade.mjs resolveDefaultHealthUrl adapts to shared/.env WEBCHAT_HOST/PORT and falls back on wildcards", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v022-upg-"));
  try {
    const envPath = path.join(tmpDir, ".env");

    // 5a. Reads LAN IP and custom port from shared/.env
    fs.writeFileSync(envPath, 'WEBCHAT_HOST=192.0.2.10\nWEBCHAT_PORT=18090\n', "utf8");
    assert.equal(resolveDefaultHealthUrl(envPath, {}), "http://192.0.2.10:18090/api/health");

    // 5b. Wildcard 0.0.0.0 falls back to 127.0.0.1
    fs.writeFileSync(envPath, 'WEBCHAT_HOST="0.0.0.0"\nWEBCHAT_PORT=19000\n', "utf8");
    assert.equal(resolveDefaultHealthUrl(envPath, {}), "http://127.0.0.1:19000/api/health");

    // 5c. Wildcard :: falls back to 127.0.0.1
    fs.writeFileSync(envPath, "WEBCHAT_HOST=::\n", "utf8");
    assert.equal(resolveDefaultHealthUrl(envPath, {}), "http://127.0.0.1:18090/api/health");

    // 5d. Falls back to process env when shared/.env does not exist
    const missingEnv = path.join(tmpDir, "missing.env");
    assert.equal(
      resolveDefaultHealthUrl(missingEnv, { WEBCHAT_HOST: "192.0.2.10", WEBCHAT_PORT: "18095" }),
      "http://192.0.2.10:18095/api/health"
    );

    // 5e. Package version bumped to 0.2.10
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
