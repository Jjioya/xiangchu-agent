#!/usr/bin/env node
// @ts-check

/**
 * xiangchu-agent 双槽位原地原子热升级与自动回滚器（纯本机 CLI 工具）
 *
 * 铁律：
 * - 严格仅通过本机命令行触发，严禁暴露任何对外 HTTP 升级/回滚接口；
 * - 代码与数据物理隔离：<baseDir>/shared/（.env、config/、data/）、
 *   <baseDir>/releases/<version>/（默认保留最近 3 个槽位）、<baseDir>/current（原子软链接）、
 *   <baseDir>/logs/upgrade.log（升级与回滚黑匣子日志）；
 * - 四关防死流水线：
 *   第 1 关：入场体检（解压至新槽位 + 挂载 shared 软链接 + check-syntax + 模块加载冒烟 + Schema 门禁预检）；
 *   第 2 关：等回合收尾（轮询本机 activeTurns）+ WAL 模式 SQLite VACUUM INTO 一致性快照；
 *   第 3 关：记录 previousRelease + 原子替换 current 软链接 + 执行重启命令；
 *   第 4 关：验活（默认 10 秒轮询 GET /api/health）+ 失败秒级自动切回旧版并记录完整错误堆栈。
 *
 * 用法示例：
 *   node tools/upgrade.mjs --base-dir /opt/xiangchu-agent --package ./xiangchu-agent-0.2.0.tar.gz
 *   node tools/upgrade.mjs --base-dir /opt/xiangchu-agent --package ./dist-dir --restart-cmd "systemctl restart xiangchu-agent"
 *   node tools/upgrade.mjs --base-dir /opt/xiangchu-agent --rollback
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { createConsistentBackupFromFile } from "../src/core/session-store.mjs";

const DEFAULT_BASE_DIR = "/opt/xiangchu-agent";
const DEFAULT_HEALTH_HOST = "127.0.0.1";
const DEFAULT_HEALTH_PORT = 18090;
const DEFAULT_HEALTH_URL = `http://${DEFAULT_HEALTH_HOST}:${DEFAULT_HEALTH_PORT}/api/health`;
const DEFAULT_RESTART_CMD = "systemctl restart xiangchu-agent";
const DEFAULT_KEEP_RELEASES = 3;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;

/**
 * 解析 .env 文件中的简单 KEY=VALUE 键值对（忽略注释与空行，不向进程环境注入）
 * @param {string | undefined} envFilePath
 * @returns {Record<string, string>}
 */
function parseDotEnvFile(envFilePath) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!envFilePath) return out;
  try {
    if (!fs.existsSync(envFilePath)) return out;
    const raw = fs.readFileSync(envFilePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1).trim();
      }
      if (key) out[key] = val;
    }
  } catch {
    // ignore unreadable .env
  }
  return out;
}

/**
 * 根据目标 shared/.env（优先）或当前环境变量推导默认探活地址：
 * - 读取 WEBCHAT_HOST 与 WEBCHAT_PORT；
 * - 若 WEBCHAT_HOST 为空或通配地址（0.0.0.0 / ::），回落至 127.0.0.1；
 * - 保留显式 --health-url 覆盖能力。
 * @param {string | undefined} sharedEnvPath
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDefaultHealthUrl(sharedEnvPath, env = process.env) {
  const fileEnv = parseDotEnvFile(sharedEnvPath);
  const rawHost = String(fileEnv.WEBCHAT_HOST ?? env.WEBCHAT_HOST ?? "").trim();
  const rawPort = String(fileEnv.WEBCHAT_PORT ?? env.WEBCHAT_PORT ?? "").trim();

  const lowerHost = rawHost.toLowerCase();
  const isWildcardOrEmpty =
    !lowerHost ||
    lowerHost === "0.0.0.0" ||
    lowerHost === "::" ||
    lowerHost === "[::]" ||
    lowerHost === "::0" ||
    lowerHost === "0:0:0:0:0:0:0:0";

  let host = isWildcardOrEmpty ? DEFAULT_HEALTH_HOST : rawHost;
  if (host.includes(":") && !host.startsWith("[")) {
    host = `[${host}]`;
  }

  const parsedPort = Number(rawPort);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
      ? parsedPort
      : DEFAULT_HEALTH_PORT;

  return `http://${host}:${port}/api/health`;
}

/**
 * 递归对齐新槽位目录属主（避免 sudo 升级后新槽位变成 root:root，与 shared 目录属主保持一致）
 * @param {string} targetPath
 * @param {number} uid
 * @param {number} gid
 */
function chownTreeBestEffort(targetPath, uid, gid) {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      if (typeof fs.lchownSync === "function") {
        fs.lchownSync(targetPath, uid, gid);
      }
      return;
    }
    fs.chownSync(targetPath, uid, gid);
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(targetPath)) {
        chownTreeBestEffort(path.join(targetPath, entry), uid, gid);
      }
    }
  } catch {
    // ignore permission/platform errors
  }
}

/**
 * 若以 root 身份升级且目标 shared 目录属于非 root 服务用户，自动对齐新槽位属主
 * @param {string} targetReleaseDir
 * @param {string} referenceDir
 * @param {string} upgradeLogPath
 */
function alignReleaseOwnershipIfNeeded(targetReleaseDir, referenceDir, upgradeLogPath) {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  try {
    const refStat = fs.statSync(referenceDir);
    if (process.getuid() === 0 && (refStat.uid !== 0 || refStat.gid !== 0)) {
      chownTreeBestEffort(targetReleaseDir, refStat.uid, refStat.gid);
      appendUpgradeLog(
        upgradeLogPath,
        "INFO",
        `[Gate 1] Aligned release slot ownership to uid=${refStat.uid} gid=${refStat.gid} (matching ${referenceDir})`
      );
    }
  } catch {
    // ignore
  }
}

/**
 * 在 sudo 切换 current 软链后，对齐 current 软链本身属主（优先 lchownSync，回落 chown -h）与目标槽位用户一致
 * @param {string} linkPath
 * @param {string} referencePath
 * @param {string} [upgradeLogPath]
 * @param {{
 *   platform?: string,
 *   getuid?: () => number,
 *   statSync?: typeof fs.statSync,
 *   lstatSync?: typeof fs.lstatSync,
 *   lchownSync?: typeof fs.lchownSync,
 *   spawnSyncImpl?: typeof spawnSync
 * }} [ops]
 * @returns {boolean}
 */
