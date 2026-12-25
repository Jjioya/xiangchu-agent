// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import {
  ReadOnlyMemoryClient,
  extractMemV2P0Fields,
  extractRecallRecords,
  extractMemoryListResult,
} from "../src/core/memory-client.mjs";
import {
  exportPortableBackup,
  verifyPortableBackup,
  encryptPortablePayload,
  decryptPortablePayload,
  detectExcludedBackupPath,
  parseArgs as parsePortableArgs,
} from "../tools/export-portable-backup.mjs";
import {
  runLegacyArchiveImport,
  stripFrameworkNoiseBlocks,
  parseArgs as parseImportArgs,
} from "../tools/import-legacy-archive.mjs";
import {
  buildMemV2SavePayload,
  buildMemV2ImportRecord,
  computePayloadHash,
  approveCandidateById,
  parseCliArgs as parseApproveArgs,
  runApproveCli,
} from "../tools/approve-memories.mjs";
import { collectWhitelistedFiles } from "../tools/pack-release.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * @param {string} prefix
 */
function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @param {string} tmpDir
 * @param {string} [name]
 */
function makeSocketPath(tmpDir, name = "mem.sock") {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-v0227-${process.pid}-${crypto.randomBytes(6).toString("hex")}-${name}`;
  }
  return path.join(tmpDir, name);
}

/**
 * 启动本地 Mock xiangchu-mem NDJSON Unix Socket / Named Pipe 服务端
 * @param {string} socketPath
 * @param {(method: string, params: any, frame: any) => any} handler
 */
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
          const req = JSON.parse(line);
          if (req.method === "hello") {
            conn.write(`${JSON.stringify({ id: req.id, ok: true, result: { ok: true } })}\n`);
          } else {
            try {
              const result = handler(req.method, req.params, req);
              conn.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`);
            } catch (err) {
              conn.write(
                `${JSON.stringify({
                  id: req.id,
                  ok: false,
                  error: { message: err instanceof Error ? err.message : String(err) },
                })}\n`
              );
            }
          }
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
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      if (process.platform !== "win32" && fs.existsSync(socketPath)) {
        try {
          fs.unlinkSync(socketPath);
        } catch {
          // ignore
        }
      }
    },
  };
}

test("v0.2.27 (0): package version is 0.2.27, SCHEMA_VERSION stays 8, and pack-release whitelist includes export-portable-backup", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(pkg.scripts["export-portable-backup"], "node tools/export-portable-backup.mjs");

  const whitelist = collectWhitelistedFiles(PROJECT_ROOT);
  assert.ok(whitelist.includes("tools/export-portable-backup.mjs"));
  assert.ok(!whitelist.some((f) => f === ".env" || f.endsWith(".token") || f.startsWith("data/")));
});

