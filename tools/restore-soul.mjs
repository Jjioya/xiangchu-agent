#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent 整箱搬家还原工具（Soul Bundle Restorer）
 *
 * 铁律：
 * 1. 先检查目标目录是否为空（非空默认拒绝覆盖；需显式 --force 并提醒先备份）；
 * 2. 若包为加密格式（魔数 XCSOUL01），在临时目录执行 scrypt + AES-256-GCM + AAD 验签解密，
 *    错口令或篡改立即失败且绝不触碰目标目录；
 * 3. 检查 tar 条目（拒绝路径穿越 `..`、绝对路径、软/硬链接）；
 * 4. 逐文件校验 manifest.json 的字节大小与 SHA-256；
 * 5. 双重校验 schemaVersion（manifest + SQLite 实际 PRAGMA user_version）与 PRAGMA quick_check，
 *    硬拒绝将高版本数据库误恢复到旧代码环境；
 * 6. 仅当全部校验通过后才写入目标目录，严禁错误/密码错误时留下一半残缺文件。
 *
 * 用法：
 *   SOUL_PASSPHRASE="your-passphrase" node tools/restore-soul.mjs --bundle ./soul.xcsoul --target ./restored
 *   node tools/restore-soul.mjs --bundle ./soul-plain.tar.gz --target ./restored --force
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { SCHEMA_VERSION } from "../src/core/session-store.mjs";
import {
  SOUL_BUNDLE_FORMAT,
  SOUL_BUNDLE_MAGIC,
  DEFAULT_PASSPHRASE_ENV,
  computeSha256File,
  resolvePassphrase,
} from "./pack-soul.mjs";

/** 安全 scrypt 参数上界（防止篡改 header 导致内存 DoS） */
const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 8;
const ARCHIVE_DIR_MODE = 0o750;
const ARCHIVE_FILE_MODE = 0o640;

/**
 * 跨平台安全固化 POSIX 权限位（Windows 或不支持 POSIX 权限的文件系统优雅忽略）
 * @param {string} targetPath
 * @param {number} mode
 */
function chmodSafeSync(targetPath, mode) {
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOSYS" || code === "EOPNOTSUPP" || code === "EINVAL") {
      return;
    }
    throw err;
  }
}

/**
 * 还原后显式固化 archives/ 目录 (0750) 与文件 (0640) 权限（含 .import-state.json）
 * @param {string} rootDir
 * @param {Array<{ restoreRelPath: string, category: string }>} verifiedFiles
 */