export function alignSymlinkOwnershipIfNeeded(linkPath, referencePath, upgradeLogPath, ops = {}) {
  const platform = ops.platform ?? process.platform;
  const getuid = ops.getuid ?? (typeof process.getuid === "function" ? () => process.getuid() : null);
  if (platform === "win32" || !getuid) return false;
  const statSyncFn = ops.statSync ?? fs.statSync;
  const lstatSyncFn = ops.lstatSync ?? fs.lstatSync;
  const lchownSyncFn = ops.lchownSync ?? (typeof fs.lchownSync === "function" ? fs.lchownSync : null);
  const spawnSyncFn = ops.spawnSyncImpl ?? spawnSync;
  try {
    if (getuid() !== 0) return false;
    const refStat = statSyncFn(referencePath);
    if (refStat.uid === 0 && refStat.gid === 0) return false;
    const linkStat = lstatSyncFn(linkPath);
    if (!linkStat.isSymbolicLink()) return false;
    if (linkStat.uid === refStat.uid && linkStat.gid === refStat.gid) return false;

    let aligned = false;
    if (lchownSyncFn) {
      try {
        lchownSyncFn(linkPath, refStat.uid, refStat.gid);
        aligned = true;
      } catch {
        aligned = false;
      }
    }
    if (!aligned) {
      const res = spawnSyncFn("chown", ["-h", `${refStat.uid}:${refStat.gid}`, linkPath], {
        encoding: "utf8",
        timeout: 5_000,
      });
      aligned = !res.error && res.status === 0;
    }
    if (aligned && upgradeLogPath) {
      appendUpgradeLog(
        upgradeLogPath,
        "INFO",
        `[Gate 3] Aligned symlink ownership for ${linkPath} -> uid=${refStat.uid} gid=${refStat.gid} (matching ${referencePath})`
      );
    }
    return aligned;
  } catch {
    return false;
  }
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
 * 清理槽位名称，防止路径穿越或非法字符
 * @param {string} raw
 * @returns {string}
 */
function sanitizeSlotName(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid release version/slot name: "${raw}"`);
  }
  return clean;
}

/**
 * 格式化错误对象（保留完整堆栈与附加信息）
 * @param {unknown} err
 * @returns {string}
 */
function formatErrorStack(err) {
  if (err instanceof Error) {
    return err.stack || `${err.name}: ${err.message}`;
  }
  return String(err);
}

/**
 * 延迟等待
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 解析双槽位目录结构路径
 * @param {string} baseDir
 */
export function resolveLayoutPaths(baseDir) {
  const root = path.resolve(baseDir || DEFAULT_BASE_DIR);
  const sharedDir = path.join(root, "shared");
  const sharedConfigDir = path.join(sharedDir, "config");
  const sharedDataDir = path.join(sharedDir, "data");
  const sharedEnvPath = path.join(sharedDir, ".env");
  const releasesDir = path.join(root, "releases");
  const currentLink = path.join(root, "current");
  const logsDir = path.join(root, "logs");
  const upgradeLogPath = path.join(logsDir, "upgrade.log");
  const upgradeStatePath = path.join(logsDir, "upgrade-state.json");
  return {
    root,
    sharedDir,
    sharedConfigDir,
    sharedDataDir,
    sharedEnvPath,
    releasesDir,
    currentLink,
    logsDir,
    upgradeLogPath,
    upgradeStatePath,
  };
}

/**
 * 确保双槽位基础目录存在
 * @param {ReturnType<typeof resolveLayoutPaths>} layout
 */
function ensureLayoutDirs(layout) {
  fs.mkdirSync(layout.sharedConfigDir, { recursive: true });
  fs.mkdirSync(layout.sharedDataDir, { recursive: true });
  fs.mkdirSync(layout.releasesDir, { recursive: true });
  fs.mkdirSync(layout.logsDir, { recursive: true });
}

/**
 * 追加一条带时间戳的黑匣子记录到 logs/upgrade.log
 * @param {string} logPath
 * @param {'INFO'|'WARN'|'ERROR'} level
 * @param {string} message
 * @param {string} [detail]
 */
function appendUpgradeLog(logPath, level, message, detail) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const ts = new Date().toISOString();
    const lines = [`[${ts}] [${level}] ${message}`];
    if (detail) {
      for (const line of String(detail).split(/\r?\n/)) {
        lines.push(`    ${line}`);
      }
    }
    fs.appendFileSync(logPath, `${lines.join("\n")}\n`, "utf8");
  } catch {
    // 绝不因写日志异常遮盖主流程或回滚逻辑
  }
}

/**
 * 读取 logs/upgrade-state.json
 * @param {string} statePath
 * @returns {Record<string, any> | null}
 */
export function readUpgradeState(statePath) {
  try {
    if (!fs.existsSync(statePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 原子写入 logs/upgrade-state.json（供 /api/health 读取最近一次升级/回滚摘要）
 * @param {string} statePath
 * @param {Record<string, unknown>} payload
 */
function writeUpgradeState(statePath, payload) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, statePath);
}

/**
 * 读取某个 release 目录的 package.json 版本号
 * @param {string} releaseDir
 * @returns {string}
 */
function readReleaseVersion(releaseDir) {
  const pkgPath = path.join(releaseDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing package.json in release directory: ${releaseDir}`);
  }
  const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (!parsed || typeof parsed.version !== "string" || !parsed.version.trim()) {
    throw new Error(`Invalid or missing "version" field in ${pkgPath}`);
  }
  return parsed.version.trim();
}

/**
 * 解析当前 current 软链接指向的 release 绝对路径（若不存在则返回 null）
 * 注：Linux/macOS 严格读取 POSIX 软链接；Windows 无软链接权限时兼容读取原子指针文件 current.pointer
 * @param {string} currentLink
 * @returns {string | null}
 */
export function getCurrentReleasePath(currentLink) {
  const absLink = path.resolve(currentLink);
  try {
    const st = fs.lstatSync(absLink);
    if (st.isSymbolicLink()) {
      try {
        return fs.realpathSync(absLink);
      } catch {
        const target = fs.readlinkSync(absLink);
        return path.resolve(path.dirname(absLink), target);
      }
    }
  } catch {
    // symlink does not exist; check Windows pointer fallback below
  }

  if (process.platform === "win32") {
    const pointerFile = `${absLink}.pointer`;
    if (fs.existsSync(pointerFile)) {
      const raw = fs.readFileSync(pointerFile, "utf8").trim();
      if (raw) return path.resolve(raw);
    }
  }
  return null;
}

/**
 * 原子切换目录软链接（Linux/macOS 使用 symlink + rename(2) 严格原子替换；
 * Windows 优先 NTFS junction 原子交换，受限环境遇到 EPERM 时降级为原子 rename 指针文件）
 * @param {string} linkPath
 * @param {string} targetDir
 */
