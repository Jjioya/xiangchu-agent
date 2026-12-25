#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent 便携搬家备份工具（Portable Backup Exporter & Verifier）
 *
 * 严格落实两条硬规矩：
 * 1. 加密方式二选一（严禁生成机器随机钥匙）：
 *    - 用户自设口令加密（--passphrase-env <VAR> / --passphrase-stdin / 交互式隐藏输入，使用 Node 内置 crypto 的 scrypt + AES-256-GCM + AAD 头校验，绝不把口令打印进日志或清单）；
 *    - 或显式声明 --unencrypted 供本地离线盘使用（打印醒目风险提示）；
 *    - 默认拒绝在既无口令又未声明 --unencrypted 时落盘。
 * 2. 目录物理隔离：
 *    - 私有三件套（日记、本子、剪贴本及附件/此刻状态）单独归入 private-trio/ 目录，并独立生成 private-trio/MANIFEST.json；
 *    - 冷原文库独立归入 archives/ 目录，严禁与 private-trio/ 混放在同一目录。
 * 3. 安全排除与清单核验：
 *    - 硬排除 .env、*.token、browser.env、私钥（*.pem/*.key/id_rsa 等）、节点缓存（node_modules/.npm/.cache 等）与 cleared-backups/；
 *    - 清单仅记录相对路径、分类、字节大小与 64 位 SHA-256（绝不含任何原文内容）；
 *    - 默认支持 --dry-run 只读预览，显式 --apply 才落盘；支持 --verify <bundle> 完整核验。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import {
  SCHEMA_VERSION,
  createConsistentBackupFromFile,
} from "../src/core/session-store.mjs";
import { resolveWorkspacePaths } from "../src/core/private-workspace.mjs";
import { scanResidualHighRisk } from "../src/core/archive-redactor.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

/** 加密封装魔数（8 字节） */
export const PORTABLE_BACKUP_MAGIC = Buffer.from("XCBAK01\0", "ascii");
export const PORTABLE_BACKUP_FORMAT = "xiangchu-portable-backup";
export const PRIVATE_TRIO_MANIFEST_FORMAT = "xiangchu-private-trio-manifest";
export const PORTABLE_MANIFEST_VERSION = 1;
export const DEFAULT_BACKUP_PASSPHRASE_ENV = "PORTABLE_BACKUP_PASSPHRASE";
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 65536,
  r: 8,
  p: 1,
  keyLen: 32,
});

const MAX_SCRYPT_N = 1 << 20;
const MAX_SCRYPT_R = 32;
const MAX_SCRYPT_P = 8;
/** 解密侧硬限 scrypt 内存预算（128 MiB），防止恶意包头在鉴权前触发 OOM DoS */
const MAX_SCRYPT_MAXMEM = 128 * 1024 * 1024;
const TAR_MAX_BUFFER = 64 * 1024 * 1024;

export const EXCLUDED_BACKUP_RULES = Object.freeze([
  ".env / *.env (except .env.example / .env.sample)",
  ".env.* / .envrc / .env~",
  "*.token",
  "browser.env",
  "*.pem / *.key / *.p12 / *.pfx / *.ppk / *.jks / id_rsa* / id_ed25519* / id_ecdsa* / id_dsa*",
  "node_modules/ / .npm/ / .pnpm-store/ / .yarn/ / .cache/ / .turbo/ / .vite/ / .next/ / .nuxt/ / *.tsbuildinfo",
  "cleared-backups/",
  "*.sqlite-wal / *.sqlite-shm / *.tmp / *.tmp.*",
  ".git/",
]);

const FORBIDDEN_DIR_SEGMENTS = new Set([
  "cleared-backups",
  "node_modules",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".cache",
  ".turbo",
  ".vite",
  ".next",
  ".nuxt",
  ".git",
]);

const PRIVATE_KEY_EXACT_NAMES = new Set([
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

/**
 * 计算文件 SHA-256（64 位小写 hex，分块流式读取避免整文件常驻内存）
 * @param {string} filePath
 * @returns {string}
 */
export function computeSha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * 计算 Buffer 或字符串的 SHA-256（64 位小写 hex）
 * @param {Buffer | string} data
 * @returns {string}
 */
export function computeSha256Buffer(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * 硬排除安全检查：命中禁带凭据、私钥、节点缓存、WAL/临时文件或 cleared-backups/ 时返回原因，安全返回 null
 * @param {string} relOrAbs
 * @returns {string | null}
 */
export function detectExcludedBackupPath(relOrAbs) {
  const norm = String(relOrAbs || "").replace(/\\/g, "/");
  const segs = norm
    .split("/")
    .map((s) => s.trim().replace(/[. ]+$/, "").toLowerCase())
    .filter(Boolean);
  if (segs.length === 0) return null;

  for (const seg of segs) {
    if (FORBIDDEN_DIR_SEGMENTS.has(seg)) {
      return `forbidden directory segment: ${seg}`;
    }
  }

  const base = segs[segs.length - 1] || "";
  if (
    base === ".env" ||
    base === ".envrc" ||
    base === ".env~" ||
    (base.startsWith(".env.") && base !== ".env.example" && base !== ".env.sample") ||
    (base.endsWith(".env") && base !== ".env.example" && base !== ".env.sample")
  ) {
    return `forbidden env credential file: ${base}`;
  }
  if (base === "browser.env") {
    return "forbidden browser.env credential file";
  }
  if (base.endsWith(".token")) {
    return `forbidden token file: ${base}`;
  }
  if (/\.(?:pem|key|p12|pfx|ppk|jks|keystore)$/i.test(base)) {
    return `forbidden private key file: ${base}`;
  }
  if (
    PRIVATE_KEY_EXACT_NAMES.has(base) ||
    /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?!\.pub$).+$/i.test(base)
  ) {
    return `forbidden ssh private key file: ${base}`;
  }
  if (base.endsWith(".sqlite-wal") || base.endsWith(".sqlite-shm")) {
    return `forbidden sqlite journal file: ${base}`;
  }
  if (base.endsWith(".tsbuildinfo") || base.endsWith(".tmp") || base.includes(".tmp.")) {
    return `forbidden cache/temp file: ${base}`;
  }
  return null;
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
  if (segs.some((s) => s === ".." || s === "." || /[.\s]$/.test(s))) return false;
  return true;
}

/**
 * 判断 Buffer 是否为 XCBAK01 加密便携备份包
 * @param {Buffer} buf
 * @returns {boolean}
 */
export function isEncryptedPortableBackup(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > PORTABLE_BACKUP_MAGIC.length + 4 + 16 &&
    buf.subarray(0, PORTABLE_BACKUP_MAGIC.length).equals(PORTABLE_BACKUP_MAGIC)
  );
}

/**
 * 使用用户自设口令经 Node 内置 crypto (scrypt + AES-256-GCM + AAD) 加密载荷
 * 严禁生成机器随机钥匙；口令长度不足时立即拒绝。
 *
 * @param {Buffer} plaintext
 * @param {string} passphrase
 * @param {{ appVersion: string, schemaVersion: number, createdAt: string }} meta
 * @returns {Buffer}
 */
export function encryptPortablePayload(plaintext, passphrase, meta) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(
      `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters long.`
    );
  }
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, DEFAULT_SCRYPT_PARAMS.keyLen, {
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
    maxmem: MAX_SCRYPT_MAXMEM,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const headerDraft = {
    v: 1,
    format: PORTABLE_BACKUP_FORMAT,
    cipher: "aes-256-gcm",
    kdf: "scrypt",
    kdfParams: { ...DEFAULT_SCRYPT_PARAMS },
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    appVersion: meta.appVersion,
    schemaVersion: meta.schemaVersion,
    createdAt: meta.createdAt,
  };
  // 注：保留 v1 AAD 为纯 headerAad 字节串以兼容 v0.2.27 既有加密包与 restore-portable-backup.mjs
  const headerAad = Buffer.from(JSON.stringify(headerDraft), "utf8");
  cipher.setAAD(headerAad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerAad.length, 0);
  return Buffer.concat([PORTABLE_BACKUP_MAGIC, lenBuf, headerAad, tag, ciphertext]);
}

/**
 * 使用用户口令解密并验签 XCBAK01 加密便携备份包（错口令或篡改立即抛错，绝不回显口令）
 *
 * @param {Buffer} encryptedBuf
 * @param {string} passphrase
 * @returns {{ plaintext: Buffer, header: Record<string, any> }}
 */
