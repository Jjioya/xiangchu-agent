#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent 便携搬家备份恢复工具（Portable Backup Restorer）
 *
 * 严格落实安全与隔离铁律：
 * 1. 默认 --dry-run 只预演并打印预计恢复文件数、分类与目标路径，显式 --apply 才写入；
 * 2. 安全目标闸门：默认要求目标目录为空（或不存在），若非空直接拒绝，防止误覆盖现网数据；
 *    不提供静默覆盖，须显式 --allow-nonempty 才放行，且绝不覆盖 .env / *.token / browser.env / 私钥等凭据；
 * 3. 加密方式匹配 export-portable-backup.mjs（魔数 XCBAK01\0，scrypt + AES-256-GCM + AAD 头验签）：
 *    支持 --passphrase-env <VAR> / PORTABLE_BACKUP_PASSPHRASE / --passphrase-stdin / TTY 隐藏输入，
 *    严禁明文 --passphrase CLI 参数；错口令或篡改 header/AAD/密文必须失败且绝不留下半截脏文件；
 * 4. 隔离与安全防护：
 *    - 先在临时目录检验 tar 头部（硬拦截 .. 路径穿越、绝对路径、符号链接、硬链接、设备节点与禁带凭据），再解压；
 *    - 恢复前校验双清单（MANIFEST.json + private-trio/MANIFEST.json）大小与 64 位 SHA-256；
 *    - 保持 private-trio/ 与 archives/ 物理分开落位，严禁交叉混放；
 *    - 校验 schemaVersion 不高于当前代码 SCHEMA_VERSION，并在临时区与恢复落位后对 SQLite 跑 PRAGMA quick_check；
 * 5. 禁泄露：绝不打印口令与任何文件正文内容。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { SCHEMA_VERSION } from "../src/core/session-store.mjs";
import {
  PORTABLE_BACKUP_FORMAT,
  PRIVATE_TRIO_MANIFEST_FORMAT,
  DEFAULT_BACKUP_PASSPHRASE_ENV,
  computeSha256File,
  detectExcludedBackupPath,
  isEncryptedPortableBackup,
  decryptPortablePayload,
  resolveBackupPassphrase,
} from "./export-portable-backup.mjs";

const ARCHIVE_DIR_MODE = 0o750;
const ARCHIVE_FILE_MODE = 0o640;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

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
 * 检查相对 POSIX 路径是否安全（无绝对路径、无 `..`、无 `.` 段、无 `\0`、无反斜杠、无盘符）
 * @param {string} relPosix
 * @returns {boolean}
 */
export function isSafeRelativeRestorePath(relPosix) {
  if (!relPosix || typeof relPosix !== "string") return false;
  if (relPosix.includes("\0") || relPosix.includes("\\")) return false;
  if (relPosix.startsWith("/") || /^[A-Za-z]:/.test(relPosix)) return false;
  const segs = relPosix.split("/");
  if (segs.some((s) => s === "" || s === ".." || s === ".")) return false;
  return segs.length > 0;
}

/**
 * 校验 tar 归档内的原始路径（允许合法的单个前导 `./` 与目录尾 `/`）
 * @param {string} rawName
 * @param {boolean} isDir
 * @returns {string} 清洗后的相对路径（根目录 `.` 返回空字符串）
 */
function sanitizeTarEntryName(rawName, isDir) {
  if (typeof rawName !== "string") {
    throw new Error("Invalid non-string entry path in tar archive.");
  }
  if (rawName.includes("\0") || rawName.includes("\\")) {
    throw new Error(`Refusing unsafe archive entry path: "${rawName}"`);
  }
  if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`Refusing absolute archive entry path: "${rawName}"`);
  }

  let s = rawName;
  if (s === "." || s === "./") return "";
  if (s.startsWith("./")) {
    s = s.slice(2);
  }
  if (isDir) {
    s = s.replace(/\/+$/, "");
  }
  if (!s || s === ".") return "";

  if (!isSafeRelativeRestorePath(s)) {
    throw new Error(`Refusing unsafe archive entry path (traversal or invalid segment): "${rawName}"`);
  }
  return s;
}

/**
 * 从 512 字节 tar 头读取以 NUL 结尾的 UTF-8 字符串
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function readTarString(buf, start, end) {
  let zero = buf.indexOf(0, start);
  if (zero === -1 || zero > end) zero = end;
  return buf.subarray(start, zero).toString("utf8");
}

/**
 * 从 512 字节 tar 头解析文件大小（兼容标准八进制与 GNU base-256）
 * @param {Buffer} header
 * @returns {number}
 */