export function atomicSwitchSymlink(linkPath, targetDir) {
  const absLink = path.resolve(linkPath);
  const absTarget = path.resolve(targetDir);
  if (!fs.existsSync(absTarget)) {
    throw new Error(`Cannot switch symlink "${absLink}": target does not exist: ${absTarget}`);
  }
  fs.mkdirSync(path.dirname(absLink), { recursive: true });

  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  const tmpLink = path.join(path.dirname(absLink), `.${path.basename(absLink)}.tmp-${suffix}`);

  if (process.platform !== "win32") {
    fs.symlinkSync(absTarget, tmpLink, "dir");
    try {
      fs.renameSync(tmpLink, absLink);
    } catch (err) {
      try {
        fs.rmSync(tmpLink, { force: true });
      } catch {
        // ignore
      }
      throw err;
    }
    return;
  }

  // Windows: 优先尝试 NTFS junction；若沙箱/策略拒绝创建重解析点（EPERM），降级为原子 rename 指针文件
  try {
    fs.symlinkSync(absTarget, tmpLink, "junction");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPERM") {
      const pointerFile = `${absLink}.pointer`;
      const tmpPointer = `${pointerFile}.tmp-${suffix}`;
      fs.writeFileSync(tmpPointer, `${absTarget}\n`, "utf8");
      fs.renameSync(tmpPointer, pointerFile);
      return;
    }
    throw err;
  }

  try {
    let exists = false;
    try {
      fs.lstatSync(absLink);
      exists = true;
    } catch {
      exists = false;
    }

    if (!exists) {
      fs.renameSync(tmpLink, absLink);
      return;
    }

    try {
      fs.renameSync(tmpLink, absLink);
      return;
    } catch {
      const backupLink = path.join(
        path.dirname(absLink),
        `.${path.basename(absLink)}.old-${suffix}`
      );
      fs.renameSync(absLink, backupLink);
      try {
        fs.renameSync(tmpLink, absLink);
      } catch (swapErr) {
        try {
          fs.renameSync(backupLink, absLink);
        } catch {
          // ignore
        }
        throw swapErr;
      }
      try {
        fs.rmSync(backupLink, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmpLink, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * 为 release 内部挂载目录软链接（config / data -> shared）
 * Linux/macOS 严格使用软链接；Windows 遇 EPERM 时安全镜像只读配置供体检与运行使用
 * @param {string} linkPath
 * @param {string} targetDir
 */
function linkSharedDirectory(linkPath, targetDir) {
  const absTarget = path.resolve(targetDir);
  try {
    fs.lstatSync(linkPath);
    fs.rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // does not exist
  }
  const type = process.platform === "win32" ? "junction" : "dir";
  try {
    fs.symlinkSync(absTarget, linkPath, type);
  } catch (err) {
    if (
      process.platform === "win32" &&
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "EPERM"
    ) {
      fs.mkdirSync(linkPath, { recursive: true });
      if (path.basename(linkPath) === "config" && fs.existsSync(absTarget)) {
        fs.cpSync(absTarget, linkPath, { recursive: true });
      }
      return;
    }
    throw err;
  }
}

/**
 * 为 release 内部挂载 .env 文件（软链接优先，Windows 无文件软链接权限时降级为硬链接共享同一 inode）
 * @param {string} linkPath
 * @param {string} targetFile
 */
function linkSharedEnvFile(linkPath, targetFile) {
  if (!fs.existsSync(targetFile)) return;
  try {
    fs.lstatSync(linkPath);
    fs.rmSync(linkPath, { force: true });
  } catch {
    // does not exist
  }
  try {
    fs.symlinkSync(path.resolve(targetFile), linkPath, "file");
  } catch (err) {
    if (process.platform === "win32") {
      try {
        fs.linkSync(path.resolve(targetFile), linkPath);
        return;
      } catch {
        fs.copyFileSync(path.resolve(targetFile), linkPath);
        return;
      }
    }
    throw err;
  }
}

/**
 * 递归复制目录（跳过 .git / data / .env 等不应覆盖共享数据的内容）
 * @param {string} srcDir
 * @param {string} destDir
 */
function copyReleaseTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".env" || entry.name === "data") {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyReleaseTree(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      const real = fs.realpathSync(srcPath);
      const stat = fs.statSync(real);
      if (stat.isDirectory()) {
        copyReleaseTree(real, destPath);
      } else {
        fs.copyFileSync(real, destPath);
      }
    }
  }
}

/**
 * 将新版本 config 中的缺失默认文件补种到 shared/config（严禁覆盖用户既有配置）
 * @param {string} releaseConfigDir
 * @param {string} sharedConfigDir
 */
function seedMissingSharedConfigs(releaseConfigDir, sharedConfigDir) {
  if (!fs.existsSync(releaseConfigDir)) return;
  fs.mkdirSync(sharedConfigDir, { recursive: true });
  for (const entry of fs.readdirSync(releaseConfigDir, { withFileTypes: true })) {
    const srcPath = path.join(releaseConfigDir, entry.name);
    const dstPath = path.join(sharedConfigDir, entry.name);
    if (entry.isDirectory()) {
      seedMissingSharedConfigs(srcPath, dstPath);
    } else if (entry.isFile() && !fs.existsSync(dstPath)) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * 将 tar/tar.gz/tgz 包或目录准备到一个临时 staging 目录
 * @param {string} packagePath
 * @param {string} stagingDir
 */
function unpackPackageToDir(packagePath, stagingDir) {
  const absPkg = path.resolve(packagePath);
  if (!fs.existsSync(absPkg)) {
    throw new Error(`Package path not found: ${absPkg}`);
  }
  const stat = fs.statSync(absPkg);
  fs.mkdirSync(stagingDir, { recursive: true });

  if (stat.isDirectory()) {
    copyReleaseTree(absPkg, stagingDir);
    return;
  }

  // 归档包（.tar / .tar.gz / .tgz）使用系统 tar 解压
  const extractRawDir = `${stagingDir}.extract`;
  fs.mkdirSync(extractRawDir, { recursive: true });
  try {
    const res = spawnSync("tar", ["-xf", absPkg, "-C", extractRawDir], {
      encoding: "utf8",
    });
    if (res.error) {
      throw new Error(`Failed to run tar extraction: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(
        `tar extraction exited with code ${res.status}: ${(res.stderr || res.stdout || "").trim()}`
      );
    }

    // 若归档顶层仅有一个包裹目录，自动解包一层
    const topEntries = fs
      .readdirSync(extractRawDir, { withFileTypes: true })
      .filter((e) => e.name !== "." && e.name !== "..");
    let sourceRoot = extractRawDir;
    if (
      topEntries.length === 1 &&
      topEntries[0].isDirectory() &&
      !fs.existsSync(path.join(extractRawDir, "package.json"))
    ) {
      sourceRoot = path.join(extractRawDir, topEntries[0].name);
    }
    copyReleaseTree(sourceRoot, stagingDir);
  } finally {
    fs.rmSync(extractRawDir, { recursive: true, force: true });
  }
}

/**
 * 读取指定 release 中代码声明的 SCHEMA_VERSION（在独立子进程安全加载，避免污染当前进程模块缓存）
 * @param {string} releaseDir
 * @returns {number | null}
 */
function inspectReleaseSchemaVersion(releaseDir) {
  const storeFile = path.join(releaseDir, "src", "core", "session-store.mjs");
  if (!fs.existsSync(storeFile)) return null;
  const script = `
    import { SCHEMA_VERSION } from "./src/core/session-store.mjs";
    console.log(JSON.stringify({ schemaVersion: Number(SCHEMA_VERSION ?? 0) }));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: releaseDir,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (res.status !== 0) return null;
  try {
    const line = String(res.stdout || "").trim().split(/\r?\n/).pop() || "";
    const parsed = JSON.parse(line);
    return Number.isFinite(parsed.schemaVersion) ? parsed.schemaVersion : null;
  } catch {
    return null;
  }
}

/**
 * 读取既有 SQLite 数据库的 PRAGMA user_version（只读检查，不建表不修改）
 * @param {string} dbPath
 * @returns {number | null}
 */
function readSqliteUserVersion(dbPath) {
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = /** @type {{ user_version?: number } | undefined} */ (
      db.prepare("PRAGMA user_version").get()
    );
    return Number(row?.user_version ?? 0);
  } finally {
    db.close();
  }
}

/**
 * 第 1 关（入场体检）：在新槽位内执行入口校验、语法检查、核心模块加载冒烟校验与 Schema 版本门禁预检
 * @param {string} releaseDir
 * @param {ReturnType<typeof resolveLayoutPaths>} layout
 */
function runPreflightCheck(releaseDir, layout) {
  // 1.0 显式校验主入口文件 src/index.mjs 存在且可读（防止缺入口坏包跳过第 1 关直接切链）
  const entryPath = path.join(releaseDir, "src", "index.mjs");
  let entryValid = false;
  try {
    fs.accessSync(entryPath, fs.constants.R_OK);
    entryValid = fs.statSync(entryPath).isFile();
  } catch {
    entryValid = false;
  }
  if (!entryValid) {
    throw new Error(`Preflight failed: missing or unreadable entry file ${entryPath}`);
  }

  // 1.1 运行新版本的 tools/check-syntax.mjs（或回退到 node --check src/index.mjs）
  const syntaxTool = path.join(releaseDir, "tools", "check-syntax.mjs");
  if (fs.existsSync(syntaxTool)) {
    const syntaxRes = spawnSync(process.execPath, [syntaxTool], {
      cwd: releaseDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    if (syntaxRes.error || syntaxRes.status !== 0) {
      throw new Error(
        `Preflight syntax check failed (code=${syntaxRes.status}):\n${syntaxRes.stderr || syntaxRes.stdout || syntaxRes.error?.message || ""}`
      );
    }
  } else {
    const syntaxRes = spawnSync(process.execPath, ["--check", entryPath], {
      cwd: releaseDir,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (syntaxRes.error || syntaxRes.status !== 0) {
      throw new Error(
        `Preflight entry syntax check failed:\n${syntaxRes.stderr || syntaxRes.error?.message || ""}`
      );
    }
  }

  // 1.2 独立子进程执行模块加载与配置防呆冒烟校验（严禁触碰运行中进程）
  const smokeScript = `
    import fs from "node:fs";
    import path from "node:path";
    const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
    const sessionStoreMod = await import("./src/core/session-store.mjs");
    const configLoaderMod = await import("./src/core/config-loader.mjs");
    const chatEngineMod = await import("./src/core/chat-engine.mjs");
    const webchatMod = await import("./src/channels/webchat.mjs");
    if (typeof sessionStoreMod.SessionStore !== "function") {
      throw new Error("SessionStore export missing");
    }
    if (typeof chatEngineMod.ChatEngine !== "function") {
      throw new Error("ChatEngine export missing");
    }
    if (typeof webchatMod.WebChatChannel !== "function") {
      throw new Error("WebChatChannel export missing");
    }
    const runtimePath = path.resolve("config", "runtime.json");
    if (fs.existsSync(runtimePath) && typeof configLoaderMod.loadRuntimeConfig === "function") {
      configLoaderMod.loadRuntimeConfig(runtimePath, { strict: false });
    }
    console.log(JSON.stringify({
      ok: true,
      version: pkg.version,
      schemaVersion: Number(sessionStoreMod.SCHEMA_VERSION ?? 0)
    }));
  `;
  const smokeRes = spawnSync(process.execPath, ["--input-type=module", "-e", smokeScript], {
    cwd: releaseDir,
    encoding: "utf8",
    timeout: 20_000,
  });
  if (smokeRes.error || smokeRes.status !== 0) {
    throw new Error(
      `Preflight module smoke check failed (code=${smokeRes.status}):\n${smokeRes.stderr || smokeRes.stdout || smokeRes.error?.message || ""}`
    );
  }

  const lastLine = String(smokeRes.stdout || "").trim().split(/\r?\n/).pop() || "{}";
  let smokeInfo;
  try {
    smokeInfo = JSON.parse(lastLine);
  } catch {
    throw new Error(`Preflight smoke check returned invalid JSON: ${smokeRes.stdout}`);
  }

  // 1.3 Schema 版本门禁预检（防止把不兼容旧版代码切到高版本库上）
  const dbPath = path.join(layout.sharedDataDir, "agent.sqlite");
  const dbVersion = readSqliteUserVersion(dbPath);
  const newSchemaVersion = Number(smokeInfo.schemaVersion ?? 0);
  if (dbVersion !== null && newSchemaVersion > 0 && dbVersion > newSchemaVersion) {
    throw new Error(
      `Preflight Schema gate rejected release: existing database user_version (${dbVersion}) > release SCHEMA_VERSION (${newSchemaVersion})`
    );
  }

  return {
    version: String(smokeInfo.version || readReleaseVersion(releaseDir)),
    schemaVersion: newSchemaVersion,
  };
}

/**
 * 从本机 shared/data/webchat.token 读取 Bearer Token（供升级器探测受保护的 /api/health）
 * @param {string | undefined} tokenFilePath
 * @returns {string}
 */
function readBearerTokenFromFile(tokenFilePath) {
  if (!tokenFilePath) return "";
  try {
    if (!fs.existsSync(tokenFilePath)) return "";
    const token = fs.readFileSync(tokenFilePath, "utf8").trim();
    return token.length >= 16 ? token : "";
  } catch {
    return "";
  }
}

/**
 * 原子还原 Gate 2 生成的 VACUUM INTO 一致性快照到 agent.sqlite（保留快照原件，清除 -wal/-shm 残留，
 * 并对齐父目录属主 uid/gid 与 0600 权限，确保 root 升级后 xiangchu 服务用户可正常读写）
 * @param {string} snapshotPath
 * @param {string} targetDbPath
 * @param {{
 *   existsSync?: typeof fs.existsSync,
 *   copyFileSync?: typeof fs.copyFileSync,
 *   rmSync?: typeof fs.rmSync,
 *   renameSync?: typeof fs.renameSync,
 *   statSync?: typeof fs.statSync,
 *   chownSync?: typeof fs.chownSync,
 *   chmodSync?: typeof fs.chmodSync,
 * }} [fsOps]
 */
export function restoreSqliteSnapshotAtomic(snapshotPath, targetDbPath, fsOps = {}) {
  const f = {
    existsSync: fsOps.existsSync ?? fs.existsSync,
    copyFileSync: fsOps.copyFileSync ?? fs.copyFileSync,
    rmSync: fsOps.rmSync ?? fs.rmSync,
    renameSync: fsOps.renameSync ?? fs.renameSync,
    statSync: fsOps.statSync ?? fs.statSync,
    chownSync: fsOps.chownSync ?? fs.chownSync,
    chmodSync: fsOps.chmodSync ?? fs.chmodSync,
  };
  if (!snapshotPath || !f.existsSync(snapshotPath)) {
    throw new Error(`Snapshot file does not exist: ${snapshotPath}`);
  }
  const tmpRestore = `${targetDbPath}.restore-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    f.copyFileSync(snapshotPath, tmpRestore);
    // 清理可能残留的 WAL/SHM 旁路文件，防止旧 WAL 污染还原后的快照
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${targetDbPath}${suffix}`;
      if (f.existsSync(sidecar)) {
        f.rmSync(sidecar, { force: true });
      }
    }
    f.renameSync(tmpRestore, targetDbPath);

    // 对齐父目录属主与 0600 权限：root 下严格生效，非 root 权限受限（EPERM/ENOSYS/EACCES）时优雅忽略
    const dirStat = f.statSync(path.dirname(targetDbPath));
    try {
      f.chownSync(targetDbPath, dirStat.uid, dirStat.gid);
    } catch (chownErr) {
      const code = /** @type {NodeJS.ErrnoException} */ (chownErr)?.code;
      const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
      if (isRoot || (code !== "EPERM" && code !== "ENOSYS" && code !== "EACCES")) {
        throw chownErr;
      }
    }
    try {
      f.chmodSync(targetDbPath, 0o600);
    } catch (chmodErr) {
      const code = /** @type {NodeJS.ErrnoException} */ (chmodErr)?.code;
      if (code !== "ENOSYS") {
        throw chmodErr;
      }
    }
  } catch (err) {
    try {
      if (f.existsSync(tmpRestore)) f.rmSync(tmpRestore, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * 探测本机健康端点（支持未鉴权 /healthz 与 Bearer 鉴权 /api/health）
 * @param {string} healthUrl
 * @param {number} [timeoutMs]
 * @param {{ bearerToken?: string, tokenFilePath?: string }} [opts]
 * @returns {Promise<{ reachable: boolean, ok: boolean, status: number, body: Record<string, any> | null, error?: string }>}
 */
export async function probeHealth(healthUrl, timeoutMs = 2000, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = opts.bearerToken || readBearerTokenFromFile(opts.tokenFilePath);
    /** @type {Record<string, string>} */
    const headers = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(healthUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const sqliteOk = body?.sqlite
      ? Boolean(body.sqlite.ok) && body.sqlite.writable !== false
      : true;
    const isOk = res.status === 200 && Boolean(body?.ok) && sqliteOk;
    return {
      reachable: true,
      ok: isOk,
      status: res.status,
      body,
      error: isOk ? undefined : `Health check unhealthy (HTTP ${res.status}): ${text.slice(0, 300)}`,
    };
  } catch (err) {
    return {
      reachable: false,
      ok: false,
      status: 0,
      body: null,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从 restart 命令推导对应的 systemctl stop 命令（兼容可选 sudo 及常见 sudo 参数前缀）
 * @param {string | undefined | null} restartCmd
 * @returns {string | null}
 */
export function deriveSystemctlStopCommand(restartCmd) {
  const raw = String(restartCmd || "").trim();
  if (!raw) return null;
  const match = raw.match(
    /^((?:sudo(?:\s+-[A-Za-z0-9-]+)*\s+)?)systemctl\s+restart(\s+.+)$/
  );
  if (!match) return null;
  return `${match[1]}systemctl stop${match[2]}`;
}

/**
 * 第 2 关：等待当前运行中服务的活跃回合收尾
 * @param {string} healthUrl
 * @param {number} idleTimeoutMs
 * @param {{ bearerToken?: string, tokenFilePath?: string }} [probeOpts]
 * @returns {Promise<{ wasRunning: boolean, drained: boolean, activeTurns: number, previousPid: number | null, previousVersion: string | null }>}
 */
async function waitForActiveTurnsDrain(healthUrl, idleTimeoutMs, probeOpts = {}) {
  const first = await probeHealth(healthUrl, 1500, probeOpts);
  if (!first.reachable) {
    return {
      wasRunning: false,
      drained: true,
      activeTurns: 0,
      previousPid: null,
      previousVersion: null,
    };
  }

  const previousPid = typeof first.body?.pid === "number" ? first.body.pid : null;
  const previousVersion = typeof first.body?.version === "string" ? first.body.version : null;
  let activeTurns = Number(first.body?.activeTurns ?? 0);
  if (activeTurns <= 0) {
    return {
      wasRunning: true,
      drained: true,
      activeTurns: 0,
      previousPid,
      previousVersion,
    };
  }

  const deadline = Date.now() + Math.max(0, idleTimeoutMs);
  while (Date.now() < deadline) {
    await sleep(250);
    const probe = await probeHealth(healthUrl, 1500, probeOpts);
    if (!probe.reachable) {
      return {
        wasRunning: true,
        drained: true,
        activeTurns: 0,
        previousPid,
        previousVersion,
      };
    }
    activeTurns = Number(probe.body?.activeTurns ?? 0);
    if (activeTurns <= 0) {
      return {
        wasRunning: true,
        drained: true,
        activeTurns: 0,
        previousPid,
        previousVersion,
      };
    }
  }

  return {
    wasRunning: true,
    drained: false,
    activeTurns,
    previousPid,
    previousVersion,
  };
}

/**
 * 第 4 关：轮询本机健康端点验证新版本是否真正启动健康
 * @param {string} healthUrl
 * @param {{
 *   timeoutMs?: number,
 *   pollIntervalMs?: number,
 *   expectedVersion?: string,
 *   previousPid?: number | null,
 *   requireNewPid?: boolean,
 *   bearerToken?: string,
 *   tokenFilePath?: string
 * }} [opts]
 * @returns {Promise<{ ok: boolean, body: Record<string, any> | null, attempts: number, lastError: string }>}
 */
export async function waitForHealthyService(healthUrl, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const deadline = Date.now() + Math.max(200, timeoutMs);
  let attempts = 0;
  let lastError = "Health check timed out before any probe succeeded";

  while (Date.now() <= deadline) {
    attempts += 1;
    const probe = await probeHealth(healthUrl, Math.min(2000, timeoutMs), {
      bearerToken: opts.bearerToken,
      tokenFilePath: opts.tokenFilePath,
    });
    if (probe.ok && probe.body) {
      const versionMatches =
        !opts.expectedVersion ||
        !probe.body.version ||
        probe.body.version === opts.expectedVersion;
      const pidMatches =
        !opts.requireNewPid ||
        !opts.previousPid ||
        typeof probe.body.pid !== "number" ||
        probe.body.pid !== opts.previousPid;

      if (versionMatches && pidMatches) {
        return {
          ok: true,
          body: probe.body,
          attempts,
          lastError: "",
        };
      }
      if (!versionMatches) {
        lastError = `Health check returned version "${probe.body.version}", expected "${opts.expectedVersion}"`;
      } else if (!pidMatches) {
        lastError = `Health check still served by previous pid ${opts.previousPid}`;
      }
    } else if (probe.error) {
      lastError = probe.error;
    }

    if (Date.now() >= deadline) break;
    await sleep(pollIntervalMs);
  }

  return {
    ok: false,
    body: null,
    attempts,
    lastError,
  };
}

/**
 * 执行配置的重启命令（或测试/宿主注入的自定义重启回调）
 * @param {{
 *   restartCmd?: string,
 *   restartFn?: (ctx: { currentLink: string, targetRelease: string, action: 'upgrade'|'rollback' }) => Promise<void> | void,
 *   currentLink: string,
 *   targetRelease: string,
 *   action: 'upgrade'|'rollback'
 * }} opts
 */
async function executeRestart(opts) {
  if (typeof opts.restartFn === "function") {
    await opts.restartFn({
      currentLink: opts.currentLink,
      targetRelease: opts.targetRelease,
      action: opts.action,
    });
    return;
  }

  const cmd = opts.restartCmd || DEFAULT_RESTART_CMD;
  const res = spawnSync(cmd, {
    shell: true,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error) {
    throw new Error(`Restart command "${cmd}" failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Restart command "${cmd}" exited with code ${res.status}:\n${res.stderr || res.stdout || ""}`
    );
  }
}

/**
 * 清理旧版本槽位（默认保留最近 keepReleases 个，永远保护当前激活槽位与上一版本槽位）
 * @param {string} releasesDir
 * @param {number} keepReleases
 * @param {Array<string | null | undefined>} protectedPaths
 * @returns {string[]} 被清理的槽位名
 */
export function pruneOldReleases(releasesDir, keepReleases = DEFAULT_KEEP_RELEASES, protectedPaths = []) {
  if (!fs.existsSync(releasesDir)) return [];
  const keep = Math.max(1, Number(keepReleases) || DEFAULT_KEEP_RELEASES);
  const protectedSet = new Set(
    protectedPaths
      .filter((p) => typeof p === "string" && p.length > 0)
      .map((p) => path.resolve(/** @type {string} */ (p)))
  );

  const entries = fs
    .readdirSync(releasesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => {
      const fullPath = path.join(releasesDir, e.name);
      const stat = fs.statSync(fullPath);
      return {
        name: e.name,
        fullPath: path.resolve(fullPath),
        mtimeMs: stat.mtimeMs,
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  /** @type {string[]} */
  const removed = [];
  for (let i = keep; i < entries.length; i++) {
    const item = entries[i];
    if (protectedSet.has(item.fullPath)) continue;
    fs.rmSync(item.fullPath, { recursive: true, force: true });
    removed.push(item.name);
  }
  return removed;
}

/**
 * 执行完整四关原地原子热升级（支持失败秒级自动回滚）
 * @param {{
 *   baseDir: string,
 *   packagePath: string,
 *   version?: string,
 *   healthUrl?: string,
 *   restartCmd?: string,
 *   restartFn?: (ctx: { currentLink: string, targetRelease: string, action: 'upgrade'|'rollback' }) => Promise<void> | void,
 *   healthTimeoutMs?: number,
 *   idleTimeoutMs?: number,
 *   keepReleases?: number,
 *   verifyVersion?: boolean,
 *   requireNewPid?: boolean,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 */
export async function runUpgrade(opts) {
  const layout = resolveLayoutPaths(opts.baseDir);
  ensureLayoutDirs(layout);

  const healthUrl = opts.healthUrl || resolveDefaultHealthUrl(layout.sharedEnvPath);
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const keepReleases = opts.keepReleases ?? DEFAULT_KEEP_RELEASES;
  const verifyVersion = opts.verifyVersion !== false;
  const logger = opts.logger ?? console;

  const previousRelease = getCurrentReleasePath(layout.currentLink);
  const previousReleaseName = previousRelease ? path.basename(previousRelease) : null;
  let fromVersion = null;
  if (previousRelease) {
    try {
      fromVersion = readReleaseVersion(previousRelease);
    } catch {
      fromVersion = null;
    }
  }

  appendUpgradeLog(
    layout.upgradeLogPath,
    "INFO",
    `=== UPGRADE START === package=${path.resolve(opts.packagePath)} previousRelease=${previousReleaseName || "(none)"}`
  );

  // ==================== 第 1 关：入场体检（不碰运行中进程） ====================
  const tempStageDir = path.join(
    layout.releasesDir,
    `.stage-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`
  );
  /** @type {string | null} */
  let targetReleaseDir = null;
  let targetSlotName = "";
  let targetVersion = "";

  try {
    unpackPackageToDir(opts.packagePath, tempStageDir);
    targetVersion = opts.version ? String(opts.version).trim() : readReleaseVersion(tempStageDir);
    let candidateSlot = sanitizeSlotName(targetVersion);
    let candidateDir = path.join(layout.releasesDir, candidateSlot);
    if (fs.existsSync(candidateDir)) {
      candidateSlot = sanitizeSlotName(`${targetVersion}-${formatCompactTs()}`);
      candidateDir = path.join(layout.releasesDir, candidateSlot);
    }

    fs.renameSync(tempStageDir, candidateDir);
    targetReleaseDir = candidateDir;
    targetSlotName = candidateSlot;

    // 补种缺失默认配置到 shared/config（不覆盖既有用户配置），再挂载 shared 软链接
    seedMissingSharedConfigs(path.join(targetReleaseDir, "config"), layout.sharedConfigDir);
    linkSharedDirectory(path.join(targetReleaseDir, "config"), layout.sharedConfigDir);
    linkSharedDirectory(path.join(targetReleaseDir, "data"), layout.sharedDataDir);
    linkSharedEnvFile(path.join(targetReleaseDir, ".env"), layout.sharedEnvPath);
    alignReleaseOwnershipIfNeeded(targetReleaseDir, layout.sharedDir, layout.upgradeLogPath);

    // 体检：语法校验 + 模块加载冒烟 + Schema 门禁预检
    const preflight = runPreflightCheck(targetReleaseDir, layout);
    targetVersion = preflight.version || targetVersion;

    appendUpgradeLog(
      layout.upgradeLogPath,
      "INFO",
      `[Gate 1 PASS] Staged slot="${targetSlotName}" version="${targetVersion}" schemaVersion=${preflight.schemaVersion}`
    );
  } catch (err) {
    const stack = formatErrorStack(err);
    appendUpgradeLog(layout.upgradeLogPath, "ERROR", "[Gate 1 FAILED] Preflight check rejected package", stack);
    try {
      if (fs.existsSync(tempStageDir)) fs.rmSync(tempStageDir, { recursive: true, force: true });
      if (targetReleaseDir && fs.existsSync(targetReleaseDir)) {
        fs.rmSync(targetReleaseDir, { recursive: true, force: true });
      }
    } catch (cleanErr) {
      appendUpgradeLog(
        layout.upgradeLogPath,
        "WARN",
        "Failed to clean up rejected staging directory",
        formatErrorStack(cleanErr)
      );
    }
    writeUpgradeState(layout.upgradeStatePath, {
      status: "preflight_failed",
      lastAction: "upgrade",
      fromVersion,
      toVersion: targetVersion || null,
      previousRelease: previousReleaseName,
      currentRelease: previousReleaseName,
      backupPath: null,
      updatedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    });
    logger.error(`[upgrade] Gate 1 failed: ${err instanceof Error ? err.message : String(err)}`);
    return {
      ok: false,
      stage: "preflight",
      rolledBack: false,
      fromVersion,
      toVersion: targetVersion || null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // ==================== 第 2 关：等回合收尾 + WAL 一致性快照 ====================
  const tokenFilePath = path.join(layout.sharedDataDir, "webchat.token");
  const probeOpts = { tokenFilePath };
  /** @type {string | null} */
  let backupPath = null;
  let drainInfo;
  try {
    drainInfo = await waitForActiveTurnsDrain(healthUrl, idleTimeoutMs, probeOpts);
    if (!fromVersion && drainInfo.previousVersion) {
      fromVersion = drainInfo.previousVersion;
    }
    appendUpgradeLog(
      layout.upgradeLogPath,
      drainInfo.drained ? "INFO" : "WARN",
      `[Gate 2] Active turn drain: wasRunning=${drainInfo.wasRunning}, drained=${drainInfo.drained}, remainingActiveTurns=${drainInfo.activeTurns}, prevPid=${drainInfo.previousPid ?? "n/a"}`
    );

    const dbPath = path.join(layout.sharedDataDir, "agent.sqlite");
    if (fs.existsSync(dbPath)) {
      const bakFile = path.join(
        layout.sharedDataDir,
        `agent.sqlite.bak-${sanitizeSlotName(targetVersion)}-${formatCompactTs()}`
      );
      const bakRes = createConsistentBackupFromFile(dbPath, bakFile);
      backupPath = bakRes.destPath;
      appendUpgradeLog(
        layout.upgradeLogPath,
        "INFO",
        `[Gate 2 PASS] SQLite VACUUM INTO snapshot created: ${backupPath} (${bakRes.sizeBytes} bytes, user_version=${bakRes.schemaVersion})`
      );
    } else {
      appendUpgradeLog(
        layout.upgradeLogPath,
        "INFO",
        "[Gate 2 PASS] No existing agent.sqlite found; skipping pre-upgrade snapshot"
      );
    }
  } catch (err) {
    const stack = formatErrorStack(err);
    appendUpgradeLog(layout.upgradeLogPath, "ERROR", "[Gate 2 FAILED] Drain or SQLite backup failed", stack);
    writeUpgradeState(layout.upgradeStatePath, {
      status: "backup_failed",
      lastAction: "upgrade",
      fromVersion,
      toVersion: targetVersion,
      previousRelease: previousReleaseName,
      currentRelease: previousReleaseName,
      backupPath,
      updatedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    });
    logger.error(`[upgrade] Gate 2 failed: ${err instanceof Error ? err.message : String(err)}`);
    return {
      ok: false,
      stage: "backup",
      rolledBack: false,
      fromVersion,
      toVersion: targetVersion,
      backupPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // ==================== 第 3 关：原子切链与重启 ====================
  writeUpgradeState(layout.upgradeStatePath, {
    status: "switching",
    lastAction: "upgrade",
    fromVersion,
    toVersion: targetVersion,
    previousRelease: previousReleaseName,
    currentRelease: targetSlotName,
    backupPath,
    updatedAt: new Date().toISOString(),
    error: null,
  });

  /** @type {Error | null} */
  let activationError = null;
  let healthResult = null;

  try {
    atomicSwitchSymlink(layout.currentLink, targetReleaseDir);
    alignSymlinkOwnershipIfNeeded(layout.currentLink, targetReleaseDir, layout.upgradeLogPath);
    appendUpgradeLog(
      layout.upgradeLogPath,
      "INFO",
      `[Gate 3] Switched current symlink -> ${targetReleaseDir} (previous=${previousRelease || "(none)"})`
    );

    await executeRestart({
      restartCmd: opts.restartCmd,
      restartFn: opts.restartFn,
      currentLink: layout.currentLink,
      targetRelease: targetReleaseDir,
      action: "upgrade",
    });
    appendUpgradeLog(layout.upgradeLogPath, "INFO", "[Gate 3 PASS] Restart command completed");

    // ==================== 第 4 关：验活（默认 10 秒窗口） ====================
    healthResult = await waitForHealthyService(healthUrl, {
      timeoutMs: healthTimeoutMs,
      expectedVersion: verifyVersion ? targetVersion : undefined,
      previousPid: drainInfo.previousPid,
      requireNewPid: opts.requireNewPid ?? (drainInfo.wasRunning && targetVersion === fromVersion),
      tokenFilePath,
    });

    if (!healthResult.ok) {
      throw new Error(
        `Health verification failed after ${healthResult.attempts} attempt(s) (${healthTimeoutMs}ms window): ${healthResult.lastError}`
      );
    }
  } catch (err) {
    activationError = err instanceof Error ? err : new Error(String(err));
  }

  if (!activationError) {
    const pruned = pruneOldReleases(layout.releasesDir, keepReleases, [
      targetReleaseDir,
      previousRelease,
    ]);
    appendUpgradeLog(
      layout.upgradeLogPath,
      "INFO",
      `[Gate 4 PASS] Upgrade succeeded: ${fromVersion || "(initial)"} -> ${targetVersion} (slot=${targetSlotName}, pid=${healthResult?.body?.pid ?? "n/a"}, pruned=${pruned.length})`
    );
    writeUpgradeState(layout.upgradeStatePath, {
      status: "ok",
      lastAction: "upgrade",
      fromVersion,
      toVersion: targetVersion,
      previousRelease: previousReleaseName,
      currentRelease: targetSlotName,
      backupPath,
      updatedAt: new Date().toISOString(),
      error: null,
    });
    logger.info(`[upgrade] Success: active release is now "${targetSlotName}" (v${targetVersion})`);
    return {
      ok: true,
      stage: "verified",
      rolledBack: false,
      fromVersion,
      toVersion: targetVersion,
      currentRelease: targetSlotName,
      previousRelease: previousReleaseName,
      backupPath,
      pruned,
      health: healthResult?.body ?? null,
    };
  }

  // ==================== 保底自动回滚（完整捕获主错误与回滚本身错误堆栈） ====================
  const primaryStack = formatErrorStack(activationError);
  appendUpgradeLog(
    layout.upgradeLogPath,
    "ERROR",
    `[Gate 4 FAILED] New release "${targetSlotName}" failed activation/health check; initiating automatic rollback`,
    primaryStack
  );

  let rolledBack = false;
  let restoredSnapshot = false;
  /** @type {string | null} */
  let rollbackErrorMessage = null;

  if (previousRelease && fs.existsSync(previousRelease)) {
    try {
      // 对齐手动回滚 Schema 门禁：若新版本已将数据库 user_version 升级至高于旧版 SCHEMA_VERSION，
      // 必须先用第 2 关生成的 VACUUM INTO 一致性快照还原 agent.sqlite，再切链重启旧版
      const dbPath = path.join(layout.sharedDataDir, "agent.sqlite");
      const dbVersion = readSqliteUserVersion(dbPath);
      const prevSchemaVersion = inspectReleaseSchemaVersion(previousRelease);
      if (
        dbVersion !== null &&
        prevSchemaVersion !== null &&
        prevSchemaVersion > 0 &&
        dbVersion > prevSchemaVersion
      ) {
        if (!backupPath || !fs.existsSync(backupPath)) {
          throw new Error(
            `Auto-rollback blocked: database user_version (${dbVersion}) > previous release "${previousReleaseName}" SCHEMA_VERSION (${prevSchemaVersion}), and no Gate 2 snapshot is available to restore`
          );
        }
        const snapVersion = readSqliteUserVersion(backupPath);
        if (snapVersion !== null && snapVersion > prevSchemaVersion) {
          throw new Error(
            `Auto-rollback blocked: snapshot user_version (${snapVersion}) > previous release "${previousReleaseName}" SCHEMA_VERSION (${prevSchemaVersion})`
          );
        }
        // 若使用 systemd restart 命令（含 sudo systemctl restart ...），先 best-effort 停止可能残留的新版进程，再替换 sqlite 文件
        const stopCmd = !opts.restartFn ? deriveSystemctlStopCommand(opts.restartCmd) : null;
        if (stopCmd) {
          spawnSync(stopCmd, { shell: true, encoding: "utf8", timeout: 20_000 });
        }
        restoreSqliteSnapshotAtomic(backupPath, dbPath);
        restoredSnapshot = true;
        appendUpgradeLog(
          layout.upgradeLogPath,
          "WARN",
          `[AUTO-ROLLBACK] Schema mismatch detected (db user_version=${dbVersion} > previous SCHEMA_VERSION=${prevSchemaVersion}); restored Gate 2 snapshot ${backupPath} -> ${dbPath} (user_version=${snapVersion ?? "unknown"})`
        );
      }

      atomicSwitchSymlink(layout.currentLink, previousRelease);
      alignSymlinkOwnershipIfNeeded(layout.currentLink, previousRelease, layout.upgradeLogPath);
      appendUpgradeLog(
        layout.upgradeLogPath,
        "WARN",
        `[AUTO-ROLLBACK] Reverted current symlink -> ${previousRelease}`
      );

      await executeRestart({
        restartCmd: opts.restartCmd,
        restartFn: opts.restartFn,
        currentLink: layout.currentLink,
        targetRelease: previousRelease,
        action: "rollback",
      });

      const rbHealth = await waitForHealthyService(healthUrl, {
        timeoutMs: healthTimeoutMs,
        expectedVersion: verifyVersion && fromVersion ? fromVersion : undefined,
        tokenFilePath,
      });

      if (!rbHealth.ok) {
        throw new Error(
          `Previous release "${previousReleaseName}" failed health check after rollback: ${rbHealth.lastError}`
        );
      }

      rolledBack = true;
      appendUpgradeLog(
        layout.upgradeLogPath,
        "INFO",
        `[AUTO-ROLLBACK PASS] Restored previous release "${previousReleaseName}" (v${fromVersion || "unknown"}, pid=${rbHealth.body?.pid ?? "n/a"}, restoredSnapshot=${restoredSnapshot})`
      );
    } catch (rollbackErr) {
      rollbackErrorMessage =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      appendUpgradeLog(
        layout.upgradeLogPath,
        "ERROR",
        `[AUTO-ROLLBACK FAILED] Error encountered while rolling back to "${previousReleaseName}"`,
        formatErrorStack(rollbackErr)
      );
    }
  } else {
    rollbackErrorMessage = "No previous release exists to roll back to";
    appendUpgradeLog(layout.upgradeLogPath, "ERROR", `[AUTO-ROLLBACK SKIPPED] ${rollbackErrorMessage}`);
  }

  const finalStatus = rolledBack ? "rolled_back" : "rollback_failed";
  const combinedError = rollbackErrorMessage
    ? `${activationError.message} | rollback error: ${rollbackErrorMessage}`
    : activationError.message;

  // 回读磁盘真实软链，确保 upgrade-state.json.currentRelease 始终与真实软链一致
  const actualCurrentPath = getCurrentReleasePath(layout.currentLink);
  const actualCurrentRelease = actualCurrentPath
    ? path.basename(actualCurrentPath)
    : rolledBack
      ? previousReleaseName
      : targetSlotName;

  writeUpgradeState(layout.upgradeStatePath, {
    status: finalStatus,
    lastAction: "auto_rollback",
    fromVersion,
    toVersion: targetVersion,
    previousRelease: previousReleaseName,
    currentRelease: actualCurrentRelease,
    backupPath,
    updatedAt: new Date().toISOString(),
    error: combinedError,
  });

  logger.error(
    `[upgrade] Activation failed (${activationError.message}); auto-rollback=${finalStatus}`
  );

  return {
    ok: false,
    stage: "health_check",
    rolledBack,
    restoredSnapshot,
    status: finalStatus,
    fromVersion,
    toVersion: targetVersion,
    currentRelease: actualCurrentRelease,
    previousRelease: previousReleaseName,
    backupPath,
    error: activationError.message,
    rollbackError: rollbackErrorMessage,
  };
}

/**
 * 手动回退到上一版本（或 --target 指定的历史槽位）
 * @param {{
 *   baseDir: string,
 *   targetSlot?: string,
 *   healthUrl?: string,
 *   restartCmd?: string,
 *   restartFn?: (ctx: { currentLink: string, targetRelease: string, action: 'upgrade'|'rollback' }) => Promise<void> | void,
 *   healthTimeoutMs?: number,
 *   idleTimeoutMs?: number,
 *   verifyVersion?: boolean,
 *   skipSchemaCheck?: boolean,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} opts
 */
export async function runRollback(opts) {
  const layout = resolveLayoutPaths(opts.baseDir);
  ensureLayoutDirs(layout);

  const healthUrl = opts.healthUrl || resolveDefaultHealthUrl(layout.sharedEnvPath);
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const verifyVersion = opts.verifyVersion !== false;
  const logger = opts.logger ?? console;

  const currentRelease = getCurrentReleasePath(layout.currentLink);
  const currentReleaseName = currentRelease ? path.basename(currentRelease) : null;
  let fromVersion = null;
  if (currentRelease) {
    try {
      fromVersion = readReleaseVersion(currentRelease);
    } catch {
      fromVersion = null;
    }
  }

  // 解析回退目标槽位：显式 --target > upgrade-state.json.previousRelease > releases/ 中最近一个非当前槽位
  /** @type {string | null} */
  let targetDir = null;
  if (opts.targetSlot) {
    const cleanTarget = sanitizeSlotName(opts.targetSlot);
    targetDir = path.join(layout.releasesDir, cleanTarget);
  } else {
    const state = readUpgradeState(layout.upgradeStatePath);
    if (
      state &&
      typeof state.previousRelease === "string" &&
      state.previousRelease &&
      state.previousRelease !== currentReleaseName
    ) {
      const candidate = path.join(layout.releasesDir, sanitizeSlotName(state.previousRelease));
      if (fs.existsSync(candidate)) {
        targetDir = candidate;
      }
    }
    if (!targetDir && fs.existsSync(layout.releasesDir)) {
      const candidates = fs
        .readdirSync(layout.releasesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== currentReleaseName)
        .map((e) => {
          const full = path.join(layout.releasesDir, e.name);
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates.length > 0) {
        targetDir = candidates[0].full;
      }
    }
  }

  if (!targetDir || !fs.existsSync(targetDir)) {
    const msg = "No valid previous release slot found for rollback";
    appendUpgradeLog(layout.upgradeLogPath, "ERROR", `[MANUAL-ROLLBACK FAILED] ${msg}`);
    return { ok: false, error: msg };
  }

  const targetSlotName = path.basename(targetDir);
  const targetVersion = readReleaseVersion(targetDir);

  appendUpgradeLog(
    layout.upgradeLogPath,
    "INFO",
    `=== MANUAL ROLLBACK START === from=${currentReleaseName || "(none)"} (v${fromVersion || "?"}) -> to=${targetSlotName} (v${targetVersion})`
  );

  // Schema 版本兼容性门禁检查：防止旧版本代码强开已升级到高版本的数据库
  if (!opts.skipSchemaCheck) {
    const dbPath = path.join(layout.sharedDataDir, "agent.sqlite");
    const dbVersion = readSqliteUserVersion(dbPath);
    const targetSchemaVersion = inspectReleaseSchemaVersion(targetDir);
    if (
      dbVersion !== null &&
      targetSchemaVersion !== null &&
      targetSchemaVersion > 0 &&
      dbVersion > targetSchemaVersion
    ) {
      const msg =
        `Refusing rollback to "${targetSlotName}": database user_version (${dbVersion}) > target SCHEMA_VERSION (${targetSchemaVersion}). ` +
        `Restore matching agent.sqlite.bak-* in ${layout.sharedDataDir} first.`;
      appendUpgradeLog(layout.upgradeLogPath, "ERROR", `[MANUAL-ROLLBACK BLOCKED] ${msg}`);
      writeUpgradeState(layout.upgradeStatePath, {
        status: "rollback_blocked_schema",
        lastAction: "manual_rollback",
        fromVersion,
        toVersion: targetVersion,
        previousRelease: currentReleaseName,
        currentRelease: currentReleaseName,
        backupPath: null,
        updatedAt: new Date().toISOString(),
        error: msg,
      });
      return { ok: false, error: msg };
    }
  }

  try {
    const tokenFilePath = path.join(layout.sharedDataDir, "webchat.token");
    await waitForActiveTurnsDrain(healthUrl, idleTimeoutMs, { tokenFilePath });
    atomicSwitchSymlink(layout.currentLink, targetDir);
    alignSymlinkOwnershipIfNeeded(layout.currentLink, targetDir, layout.upgradeLogPath);
    await executeRestart({
      restartCmd: opts.restartCmd,
      restartFn: opts.restartFn,
      currentLink: layout.currentLink,
      targetRelease: targetDir,
      action: "rollback",
    });

    const health = await waitForHealthyService(healthUrl, {
      timeoutMs: healthTimeoutMs,
      expectedVersion: verifyVersion ? targetVersion : undefined,
      tokenFilePath,
    });
    if (!health.ok) {
      throw new Error(
        `Manual rollback target "${targetSlotName}" failed health check: ${health.lastError}`
      );
    }

    appendUpgradeLog(
      layout.upgradeLogPath,
      "INFO",
      `[MANUAL-ROLLBACK PASS] Active release reverted to "${targetSlotName}" (v${targetVersion}, pid=${health.body?.pid ?? "n/a"})`
    );
    writeUpgradeState(layout.upgradeStatePath, {
      status: "rolled_back",
      lastAction: "manual_rollback",
      fromVersion,
      toVersion: targetVersion,
      previousRelease: currentReleaseName,
      currentRelease: targetSlotName,
      backupPath: null,
      updatedAt: new Date().toISOString(),
      error: null,
    });
    logger.info(`[rollback] Success: active release is now "${targetSlotName}" (v${targetVersion})`);
    return {
      ok: true,
      fromVersion,
      toVersion: targetVersion,
      currentRelease: targetSlotName,
      previousRelease: currentReleaseName,
      health: health.body,
    };
  } catch (err) {
    const stack = formatErrorStack(err);
    appendUpgradeLog(layout.upgradeLogPath, "ERROR", "[MANUAL-ROLLBACK FAILED]", stack);
    writeUpgradeState(layout.upgradeStatePath, {
      status: "rollback_failed",
      lastAction: "manual_rollback",
      fromVersion,
      toVersion: targetVersion,
      previousRelease: currentReleaseName,
      currentRelease: currentReleaseName,
      backupPath: null,
      updatedAt: new Date().toISOString(),
      error: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

function printUsage() {
  console.log(`xiangchu-agent CLI Upgrader & Rollbacker (local CLI only)

Usage:
  node tools/upgrade.mjs --package <tar|dir> [options]
  node tools/upgrade.mjs --rollback [options]

Options:
  --base-dir <path>          Dual-slot root directory (default: ${DEFAULT_BASE_DIR})
  --package <tar|dir>        New release directory or .tar/.tar.gz/.tgz archive
  --version <ver>            Override version slot name (default: package.json version)
  --rollback                 Roll back to previous release (or --target slot)
  --target <slot>            Explicit release slot name for --rollback
  --health-url <url>         Local health probe URL (default: ${DEFAULT_HEALTH_URL})
  --restart-cmd <cmd>        Service restart command (default: "${DEFAULT_RESTART_CMD}")
  --health-timeout-ms <ms>   Health check timeout window (default: ${DEFAULT_HEALTH_TIMEOUT_MS})
  --idle-timeout-ms <ms>     Active-turn drain wait timeout (default: ${DEFAULT_IDLE_TIMEOUT_MS})
  --keep-releases <n>        Number of release slots to retain (default: ${DEFAULT_KEEP_RELEASES})
  --no-verify-version        Skip package version assertion on /api/health
  --skip-schema-check        Skip pre-rollback SQLite user_version check
  --help                     Show this help message
`);
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || (!args.package && !args.rollback)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const baseDir = typeof args["base-dir"] === "string" ? args["base-dir"] : DEFAULT_BASE_DIR;
  const healthUrl =
    typeof args["health-url"] === "string" ? args["health-url"] : undefined;
  const restartCmd =
    typeof args["restart-cmd"] === "string" ? args["restart-cmd"] : DEFAULT_RESTART_CMD;
  const healthTimeoutMs =
    typeof args["health-timeout-ms"] === "string"
      ? Number(args["health-timeout-ms"])
      : DEFAULT_HEALTH_TIMEOUT_MS;
  const idleTimeoutMs =
    typeof args["idle-timeout-ms"] === "string"
      ? Number(args["idle-timeout-ms"])
      : DEFAULT_IDLE_TIMEOUT_MS;
  const keepReleases =
    typeof args["keep-releases"] === "string"
      ? Number(args["keep-releases"])
      : DEFAULT_KEEP_RELEASES;
  const verifyVersion = !args["no-verify-version"];

  if (args.rollback) {
    const res = await runRollback({
      baseDir,
      targetSlot: typeof args.target === "string" ? args.target : undefined,
      healthUrl,
      restartCmd,
      healthTimeoutMs,
      idleTimeoutMs,
      verifyVersion,
      skipSchemaCheck: Boolean(args["skip-schema-check"]),
    });
    process.exit(res.ok ? 0 : 1);
  }

  const res = await runUpgrade({
    baseDir,
    packagePath: String(args.package),
    version: typeof args.version === "string" ? args.version : undefined,
    healthUrl,
    restartCmd,
    healthTimeoutMs,
    idleTimeoutMs,
    keepReleases,
    verifyVersion,
  });
  process.exit(res.ok ? 0 : 1);
}

/**
 * 判断当前脚本是否作为主模块直接运行（使用 fs.realpathSync 解析软链接，
 * 修复通过 /opt/xiangchu-agent/current/tools/upgrade.mjs 软链调用时静默空转的问题）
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

const isMainModule = isExecutedAsMainModule(process.argv[1], import.meta.url);

if (isMainModule) {
  main().catch((err) => {
    console.error("[upgrade] Fatal error:", formatErrorStack(err));
    process.exit(1);
  });
}
