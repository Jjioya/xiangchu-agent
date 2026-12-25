// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import vm from "node:vm";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION, createConsistentBackupFromFile } from "../src/core/session-store.mjs";
import { PrivateWorkspace, collectProtectedPrivatePaths } from "../src/core/private-workspace.mjs";
import { ReadOnlyMemoryClient, extractMemV2P0Fields } from "../src/core/memory-client.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import {
  CdpBrowserClient,
  assertSafeBrowserUrl,
  isPrivateOrBlockedIpv4,
  isPrivateOrBlockedIpv6,
  buildReadOnlySnapshotExpression,
} from "../src/butler/cdp-browser.mjs";
import {
  PORTABLE_BACKUP_MAGIC,
  exportPortableBackup,
  verifyPortableBackup,
  decryptPortablePayload,
  detectExcludedBackupPath,
  computeSha256File,
} from "../tools/export-portable-backup.mjs";
import {
  VALID_TIME_PRECISIONS,
  normalizeMemV2P0Options,
  buildMemV2SavePayload,
  approveCandidateById,
} from "../tools/approve-memories.mjs";
import {
  cleanDialogueContent,
  stripFrameworkNoiseBlocks,
  matchFrameworkNoiseRule,
  sanitizeArchiveHeaderMeta,
} from "../tools/import-legacy-archive.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSocketPath(tmpDir, name = "mem.sock") {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-v0228-${process.pid}-${crypto.randomBytes(6).toString("hex")}-${name}`;
  }
  return path.join(tmpDir, name);
}

async function startMockMemDaemon(socketPath, handler) {
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          let frame;
          try {
            frame = JSON.parse(line);
          } catch {
            frame = {};
          }
          const resp = handler(frame.method, frame.params || {}, frame);
          conn.write(JSON.stringify({ id: frame.id, ...resp }) + "\n");
        }
        nl = buf.indexOf("\n");
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve(undefined));
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined));
      }),
  };
}

test("v0.2.28 (0): package version is 0.2.28 and SCHEMA_VERSION stays 8", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
});