export function decryptPortablePayload(encryptedBuf, passphrase) {
  if (!isEncryptedPortableBackup(encryptedBuf)) {
    throw new Error("Input buffer is not a valid XCBAK01 encrypted portable backup.");
  }
  if (typeof passphrase !== "string" || passphrase.length === 0) {
    throw new Error("Passphrase is required to decrypt this portable backup.");
  }

  const magicLen = PORTABLE_BACKUP_MAGIC.length;
  const headerLen = encryptedBuf.readUInt32BE(magicLen);
  const headerStart = magicLen + 4;
  const headerEnd = headerStart + headerLen;
  const tagEnd = headerEnd + 16;

  if (headerLen === 0 || headerLen > 64 * 1024 || tagEnd > encryptedBuf.length) {
    throw new Error("Corrupted portable backup envelope header.");
  }

  const headerAad = encryptedBuf.subarray(headerStart, headerEnd);
  const tag = encryptedBuf.subarray(headerEnd, tagEnd);
  const ciphertext = encryptedBuf.subarray(tagEnd);

  /** @type {Record<string, any>} */
  let header;
  try {
    header = JSON.parse(headerAad.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON in portable backup header.");
  }

  if (
    header?.format !== PORTABLE_BACKUP_FORMAT ||
    header?.cipher !== "aes-256-gcm" ||
    header?.kdf !== "scrypt"
  ) {
    throw new Error("Unsupported portable backup encryption header.");
  }

  const kp = header.kdfParams || {};
  const N = Number(kp.N);
  const r = Number(kp.r);
  const p = Number(kp.p);
  const keyLen = Number(kp.keyLen);
  const estimatedScryptMem = 128 * N * r;
  if (
    !Number.isInteger(N) ||
    N < 1024 ||
    N > MAX_SCRYPT_N ||
    (N & (N - 1)) !== 0 ||
    !Number.isInteger(r) ||
    r < 1 ||
    r > MAX_SCRYPT_R ||
    !Number.isInteger(p) ||
    p < 1 ||
    p > MAX_SCRYPT_P ||
    keyLen !== 32 ||
    !Number.isFinite(estimatedScryptMem) ||
    estimatedScryptMem > MAX_SCRYPT_MAXMEM
  ) {
    throw new Error("Invalid or unsafe scrypt parameters in backup header.");
  }

  const saltHex = typeof header.salt === "string" ? header.salt : "";
  const ivHex = typeof header.iv === "string" ? header.iv : "";
  if (!/^(?:[0-9a-f]{2}){16,64}$/i.test(saltHex) || !/^[0-9a-f]{24}$/i.test(ivHex)) {
    throw new Error("Invalid salt or IV in backup header.");
  }
  const salt = Buffer.from(saltHex, "hex");
  const iv = Buffer.from(ivHex, "hex");

  const key = crypto.scryptSync(passphrase, salt, 32, {
    N,
    r,
    p,
    maxmem: MAX_SCRYPT_MAXMEM,
  });

  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(headerAad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { plaintext, header };
  } catch {
    throw new Error(
      "Decryption failed: invalid passphrase or corrupted/tampered portable backup."
    );
  }
}

/**
 * 交互式隐藏口令输入（TTY 不回显明文字符）
 * @param {string} promptText
 * @returns {Promise<string>}
 */
export function promptHiddenBackupPassphrase(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(
        new Error(
          `Passphrase required in non-interactive mode. Provide via --passphrase-env <VAR> (or ${DEFAULT_BACKUP_PASSPHRASE_ENV}), --passphrase-stdin, or pass --unencrypted explicitly.`
        )
      );
      return;
    }

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = /** @type {any} */ (rl)._writeToOutput;
    /** @type {any} */ (rl)._writeToOutput = function (/** @type {string} */ str) {
      if (str.includes("\n") || str.includes("\r")) {
        process.stdout.write("\n");
      } else if (str === promptText) {
        origWrite.call(this, str);
      }
    };
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(String(answer || ""));
    });
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Passphrase input cancelled by user."));
    });
  });
}

/**
 * 从 stdin 读取首行口令（非空）
 * @returns {Promise<string>}
 */
function readPassphraseFromStdin() {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(Buffer.from(c)));
    process.stdin.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const firstLine = text.replace(/\r?\n[\s\S]*$/, "");
      resolve(firstLine);
    });
    process.stdin.on("error", reject);
  });
}

/**
 * 解析用户自设口令（绝不生成随机钥匙，绝不接受明文 CLI 参数，绝不打印口令）
 * @param {{
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   passphraseStdin?: boolean,
 *   stdinText?: string,
 *   allowInteractive?: boolean,
 *   confirmInteractive?: boolean,
 *   promptLabel?: string
 * }} [opts]
 * @returns {Promise<{ passphrase: string, source: 'direct'|'env'|'stdin'|'tty'|'none' }>}
 */
export async function resolveBackupPassphrase(opts = {}) {
  if (typeof opts.passphrase === "string" && opts.passphrase.length > 0) {
    return { passphrase: opts.passphrase, source: "direct" };
  }
  if (opts.passphraseEnv) {
    const envName = String(opts.passphraseEnv).trim();
    const val = envName ? process.env[envName] : undefined;
    if (typeof val === "string" && val.length > 0) {
      return { passphrase: val, source: "env" };
    }
    throw new Error(
      `Environment variable "${envName}" specified by --passphrase-env is empty or unset.`
    );
  }
  const defaultVal = process.env[DEFAULT_BACKUP_PASSPHRASE_ENV];
  if (typeof defaultVal === "string" && defaultVal.length > 0) {
    return { passphrase: defaultVal, source: "env" };
  }
  if (opts.passphraseStdin) {
    const raw =
      typeof opts.stdinText === "string"
        ? opts.stdinText.replace(/\r?\n[\s\S]*$/, "")
        : await readPassphraseFromStdin();
    if (!raw) {
      throw new Error("No passphrase received on stdin (--passphrase-stdin).");
    }
    return { passphrase: raw, source: "stdin" };
  }
  if (opts.allowInteractive && process.stdin.isTTY) {
    const first = await promptHiddenBackupPassphrase(
      opts.promptLabel || "Set portable backup passphrase (min 8 chars): "
    );
    if (opts.confirmInteractive) {
      const second = await promptHiddenBackupPassphrase("Confirm passphrase: ");
      if (first !== second) {
        throw new Error("Passphrase confirmation mismatch.");
      }
    }
    return { passphrase: first, source: "tty" };
  }
  return { passphrase: "", source: "none" };
}

/**
 * 读取 package.json 版本号
 * @param {string} projectRoot
 * @returns {string}
 */
function readAppVersion(projectRoot) {
  const candidates = [
    path.join(projectRoot, "package.json"),
    path.join(path.dirname(projectRoot), "current", "package.json"),
    path.join(DEFAULT_PROJECT_ROOT, "package.json"),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
        if (typeof pkg?.version === "string" && pkg.version.trim()) {
          return pkg.version.trim();
        }
      }
    } catch {
      // try next
    }
  }
  return "0.0.0";
}

/**
 * 读取原始 runtime.json（不展开环境变量）
 * @param {string} runtimePath
 * @returns {Record<string, any>}
 */
function readRawRuntimeJson(runtimePath) {
  try {
    if (fs.existsSync(runtimePath) && fs.statSync(runtimePath).isFile()) {
      return JSON.parse(fs.readFileSync(runtimePath, "utf8"));
    }
  } catch {
    // ignore invalid json
  }
  return {};
}

/**
 * 解析配置路径（含未展开占位符返回空串）
 * @param {unknown} raw
 * @param {string} projectRoot
 * @returns {string}
 */
function resolveMaybePath(raw, projectRoot) {
  const s = String(raw || "").trim();
  if (!s || /\$\{[^}]+\}/.test(s)) return "";
  return path.isAbsolute(s) ? path.resolve(s) : path.resolve(projectRoot, s);
}

/**
 * 格式化紧凑时间戳 YYYYMMDD-HHmmss
 * @param {Date} [d]
 * @returns {string}
 */