function parseTarSize(header) {
  const first = header[124];
  if ((first & 0x80) !== 0) {
    let val = 0;
    for (let i = 125; i < 136; i += 1) {
      val = val * 256 + header[i];
    }
    if (!Number.isSafeInteger(val) || val < 0) {
      throw new Error("Invalid base-256 size in tar header.");
    }
    return val;
  }
  const raw = readTarString(header, 124, 136).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid octal size in tar header: "${raw}"`);
  }
  const val = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new Error("Out-of-range file size in tar header.");
  }
  return val;
}

/**
 * 解析 PAX 扩展头（typeflag 'x' / 'g'）
 * @param {Buffer} data
 * @returns {Record<string, string>}
 */
function parsePaxRecords(data) {
  /** @type {Record<string, string>} */
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = data.subarray(offset, spaceIdx).toString("ascii");
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isInteger(recLen) || recLen <= 0 || offset + recLen > data.length) {
      break;
    }
    const body = data.subarray(spaceIdx + 1, offset + recLen).toString("utf8");
    const trimmed = body.endsWith("\n") ? body.slice(0, -1) : body;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx > 0) {
      out[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
    offset += recLen;
  }
  return out;
}

/**
 * 判断 512 字节块是否全为 0
 * @param {Buffer} block
 * @returns {boolean}
 */
function isZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

/**
 * 在解压前直接解析 tar.gz 头部，硬拦截路径穿越、绝对路径、符号链接、硬链接、设备节点与禁带凭据
 * @param {Buffer} tarGzBuf
 * @returns {{ entries: Array<{ path: string, type: 'file'|'dir', size: number }> }}
 */
export function inspectTarGzSafety(tarGzBuf) {
  /** @type {Buffer} */
  let tarBuf;
  try {
    tarBuf = zlib.gunzipSync(tarGzBuf);
  } catch (err) {
    throw new Error(
      `Invalid gzip/tar.gz archive: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (tarBuf.length < 512 || tarBuf.length % 512 !== 0) {
    throw new Error("Corrupted tar archive: unexpected byte length.");
  }

  /** @type {Array<{ path: string, type: 'file'|'dir', size: number }>} */
  const entries = [];
  /** @type {Record<string, string>} */
  let nextPax = {};
  /** @type {Record<string, string>} */
  let globalPax = {};
  let nextLongName = "";

  let offset = 0;
  let sawAnyEntry = false;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    if (isZeroBlock(header)) {
      break;
    }

    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const typeChar = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const headerSize = parseTarSize(header);
    const effectiveSize =
      nextPax.size !== undefined
        ? Number.parseInt(nextPax.size, 10)
        : globalPax.size !== undefined
          ? Number.parseInt(globalPax.size, 10)
          : headerSize;

    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0) {
      throw new Error("Invalid entry size in tar archive.");
    }

    const paddedSize = Math.ceil(effectiveSize / 512) * 512;
    if (offset + paddedSize > tarBuf.length) {
      throw new Error("Truncated tar archive entry.");
    }
    const payload = tarBuf.subarray(offset, offset + effectiveSize);
    offset += paddedSize;

    if (typeChar === "x") {
      nextPax = { ...nextPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeChar === "g") {
      globalPax = { ...globalPax, ...parsePaxRecords(payload) };
      continue;
    }
    if (typeChar === "L") {
      nextLongName = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeChar === "K") {
      throw new Error("Refusing tar archive containing GNU long link target (symlink/hardlink).");
    }

    const linkName = nextPax.linkpath || readTarString(header, 157, 257);
    const combinedName =
      nextPax.path || nextLongName || (prefix ? `${prefix}/${rawName}` : rawName);

    nextPax = {};
    nextLongName = "";

    // 仅允许普通文件 ('0') 与目录 ('5')；硬拒硬链接 ('1')、符号链接 ('2')、设备节点 ('3','4','6') 等
    if (typeChar === "1") {
      throw new Error(`Refusing hardlink entry in archive: "${combinedName}"`);
    }
    if (typeChar === "2") {
      throw new Error(`Refusing symlink entry in archive: "${combinedName}"`);
    }
    if (typeChar !== "0" && typeChar !== "5") {
      throw new Error(`Refusing unsupported tar entry type "${typeChar}": "${combinedName}"`);
    }
    if (linkName) {
      throw new Error(`Refusing archive entry with link target: "${combinedName}"`);
    }

    sawAnyEntry = true;
    const isDir = typeChar === "5";
    const cleanPath = sanitizeTarEntryName(combinedName, isDir);
    if (!cleanPath) continue;

    const excludedReason = detectExcludedBackupPath(cleanPath);
    if (excludedReason) {
      throw new Error(
        `Refusing archive containing forbidden credential/cache entry "${cleanPath}": ${excludedReason}`
      );
    }

    entries.push({
      path: cleanPath,
      type: isDir ? "dir" : "file",
      size: isDir ? 0 : effectiveSize,
    });
  }

  if (!sawAnyEntry) {
    throw new Error("Tar archive is empty.");
  }

  return { entries };
}

/**
 * 校验 tar.gz 安全性并解压到临时目录
 * @param {Buffer} tarGzBuf
 * @param {string} tmpBase
 * @param {string} extractDir
 */
function verifyAndExtractTarGz(tarGzBuf, tmpBase, extractDir) {
  // 1. 纯 Node 解析 tar 头部（跨平台一致，在解压前硬拦截穿越/绝对路径/软硬链/禁带凭据）
  inspectTarGzSafety(tarGzBuf);

  const tarName = "payload.tar.gz";
  const tarPath = path.join(tmpBase, tarName);
  fs.writeFileSync(tarPath, tarGzBuf, { mode: 0o600 });

  fs.mkdirSync(extractDir, { recursive: true });
  const relDest = path.relative(tmpBase, extractDir);
  const extRes = spawnSync("tar", ["-xzf", tarName, "-C", relDest], {
    cwd: tmpBase,
    encoding: "utf8",
  });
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
 * 递归枚举已解包目录中的所有普通文件（硬检测软链接、硬链接及非常规文件）
 * @param {string} rootDir
 * @returns {{ files: string[], symlinks: string[], hardlinks: string[], special: string[] }}
 */
function walkExtractedFilesStrict(rootDir) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const symlinks = [];
  /** @type {string[]} */
  const hardlinks = [];
  /** @type {string[]} */
  const special = [];

  /** @param {string} cur @param {string} rel */
  const walk = (cur, rel) => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const e of entries) {
      const full = path.join(cur, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        symlinks.push(childRel);
        continue;
      }
      if (lst.isDirectory()) {
        walk(full, childRel);
      } else if (lst.isFile()) {
        if (typeof lst.nlink === "number" && lst.nlink > 1) {
          hardlinks.push(childRel);
        }
        files.push(childRel);
      } else {
        special.push(childRel);
      }
    }
  };
  walk(rootDir, "");
  return { files, symlinks, hardlinks, special };
}

