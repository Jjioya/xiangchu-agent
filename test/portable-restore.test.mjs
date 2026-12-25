// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import {
  exportPortableBackup,
  encryptPortablePayload,
  PORTABLE_BACKUP_MAGIC,
  DEFAULT_BACKUP_PASSPHRASE_ENV,
} from "../tools/export-portable-backup.mjs";
import {
  restorePortableBackup,
  parseArgs as parseRestoreArgs,
  inspectTarGzSafety,
} from "../tools/restore-portable-backup.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const RESTORE_CLI_PATH = path.join(PROJECT_ROOT, "tools", "restore-portable-backup.mjs");

/**
 * @param {string} prefix
 */
function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 构造标准 POSIX USTAR tar.gz（可用于构造含路径穿越、绝对路径、软链、硬链的恶意归档）
 * @param {Array<{ name: string, typeflag?: string, linkname?: string, content?: Buffer | string }>} entries
 * @returns {Buffer}
 */
function buildRawTarGz(entries) {
  /** @type {Buffer[]} */
  const blocks = [];

  for (const e of entries) {
    const contentBuf =
      e.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(e.content)
          ? e.content
          : Buffer.from(e.content, "utf8");
    const typeflag = e.typeflag || "0";
    const size = typeflag === "0" ? contentBuf.length : 0;

    const header = Buffer.alloc(512, 0);
    Buffer.from(e.name, "utf8").copy(header, 0, 0, Math.min(Buffer.byteLength(e.name, "utf8"), 100));
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${size.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, "ascii").copy(
      header,
      136
    );
    // checksum 字段先填 8 个空格
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    if (e.linkname) {
      Buffer.from(e.linkname, "utf8").copy(
        header,
        157,
        0,
        Math.min(Buffer.byteLength(e.linkname, "utf8"), 100)
      );
    }
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    Buffer.from(`${sum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header);
    if (size > 0) {
      blocks.push(contentBuf);
      const rem = size % 512;
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }

  // 两个全零 512 字节块结束归档
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/**
 * 构造包含 SQLite + companion + private-trio + archives + 禁带凭据的源项目工作区
 * @param {string} baseDir
 */
function createSampleSourceWorkspace(baseDir) {
  const proj = path.join(baseDir, "source-proj");
  const dataDir = path.join(proj, "data");
  const cfgDir = path.join(proj, "config");
  const stickersDir = path.join(cfgDir, "stickers");
  const booksDir = path.join(dataDir, "books");
  const privDir = path.join(proj, "private");
  const archivesDir = path.join(proj, "butler-read", "archives");

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.mkdirSync(booksDir, { recursive: true });
  fs.mkdirSync(path.join(privDir, "日记"), { recursive: true });
  fs.mkdirSync(path.join(privDir, "本子"), { recursive: true });
  fs.mkdirSync(path.join(privDir, "剪贴本"), { recursive: true });
  fs.mkdirSync(path.join(archivesDir, "legacy-dsh"), { recursive: true });

  const dbPath = path.join(dataDir, "agent.sqlite");
  const store = new SessionStore(dbPath);
  try {
    const sess = store.createSession("restore-roundtrip-user");
    store.appendMessage(sess.session_id, "user", "便携备份往返测试消息_SQLITE_MARKER_42");
    store.appendMessage(sess.session_id, "assistant", "收到，已写入本地测试库。");
  } finally {
    store.close();
  }

  fs.writeFileSync(
    path.join(cfgDir, "runtime.json"),
    JSON.stringify({ privateWorkspace: { dir: privDir } }, null, 2),
    "utf8"
  );
  fs.writeFileSync(path.join(cfgDir, "persona-core.md"), "# 人设核心正文_SECRET_PERSONA\n", "utf8");
  fs.writeFileSync(path.join(dataDir, "wake-ledger.json"), '{"lastWake":123}\n', "utf8");
  fs.writeFileSync(path.join(stickersDir, "smile.txt"), "sticker-data", "utf8");
  fs.writeFileSync(path.join(booksDir, "ch1.txt"), "book-chapter-1", "utf8");

  const diaryBody = "极其私密的日记正文_NEVER_LOG_THIS_BODY_8848\n";
  const notebookBody = "私密本子条目_PRIVATE_NOTEBOOK\n";
  const scrapbookBody = "私密剪贴本摘录_PRIVATE_SCRAPBOOK\n";
  const archiveBody = "# 冷归档历史原文_ARCHIVE_COLD_TEXT\n";

  fs.writeFileSync(path.join(privDir, "日记", "2026-12.md"), diaryBody, "utf8");
  fs.writeFileSync(path.join(privDir, "本子", "本子.md"), notebookBody, "utf8");
  fs.writeFileSync(path.join(privDir, "剪贴本", "剪贴本.md"), scrapbookBody, "utf8");
  fs.writeFileSync(path.join(archivesDir, "legacy-dsh", "2026-11.md"), archiveBody, "utf8");
  fs.writeFileSync(path.join(archivesDir, ".import-state.json"), '{"version":1}\n', "utf8");

  // 源目录中放一些禁带凭据，确认导出时被排除、恢复后也不会出现
  fs.writeFileSync(path.join(proj, ".env"), "OPENAI_API_KEY=sk-source-secret\n", "utf8");
  fs.writeFileSync(path.join(cfgDir, "browser.env"), "COOKIE=source-cookie\n", "utf8");

  return {
    proj,
    diaryBody,
    notebookBody,
    scrapbookBody,
    archiveBody,
  };
}

/**
 * 检查恢复后的 SQLite 一致性与数据完整性
 * @param {string} dbFile
 */
function assertRestoredSqliteConsistent(dbFile) {
  assert.equal(fs.existsSync(dbFile), true, "restored agent.sqlite must exist");
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const qc = /** @type {{ quick_check?: string } | undefined} */ (
      db.prepare("PRAGMA quick_check").get()
    );
    assert.equal(qc?.quick_check, "ok");

    const uv = /** @type {{ user_version?: number } | undefined} */ (
      db.prepare("PRAGMA user_version").get()
    );
    assert.equal(uv?.user_version, SCHEMA_VERSION);

    const row = /** @type {{ content?: string } | undefined} */ (
      db
        .prepare("SELECT content FROM messages WHERE content LIKE ?")
        .get("%SQLITE_MARKER_42%")
    );
    assert.equal(row?.content, "便携备份往返测试消息_SQLITE_MARKER_42");
  } finally {
    db.close();
  }
}

test("portable-restore (1): CLI parseArgs defaults to dry-run and hard-rejects plaintext --passphrase", () => {
  assert.equal(parseRestoreArgs([]).dryRun, true);
  assert.equal(parseRestoreArgs(["--apply"]).dryRun, false);
  assert.equal(parseRestoreArgs(["--apply", "--dry-run"]).dryRun, true);
  assert.equal(parseRestoreArgs(["--allow-nonempty"]).allowNonempty, true);
  assert.throws(
    () => parseRestoreArgs(["--bundle", "a.xcbak", "--target", "out", "--passphrase", "secret1234"]),
    /Refusing --passphrase/
  );
  assert.throws(
    () => parseRestoreArgs(["--bundle", "a.xcbak", "--target", "out", "--passphrase=secret1234"]),
    /Refusing --passphrase/
  );
});

test("portable-restore (2): encrypted export -> dry-run -> apply restore roundtrip with private-trio/archives isolation, SQLite consistency, and zero leakage", async () => {
  const tmpDir = makeTempDir("xc-portable-restore-enc-");
  const prevPassEnv = process.env.TEST_RESTORE_ENC_PASS;
  const prevDefaultEnv = process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
  try {
    const src = createSampleSourceWorkspace(tmpDir);
    const secretPass = "Restore-Roundtrip-Strong-Pass-2026!";
    const bundlePath = path.join(tmpDir, "bundle", "backup.xcbak");
    const restoreTarget = path.join(tmpDir, "restored-enc");

    process.env.TEST_RESTORE_ENC_PASS = secretPass;
    delete process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];

    /** @type {string[]} */
    const capturedLogs = [];
    const quietLogger = {
      info: (/** @type {any} */ m) => capturedLogs.push(String(m)),
      warn: (/** @type {any} */ m) => capturedLogs.push(String(m)),
      error: (/** @type {any} */ m) => capturedLogs.push(String(m)),
    };

    const expRes = await exportPortableBackup({
      projectRoot: src.proj,
      outPath: bundlePath,
      apply: true,
      passphraseEnv: "TEST_RESTORE_ENC_PASS",
      logger: quietLogger,
    });
    assert.equal(expRes.ok, true);
    assert.equal(expRes.encrypted, true);
    const rawHead = fs.readFileSync(bundlePath).subarray(0, PORTABLE_BACKUP_MAGIC.length);
    assert.equal(rawHead.equals(PORTABLE_BACKUP_MAGIC), true);

    // 2a. 默认 --dry-run 只预演不写盘
    const dryRes = await restorePortableBackup({
      bundlePath,
      targetDir: restoreTarget,
      passphraseEnv: "TEST_RESTORE_ENC_PASS",
      logger: quietLogger,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.encrypted, true);
    assert.equal(dryRes.sqliteQuickCheck, "ok");
    assert.equal(dryRes.counts.database, 1);
    assert.equal(dryRes.counts.privateTrio, 3);
    assert.equal(dryRes.counts.archives, 2);
    assert.equal(fs.existsSync(restoreTarget), false, "dry-run must not create targetDir");

    // 2b. 显式 --apply 写入（测试通过 CLI --passphrase-stdin 调用，同时校验 stdout/stderr 零泄露）
    const cliDry = spawnSync(
      process.execPath,
      [RESTORE_CLI_PATH, "--bundle", bundlePath, "--target", restoreTarget, "--passphrase-stdin"],
      {
        input: `${secretPass}\n`,
        encoding: "utf8",
      }
    );
    assert.equal(cliDry.status, 0, `CLI dry-run failed: ${cliDry.stderr}`);
    assert.equal(fs.existsSync(restoreTarget), false, "CLI default dry-run must not write files");
    assert.equal(cliDry.stdout.includes(secretPass), false, "CLI stdout must never leak passphrase");
    assert.equal(cliDry.stderr.includes(secretPass), false, "CLI stderr must never leak passphrase");
    assert.equal(cliDry.stdout.includes(src.diaryBody.trim()), false, "CLI stdout must never leak file body");

    const cliApply = spawnSync(
      process.execPath,
      [
        RESTORE_CLI_PATH,
        "--bundle",
        bundlePath,
        "--target",
        restoreTarget,
        "--apply",
        "--passphrase-stdin",
      ],
      {
        input: `${secretPass}\n`,
        encoding: "utf8",
      }
    );
    assert.equal(cliApply.status, 0, `CLI apply failed: ${cliApply.stderr}`);
    assert.equal(cliApply.stdout.includes(secretPass), false);
    assert.equal(cliApply.stderr.includes(secretPass), false);
    assert.equal(cliApply.stdout.includes(src.diaryBody.trim()), false);

    // 2c. 验证恢复结果：SQLite 一致性 + companion + private-trio 与 archives 物理隔离
    assertRestoredSqliteConsistent(path.join(restoreTarget, "data", "agent.sqlite"));
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "config", "persona-core.md"), "utf8"),
      "# 人设核心正文_SECRET_PERSONA\n"
    );
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "data", "wake-ledger.json"), "utf8"),
      '{"lastWake":123}\n'
    );
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "config", "stickers", "smile.txt"), "utf8"),
      "sticker-data"
    );
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "data", "books", "ch1.txt"), "utf8"),
      "book-chapter-1"
    );

    // private-trio/ 独立落位且保留 private-trio/MANIFEST.json
    const ptDir = path.join(restoreTarget, "private-trio");
    const archDir = path.join(restoreTarget, "archives");
    assert.equal(fs.existsSync(path.join(ptDir, "MANIFEST.json")), true);
    assert.equal(fs.readFileSync(path.join(ptDir, "diary", "2026-12.md"), "utf8"), src.diaryBody);
    assert.equal(fs.readFileSync(path.join(ptDir, "notebook", "本子.md"), "utf8"), src.notebookBody);
    assert.equal(fs.readFileSync(path.join(ptDir, "scrapbook", "剪贴本.md"), "utf8"), src.scrapbookBody);

    // archives/ 独立落位且不与 private-trio/ 混放
    assert.equal(
      fs.readFileSync(path.join(archDir, "legacy-dsh", "2026-11.md"), "utf8"),
      src.archiveBody
    );
    assert.equal(
      fs.readFileSync(path.join(archDir, ".import-state.json"), "utf8"),
      '{"version":1}\n'
    );
    assert.equal(fs.existsSync(path.join(archDir, "diary")), false);
    assert.equal(fs.existsSync(path.join(ptDir, "legacy-dsh")), false);

    // 确认禁带凭据未被带入
    assert.equal(fs.existsSync(path.join(restoreTarget, ".env")), false);
    assert.equal(fs.existsSync(path.join(restoreTarget, "config", "browser.env")), false);

    // 确认日志零泄露
    const allLogs = capturedLogs.join("\n");
    assert.equal(allLogs.includes(secretPass), false);
    assert.equal(allLogs.includes(src.diaryBody.trim()), false);
  } finally {
    if (prevPassEnv === undefined) delete process.env.TEST_RESTORE_ENC_PASS;
    else process.env.TEST_RESTORE_ENC_PASS = prevPassEnv;
    if (prevDefaultEnv === undefined) delete process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
    else process.env[DEFAULT_BACKUP_PASSPHRASE_ENV] = prevDefaultEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("portable-restore (3): unencrypted export -> restore roundtrip works without passphrase", async () => {
  const tmpDir = makeTempDir("xc-portable-restore-plain-");
  try {
    const src = createSampleSourceWorkspace(tmpDir);
    const bundlePath = path.join(tmpDir, "bundle", "backup-plain.tar.gz");
    const restoreTarget = path.join(tmpDir, "restored-plain");

    const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const expRes = await exportPortableBackup({
      projectRoot: src.proj,
      outPath: bundlePath,
      apply: true,
      unencrypted: true,
      logger: quietLogger,
    });
    assert.equal(expRes.ok, true);
    assert.equal(expRes.encrypted, false);

    const res = await restorePortableBackup({
      bundlePath,
      targetDir: restoreTarget,
      apply: true,
      allowInteractive: false,
      logger: quietLogger,
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.encrypted, false);
    assert.equal(res.sqliteQuickCheck, "ok");
    assert.equal(res.counts.database, 1);
    assert.equal(res.counts.privateTrio, 3);
    assert.equal(res.counts.archives, 2);

    assertRestoredSqliteConsistent(path.join(restoreTarget, "data", "agent.sqlite"));
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "private-trio", "diary", "2026-12.md"), "utf8"),
      src.diaryBody
    );
    assert.equal(
      fs.readFileSync(path.join(restoreTarget, "archives", "legacy-dsh", "2026-11.md"), "utf8"),
      src.archiveBody
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("portable-restore (4): wrong passphrase, tampered header/AAD, and tampered ciphertext fail cleanly with zero residue", async () => {
  const tmpDir = makeTempDir("xc-portable-restore-tamper-");
  const prevDefaultEnv = process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
  try {
    delete process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
    const src = createSampleSourceWorkspace(tmpDir);
    const secretPass = "Correct-Passphrase-For-Tamper-Test-99";
    const bundlePath = path.join(tmpDir, "bundle", "enc.xcbak");
    const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };

    await exportPortableBackup({
      projectRoot: src.proj,
      outPath: bundlePath,
      apply: true,
      passphrase: secretPass,
      logger: quietLogger,
    });

    const origBuf = fs.readFileSync(bundlePath);

    // 4a. 错口令
    const targetWrongPass = path.join(tmpDir, "out-wrong-pass");
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath,
          targetDir: targetWrongPass,
          apply: true,
          passphrase: "Wrong-Passphrase-999999",
          allowInteractive: false,
          logger: quietLogger,
        }),
      /Decryption failed/
    );
    assert.equal(fs.existsSync(targetWrongPass), false, "wrong passphrase must leave no target dir");

    // 4b. 篡改密文末字节
    const tamperedCipherPath = path.join(tmpDir, "bundle", "tampered-cipher.xcbak");
    const tamperedCipher = Buffer.from(origBuf);
    tamperedCipher[tamperedCipher.length - 1] ^= 0xff;
    fs.writeFileSync(tamperedCipherPath, tamperedCipher);

    const targetTamperedCipher = path.join(tmpDir, "out-tampered-cipher");
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath: tamperedCipherPath,
          targetDir: targetTamperedCipher,
          apply: true,
          passphrase: secretPass,
          allowInteractive: false,
          logger: quietLogger,
        }),
      /Decryption failed/
    );
    assert.equal(fs.existsSync(targetTamperedCipher), false, "tampered ciphertext must leave no target dir");

    // 4c. 篡改 header/AAD（替换 createdAt 里的一个数字字符，保持合法 JSON 长度不变，触发 GCM AAD 验签失败）
    const tamperedAadPath = path.join(tmpDir, "bundle", "tampered-aad.xcbak");
    const tamperedAad = Buffer.from(origBuf);
    const headerLen = tamperedAad.readUInt32BE(PORTABLE_BACKUP_MAGIC.length);
    const headerStart = PORTABLE_BACKUP_MAGIC.length + 4;
    const headerStr = tamperedAad.subarray(headerStart, headerStart + headerLen).toString("utf8");
    const modifiedHeaderStr = headerStr.replace(/"createdAt":"(\d{4})/, '"createdAt":"1999');
    assert.equal(Buffer.byteLength(modifiedHeaderStr, "utf8"), headerLen);
    Buffer.from(modifiedHeaderStr, "utf8").copy(tamperedAad, headerStart);
    fs.writeFileSync(tamperedAadPath, tamperedAad);

    const targetTamperedAad = path.join(tmpDir, "out-tampered-aad");
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath: tamperedAadPath,
          targetDir: targetTamperedAad,
          apply: true,
          passphrase: secretPass,
          allowInteractive: false,
          logger: quietLogger,
        }),
      /Decryption failed/
    );
    assert.equal(fs.existsSync(targetTamperedAad), false, "tampered AAD must leave no target dir");

    // 确认 tmpDir 根目录没有任何残留 .restore-tmp-* 脏目录
    const siblings = fs.readdirSync(tmpDir);
    assert.equal(
      siblings.some((n) => n.includes("restore-tmp")),
      false,
      "must leave zero restore-tmp residue"
    );
  } finally {
    if (prevDefaultEnv === undefined) delete process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
    else process.env[DEFAULT_BACKUP_PASSPHRASE_ENV] = prevDefaultEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("portable-restore (5): non-empty target directory is refused by default; --allow-nonempty proceeds without overwriting .env or credentials", async () => {
  const tmpDir = makeTempDir("xc-portable-restore-nonempty-");
  try {
    const src = createSampleSourceWorkspace(tmpDir);
    const bundlePath = path.join(tmpDir, "bundle", "plain.tar.gz");
    const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };

    await exportPortableBackup({
      projectRoot: src.proj,
      outPath: bundlePath,
      apply: true,
      unencrypted: true,
      logger: quietLogger,
    });

    const targetDir = path.join(tmpDir, "live-like-target");
    fs.mkdirSync(path.join(targetDir, "config"), { recursive: true });
    fs.mkdirSync(path.join(targetDir, "auth"), { recursive: true });
    const liveEnvContent = "OPENAI_API_KEY=sk-live-do-not-touch\n";
    const liveBrowserEnv = "COOKIE=live-browser-secret\n";
    const liveToken = "tok-live-admin-secret\n";
    fs.writeFileSync(path.join(targetDir, ".env"), liveEnvContent, "utf8");
    fs.writeFileSync(path.join(targetDir, "config", "browser.env"), liveBrowserEnv, "utf8");
    fs.writeFileSync(path.join(targetDir, "auth", "admin.token"), liveToken, "utf8");

    // 5a. 默认拒绝非空目录（dry-run 与 apply 均拒绝）
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath,
          targetDir,
          logger: quietLogger,
        }),
      /non-empty target directory/
    );
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath,
          targetDir,
          apply: true,
          logger: quietLogger,
        }),
      /non-empty target directory/
    );
    assert.equal(fs.existsSync(path.join(targetDir, "data", "agent.sqlite")), false);

    // 5b. 显式 --allow-nonempty 放行，且绝不覆盖 .env / browser.env / *.token
    const res = await restorePortableBackup({
      bundlePath,
      targetDir,
      apply: true,
      allowNonempty: true,
      logger: quietLogger,
    });
    assert.equal(res.ok, true);
    assertRestoredSqliteConsistent(path.join(targetDir, "data", "agent.sqlite"));
    assert.equal(fs.readFileSync(path.join(targetDir, ".env"), "utf8"), liveEnvContent);
    assert.equal(
      fs.readFileSync(path.join(targetDir, "config", "browser.env"), "utf8"),
      liveBrowserEnv
    );
    assert.equal(fs.readFileSync(path.join(targetDir, "auth", "admin.token"), "utf8"), liveToken);

    // 5c. 恶意归档若试图夹带 .env，即使带 --allow-nonempty 也必须硬拦截
    const evilEnvTar = buildRawTarGz([{ name: ".env", typeflag: "0", content: "HACKED=1\n" }]);
    const evilEnvPath = path.join(tmpDir, "bundle", "evil-env.tar.gz");
    fs.writeFileSync(evilEnvPath, evilEnvTar);
    await assert.rejects(
      () =>
        restorePortableBackup({
          bundlePath: evilEnvPath,
          targetDir,
          apply: true,
          allowNonempty: true,
          logger: quietLogger,
        }),
      /forbidden env credential file|forbidden credential/i
    );
    assert.equal(fs.readFileSync(path.join(targetDir, ".env"), "utf8"), liveEnvContent);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("portable-restore (6): malicious path traversal, absolute path, symlink, and hardlink archives are hard-blocked with zero files written", async () => {
  const tmpDir = makeTempDir("xc-portable-restore-malicious-");
  try {
    const quietLogger = { info: () => {}, warn: () => {}, error: () => {} };
    const secretPass = "Malicious-Archive-Test-Pass-2026!";

    const cases = [
      {
        label: "path traversal (..)",
        tarBuf: buildRawTarGz([{ name: "../escaped.txt", typeflag: "0", content: "evil" }]),
        errRe: /traversal|unsafe archive entry path/i,
      },
      {
        label: "nested path traversal (a/../../escaped.txt)",
        tarBuf: buildRawTarGz([{ name: "a/../../escaped.txt", typeflag: "0", content: "evil" }]),
        errRe: /traversal|unsafe archive entry path/i,
      },
      {
        label: "absolute path (/etc/evil)",
        tarBuf: buildRawTarGz([{ name: "/etc/evil", typeflag: "0", content: "evil" }]),
        errRe: /absolute archive entry path/i,
      },
      {
        label: "symlink entry",
        tarBuf: buildRawTarGz([
          { name: "private-trio/link.md", typeflag: "2", linkname: "/etc/passwd" },
        ]),
        errRe: /symlink/i,
      },
      {
        label: "hardlink entry",
        tarBuf: buildRawTarGz([
          { name: "private-trio/hard.md", typeflag: "1", linkname: "MANIFEST.json" },
        ]),
        errRe: /hardlink/i,
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      // 底层 tar 头部检查直接拦截
      assert.throws(() => inspectTarGzSafety(c.tarBuf), c.errRe, `inspectTarGzSafety: ${c.label}`);

      // 未加密路径拦截且不创建 targetDir
      const plainPath = path.join(tmpDir, `evil-${i}.tar.gz`);
      const targetPlain = path.join(tmpDir, `target-plain-${i}`);
      fs.writeFileSync(plainPath, c.tarBuf);
      await assert.rejects(
        () =>
          restorePortableBackup({
            bundlePath: plainPath,
            targetDir: targetPlain,
            apply: true,
            logger: quietLogger,
          }),
        c.errRe,
        `plain restore: ${c.label}`
      );
      assert.equal(fs.existsSync(targetPlain), false, `plain target must not exist for ${c.label}`);

      // 加密路径（XCBAK01）同样拦截且不创建 targetDir
      const encBuf = encryptPortablePayload(c.tarBuf, secretPass, {
        appVersion: "0.2.27",
        schemaVersion: SCHEMA_VERSION,
        createdAt: "2026-12-20T00:00:00.000Z",
      });
      const encPath = path.join(tmpDir, `evil-${i}.xcbak`);
      const targetEnc = path.join(tmpDir, `target-enc-${i}`);
      fs.writeFileSync(encPath, encBuf);
      await assert.rejects(
        () =>
          restorePortableBackup({
            bundlePath: encPath,
            targetDir: targetEnc,
            apply: true,
            passphrase: secretPass,
            logger: quietLogger,
          }),
        c.errRe,
        `encrypted restore: ${c.label}`
      );
      assert.equal(fs.existsSync(targetEnc), false, `enc target must not exist for ${c.label}`);
    }

    assert.equal(
      fs.existsSync(path.join(tmpDir, "escaped.txt")),
      false,
      "path traversal must never write outside targetDir"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