function formatCompactTs(d = new Date()) {
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/**
 * 收集源目录下的安全普通文件列表（不跟随软链接、硬排除凭据/私钥/节点缓存/cleared-backups）
 * @param {string} srcDir
 * @param {string} bundlePrefix
 * @param {{
 *   excludeDirs?: string[],
 *   allowDotFiles?: string[],
 *   skipFileCheck?: (absFile: string) => boolean,
 *   excludedList?: Array<{ path: string, reason: string }>
 * }} opts
 * @param {Array<{ absSrc: string, bundlePath: string, sizeBytes: number }>} out
 */
function collectSafeDirFiles(srcDir, bundlePrefix, opts, out) {
  if (!srcDir || !fs.existsSync(srcDir)) return;
  let realSrcRoot;
  try {
    realSrcRoot = fs.realpathSync(srcDir);
    if (!fs.statSync(realSrcRoot).isDirectory()) return;
  } catch {
    return;
  }

  const allowDotSet = new Set((opts.allowDotFiles || []).map((n) => n.toLowerCase()));
  const realExcludes = (opts.excludeDirs || [])
    .filter(Boolean)
    .map((d) => {
      try {
        const abs = path.resolve(d);
        return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
      } catch {
        return path.resolve(d);
      }
    });

  const isInExclude = (/** @type {string} */ p) => {
    const cmpP = process.platform === "win32" ? p.toLowerCase() : p;
    return realExcludes.some((ex) => {
      const cmpEx = process.platform === "win32" ? ex.toLowerCase() : ex;
      return cmpP === cmpEx || cmpP.startsWith(`${cmpEx}${path.sep}`);
    });
  };

  /** @param {string} curDir @param {string} relPosix */
  const walk = (curDir, relPosix) => {
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name) continue;
      const full = path.join(curDir, entry.name);
      const childRel = relPosix ? `${relPosix}/${entry.name}` : entry.name;
      const excludedReason = detectExcludedBackupPath(full);
      if (excludedReason) {
        opts.excludedList?.push({ path: `${bundlePrefix}/${childRel}`, reason: excludedReason });
        continue;
      }
      if (entry.name.startsWith(".") && !allowDotSet.has(entry.name.toLowerCase())) {
        opts.excludedList?.push({ path: `${bundlePrefix}/${childRel}`, reason: "hidden dot entry" });
        continue;
      }
      if (entry.isSymbolicLink()) {
        opts.excludedList?.push({ path: `${bundlePrefix}/${childRel}`, reason: "symlink skipped" });
        continue;
      }

      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }
      const realExclReason = detectExcludedBackupPath(realFull);
      if (realExclReason) {
        opts.excludedList?.push({ path: `${bundlePrefix}/${childRel}`, reason: realExclReason });
        continue;
      }
      const cmpFull = process.platform === "win32" ? realFull.toLowerCase() : realFull;
      const cmpRoot = process.platform === "win32" ? realSrcRoot.toLowerCase() : realSrcRoot;
      if (!cmpFull.startsWith(`${cmpRoot}${path.sep}`)) {
        opts.excludedList?.push({ path: `${bundlePrefix}/${childRel}`, reason: "escaped source root" });
        continue;
      }
      if (isInExclude(realFull)) {
        continue;
      }

      if (stat.isDirectory()) {
        walk(realFull, childRel);
      } else if (stat.isFile()) {
        if (opts.skipFileCheck && opts.skipFileCheck(realFull)) continue;
        out.push({
          absSrc: realFull,
          bundlePath: `${bundlePrefix}/${childRel}`,
          sizeBytes: stat.size,
        });
      }
    }
  };

  walk(realSrcRoot, "");
}

/**
 * 自动探测本地冷原文库目录（若未显式传 --archives-dir）
 * @param {string} projectRoot
 * @param {string[]} privateDirs
 * @returns {string}
 */
function detectArchivesDir(projectRoot, privateDirs) {
  const candidates = [
    path.join(projectRoot, "archives"),
    path.join(projectRoot, "butler-read", "archives"),
    path.join(projectRoot, "shared", "butler-read", "archives"),
    path.join(projectRoot, "data", "archives"),
  ];
  const privateRealSet = new Set(
    privateDirs
      .filter(Boolean)
      .map((d) => {
        try {
          const r = fs.existsSync(d) ? fs.realpathSync(d) : path.resolve(d);
          return process.platform === "win32" ? r.toLowerCase() : r;
        } catch {
          return path.resolve(d);
        }
      })
  );
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
        const real = fs.realpathSync(cand);
        const cmp = process.platform === "win32" ? real.toLowerCase() : real;
        if (!privateRealSet.has(cmp)) return real;
      }
    } catch {
      // skip
    }
  }
  return "";
}

/**
 * 扫描顶层目录中的禁带文件仅作 dry-run/统计可见（绝不纳入打包，绝不打印内容）
 * @param {string[]} dirsToScan
 * @param {Array<{ path: string, reason: string }>} excludedList
 */
function scanKnownSensitiveLocations(dirsToScan, excludedList) {
  /** @type {Set<string>} */
  const seen = new Set();
  for (const dir of dirsToScan) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const key = process.platform === "win32" ? full.toLowerCase() : full;
      if (seen.has(key)) continue;
      seen.add(key);
      const reason = detectExcludedBackupPath(full);
      if (reason) {
        excludedList.push({ path: entry.name, reason });
      }
    }
  }
}

/**
 * 执行便携搬家备份导出（默认 --dry-run；显式 --apply 才落盘）
 *
 * @param {{
 *   projectRoot?: string,
 *   outPath?: string,
 *   dbPath?: string,
 *   runtimeConfigPath?: string,
 *   privateDir?: string,
 *   archivesDir?: string,
 *   includeArchives?: boolean,
 *   dryRun?: boolean,
 *   apply?: boolean,
 *   unencrypted?: boolean,
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   passphraseStdin?: boolean,
 *   stdinText?: string,
 *   allowInteractive?: boolean,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} [opts]
 */