/**
 * 将便携备份包内路径映射到目标目录相对路径，严格保持 private-trio/ 与 archives/ 物理隔离
 * @param {string} bundlePath
 * @param {string} category
 * @returns {string}
 */
export function mapBundlePathToRestoreRelPath(bundlePath, category) {
  if (!isSafeRelativeRestorePath(bundlePath)) {
    throw new Error(`Unsafe bundle path: "${bundlePath}"`);
  }
  if (category === "database" || bundlePath === "db/agent.sqlite") {
    if (bundlePath !== "db/agent.sqlite") {
      throw new Error(`Unexpected database bundle path: "${bundlePath}"`);
    }
    return "data/agent.sqlite";
  }
  if (category === "private-trio") {
    if (!bundlePath.startsWith("private-trio/") || bundlePath.startsWith("archives/")) {
      throw new Error(`Isolation violation: private-trio file outside private-trio/: "${bundlePath}"`);
    }
    return bundlePath;
  }
  if (category === "archives") {
    if (!bundlePath.startsWith("archives/") || bundlePath.startsWith("private-trio/")) {
      throw new Error(`Isolation violation: archive file outside archives/: "${bundlePath}"`);
    }
    return bundlePath;
  }
  if (category === "companion") {
    if (bundlePath.startsWith("private-trio/") || bundlePath.startsWith("archives/")) {
      throw new Error(`Isolation violation: companion file inside isolated dir: "${bundlePath}"`);
    }
    if (bundlePath.startsWith("companion/persona/")) {
      return `config/${bundlePath.slice("companion/persona/".length)}`;
    }
    if (bundlePath.startsWith("companion/config/")) {
      return `config/${bundlePath.slice("companion/config/".length)}`;
    }
    if (bundlePath.startsWith("companion/state/")) {
      return `data/${bundlePath.slice("companion/state/".length)}`;
    }
    if (bundlePath.startsWith("companion/stickers/")) {
      return `config/stickers/${bundlePath.slice("companion/stickers/".length)}`;
    }
    if (bundlePath.startsWith("companion/books/")) {
      return `data/books/${bundlePath.slice("companion/books/".length)}`;
    }
    return bundlePath;
  }
  throw new Error(`Unsupported category "${category}" for bundle entry "${bundlePath}"`);
}

/**
 * 校验 SQLite 数据库文件（PRAGMA quick_check + PRAGMA user_version <= maxSchemaVersion）
 * @param {string} dbFile
 * @param {number} maxSchemaVersion
 * @returns {{ quickCheck: string, userVersion: number }}
 */
function verifySqliteFile(dbFile, maxSchemaVersion) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const checkRow = /** @type {Record<string, unknown> | undefined} */ (
      db.prepare("PRAGMA quick_check").get()
    );
    const checkVal = checkRow ? String(Object.values(checkRow)[0] || "") : "";
    if (checkVal.toLowerCase() !== "ok") {
      throw new Error(`SQLite PRAGMA quick_check failed: ${checkVal || "unknown"}`);
    }
    const verRow = /** @type {{ user_version?: number } | undefined} */ (
      db.prepare("PRAGMA user_version").get()
    );
    const userVersion = Number(verRow?.user_version ?? 0);
    if (!Number.isInteger(userVersion) || userVersion < 0) {
      throw new Error(`Invalid SQLite user_version: ${String(verRow?.user_version)}`);
    }
    if (userVersion > maxSchemaVersion) {
      throw new Error(
        `Refusing restore: SQLite actual user_version (${userVersion}) is newer than supported SCHEMA_VERSION (${maxSchemaVersion}).`
      );
    }
    return { quickCheck: checkVal, userVersion };
  } finally {
    db.close();
  }
}

/**
 * 检查目标目录及其通往 dst 的所有已存在路径段是否包含软链接，或命中禁写凭据路径
 * @param {string} targetDir
 * @param {string} restoreRelPath
 */