function applyRestoredArchivePermissions(rootDir, verifiedFiles) {
  const archivesRoot = path.join(rootDir, "archives");
  let touchedArchives = false;
  for (const f of verifiedFiles) {
    const isArchive =
      f.category === "archives" ||
      f.restoreRelPath === "archives" ||
      f.restoreRelPath.startsWith("archives/");
    if (!isArchive) continue;
    touchedArchives = true;
    const absFile = path.join(rootDir, ...f.restoreRelPath.split("/"));
    if (fs.existsSync(absFile)) {
      chmodSafeSync(absFile, ARCHIVE_FILE_MODE);
    }
    let cur = path.dirname(absFile);
    while (cur.length >= archivesRoot.length) {
      if (fs.existsSync(cur)) {
        chmodSafeSync(cur, ARCHIVE_DIR_MODE);
      }
      if (cur === archivesRoot) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (touchedArchives && fs.existsSync(archivesRoot)) {
    chmodSafeSync(archivesRoot, ARCHIVE_DIR_MODE);
  }
}

/**
 * 检查相对 POSIX 路径是否安全（无绝对路径、无 `..`、无 `\0`、无盘符）
 * @param {string} relPosix
 * @returns {boolean}
 */
function isSafeRelativeBundlePath(relPosix) {
  if (!relPosix || typeof relPosix !== "string") return false;
  if (relPosix.includes("\0") || relPosix.includes("\\")) return false;
  if (relPosix.startsWith("/") || /^[A-Za-z]:/.test(relPosix)) return false;
  const segs = relPosix.split("/").filter(Boolean);
  if (segs.length === 0) return false;
  if (segs.some((s) => s === ".." || s === ".")) return false;
  return true;
}

/**
 * 检查文件 Buffer 是否为加密的 XCSOUL01 包
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function isEncryptedSoulBundle(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > SOUL_BUNDLE_MAGIC.length + 4 &&
    buf.subarray(0, SOUL_BUNDLE_MAGIC.length).equals(SOUL_BUNDLE_MAGIC)
  );
}

/**
 * 解密 XCSOUL01 加密包（校验 AAD 与 AES-GCM authTag，错口令或任何篡改均立即抛错）
 * @param {Buffer} bundleBuf
 * @param {string} passphrase
 * @returns {{ plaintextTar: Buffer, header: Record<string, any> }}
 */
export function decryptSoulPayload(bundleBuf, passphrase) {
  if (!isEncryptedSoulBundle(bundleBuf)) {
    throw new Error("Input buffer is not an encrypted XCSOUL01 soul bundle.");
  }
  if (!passphrase) {
    throw new Error("Passphrase is required to decrypt soul bundle.");
  }

  let cursor = SOUL_BUNDLE_MAGIC.length;
  const headerLen = bundleBuf.readUInt32BE(cursor);
  cursor += 4;
  if (headerLen <= 0 || headerLen > 64 * 1024 || cursor + headerLen + 16 >= bundleBuf.length) {
    throw new Error("Corrupted soul bundle header length.");
  }

  const headerBuf = bundleBuf.subarray(cursor, cursor + headerLen);
  cursor += headerLen;
  const tag = bundleBuf.subarray(cursor, cursor + 16);
  cursor += 16;
  const ciphertext = bundleBuf.subarray(cursor);

  /** @type {Record<string, any>} */
  let header;
  try {
    header = JSON.parse(headerBuf.toString("utf8"));
  } catch {
    throw new Error("Corrupted soul bundle header JSON.");
  }

  if (header.format !== SOUL_BUNDLE_FORMAT || header.cipher !== "aes-256-gcm" || header.kdf !== "scrypt") {
    throw new Error("Unsupported soul bundle encryption format.");
  }

  const kp = header.kdfParams || {};
  const N = Number(kp.N);
  const r = Number(kp.r);
  const p = Number(kp.p);
  const keyLen = Number(kp.keyLen || 32);
  if (
    !Number.isInteger(N) || N < 1024 || N > MAX_SCRYPT_N || (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) || r < 1 || r > MAX_SCRYPT_R ||
    !Number.isInteger(p) || p < 1 || p > MAX_SCRYPT_P ||
    keyLen !== 32
  ) {
    throw new Error("Invalid or unsafe scrypt parameters in bundle header.");
  }

  const salt = Buffer.from(String(header.salt || ""), "hex");
  const iv = Buffer.from(String(header.iv || ""), "hex");
  if (salt.length < 16 || iv.length !== 12) {
    throw new Error("Invalid salt or IV in bundle header.");
  }

  const key = crypto.scryptSync(passphrase, salt, keyLen, {
    N,
    r,
    p,
    maxmem: 128 * 1024 * 1024,
  });

  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(headerBuf);
  decipher.setAuthTag(tag);

  try {
    const plaintextTar = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { plaintextTar, header };
  } catch {
    throw new Error(
      "Decryption failed: wrong passphrase or corrupted/tampered soul bundle."
    );
  }
}

/**
 * 列出并校验 tar.gz 归档条目（严禁路径穿越、绝对路径或链接条目）
 * @param {string} tarPath
 */
function verifyAndExtractTar(tarPath, destDir) {
  const absTar = path.resolve(tarPath);
  const listRes = spawnSync("tar", ["-tvzf", path.basename(absTar)], {
    cwd: path.dirname(absTar),
    encoding: "utf8",
  });
  if (listRes.error) {
    throw new Error(`Failed to execute tar -tvzf: ${listRes.error.message}`);
  }
  if (listRes.status !== 0) {
    throw new Error(
      `Invalid tar.gz archive (exit=${listRes.status}): ${(listRes.stderr || listRes.stdout || "").trim()}`
    );
  }

  const lines = String(listRes.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const line of lines) {
    const typeChar = line[0];
    // 仅允许普通文件 (-) 与目录 (d)，硬拒绝符号链接 (l) / 硬链接 (h) / 设备节点
    if (typeChar !== "-" && typeChar !== "d") {
      throw new Error(`Refusing unsafe archive entry type "${typeChar}": ${line}`);
    }
    const namePart = line.split(/\s+/).slice(8).join(" ").trim();
    const cleaned = namePart.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!cleaned || cleaned === ".") continue;
    if (!isSafeRelativeBundlePath(cleaned)) {
      throw new Error(`Refusing unsafe archive entry path: "${namePart}"`);
    }
  }

  fs.mkdirSync(destDir, { recursive: true });
  const extRes = spawnSync("tar", ["-xzf", absTar, "-C", path.basename(destDir)], {
    cwd: path.dirname(destDir),
    encoding: "utf8",
  });
  // Windows GNU tar 兼容：当 absTar 含盘符时回落 cwd=dirname(absTar) + 相对路径
  if (extRes.status !== 0 && process.platform === "win32") {
    const relTarget = path.relative(path.dirname(absTar), destDir);
    const retryRes = spawnSync("tar", ["-xzf", path.basename(absTar), "-C", relTarget], {
      cwd: path.dirname(absTar),
      encoding: "utf8",
    });
    if (retryRes.status !== 0) {
      throw new Error(
        `tar extraction failed (exit=${retryRes.status}): ${(retryRes.stderr || retryRes.stdout || "").trim()}`
      );
    }
    return;
  }
  if (extRes.error) {
    throw new Error(`Failed to execute tar -xzf: ${extRes.error.message}`);
  }
  if (extRes.status !== 0) {
    throw new Error(
      `tar extraction failed (exit=${extRes.status}): ${(extRes.stderr || extRes.stdout || "").trim()}`
    );
  }
}

/**
 * 校验并还原整箱搬家包到目标目录（严格保证出错/错口令/版本不兼容/篡改时零残缺文件落盘）
 * @param {{
 *   bundlePath: string,
 *   targetDir: string,
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   force?: boolean,
 *   maxSchemaVersion?: number,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 */
export async function restoreSoul(opts) {
  const logger = opts.logger ?? console;
  const bundlePath = path.resolve(opts.bundlePath || "");
  const targetDir = path.resolve(opts.targetDir || "");
  const maxSchemaVersion =
    typeof opts.maxSchemaVersion === "number" && Number.isFinite(opts.maxSchemaVersion)
      ? Math.trunc(opts.maxSchemaVersion)
      : SCHEMA_VERSION;

  if (!bundlePath || !fs.existsSync(bundlePath) || !fs.statSync(bundlePath).isFile()) {
    throw new Error(`Soul bundle file not found: ${bundlePath}`);
  }
  if (!opts.targetDir || !String(opts.targetDir).trim()) {
    throw new Error("Target directory (--target) is required.");
  }

  // 1. 目标目录非空门禁：默认拒绝覆盖，绝不先动目标目录
  const targetExisted = fs.existsSync(targetDir);
  if (targetExisted) {
    const stat = fs.statSync(targetDir);
    if (!stat.isDirectory()) {
      throw new Error(`Target path exists and is not a directory: ${targetDir}`);
    }
    const existingEntries = fs.readdirSync(targetDir);
    if (existingEntries.length > 0 && !opts.force) {
      throw new Error(
        `Refusing to overwrite non-empty target directory "${targetDir}". Please back up existing data first, or re-run with --force.`
      );
    }
  }

  // 2. 在临时隔离区解密并解包，任何失败都不会污染目标目录
  const bundleBuf = fs.readFileSync(bundlePath);
  const encrypted = isEncryptedSoulBundle(bundleBuf);
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-soul-restore-"));
  const extractDir = path.join(tmpBase, "extracted");

  try {
    let tarBuf = bundleBuf;
    if (encrypted) {
      const passphrase = await resolvePassphrase({
        passphrase: opts.passphrase,
        passphraseEnv: opts.passphraseEnv,
        confirmInteractive: false,
        promptLabel: "Enter soul bundle passphrase to decrypt: ",
      });
      const decrypted = decryptSoulPayload(bundleBuf, passphrase);
      tarBuf = decrypted.plaintextTar;
    }

    const tmpTarPath = path.join(tmpBase, "payload.tar.gz");
    fs.writeFileSync(tmpTarPath, tarBuf, { mode: 0o600 });
    verifyAndExtractTar(tmpTarPath, extractDir);

    // 3. 校验 manifest.json
    const manifestPath = path.join(extractDir, "manifest.json");
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
      throw new Error("Soul bundle missing manifest.json.");
    }
    /** @type {Record<string, any>} */
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      throw new Error("Soul bundle manifest.json is not valid JSON.");
    }
    if (manifest.format !== SOUL_BUNDLE_FORMAT) {
      throw new Error(`Unsupported soul bundle manifest format: "${manifest.format}"`);
    }

    const fileList = Array.isArray(manifest.files) ? manifest.files : [];
    if (fileList.length === 0) {
      throw new Error("Soul bundle manifest.json contains no files.");
    }

    // 4. 校验 schemaVersion 兼容性（manifest 声明 + SQLite 实际 PRAGMA user_version 双重校验）
    const manifestSchemaVersion = Number(
      manifest.schemaVersion ?? manifest.database?.schemaVersion ?? NaN
    );
    if (!Number.isInteger(manifestSchemaVersion) || manifestSchemaVersion < 0) {
      throw new Error(`Invalid schemaVersion in manifest.json: ${manifest.schemaVersion}`);
    }
    if (manifestSchemaVersion > maxSchemaVersion) {
      throw new Error(
        `Refusing restore: bundle schemaVersion (${manifestSchemaVersion}) is newer than supported SCHEMA_VERSION (${maxSchemaVersion}). Upgrade xiangchu-agent before restoring this soul bundle.`
      );
    }

    // 5. 逐文件校验路径安全、存在性、字节大小与 64 位 SHA-256
    /** @type {Array<{ srcPath: string, bundlePath: string, restoreRelPath: string, category: string, section?: string }>} */
    const verifiedFiles = [];
    for (const entry of fileList) {
      const bPath = String(entry?.bundlePath || "").replace(/\\/g, "/");
      const rPath = String(entry?.restoreRelPath || bPath).replace(/\\/g, "/");
      if (!isSafeRelativeBundlePath(bPath) || !isSafeRelativeBundlePath(rPath)) {
        throw new Error(`Manifest contains unsafe path: bundle="${bPath}", restore="${rPath}"`);
      }
      const absSrc = path.join(extractDir, ...bPath.split("/"));
      if (!fs.existsSync(absSrc)) {
        throw new Error(`Bundle integrity check failed: missing file "${bPath}"`);
      }
      const lstat = fs.lstatSync(absSrc);
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new Error(`Bundle integrity check failed: non-regular file "${bPath}"`);
      }
      const expectedSize = Number(entry?.sizeBytes);
      if (Number.isFinite(expectedSize) && lstat.size !== expectedSize) {
        throw new Error(
          `Bundle integrity check failed: size mismatch for "${bPath}" (expected ${expectedSize}, got ${lstat.size})`
        );
      }
      const expectedSha = String(entry?.sha256 || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        throw new Error(`Manifest contains invalid SHA-256 for "${bPath}"`);
      }
      const actualSha = computeSha256File(absSrc);
      if (actualSha !== expectedSha) {
        throw new Error(
          `Bundle integrity check failed: SHA-256 mismatch for "${bPath}" (expected ${expectedSha}, got ${actualSha})`
        );
      }
      verifiedFiles.push({
        srcPath: absSrc,
        bundlePath: bPath,
        restoreRelPath: rPath,
        category: String(entry?.category || "other"),
        ...(entry?.section ? { section: String(entry.section) } : {}),
      });
    }

    // 6. 对还原包内的 SQLite 快照做真实 PRAGMA quick_check 与 user_version 二次门禁
    const dbEntry = verifiedFiles.find((f) => f.bundlePath === "db/agent.sqlite");
    if (!dbEntry) {
      throw new Error("Soul bundle missing required database file db/agent.sqlite.");
    }
    let dbActualSchema = 0;
    const db = new DatabaseSync(dbEntry.srcPath, { readOnly: true });
    try {
      const checkRow = /** @type {Record<string, unknown> | undefined} */ (
        db.prepare("PRAGMA quick_check").get()
      );
      const checkVal = checkRow ? String(Object.values(checkRow)[0] || "") : "";
      if (checkVal.toLowerCase() !== "ok") {
        throw new Error(`SQLite quick_check failed inside bundle: ${checkVal || "unknown"}`);
      }
      const verRow = /** @type {{ user_version?: number } | undefined} */ (
        db.prepare("PRAGMA user_version").get()
      );
      dbActualSchema = Number(verRow?.user_version ?? 0);
    } finally {
      db.close();
    }
    if (dbActualSchema > maxSchemaVersion) {
      throw new Error(
        `Refusing restore: SQLite actual user_version (${dbActualSchema}) is newer than supported SCHEMA_VERSION (${maxSchemaVersion}). Upgrade xiangchu-agent before restoring this soul bundle.`
      );
    }

    // 7. 所有校验通过，开始原子提交到目标目录
    if (targetExisted && opts.force) {
      logger.warn(
        `[restore-soul] WARNING: --force enabled on non-empty target "${targetDir}". Ensure you have backed up existing data before overwriting.`
      );
    }

    const parentDir = path.dirname(targetDir);
    fs.mkdirSync(parentDir, { recursive: true });

    if (!targetExisted) {
      // 目标不存在时：先写入同级临时目录，再一次性原子 rename，绝不留半截目录
      const commitTmp = path.join(
        parentDir,
        `.${path.basename(targetDir)}.restore-tmp-${process.pid}-${Date.now()}`
      );
      try {
        fs.mkdirSync(commitTmp, { recursive: true });
        for (const f of verifiedFiles) {
          const dst = path.join(commitTmp, ...f.restoreRelPath.split("/"));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(f.srcPath, dst);
        }
        fs.copyFileSync(manifestPath, path.join(commitTmp, "manifest.restored.json"));
        applyRestoredArchivePermissions(commitTmp, verifiedFiles);
        fs.renameSync(commitTmp, targetDir);
      } catch (err) {
        fs.rmSync(commitTmp, { recursive: true, force: true });
        throw err;
      }
    } else {
      // 目标已存在（空目录，或 --force）：逐文件先写入同目录 .tmp 再 rename 替换
      /** @type {string[]} */
      const createdInEmpty = [];
      const wasEmpty = fs.readdirSync(targetDir).length === 0;
      try {
        for (const f of verifiedFiles) {
          const dst = path.join(targetDir, ...f.restoreRelPath.split("/"));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          const tmpDst = `${dst}.restore-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
          fs.copyFileSync(f.srcPath, tmpDst);
          fs.renameSync(tmpDst, dst);
          if (wasEmpty) createdInEmpty.push(dst);
        }
        const mDst = path.join(targetDir, "manifest.restored.json");
        const mTmp = `${mDst}.restore-tmp-${process.pid}-${Date.now()}`;
        fs.copyFileSync(manifestPath, mTmp);
        fs.renameSync(mTmp, mDst);
        applyRestoredArchivePermissions(targetDir, verifiedFiles);
      } catch (err) {
        if (wasEmpty) {
          for (const created of createdInEmpty) {
            try {
              fs.rmSync(created, { force: true });
            } catch {
              // ignore cleanup failure
            }
          }
        }
        throw err;
      }
    }

    const archivesFileCount = verifiedFiles.filter((f) => f.category === "archives").length;
    const archivesIncluded = manifest.archivesIncluded === true || archivesFileCount > 0;
    const companionFileCount = verifiedFiles.filter(
      (f) => f.category !== "database" && f.category !== "private" && f.category !== "archives"
    ).length;
    const privateFileCount = verifiedFiles.filter((f) => f.category === "private").length;

    let archivesOmittedWarning = "";
    if (!archivesIncluded) {
      archivesOmittedWarning =
        "[restore-soul] ⚠️  NOTICE: 本次还原包未包含冷原文库（manifest.archivesIncluded=false）。如需一并迁移历史原文，请在打包时显式加 --include-archives <dir>。";
      logger.warn(archivesOmittedWarning);
    }

    return {
      ok: true,
      targetDir,
      appVersion: String(manifest.appVersion || ""),
      schemaVersion: dbActualSchema,
      encrypted,
      databaseRestored: true,
      companionFileCount,
      privateFileCount,
      archivesIncluded,
      archivesFileCount,
      ...(archivesOmittedWarning ? { archivesOmittedWarning } : {}),
      restoredFiles: verifiedFiles.map((f) => f.restoreRelPath),
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 解析 CLI 参数
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ bundlePath?: string, targetDir?: string, passphraseEnv?: string, force: boolean, json: boolean, help: boolean }} */
  const parsed = { force: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bundle" && argv[i + 1]) {
      parsed.bundlePath = argv[++i];
    } else if (arg === "--target" && argv[i + 1]) {
      parsed.targetDir = argv[++i];
    } else if (arg === "--passphrase-env" && argv[i + 1]) {
      parsed.passphraseEnv = argv[++i];
    } else if (arg === "--force") {
      parsed.force = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--passphrase") {
      throw new Error(
        `Refusing --passphrase CLI flag to avoid leaking secrets. Use ${DEFAULT_PASSPHRASE_ENV} env var (or --passphrase-env <VAR>) or interactive prompt.`
      );
    }
  }
  return parsed;
}

/**
 * 判断当前脚本是否作为主模块直接运行（解析软链接，防止经 current/ 软链调用时静默退出）
 * @param {string | undefined} argv1
 * @param {string} metaUrl
 * @returns {boolean}
 */
export function isExecutedAsMainModule(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(path.resolve(argv1)) === fs.realpathSync(path.resolve(selfPath));
  } catch {
    return path.resolve(argv1) === path.resolve(selfPath);
  }
}

const isMain = isExecutedAsMainModule(process.argv[1], import.meta.url);

if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log(`Usage: node tools/restore-soul.mjs --bundle <file> --target <dir> [options]

Options:
  --bundle <file>         Path to .xcsoul (encrypted) or .tar.gz (plaintext) soul bundle
  --target <dir>          Destination directory (must be empty unless --force is passed)
  --passphrase-env <VAR>  Environment variable containing passphrase (default: SOUL_PASSPHRASE)
  --force                 Allow overwriting non-empty target directory (back up first!)
  --json                  Output JSON summary
  -h, --help              Show this help
`);
      process.exit(0);
    }

    if (!args.bundlePath || !args.targetDir) {
      console.error("[restore-soul] Missing required --bundle or --target argument. Use --help for usage.");
      process.exit(1);
    }

    restoreSoul({
      bundlePath: args.bundlePath,
      targetDir: args.targetDir,
      passphraseEnv: args.passphraseEnv,
      force: args.force,
      logger: args.json
        ? { info: () => {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) }
        : console,
    })
      .then((res) => {
        if (args.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log("[restore-soul] Soul bundle restored successfully:");
          console.log(`  Target    : ${res.targetDir}`);
          console.log(`  Encrypted : ${res.encrypted ? "yes (decrypted & authenticated)" : "no (plaintext)"}`);
          console.log(`  Version   : v${res.appVersion} (schemaVersion=${res.schemaVersion})`);
          console.log(`  Contents  : db=1, companion=${res.companionFileCount}, privateTrio=${res.privateFileCount}, archives=${res.archivesFileCount} (total ${res.restoredFiles.length})`);
        }
      })
      .catch((err) => {
        console.error(`[restore-soul] FAILED: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
  } catch (err) {
    console.error(`[restore-soul] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