export async function exportPortableBackup(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || DEFAULT_PROJECT_ROOT);
  const logger = opts.logger ?? console;
  const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : !opts.apply;
  const unencrypted = Boolean(opts.unencrypted);
  const appVersion = readAppVersion(projectRoot);
  const nowIso = new Date().toISOString();

  // 1. 加密方式二选一校验（严禁生成机器随机钥匙；严禁同时指定口令与 --unencrypted）
  const hasExplicitPassphraseInput = Boolean(
    (typeof opts.passphrase === "string" && opts.passphrase.length > 0) ||
      opts.passphraseEnv ||
      opts.passphraseStdin
  );
  if (unencrypted && hasExplicitPassphraseInput) {
    throw new Error(
      "Cannot combine --unencrypted with a passphrase option; choose either user passphrase encryption OR --unencrypted."
    );
  }

  let passphrase = "";
  let encryptionMode = /** @type {'passphrase'|'unencrypted'|'unset'} */ (
    unencrypted ? "unencrypted" : "unset"
  );

  if (unencrypted) {
    if (!dryRun) {
      logger.warn(
        "[export-portable-backup] WARNING: --unencrypted enabled! Exporting PLAINTEXT portable backup for local offline storage only. Keep offline media secure!"
      );
    }
  } else {
    const resolved = await resolveBackupPassphrase({
      passphrase: opts.passphrase,
      passphraseEnv: opts.passphraseEnv,
      passphraseStdin: opts.passphraseStdin,
      stdinText: opts.stdinText,
      allowInteractive: !dryRun && opts.allowInteractive !== false,
      confirmInteractive: !dryRun,
    });
    if (resolved.passphrase) {
      if (resolved.passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
        throw new Error(
          `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters long.`
        );
      }
      passphrase = resolved.passphrase;
      encryptionMode = "passphrase";
    } else if (!dryRun) {
      throw new Error(
        `Refusing to write backup without encryption mode: provide a user passphrase (via --passphrase-env <VAR>, ${DEFAULT_BACKUP_PASSPHRASE_ENV}, --passphrase-stdin, or interactive prompt) OR explicitly pass --unencrypted for local offline media. Machine-generated random keys are prohibited.`
      );
    }
  }

  const runtimeConfigPath = resolveMaybePath(
    opts.runtimeConfigPath || path.join(projectRoot, "config", "runtime.json"),
    projectRoot
  );
  const rawRuntime = readRawRuntimeJson(runtimeConfigPath);
  const dbPath = resolveMaybePath(
    opts.dbPath || path.join(projectRoot, "data", "agent.sqlite"),
    projectRoot
  );
  const hasDb = Boolean(dbPath && fs.existsSync(dbPath) && fs.statSync(dbPath).isFile());
  const dataDir = dbPath ? path.dirname(dbPath) : path.join(projectRoot, "data");

  // 解析私有三件套路径（支持 runtime.json 配置 + --private-dir + 中英文目录名回落）
  const pwCfg =
    rawRuntime.privateWorkspace && typeof rawRuntime.privateWorkspace === "object"
      ? { ...rawRuntime.privateWorkspace }
      : {};
  if (opts.privateDir) {
    pwCfg.dir = path.resolve(opts.privateDir);
  }
  const wsPaths = resolveWorkspacePaths(pwCfg, projectRoot);

  /** @type {Array<{ dir: string, section: 'diary'|'notebook'|'scrapbook'|'scrapbook-attachments'|'presence', excludeDirs?: string[] }>} */
  const privateDirCandidates = [];
  /** @type {Array<{ file: string, section: 'diary'|'notebook'|'scrapbook'|'presence' }>} */
  const privateFileCandidates = [];

  const scrapExcludes = wsPaths.scrapbookAttachmentsDir ? [wsPaths.scrapbookAttachmentsDir] : [];
  if (wsPaths.notebookPath && fs.existsSync(wsPaths.notebookPath)) {
    privateFileCandidates.push({ file: wsPaths.notebookPath, section: "notebook" });
  }
  if (wsPaths.notebookDir) {
    privateDirCandidates.push({ dir: wsPaths.notebookDir, section: "notebook" });
  }
  if (wsPaths.scrapbookPath && fs.existsSync(wsPaths.scrapbookPath)) {
    privateFileCandidates.push({ file: wsPaths.scrapbookPath, section: "scrapbook" });
  }
  if (wsPaths.scrapbookDir) {
    privateDirCandidates.push({
      dir: wsPaths.scrapbookDir,
      section: "scrapbook",
      excludeDirs: scrapExcludes,
    });
  }
  if (wsPaths.scrapbookAttachmentsDir) {
    privateDirCandidates.push({
      dir: wsPaths.scrapbookAttachmentsDir,
      section: "scrapbook-attachments",
    });
  }
  if (wsPaths.diaryDir) {
    privateDirCandidates.push({ dir: wsPaths.diaryDir, section: "diary" });
  }
  if (wsPaths.presencePath && fs.existsSync(wsPaths.presencePath)) {
    privateFileCandidates.push({ file: wsPaths.presencePath, section: "presence" });
  }

  // 兼容标准私有目录（如 --private-dir 下的英文/中文目录，或 projectRoot/private 下）
  const extraPrivateRoots = [
    opts.privateDir ? path.resolve(opts.privateDir) : "",
    path.join(projectRoot, "private"),
    path.join(projectRoot, "private-trio"),
  ].filter(Boolean);
  /** @type {Array<[string, 'diary'|'notebook'|'scrapbook'|'scrapbook-attachments'|'presence']>} */
  const standardPrivateSubdirs = [
    ["日记", "diary"],
    ["diary", "diary"],
    ["本子", "notebook"],
    ["notebook", "notebook"],
    ["剪贴本", "scrapbook"],
    ["scrapbook", "scrapbook"],
    ["scrapbook-attachments", "scrapbook-attachments"],
    ["presence", "presence"],
  ];
  for (const root of extraPrivateRoots) {
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
    for (const [subName, section] of standardPrivateSubdirs) {
      const subPath = path.join(root, subName);
      if (fs.existsSync(subPath) && fs.statSync(subPath).isDirectory()) {
        privateDirCandidates.push({ dir: subPath, section });
      }
    }
    for (const [fileName, section] of /** @type {Array<[string, 'notebook'|'scrapbook'|'presence']>} */ ([
      ["本子.md", "notebook"],
      ["notebook.md", "notebook"],
      ["剪贴本.md", "scrapbook"],
      ["scrapbook.md", "scrapbook"],
      ["presence.json", "presence"],
    ])) {
      const fPath = path.join(root, fileName);
      if (fs.existsSync(fPath) && fs.statSync(fPath).isFile()) {
        privateFileCandidates.push({ file: fPath, section });
      }
    }
  }

  const allPrivateDirPaths = [
    ...privateDirCandidates.map((c) => c.dir),
    ...extraPrivateRoots,
  ].filter(Boolean);

  // 解析冷原文库目录（严禁与 private-trio/ 混放）
  const includeArchives = opts.includeArchives !== false;
  let archivesDir = "";
  if (includeArchives) {
    if (opts.archivesDir) {
      archivesDir = path.resolve(opts.archivesDir);
      if (!fs.existsSync(archivesDir) || !fs.statSync(archivesDir).isDirectory()) {
        throw new Error(`--archives-dir does not exist or is not a directory: ${archivesDir}`);
      }
    } else {
      archivesDir = detectArchivesDir(projectRoot, allPrivateDirPaths);
    }
  }

  /** @type {Array<{ path: string, reason: string }>} */
  const excludedRecords = [];
  scanKnownSensitiveLocations(
    [
      projectRoot,
      path.join(projectRoot, "config"),
      dataDir,
      ...extraPrivateRoots,
      ...(archivesDir ? [archivesDir] : []),
    ],
    excludedRecords
  );

  /** @type {Array<{ absSrc: string, bundlePath: string, category: 'database'|'companion'|'private-trio'|'archives', section?: string, sizeBytes: number }>} */
  const plannedFiles = [];
  /** @type {Set<string>} */
  const addedBundlePaths = new Set();
  /** @type {Set<string>} */
  const seenPrivateRealFiles = new Set();

  /**
   * @param {string} absSrc
   * @param {string} bundlePath
   * @param {'companion'|'private-trio'|'archives'} category
   * @param {string} [section]
   */
  const addSingleSource = (absSrc, bundlePath, category, section) => {
    if (!absSrc || addedBundlePaths.has(bundlePath)) return;
    const excl = detectExcludedBackupPath(absSrc);
    if (excl) {
      excludedRecords.push({ path: bundlePath, reason: excl });
      return;
    }
    if (!fs.existsSync(absSrc)) return;
    try {
      const lstat = fs.lstatSync(absSrc);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      const real = fs.realpathSync(absSrc);
      const realExcl = detectExcludedBackupPath(real);
      if (realExcl) {
        excludedRecords.push({ path: bundlePath, reason: realExcl });
        return;
      }
      if (category === "private-trio") {
        const key = process.platform === "win32" ? real.toLowerCase() : real;
        if (seenPrivateRealFiles.has(key)) return;
        seenPrivateRealFiles.add(key);
      }
      addedBundlePaths.add(bundlePath);
      plannedFiles.push({
        absSrc: real,
        bundlePath,
        category,
        ...(section ? { section } : {}),
        sizeBytes: fs.statSync(real).size,
      });
    } catch {
      // skip unreadable optional file
    }
  };

  // A. 伴侣核心（persona / config / stickers / state / books）
  const personaCoreSrc =
    (wsPaths.personaCorePath && fs.existsSync(wsPaths.personaCorePath)
      ? wsPaths.personaCorePath
      : "") || path.join(projectRoot, "config", "persona-core.md");
  addSingleSource(personaCoreSrc, "companion/persona/persona-core.md", "companion", "persona");
  addSingleSource(
    path.join(projectRoot, "config", "host-manual.md"),
    "companion/persona/host-manual.md",
    "companion",
    "persona"
  );
  addSingleSource(
    path.join(projectRoot, "config", "lorebook.json"),
    "companion/persona/lorebook.json",
    "companion",
    "persona"
  );
  addSingleSource(
    path.join(projectRoot, "config", "few-shots.json"),
    "companion/persona/few-shots.json",
    "companion",
    "persona"
  );
  addSingleSource(runtimeConfigPath, "companion/config/runtime.json", "companion", "config");
  addSingleSource(
    path.join(projectRoot, "config", "agent.config.mjs"),
    "companion/config/agent.config.mjs",
    "companion",
    "config"
  );
  addSingleSource(
    path.join(dataDir, "wake-ledger.json"),
    "companion/state/wake-ledger.json",
    "companion",
    "state"
  );

  const stickersDir = resolveMaybePath(
    rawRuntime.images?.whitelistDir || path.join(projectRoot, "config", "stickers"),
    projectRoot
  );
  /** @type {Array<{ absSrc: string, bundlePath: string, sizeBytes: number }>} */
  const stickerCollected = [];
  collectSafeDirFiles(
    stickersDir,
    "companion/stickers",
    { excludeDirs: [...allPrivateDirPaths, ...(archivesDir ? [archivesDir] : [])], excludedList: excludedRecords },
    stickerCollected
  );
  for (const item of stickerCollected) {
    if (!addedBundlePaths.has(item.bundlePath)) {
      addedBundlePaths.add(item.bundlePath);
      plannedFiles.push({ ...item, category: "companion", section: "stickers" });
    }
  }

  const booksDir = resolveMaybePath(
    rawRuntime.books?.uploadDir || path.join(dataDir, "books"),
    projectRoot
  );
  /** @type {Array<{ absSrc: string, bundlePath: string, sizeBytes: number }>} */
  const booksCollected = [];
  collectSafeDirFiles(
    booksDir,
    "companion/books",
    { excludeDirs: [...allPrivateDirPaths, ...(archivesDir ? [archivesDir] : [])], excludedList: excludedRecords },
    booksCollected
  );
  for (const item of booksCollected) {
    if (!addedBundlePaths.has(item.bundlePath)) {
      addedBundlePaths.add(item.bundlePath);
      plannedFiles.push({ ...item, category: "companion", section: "books" });
    }
  }

  // B. 私有三件套（硬隔离在 private-trio/ 下，严禁混入 archives/）
  for (const pf of privateFileCandidates) {
    addSingleSource(
      pf.file,
      `private-trio/${pf.section}/${path.basename(pf.file)}`,
      "private-trio",
      pf.section
    );
  }
  for (const pd of privateDirCandidates) {
    /** @type {Array<{ absSrc: string, bundlePath: string, sizeBytes: number }>} */
    const collected = [];
    collectSafeDirFiles(
      pd.dir,
      `private-trio/${pd.section}`,
      {
        excludeDirs: [...(pd.excludeDirs || []), ...(archivesDir ? [archivesDir] : [])],
        skipFileCheck: (absFile) => {
          const key = process.platform === "win32" ? absFile.toLowerCase() : absFile;
          if (seenPrivateRealFiles.has(key)) return true;
          seenPrivateRealFiles.add(key);
          return false;
        },
        excludedList: excludedRecords,
      },
      collected
    );
    for (const item of collected) {
      if (!addedBundlePaths.has(item.bundlePath)) {
        addedBundlePaths.add(item.bundlePath);
        plannedFiles.push({ ...item, category: "private-trio", section: pd.section });
      }
    }
  }

  // C. 冷原文库（硬隔离在 archives/ 下，严禁混入 private-trio/）
  if (archivesDir) {
    /** @type {Array<{ absSrc: string, bundlePath: string, sizeBytes: number }>} */
    const archivesCollected = [];
    collectSafeDirFiles(
      archivesDir,
      "archives",
      {
        excludeDirs: allPrivateDirPaths,
        allowDotFiles: [".import-state.json"],
        skipFileCheck: (absFile) => {
          const key = process.platform === "win32" ? absFile.toLowerCase() : absFile;
          return seenPrivateRealFiles.has(key);
        },
        excludedList: excludedRecords,
      },
      archivesCollected
    );
    for (const item of archivesCollected) {
      if (!addedBundlePaths.has(item.bundlePath)) {
        addedBundlePaths.add(item.bundlePath);
        plannedFiles.push({ ...item, category: "archives" });
      }
    }
  }

  const defaultExt = unencrypted ? ".tar.gz" : ".xcbak";
  const outPath = path.resolve(
    opts.outPath ||
      path.join(
        projectRoot,
        "dist",
        `xiangchu-portable-v${appVersion}-${formatCompactTs()}${defaultExt}`
      )
  );
  const sha256Path = `${outPath}.sha256`;

  // --dry-run 仅计算清单预览，绝不写盘、绝不改库、绝不泄露口令
  if (dryRun) {
    /** @type {Array<{ path: string, category: string, section?: string, sizeBytes: number, sha256: string }>} */
    const previewFiles = [];
    if (hasDb) {
      const dbStat = fs.statSync(dbPath);
      previewFiles.push({
        path: "db/agent.sqlite",
        category: "database",
        sizeBytes: dbStat.size,
        sha256: "(snapshot-on-apply)",
      });
    }
    for (const item of plannedFiles) {
      previewFiles.push({
        path: item.bundlePath,
        category: item.category,
        ...(item.section ? { section: item.section } : {}),
        sizeBytes: item.sizeBytes,
        sha256: computeSha256File(item.absSrc),
      });
    }
    previewFiles.sort((a, b) => a.path.localeCompare(b.path));
    const privateTrioFiles = previewFiles.filter((f) => f.category === "private-trio");
    const archiveFiles = previewFiles.filter((f) => f.category === "archives");
    const companionFiles = previewFiles.filter((f) => f.category === "companion");

    return {
      ok: true,
      dryRun: true,
      outPath,
      encrypted: encryptionMode === "passphrase",
      encryptionMode,
      appVersion,
      schemaVersion: SCHEMA_VERSION,
      hasDatabase: hasDb,
      companionFileCount: companionFiles.length,
      privateTrioFileCount: privateTrioFiles.length,
      archiveFileCount: archiveFiles.length,
      totalFileCount: previewFiles.length,
      excludedCount: excludedRecords.length,
      excludedSamples: excludedRecords.slice(0, 30),
      isolation: {
        privateTrioDir: "private-trio",
        privateTrioManifest: "private-trio/MANIFEST.json",
        archivesDir: "archives",
      },
      files: previewFiles,
    };
  }

  // 2. 实际落盘：在临时隔离区构造目录树、WAL 一致性快照、双清单、tar.gz 与（可选）加密
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-portable-export-"));
  const stageDir = path.join(tmpBase, "bundle");
  fs.mkdirSync(stageDir, { recursive: true });

  /** @type {Array<{ path: string, category: string, section?: string, sizeBytes: number, sha256: string }>} */
  const manifestFiles = [];
  let effectiveSchemaVersion = SCHEMA_VERSION;

  try {
    if (hasDb) {
      const stagedDbPath = path.join(stageDir, "db", "agent.sqlite");
      const dbSnap = createConsistentBackupFromFile(dbPath, stagedDbPath, { readOnly: true });
      effectiveSchemaVersion = dbSnap.schemaVersion;
      const dbStat = fs.statSync(stagedDbPath);
      manifestFiles.push({
        path: "db/agent.sqlite",
        category: "database",
        sizeBytes: dbStat.size,
        sha256: computeSha256File(stagedDbPath),
      });
    }

    for (const item of plannedFiles) {
      let lst;
      try {
        lst = fs.lstatSync(item.absSrc);
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err)?.code === "ENOENT") {
          logger?.warn?.(
            `[export-portable-backup] Skipped vanished transient file during staging: ${item.bundlePath}`
          );
          continue;
        }
        throw err;
      }
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing symlink during backup staging: ${item.bundlePath}`);
      }
      if (lst.nlink > 1) {
        logger?.warn?.(
          `[export-portable-backup] Hardlink detected (nlink=${lst.nlink}) while staging: ${item.bundlePath}`
        );
      }

      const dst = path.join(stageDir, ...item.bundlePath.split("/"));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(item.absSrc, dst);
      if (item.section === "config" && /\.(?:json|mjs|js|ya?ml|toml|txt)$/i.test(item.bundlePath)) {
        try {
          const cfgText = fs.readFileSync(dst, "utf8");
          const residual = scanResidualHighRisk(cfgText);
          if (residual.hasHighRisk) {
            logger?.warn?.(
              `[export-portable-backup] WARNING: residual high-risk credential pattern(s) detected in ${item.bundlePath} (${Object.keys(residual.ruleHits).join(", ")}, count=${residual.totalHits}). Prefer \${ENV_VAR} placeholders instead of hardcoded secrets.`
            );
          }
        } catch {
          // ignore non-UTF8 config read errors
        }
      }
      const st = fs.statSync(dst);
      manifestFiles.push({
        path: item.bundlePath,
        category: item.category,
        ...(item.section ? { section: item.section } : {}),
        sizeBytes: st.size,
        sha256: computeSha256File(dst),
      });
    }

    manifestFiles.sort((a, b) => a.path.localeCompare(b.path));

    // 双重隔离断言：private-trio/ 与 archives/ 严禁交叉混放
    const privateTrioFiles = manifestFiles.filter((f) => f.category === "private-trio");
    const archiveFiles = manifestFiles.filter((f) => f.category === "archives");
    const companionFiles = manifestFiles.filter((f) => f.category === "companion");

    for (const pf of privateTrioFiles) {
      if (!pf.path.startsWith("private-trio/") || pf.path.startsWith("archives/")) {
        throw new Error(`Isolation violation: private-trio entry outside private-trio/: ${pf.path}`);
      }
    }
    for (const af of archiveFiles) {
      if (!af.path.startsWith("archives/") || af.path.startsWith("private-trio/")) {
        throw new Error(`Isolation violation: archives entry outside archives/: ${af.path}`);
      }
    }

    // 独立生成 private-trio/MANIFEST.json（不含原文内容）
    const privateTrioDirStaged = path.join(stageDir, "private-trio");
    fs.mkdirSync(privateTrioDirStaged, { recursive: true });
    const privateTrioManifest = {
      format: PRIVATE_TRIO_MANIFEST_FORMAT,
      manifestVersion: PORTABLE_MANIFEST_VERSION,
      isolated: true,
      createdAt: nowIso,
      sections: ["diary", "notebook", "scrapbook", "scrapbook-attachments", "presence"],
      fileCount: privateTrioFiles.length,
      totalBytes: privateTrioFiles.reduce((acc, f) => acc + f.sizeBytes, 0),
      files: privateTrioFiles.map((f) => ({
        path: f.path,
        section: f.section || "unknown",
        sizeBytes: f.sizeBytes,
        sha256: f.sha256,
      })),
    };
    const privateTrioManifestPath = path.join(privateTrioDirStaged, "MANIFEST.json");
    const privateTrioManifestJson = `${JSON.stringify(privateTrioManifest, null, 2)}\n`;
    fs.writeFileSync(privateTrioManifestPath, privateTrioManifestJson, {
      encoding: "utf8",
      mode: 0o600,
    });
    const privateTrioManifestBuf = Buffer.from(privateTrioManifestJson, "utf8");

    // 顶层 MANIFEST.json（仅路径/分类/大小/SHA-256，不含原文、不含口令）
    const topManifest = {
      format: PORTABLE_BACKUP_FORMAT,
      manifestVersion: PORTABLE_MANIFEST_VERSION,
      appVersion,
      schemaVersion: effectiveSchemaVersion,
      codeSchemaVersion: SCHEMA_VERSION,
      createdAt: nowIso,
      encrypted: !unencrypted,
      cipher: unencrypted ? "none" : "aes-256-gcm",
      kdf: unencrypted ? "none" : "scrypt",
      isolation: {
        privateTrioDir: "private-trio",
        privateTrioManifest: "private-trio/MANIFEST.json",
        archivesDir: "archives",
      },
      privateTrioManifest: {
        path: "private-trio/MANIFEST.json",
        sizeBytes: privateTrioManifestBuf.length,
        sha256: computeSha256Buffer(privateTrioManifestBuf),
      },
      counts: {
        database: hasDb ? 1 : 0,
        companion: companionFiles.length,
        privateTrio: privateTrioFiles.length,
        archives: archiveFiles.length,
        total: manifestFiles.length,
      },
      excludedRules: [...EXCLUDED_BACKUP_RULES],
      files: manifestFiles,
    };

    const topManifestPath = path.join(stageDir, "MANIFEST.json");
    fs.writeFileSync(topManifestPath, `${JSON.stringify(topManifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    // 打 tar.gz（使用 cwd + 相对归档名兼容 Windows GNU tar）
    const tarName = "payload.tar.gz";
    const tarPath = path.join(tmpBase, tarName);
    const tarRes = spawnSync("tar", ["-czf", tarName, "-C", "bundle", "."], {
      cwd: tmpBase,
      encoding: "utf8",
    });
    if (tarRes.error) {
      throw new Error(`Failed to execute tar: ${tarRes.error.message}`);
    }
    if (tarRes.status !== 0) {
      throw new Error(
        `tar packaging failed (exit=${tarRes.status}): ${(tarRes.stderr || tarRes.stdout || "").trim()}`
      );
    }

    const tarBuf = fs.readFileSync(tarPath);
    const finalBuf = unencrypted
      ? tarBuf
      : encryptPortablePayload(tarBuf, passphrase, {
          appVersion,
          schemaVersion: effectiveSchemaVersion,
          createdAt: nowIso,
        });

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpOut = `${outPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpOut, finalBuf, { mode: 0o600 });
    fs.renameSync(tmpOut, outPath);

    const bundleSha256 = computeSha256File(outPath);
    fs.writeFileSync(sha256Path, `${bundleSha256}  ${path.basename(outPath)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    return {
      ok: true,
      dryRun: false,
      outPath,
      sha256Path,
      sha256: bundleSha256,
      sizeBytes: finalBuf.length,
      encrypted: !unencrypted,
      encryptionMode,
      appVersion,
      schemaVersion: effectiveSchemaVersion,
      hasDatabase: hasDb,
      companionFileCount: companionFiles.length,
      privateTrioFileCount: privateTrioFiles.length,
      archiveFileCount: archiveFiles.length,
      totalFileCount: manifestFiles.length,
      excludedCount: excludedRecords.length,
      manifest: topManifest,
      privateTrioManifest,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 递归枚举已解包目录中的所有普通文件（拒绝软链接）
 * @param {string} rootDir
 * @returns {{ files: string[], symlinks: string[] }}
 */
function walkExtractedFiles(rootDir) {
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const symlinks = [];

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
        files.push(childRel);
      }
    }
  };
  walk(rootDir, "");
  return { files, symlinks };
}

/**
 * 校验便携搬家备份包完整性、SHA-256、目录隔离（private-trio/ vs archives/）与零禁带凭据
 *
 * @param {{
 *   bundlePath: string,
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   passphraseStdin?: boolean,
 *   stdinText?: string,
 *   allowInteractive?: boolean
 * }} opts
 * @returns {Promise<{
 *   ok: boolean,
 *   bundlePath: string,
 *   encrypted: boolean,
 *   appVersion?: string,
 *   schemaVersion?: number,
 *   verifiedFileCount: number,
 *   privateTrioFileCount: number,
 *   archiveFileCount: number,
 *   companionFileCount: number,
 *   hasDatabase: boolean,
 *   errors: string[]
 * }>}
 */
export async function verifyPortableBackup(opts) {
  const bundlePath = path.resolve(opts.bundlePath || "");
  if (!bundlePath || !fs.existsSync(bundlePath)) {
    return {
      ok: false,
      bundlePath,
      encrypted: false,
      verifiedFileCount: 0,
      privateTrioFileCount: 0,
      archiveFileCount: 0,
      companionFileCount: 0,
      hasDatabase: false,
      errors: [`Backup file not found: ${bundlePath}`],
    };
  }

  const sidecarShaPath = `${bundlePath}.sha256`;
  if (fs.existsSync(sidecarShaPath)) {
    let sidecarRaw = "";
    try {
      sidecarRaw = fs.readFileSync(sidecarShaPath, "utf8");
    } catch (err) {
      return {
        ok: false,
        bundlePath,
        encrypted: false,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Failed to read sidecar checksum file (${sidecarShaPath}): ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
    const firstLine = sidecarRaw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "";
    const m = firstLine.match(/^([0-9a-f]{64})(?:\s|$)/i);
    if (!m) {
      return {
        ok: false,
        bundlePath,
        encrypted: false,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [`Invalid SHA-256 format in sidecar checksum file: ${sidecarShaPath}`],
      };
    }
    const expectedBundleSha = m[1].toLowerCase();
    const actualBundleSha = computeSha256File(bundlePath);
    if (actualBundleSha !== expectedBundleSha) {
      return {
        ok: false,
        bundlePath,
        encrypted: false,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Bundle SHA-256 mismatch against ${path.basename(sidecarShaPath)} (expected=${expectedBundleSha}, actual=${actualBundleSha})`,
        ],
      };
    }
  }

  const rawBuf = fs.readFileSync(bundlePath);
  const encrypted = isEncryptedPortableBackup(rawBuf);
  const hasPassphraseOpt = Boolean(
    opts.passphrase || opts.passphraseEnv || opts.passphraseStdin || opts.stdinText
  );
  const expectsEncryptedExt = /\.xcbak$/i.test(bundlePath);
  /** @type {Buffer} */
  let tarGzBuf;

  if (encrypted) {
    let passphrase = "";
    try {
      const resolved = await resolveBackupPassphrase({
        passphrase: opts.passphrase,
        passphraseEnv: opts.passphraseEnv,
        passphraseStdin: opts.passphraseStdin,
        stdinText: opts.stdinText,
        allowInteractive: opts.allowInteractive !== false,
        confirmInteractive: false,
        promptLabel: "Enter portable backup passphrase for verification: ",
      });
      passphrase = resolved.passphrase;
    } catch (err) {
      return {
        ok: false,
        bundlePath,
        encrypted: true,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
    if (!passphrase) {
      return {
        ok: false,
        bundlePath,
        encrypted: true,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Passphrase required to verify encrypted backup (pass via --passphrase-env <VAR>, ${DEFAULT_BACKUP_PASSPHRASE_ENV}, or --passphrase-stdin).`,
        ],
      };
    }
    try {
      const dec = decryptPortablePayload(rawBuf, passphrase);
      tarGzBuf = dec.plaintext;
    } catch (err) {
      return {
        ok: false,
        bundlePath,
        encrypted: true,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [err instanceof Error ? err.message : String(err)],
      };
    }
  } else {
    if (hasPassphraseOpt || expectsEncryptedExt) {
      return {
        ok: false,
        bundlePath,
        encrypted: false,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: ["Expected encrypted XCBAK01 backup bundle, got unencrypted archive."],
      };
    }
    if (opts.allowUnencrypted !== true) {
      return {
        ok: false,
        bundlePath,
        encrypted: false,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          "Refusing unencrypted backup archive without explicit --allow-unencrypted (expected encrypted XCBAK01 bundle).",
        ],
      };
    }
    tarGzBuf = rawBuf;
  }

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-portable-verify-"));
  const tarName = "verify.tar.gz";
  const tarPath = path.join(tmpBase, tarName);
  const extractDir = path.join(tmpBase, "extracted");
  /** @type {string[]} */
  const errors = [];

  try {
    fs.writeFileSync(tarPath, tarGzBuf, { mode: 0o600 });

    // 1. 先检查 tar 归档条目类型（拦非普通文件/目录）与路径安全性、零禁带凭据
    const verboseRes = spawnSync("tar", ["-tvzf", tarName], {
      cwd: tmpBase,
      encoding: "utf8",
      maxBuffer: TAR_MAX_BUFFER,
    });
    if (verboseRes.error || verboseRes.status !== 0) {
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Invalid tar.gz archive: ${(verboseRes.stderr || verboseRes.stdout || verboseRes.error?.message || "tar failed").trim()}`,
        ],
      };
    }
    const verboseLines = String(verboseRes.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of verboseLines) {
      const modeChar = line[0];
      if (modeChar !== "-" && modeChar !== "d") {
        errors.push(`Forbidden non-regular/non-directory tar entry (type=${modeChar}): ${line}`);
      }
    }

    const listRes = spawnSync("tar", ["-tzf", tarName], {
      cwd: tmpBase,
      encoding: "utf8",
      maxBuffer: TAR_MAX_BUFFER,
    });
    if (listRes.error || listRes.status !== 0) {
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Invalid tar.gz archive: ${(listRes.stderr || listRes.stdout || listRes.error?.message || "tar failed").trim()}`,
        ],
      };
    }

    const rawEntries = String(listRes.stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/\\/g, "/"))
      .filter(Boolean);

    for (const entry of rawEntries) {
      const clean = entry.replace(/^\.\//, "").replace(/\/+$/, "");
      if (!clean || clean === ".") continue;
      if (!isSafeRelativeBundlePath(clean)) {
        errors.push(`Unsafe archive entry path: ${entry}`);
        continue;
      }
      const forbiddenReason = detectExcludedBackupPath(clean);
      if (forbiddenReason) {
        errors.push(`Forbidden credential/cache entry in archive (${clean}): ${forbiddenReason}`);
      }
    }

    if (errors.length > 0) {
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors,
      };
    }

    // 2. 解压至临时目录并校验无软链接
    fs.mkdirSync(extractDir, { recursive: true });
    const extractArgs =
      process.platform === "win32"
        ? ["-xzf", tarName, "-C", "extracted"]
        : ["--no-same-owner", "--no-same-permissions", "-xzf", tarName, "-C", "extracted"];
    const extractRes = spawnSync("tar", extractArgs, {
      cwd: tmpBase,
      encoding: "utf8",
      maxBuffer: TAR_MAX_BUFFER,
    });
    if (extractRes.error || extractRes.status !== 0) {
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors: [
          `Failed to extract archive: ${(extractRes.stderr || extractRes.stdout || extractRes.error?.message || "").trim()}`,
        ],
      };
    }

    const { files: extractedFiles, symlinks } = walkExtractedFiles(extractDir);
    if (symlinks.length > 0) {
      errors.push(`Symlinks are forbidden inside portable backup: ${symlinks.join(", ")}`);
    }

    // 再次对解压文件逐一执行禁带规则检查
    for (const rel of extractedFiles) {
      const forbiddenReason = detectExcludedBackupPath(rel);
      if (forbiddenReason) {
        errors.push(`Forbidden file extracted (${rel}): ${forbiddenReason}`);
      }
    }

    // 3. 校验顶层 MANIFEST.json
    const topManifestPath = path.join(extractDir, "MANIFEST.json");
    if (!fs.existsSync(topManifestPath)) {
      errors.push("Missing top-level MANIFEST.json");
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors,
      };
    }

    /** @type {Record<string, any>} */
    let topManifest;
    try {
      topManifest = JSON.parse(fs.readFileSync(topManifestPath, "utf8"));
    } catch {
      errors.push("Invalid JSON in top-level MANIFEST.json");
      return {
        ok: false,
        bundlePath,
        encrypted,
        verifiedFileCount: 0,
        privateTrioFileCount: 0,
        archiveFileCount: 0,
        companionFileCount: 0,
        hasDatabase: false,
        errors,
      };
    }

    if (topManifest?.format !== PORTABLE_BACKUP_FORMAT || !Array.isArray(topManifest.files)) {
      errors.push("Invalid top-level MANIFEST.json format or missing files list.");
    }

    // 4. 校验独立 private-trio/MANIFEST.json 与目录隔离
    const ptManifestPath = path.join(extractDir, "private-trio", "MANIFEST.json");
    if (!fs.existsSync(ptManifestPath)) {
      errors.push("Missing isolated private-trio/MANIFEST.json");
    } else {
      const ptStat = fs.statSync(ptManifestPath);
      const ptSha = computeSha256File(ptManifestPath);
      if (topManifest?.privateTrioManifest) {
        if (topManifest.privateTrioManifest.sha256 !== ptSha) {
          errors.push("private-trio/MANIFEST.json SHA-256 mismatch against top-level MANIFEST.json");
        }
        if (topManifest.privateTrioManifest.sizeBytes !== ptStat.size) {
          errors.push("private-trio/MANIFEST.json size mismatch against top-level MANIFEST.json");
        }
      }
      try {
        const ptManifest = JSON.parse(fs.readFileSync(ptManifestPath, "utf8"));
        if (
          ptManifest?.format !== PRIVATE_TRIO_MANIFEST_FORMAT ||
          !Array.isArray(ptManifest.files)
        ) {
          errors.push("Invalid private-trio/MANIFEST.json format");
        } else {
          const ptFileSet = new Set();
          for (const entry of ptManifest.files) {
            const p = String(entry?.path || "");
            if (!p.startsWith("private-trio/") || p.startsWith("archives/")) {
              errors.push(`Isolation violation in private-trio/MANIFEST.json: ${p}`);
              continue;
            }
            ptFileSet.add(p);
            const abs = path.join(extractDir, ...p.split("/"));
            if (!fs.existsSync(abs)) {
              errors.push(`Missing private-trio file declared in manifest: ${p}`);
              continue;
            }
            const st = fs.statSync(abs);
            const sha = computeSha256File(abs);
            if (st.size !== entry.sizeBytes) {
              errors.push(`Size mismatch for ${p} (expected ${entry.sizeBytes}, actual ${st.size})`);
            }
            if (sha !== entry.sha256) {
              errors.push(`SHA-256 mismatch for ${p}`);
            }
          }
          // 确认磁盘上 private-trio/ 下无未登记文件
          for (const rel of extractedFiles) {
            if (rel.startsWith("private-trio/") && rel !== "private-trio/MANIFEST.json") {
              if (!ptFileSet.has(rel)) {
                errors.push(`Unlisted file inside private-trio/: ${rel}`);
              }
            }
          }
        }
      } catch {
        errors.push("Invalid JSON in private-trio/MANIFEST.json");
      }
    }

    // 5. 逐条核对顶层 MANIFEST.json.files（大小 + SHA-256 + 隔离 + 无遗漏/多出文件）
    const expectedFilesSet = new Set(["MANIFEST.json", "private-trio/MANIFEST.json"]);
    let verifiedCount = 0;
    let privateTrioCount = 0;
    let archiveCount = 0;
    let companionCount = 0;
    let hasDatabase = false;

    for (const entry of Array.isArray(topManifest?.files) ? topManifest.files : []) {
      const rel = String(entry?.path || "");
      if (!isSafeRelativeBundlePath(rel)) {
        errors.push(`Invalid path in MANIFEST.json: ${rel}`);
        continue;
      }
      if (entry.category === "private-trio" && !rel.startsWith("private-trio/")) {
        errors.push(`Isolation violation: private-trio file not under private-trio/: ${rel}`);
      }
      if (entry.category === "archives" && !rel.startsWith("archives/")) {
        errors.push(`Isolation violation: archive file not under archives/: ${rel}`);
      }
      if (rel.startsWith("archives/") && entry.category === "private-trio") {
        errors.push(`Isolation violation: private-trio file mixed into archives/: ${rel}`);
      }
      expectedFilesSet.add(rel);
      const abs = path.join(extractDir, ...rel.split("/"));
      if (!fs.existsSync(abs)) {
        errors.push(`Missing file declared in MANIFEST.json: ${rel}`);
        continue;
      }
      const st = fs.statSync(abs);
      const sha = computeSha256File(abs);
      if (st.size !== entry.sizeBytes) {
        errors.push(`Size mismatch for ${rel} (expected ${entry.sizeBytes}, actual ${st.size})`);
        continue;
      }
      if (sha !== entry.sha256) {
        errors.push(`SHA-256 mismatch for ${rel}`);
        continue;
      }
      verifiedCount += 1;
      if (entry.category === "private-trio") privateTrioCount += 1;
      else if (entry.category === "archives") archiveCount += 1;
      else if (entry.category === "companion") companionCount += 1;
      else if (entry.category === "database") hasDatabase = true;
    }

    for (const rel of extractedFiles) {
      if (!expectedFilesSet.has(rel)) {
        errors.push(`Unexpected unlisted file in backup archive: ${rel}`);
      }
    }

    // 6. 若包含 SQLite 数据库，做只读 quick_check
    if (hasDatabase) {
      const dbFile = path.join(extractDir, "db", "agent.sqlite");
      if (fs.existsSync(dbFile)) {
        try {
          const db = new DatabaseSync(dbFile, { readOnly: true });
          try {
            const row = /** @type {{ quick_check?: string } | undefined} */ (
              db.prepare("PRAGMA quick_check").get()
            );
            if (row?.quick_check !== "ok") {
              errors.push(`SQLite quick_check failed: ${String(row?.quick_check || "unknown")}`);
            }
          } finally {
            db.close();
          }
        } catch (err) {
          errors.push(
            `Failed to verify SQLite snapshot: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }

    return {
      ok: errors.length === 0,
      bundlePath,
      encrypted,
      appVersion: typeof topManifest?.appVersion === "string" ? topManifest.appVersion : undefined,
      schemaVersion:
        typeof topManifest?.schemaVersion === "number" ? topManifest.schemaVersion : undefined,
      verifiedFileCount: verifiedCount,
      privateTrioFileCount: privateTrioCount,
      archiveFileCount: archiveCount,
      companionFileCount: companionCount,
      hasDatabase,
      errors,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 解析 CLI 参数（硬拒 --passphrase 明文参数）
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const parsed = {
    projectRoot: "",
    outPath: "",
    dbPath: "",
    runtimeConfigPath: "",
    privateDir: "",
    archivesDir: "",
    noArchives: false,
    dryRun: true,
    apply: false,
    unencrypted: false,
    allowUnencrypted: false,
    passphraseEnv: "",
    passphraseStdin: false,
    verifyPath: "",
    json: false,
    help: false,
  };
  let explicitDryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--project-root" && argv[i + 1]) {
      parsed.projectRoot = argv[++i];
    } else if (a === "--out" && argv[i + 1]) {
      parsed.outPath = argv[++i];
    } else if (a === "--db" && argv[i + 1]) {
      parsed.dbPath = argv[++i];
    } else if (a === "--runtime-config" && argv[i + 1]) {
      parsed.runtimeConfigPath = argv[++i];
    } else if (a === "--private-dir" && argv[i + 1]) {
      parsed.privateDir = argv[++i];
    } else if (a === "--archives-dir" && argv[i + 1]) {
      parsed.archivesDir = argv[++i];
    } else if (a === "--no-archives") {
      parsed.noArchives = true;
    } else if (a === "--dry-run") {
      explicitDryRun = true;
      parsed.dryRun = true;
      parsed.apply = false;
    } else if (a === "--apply") {
      parsed.apply = true;
      parsed.dryRun = false;
    } else if (a === "--unencrypted") {
      parsed.unencrypted = true;
    } else if (a === "--allow-unencrypted") {
      parsed.allowUnencrypted = true;
    } else if (a === "--passphrase-env" && argv[i + 1]) {
      parsed.passphraseEnv = argv[++i];
    } else if (a === "--passphrase-stdin") {
      parsed.passphraseStdin = true;
    } else if (a === "--verify" && argv[i + 1]) {
      parsed.verifyPath = argv[++i];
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
  Export (default --dry-run):
    node tools/export-portable-backup.mjs [options] [--apply]
  Verify:
    node tools/export-portable-backup.mjs --verify <bundle-path> [--passphrase-env <VAR> | --passphrase-stdin]

Options:
  --project-root <dir>      Source project/shared directory (default: repo root)
  --out <path>              Output backup file (.xcbak when encrypted, .tar.gz with --unencrypted)
  --db <path>               Explicit path to agent.sqlite (WAL snapshot via VACUUM INTO)
  --runtime-config <path>   Explicit path to runtime.json
  --private-dir <dir>       Explicit private trio root directory (isolated into private-trio/)
  --archives-dir <dir>      Explicit cold archives/ directory (isolated into archives/)
  --no-archives             Skip archives/ directory
  --dry-run                 Read-only preview without writing backup file (default)
  --apply                   Actually write the backup archive to disk
  --passphrase-env <VAR>    Read user passphrase from env var (default env: ${DEFAULT_BACKUP_PASSPHRASE_ENV})
  --passphrase-stdin        Read user passphrase from stdin (first line)
  --unencrypted             Explicitly export unencrypted tar.gz for local offline media
  --allow-unencrypted       Allow --verify to accept unencrypted .tar.gz archives (refused by default)
  --verify <bundle>         Verify backup SHA-256, manifests, private-trio/archives isolation, and zero forbidden credentials
  --json                    Output JSON report
  -h, --help                Show this help
`);
      process.exit(0);
    }

    if (args.verifyPath) {
      verifyPortableBackup({
        bundlePath: args.verifyPath,
        passphraseEnv: args.passphraseEnv || undefined,
        passphraseStdin: args.passphraseStdin,
        allowUnencrypted: args.allowUnencrypted,
      })
        .then((res) => {
          if (args.json) {
            console.log(JSON.stringify(res, null, 2));
          } else if (res.ok) {
            console.log("[export-portable-backup] VERIFY PASS:");
            console.log(`  Bundle    : ${res.bundlePath}`);
            console.log(`  Encrypted : ${res.encrypted ? "yes (scrypt + AES-256-GCM)" : "no (plaintext tar.gz)"}`);
            console.log(
              `  Verified  : ${res.verifiedFileCount} files (db=${res.hasDatabase ? 1 : 0}, companion=${res.companionFileCount}, private-trio=${res.privateTrioFileCount}, archives=${res.archiveFileCount})`
            );
          } else {
            console.error("[export-portable-backup] VERIFY FAILED:");
            for (const e of res.errors) {
              console.error(`  - ${e}`);
            }
          }
          if (!res.ok) process.exit(1);
        })
        .catch((err) => {
          console.error(
            `[export-portable-backup] VERIFY ERROR: ${err instanceof Error ? err.message : String(err)}`
          );
          process.exit(1);
        });
    } else {
      exportPortableBackup({
        projectRoot: args.projectRoot || undefined,
        outPath: args.outPath || undefined,
        dbPath: args.dbPath || undefined,
        runtimeConfigPath: args.runtimeConfigPath || undefined,
        privateDir: args.privateDir || undefined,
        archivesDir: args.archivesDir || undefined,
        includeArchives: !args.noArchives,
        dryRun: args.dryRun,
        apply: args.apply,
        unencrypted: args.unencrypted,
        passphraseEnv: args.passphraseEnv || undefined,
        passphraseStdin: args.passphraseStdin,
        logger: args.json
          ? { info: () => {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) }
          : console,
      })
        .then((res) => {
          if (args.json) {
            const { manifest: _m, privateTrioManifest: _pm, ...summary } = /** @type {any} */ (res);
            console.log(JSON.stringify(summary, null, 2));
          } else if (res.dryRun) {
            console.log("[export-portable-backup] DRY-RUN preview (no files written):");
            console.log(`  Target     : ${res.outPath}`);
            console.log(`  Encryption : ${res.encryptionMode}`);
            console.log(
              `  Planned    : total=${res.totalFileCount} (db=${res.hasDatabase ? 1 : 0}, companion=${res.companionFileCount}, private-trio=${res.privateTrioFileCount}, archives=${res.archiveFileCount})`
            );
            console.log(`  Excluded   : ${res.excludedCount} sensitive/cache item(s) excluded`);
            console.log("  Isolation  : private-trio/ (with private-trio/MANIFEST.json) <-> archives/");
          } else {
            console.log("[export-portable-backup] Portable backup ready:");
            console.log(`  Output     : ${res.outPath} (${res.sizeBytes} bytes)`);
            console.log(`  Encrypted  : ${res.encrypted ? "yes (scrypt + AES-256-GCM)" : "NO (UNENCRYPTED OFFLINE TAR.GZ)"}`);
            console.log(
              `  Contents   : total=${res.totalFileCount} (db=${res.hasDatabase ? 1 : 0}, companion=${res.companionFileCount}, private-trio=${res.privateTrioFileCount}, archives=${res.archiveFileCount})`
            );
            console.log(`  SHA-256    : ${res.sha256}`);
            console.log(`  Checksum   : ${res.sha256Path}`);
          }
        })
        .catch((err) => {
          console.error(
            `[export-portable-backup] FAILED: ${err instanceof Error ? err.message : String(err)}`
          );
          process.exit(1);
        });
    }
  } catch (err) {
    console.error(
      `[export-portable-backup] FAILED: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }
}