function assertSafeTargetWritePath(targetDir, restoreRelPath) {
  if (!isSafeRelativeRestorePath(restoreRelPath)) {
    throw new Error(`Unsafe restore target path: "${restoreRelPath}"`);
  }
  const excludedReason = detectExcludedBackupPath(restoreRelPath);
  if (excludedReason) {
    throw new Error(
      `Refusing to write or overwrite protected credential/excluded path "${restoreRelPath}": ${excludedReason}`
    );
  }
  const segs = restoreRelPath.split("/");
  let cur = targetDir;
  for (let i = 0; i < segs.length; i += 1) {
    cur = path.join(cur, segs[i]);
    if (fs.existsSync(cur)) {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing to write through or overwrite symlink at target path: "${restoreRelPath}"`);
      }
      if (i < segs.length - 1 && !lst.isDirectory()) {
        throw new Error(`Target parent path is not a directory: "${restoreRelPath}"`);
      }
      if (i === segs.length - 1 && lst.isDirectory()) {
        throw new Error(`Target file path collides with existing directory: "${restoreRelPath}"`);
      }
    }
  }
}

/**
 * 固化恢复后的隔离目录权限（private-trio/ 0700/0600，archives/ 0750/0640）
 * @param {string} rootDir
 * @param {Array<{ restoreRelPath: string, category: string }>} files
 */
function applyRestoredIsolationPermissions(rootDir, files) {
  const applyTree = (
    /** @type {string} */ topName,
    /** @type {number} */ dirMode,
    /** @type {number} */ fileMode
  ) => {
    const topRoot = path.join(rootDir, topName);
    let touched = false;
    for (const f of files) {
      if (f.restoreRelPath !== topName && !f.restoreRelPath.startsWith(`${topName}/`)) continue;
      touched = true;
      const absFile = path.join(rootDir, ...f.restoreRelPath.split("/"));
      if (fs.existsSync(absFile)) chmodSafeSync(absFile, fileMode);
      let cur = path.dirname(absFile);
      while (cur.length >= topRoot.length) {
        if (fs.existsSync(cur)) chmodSafeSync(cur, dirMode);
        if (cur === topRoot) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    if (touched && fs.existsSync(topRoot)) {
      chmodSafeSync(topRoot, dirMode);
    }
  };

  applyTree("private-trio", PRIVATE_DIR_MODE, PRIVATE_FILE_MODE);
  applyTree("archives", ARCHIVE_DIR_MODE, ARCHIVE_FILE_MODE);
}

/**
 * 校验并恢复便携搬家备份包（默认 --dry-run 只预演；显式 --apply 才写入）
 *
 * @param {{
 *   bundlePath: string,
 *   targetDir: string,
 *   dryRun?: boolean,
 *   apply?: boolean,
 *   allowNonempty?: boolean,
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   passphraseStdin?: boolean,
 *   stdinText?: string,
 *   allowInteractive?: boolean,
 *   maxSchemaVersion?: number,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 */
export async function restorePortableBackup(opts) {
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : !opts.apply;
  const allowNonempty = Boolean(opts.allowNonempty);
  const maxSchemaVersion =
    typeof opts.maxSchemaVersion === "number" && Number.isFinite(opts.maxSchemaVersion)
      ? Math.trunc(opts.maxSchemaVersion)
      : SCHEMA_VERSION;

  if (!opts.bundlePath || !String(opts.bundlePath).trim()) {
    throw new Error("Backup bundle path (--bundle) is required.");
  }
  if (!opts.targetDir || !String(opts.targetDir).trim()) {
    throw new Error("Target directory (--target) is required.");
  }

  const bundlePath = path.resolve(opts.bundlePath);
  const targetDir = path.resolve(opts.targetDir);

  if (!fs.existsSync(bundlePath) || !fs.statSync(bundlePath).isFile()) {
    throw new Error(`Portable backup file not found: ${bundlePath}`);
  }

  // 1. 安全目标闸门：默认要求目标目录为空（或不存在），非空直接拒绝，绝不静默覆盖
  const targetExisted = fs.existsSync(targetDir);
  let targetWasNonEmpty = false;
  if (targetExisted) {
    const lstat = fs.lstatSync(targetDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      throw new Error(`Target path exists and is not a regular directory: ${targetDir}`);
    }
    const existingEntries = fs.readdirSync(targetDir);
    if (existingEntries.length > 0) {
      targetWasNonEmpty = true;
      if (!allowNonempty) {
        throw new Error(
          `Refusing to restore into non-empty target directory "${targetDir}". Use an empty/new directory, or pass --allow-nonempty explicitly (existing .env and credentials are never overwritten).`
        );
      }
    }
  }

  // 2. 在临时目录解密（如加密）、验签、检 tar 头部、解压、校验双清单与 SQLite，任何失败绝不触碰目标目录
  const rawBuf = fs.readFileSync(bundlePath);
  const encrypted = isEncryptedPortableBackup(rawBuf);
  /** @type {Buffer} */
  let tarGzBuf;

  if (encrypted) {
    const resolved = await resolveBackupPassphrase({
      passphrase: opts.passphrase,
      passphraseEnv: opts.passphraseEnv,
      passphraseStdin: opts.passphraseStdin,
      stdinText: opts.stdinText,
      allowInteractive: opts.allowInteractive !== false,
      confirmInteractive: false,
      promptLabel: "Enter portable backup passphrase to restore: ",
    });
    if (!resolved.passphrase) {
      throw new Error(
        `Passphrase required to restore encrypted portable backup. Provide via --passphrase-env <VAR>, ${DEFAULT_BACKUP_PASSPHRASE_ENV}, --passphrase-stdin, or interactive TTY prompt.`
      );
    }
    const decrypted = decryptPortablePayload(rawBuf, resolved.passphrase);
    tarGzBuf = decrypted.plaintext;
  } else {
    tarGzBuf = rawBuf;
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-portable-restore-"));
  const extractDir = path.join(tmpBase, "extracted");

  try {
    verifyAndExtractTarGz(tarGzBuf, tmpBase, extractDir);

    const { files: extractedFiles, symlinks, hardlinks, special } = walkExtractedFilesStrict(extractDir);
    if (symlinks.length > 0) {
      throw new Error(`Symlinks are forbidden inside portable backup: ${symlinks.join(", ")}`);
    }
    if (hardlinks.length > 0) {
      throw new Error(`Hardlinks are forbidden inside portable backup: ${hardlinks.join(", ")}`);
    }
    if (special.length > 0) {
      throw new Error(`Special non-regular files are forbidden inside portable backup: ${special.join(", ")}`);
    }

    for (const rel of extractedFiles) {
      if (!isSafeRelativeRestorePath(rel)) {
        throw new Error(`Unsafe extracted path: "${rel}"`);
      }
      const forbiddenReason = detectExcludedBackupPath(rel);
      if (forbiddenReason) {
        throw new Error(`Forbidden file extracted ("${rel}"): ${forbiddenReason}`);
      }
    }

    // 3. 校验顶层 MANIFEST.json
    const topManifestPath = path.join(extractDir, "MANIFEST.json");
    if (!fs.existsSync(topManifestPath) || !fs.lstatSync(topManifestPath).isFile()) {
      throw new Error("Portable backup missing top-level MANIFEST.json.");
    }
    /** @type {Record<string, any>} */
    let topManifest;
    try {
      topManifest = JSON.parse(fs.readFileSync(topManifestPath, "utf8"));
    } catch {
      throw new Error("Invalid JSON in top-level MANIFEST.json.");
    }
    if (topManifest?.format !== PORTABLE_BACKUP_FORMAT || !Array.isArray(topManifest.files)) {
      throw new Error("Invalid top-level MANIFEST.json format or missing files list.");
    }

    const manifestSchemaVersion = Number(topManifest.schemaVersion ?? SCHEMA_VERSION);
    if (!Number.isInteger(manifestSchemaVersion) || manifestSchemaVersion < 0) {
      throw new Error(`Invalid schemaVersion in MANIFEST.json: ${String(topManifest.schemaVersion)}`);
    }
    if (manifestSchemaVersion > maxSchemaVersion) {
      throw new Error(
        `Refusing restore: backup schemaVersion (${manifestSchemaVersion}) is newer than supported SCHEMA_VERSION (${maxSchemaVersion}).`
      );
    }

    // 4. 校验独立 private-trio/MANIFEST.json（大小 + 64 位 SHA-256 + 隔离）
    const ptManifestPath = path.join(extractDir, "private-trio", "MANIFEST.json");
    if (!fs.existsSync(ptManifestPath) || !fs.lstatSync(ptManifestPath).isFile()) {
      throw new Error("Portable backup missing isolated private-trio/MANIFEST.json.");
    }
    const ptManifestStat = fs.lstatSync(ptManifestPath);
    const ptManifestSha = computeSha256File(ptManifestPath);

    if (
      !topManifest.privateTrioManifest ||
      typeof topManifest.privateTrioManifest !== "object"
    ) {
      throw new Error("Top-level MANIFEST.json missing privateTrioManifest digest metadata.");
    }
    const expectedPtSha = String(topManifest.privateTrioManifest.sha256 || "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expectedPtSha) || expectedPtSha !== ptManifestSha) {
      throw new Error("private-trio/MANIFEST.json SHA-256 mismatch against top-level MANIFEST.json.");
    }
    if (Number(topManifest.privateTrioManifest.sizeBytes) !== ptManifestStat.size) {
      throw new Error(
        `private-trio/MANIFEST.json size mismatch (expected ${topManifest.privateTrioManifest.sizeBytes}, actual ${ptManifestStat.size}).`
      );
    }

    /** @type {Record<string, any>} */
    let ptManifest;
    try {
      ptManifest = JSON.parse(fs.readFileSync(ptManifestPath, "utf8"));
    } catch {
      throw new Error("Invalid JSON in private-trio/MANIFEST.json.");
    }
    if (
      ptManifest?.format !== PRIVATE_TRIO_MANIFEST_FORMAT ||
      !Array.isArray(ptManifest.files)
    ) {
      throw new Error("Invalid private-trio/MANIFEST.json format.");
    }

    /** @type {Map<string, { sizeBytes: number, sha256: string }>} */
    const ptManifestMap = new Map();
    for (const entry of ptManifest.files) {
      const rel = String(entry?.path || "");
      if (!isSafeRelativeRestorePath(rel)) {
        throw new Error(`Unsafe path in private-trio/MANIFEST.json: "${rel}"`);
      }
      if (!rel.startsWith("private-trio/") || rel.startsWith("archives/")) {
        throw new Error(`Isolation violation in private-trio/MANIFEST.json: "${rel}"`);
      }
      const forbiddenReason = detectExcludedBackupPath(rel);
      if (forbiddenReason) {
        throw new Error(`Forbidden entry in private-trio/MANIFEST.json ("${rel}"): ${forbiddenReason}`);
      }
      const abs = path.join(extractDir, ...rel.split("/"));
      if (!fs.existsSync(abs)) {
        throw new Error(`Missing private-trio file declared in manifest: "${rel}"`);
      }
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Non-regular private-trio file: "${rel}"`);
      }
      const expectedSize = Number(entry?.sizeBytes);
      if (!Number.isInteger(expectedSize) || expectedSize < 0 || lst.size !== expectedSize) {
        throw new Error(
          `Size mismatch for "${rel}" in private-trio/MANIFEST.json (expected ${entry?.sizeBytes}, actual ${lst.size}).`
        );
      }
      const expectedSha = String(entry?.sha256 || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        throw new Error(`Invalid 64-char SHA-256 in private-trio/MANIFEST.json for "${rel}".`);
      }
      const actualSha = computeSha256File(abs);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch for "${rel}" in private-trio/MANIFEST.json.`);
      }
      ptManifestMap.set(rel, { sizeBytes: expectedSize, sha256: expectedSha });
    }

    for (const rel of extractedFiles) {
      if (rel.startsWith("private-trio/") && rel !== "private-trio/MANIFEST.json") {
        if (!ptManifestMap.has(rel)) {
          throw new Error(`Unlisted file inside private-trio/: "${rel}"`);
        }
      }
    }

    // 5. 逐条核对顶层 MANIFEST.json.files（大小 + 64 位 SHA-256 + 隔离 + 无遗漏/多出文件）
    const expectedExtractedSet = new Set(["MANIFEST.json", "private-trio/MANIFEST.json"]);
    /** @type {Set<string>} */
    const plannedRestoreRelSet = new Set(["MANIFEST.restored.json", "private-trio/MANIFEST.json"]);
    /** @type {Set<string>} */
    const seenPtInTop = new Set();

    /** @type {Array<{ srcPath: string, bundlePath: string, restoreRelPath: string, targetPath: string, category: string, section?: string, sizeBytes: number, sha256: string }>} */
    const verifiedFiles = [];

    for (const entry of topManifest.files) {
      const rel = String(entry?.path || "");
      const category = String(entry?.category || "");
      if (!isSafeRelativeRestorePath(rel)) {
        throw new Error(`Invalid path in MANIFEST.json: "${rel}"`);
      }
      const forbiddenReason = detectExcludedBackupPath(rel);
      if (forbiddenReason) {
        throw new Error(`Forbidden entry in MANIFEST.json ("${rel}"): ${forbiddenReason}`);
      }
      if (rel.startsWith("private-trio/") && category !== "private-trio") {
        throw new Error(`Isolation violation: path under private-trio/ has wrong category "${category}": "${rel}"`);
      }
      if (rel.startsWith("archives/") && category !== "archives") {
        throw new Error(`Isolation violation: path under archives/ has wrong category "${category}": "${rel}"`);
      }

      const abs = path.join(extractDir, ...rel.split("/"));
      if (!fs.existsSync(abs)) {
        throw new Error(`Missing file declared in MANIFEST.json: "${rel}"`);
      }
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Non-regular file declared in MANIFEST.json: "${rel}"`);
      }
      const expectedSize = Number(entry?.sizeBytes);
      if (!Number.isInteger(expectedSize) || expectedSize < 0 || lst.size !== expectedSize) {
        throw new Error(
          `Size mismatch for "${rel}" (expected ${entry?.sizeBytes}, actual ${lst.size}).`
        );
      }
      const expectedSha = String(entry?.sha256 || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
        throw new Error(`Invalid 64-char SHA-256 in MANIFEST.json for "${rel}".`);
      }
      const actualSha = computeSha256File(abs);
      if (actualSha !== expectedSha) {
        throw new Error(`SHA-256 mismatch for "${rel}".`);
      }

      if (category === "private-trio") {
        const ptRec = ptManifestMap.get(rel);
        if (!ptRec || ptRec.sizeBytes !== expectedSize || ptRec.sha256 !== expectedSha) {
          throw new Error(`Dual-manifest mismatch for private-trio file: "${rel}"`);
        }
        seenPtInTop.add(rel);
      }

      const restoreRelPath = mapBundlePathToRestoreRelPath(rel, category);
      if (plannedRestoreRelSet.has(restoreRelPath)) {
        throw new Error(`Duplicate restore target path collision: "${restoreRelPath}"`);
      }
      assertSafeTargetWritePath(targetDir, restoreRelPath);
      plannedRestoreRelSet.add(restoreRelPath);
      expectedExtractedSet.add(rel);

      verifiedFiles.push({
        srcPath: abs,
        bundlePath: rel,
        restoreRelPath,
        targetPath: path.join(targetDir, ...restoreRelPath.split("/")),
        category,
        ...(entry?.section ? { section: String(entry.section) } : {}),
        sizeBytes: expectedSize,
        sha256: expectedSha,
      });
    }

    if (seenPtInTop.size !== ptManifestMap.size) {
      throw new Error("Dual-manifest count mismatch between MANIFEST.json and private-trio/MANIFEST.json.");
    }

    for (const rel of extractedFiles) {
      if (!expectedExtractedSet.has(rel)) {
        throw new Error(`Unexpected unlisted file in backup archive: "${rel}"`);
      }
    }

    // 6. 临时区 SQLite PRAGMA quick_check 与 user_version 门禁
    const dbEntry = verifiedFiles.find((f) => f.category === "database");
    let effectiveSchemaVersion = manifestSchemaVersion;
    let sqliteQuickCheck = "none";
    if (dbEntry) {
      const dbCheck = verifySqliteFile(dbEntry.srcPath, maxSchemaVersion);
      effectiveSchemaVersion = dbCheck.userVersion;
      sqliteQuickCheck = dbCheck.quickCheck;
    }

    const counts = {
      database: verifiedFiles.filter((f) => f.category === "database").length,
      companion: verifiedFiles.filter((f) => f.category === "companion").length,
      privateTrio: verifiedFiles.filter((f) => f.category === "private-trio").length,
      archives: verifiedFiles.filter((f) => f.category === "archives").length,
      total: verifiedFiles.length,
    };

    const planSummary = verifiedFiles.map((f) => ({
      bundlePath: f.bundlePath,
      restoreRelPath: f.restoreRelPath,
      targetPath: f.targetPath,
      category: f.category,
      ...(f.section ? { section: f.section } : {}),
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
    }));

    // 7. --dry-run 仅返回预演报告，绝不触碰目标目录
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        bundlePath,
        targetDir,
        encrypted,
        appVersion: typeof topManifest.appVersion === "string" ? topManifest.appVersion : "",
        schemaVersion: effectiveSchemaVersion,
        hasDatabase: Boolean(dbEntry),
        sqliteQuickCheck,
        counts,
        isolation: {
          privateTrioDir: path.join(targetDir, "private-trio"),
          privateTrioManifest: path.join(targetDir, "private-trio", "MANIFEST.json"),
          archivesDir: path.join(targetDir, "archives"),
        },
        files: planSummary,
      };
    }

    // 8. 显式 --apply：原子落位，失败即彻底清理，绝不留下半截脏文件
    if (targetWasNonEmpty && allowNonempty) {
      logger.warn(
        `[restore-portable-backup] WARNING: --allow-nonempty enabled on "${targetDir}". Existing .env and credential files will NOT be overwritten.`
      );
    }

    const parentDir = path.dirname(targetDir);
    fs.mkdirSync(parentDir, { recursive: true });

    if (!targetExisted) {
      const commitTmp = path.join(
        parentDir,
        `.${path.basename(targetDir)}.restore-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
      );
      try {
        fs.mkdirSync(commitTmp, { recursive: true });
        for (const f of verifiedFiles) {
          const dst = path.join(commitTmp, ...f.restoreRelPath.split("/"));
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(f.srcPath, dst);
        }
        // 保留隔离的 private-trio/MANIFEST.json 与顶层 MANIFEST.restored.json
        const ptDst = path.join(commitTmp, "private-trio", "MANIFEST.json");
        fs.mkdirSync(path.dirname(ptDst), { recursive: true });
        fs.copyFileSync(ptManifestPath, ptDst);
        fs.copyFileSync(topManifestPath, path.join(commitTmp, "MANIFEST.restored.json"));

        applyRestoredIsolationPermissions(commitTmp, [
          ...verifiedFiles,
          { restoreRelPath: "private-trio/MANIFEST.json", category: "private-trio" },
        ]);

        if (dbEntry) {
          const stagedFinalDb = path.join(commitTmp, ...dbEntry.restoreRelPath.split("/"));
          const postCheck = verifySqliteFile(stagedFinalDb, maxSchemaVersion);
          sqliteQuickCheck = postCheck.quickCheck;
        }

        fs.renameSync(commitTmp, targetDir);
      } catch (err) {
        fs.rmSync(commitTmp, { recursive: true, force: true });
        throw err;
      }
    } else {
      // 目标目录已存在（空目录，或显式 --allow-nonempty）：逐文件临时落盘再原子 rename
      assertSafeTargetWritePath(targetDir, "private-trio/MANIFEST.json");
      assertSafeTargetWritePath(targetDir, "MANIFEST.restored.json");

      /** @type {string[]} */
      const createdInEmpty = [];
      const wasEmpty = !targetWasNonEmpty;
      try {
        for (const f of verifiedFiles) {
          const dst = f.targetPath;
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          const tmpDst = `${dst}.restore-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
          fs.copyFileSync(f.srcPath, tmpDst);
          fs.renameSync(tmpDst, dst);
          if (wasEmpty) createdInEmpty.push(dst);
        }

        const ptDst = path.join(targetDir, "private-trio", "MANIFEST.json");
        fs.mkdirSync(path.dirname(ptDst), { recursive: true });
        const ptTmp = `${ptDst}.restore-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        fs.copyFileSync(ptManifestPath, ptTmp);
        fs.renameSync(ptTmp, ptDst);
        if (wasEmpty) createdInEmpty.push(ptDst);

        const topDst = path.join(targetDir, "MANIFEST.restored.json");
        const topTmp = `${topDst}.restore-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
        fs.copyFileSync(topManifestPath, topTmp);
        fs.renameSync(topTmp, topDst);
        if (wasEmpty) createdInEmpty.push(topDst);

        applyRestoredIsolationPermissions(targetDir, [
          ...verifiedFiles,
          { restoreRelPath: "private-trio/MANIFEST.json", category: "private-trio" },
        ]);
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

    // 9. 恢复落位后对最终 SQLite 再次执行 PRAGMA quick_check
    if (dbEntry) {
      const restoredDbPath = path.join(targetDir, ...dbEntry.restoreRelPath.split("/"));
      const finalDbCheck = verifySqliteFile(restoredDbPath, maxSchemaVersion);
      sqliteQuickCheck = finalDbCheck.quickCheck;
      effectiveSchemaVersion = finalDbCheck.userVersion;
    }

    return {
      ok: true,
      dryRun: false,
      bundlePath,
      targetDir,
      encrypted,
      appVersion: typeof topManifest.appVersion === "string" ? topManifest.appVersion : "",
      schemaVersion: effectiveSchemaVersion,
      hasDatabase: Boolean(dbEntry),
      sqliteQuickCheck,
      counts,
      isolation: {
        privateTrioDir: path.join(targetDir, "private-trio"),
        privateTrioManifest: path.join(targetDir, "private-trio", "MANIFEST.json"),
        archivesDir: path.join(targetDir, "archives"),
      },
      files: planSummary,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 解析 CLI 参数（硬拒 --passphrase 明文参数；默认 dryRun=true）
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const parsed = {
    bundlePath: "",
    targetDir: "",
    dryRun: true,
    apply: false,
    allowNonempty: false,
    passphraseEnv: "",
    passphraseStdin: false,
    json: false,
    help: false,
  };
  let explicitDryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === "--bundle" || a === "--in") && argv[i + 1]) {
      parsed.bundlePath = argv[++i];
    } else if (a === "--target" && argv[i + 1]) {
      parsed.targetDir = argv[++i];
    } else if (a === "--dry-run") {
      explicitDryRun = true;
      parsed.dryRun = true;
      parsed.apply = false;
    } else if (a === "--apply") {
      parsed.apply = true;
      parsed.dryRun = false;
    } else if (a === "--allow-nonempty") {
      parsed.allowNonempty = true;
    } else if (a === "--passphrase-env" && argv[i + 1]) {
      parsed.passphraseEnv = argv[++i];
    } else if (a === "--passphrase-stdin") {
      parsed.passphraseStdin = true;
    } else if (a === "--json") {
      parsed.json = true;
    } else if (a === "--help" || a === "-h") {
      parsed.help = true;
    } else if (a === "--passphrase" || a.startsWith("--passphrase=")) {
      throw new Error(
        `Refusing --passphrase CLI flag to avoid leaking secrets in process list or shell history. Use --passphrase-env <VAR>, ${DEFAULT_BACKUP_PASSPHRASE_ENV}, --passphrase-stdin, or interactive prompt.`
      );
    }
  }
  if (explicitDryRun) {
    parsed.dryRun = true;
    parsed.apply = false;
  }
  return parsed;
}

