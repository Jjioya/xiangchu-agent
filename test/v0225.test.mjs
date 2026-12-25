// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { runDoctor, scanLocalArchivePointers } from "../tools/doctor.mjs";
import {
  DEFAULT_ARCHIVE_MAX_SCAN_BYTES,
  LightweightMcpBus,
} from "../src/butler/mcp-bus.mjs";
import {
  ButlerRunner,
  detectAndStripRawToolPayload,
} from "../src/butler/butler-runner.mjs";
import { validateRuntimeConfig } from "../src/core/config-loader.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import {
  InMemoryLogBuffer,
  SelfInspector,
  createCapturingLogger,
} from "../src/core/self-inspector.mjs";
import {
  chmodSafeSync,
  parseArgs as parseImportArgs,
  runLegacyArchiveImport,
} from "../tools/import-legacy-archive.mjs";
import { computeSha256File, packSoul } from "../tools/pack-soul.mjs";
import { restoreSoul } from "../tools/restore-soul.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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
      maxSteps: 4,
      timeoutMs: 10000,
      maxSummaryChars: 400,
      allowedReadDirs: [],
    },
    ...overrides,
  };
}

test("v0.2.25 (1): doctor skips legacy-* fake pointers, catches curated dead pointers, reports archives.capacity", async () => {
  const tmpDir = makeTempDir("xc-v0225-doctor-");
  try {
    const projectRoot = path.join(tmpDir, "proj");
    const archivesDir = path.join(projectRoot, "shared", "butler-read", "archives");
    const legacyDshDir = path.join(archivesDir, "legacy-dsh");
    const legacyHonchoDir = path.join(archivesDir, "LEGACY-Honcho");
    fs.mkdirSync(path.join(projectRoot, "config"), { recursive: true });
    fs.mkdirSync(legacyDshDir, { recursive: true });
    fs.mkdirSync(legacyHonchoDir, { recursive: true });

    // legacy-* 对话正文里随便提及不存在的 .md 文件名（必须被跳过，不报假死链）
    fs.writeFileSync(
      path.join(legacyDshDir, "2026-11.md"),
      "# legacy-dsh/2026-11\n- **user**: 去看 [待办](待做_DSH精简与上下文治理.md)\n" + "a".repeat(600),
      "utf8"
    );
    fs.writeFileSync(
      path.join(legacyHonchoDir, "2025-11.md"),
      "# legacy-honcho/2025-11\n- **user**: 参考 [旧笔记](不存在的笔记.md)\n" + "b".repeat(400),
      "utf8"
    );
    // 隐藏账本与临时文件不应计入容量
    fs.writeFileSync(path.join(archivesDir, ".import-state.json"), "x".repeat(5000), "utf8");
    fs.writeFileSync(path.join(legacyDshDir, "2026-11.md.tmp.999"), "y".repeat(5000), "utf8");

    // 顶层策展文档与 INDEX.md 指向真实存在的文件
    fs.writeFileSync(
      path.join(archivesDir, "curated.md"),
      "# 策展\n查看 [索引](INDEX.md)\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(archivesDir, "INDEX.md"),
      "# 索引\n- [DSH 11月](legacy-dsh/2026-11.md)\n",
      "utf8"
    );

    const directScan = scanLocalArchivePointers([archivesDir]);
    assert.equal(directScan.skippedLegacyDirs.length, 2);
    assert.equal(
      directScan.links.some((l) => l.pointer.includes("待做_DSH精简与上下文治理.md")),
      false
    );

    // 正常容量（远低于 85%）：0 WARN（pointer_integrity 与 capacity 均 PASS）
    const okReport = await runDoctor({
      projectRoot,
      env: { WEBCHAT_HOST: "127.0.0.1" },
      archiveBaseDirs: [path.join(projectRoot, "shared", "butler-read")],
      archiveMaxScanBytes: 1024 * 1024,
      probeNetFn: async () => ({ reachable: false, error: "offline" }),
      probeHttpFn: async () => ({ reachable: false, error: "offline" }),
    });
    const ptrOk = okReport.checks.find((c) => c.id === "archives.pointer_integrity");
    const capOk = okReport.checks.find((c) => c.id === "archives.capacity");
    assert.equal(ptrOk?.status, "PASS");
    assert.equal(capOk?.status, "PASS");
    assert.equal(capOk?.detail?.fileCount, 4);
    assert.equal(capOk?.detail?.legacyVolumeCount, 2);
    assert.equal(capOk?.detail?.legacyDirCount, 2);

    // 接近上限（>= 85%）：archives.capacity 触发 WARN
    const warnCapReport = await runDoctor({
      projectRoot,
      env: { WEBCHAT_HOST: "127.0.0.1" },
      archiveBaseDirs: [path.join(projectRoot, "shared", "butler-read")],
      archiveMaxScanBytes: 1200,
      probeNetFn: async () => ({ reachable: false, error: "offline" }),
      probeHttpFn: async () => ({ reachable: false, error: "offline" }),
    });
    const capWarn = warnCapReport.checks.find((c) => c.id === "archives.capacity");
    assert.equal(capWarn?.status, "WARN");
    assert.match(capWarn?.message || "", />=\s*85%/);

    // 顶层策展文档里写入真实死链：必须被拦截为 WARN
    fs.writeFileSync(
      path.join(archivesDir, "curated.md"),
      "# 策展\n查看 [真死链](does-not-exist-real-dead.md)\n",
      "utf8"
    );
    const deadReport = await runDoctor({
      projectRoot,
      env: { WEBCHAT_HOST: "127.0.0.1" },
      archiveBaseDirs: [path.join(projectRoot, "shared", "butler-read")],
      probeNetFn: async () => ({ reachable: false, error: "offline" }),
      probeHttpFn: async () => ({ reachable: false, error: "offline" }),
    });
    const ptrDead = deadReport.checks.find((c) => c.id === "archives.pointer_integrity");
    assert.equal(ptrDead?.status, "WARN");
    assert.match(ptrDead?.message || "", /does-not-exist-real-dead\.md/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.25 (2): search_archives 32 MiB default, config override, scanTruncated, dateFrom/dateTo, literal hint", async () => {
  assert.equal(DEFAULT_ARCHIVE_MAX_SCAN_BYTES, 32 * 1024 * 1024);

  // config-loader 校验 butler.archiveMaxScanBytes
  assert.equal(
    validateRuntimeConfig(
      makeBaseRuntimeConfig({ butler: { enabled: true, archiveMaxScanBytes: 33554432 } })
    ).ok,
    true
  );
  assert.equal(
    validateRuntimeConfig(
      makeBaseRuntimeConfig({ butler: { enabled: true, archiveMaxScanBytes: 100 } })
    ).ok,
    false
  );
  assert.equal(
    validateRuntimeConfig(
      makeBaseRuntimeConfig({ butler: { enabled: true, archiveMaxScanBytes: 1234.5 } })
    ).ok,
    false
  );

  const tmpDir = makeTempDir("xc-v0225-search-");
  try {
    const readRoot = path.join(tmpDir, "butler-read");
    const archivesDir = path.join(readRoot, "archives");
    const dshDir = path.join(archivesDir, "legacy-dsh");
    fs.mkdirSync(dshDir, { recursive: true });

    // 文件 1：2026-10 会话 + 较大填充
    const octContent = [
      "# legacy-dsh/2026-10",
      "<!-- src:dsh session:session-oct00001 ts_start:2026-10-10T08:00:00Z ts_end:2026-10-10T09:00:00Z -->",
      "## 2026-10-10 | session: session-oct00001",
      "- **user** (2026-10-10T08:00:00Z): 十月讨论了取一个名字的事情 " + "甲".repeat(300),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dshDir, "2026-10.md"), octContent, "utf8");

    // 文件 2：2026-11 会话
    const novContent = [
      "# legacy-dsh/2026-11",
      "<!-- src:dsh session:session-nov00002 ts_start:2026-11-15T10:00:00Z ts_end:2026-11-16T10:00:00Z -->",
      "## 2026-11-15 | session: session-nov00002",
      "- **user** (2026-11-15T10:00:00Z): 十一月又聊起取一个名字，还有独角兽词条 " + "乙".repeat(300),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dshDir, "2026-11.md"), novContent, "utf8");

    // 策展文档：无 ts_start/ts_end 时间戳
    fs.writeFileSync(
      path.join(archivesDir, "curated-notes.md"),
      "# 策展笔记\n这里也提到了取一个名字但没有小节时间戳。\n",
      "utf8"
    );

    let activeLimit = DEFAULT_ARCHIVE_MAX_SCAN_BYTES;
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ archiveMaxScanBytes: activeLimit }),
    });
    const ctx = {
      attachments: [],
      outputDir: path.join(tmpDir, "out"),
      allowedReadDirs: [readRoot],
    };

    // 2a. 字面子串未命中（「取名」不命中「取一个名字」）+ 提示更短核心词
    const missLiteral = await bus.callTool("search_archives", { query: "取名" }, ctx);
    assert.equal(missLiteral.ok, true);
    const missJson = JSON.parse(missLiteral.content);
    assert.equal(missJson.hitCount, 0);
    assert.equal(missJson.scanTruncated, false);
    assert.equal(missJson.maxScanBytes, DEFAULT_ARCHIVE_MAX_SCAN_BYTES);
    assert.match(missJson.hint || "", /连续字面子串/);
    assert.match(missJson.hint || "", /名字/);

    // 2b. 不传日期过滤时策展文档照常扫描命中
    const noFilterRes = await bus.callTool("search_archives", { query: "取一个名字" }, ctx);
    const noFilterJson = JSON.parse(noFilterRes.content);
    assert.equal(noFilterJson.hitCount, 3);

    // 2c. dateFrom / dateTo YYYY-MM 筛选 + 跳过无时间戳策展文档并注明
    const ymRes = await bus.callTool(
      "search_archives",
      { query: "取一个名字", dateFrom: "2026-11", dateTo: "2026-11" },
      ctx
    );
    const ymJson = JSON.parse(ymRes.content);
    assert.equal(ymJson.hitCount, 1);
    assert.match(ymJson.hits[0].file, /2026-11\.md/);
    assert.equal(ymJson.skippedNoTimestampFiles.length, 1);
    assert.match(ymJson.dateFilterNotice || "", /跳过/);

    // 2d. dateFrom / dateTo YYYY-MM-DD 区间筛选
    const ymdHit = await bus.callTool(
      "search_archives",
      { query: "取一个名字", dateFrom: "2026-10-10", dateTo: "2026-10-10" },
      ctx
    );
    assert.equal(JSON.parse(ymdHit.content).hitCount, 1);
    const ymdMiss = await bus.callTool(
      "search_archives",
      { query: "取一个名字", dateFrom: "2026-10-11", dateTo: "2026-10-20" },
      ctx
    );
    assert.equal(JSON.parse(ymdMiss.content).hitCount, 0);

    // 2e. 非法日期格式明确报错
    for (const badArgs of [
      { query: "名字", dateFrom: "2026-13" },
      { query: "名字", dateTo: "2026-02-30" },
      { query: "名字", dateFrom: "2026/11/01" },
      { query: "名字", dateFrom: "2026-12", dateTo: "2026-10" },
    ]) {
      const badRes = await bus.callTool("search_archives", badArgs, ctx);
      assert.equal(badRes.ok, false);
    }

    // 2f. 触及 archiveMaxScanBytes 上限时严禁静默截断，显式返回 scanTruncated/skippedFiles
    activeLimit = 1024;
    const truncMissRes = await bus.callTool("search_archives", { query: "独角兽词条" }, ctx);
    assert.equal(truncMissRes.ok, true);
    const truncMissJson = JSON.parse(truncMissRes.content);
    assert.equal(truncMissJson.hitCount, 0);
    assert.equal(truncMissJson.scanTruncated, true);
    assert.equal(truncMissJson.maxScanBytes, 1024);
    assert.ok(Array.isArray(truncMissJson.skippedFiles) && truncMissJson.skippedFiles.length >= 1);
    assert.match(truncMissJson.scanNotice || "", /字节上限/);
    assert.match(truncMissJson.message || "", /字节上限/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.25 (3): read_archive_range deep jump & short sessionId pagination, parse_document outOfRange & legacy large file guard", async () => {
  const tmpDir = makeTempDir("xc-v0225-range-");
  try {
    const readRoot = path.join(tmpDir, "butler-read");
    const archivesDir = path.join(readRoot, "archives");
    const dshDir = path.join(archivesDir, "legacy-dsh");
    fs.mkdirSync(dshDir, { recursive: true });

    /** @type {string[]} */
    const lines = ["# legacy-dsh/2026-11", ""];
    // 填充前 2500 行（远超 500 行阈值）
    lines.push("<!-- src:dsh session:session-0000aaaa ts_start:2026-11-01T00:00:00Z ts_end:2026-11-01T01:00:00Z -->");
    lines.push("## 2026-11-01 | session: session-0000aaaa");
    for (let i = 0; i < 2500; i += 1) {
      lines.push(`- **user** (2026-11-01T00:00:00Z): 填充行 #${i} 用于模拟超大归档分卷内容`);
    }
    lines.push("");

    const targetMetaLine = lines.length + 1;
    lines.push("<!-- src:dsh session:session-a1b2c3d4-9999-4444 ts_start:2026-11-20T12:00:00Z ts_end:2026-11-20T13:00:00Z -->");
    lines.push("## 2026-11-20 | session: session-a1b2c3d4-9999-4444");
    for (let i = 0; i < 95; i += 1) {
      if (i === 5) {
        lines.push(`- **user** (2026-11-20T12:05:00Z): 这里提到了林青，手机号 ${["138", "1234", "5678"].join("")}`);
      } else if (i === 85) {
        lines.push(`- **assistant** (2026-11-20T12:55:00Z): 第二页里又提到了林青，key=sk-proj-secret1234567890abcd`);
      } else {
        lines.push(`- **user** (2026-11-20T12:10:00Z): 会话 a1b2c3d4 第 ${i} 条`);
      }
    }

    const largeMd = path.join(dshDir, "2026-11.md");
    fs.writeFileSync(largeMd, lines.join("\n") + "\n", "utf8");

    // 额外创建一个小文件验证普通 parse_document 越界
    const smallMd = path.join(archivesDir, "small-note.md");
    fs.writeFileSync(smallMd, "短文档只有几十个字", "utf8");

    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ archiveMaxScanBytes: DEFAULT_ARCHIVE_MAX_SCAN_BYTES }),
    });
    const ctx = {
      attachments: [],
      outputDir: path.join(tmpDir, "out"),
      allowedReadDirs: [readRoot],
    };

    // 3a. 按行号深跳读（包含林青与敏感手机号脱敏 + 自动回溯时间头）
    const lineRes = await bus.callTool(
      "read_archive_range",
      { path: "archives/legacy-dsh/2026-11.md", startLine: targetMetaLine + 5, maxLines: 10 },
      ctx
    );
    assert.equal(lineRes.ok, true);
    const lineJson = JSON.parse(lineRes.content);
    assert.equal(lineJson.startLine, targetMetaLine + 5);
    assert.equal(lineJson.endLine, targetMetaLine + 14);
    assert.equal(lineJson.totalLines, lines.length + 1);
    assert.match(lineJson.sectionHeader, /session-a1b2c3d4-9999-4444/);
    assert.match(lineJson.sectionHeader, /ts_start:2026-11-20T12:00:00Z/);
    assert.match(lineJson.content, /林青/);
    assert.doesNotMatch(lineJson.content, new RegExp(["138", "1234", "5678"].join("")));
    assert.match(lineJson.content, /\[REDACTED:PHONE\]/);
    assert.equal(lineJson.hasMore, true);
    assert.equal(lineJson.nextStartLine, targetMetaLine + 15);

    // 3b. startLine 越界报错（严禁静默返空）
    const lineOob = await bus.callTool(
      "read_archive_range",
      { path: "archives/legacy-dsh/2026-11.md", startLine: lines.length + 999 },
      ctx
    );
    assert.equal(lineOob.ok, false);
    assert.equal(JSON.parse(lineOob.content).outOfRange, true);

    // 3c. 按 8 位短前缀 sessionId 分页读取（无须传 path）
    const sessPage1 = await bus.callTool(
      "read_archive_range",
      { sessionId: "a1b2c3d4", maxLines: 50, offset: 0 },
      ctx
    );
    assert.equal(sessPage1.ok, true);
    const p1 = JSON.parse(sessPage1.content);
    assert.equal(p1.found, true);
    assert.equal(p1.sessionId, "session-a1b2c3d4-9999-4444");
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextOffset, 50);
    assert.match(p1.sectionHeader, /ts_start:2026-11-20T12:00:00Z/);
    assert.match(p1.content, /林青/);
    assert.doesNotMatch(p1.content, new RegExp(["138", "1234", "5678"].join("")));

    const sessPage2 = await bus.callTool(
      "read_archive_range",
      { sessionId: "a1b2c3d4", maxLines: 80, offset: p1.nextOffset },
      ctx
    );
    assert.equal(sessPage2.ok, true);
    const p2 = JSON.parse(sessPage2.content);
    assert.equal(p2.found, true);
    assert.equal(p2.hasMore, false);
    assert.match(p2.content, /第二页里又提到了林青/);
    assert.doesNotMatch(p2.content, /sk-proj-secret1234567890abcd/);

    // 3d. 路径穿越/隐藏账本拒绝
    const travRes = await bus.callTool(
      "read_archive_range",
      { path: "../secret.md", startLine: 1 },
      ctx
    );
    assert.equal(travRes.ok, false);
    fs.writeFileSync(path.join(archivesDir, ".import-state.json"), "{}", "utf8");
    const ledgerRes = await bus.callTool(
      "read_archive_range",
      { path: "archives/.import-state.json", startLine: 1 },
      ctx
    );
    assert.equal(ledgerRes.ok, false);

    // 3e. parse_document offset >= totalChars 返回 outOfRange: true
    const parseOob = await bus.callTool(
      "parse_document",
      { path: smallMd, offset: 5000 },
      ctx
    );
    assert.equal(parseOob.ok, false);
    const parseOobJson = JSON.parse(parseOob.content);
    assert.equal(parseOobJson.outOfRange, true);
    assert.match(parseOobJson.error, /字符偏移而非行号/);
    assert.match(parseOobJson.error, /read_archive_range/);

    // 3f. parse_document 读取 archives/legacy-* 超大文件引导改用 search_archives / read_archive_range
    const parseLarge = await bus.callTool(
      "parse_document",
      { path: largeMd, offset: 0 },
      ctx
    );
    assert.equal(parseLarge.ok, false);
    const parseLargeJson = JSON.parse(parseLarge.content);
    assert.equal(parseLargeJson.tooLargeForParseDocument, true);
    assert.deepEqual(parseLargeJson.recommendedTools, ["search_archives", "read_archive_range"]);
    assert.match(parseLargeJson.error, /read_archive_range/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.25 (4): butler-runner strips/blocks raw tool payloads & records sanitized toolCalls in diagnostics/logs", async () => {
  // 4a. 单测 detectAndStripRawToolPayload
  const strippedXml = detectAndStripRawToolPayload(
    '先查一下\n<function_call name="search_archives">{"query":"私密关键词"}</function_call>'
  );
  assert.equal(strippedXml.detected, true);
  assert.doesNotMatch(strippedXml.cleanText, /function_call|私密关键词/);

  const strippedJson = detectAndStripRawToolPayload(
    '{"name":"search_archives","arguments":{"query":"私密查询词"}}'
  );
  assert.equal(strippedJson.detected, true);
  assert.equal(strippedJson.cleanText, "");

  const strippedAction = detectAndStripRawToolPayload(
    '{"action":"search_archives","query":"私密查询词"}'
  );
  assert.equal(strippedAction.detected, true);
  assert.equal(strippedAction.cleanText, "");

  const tmpDir = makeTempDir("xc-v0225-obs-");
  try {
    const readRoot = path.join(tmpDir, "butler-read");
    const dshDir = path.join(readRoot, "archives", "legacy-dsh");
    fs.mkdirSync(dshDir, { recursive: true });
    fs.writeFileSync(
      path.join(dshDir, "2026-11.md"),
      "<!-- src:dsh session:session-abc12345 ts_start:2026-11-02T00:00:00Z ts_end:2026-11-02T01:00:00Z -->\n## 2026-11-02 | session: session-abc12345\n- **user**: 机密正文内容XYZ和林青\n",
      "utf8"
    );

    const logBuffer = new InMemoryLogBuffer();
    const rawLogs = [];
    const capturingLogger = createCapturingLogger(
      {
        info: (m) => rawLogs.push(String(m)),
        warn: (m) => rawLogs.push(String(m)),
        error: (m) => rawLogs.push(String(m)),
      },
      logBuffer
    );

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [readRoot] }),
      logger: capturingLogger,
    });

    // 4b. ButlerRunner 吐出裸 JSON 且重试后仍吐出裸 JSON -> 受控报错，绝不透传原始 JSON
    let rawTurn = 0;
    const rawFailRunner = new ButlerRunner({
      llmRouter: /** @type {any} */ ({
        complete: async () => {
          rawTurn += 1;
          return {
            content: '{"name":"search_archives","arguments":{"query":"敏感口令sk-proj-999999999999"}}',
            usage: null,
          };
        },
      }),
      mcpBus,
      getRuntimeConfig: () =>
        /** @type {any} */ (
          makeBaseRuntimeConfig({ butler: { enabled: true, maxSteps: 3, allowedReadDirs: [readRoot] } })
        ),
      logger: capturingLogger,
    });
    const rawFailRes = await rawFailRunner.run({ task: "查归档" });
    assert.equal(rawFailRes.ok, false);
    assert.equal(rawFailRes.error, "RAW_TOOL_CALL_PAYLOAD");
    assert.doesNotMatch(rawFailRes.summary, /search_archives|sk-proj/);
    assert.ok(rawFailRes.toolCalls?.some((t) => t.status === "raw_markup_stripped"));
    assert.equal(rawTurn, 2, "should retry once before controlled error");

    // 4c. 端到端 ChatEngine -> ButlerRunner -> search_archives -> diagnostics & logs 脱敏核验
    const secretQuery = "林青";
    let workerStep = 0;
    let chatStep = 0;
    const fakeLlmRouter = {
      complete: async () => {
        workerStep += 1;
        if (workerStep === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "w_tc_1",
                type: "function",
                function: {
                  name: "search_archives",
                  arguments: JSON.stringify({ query: secretQuery }),
                },
              },
            ],
            usage: null,
          };
        }
        return {
          content: "查到了相关历史记录。",
          usage: null,
        };
      },
      streamComplete: async (_profile, _msgs, opts) => {
        chatStep += 1;
        if (chatStep === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c_tc_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "去查一下冷原文" }),
                },
              },
            ],
            usage: { prompt_tokens: 100 },
          };
        }
        const reply = "我帮你翻到了当时那段话。";
        opts?.onRawChunk?.(reply);
        return { content: reply, usage: { prompt_tokens: 120 } };
      },
    };

    const butlerRunner = new ButlerRunner({
      llmRouter: /** @type {any} */ (fakeLlmRouter),
      mcpBus,
      getRuntimeConfig: () =>
        /** @type {any} */ (
          makeBaseRuntimeConfig({ butler: { enabled: true, maxSteps: 4, allowedReadDirs: [readRoot] } })
        ),
      logger: capturingLogger,
    });

    const store = new SessionStore(":memory:");
    const selfInspector = new SelfInspector({
      projectRoot: tmpDir,
      logBuffer,
      store,
    });
    const engine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "alice",
        storage: { dbPath: ":memory:", runtimeConfigPath: "config/runtime.json" },
        persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
        channels: {
          feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
          webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
        },
        ecosystem: { memory: { mode: "read_only", socketPath: "", tokenFile: "", owner: "z", namespace: "n", persona: "z" } },
      }),
      getRuntimeConfig: () =>
        /** @type {any} */ (
          makeBaseRuntimeConfig({ butler: { enabled: true, maxSteps: 4, allowedReadDirs: [readRoot] } })
        ),
      staticPrefixMessages: [{ role: "system", content: "persona" }],
      store,
      rollover: new RolloverCoordinator(store),
      memoryClient: /** @type {any} */ ({
        recall: async () => [],
        recallWithStatus: async () => ({ ok: true, configured: false, items: [] }),
      }),
      llmRouter: /** @type {any} */ (fakeLlmRouter),
      butlerRunner,
      mcpBus,
      selfInspector,
      logger: capturingLogger,
    });
    selfInspector.attachRuntime({ chatEngine: engine });

    const res = await engine.handleInbound({
      eventId: "ev-v0225-obs-1",
      channel: "webchat",
      channelChatId: "chat-1",
      userId: "alice",
      text: "帮我查旧记录",
      timestamp: Date.now(),
    });
    assert.equal(res.status, "handled");
    assert.ok(Array.isArray(res.diagnostics?.toolCalls));
    const saTrace = res.diagnostics.toolCalls.find((t) => t.toolName === "search_archives");
    assert.ok(saTrace);
    assert.equal(saTrace.status, "ok");
    assert.equal(typeof saTrace.durationMs, "number");
    assert.equal(saTrace.queryLength, secretQuery.length);
    assert.equal(saTrace.hitCount, 1);

    const traceStr = JSON.stringify(res.diagnostics.toolCalls);
    assert.doesNotMatch(traceStr, /林青|机密正文内容XYZ|sk-proj/);

    const logsRes = selfInspector.inspect({ action: "logs", query: "search_archives", limit: 20 });
    assert.equal(logsRes.ok, true);
    assert.ok(logsRes.items.length >= 1);
    const logItem = logsRes.items.find((i) => i.tag === "butler/tool-call");
    assert.ok(logItem);
    const parsedLogMsg = JSON.parse(logItem.message);
    assert.equal(parsedLogMsg.toolName, "search_archives");
    assert.equal(parsedLogMsg.status, "ok");
    assert.equal(parsedLogMsg.queryLength, 2);
    assert.equal(parsedLogMsg.hitCount, 1);
    assert.equal(typeof parsedLogMsg.durationMs, "number");
    assert.doesNotMatch(JSON.stringify(logsRes.items), /林青|机密正文内容XYZ|sk-proj/);
    assert.ok(rawLogs.some((l) => l.startsWith("[butler/tool-call] ") && !l.includes("林青")));

    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.25 (5): import-legacy-archive permissions (0750/0640) & opt-in --strip-framework-noise", () => {
  assert.equal(parseImportArgs(["--strip-framework-noise"]).stripFrameworkNoise, true);
  assert.equal(parseImportArgs([]).stripFrameworkNoise, false);

  // 跨平台校验 chmodSafeSync 传参
  const chmodCalls = [];
  chmodSafeSync("/tmp/fake-dir", 0o750, (p, m) => chmodCalls.push({ p, m }));
  chmodSafeSync("/tmp/fake-file", 0o640, (p, m) => chmodCalls.push({ p, m }));
  assert.deepEqual(chmodCalls, [
    { p: "/tmp/fake-dir", m: 0o750 },
    { p: "/tmp/fake-file", m: 0o640 },
  ]);

  const tmpDir = makeTempDir("xc-v0225-import-");
  try {
    const inputDir = path.join(tmpDir, "in");
    const targetDir1 = path.join(tmpDir, "arc-default");
    const targetDir2 = path.join(tmpDir, "arc-stripped");
    fs.mkdirSync(inputDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: "session", id: "session-noise-01", time: 1760000000000 }),
      // 5 类开头锚定注入伪用户消息
      JSON.stringify({ type: "user/message", seq: 1, time: 1760000001000, data: { id: "n1", role: "user", content: "The approval policy changed from ask to never." } }),
      JSON.stringify({ type: "user/message", seq: 2, time: 1760000002000, data: { id: "n2", role: "user", content: "This is an automatically generated checkpoint for context." } }),
      JSON.stringify({ type: "user/message", seq: 3, time: 1760000003000, data: { id: "n3", role: "user", content: "<goal_round>\nRound 3 summary" } }),
      JSON.stringify({ type: "user/message", seq: 4, time: 1760000004000, data: { id: "n4", role: "user", content: "Team message from leader: please proceed." } }),
      JSON.stringify({ type: "user/message", seq: 5, time: 1760000005000, data: { id: "n5", role: "user", content: "Agent worker-2 sent a message: task finished" } }),
      // 真实对话：正文中间引用了同类短语（严禁误删！）
      JSON.stringify({ type: "user/message", seq: 6, time: 1760000006000, data: { id: "u1", role: "user", content: "我刚才日志里看到 The approval policy changed from ask to never，还看到 <goal_round> 和 Agent x sent a message: ok" } }),
      // assistant 侧消息即便开头匹配也不应被 user 噪声过滤误删
      JSON.stringify({ type: "assistant/message", seq: 7, time: 1760000007000, data: { message: { id: "a1", role: "assistant", content: "Team message from my perspective is normal text." } } }),
    ];
    fs.writeFileSync(path.join(inputDir, "session.v4.jsonl"), lines.join("\n") + "\n", "utf8");

    // 5a. 默认不开启 --strip-framework-noise：--dry-run 汇报 potentialFrameworkNoiseCount
    const dryRes = runLegacyArchiveImport({ input: inputDir, target: targetDir1, apply: false });
    assert.equal(dryRes.frameworkNoiseSkipped, 0);
    assert.equal(dryRes.potentialFrameworkNoiseCount, 5);
    assert.equal(dryRes.importedRecords, 7);

    // 默认 apply 仍保留全部 7 条（向后兼容）
    const defaultApply = runLegacyArchiveImport({ input: inputDir, target: targetDir1, apply: true });
    assert.equal(defaultApply.importedRecords, 7);
    assert.equal(defaultApply.frameworkNoiseSkipped, 0);
    assert.equal(defaultApply.potentialFrameworkNoiseCount, 5);

    // 5b. 开启 stripFrameworkNoise: true：跳过 5 类开头锚定注入，保留中间引用与助手消息
    const stripRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDir2,
      apply: true,
      stripFrameworkNoise: true,
    });
    assert.equal(stripRes.frameworkNoiseSkipped, 5);
    assert.equal(stripRes.importedRecords, 2);
    assert.deepEqual(stripRes.frameworkNoiseHits, {
      approval_policy_changed: 1,
      auto_generated_checkpoint: 1,
      goal_round_tag: 1,
      team_message_from: 1,
      agent_sent_message: 1,
    });

    const volPath = path.join(targetDir2, stripRes.volumesTouched[0]);
    const volText = fs.readFileSync(volPath, "utf8");
    assert.match(volText, /我刚才日志里看到 The approval policy changed from ask to never/);
    assert.match(volText, /Team message from my perspective is normal text\./);
    assert.doesNotMatch(volText, /automatically generated checkpoint/);
    assert.doesNotMatch(volText, /Round 3 summary/);
    assert.doesNotMatch(volText, /Team message from leader/);
    assert.doesNotMatch(volText, /Agent worker-2 sent a message/);

    // POSIX 下严格验证 0750 / 0640 权限
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(targetDir2).mode & 0o777, 0o750);
      assert.equal(fs.statSync(path.join(targetDir2, "legacy-dsh")).mode & 0o777, 0o750);
      assert.equal(fs.statSync(volPath).mode & 0o777, 0o640);
      assert.equal(fs.statSync(path.join(targetDir2, "INDEX.md")).mode & 0o777, 0o640);
      assert.equal(fs.statSync(path.join(targetDir2, ".import-state.json")).mode & 0o777, 0o640);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.25 (6): pack-soul --include-archives + restore-soul roundtrip includes .import-state.json and skips *.tmp*", async () => {
  const tmpDir = makeTempDir("xc-v0225-soul-");
  try {
    const projDir = path.join(tmpDir, "proj");
    const dataDir = path.join(projDir, "data");
    const archivesDir = path.join(projDir, "archives");
    const dshDir = path.join(archivesDir, "legacy-dsh");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(dshDir, { recursive: true });

    const dbPath = path.join(dataDir, "agent.sqlite");
    const store = new SessionStore(dbPath);
    store.close();

    const fVol = path.join(dshDir, "2026-11.md");
    const fIndex = path.join(archivesDir, "INDEX.md");
    const fNotes = path.join(archivesDir, "LEGACY-NOTES.md");
    const fState = path.join(archivesDir, ".import-state.json");
    const fTmp1 = path.join(dshDir, "2026-11.md.tmp.12345");
    const fTmp2 = path.join(archivesDir, "scratch.tmp");
    const fHiddenOther = path.join(archivesDir, ".DS_Store");

    fs.writeFileSync(fVol, "# legacy-dsh/2026-11\n历史原文\n", "utf8");
    fs.writeFileSync(fIndex, "# 索引\n", "utf8");
    fs.writeFileSync(fNotes, "# 说明\n", "utf8");
    fs.writeFileSync(fState, JSON.stringify({ version: 1, volumeChecksums: {} }, null, 2) + "\n", "utf8");
    fs.writeFileSync(fTmp1, "tmp file must be excluded", "utf8");
    fs.writeFileSync(fTmp2, "tmp file 2 must be excluded", "utf8");
    fs.writeFileSync(fHiddenOther, "hidden file must be excluded", "utf8");

    const outBundle = path.join(tmpDir, "soul-with-arc.tar.gz");
    const packRes = await packSoul({
      projectRoot: projDir,
      dbPath,
      outPath: outBundle,
      includeArchivesDir: archivesDir,
      noEncrypt: true,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(packRes.archivesIncluded, true);
    assert.equal(packRes.archivesFileCount, 4);

    const arcManifestEntries = packRes.manifest.files.filter((f) => f.category === "archives");
    const arcBundlePaths = arcManifestEntries.map((f) => f.bundlePath).sort();
    assert.deepEqual(arcBundlePaths, [
      "archives/.import-state.json",
      "archives/INDEX.md",
      "archives/LEGACY-NOTES.md",
      "archives/legacy-dsh/2026-11.md",
    ]);

    // 校验 manifest SHA-256 与源一致
    const expectedMap = {
      "archives/legacy-dsh/2026-11.md": computeSha256File(fVol),
      "archives/INDEX.md": computeSha256File(fIndex),
      "archives/LEGACY-NOTES.md": computeSha256File(fNotes),
      "archives/.import-state.json": computeSha256File(fState),
    };
    for (const entry of arcManifestEntries) {
      assert.equal(entry.sha256, expectedMap[entry.bundlePath]);
    }

    const restoreTarget = path.join(tmpDir, "restored");
    const restoreRes = await restoreSoul({
      bundlePath: outBundle,
      targetDir: restoreTarget,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.archivesIncluded, true);
    assert.equal(restoreRes.archivesFileCount, 4);

    for (const [rel, expectedSha] of Object.entries(expectedMap)) {
      const restoredPath = path.join(restoreTarget, ...rel.split("/"));
      assert.ok(fs.existsSync(restoredPath), `missing restored ${rel}`);
      assert.equal(computeSha256File(restoredPath), expectedSha);
      if (process.platform !== "win32") {
        assert.equal(fs.statSync(restoredPath).mode & 0o777, 0o640);
      }
    }
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(restoreTarget, "archives")).mode & 0o777, 0o750);
      assert.equal(fs.statSync(path.join(restoreTarget, "archives", "legacy-dsh")).mode & 0o777, 0o750);
    }
    assert.equal(fs.existsSync(path.join(restoreTarget, "archives", "legacy-dsh", "2026-11.md.tmp.12345")), false);
    assert.equal(fs.existsSync(path.join(restoreTarget, "archives", "scratch.tmp")), false);
    assert.equal(fs.existsSync(path.join(restoreTarget, "archives", ".DS_Store")), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
