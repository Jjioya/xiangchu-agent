// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  redactArchiveText,
  scanResidualHighRisk,
} from "../src/core/archive-redactor.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { stripTrailingSiteFooter } from "../src/butler/cdp-browser.mjs";
import { runLegacyArchiveImport, sha256Hex } from "../tools/import-legacy-archive.mjs";
import { packSoul } from "../tools/pack-soul.mjs";
import { restoreSoul } from "../tools/restore-soul.mjs";
import { SessionStore } from "../src/core/session-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("v0.2.23: symlink CLI invocation works for doctor, pack-soul, restore-soul", async () => {
  // 在同盘临时目录尝试创建符号链接/junction；若受限于 Windows 沙箱权限则回落验证 isExecutedAsMainModule 逻辑与直接调用
  const tmpDir = fs.mkdtempSync(path.join(PROJECT_ROOT, ".tmp-v0223-symlink-"));
  try {
    const toolsLinkDir = path.join(tmpDir, "current");
    let linked = false;
    try {
      fs.symlinkSync(PROJECT_ROOT, toolsLinkDir, process.platform === "win32" ? "junction" : "dir");
      linked = true;
    } catch {
      linked = false;
    }

    for (const script of ["doctor.mjs", "pack-soul.mjs", "restore-soul.mjs"]) {
      const targetScript = linked
        ? path.join(toolsLinkDir, "tools", script)
        : path.join(PROJECT_ROOT, "tools", script);
      const res = spawnSync(process.execPath, [targetScript, "--help"], {
        encoding: "utf8",
      });
      assert.equal(res.status, 0, `${script} should exit 0`);
      assert.match(
        res.stdout,
        /Usage:\s*node tools\//i,
        `${script} must print Usage instead of silent no-op`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.23: shared redactor & residual high-risk scan", () => {
  const raw = [
    "api_key=sk-proj-1234567890abcdefghijklmnop",
    "Authorization: Bearer super_secret_token_value_999",
    "Cookie: sessionid=abc123456789",
    `phone ${["138", "1234", "5678"].join("")} email test.user@example.com`,
    "id 11010119950101123X",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
  ].join("\n");

  const red = redactArchiveText(raw);
  assert.ok(red.redactedCount >= 5);
  assert.doesNotMatch(red.text, /sk-proj-1234567890/);
  assert.doesNotMatch(red.text, /super_secret_token_value_999/);
  assert.doesNotMatch(red.text, new RegExp(["138", "1234", "5678"].join("")));
  assert.doesNotMatch(red.text, /test\.user@example\.com/);
  assert.doesNotMatch(red.text, /11010119950101123X/);
  assert.doesNotMatch(red.text, /MIIEowIBAAKCAQEA/);

  const afterScan = scanResidualHighRisk(red.text);
  assert.equal(afterScan.hasHighRisk, false);

  const leakScan = scanResidualHighRisk("leaked -----BEGIN PRIVATE KEY----- here");
  assert.equal(leakScan.hasHighRisk, true);
  assert.equal(leakScan.ruleHits.residual_pem_header, 1);
});

test("v0.2.23: search_archives hit/miss/traversal/skip-ledger/timestamp-header/read-time-redaction", async () => {
  const tmpDir = makeTempDir("xc-v0223-search-");
  try {
    const readRoot = path.join(tmpDir, "butler-read");
    const archivesDir = path.join(readRoot, "archives");
    const honchoDir = path.join(archivesDir, "legacy-honcho");
    fs.mkdirSync(honchoDir, { recursive: true });

    // 写入带长段与漏网敏感词的测试归档
    const mdContent = [
      "# legacy-honcho/2025-11",
      "",
      "<!-- src:honcho session:sess-old-1 ts_start:2025-11-05T08:00:00Z ts_end:2025-11-05T08:30:00Z -->",
      "## 2025-11-05 | session: sess-old-1",
      "",
      "- **user** (2025-11-05T08:00:00Z): 第一段普通聊天",
      "- **assistant** (2025-11-05T08:01:00Z): 第二段普通聊天",
      `- **user** (2025-11-05T08:15:00Z): 记得那个火星咖啡馆吗？我的手机号是 ${["139", "8765", "4321"].join("")}，密钥 sk-proj-abcdef1234567890abcd`,
      "",
    ].join("\n");
    const targetMd = path.join(honchoDir, "2025-11.md");
    fs.writeFileSync(targetMd, mdContent, "utf8");

    // 写入账本与临时文件（必须被自动跳过）
    fs.writeFileSync(
      path.join(archivesDir, ".import-state.json"),
      JSON.stringify({ note: "火星咖啡馆" }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(honchoDir, "2025-11.md.tmp.12345"),
      "火星咖啡馆 临时文件不应被命中",
      "utf8"
    );

    const bus = new LightweightMcpBus({});
    const ctx = {
      attachments: [],
      outputDir: path.join(tmpDir, "out"),
      allowedReadDirs: [readRoot],
    };

    // 1. 命中：强制带时间头 + 读时二次脱敏 + 跳过账本与临时文件
    const hitRes = await bus.callTool(
      "search_archives",
      { query: "火星咖啡馆", contextLines: 1 },
      ctx
    );
    assert.equal(hitRes.ok, true);
    const parsedHit = JSON.parse(hitRes.content);
    assert.equal(parsedHit.hitCount, 1);
    assert.match(parsedHit.hits[0].sectionHeader, /2025-11-05/);
    assert.match(parsedHit.hits[0].sectionHeader, /src:honcho/);
    assert.doesNotMatch(parsedHit.hits[0].snippet, new RegExp(["139", "8765", "4321"].join("")));
    assert.doesNotMatch(parsedHit.hits[0].snippet, /sk-proj-abcdef1234567890abcd/);
    assert.match(parsedHit.hits[0].snippet, /\[REDACTED:PHONE\]/);

    // 2. 无命中
    const missRes = await bus.callTool("search_archives", { query: "完全不存在的关键词XYZ" }, ctx);
    assert.equal(missRes.ok, true);
    const parsedMiss = JSON.parse(missRes.content);
    assert.equal(parsedMiss.hitCount, 0);
    assert.equal(parsedMiss.message, "未在 archives/ 中找到匹配原文");

    // 3. 越界拦截
    const travRes = await bus.callTool(
      "search_archives",
      { query: "火星", subDir: "../outside" },
      ctx
    );
    assert.equal(travRes.ok, false);
    const clearedRes = await bus.callTool(
      "search_archives",
      { query: "火星", subDir: "cleared-backups" },
      ctx
    );
    assert.equal(clearedRes.ok, false);

    // 4. parse_document 读取 archives/ 下文档也必须执行二次脱敏
    const docRes = await bus.callTool("parse_document", { path: targetMd }, ctx);
    assert.equal(docRes.ok, true);
    assert.doesNotMatch(docRes.content, new RegExp(["139", "8765", "4321"].join("")));
    assert.doesNotMatch(docRes.content, /sk-proj-abcdef1234567890abcd/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.23: import-legacy-archive DSH & Honcho dry-run/apply/resume/checksum-conflict/tombstone/redaction", () => {
  const tmpDir = makeTempDir("xc-v0223-import-");
  try {
    const inputDir = path.join(tmpDir, "input");
    const targetDir = path.join(tmpDir, "archives");
    fs.mkdirSync(inputDir, { recursive: true });

    // DSH 样本（含 system、think、tool_call、excluded session、tombstone、敏感信息）
    const dshLines = [
      JSON.stringify({
        session_id: "sess-dsh-001",
        role: "system",
        created_at: "2025-10-01T10:00:00Z",
        content: "You are a helpful assistant.",
      }),
      JSON.stringify({
        session_id: "sess-dsh-001",
        role: "user",
        created_at: "2025-10-01T10:01:00Z",
        authorization: "Bearer should_be_stripped_structurally",
        content: "今天去公园散步了，邮箱 user@test.org",
      }),
      JSON.stringify({
        session_id: "sess-dsh-001",
        role: "assistant",
        created_at: "2025-10-01T10:02:00Z",
        content:
          "<think>内部思考链必须剥离</think><tool_call>{\"name\":\"foo\"}</tool_call>公园的风一定很舒服！",
      }),
      JSON.stringify({
        session_id: "b2c3d4e59999",
        role: "user",
        created_at: "2025-10-02T10:00:00Z",
        content: "旧账测试会话应被排除",
      }),
      JSON.stringify({
        session_id: "sess-dsh-001",
        role: "user",
        created_at: "2025-10-01T10:03:00Z",
        content: "这条包含已删除墓碑关键词：秘密黑名单片段",
      }),
    ];
    const dshFile = path.join(inputDir, "session.v4.jsonl");
    fs.writeFileSync(dshFile, dshLines.join("\n") + "\n", "utf8");

    // Honcho 样本（含普通消息与派生 summary）
    const honchoData = {
      messages: [
        {
          id: "m1",
          session_id: "honcho-sess-1",
          role: "user",
          created_at: "2025-11-12T12:00:00Z",
          content: "Honcho 早期原文消息测试",
        },
        {
          id: "m2",
          session_id: "honcho-sess-1",
          type: "summary",
          role: "assistant",
          created_at: "2025-11-12T12:05:00Z",
          content: "派生摘要不应导入",
        },
      ],
    };
    const honchoFile = path.join(inputDir, "honcho-messages.json");
    fs.writeFileSync(honchoFile, JSON.stringify(honchoData, null, 2), "utf8");

    const tombstoneFile = path.join(tmpDir, "tombstones.txt");
    fs.writeFileSync(tombstoneFile, "秘密黑名单片段\n", "utf8");

    // 1. 默认 dry-run 不写任何文件
    const dryRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: false,
      excludeTombstones: tombstoneFile,
      excludeSessions: ["b2c3d4e5"],
      tagSessions: { "sess-dsh-001": "retelling" },
    });
    assert.equal(dryRes.mode, "dry-run");
    assert.equal(dryRes.importedRecords, 3);
    assert.equal(dryRes.tombstoneSkipped, 1);
    assert.equal(dryRes.excludedSessionsCount, 1);
    assert.equal(fs.existsSync(targetDir), false);

    // 2. 显式 --apply 原子落盘
    const applyRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      excludeTombstones: tombstoneFile,
      excludeSessions: ["b2c3d4e5"],
      tagSessions: { "sess-dsh-001": "retelling" },
    });
    assert.equal(applyRes.mode, "apply");
    assert.equal(applyRes.importedRecords, 3);
    assert.equal(applyRes.indexUpdated, true);
    assert.ok(fs.existsSync(path.join(targetDir, "INDEX.md")));
    assert.ok(fs.existsSync(path.join(targetDir, ".import-state.json")));

    const dshVol = fs.readFileSync(path.join(targetDir, "legacy-dsh", "2025-10.md"), "utf8");
    assert.match(dshVol, /tag:retelling/);
    assert.doesNotMatch(dshVol, /内部思考链必须剥离/);
    assert.doesNotMatch(dshVol, /tool_call/);
    assert.doesNotMatch(dshVol, /user@test\.org/);
    assert.match(dshVol, /\[REDACTED:EMAIL\]/);

    // 3. 断点续跑：重复执行自动跳过已提交会话
    const resumeRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      excludeTombstones: tombstoneFile,
      excludeSessions: ["b2c3d4e5"],
    });
    assert.equal(resumeRes.importedRecords, 0);
    assert.ok(resumeRes.skippedCommittedOrDuplicate >= 3);

    // 4. 校验和冲突立即中止（未传 --rebuild）
    const volPath = path.join(targetDir, "legacy-dsh", "2025-10.md");
    fs.appendFileSync(volPath, "\n恶意篡改内容\n", "utf8");
    assert.throws(
      () =>
        runLegacyArchiveImport({
          input: inputDir,
          target: targetDir,
          apply: true,
        }),
      /校验冲突/
    );

    // 5. 显式 --rebuild 允许重建
    const rebuildRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir,
      apply: true,
      rebuild: true,
      excludeTombstones: tombstoneFile,
      excludeSessions: ["b2c3d4e5"],
    });
    assert.equal(rebuildRes.importedRecords, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.23: CDP trailing site footer stripping & diagnostics echo", async () => {
  const sampleText = [
    "这是一篇小黑盒长帖的正文第一段。",
    "正文第二段提到了京ICP备号的概念，但不应该被误伤，因为后面还有正文。",
    "这是真正的正文最后一段。",
    "立即下载小黑盒 APP",
    "京ICP备15012345号-1",
    "京公网安备 11010502030001号",
    "违法和不良信息举报电话：400-123-4567",
  ].join("\n");

  const stripped = stripTrailingSiteFooter(sampleText);
  assert.equal(stripped.footerStripped, true);
  assert.equal(stripped.strippedLines, 4);
  assert.match(stripped.text, /这是真正的正文最后一段。$/);
  assert.doesNotMatch(stripped.text, /立即下载小黑盒/);
  assert.doesNotMatch(stripped.text, /违法和不良信息举报电话/);

  // 测试 mcp-bus _runBrowserOpen & _runBrowserSnapshot 回显 waitMs/retries/footerStripped 且脱敏查询串
  const fakeBrowser = {
    isEnabled: () => true,
    openUrl: async () => ({
      ok: true,
      tabId: "tab-1",
      url: "https://www.xiaoheihe.cn/app/bbs/link/123?token=secret#top",
      title: "小黑盒帖子",
      waitMs: 180,
      retries: 0,
      footerStripped: false,
      bodyTextLength: 500,
    }),
    snapshotPage: async () => ({
      ok: true,
      tabId: "tab-1",
      url: "https://www.xiaoheihe.cn/app/bbs/link/123?token=secret#top",
      title: "小黑盒帖子",
      text: "干净正文内容",
      totalChars: 6,
      truncated: false,
      waitMs: 260,
      retries: 1,
      footerStripped: true,
      links: [],
    }),
  };

  const bus = new LightweightMcpBus({ cdpBrowser: /** @type {any} */ (fakeBrowser) });
  const ctx = { attachments: [], outputDir: "", allowedReadDirs: [] };

  const openRes = await bus.callTool(
    "browser_open",
    { url: "https://www.xiaoheihe.cn/app/bbs/link/123?token=secret#top" },
    ctx
  );
  assert.equal(openRes.ok, true);
  assert.match(openRes.content, /waitMs=180, retries=0, footerStripped=false/);
  assert.doesNotMatch(openRes.content, /token=secret/);

  const snapRes = await bus.callTool("browser_snapshot", {}, ctx);
  assert.equal(snapRes.ok, true);
  assert.match(snapRes.content, /waitMs=260, retries=1, footerStripped=true/);
  assert.doesNotMatch(snapRes.content, /token=secret/);
});