/**
 * 判断当前脚本是否作为主模块直接运行（解析软链接）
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
      console.log(`Usage:
  Dry-run preview (default, writes nothing):
    node tools/restore-portable-backup.mjs --bundle <file> --target <dir> [--passphrase-env <VAR> | --passphrase-stdin]
  Apply restore:
    node tools/restore-portable-backup.mjs --bundle <file> --target <dir> --apply [--allow-nonempty] [--passphrase-env <VAR> | --passphrase-stdin]

Options:
  --bundle <file>           Path to .xcbak (XCBAK01 encrypted) or .tar.gz (unencrypted) portable backup
  --target <dir>            Destination directory (must be empty or non-existent unless --allow-nonempty)
  --dry-run                 Verify & preview restore plan without writing files (default)
  --apply                   Actually restore verified files into --target
  --allow-nonempty          Explicitly allow restoring into a non-empty target directory (never overwrites .env/credentials)
  --passphrase-env <VAR>    Read passphrase from env var (default env: ${DEFAULT_BACKUP_PASSPHRASE_ENV})
  --passphrase-stdin        Read passphrase from stdin (first line)
  --json                    Output JSON report
  -h, --help                Show this help
`);
      process.exit(0);
    }

    if (!args.bundlePath || !args.targetDir) {
      console.error(
        "[restore-portable-backup] Missing required --bundle or --target argument. Use --help for usage."
      );
      process.exit(1);
    }

    restorePortableBackup({
      bundlePath: args.bundlePath,
      targetDir: args.targetDir,
      dryRun: args.dryRun,
      apply: args.apply,
      allowNonempty: args.allowNonempty,
      passphraseEnv: args.passphraseEnv || undefined,
      passphraseStdin: args.passphraseStdin,
      logger: args.json
        ? { info: () => {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) }
        : console,
    })
      .then((res) => {
        if (args.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.dryRun) {
          console.log("[restore-portable-backup] DRY-RUN preview (no files written):");
          console.log(`  Bundle     : ${res.bundlePath}`);
          console.log(`  Target     : ${res.targetDir}`);
          console.log(`  Encrypted  : ${res.encrypted ? "yes (scrypt + AES-256-GCM)" : "no (plaintext tar.gz)"}`);
          console.log(`  Version    : v${res.appVersion || "unknown"} (schemaVersion=${res.schemaVersion})`);
          console.log(
            `  Planned    : total=${res.counts.total} (database=${res.counts.database}, companion=${res.counts.companion}, private-trio=${res.counts.privateTrio}, archives=${res.counts.archives})`
          );
          console.log(`  SQLite     : ${res.hasDatabase ? `PRAGMA quick_check=${res.sqliteQuickCheck}` : "none"}`);
          console.log(`  Isolation  : ${res.isolation.privateTrioDir} <-> ${res.isolation.archivesDir}`);
          for (const f of res.files) {
            console.log(`    [${f.category}] ${f.restoreRelPath} -> ${f.targetPath}`);
          }
        } else {
          console.log("[restore-portable-backup] Portable backup restored successfully:");
          console.log(`  Bundle     : ${res.bundlePath}`);
          console.log(`  Target     : ${res.targetDir}`);
          console.log(`  Encrypted  : ${res.encrypted ? "yes (decrypted & authenticated)" : "no (plaintext tar.gz)"}`);
          console.log(`  Version    : v${res.appVersion || "unknown"} (schemaVersion=${res.schemaVersion})`);
          console.log(
            `  Restored   : total=${res.counts.total} (database=${res.counts.database}, companion=${res.counts.companion}, private-trio=${res.counts.privateTrio}, archives=${res.counts.archives})`
          );
          console.log(`  SQLite     : ${res.hasDatabase ? `PRAGMA quick_check=${res.sqliteQuickCheck}` : "none"}`);
          console.log(`  Isolation  : ${res.isolation.privateTrioDir} <-> ${res.isolation.archivesDir}`);
        }
      })
      .catch((err) => {
        console.error(
          `[restore-portable-backup] FAILED: ${err instanceof Error ? err.message : String(err)}`
        );
        process.exit(1);
      });
  } catch (err) {
    console.error(
      `[restore-portable-backup] FAILED: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }
}