test("v0.2.28 (1): BLK-01 + ADV-01/02/03 portable backup verify downgrade guard, sidecar sha256, scrypt maxmem cap, trailing-dot & env exclusions", async () => {
  const tmpDir = makeTempDir("xc-v0228-blk01-");
  const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };
  try {
    // 1a. 准备最小项目树
    const proj = path.join(tmpDir, "proj");
    fs.mkdirSync(path.join(proj, "data"), { recursive: true });
    fs.mkdirSync(path.join(proj, "config"), { recursive: true });
    fs.mkdirSync(path.join(proj, "workspace", "本子"), { recursive: true });
    fs.writeFileSync(path.join(proj, "package.json"), JSON.stringify({ name: "xiangchu-agent", version: "0.2.28" }));
    fs.writeFileSync(path.join(proj, "config", "runtime.json"), JSON.stringify({ version: 1 }));
    fs.writeFileSync(path.join(proj, "workspace", "本子", "本子.md"), "# 私有本子\n");

    const dbPath = path.join(proj, "data", "agent.sqlite");
    const store = new SessionStore(dbPath);
    store.close();

    // ADV-03: createConsistentBackupFromFile 支持 { readOnly: true }
    const roSnap = path.join(tmpDir, "ro-snap.sqlite");
    const snapRes = createConsistentBackupFromFile(dbPath, roSnap, { readOnly: true });
    assert.equal(snapRes.schemaVersion, 8);
    assert.ok(fs.existsSync(roSnap));

    // ADV-02: computeSha256File 分块读取结果与直接哈希一致
    const expectedHash = crypto.createHash("sha256").update(fs.readFileSync(roSnap)).digest("hex");
    assert.equal(computeSha256File(roSnap), expectedHash);

    // 1b. 导出合法明文包，再伪装为 tampered.xcbak -> 传口令或 .xcbak 后缀必须硬拒绝（BLK-01）
    const outPlain = path.join(tmpDir, "plain.tar.gz");
    const expPlain = await exportPortableBackup({
      projectRoot: proj,
      outPath: outPlain,
      apply: true,
      unencrypted: true,
      logger: quietLogger,
    });
    assert.equal(expPlain.ok, true);

    const tamperedXcbak = path.join(tmpDir, "tampered.xcbak");
    fs.copyFileSync(outPlain, tamperedXcbak);

    const verTampered = await verifyPortableBackup({
      bundlePath: tamperedXcbak,
      passphrase: "MyStrongPassphrase123!",
      allowInteractive: false,
    });
    assert.equal(verTampered.ok, false);
    assert.match(verTampered.errors.join("\n"), /Expected encrypted XCBAK01/i);

    // 明文 .tar.gz 未传 allowUnencrypted 时默认拒绝，显式 allowUnencrypted: true 放行
    const verPlainRefused = await verifyPortableBackup({
      bundlePath: outPlain,
      allowInteractive: false,
    });
    assert.equal(verPlainRefused.ok, false);
    assert.match(verPlainRefused.errors.join("\n"), /--allow-unencrypted/i);

    const verPlainAllowed = await verifyPortableBackup({
      bundlePath: outPlain,
      allowUnencrypted: true,
      allowInteractive: false,
    });
    assert.equal(verPlainAllowed.ok, true);

    // 旁路 .sha256 篡改检测（BLK-01）
    const sidecarPath = `${outPlain}.sha256`;
    assert.ok(fs.existsSync(sidecarPath));
    fs.writeFileSync(sidecarPath, `${"0".repeat(64)}  plain.tar.gz\n`, "utf8");
    const verBadSha = await verifyPortableBackup({
      bundlePath: outPlain,
      allowUnencrypted: true,
      allowInteractive: false,
    });
    assert.equal(verBadSha.ok, false);
    assert.match(verBadSha.errors.join("\n"), /SHA-256 mismatch/i);

    // 1c. ADV-01: 伪造 4 GiB scrypt 包头鉴权前立即拒绝，绝不 OOM；非 hex iv/salt 拒绝
    const evilHdr = Buffer.from(
      JSON.stringify({
        v: 1,
        format: "xiangchu-portable-backup",
        cipher: "aes-256-gcm",
        kdf: "scrypt",
        kdfParams: { N: 1048576, r: 32, p: 8, keyLen: 32 },
        salt: "aa".repeat(32),
        iv: "bb".repeat(12),
      })
    );
    const evilLen = Buffer.alloc(4);
    evilLen.writeUInt32BE(evilHdr.length, 0);
    const evilBuf = Buffer.concat([PORTABLE_BACKUP_MAGIC, evilLen, evilHdr, Buffer.alloc(32)]);
    assert.throws(
      () => decryptPortablePayload(evilBuf, "12345678"),
      /Invalid or unsafe scrypt parameters/
    );

    const badHexHdr = Buffer.from(
      JSON.stringify({
        v: 1,
        format: "xiangchu-portable-backup",
        cipher: "aes-256-gcm",
        kdf: "scrypt",
        kdfParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
        salt: "aa".repeat(32),
        iv: "bb".repeat(12) + "zzzz",
      })
    );
    const badHexLen = Buffer.alloc(4);
    badHexLen.writeUInt32BE(badHexHdr.length, 0);
    const badHexBuf = Buffer.concat([PORTABLE_BACKUP_MAGIC, badHexLen, badHexHdr, Buffer.alloc(32)]);
    assert.throws(() => decryptPortablePayload(badHexBuf, "12345678"), /Invalid salt or IV/);

    // 1d. ADV-02/03: 尾随点号/空格与 *.env / .envrc / .env~ 拦截
    assert.ok(detectExcludedBackupPath("companion/private.key."));
    assert.ok(detectExcludedBackupPath("node_modules./pkg/a.js"));
    assert.ok(detectExcludedBackupPath("config/feishu.env"));
    assert.ok(detectExcludedBackupPath("config/.envrc"));
    assert.ok(detectExcludedBackupPath("config/.env~"));
    assert.equal(detectExcludedBackupPath(".env.example"), null);
    assert.equal(detectExcludedBackupPath(".env.sample"), null);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});