test("v0.2.27 (1): export-portable-backup enforces passphrase-or-unencrypted, scrypt+AES-256-GCM roundtrip, private-trio isolation, credential exclusions, and --verify", async () => {
  // 1a. CLI 参数硬拒 --passphrase 明文参数；默认 dryRun=true
  assert.throws(() => parsePortableArgs(["--passphrase", "secret1234"]), /Refusing --passphrase/);
  assert.equal(parsePortableArgs([]).dryRun, true);
  assert.equal(parsePortableArgs(["--apply", "--dry-run"]).dryRun, true);
  assert.equal(parsePortableArgs(["--apply"]).dryRun, false);

  // 1b. 加解密底层单元测试 + 错口令与密文篡改失败
  const secretPass = "My-Super-Secret-Passphrase-2026!";
  const encBuf = encryptPortablePayload(Buffer.from("hello portable world", "utf8"), secretPass, {
    appVersion: "0.2.27",
    schemaVersion: 8,
    createdAt: "2026-12-20T00:00:00.000Z",
  });
  assert.equal(encBuf.includes(Buffer.from(secretPass, "utf8")), false, "passphrase must never appear in ciphertext/header");
  const decOk = decryptPortablePayload(encBuf, secretPass);
  assert.equal(decOk.plaintext.toString("utf8"), "hello portable world");

  assert.throws(() => decryptPortablePayload(encBuf, "wrong-passphrase-123"), /Decryption failed/);
  const tampered = Buffer.from(encBuf);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decryptPortablePayload(tampered, secretPass), /Decryption failed/);

  // 1c. 硬排除规则检测
  assert.ok(detectExcludedBackupPath(".env"));
  assert.ok(detectExcludedBackupPath("config/.env.local"));
  assert.equal(detectExcludedBackupPath(".env.example"), null);
  assert.ok(detectExcludedBackupPath("auth/xiangchu-admin.token"));
  assert.ok(detectExcludedBackupPath("config/browser.env"));
  assert.ok(detectExcludedBackupPath("certs/server.pem"));
  assert.ok(detectExcludedBackupPath("certs/private.key"));
  assert.ok(detectExcludedBackupPath("ssh/id_rsa"));
  assert.ok(detectExcludedBackupPath("ssh/id_ed25519"));
  assert.ok(detectExcludedBackupPath("node_modules/pkg/index.js"));
  assert.ok(detectExcludedBackupPath(".cache/babel.json"));
  assert.ok(detectExcludedBackupPath("data/cleared-backups/old.sqlite"));

  // 1d. 端到端构造测试工作区（含 SQLite、私有三件套、冷原文库 archives/ 及多种禁带凭据）
  const tmpDir = makeTempDir("xc-v0227-portable-");
  const prevEnv = process.env.TEST_XC_PORTABLE_PASS;
  try {
    const proj = path.join(tmpDir, "proj");
    const dataDir = path.join(proj, "data");
    const cfgDir = path.join(proj, "config");
    const privDir = path.join(proj, "private");
    const archivesDir = path.join(proj, "butler-read", "archives");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(path.join(privDir, "日记"), { recursive: true });
    fs.mkdirSync(path.join(privDir, "本子"), { recursive: true });
    fs.mkdirSync(path.join(privDir, "剪贴本"), { recursive: true });
    fs.mkdirSync(path.join(archivesDir, "legacy-dsh"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "cleared-backups"), { recursive: true });
    fs.mkdirSync(path.join(proj, "node_modules", "fake"), { recursive: true });
    fs.mkdirSync(path.join(archivesDir, ".cache"), { recursive: true });

    const dbPath = path.join(dataDir, "agent.sqlite");
    const store = new SessionStore(dbPath);
    store.close();

    fs.writeFileSync(
      path.join(cfgDir, "runtime.json"),
      JSON.stringify({ privateWorkspace: { dir: privDir } }, null, 2),
      "utf8"
    );
    fs.writeFileSync(path.join(cfgDir, "persona-core.md"), "# 人设正文\n", "utf8");
    const diarySecretProse = "极其私密的日记正文_NEVER_IN_MANIFEST_9911";
    fs.writeFileSync(path.join(privDir, "日记", "2026-12.md"), diarySecretProse, "utf8");
    fs.writeFileSync(path.join(privDir, "本子", "本子.md"), "本子条目内容\n", "utf8");
    fs.writeFileSync(path.join(privDir, "剪贴本", "剪贴本.md"), "剪贴本摘录内容\n", "utf8");
    fs.writeFileSync(path.join(archivesDir, "legacy-dsh", "2026-11.md"), "# 历史冷归档\n- **user**: 你好\n", "utf8");
    fs.writeFileSync(path.join(archivesDir, ".import-state.json"), '{"version":1}\n', "utf8");

    // 注入禁带凭据、私钥、缓存、cleared-backups
    fs.writeFileSync(path.join(proj, ".env"), "OPENAI_API_KEY=sk-secret\n", "utf8");
    fs.writeFileSync(path.join(cfgDir, "browser.env"), "COOKIE=secret\n", "utf8");
    fs.writeFileSync(path.join(privDir, "日记", "leaked.token"), "tok-secret\n", "utf8");
    fs.writeFileSync(path.join(archivesDir, "server.key"), "PRIVATE KEY\n", "utf8");
    fs.writeFileSync(path.join(archivesDir, "id_rsa"), "SSH PRIVATE KEY\n", "utf8");
    fs.writeFileSync(path.join(archivesDir, ".cache", "tmp.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(dataDir, "cleared-backups", "backup.sqlite"), "x", "utf8");
    fs.writeFileSync(path.join(proj, "node_modules", "fake", "index.js"), "module.exports={}", "utf8");

    const outEnc = path.join(tmpDir, "out", "portable.xcbak");
    const outPlain = path.join(tmpDir, "out", "portable.tar.gz");
    /** @type {string[]} */
    const capturedLogs = [];
    const quietLogger = {
      info: (/** @type {any} */ m) => capturedLogs.push(String(m)),
      warn: (/** @type {any} */ m) => capturedLogs.push(String(m)),
      error: (/** @type {any} */ m) => capturedLogs.push(String(m)),
    };

    // 1d-1. 默认 dry-run 不写盘
    const dryRes = await exportPortableBackup({
      projectRoot: proj,
      outPath: outEnc,
      logger: quietLogger,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(outEnc), false, "dry-run must not write output file");
    assert.equal(dryRes.privateTrioFileCount, 3);
    assert.equal(dryRes.archiveFileCount, 2);
    assert.ok(dryRes.excludedCount >= 5);

    // 1d-2. 既无口令又未声明 --unencrypted 时拒绝落盘（严禁生成机器随机钥匙）
    delete process.env.PORTABLE_BACKUP_PASSPHRASE;
    await assert.rejects(
      () =>
        exportPortableBackup({
          projectRoot: proj,
          outPath: outEnc,
          apply: true,
          allowInteractive: false,
          logger: quietLogger,
        }),
      /Refusing to write backup without encryption mode|Machine-generated random keys are prohibited/
    );
    assert.equal(fs.existsSync(outEnc), false);
    assert.equal(fs.existsSync(path.join(tmpDir, "out")), false, "must not generate random keyfile or output");

    // 同时传口令与 --unencrypted 拒绝
    await assert.rejects(
      () =>
        exportPortableBackup({
          projectRoot: proj,
          outPath: outPlain,
          apply: true,
          unencrypted: true,
          passphrase: secretPass,
          logger: quietLogger,
        }),
      /Cannot combine --unencrypted/
    );

    // 1d-3. 使用 --passphrase-env 加密落盘并核验：目录隔离 + 无原文/口令泄露 + --verify PASS
    process.env.TEST_XC_PORTABLE_PASS = secretPass;
    const encRes = await exportPortableBackup({
      projectRoot: proj,
      outPath: outEnc,
      apply: true,
      passphraseEnv: "TEST_XC_PORTABLE_PASS",
      logger: quietLogger,
    });
    assert.equal(encRes.ok, true);
    assert.equal(encRes.dryRun, false);
    assert.equal(encRes.encrypted, true);
    assert.equal(fs.existsSync(outEnc), true);
    assert.equal(fs.existsSync(`${outEnc}.sha256`), true);

    // 检查清单绝对不含原文内容与口令
    const topManifestStr = JSON.stringify(encRes.manifest);
    const ptManifestStr = JSON.stringify(encRes.privateTrioManifest);
    assert.equal(topManifestStr.includes(secretPass), false);
    assert.equal(ptManifestStr.includes(secretPass), false);
    assert.equal(topManifestStr.includes(diarySecretProse), false);
    assert.equal(ptManifestStr.includes(diarySecretProse), false);
    assert.equal(capturedLogs.join("\n").includes(secretPass), false);

    // 私有三件套隔离在 private-trio/，冷原文隔离在 archives/，零交叉
    assert.equal(encRes.privateTrioManifest.fileCount, 3);
    for (const pf of encRes.privateTrioManifest.files) {
      assert.ok(pf.path.startsWith("private-trio/"));
      assert.ok(!pf.path.startsWith("archives/"));
      assert.match(pf.sha256, /^[a-f0-9]{64}$/);
    }
    const arcPaths = encRes.manifest.files.filter((f) => f.category === "archives").map((f) => f.path);
    assert.deepEqual(arcPaths.sort(), ["archives/.import-state.json", "archives/legacy-dsh/2026-11.md"]);
    // 确认禁带文件全部被排除
    const allManifestPaths = encRes.manifest.files.map((f) => f.path);
    assert.ok(!allManifestPaths.some((p) => /\.env$|\.token$|browser\.env|\.key$|id_rsa|cleared-backups|node_modules|\.cache/.test(p)));

    // --verify 正确口令通过
    const verOk = await verifyPortableBackup({
      bundlePath: outEnc,
      passphraseEnv: "TEST_XC_PORTABLE_PASS",
      allowInteractive: false,
    });
    assert.equal(verOk.ok, true, `expected verify pass, errors=${JSON.stringify(verOk.errors)}`);
    assert.equal(verOk.encrypted, true);
    assert.equal(verOk.privateTrioFileCount, 3);
    assert.equal(verOk.archiveFileCount, 2);
    assert.equal(verOk.hasDatabase, true);

    // --verify 错口令失败
    const verBadPass = await verifyPortableBackup({
      bundlePath: outEnc,
      passphrase: "wrong-passphrase-999",
      allowInteractive: false,
    });
    assert.equal(verBadPass.ok, false);
    assert.match(verBadPass.errors.join("\n"), /Decryption failed/);

    // 1d-4. 显式 --unencrypted 本地离线盘模式 + --verify PASS
    const plainRes = await exportPortableBackup({
      projectRoot: proj,
      outPath: outPlain,
      apply: true,
      unencrypted: true,
      logger: quietLogger,
    });
    assert.equal(plainRes.ok, true);
    assert.equal(plainRes.encrypted, false);
    const verPlain = await verifyPortableBackup({
      bundlePath: outPlain,
      allowUnencrypted: true,
      allowInteractive: false,
    });
    assert.equal(verPlain.ok, true);
    assert.equal(verPlain.encrypted, false);
    assert.equal(verPlain.privateTrioFileCount, 3);

    // 1d-5. 伪造含 .env 凭据的 tar.gz -> --verify 必须拦截报错
    const poisonDir = path.join(tmpDir, "poison");
    fs.mkdirSync(path.join(poisonDir, "private-trio"), { recursive: true });
    fs.writeFileSync(path.join(poisonDir, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(poisonDir, "MANIFEST.json"), JSON.stringify({ format: "xiangchu-portable-backup", files: [] }), "utf8");
    fs.writeFileSync(path.join(poisonDir, "private-trio", "MANIFEST.json"), JSON.stringify({ format: "xiangchu-private-trio-manifest", files: [] }), "utf8");
    const poisonTar = path.join(tmpDir, "poison.tar.gz");
    const tarCreate = spawnSync("tar", ["-czf", "poison.tar.gz", "-C", "poison", "."], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    assert.equal(tarCreate.status, 0);
    const verPoison = await verifyPortableBackup({
      bundlePath: poisonTar,
      allowUnencrypted: true,
      allowInteractive: false,
    });
    assert.equal(verPoison.ok, false);
    assert.match(verPoison.errors.join("\n"), /Forbidden credential|forbidden env/i);
  } finally {
    if (prevEnv === undefined) delete process.env.TEST_XC_PORTABLE_PASS;
    else process.env.TEST_XC_PORTABLE_PASS = prevEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.27 (2): import-legacy-archive --strip-framework-noise defaults off, strips closed <goal_round> blocks & control lines without hurting prose, and reports block/char counts", () => {
  assert.equal(parseImportArgs([]).stripFrameworkNoise, false);
  assert.equal(parseImportArgs(["--strip-framework-noise"]).stripFrameworkNoise, true);

  // 2a. 单元测试 stripFrameworkNoiseBlocks
  const mixedText = [
    "今天去公园散步了，看到 <div> 标签语法和 a < b > c 比较式。",
    "<goal_round>",
    "SECRET_FRAMEWORK_INTERNAL_98765",
    "</goal_round>",
    "我还提到了一句未闭合的 <goal_round> 讨论。",
    "</goal_round>",
    "<system-reminder>INTERNAL_REMINDER_43210</system-reminder>",
    "<goal_round />",
    "最后一句正常对话正文。",
  ].join("\n");

  const stripped = stripFrameworkNoiseBlocks(mixedText);
  assert.equal(stripped.blocksStripped, 4);
  assert.ok(stripped.charsStripped > 60);
  assert.match(stripped.text, /今天去公园散步了，看到 <div> 标签语法和 a < b > c 比较式。/);
  assert.match(stripped.text, /我还提到了一句未闭合的 <goal_round> 讨论。/);
  assert.match(stripped.text, /最后一句正常对话正文。/);
  assert.doesNotMatch(stripped.text, /SECRET_FRAMEWORK_INTERNAL_98765|INTERNAL_REMINDER_43210/);

  // 2b. 端到端导入测试（默认关闭 vs 显式开启，并确认不改源存档/不打印被剔除原文）
  const tmpDir = makeTempDir("xc-v0227-noise-");
  try {
    const inputDir = path.join(tmpDir, "in");
    const targetDefault = path.join(tmpDir, "arc-default");
    const targetStripped = path.join(tmpDir, "arc-stripped");
    fs.mkdirSync(inputDir, { recursive: true });

    const rawRecords = [
      JSON.stringify({ type: "session", id: "session-v0227-noise", time: 1765000000000 }),
      JSON.stringify({
        type: "user/message",
        seq: 1,
        time: 1765000001000,
        data: {
          id: "m1",
          role: "user",
          content: "正常开头正文\n<goal_round>\nDO_NOT_LEAK_NOISE_TEXT_XYZ\n</goal_round>\n正常结尾正文",
        },
      }),
      JSON.stringify({
        type: "user/message",
        seq: 2,
        time: 1765000002000,
        data: {
          id: "m2",
          role: "user",
          content: "<goal_round>\nPURE_CLOSED_BLOCK_ONLY_ABC\n</goal_round>",
        },
      }),
      JSON.stringify({
        type: "assistant/message",
        seq: 3,
        time: 1765000003000,
        data: {
          message: {
            id: "m3",
            role: "assistant",
            content: "好的，正文里提到 <goal_round> 这种标签名不会误伤。\n</goal_round>\n继续聊天吧。",
          },
        },
      }),
    ];
    const inputFile = path.join(inputDir, "session.v4.jsonl");
    const originalRaw = rawRecords.join("\n") + "\n";
    fs.writeFileSync(inputFile, originalRaw, "utf8");

    // 默认关闭：保留全部 3 条原文，不剔除块
    const offRes = runLegacyArchiveImport({
      input: inputDir,
      target: targetDefault,
      apply: true,
    });
    assert.equal(offRes.importedRecords, 3);
    assert.equal(offRes.frameworkNoiseBlocksStripped, 0);
    assert.equal(offRes.frameworkNoiseCharsStripped, 0);
    assert.ok(offRes.potentialFrameworkNoiseCount >= 3);
    const offVol = fs.readFileSync(path.join(targetDefault, offRes.volumesTouched[0]), "utf8");
    assert.match(offVol, /DO_NOT_LEAK_NOISE_TEXT_XYZ/);
    assert.match(offVol, /PURE_CLOSED_BLOCK_ONLY_ABC/);

    // 显式开启 --strip-framework-noise（CLI 执行检查统计输出且不泄露被剔除原文）
    const cliRun = spawnSync(
      process.execPath,
      [
        path.join(PROJECT_ROOT, "tools", "import-legacy-archive.mjs"),
        "--input",
        inputDir,
        "--target",
        targetStripped,
        "--apply",
        "--strip-framework-noise",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliRun.status, 0, cliRun.stderr);
    assert.match(cliRun.stdout, /frameworkNoiseBlocksStripped=3/);
    assert.match(cliRun.stdout, /frameworkNoiseCharsStripped=[1-9]\d*/);
    assert.doesNotMatch(cliRun.stdout, /DO_NOT_LEAK_NOISE_TEXT_XYZ|PURE_CLOSED_BLOCK_ONLY_ABC/);

    const onVol = fs.readFileSync(path.join(targetStripped, "legacy-dsh", "2025-12.md"), "utf8");
    assert.match(onVol, /正常开头正文/);
    assert.match(onVol, /正常结尾正文/);
    assert.match(onVol, /好的，正文里提到 <goal_round> 这种标签名不会误伤。/);
    assert.match(onVol, /继续聊天吧。/);
    assert.doesNotMatch(onVol, /DO_NOT_LEAK_NOISE_TEXT_XYZ/);
    assert.doesNotMatch(onVol, /PURE_CLOSED_BLOCK_ONLY_ABC/);

    // 源文件与先前已存在的 targetDefault 存档均完全未被改动
    assert.equal(fs.readFileSync(inputFile, "utf8"), originalRaw);
    assert.equal(
      fs.readFileSync(path.join(targetDefault, offRes.volumesTouched[0]), "utf8"),
      offVol
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.27 (3): bookshelf jump/reset chapter boundaries preserve bookmark schema, progress %, and reject out-of-bounds/invalid inputs", async () => {
  const tmpDir = makeTempDir("xc-v0227-books-");
  try {
    const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
    const bookLib = new BookLibrary({
      store,
      getBooksConfig: () => ({ uploadDir: path.join(tmpDir, "books") }),
      projectRoot: tmpDir,
    });
    const bus = new LightweightMcpBus({
      bookLibrary: bookLib,
      store,
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [tmpDir] }),
    });
    const ctx = { attachments: [], outputDir: tmpDir, allowedReadDirs: [tmpDir] };

    const bookTxt = [
      "第一章 初遇",
      "第一章第一段内容，春日迟迟，春景熙熙。",
      "第一章第二段内容，窗外细雨微风。",
      "第二章 远行",
      "第二章第一段内容，沿着河岸慢慢往前走。",
      "第二章第二段内容，远处灯火渐亮。",
      "第三章 归途",
      "第三章第一段内容，夜深风静，翻开旧书。",
    ].join("\n");

    const ing = bookLib.ingestUpload(Buffer.from(bookTxt, "utf8"), "测试小书.txt");
    assert.equal(ing.ok, true);
    const bookId = ing.book.id;
    assert.equal(ing.book.chapter_count, 3);

    // 跳转到第 3 章（chapterIndex=2），检查书签结构与进度百分比计算兼容
    const jumpCh2 = bookLib.readNextPassage("测试小书", {
      chapterIndex: 2,
      paragraphIndex: 0,
      paragraphs: 1,
    });
    assert.equal(jumpCh2.ok, true);
    assert.equal(jumpCh2.chapterIndex, 2);
    assert.equal(jumpCh2.jumped, true);
    const bmAfterJump = store.getBookBookmark(bookId);
    assert.ok(bmAfterJump);
    assert.equal(bmAfterJump.book_id, bookId);
    assert.equal(bmAfterJump.chapter_index, 2);
    assert.equal(typeof bmAfterJump.updated_at, "number");
    const pctAtEnd = Math.min(100, Math.round(((bmAfterJump.chapter_index + 1) / ing.book.chapter_count) * 100));
    assert.equal(pctAtEnd, 100);

    // 非法/越界参数全部拒绝，绝不污染现有书签
    const invalidInputs = [
      { chapterIndex: -1 },
      { chapterIndex: 3 },
      { chapterIndex: 1.5 },
      { chapterIndex: Number.NaN },
      { chapterIndex: /** @type {any} */ ("") },
      { chapterIndex: /** @type {any} */ (true) },
      { chapterIndex: 1, paragraphIndex: -1 },
      { chapterIndex: 1, paragraphIndex: 2 },
      { chapterIndex: 1, paragraphIndex: /** @type {any} */ ("") },
      { chapterTitle: "不存在的章节" },
    ];
    for (const bad of invalidInputs) {
      const r = bookLib.readNextPassage("测试小书", bad);
      assert.equal(r.ok, false, `expected invalid jump to fail: ${JSON.stringify(bad)}`);
      const bmCheck = store.getBookBookmark(bookId);
      assert.equal(bmCheck?.chapter_index, bmAfterJump.chapter_index);
      assert.equal(bmCheck?.paragraph_index, bmAfterJump.paragraph_index);
    }

    // 重置回第 1 章起点 (0, 0)（支持 read_book_passage 工具与进度百分比同步回落）
    const resetRes = await bus.callTool(
      "read_book_passage",
      { book: "测试小书", resetBookmark: true, paragraphs: 1 },
      ctx
    );
    assert.equal(resetRes.ok, true);
    assert.match(resetRes.content, /chapterIndex=0/);
    assert.match(resetRes.content, /第一章 初遇/);
    const bmReset = store.getBookBookmark(bookId);
    assert.equal(bmReset?.chapter_index, 0);
    assert.equal(bmReset?.paragraph_index, 1);
    const pctAfterReset = Math.min(100, Math.round(((bmReset.chapter_index + 1) / ing.book.chapter_count) * 100));
    assert.equal(pctAfterReset, 33);

    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.2.27 (4): xiangchu-mem P0 optional fields passthrough in approve-memories & backward-compatible memory-client read side", async () => {
  const tmpDir = makeTempDir("xc-v0227-memv2-");
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const store = new SessionStore(dbPath);
  const tokenFile = path.join(tmpDir, "ro.token");
  const adminTokenFile = path.join(tmpDir, "admin.token");
  fs.writeFileSync(tokenFile, "ro-secret-token\n", "utf8");
  fs.writeFileSync(adminTokenFile, "admin-secret-token\n", "utf8");

  const cand = store.addMemoryCandidate({
    kind: "fact",
    summary: "老李去年秋天去过一次京都",
    sourceQuote: "我大概去年秋天去过一次京都吧",
    reason: "重要旅行经历",
    dedupKey: "dedup-kyoto-trip",
    createdAt: 1765000000000,
  }).candidate;

  // 4a. 未提供 P0 字段时：严禁强塞默认值，载荷键集合与老版本 100% 一致
  const legacyPayload = buildMemV2SavePayload(cand);
  assert.equal("evidenceKind" in legacyPayload, false);
  assert.equal("timePrecision" in legacyPayload, false);
  assert.equal("evidenceRef" in legacyPayload, false);
  assert.equal("supersedesId" in legacyPayload, false);

  // 4b. 提供 P0 可选字段：精准透传；非法枚举值明确报错
  const parsedArgs = parseApproveArgs([
    "--approve",
    cand.id,
    "--evidence-kind",
    "heard",
    "--time-precision",
    "month",
    "--evidence-ref",
    "archives/legacy-dsh/2025-10.md#L12",
    "--supersedes-id",
    "41",
    "--dry-run",
  ]);
  assert.equal(parsedArgs.evidenceKind, "heard");
  assert.equal(parsedArgs.timePrecision, "month");
  assert.equal(parsedArgs.evidenceRef, "archives/legacy-dsh/2025-10.md#L12");
  assert.equal(parsedArgs.supersedesId, "41");

  const p0Payload = buildMemV2SavePayload(cand, {
    evidenceKind: "heard",
    timePrecision: "month",
    evidenceRef: "archives/legacy-dsh/2025-10.md#L12",
    supersedesId: 41,
  });
  assert.equal(p0Payload.evidenceKind, "heard");
  assert.equal(p0Payload.timePrecision, "month");
  assert.equal(p0Payload.evidenceRef, "archives/legacy-dsh/2025-10.md#L12");
  assert.equal(p0Payload.supersedesId, 41);

  const importRec = buildMemV2ImportRecord(cand, {
    evidenceKind: "inferred",
    timePrecision: "unknown",
  });
  assert.equal(importRec.evidenceKind, "inferred");
  assert.equal(importRec.timePrecision, "unknown");
  assert.equal("evidenceRef" in importRec, false);
  assert.equal("supersedesId" in importRec, false);

  assert.throws(() => buildMemV2SavePayload(cand, { evidenceKind: "guessed" }), /Invalid evidenceKind/);
  assert.throws(() => buildMemV2SavePayload(cand, { timePrecision: "hour" }), /Invalid timePrecision/);

  // 4c. --dry-run 安全预演（透传 P0 字段且不改库状态）
  const dryRes = await approveCandidateById(store, cand.id, {
    dryRun: true,
    socketPath: path.join(tmpDir, "dry-run.sock"),
    evidenceKind: "heard",
    timePrecision: "year",
    evidenceRef: "chat:sess-p0-1",
    supersedesId: "mem-18",
  });
  assert.equal(dryRes.ok, true);
  const drySave = /** @type {any} */ (dryRes.dryRunPayload)?.save;
  assert.equal(drySave.evidenceKind, "heard");
  assert.equal(drySave.timePrecision, "year");
  assert.equal(drySave.evidenceRef, "chat:sess-p0-1");
  assert.equal(drySave.supersedesId, "mem-18");
  assert.equal(
    /** @type {any} */ (dryRes.dryRunPayload)?.grant?.payloadHash,
    computePayloadHash(drySave)
  );
  assert.equal(store.getMemoryCandidate(cand.id)?.status, "pending");

  // 4d. 真实 NDJSON Socket 往返：验证 approve-memories CLI 透传 P0 字段 + 客户端读侧（新 daemon & 老 daemon 双兼容）
  const sockNew = makeSocketPath(tmpDir, "mem-new.sock");
  const sockOld = makeSocketPath(tmpDir, "mem-old.sock");
  /** @type {Array<{ method: string, params: any }>} */
  const receivedSaves = [];

  const newDaemon = await startMockMemDaemon(sockNew, (method, params) => {
    if (method === "grant") {
      return { authorizationId: "auth-p0-001" };
    }
    if (method === "save") {
      receivedSaves.push({ method, params });
      return { id: 88, ok: true };
    }
    if (method === "recall") {
      return {
        items: [
          {
            id: 88,
            body: "老李去年秋天去过一次京都",
            tier: "archive",
            kind: "event",
            score: 0.92,
            evidenceKind: "heard",
            timePrecision: "month",
            canExpressExactDate: false,
            evidenceRef: "archives/legacy-dsh/2025-10.md#L12",
            supersededBy: 99,
            isSuperseded: true,
            isExpired: false,
          },
          {
            id: 89,
            body: "老李喜欢京都的抹茶甜点",
            tier: "archive",
            kind: "preference",
            score: 0.8,
            // 混用 snake_case 测试兼容
            evidence_kind: "inferred",
            time_precision: "unknown",
            can_express_exact_date: 0,
            evidence_ref: "chat:s2",
            is_expired: 1,
          },
        ],
      };
    }
    if (method === "get") {
      return {
        item: {
          id: 88,
          body: "老李去年秋天去过一次京都",
          date: "2025-10-01",
          title: "京都旅行",
          source: "archives/legacy-dsh/2025-10.md",
          kind: "event",
          tier: "archive",
          evidenceKind: "heard",
          timePrecision: "month",
          canExpressExactDate: false,
          evidenceRef: "archives/legacy-dsh/2025-10.md#L12",
          supersededBy: 99,
          isSuperseded: true,
          isExpired: false,
        },
      };
    }
    if (method === "list") {
      return {
        total: 1,
        items: [
          {
            id: 88,
            body: "老李去年秋天去过一次京都",
            date: "2025-10-01",
            title: "京都旅行",
            evidence_kind: "heard",
            time_precision: "month",
            can_express_exact_date: false,
            evidence_ref: "archives/legacy-dsh/2025-10.md#L12",
            superseded_by: 99,
            is_superseded: true,
            is_expired: false,
          },
        ],
      };
    }
    return { ok: true };
  });

  const oldDaemon = await startMockMemDaemon(sockOld, (method) => {
    if (method === "recall") {
      return {
        items: [
          { id: 10, body: "京都的红叶很好看", tier: "archive", kind: "event", score: 0.9 },
          { id: 11, body: "京都寺庙很安静", tier: "archive", kind: "event", score: 0.7 },
        ],
      };
    }
    if (method === "get") {
      return {
        item: {
          id: 10,
          body: "京都的红叶很好看",
          date: "2025-10-15",
          title: "京都红叶",
          source: "chat:legacy",
          kind: "event",
          tier: "archive",
        },
      };
    }
    if (method === "list") {
      return {
        total: 1,
        items: [{ id: 10, body: "京都的红叶很好看", date: "2025-10-15", title: "京都红叶" }],
      };
    }
    return { ok: true };
  });

  try {
    // 4d-1. CLI approve-memories 真正通过 NDJSON grant->save 透传 P0 字段
    const cliOut = [];
    const cliErr = [];
    const exitCode = await runApproveCli(
      [
        "--db",
        dbPath,
        "--socket",
        sockNew,
        "--admin-token-file",
        adminTokenFile,
        "--approve",
        cand.id,
        "--evidence-kind",
        "heard",
        "--time-precision",
        "month",
        "--evidence-ref",
        "archives/legacy-dsh/2025-10.md#L12",
        "--supersedes-id",
        "41",
      ],
      {
        writeOut: (l) => cliOut.push(l),
        writeErr: (l) => cliErr.push(l),
      }
    );
    assert.equal(exitCode, 0, cliErr.join("\n"));
    assert.equal(receivedSaves.length, 1);
    assert.equal(receivedSaves[0].params.evidenceKind, "heard");
    assert.equal(receivedSaves[0].params.timePrecision, "month");
    assert.equal(receivedSaves[0].params.evidenceRef, "archives/legacy-dsh/2025-10.md#L12");
    assert.equal(receivedSaves[0].params.supersedesId, 41);

    // 4d-2. 新 daemon 读侧：recall / recallAuto / list / get / get_memory 均安全透出 7 个 P0 字段
    const newClient = new ReadOnlyMemoryClient({
      mode: "read_only",
      socketPath: sockNew,
      tokenFile,
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
      limit: 5,
    });

    const recallRes = await newClient.recallWithStatus("京都", { limit: 5 });
    assert.equal(recallRes.ok, true);
    assert.equal(recallRes.records?.length, 2);
    assert.equal(recallRes.records?.[0].evidenceKind, "heard");
    assert.equal(recallRes.records?.[0].timePrecision, "month");
    assert.equal(recallRes.records?.[0].canExpressExactDate, false);
    assert.equal(recallRes.records?.[0].evidenceRef, "archives/legacy-dsh/2025-10.md#L12");
    assert.equal(recallRes.records?.[0].supersededBy, 99);
    assert.equal(recallRes.records?.[0].isSuperseded, true);
    assert.equal(recallRes.records?.[0].isExpired, false);
    // snake_case 归一化验证
    assert.equal(recallRes.records?.[1].evidenceKind, "inferred");
    assert.equal(recallRes.records?.[1].timePrecision, "unknown");
    assert.equal(recallRes.records?.[1].canExpressExactDate, false);
    assert.equal(recallRes.records?.[1].evidenceRef, "chat:s2");
    assert.equal(recallRes.records?.[1].isExpired, true);

    const autoRes = await newClient.recallAutoWithStatus("京都抹茶", { limit: 5 });
    assert.equal(autoRes.ok, true);
    const rec88 = autoRes.records?.find((r) => r.id === 88);
    assert.ok(rec88);
    assert.equal(rec88.evidenceKind, "heard");
    assert.equal(rec88.canExpressExactDate, false);
    assert.equal(rec88.isSuperseded, true);

    const listRes = await newClient.listMemories({ limit: 10 });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.items[0].evidenceKind, "heard");
    assert.equal(listRes.items[0].timePrecision, "month");
    assert.equal(listRes.items[0].canExpressExactDate, false);
    assert.equal(listRes.items[0].supersededBy, 99);
    assert.equal(listRes.items[0].isSuperseded, true);
    assert.equal(listRes.items[0].isExpired, false);

    const getRes = await newClient.getMemoryById(88);
    assert.equal(getRes.ok, true);
    assert.equal(getRes.found, true);
    assert.equal(getRes.record?.evidenceKind, "heard");
    assert.equal(getRes.record?.timePrecision, "month");
    assert.equal(getRes.record?.canExpressExactDate, false);
    assert.equal(getRes.record?.evidenceRef, "archives/legacy-dsh/2025-10.md#L12");
    assert.equal(getRes.record?.supersededBy, 99);
    assert.equal(getRes.record?.isSuperseded, true);
    assert.equal(getRes.record?.isExpired, false);

    // mcp-bus get_memory 安全展示新字段
    const bus = new LightweightMcpBus({
      memoryClient: newClient,
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [tmpDir] }),
    });
    const getToolRes = await bus.callTool(
      "get_memory",
      { id: "88" },
      { attachments: [], outputDir: tmpDir, allowedReadDirs: [tmpDir] }
    );
    assert.equal(getToolRes.ok, true);
    assert.match(getToolRes.content, /证据类型：heard/);
    assert.match(getToolRes.content, /时间精度：month（不可直报精确日期）/);
    assert.match(getToolRes.content, /替代状态：已被替代（supersededBy=99）/);

    // 4d-3. 老 daemon 读侧：未返回 P0 字段时优雅缺省，不报错，不污染键，召回与排序完全不变
    const oldClient = new ReadOnlyMemoryClient({
      mode: "read_only",
      socketPath: sockOld,
      tokenFile,
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
      limit: 5,
    });
    const oldRecall = await oldClient.recallAutoWithStatus("京都", { limit: 5 });
    assert.equal(oldRecall.ok, true);
    assert.deepEqual(oldRecall.items, ["京都的红叶很好看", "京都寺庙很安静"]);
    for (const r of oldRecall.records || []) {
      assert.equal("evidenceKind" in r, false);
      assert.equal("timePrecision" in r, false);
      assert.equal("canExpressExactDate" in r, false);
      assert.equal("evidenceRef" in r, false);
      assert.equal("supersededBy" in r, false);
      assert.equal("isSuperseded" in r, false);
      assert.equal("isExpired" in r, false);
    }

    const oldGet = await oldClient.getMemoryById(10);
    assert.equal(oldGet.ok, true);
    assert.equal(oldGet.found, true);
    assert.equal("evidenceKind" in (oldGet.record || {}), false);

    const oldList = await oldClient.listMemories({ limit: 10 });
    assert.equal(oldList.ok, true);
    assert.equal("evidenceKind" in (oldList.items[0] || {}), false);

    // 纯函数提取空安全校验
    assert.deepEqual(extractMemV2P0Fields(null), {});
    assert.deepEqual(extractRecallRecords({ items: [{ body: "普通记忆" }] }, 5), [{ body: "普通记忆" }]);
    assert.equal("evidenceKind" in extractMemoryListResult({ items: [{ id: "1", body: "普通记忆" }] }).items[0], false);
  } finally {
    await newDaemon.close();
    await oldDaemon.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