test("v0.2.23: pack-soul & restore-soul --include-archives roundtrip and omitted warning", async () => {
  const tmpDir = makeTempDir("xc-v0223-soul-");
  try {
    const projDir = path.join(tmpDir, "project");
    const dataDir = path.join(projDir, "data");
    const archivesDir = path.join(projDir, "archives");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(archivesDir, "legacy-honcho"), { recursive: true });

    const dbPath = path.join(dataDir, "agent.sqlite");
    const store = new SessionStore(dbPath);
    store.close();

    fs.writeFileSync(
      path.join(archivesDir, "legacy-honcho", "2025-11.md"),
      "# 2025-11\n冷原文内容\n",
      "utf8"
    );

    // 1. 默认不传 --include-archives：manifest.archivesIncluded === false 且触发防漏提醒
    /** @type {string[]} */
    const packWarnings = [];
    const outPlain = path.join(tmpDir, "no-archives.tar.gz");
    const packNoArc = await packSoul({
      projectRoot: projDir,
      dbPath,
      outPath: outPlain,
      noEncrypt: true,
      logger: { info: () => {}, warn: (m) => packWarnings.push(String(m)), error: () => {} },
    });
    assert.equal(packNoArc.archivesIncluded, false);
    assert.equal(packNoArc.manifest.archivesIncluded, false);
    assert.ok(
      packWarnings.some((w) => w.includes("--include-archives")),
      "pack-soul must warn when local non-empty archives/ is omitted"
    );

    /** @type {string[]} */
    const restoreWarnings = [];
    const restoreTarget1 = path.join(tmpDir, "restored-no-arc");
    const resNoArc = await restoreSoul({
      bundlePath: outPlain,
      targetDir: restoreTarget1,
      logger: { info: () => {}, warn: (m) => restoreWarnings.push(String(m)), error: () => {} },
    });
    assert.equal(resNoArc.archivesIncluded, false);
    assert.ok(
      restoreWarnings.some((w) => w.includes("--include-archives")),
      "restore-soul must warn when bundle does not include archives"
    );

    // 2. 显式传 --include-archives：往返成功且恢复冷原文
    const outWithArc = path.join(tmpDir, "with-archives.tar.gz");
    const packWithArc = await packSoul({
      projectRoot: projDir,
      dbPath,
      outPath: outWithArc,
      includeArchivesDir: archivesDir,
      noEncrypt: true,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(packWithArc.archivesIncluded, true);
    assert.equal(packWithArc.archivesFileCount, 1);

    const restoreTarget2 = path.join(tmpDir, "restored-with-arc");
    const resWithArc = await restoreSoul({
      bundlePath: outWithArc,
      targetDir: restoreTarget2,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(resWithArc.archivesIncluded, true);
    assert.equal(resWithArc.archivesFileCount, 1);
    assert.ok(
      fs.existsSync(path.join(restoreTarget2, "archives", "legacy-honcho", "2025-11.md"))
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