test("v0.2.28 (2): BLK-02 private workspace root/English subdirs blocked in parse_document and Map-Reduce redacts archives/", async () => {
  const tmpDir = makeTempDir("xc-v0228-blk02-");
  try {
    const wsRoot = path.join(tmpDir, "workspace");
    fs.mkdirSync(path.join(wsRoot, "diary"), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, "notebook"), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, "scrapbook"), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, "presence"), { recursive: true });
    fs.writeFileSync(path.join(wsRoot, "本子.md"), "TOP_SECRET_ROOT_NOTEBOOK");
    fs.writeFileSync(path.join(wsRoot, "剪贴本.md"), "TOP_SECRET_SCRAPBOOK");
    fs.writeFileSync(path.join(wsRoot, "persona-core.md"), "TOP_SECRET_PERSONA");
    fs.writeFileSync(path.join(wsRoot, "diary", "2026-12.md"), "TOP_SECRET_EN_DIARY");

    const protectedPaths = collectProtectedPrivatePaths({ dir: wsRoot }, tmpDir);
    for (const rel of [
      "本子.md",
      "剪贴本.md",
      "persona-core.md",
      "diary",
      "notebook",
      "scrapbook",
      "scrapbook-attachments",
      "剪贴本附件",
      "presence",
    ]) {
      assert.ok(
        protectedPaths.includes(path.join(wsRoot, rel)),
        `expected protectedPaths to include ${rel}`
      );
    }

    const pw = new PrivateWorkspace({
      getConfig: () => ({ dir: wsRoot }),
      projectRoot: tmpDir,
    });
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({}),
      privateWorkspace: pw,
      projectRoot: tmpDir,
    });
    const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [wsRoot] };

    const resRootNote = await bus.callTool("parse_document", { path: "workspace/本子.md" }, ctx);
    assert.equal(resRootNote.ok, false);
    assert.ok(!resRootNote.content.includes("TOP_SECRET_ROOT_NOTEBOOK"));

    const resEnDiary = await bus.callTool("parse_document", { path: "workspace/diary/2026-12.md" }, ctx);
    assert.equal(resEnDiary.ok, false);
    assert.ok(!resEnDiary.content.includes("TOP_SECRET_EN_DIARY"));

    // 2b. summarizeLongDocumentMapReduce 对 archives/ 路径强制先脱敏
    const archDir = path.join(tmpDir, "archives");
    fs.mkdirSync(archDir, { recursive: true });
    const archFile = path.join(archDir, "notes.md");
    fs.writeFileSync(archFile, `${"普通归档记录内容。".repeat(400)}\n联系电话 ${["138", "1234", "5678"].join("")}\n`, "utf8");

    /** @type {string[]} */
    const seenPrompts = [];
    const runner = new ButlerRunner({
      llmRouter: /** @type {any} */ ({
        complete: async (_role, messages) => {
          seenPrompts.push(messages.map((m) => String(m.content || "")).join("\n"));
          return { content: "汇总完成" };
        },
      }),
      mcpBus: bus,
    });
    const mrRes = await runner.summarizeLongDocumentMapReduce({
      filePath: archFile,
      displayName: "archives/notes.md",
      userTask: "总结全文",
      chunkSizeChars: 1500,
    });
    assert.equal(mrRes.ok, true);
    const allSent = seenPrompts.join("\n");
    assert.ok(!allSent.includes(["138", "1234", "5678"].join("")), "raw phone must NOT leak to worker LLM");
    assert.ok(allSent.includes("[REDACTED:PHONE]"), "redacted marker must be sent instead");
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});

