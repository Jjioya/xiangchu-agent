#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent 整箱搬家打包工具（Soul Bundle Packer）
 *
 * 铁律：
 * 1. 数据库严禁直接文件拷贝，必须调用 SQLite WAL 一致性快照（VACUUM INTO + PRAGMA quick_check）；
 * 2. 伴侣核心四件套（数据库快照、人设/规则、配置/表情包、状态/书架）与私有三件套（本子/剪贴本/日记）物理分目录并分清单记录；
 * 3. 生成含 appVersion、schemaVersion、createdAt 与全文件 SHA-256 的 manifest.json；
 * 4. 默认使用用户自设口令加密（scrypt + AES-256-GCM + AAD 头校验，格式魔数 XCSOUL01），
 *    仅支持环境变量（默认 SOUL_PASSPHRASE）或交互式隐藏输入，严禁硬编码或打印明文口令；
 * 5. 可选 --no-encrypt 导出离线明文 tar.gz 包（打印醒目风险提示）。
 *
 * 用法：
 *   SOUL_PASSPHRASE="your-strong-passphrase" node tools/pack-soul.mjs --out ./soul-backup.xcsoul
 *   node tools/pack-soul.mjs --project-root /opt/xiangchu-agent/shared --out ./soul.xcsoul
 *   node tools/pack-soul.mjs --no-encrypt --out ./soul-plain.tar.gz
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  SCHEMA_VERSION,
  createConsistentBackupFromFile,
} from "../src/core/session-store.mjs";
import { resolveWorkspacePaths } from "../src/core/private-workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

/** 加密封装格式魔数（8 字节） */
export const SOUL_BUNDLE_MAGIC = Buffer.from("XCSOUL01", "ascii");
export const SOUL_BUNDLE_FORMAT = "xiangchu-soul-bundle";
export const SOUL_MANIFEST_VERSION = 1;
export const DEFAULT_PASSPHRASE_ENV = "SOUL_PASSPHRASE";
export const MIN_PASSPHRASE_LENGTH = 8;

const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 32,
});

const EXCLUDED_PATTERNS = Object.freeze([
  ".env",
  "*.token",
  "browser.env",
  "cleared-backups/",
  "*.sqlite-wal",
  "*.sqlite-shm",
  "node_modules/",
  ".git/",
]);

/**
 * 计算文件 SHA-256（64 位小写 hex）
 * @param {string} filePath
 * @returns {string}
 */
export function computeSha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * 安全判断路径是否命中禁打规则（.env / *.token / cleared-backups / WAL / SHM / .git / node_modules）
 * @param {string} relOrAbs
 * @returns {boolean}
 */
function isExcludedBundleSource(relOrAbs) {
  const norm = String(relOrAbs || "").replace(/\\/g, "/");
  const segs = norm.split("/").map((s) => s.toLowerCase()).filter(Boolean);
  if (segs.includes("cleared-backups")) return true;
  if (segs.includes("node_modules")) return true;
  if (segs.includes(".git")) return true;
  const base = segs[segs.length - 1] || "";
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) return true;
  if (base === "browser.env") return true;
  if (base.endsWith(".token")) return true;
  if (base.endsWith(".sqlite-wal") || base.endsWith(".sqlite-shm")) return true;
  return false;
}

/**
 * 安全交互式隐藏口令输入（TTY 不回显明文字符）
 * @param {string} promptText
 * @returns {Promise<string>}
 */