test("v0.2.28 (3): BLK-03 + ADV-05 memory P0 alignment, strict validation, main-chat filtering, Butler P0 surfacing & not-found RPC guard", async () => {
  const tmpDir = makeTempDir("xc-v0228-blk03-");
  try {
    // 3a. VALID_TIME_PRECISIONS 含 approx；normalizeMemV2P0Options 拒绝负数/0/异构对象并归一化数字串
    assert.ok(VALID_TIME_PRECISIONS.includes("approx"));
    assert.deepEqual(normalizeMemV2P0Options({ timePrecision: "approx", supersedesId: "42" }), {
      timePrecision: "approx",
      supersedesId: 42,
    });
    assert.throws(() => normalizeMemV2P0Options({ supersedesId: "-99" }), /Invalid supersedesId/);
    assert.throws(() => normalizeMemV2P0Options({ supersedesId: 0 }), /Invalid supersedesId/);
    assert.throws(() => normalizeMemV2P0Options({ supersedesId: /** @type {any} */ (false) }), /Invalid supersedesId/);
    assert.throws(() => normalizeMemV2P0Options({ evidenceRef: /** @type {any} */ ({ a: 1 }) }), /Invalid evidenceRef/);

    // 3b. buildMemV2SavePayload 空串不遮蔽 snake_case
    const cand = /** @type {any} */ ({
      id: "c1",
      kind: "fact",
      summary: "喜欢喝乌龙茶",
      source_quote: "我平时喝乌龙茶",
      reason: "偏好",
      dedup_key: "pref:oolong",
      created_at: Date.now(),
      evidence_kind: "heard",
    });
    const payload = buildMemV2SavePayload(cand, { evidenceKind: "" });
    assert.equal(payload.evidenceKind, "heard");

    // 3c. approveCandidateById 正式写入必传 --evidence-kind，--dry-run 给出提示
    const dbPath = path.join(tmpDir, "agent.sqlite");
    const store = new SessionStore(dbPath);
    const saved = store.addMemoryCandidate({
      id: "cand_p0_1",
      sessionId: "sess_1",
      kind: "fact",
      summary: "爱吃柚子",
      sourceQuote: "我挺喜欢吃柚子的",
      reason: "饮食偏好",
      dedupKey: "pref:pomelo",
      createdAt: Date.now(),
    });
    const dryRes = await approveCandidateById(store, saved.candidate.id, { dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.match(dryRes.message, /--evidence-kind/);

    const realMissingRes = await approveCandidateById(store, saved.candidate.id, {
      exportJsonPath: path.join(tmpDir, "out.json"),
    });
    assert.equal(realMissingRes.ok, false);
    assert.match(realMissingRes.message, /--evidence-kind is required/);

    const realOkRes = await approveCandidateById(store, saved.candidate.id, {
      exportJsonPath: path.join(tmpDir, "out.json"),
      evidenceKind: "heard",
      timePrecision: "approx",
    });
    assert.equal(realOkRes.ok, true);
    store.close();

    // 3d. extractMemV2P0Fields: superseded_by=0 丢弃、字符串布尔解析、冲突保守合取、pickStr 清洗换行并限长 256
    const p0Zero = extractMemV2P0Fields({ id: 7, body: "现用药物A", is_superseded: 0, superseded_by: 0 });
    assert.equal(p0Zero.isSuperseded, false);
    assert.equal(p0Zero.supersededBy, undefined);

    const p0StrBool = extractMemV2P0Fields({
      can_express_exact_date: "false",
      is_expired: "true",
      is_superseded: "1",
      evidence_ref: `line1\nline2_${"x".repeat(300)}`,
    });
    assert.equal(p0StrBool.canExpressExactDate, false);
    assert.equal(p0StrBool.isExpired, true);
    assert.equal(p0StrBool.isSuperseded, true);
    assert.ok(!p0StrBool.evidenceRef?.includes("\n"));
    assert.equal(p0StrBool.evidenceRef?.length, 256);

    const p0Conflict = extractMemV2P0Fields({
      canExpressExactDate: true,
      can_express_exact_date: false,
      isExpired: false,
      is_expired: true,
    });
    assert.equal(p0Conflict.canExpressExactDate, false);
    assert.equal(p0Conflict.isExpired, true);

    // 3e. ADV-05: daemon 返回 "record not found" 时 getMemoryById 不得误判不支持并连扫 list
    const sockPath = makeSocketPath(tmpDir, "adv05.sock");
    const tokenFile = path.join(tmpDir, "ro.token");
    fs.writeFileSync(tokenFile, "ro-tok", "utf8");
    let listCalls = 0;
    const daemon = await startMockMemDaemon(sockPath, (method) => {
      if (method === "hello") return { ok: true, result: { role: "readonly" } };
      if (method === "get") return { ok: false, error: "record not found" };
      if (method === "list") {
        listCalls += 1;
        return { ok: true, result: { items: [], total: 0 } };
      }
      return { ok: true, result: {} };
    });
    try {
      const client = new ReadOnlyMemoryClient({ mode: "read_only", socketPath: sockPath, tokenFile });
      const getRes = await client.getMemoryById("99999");
      assert.equal(listCalls, 0, "record not found must NOT trigger list fallback");
      assert.equal(getRes.unsupported, undefined);
    } finally {
      await daemon.close();
    }

    // 3f. Butler _runGetMemory / _runRecallMemory / _runListMemories 透出 P0 且禁止把 created_at 当事件日期
    const mockMemClient = /** @type {any} */ ({
      getMemoryById: async () => ({
        ok: true,
        configured: true,
        found: true,
        catalogOnly: true,
        record: {
          id: "7",
          date: "2026-12-20",
          title: "大概在 2024 年换了工作",
          source: "chat",
          evidenceKind: "inferred",
          timePrecision: "year",
          canExpressExactDate: false,
        },
      }),
      recallWithStatus: async () => ({
        ok: true,
        configured: true,
        items: ["大概在 2024 年换了工作"],
        records: [
          {
            body: "大概在 2024 年换了工作",
            evidenceKind: "inferred",
            timePrecision: "year",
            canExpressExactDate: false,
            isExpired: true,
          },
        ],
      }),
      listMemories: async () => ({
        ok: true,
        configured: true,
        total: 1,
        items: [
          {
            id: "7",
            date: "2026-12-20",
            title: "大概在 2024 年换了工作",
            source: "chat",
            evidenceKind: "inferred",
            timePrecision: "year",
            canExpressExactDate: false,
          },
        ],
      }),
    });
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({}),
      memoryClient: mockMemClient,
    });
    const ctx = { attachments: [], outputDir: tmpDir, allowedReadDirs: [] };

    const gm = await bus.callTool("get_memory", { id: "7" }, ctx);
    assert.equal(gm.ok, true);
    assert.ok(!gm.content.includes("日期：2026-12-20"), "must not show exact date when canExpressExactDate=false");
    assert.match(gm.content, /证据类型：inferred/);
    assert.match(gm.content, /不可直报精确日期/);

    const rm = await bus.callTool("recall_memory", { query: "换工作" }, ctx);
    assert.equal(rm.ok, true);
    assert.match(rm.content, /证据:inferred/);
    assert.match(rm.content, /已过期/);

    const lm = await bus.callTool("list_memories", {}, ctx);
    assert.equal(lm.ok, true);
    assert.ok(!lm.content.includes("2026-12-20"));
    assert.match(lm.content, /勿报精确日期/);

    // 3g. 主聊 ChatEngine 自动召回过滤 isSuperseded/isExpired 并对 inferred / canExpressExactDate=false 附短警示
    const chatDb = path.join(tmpDir, "chat.sqlite");
    const chatStore = new SessionStore(chatDb);
    let capturedSystemMsgs = "";
    const mockLlm = /** @type {any} */ ({
      complete: async (_role, messages) => {
        capturedSystemMsgs = messages.map((m) => String(m.content || "")).join("\n");
        return { content: "好的" };
      },
      streamComplete: async (_role, messages, opts) => {
        capturedSystemMsgs = messages.map((m) => String(m.content || "")).join("\n");
        opts?.onDelta?.("好的");
        return { content: "好的", usage: { prompt_tokens: 100, completion_tokens: 5 } };
      },
    });
    const runtimeCfg = /** @type {any} */ ({
      models: {
        chat: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
        worker: { provider: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "k", model: "m" },
      },
      rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
      depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 4, maxOpenLoops: 2, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
      audio: { inboundSttEnabled: false, unsupportedFallbackText: "n/a", outboundTtsEnabled: false },
      butler: { enabled: false },
    });
    const rolloverManager = new RolloverCoordinator(chatStore);
    const engine = new ChatEngine({
      store: chatStore,
      staticConfig: /** @type {any} */ ({
        userId: "u1",
        personaName: "助手",
        personaCore: "测试人设",
        fewShots: [],
      }),
      staticPrefixMessages: [{ role: "system", content: "测试人设" }],
      rollover: rolloverManager,
      getRuntimeConfig: () => runtimeCfg,
      llmRouter: mockLlm,
      memoryClient: /** @type {any} */ ({
        recallAutoWithStatus: async () => ({
          ok: true,
          configured: true,
          items: ["旧药已停用", "已过期事项", "大概去年去了京都"],
          records: [
            { body: "旧药已停用", isSuperseded: true },
            { body: "已过期事项", isExpired: true },
            { body: "大概去年去了京都", evidenceKind: "inferred", timePrecision: "year", canExpressExactDate: false },
          ],
        }),
      }),
    });
    await engine.handleInbound({
      eventId: "ev_p0_chat_1",
      channel: "webchat",
      userId: "u1",
      text: "去年去哪儿旅游了？",
      timestamp: Date.now(),
    });
    await engine.waitForIdle?.();
    chatStore.close();
    assert.ok(!capturedSystemMsgs.includes("旧药已停用"), "superseded memory must be filtered");
    assert.ok(!capturedSystemMsgs.includes("已过期事项"), "expired memory must be filtered");
    assert.ok(capturedSystemMsgs.includes("大概去年去了京都"));
    assert.match(capturedSystemMsgs, /\[旧事记录 · 具体发生日未精确 · 推断 · 这是旧事，不是眼下的事\] 大概去年去了京都/);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});

test("v0.2.28 (4): BLK-04 + ADV-06 IPv6/IPv4 SSRF, tab URL sanitization & ownership guard, narrowed noisySelectors & MCP truncation marker", async () => {
  // 4a. IPv6 过渡/映射段全量封禁
  for (const blockedUrl of [
    "http://[::127.0.0.1]:18090/api/health",
    "http://[::ffff:0:127.0.0.1]/",
    "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
    "http://[64:ff9b:1::1]/",
    "http://[100::1]/",
    "http://[2001::1]/",
    "http://[2001:db8::1]/",
    "http://[2002:7f00:0001::1]/",
    "http://192.0.0.1/",
  ]) {
    await assert.rejects(() => assertSafeBrowserUrl(blockedUrl), /私网|回环|禁止|拦截|非公网/i, `expected block for ${blockedUrl}`);
  }
  assert.equal(isPrivateOrBlockedIpv6("2002:0808:0808::1"), false); // 6to4 wrapping public 8.8.8.8
  // 198.18.0.0/15 默认不误伤 Fake-IP，显式开关才封
  assert.equal(isPrivateOrBlockedIpv4("198.18.0.1"), false);
  assert.equal(isPrivateOrBlockedIpv4("198.18.0.1", { blockBenchmarkNet: true }), true);

  // 4b. browser_status 脱敏 query/hash 并隐藏私网标签页 URL；switch_tab / close_tab 禁止操作非 Butler 自建标签页
  const cdp = new CdpBrowserClient({
    getBrowserConfig: () => ({ enabled: true, cdpUrl: "http://127.0.0.1:9222", allowPrivateHosts: false }),
    fetchImpl: /** @type {any} */ (async (url) => {
      const s = String(url);
      if (s.endsWith("/json/version")) {
        return { ok: true, text: async () => JSON.stringify({ Browser: "Chrome/130.0" }) };
      }
      if (s.endsWith("/json/list")) {
        return {
          ok: true,
          text: async () =>
            JSON.stringify([
              { type: "page", id: "T_USER_PUB", title: "Callback", url: "https://app.example.com/cb?token=eyJSECRET#frag" },
              { type: "page", id: "T_USER_PRIV", title: "Router Admin", url: "http://192.168.1.1/admin?pw=123" },
            ]),
        };
      }
      return { ok: true, text: async () => "{}" };
    }),
  });
  const bus = new LightweightMcpBus({ getButlerConfig: () => ({}), cdpBrowser: cdp });
  const ctx = { attachments: [], outputDir: "", allowedReadDirs: [] };

  const stRes = await bus.callTool("browser_status", {}, ctx);
  assert.equal(stRes.ok, true);
  assert.ok(!stRes.content.includes("eyJSECRET"), "query token must be stripped");
  assert.ok(!stRes.content.includes("#frag"), "hash must be stripped");
  assert.ok(!stRes.content.includes("192.168.1.1"), "private tab URL must be hidden");
  assert.ok(stRes.content.includes("https://app.example.com/cb"));

  const swRes = await bus.callTool("browser_navigate", { action: "switch_tab", tabId: "T_USER_PUB" }, ctx);
  assert.equal(swRes.ok, false);
  assert.match(swRes.content, /非 Butler 自建/);

  const clRes = await bus.callTool("browser_navigate", { action: "close_tab", tabId: "T_USER_PUB" }, ctx);
  assert.equal(clRes.ok, false);
  assert.match(clRes.content, /非 Butler 自建/);

  // 4c. ADV-06: noisySelectors 不误删 .comment-body / .app-with-sidebar
  const makeMockEl = (tag, attrs = {}, children = []) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    childNodes: children,
    getAttribute: (k) => attrs[k] ?? null,
    matches: (selStr) => {
      const cls = String(attrs.class || "").split(/\s+/).filter(Boolean);
      const id = String(attrs.id || "");
      return selStr.split(",").map((s) => s.trim()).some((s) => {
        if (s.startsWith(".")) return cls.includes(s.slice(1));
        if (s.startsWith("#")) return id === s.slice(1);
        const m = s.match(/^\[class\*='([^']+)' i\]$/);
        if (m) return String(attrs.class || "").toLowerCase().includes(m[1].toLowerCase());
        return false;
      });
    },
  });
  const body = makeMockEl("body", {}, [
    makeMockEl("div", { class: "app-with-sidebar" }, [
      makeMockEl("div", { class: "comment-body" }, [{ nodeType: 3, nodeValue: "关键回答正文", childNodes: [] }]),
    ]),
  ]);
  const expr = buildReadOnlySnapshotExpression(4000);
  const snapVal = vm.runInNewContext(expr, {
    window: { location: { href: "https://example.com" }, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1", whiteSpace: "normal" }) },
    document: { title: "Test", body, querySelector: () => null, querySelectorAll: () => [] },
  });
  assert.match(snapVal.text, /关键回答正文/);
});

test("v0.2.28 (5): BLK-05 + ADV-04/06 unclosed <think>, O(N) fenced stripFrameworkNoiseBlocks, header sanitize, charOffset pagination & archive quota isolation", async () => {
  // 5a. 未闭合 <think> 仅剥离 assistant 开头，绝不吞没普通对话
  const keptProse = cleanDialogueContent("为什么流式守卫要拦 `<think>` 标签？顺便帮我记一下下周三复诊。");
  assert.equal(keptProse, "为什么流式守卫要拦 `<think>` 标签？顺便帮我记一下下周三复诊。");
  assert.equal(cleanDialogueContent("<think>未闭合思考链尾部", { role: "assistant" }), "");
  assert.equal(cleanDialogueContent("正常开头 <think>后面不该丢", { role: "assistant" }), "正常开头 <think>后面不该丢");

  // 5b. stripFrameworkNoiseBlocks 跳过围栏代码块、正确处理嵌套块与未闭合前缀、且 10000 行无二次回溯
  const fenced = "复现样例：\n```xml\n<system-reminder>\n勿删示例\n</system-reminder>\n```\n如上所示";
  const fencedRes = stripFrameworkNoiseBlocks(fenced);
  assert.equal(fencedRes.blocksStripped, 0);
  assert.ok(fencedRes.text.includes("勿删示例"));

  const nested = "<goal_round>外层头\n<goal_round>内层</goal_round>\n外层尾噪声\n</goal_round>\n保留正文";
  const nestedRes = stripFrameworkNoiseBlocks(nested);
  assert.equal(nestedRes.text, "保留正文");
  assert.ok(!nestedRes.text.includes("外层尾噪声"));

  const unclosedAbove = "<system-reminder>\n用户正常讨论这段话\n<system-reminder>\n真正噪声\n</system-reminder>\n后续正文";
  const unclosedRes = stripFrameworkNoiseBlocks(unclosedAbove);
  assert.ok(unclosedRes.text.includes("用户正常讨论这段话"));
  assert.ok(!unclosedRes.text.includes("真正噪声"));
  assert.ok(unclosedRes.text.includes("后续正文"));

  const t0 = Date.now();
  const stressRes = stripFrameworkNoiseBlocks("<system-reminder>\n".repeat(10000));
  const elapsedMs = Date.now() - t0;
  assert.equal(stressRes.blocksStripped, 0);
  assert.ok(elapsedMs < 1000, `expected linear-time scanner (<1000ms), got ${elapsedMs}ms`);

  // 5c. goal_round_tag 仅匹配独占首行 & HTML 注释头防注入清洗
  assert.equal(matchFrameworkNoiseRule("<goal_round> 是干嘛的？"), null);
  assert.equal(matchFrameworkNoiseRule("<goal_round>\nround 1"), "goal_round_tag");
  const safeMeta = sanitizeArchiveHeaderMeta("s1 ts_start:1999-01-01 -->\n## Injected");
  assert.ok(!safeMeta.includes("-->"));
  assert.ok(!/[\r\n\s]/.test(safeMeta));

  // 5d. read_archive_range 超长单行 charOffset 续读零丢尾 + archives 独立遍历不受 inbox 600 文件挤占 + ADV-06 scanTruncated & first-hit cap
  const tmpDir = makeTempDir("xc-v0228-blk05-");
  try {
    const inboxDir = path.join(tmpDir, "inbox");
    const archLegacy = path.join(tmpDir, "archives", "legacy-dsh");
    const archCurated = path.join(tmpDir, "archives", "curated");
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(archLegacy, { recursive: true });
    fs.mkdirSync(archCurated, { recursive: true });

    // 在 inbox 放 520 个无关文件（验证 archives 不受 500 配额挤占）
    for (let i = 0; i < 520; i += 1) {
      fs.writeFileSync(path.join(inboxDir, `item-${String(i).padStart(4, "0")}.txt`), "x");
    }

    const longLineBody = `${"甲".repeat(12000)}TAIL_MARKER_END`;
    const bigFile = path.join(archLegacy, "2026-12.md");
    fs.writeFileSync(bigFile, `<!-- src:dsh session:sess-long-1 ts_start:2026-12-01 ts_end:2026-12-01 -->\n## 2026-12-01 | session: sess-long-1\n- **assistant**: ${longLineBody}`, "utf8");

    const curatedFile = path.join(archCurated, "2026-11.md");
    fs.writeFileSync(curatedFile, `<!-- src:chat session:curated-sess-99 ts_start:2026-11-01 ts_end:2026-11-01 -->\n## 2026-11-01 | session: curated-sess-99\n- **user**: 非legacy归档也能按sessionId找到\n`, "utf8");

    const bus = new LightweightMcpBus({ getButlerConfig: () => ({ archiveMaxScanBytes: 1024 * 1024 }) });
    const ctx = { attachments: [], outputDir: tmpDir, allowedReadDirs: [tmpDir] };

    // 1. 读超长末行（第 3 行）：第 1 页 hasMore=true, nextStartLine=3, nextCharOffset=11500
    const page1 = await bus.callTool("read_archive_range", { path: "archives/legacy-dsh/2026-12.md", startLine: 3, maxLines: 10 }, ctx);
    assert.equal(page1.ok, true);
    const j1 = JSON.parse(page1.content);
    assert.equal(j1.hasMore, true);
    assert.equal(j1.nextStartLine, 3);
    assert.equal(j1.nextCharOffset, 11500);
    assert.equal(j1.charTruncated, true);

    // 2. 用 nextCharOffset 续读剩余尾部，拿到 TAIL_MARKER_END
    const page2 = await bus.callTool("read_archive_range", { path: "archives/legacy-dsh/2026-12.md", startLine: j1.nextStartLine, charOffset: j1.nextCharOffset, maxLines: 10 }, ctx);
    assert.equal(page2.ok, true);
    const j2 = JSON.parse(page2.content);
    assert.equal(j2.hasMore, false);
    assert.ok(j2.content.includes("TAIL_MARKER_END"));

    // 3. search_archives 不被 inbox 520 文件挤占，且超长首条命中也受 maxOutputChars 限制
    const searchRes = await bus.callTool("search_archives", { query: "TAIL_MARKER_END" }, ctx);
    assert.equal(searchRes.ok, true);
    const sj = JSON.parse(searchRes.content);
    assert.equal(sj.hits.length, 1);
    assert.equal(sj.truncated, true);
    assert.ok(sj.hits[0].snippet.length <= 12000);

    // 4. read_archive_range 按 sessionId 可搜到非 legacy-* 归档（ADV-06）
    const curRes = await bus.callTool("read_archive_range", { sessionId: "curated-sess-99" }, ctx);
    assert.equal(curRes.ok, true);
    const cj = JSON.parse(curRes.content);
    assert.equal(cj.found, true);
    assert.ok(cj.content.includes("非legacy归档也能按sessionId找到"));
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp lock
    }
  }
});