export function promptHiddenPassphrase(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(
        new Error(
          `Passphrase required in non-interactive mode. Set environment variable ${DEFAULT_PASSPHRASE_ENV} (or use --passphrase-env <VAR>), or pass --no-encrypt for offline plaintext export.`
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
 * 解析打包/还原口令（绝不从命令行明文参数读取，绝不打印口令）
 * @param {{
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   confirmInteractive?: boolean,
 *   promptLabel?: string
 * }} [opts]
 * @returns {Promise<string>}
 */
export async function resolvePassphrase(opts = {}) {
  if (typeof opts.passphrase === "string") {
    return opts.passphrase;
  }
  const envName = String(opts.passphraseEnv || DEFAULT_PASSPHRASE_ENV).trim();
  const fromEnv = envName ? process.env[envName] : undefined;
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    return fromEnv;
  }
  const first = await promptHiddenPassphrase(
    opts.promptLabel || "Enter soul bundle passphrase: "
  );
  if (opts.confirmInteractive) {
    const second = await promptHiddenPassphrase("Confirm passphrase: ");
    if (first !== second) {
      throw new Error("Passphrase confirmation mismatch.");
    }
  }
  return first;
}

/**
 * 使用 scrypt + AES-256-GCM 加密 Buffer（头部元数据 JSON 作为 AAD 防篡改绑定）
 * @param {Buffer} plaintext
 * @param {string} passphrase
 * @param {{ appVersion: string, schemaVersion: number, createdAt: string }} meta
 * @returns {Buffer}
 */
export function encryptSoulPayload(plaintext, passphrase, meta) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`
    );
  }
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, DEFAULT_SCRYPT_PARAMS.keyLen, {
    N: DEFAULT_SCRYPT_PARAMS.N,
    r: DEFAULT_SCRYPT_PARAMS.r,
    p: DEFAULT_SCRYPT_PARAMS.p,
    maxmem: 64 * 1024 * 1024,
  });

  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const headerDraft = {
    v: 1,
    format: SOUL_BUNDLE_FORMAT,
    cipher: "aes-256-gcm",
    kdf: "scrypt",
    kdfParams: { ...DEFAULT_SCRYPT_PARAMS },
    salt: salt.toString("hex"),
    iv: iv.toString("hex"),
    appVersion: meta.appVersion,
    schemaVersion: meta.schemaVersion,
    createdAt: meta.createdAt,
  };
  const headerAad = Buffer.from(JSON.stringify(headerDraft), "utf8");
  cipher.setAAD(headerAad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  // 将 authTag 写入独立 16 字节固定字段，headerAad 字节保持与加密时完全一致
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerAad.length, 0);
  return Buffer.concat([SOUL_BUNDLE_MAGIC, lenBuf, headerAad, tag, ciphertext]);
}

/**
 * 读取 package.json 版本号（支持 shared 目录回落 sibling current/package.json）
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
 * 尝试读取原始 runtime.json（不展开环境变量，保留 ${VAR} 占位符以便搬家到新机）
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
 * 安全解析配置路径（空返回 ""）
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
 * 递归复制普通文件到暂存目录（严禁跟随逃逸软链接，跳过私密凭据与 excluded 目录）
 * @param {string} srcDir
 * @param {string} stageRoot
 * @param {string} bundlePrefix
 * @param {string} restorePrefix
 * @param {{ excludeDirs?: string[], allowDotFiles?: string[], skipFileCheck?: (absFile: string) => boolean }} opts
 * @param {Array<{ absSrc: string, bundlePath: string, restoreRelPath: string }>} out
 */
function collectDirEntries(srcDir, stageRoot, bundlePrefix, restorePrefix, opts, out) {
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
      if (entry.name.startsWith(".") && !allowDotSet.has(entry.name.toLowerCase())) continue;
      const full = path.join(curDir, entry.name);
      if (isExcludedBundleSource(full)) continue;
      if (entry.isSymbolicLink()) continue;

      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }
      if (isExcludedBundleSource(realFull)) continue;
      const cmpFull = process.platform === "win32" ? realFull.toLowerCase() : realFull;
      const cmpRoot = process.platform === "win32" ? realSrcRoot.toLowerCase() : realSrcRoot;
      if (!cmpFull.startsWith(`${cmpRoot}${path.sep}`)) continue;
      if (isInExclude(realFull)) continue;

      const childRel = relPosix ? `${relPosix}/${entry.name}` : entry.name;
      if (stat.isDirectory()) {
        walk(realFull, childRel);
      } else if (stat.isFile()) {
        if (opts.skipFileCheck && opts.skipFileCheck(realFull)) continue;
        const bundlePath = `${bundlePrefix}/${childRel}`;
        const restoreRelPath = `${restorePrefix}/${childRel}`;
        const dst = path.join(stageRoot, ...bundlePath.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(realFull, dst);
        out.push({ absSrc: realFull, bundlePath, restoreRelPath });
      }
    }
  };

  walk(realSrcRoot, "");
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
 * 执行整箱搬家打包（WAL 一致性快照 + 伴侣核心四件套 + 私有三件套隔离分列 + manifest SHA-256 + 默认加密）
 * @param {{
 *   projectRoot?: string,
 *   outPath?: string,
 *   dbPath?: string,
 *   runtimeConfigPath?: string,
 *   privateDir?: string,
 *   noEncrypt?: boolean,
 *   passphrase?: string,
 *   passphraseEnv?: string,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} [opts]
 */
export async function packSoul(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || DEFAULT_PROJECT_ROOT);
  const logger = opts.logger ?? console;
  const noEncrypt = Boolean(opts.noEncrypt);
  const appVersion = readAppVersion(projectRoot);
  const nowIso = new Date().toISOString();

  // 1. 解析口令（默认加密；无口令时提前失败，避免做无用快照）
  let passphrase = "";
  if (noEncrypt) {
    logger.warn(
      "[pack-soul] WARNING: --no-encrypt enabled! Exporting PLAINTEXT soul bundle containing SQLite database, persona core, and private trio (notebook/scrapbook/diary). Store offline securely and delete temporary copies!"
    );
  } else {
    passphrase = await resolvePassphrase({
      passphrase: opts.passphrase,
      passphraseEnv: opts.passphraseEnv,
      confirmInteractive: !opts.passphrase && !process.env[opts.passphraseEnv || DEFAULT_PASSPHRASE_ENV],
      promptLabel: "Set soul bundle passphrase (min 8 chars): ",
    });
    if (!passphrase || passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(
        `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long (pass via ${opts.passphraseEnv || DEFAULT_PASSPHRASE_ENV} env var or interactive prompt).`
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
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`Source SQLite database not found: ${dbPath}`);
  }

  const defaultExt = noEncrypt ? ".tar.gz" : ".xcsoul";
  const outPath = path.resolve(
    opts.outPath ||
      path.join(projectRoot, "dist", `xiangchu-soul-v${appVersion}-${formatCompactTs()}${defaultExt}`)
  );
  const sha256Path = `${outPath}.sha256`;

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-soul-pack-"));
  const stageDir = path.join(tmpBase, "bundle");
  fs.mkdirSync(stageDir, { recursive: true });

  /** @type {Array<{ bundlePath: string, restoreRelPath: string, category: string, section?: string, sizeBytes: number, sha256: string }>} */
  const allManifestFiles = [];
  /** @type {Set<string>} */
  const addedBundlePaths = new Set();

  /**
   * 登记单个已写入 stageDir 的文件
   * @param {string} bundlePath
   * @param {string} restoreRelPath
   * @param {string} category
   * @param {string} [section]
   */
  const registerStagedFile = (bundlePath, restoreRelPath, category, section) => {
    if (addedBundlePaths.has(bundlePath)) return;
    const absStaged = path.join(stageDir, ...bundlePath.split("/"));
    if (!fs.existsSync(absStaged)) return;
    const stat = fs.statSync(absStaged);
    const sha256 = computeSha256File(absStaged);
    addedBundlePaths.add(bundlePath);
    allManifestFiles.push({
      bundlePath,
      restoreRelPath,
      category,
      ...(section ? { section } : {}),
      sizeBytes: stat.size,
      sha256,
    });
  };

  /**
   * 安全拷贝单个普通文件
   * @param {string} srcFile
   * @param {string} bundlePath
   * @param {string} restoreRelPath
   * @param {string} category
   * @param {string} [section]
   */
  const copySingleFile = (srcFile, bundlePath, restoreRelPath, category, section) => {
    if (!srcFile || isExcludedBundleSource(srcFile)) return;
    if (addedBundlePaths.has(bundlePath)) return;
    if (!fs.existsSync(srcFile)) return;
    try {
      const lstat = fs.lstatSync(srcFile);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      const dst = path.join(stageDir, ...bundlePath.split("/"));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(srcFile, dst);
      registerStagedFile(bundlePath, restoreRelPath, category, section);
    } catch {
      // ignore unreadable optional file
    }
  };

  try {
    // 2. WAL 一致性快照导出 SQLite（严禁直接复制 agent.sqlite）
    const stagedDbPath = path.join(stageDir, "db", "agent.sqlite");
    const dbSnap = createConsistentBackupFromFile(dbPath, stagedDbPath);
    registerStagedFile("db/agent.sqlite", "data/agent.sqlite", "database");

    // 3. 伴侣核心四件套（persona / config / stickers / state & books）
    const pwCfg =
      rawRuntime.privateWorkspace && typeof rawRuntime.privateWorkspace === "object"
        ? { ...rawRuntime.privateWorkspace }
        : {};
    if (opts.privateDir) {
      pwCfg.dir = path.resolve(opts.privateDir);
    }
    const wsPaths = resolveWorkspacePaths(pwCfg, projectRoot);

    // 3a. persona 核心人设与规则文件
    const personaCoreSrc =
      (wsPaths.personaCorePath && fs.existsSync(wsPaths.personaCorePath)
        ? wsPaths.personaCorePath
        : "") || path.join(projectRoot, "config", "persona-core.md");
    copySingleFile(
      personaCoreSrc,
      "companion/persona/persona-core.md",
      "config/persona-core.md",
      "persona"
    );
    copySingleFile(
      path.join(projectRoot, "config", "host-manual.md"),
      "companion/persona/host-manual.md",
      "config/host-manual.md",
      "persona"
    );
    copySingleFile(
      path.join(projectRoot, "config", "lorebook.json"),
      "companion/persona/lorebook.json",
      "config/lorebook.json",
      "persona"
    );
    copySingleFile(
      path.join(projectRoot, "config", "few-shots.json"),
      "companion/persona/few-shots.json",
      "config/few-shots.json",
      "persona"
    );

    // 3b. config（保留 runtime.json 与 agent.config.mjs，排除 .env / *.token）
    copySingleFile(
      runtimeConfigPath,
      "companion/config/runtime.json",
      "config/runtime.json",
      "config"
    );
    copySingleFile(
      path.join(projectRoot, "config", "agent.config.mjs"),
      "companion/config/agent.config.mjs",
      "config/agent.config.mjs",
      "config"
    );

    // 3c. stickers 表情包库
    const stickersDir = resolveMaybePath(
      rawRuntime.images?.whitelistDir || path.join(projectRoot, "config", "stickers"),
      projectRoot
    );
    /** @type {Array<{ absSrc: string, bundlePath: string, restoreRelPath: string }>} */
    const stickerCollected = [];
    collectDirEntries(
      stickersDir,
      stageDir,
      "companion/stickers",
      "config/stickers",
      {},
      stickerCollected
    );
    for (const item of stickerCollected) {
      registerStagedFile(item.bundlePath, item.restoreRelPath, "stickers");
    }

    // 3d. state & books（唤醒账本 + 上传书籍）
    const dataDir = path.dirname(dbPath);
    copySingleFile(
      path.join(dataDir, "wake-ledger.json"),
      "companion/state/wake-ledger.json",
      "data/wake-ledger.json",
      "state"
    );
    const booksDir = resolveMaybePath(
      rawRuntime.books?.uploadDir || path.join(dataDir, "books"),
      projectRoot
    );
    /** @type {Array<{ absSrc: string, bundlePath: string, restoreRelPath: string }>} */
    const booksCollected = [];
    collectDirEntries(
      booksDir,
      stageDir,
      "companion/books",
      "data/books",
      {},
      booksCollected
    );
    for (const item of booksCollected) {
      registerStagedFile(item.bundlePath, item.restoreRelPath, "books");
    }

    // 4. 私有三件套（单列 private/ 目录与 privateTrio 清单，严禁与伴侣核心混放）
    /** @type {Set<string>} */
    const copiedPrivateRealFiles = new Set();
    const recordPrivateFile = (/** @type {string} */ absFile) => {
      const key = process.platform === "win32" ? absFile.toLowerCase() : absFile;
      if (copiedPrivateRealFiles.has(key)) return true;
      copiedPrivateRealFiles.add(key);
      return false;
    };

    const addPrivateDir = (
      /** @type {string} */ dirPath,
      /** @type {'notebook'|'scrapbook'|'scrapbook-attachments'|'diary'} */ section,
      /** @type {string[]} */ excludeDirs = []
    ) => {
      if (!dirPath || !fs.existsSync(dirPath)) return;
      /** @type {Array<{ absSrc: string, bundlePath: string, restoreRelPath: string }>} */
      const collected = [];
      collectDirEntries(
        dirPath,
        stageDir,
        `private/${section}`,
        `private/${section}`,
        { excludeDirs, skipFileCheck: recordPrivateFile },
        collected
      );
      for (const item of collected) {
        registerStagedFile(item.bundlePath, item.restoreRelPath, "private", section);
      }
    };

    // notebook
    if (wsPaths.notebookPath && fs.existsSync(wsPaths.notebookPath)) {
      const realNb = fs.realpathSync(wsPaths.notebookPath);
      if (!recordPrivateFile(realNb)) {
        copySingleFile(
          realNb,
          `private/notebook/${path.basename(realNb)}`,
          `private/notebook/${path.basename(realNb)}`,
          "private",
          "notebook"
        );
      }
    }
    addPrivateDir(wsPaths.notebookDir, "notebook");

    // scrapbook（排除独立指定的 scrapbookAttachmentsDir，避免重复打包）
    const scrapExcludes = wsPaths.scrapbookAttachmentsDir
      ? [wsPaths.scrapbookAttachmentsDir]
      : [];
    if (wsPaths.scrapbookPath && fs.existsSync(wsPaths.scrapbookPath)) {
      const realSc = fs.realpathSync(wsPaths.scrapbookPath);
      if (!recordPrivateFile(realSc)) {
        copySingleFile(
          realSc,
          `private/scrapbook/${path.basename(realSc)}`,
          `private/scrapbook/${path.basename(realSc)}`,
          "private",
          "scrapbook"
        );
      }
    }
    addPrivateDir(wsPaths.scrapbookDir, "scrapbook", scrapExcludes);
    if (wsPaths.scrapbookAttachmentsDir) {
      addPrivateDir(wsPaths.scrapbookAttachmentsDir, "scrapbook-attachments");
    }

    // diary
    addPrivateDir(wsPaths.diaryDir, "diary");

    // presence（presence.json 归入 private/presence）
    if (wsPaths.presencePath && fs.existsSync(wsPaths.presencePath)) {
      const realPr = fs.realpathSync(wsPaths.presencePath);
      if (!recordPrivateFile(realPr)) {
        copySingleFile(
          realPr,
          `private/presence/${path.basename(realPr)}`,
          `private/presence/${path.basename(realPr)}`,
          "private",
          "presence"
        );
      }
    }

    // 5. 生成 manifest.json
    // 5.5 可选：显式 --include-archives <dir> 才纳入冷原文库（默认不塞进日常热搬家包）
    const includeArchivesDir = opts.includeArchivesDir
      ? path.resolve(opts.includeArchivesDir)
      : "";
    let archivesIncluded = false;
    let archivesOmittedWarning = "";

    if (includeArchivesDir) {
      if (!fs.existsSync(includeArchivesDir) || !fs.statSync(includeArchivesDir).isDirectory()) {
        throw new Error(`--include-archives directory does not exist: ${includeArchivesDir}`);
      }
      /** @type {Array<{ absSrc: string, bundlePath: string, restoreRelPath: string }>} */
      const archivesCollected = [];
      collectDirEntries(
        includeArchivesDir,
        stageDir,
        "archives",
        "archives",
        {
          excludeDirs: [],
          allowDotFiles: [".import-state.json"],
          skipFileCheck: (absFile) => {
            const base = path.basename(absFile).toLowerCase();
            return base.includes(".tmp");
          },
        },
        archivesCollected
      );
      for (const item of archivesCollected) {
        registerStagedFile(item.bundlePath, item.restoreRelPath, "archives");
      }
      archivesIncluded = true;
    } else {
      const candidateArchiveDirs = [
        path.join(projectRoot, "archives"),
        path.join(projectRoot, "butler-read", "archives"),
        path.join(projectRoot, "shared", "butler-read", "archives"),
        path.join(projectRoot, "data", "archives"),
      ];
      for (const cand of candidateArchiveDirs) {
        try {
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
            const entries = fs.readdirSync(cand).filter((n) => !n.startsWith("."));
            if (entries.length > 0) {
              archivesOmittedWarning = `[pack-soul] ⚠️  NOTICE: 本次打包未包含冷原文库（检测到本地非空 archives/ 目录：${cand}）。如需一并带走，请显式加 --include-archives ${cand}`;
              logger.warn(archivesOmittedWarning);
              break;
            }
          }
        } catch {
          // ignore unreadable candidate
        }
      }
    }

    const dbEntry = allManifestFiles.find((f) => f.bundlePath === "db/agent.sqlite");
    if (!dbEntry) {
      throw new Error("Internal error: db/agent.sqlite missing from staged soul bundle");
    }
    const archiveFiles = allManifestFiles.filter((f) => f.category === "archives");
    const companionFiles = allManifestFiles.filter(
      (f) => f.category !== "database" && f.category !== "private" && f.category !== "archives"
    );
    const privateFiles = allManifestFiles.filter((f) => f.category === "private");

    const manifest = {
      format: SOUL_BUNDLE_FORMAT,
      manifestVersion: SOUL_MANIFEST_VERSION,
      appVersion,
      schemaVersion: dbSnap.schemaVersion,
      codeSchemaVersion: SCHEMA_VERSION,
      createdAt: nowIso,
      encrypted: !noEncrypt,
      cipher: noEncrypt ? "none" : "aes-256-gcm",
      kdf: noEncrypt ? "none" : "scrypt",
      archivesIncluded,
      archivesFileCount: archiveFiles.length,
      database: {
        bundlePath: dbEntry.bundlePath,
        restoreRelPath: dbEntry.restoreRelPath,
        sizeBytes: dbEntry.sizeBytes,
        sha256: dbEntry.sha256,
        schemaVersion: dbSnap.schemaVersion,
        snapshotMethod: "VACUUM INTO",
      },
      companionCore: {
        groups: ["persona", "config", "stickers", "state", "books"],
        fileCount: companionFiles.length,
        files: companionFiles,
      },
      privateTrio: {
        isolated: true,
        sections: ["notebook", "scrapbook", "scrapbook-attachments", "diary", "presence"],
        fileCount: privateFiles.length,
        files: privateFiles,
      },
      excludedPatterns: [...EXCLUDED_PATTERNS],
      files: allManifestFiles,
    };

    const manifestPath = path.join(stageDir, "manifest.json");
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    // 6. 打 tar.gz（使用 cwd + 相对归档名兼容 Windows GNU tar）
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
    const finalBuf = noEncrypt
      ? tarBuf
      : encryptSoulPayload(tarBuf, passphrase, {
          appVersion,
          schemaVersion: dbSnap.schemaVersion,
          createdAt: nowIso,
        });

    // 7. 原子落盘并生成 .sha256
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
      outPath,
      sha256Path,
      sha256: bundleSha256,
      sizeBytes: finalBuf.length,
      encrypted: !noEncrypt,
      appVersion,
      schemaVersion: dbSnap.schemaVersion,
      databaseBytes: dbEntry.sizeBytes,
      companionFileCount: companionFiles.length,
      privateFileCount: privateFiles.length,
      archivesIncluded,
      archivesFileCount: archiveFiles.length,
      ...(archivesOmittedWarning ? { archivesOmittedWarning } : {}),
      totalFileCount: allManifestFiles.length,
      manifest,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 解析 CLI 参数（严禁提供明文口令命令行参数）
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ projectRoot?: string, outPath?: string, dbPath?: string, runtimeConfigPath?: string, privateDir?: string, includeArchivesDir?: string, noEncrypt: boolean, passphraseEnv?: string, json: boolean, help: boolean }} */
  const parsed = { noEncrypt: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--project-root" && argv[i + 1]) {
      parsed.projectRoot = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      parsed.outPath = argv[++i];
    } else if (arg === "--db" && argv[i + 1]) {
      parsed.dbPath = argv[++i];
    } else if (arg === "--runtime-config" && argv[i + 1]) {
      parsed.runtimeConfigPath = argv[++i];
    } else if (arg === "--private-dir" && argv[i + 1]) {
      parsed.privateDir = argv[++i];
    } else if (arg === "--include-archives" && argv[i + 1]) {
      parsed.includeArchivesDir = argv[++i];
    } else if (arg === "--passphrase-env" && argv[i + 1]) {
      parsed.passphraseEnv = argv[++i];
    } else if (arg === "--no-encrypt") {
      parsed.noEncrypt = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    } else if (arg === "--passphrase") {
      throw new Error(
        "Refusing --passphrase CLI flag to avoid leaking secrets in process list / shell history. Use SOUL_PASSPHRASE env var (or --passphrase-env <VAR>) or interactive prompt."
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
      console.log(`Usage: node tools/pack-soul.mjs [options]

Options:
  --project-root <dir>      Source project/shared directory (default: repo root)
  --out <path>              Output bundle path (.xcsoul when encrypted, .tar.gz with --no-encrypt)
  --db <path>               Explicit path to agent.sqlite (WAL snapshot via VACUUM INTO)
  --runtime-config <path>   Explicit path to runtime.json
  --private-dir <dir>       Explicit private trio root directory (overrides privateWorkspace.dir)
  --include-archives <dir>  Explicitly include cold archives/ directory in bundle (omitted by default)
  --passphrase-env <VAR>    Environment variable containing passphrase (default: SOUL_PASSPHRASE)
  --no-encrypt              Export unencrypted offline plaintext tar.gz (prints prominent warning)
  --json                    Output JSON summary
  -h, --help                Show this help
`);
      process.exit(0);
    }

    packSoul({
      projectRoot: args.projectRoot,
      outPath: args.outPath,
      dbPath: args.dbPath,
      runtimeConfigPath: args.runtimeConfigPath,
      privateDir: args.privateDir,
      includeArchivesDir: args.includeArchivesDir,
      noEncrypt: args.noEncrypt,
      passphraseEnv: args.passphraseEnv,
      logger: args.json
        ? { info: () => {}, warn: (...a) => console.error(...a), error: (...a) => console.error(...a) }
        : console,
    })
      .then((res) => {
        if (args.json) {
          const { manifest: _m, ...summary } = res;
          console.log(JSON.stringify(summary, null, 2));
        } else {
          console.log("[pack-soul] Soul bundle ready:");
          console.log(`  Output    : ${res.outPath} (${res.sizeBytes} bytes)`);
          console.log(`  Encrypted : ${res.encrypted ? "yes (scrypt + AES-256-GCM)" : "NO (PLAINTEXT!)"}`);
          console.log(`  Version   : v${res.appVersion} (schemaVersion=${res.schemaVersion})`);
          console.log(`  Contents  : db=1, companion=${res.companionFileCount}, privateTrio=${res.privateFileCount}, archives=${res.archivesFileCount} (total ${res.totalFileCount})`);
          console.log(`  SHA-256   : ${res.sha256}`);
          console.log(`  Checksum  : ${res.sha256Path}`);
        }
      })
      .catch((err) => {
        console.error(`[pack-soul] FAILED: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      });
  } catch (err) {
    console.error(`[pack-soul] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
