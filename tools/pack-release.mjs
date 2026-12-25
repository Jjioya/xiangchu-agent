// @ts-check
/**
 * xiangchu-agent 一键纯净发布打包器（Strict-Whitelist Release Packager）
 *
 * 功能：
 * 1. 默认先运行安全门禁：node tools/check-syntax.mjs 与全量 node --test test/*.test.mjs；
 * 2. 全部通过后读取 package.json 版本号，严格按白名单打包运行所需文件；
 * 3. 输出 dist/xiangchu-agent-v<version>.tar.gz 及 dist/xiangchu-agent-v<version>.tar.gz.sha256，
 *    可直接无缝传入 tools/upgrade.mjs --package <archive> 执行四关热升级；
 * 4. 严禁打入 .env、真实 config/runtime.json、config/persona-core.md、config/stickers/*、
 *    data/、*.sqlite*、node_modules/、test/、.git/、dist/ 或任何隐私/临时文件。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

/** 根目录允许打包的白名单文件 */
const WHITELIST_ROOT_FILES = ["package.json", ".env.example", "README.md"];

/** 允许递归打包的白名单目录 */
const WHITELIST_DIRS = ["src", "tools", "deploy"];

/** config/ 目录下允许打包的显式静态骨架/模板文件（不含真实 runtime.json 与私有 persona-core.md） */
const WHITELIST_CONFIG_FILES = new Set([
  "agent.config.mjs",
  "few-shots.example.json",
  "host-manual.md",
  "lorebook.example.json",
  "persona-core.sample.md",
]);

/**
 * 判断相对路径（POSIX 斜杠）是否命中严禁打包的隐私/环境/临时规则
 * @param {string} relPosix
 * @returns {string | null} 命中的禁止原因，安全则返回 null
 */
export function detectForbiddenReleaseEntry(relPosix) {
  const normalized = String(relPosix || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return "empty path";
  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1];

  if (segments.includes("node_modules")) return "node_modules is forbidden";
  if (segments.includes(".git")) return ".git is forbidden";
  if (segments.includes("data") || segments[0] === "data") return "data/ is forbidden";
  if (segments[0] === "test") return "test/ is forbidden";
  if (segments[0] === "dist") return "dist/ is forbidden";
  if (normalized === ".env" || (baseName.startsWith(".env.") && baseName !== ".env.example")) {
    return "real .env file is forbidden";
  }
  if (normalized === "config/runtime.json") return "real config/runtime.json is forbidden";
  if (normalized === "config/persona-core.md") return "private config/persona-core.md is forbidden";
  if (normalized === "config/stickers" || normalized.startsWith("config/stickers/")) {
    return "config/stickers/ is forbidden";
  }
  if (/\.(sqlite|sqlite3|sqlite-wal|sqlite-shm|db|token|log|opus|pem|key)$/i.test(baseName)) {
    return `sensitive/runtime artifact extension forbidden: ${baseName}`;
  }
  return null;
}

/**
 * 递归收集白名单目录下的普通文件
 * @param {string} rootDir
 * @param {string} relDir
 * @param {string[]} out
 */
function collectDirectoryFiles(rootDir, relDir, out) {
  const absDir = path.join(rootDir, relDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return;

  const entries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const relPosix = `${relDir}/${entry.name}`;
    const fullPath = path.join(absDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectDirectoryFiles(rootDir, relPosix, out);
    } else if (entry.isFile()) {
      out.push(relPosix);
    }
  }
}

/**
 * 按严格白名单收集待打包的相对文件路径列表（POSIX 格式，已排序）
 * @param {string} [projectRoot]
 * @returns {string[]}
 */
export function collectWhitelistedFiles(projectRoot = DEFAULT_PROJECT_ROOT) {
  const absRoot = path.resolve(projectRoot);
  /** @type {string[]} */
  const files = [];

  // 1. 根目录白名单文件
  for (const fileName of WHITELIST_ROOT_FILES) {
    const full = path.join(absRoot, fileName);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      files.push(fileName);
    }
  }

  // 2. 白名单目录递归收集
  for (const dirName of WHITELIST_DIRS) {
    collectDirectoryFiles(absRoot, dirName, files);
  }

  // 3. config/ 严格文件级白名单：仅允许显式骨架文件与 *.example 模板
  const configDir = path.join(absRoot, "config");
  if (fs.existsSync(configDir) && fs.statSync(configDir).isDirectory()) {
    const cfgEntries = fs.readdirSync(configDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of cfgEntries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      if (
        WHITELIST_CONFIG_FILES.has(entry.name) ||
        entry.name.endsWith(".example") ||
        entry.name.endsWith(".example.json")
      ) {
        files.push(`config/${entry.name}`);
      }
    }
  }

  // 4. 双重安全门禁：逐条断言没有任何禁止项混入
  const uniqueSorted = [...new Set(files)].sort();
  for (const rel of uniqueSorted) {
    const violation = detectForbiddenReleaseEntry(rel);
    if (violation) {
      throw new Error(`Release whitelist security gate blocked "${rel}": ${violation}`);
    }
  }

  return uniqueSorted;
}

/**
 * 执行打包前安全门禁：全量语法检查 + 全量单元测试
 * @param {string} projectRoot
 */
export function runPrePackGates(projectRoot) {
  const syntaxRes = spawnSync(process.execPath, [path.join(projectRoot, "tools", "check-syntax.mjs")], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  if (syntaxRes.status !== 0) {
    throw new Error(
      `Syntax check gate failed (exit=${syntaxRes.status}):\n${(syntaxRes.stderr || syntaxRes.stdout || "").trim()}`
    );
  }

  const testDir = path.join(projectRoot, "test");
  const testFiles = fs.existsSync(testDir)
    ? fs
        .readdirSync(testDir)
        .filter((f) => f.endsWith(".test.mjs"))
        .sort()
        .map((f) => path.join(testDir, f))
    : [];
  if (testFiles.length === 0) {
    throw new Error(`No test/*.test.mjs files found under ${testDir}`);
  }

  const testRes = spawnSync(process.execPath, ["--test", ...testFiles], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  if (testRes.status !== 0) {
    throw new Error(
      `Unit test gate failed (exit=${testRes.status}):\n${(testRes.stderr || testRes.stdout || "").trim()}`
    );
  }
}

/**
 * 计算文件 SHA-256 十六进制摘要
 * @param {string} filePath
 * @returns {string}
 */
export function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * 列出 tar.gz 归档内的条目列表（使用 cwd + 相对文件名，避免 Windows GNU tar 将 C: 盘符误认成远程主机）
 * @param {string} archivePath
 * @returns {string[]}
 */
export function listArchiveEntries(archivePath) {
  const absArchive = path.resolve(archivePath);
  const res = spawnSync("tar", ["-tzf", path.basename(absArchive)], {
    cwd: path.dirname(absArchive),
    encoding: "utf8",
  });
  if (res.error) {
    throw new Error(`Failed to execute tar -tzf: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `tar -tzf failed (exit=${res.status}): ${(res.stderr || res.stdout || "").trim()}`
    );
  }
  return String(res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, "/"))
    .filter((l) => l && !l.endsWith("/"));
}

/**
 * 打包纯净发布归档 dist/xiangchu-agent-v<version>.tar.gz 及 .sha256 校验文件
 * @param {{
 *   projectRoot?: string,
 *   outDir?: string,
 *   skipChecks?: boolean,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} [opts]
 * @returns {{
 *   ok: true,
 *   version: string,
 *   archiveName: string,
 *   archivePath: string,
 *   sha256Path: string,
 *   sha256: string,
 *   files: string[],
 *   sizeBytes: number
 * }}
 */
export function packRelease(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || DEFAULT_PROJECT_ROOT);
  const outDir = path.resolve(opts.outDir || path.join(projectRoot, "dist"));
  const logger = opts.logger ?? console;

  if (!opts.skipChecks) {
    logger.info("[pack-release] Running pre-pack gates (check-syntax + full unit tests)...");
    runPrePackGates(projectRoot);
    logger.info("[pack-release] Pre-pack gates passed.");
  }

  const pkgPath = path.join(projectRoot, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`package.json not found at ${pkgPath}`);
  }
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const version = String(pkg.version || "").trim();
  if (!version || !/^[A-Za-z0-9._-]+$/.test(version)) {
    throw new Error(`Invalid package.json version: "${version}"`);
  }

  const files = collectWhitelistedFiles(projectRoot);
  if (!files.includes("src/index.mjs") || !files.includes("package.json")) {
    throw new Error("Whitelisted release file set is missing required entry files (src/index.mjs / package.json)");
  }

  fs.mkdirSync(outDir, { recursive: true });
  const topDirName = `xiangchu-agent-v${version}`;
  const archiveName = `${topDirName}.tar.gz`;
  const archivePath = path.join(outDir, archiveName);
  const sha256Path = `${archivePath}.sha256`;

  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-pack-"));
  const stageDir = path.join(tmpBase, topDirName);
  try {
    fs.mkdirSync(stageDir, { recursive: true });
    for (const relPosix of files) {
      const srcPath = path.join(projectRoot, ...relPosix.split("/"));
      const dstPath = path.join(stageDir, ...relPosix.split("/"));
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.copyFileSync(srcPath, dstPath);
    }

    // 使用 cwd + 相对归档名调用 tar，避免 Windows 下 GNU tar 将 C:\... 盘符误判为远程主机
    const tmpStageArchiveName = `${archiveName}.stage-${process.pid}-${Date.now()}`;
    const tmpStageArchivePath = path.join(tmpBase, tmpStageArchiveName);
    const tarRes = spawnSync("tar", ["-czf", tmpStageArchiveName, topDirName], {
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

    const tmpOutArchive = `${archivePath}.tmp-${process.pid}-${Date.now()}`;
    fs.copyFileSync(tmpStageArchivePath, tmpOutArchive);
    fs.renameSync(tmpOutArchive, archivePath);
    const sha256 = computeFileSha256(archivePath);
    fs.writeFileSync(sha256Path, `${sha256}  ${archiveName}\n`, "utf8");
    const sizeBytes = fs.statSync(archivePath).size;

    return {
      ok: true,
      version,
      archiveName,
      archivePath,
      sha256Path,
      sha256,
      files,
      sizeBytes,
    };
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ outDir?: string, skipChecks: boolean, json: boolean, help: boolean }} */
  const parsed = { skipChecks: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out-dir" && argv[i + 1]) {
      parsed.outDir = argv[i + 1];
      i += 1;
    } else if (arg === "--skip-checks") {
      parsed.skipChecks = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    }
  }
  return parsed;
}

/**
 * 判断当前脚本是否作为主模块直接运行（解析软链接）
 * @param {string | undefined} argv1
 * @param {string} metaUrl
 * @returns {boolean}
 */
function isExecutedAsMainModule(argv1, metaUrl) {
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
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node tools/pack-release.mjs [options]

Options:
  --out-dir <dir>   Output directory (default: ./dist)
  --skip-checks     Skip check-syntax and unit tests (not recommended for production release)
  --json            Output machine-readable JSON summary
  -h, --help        Show this help
`);
    process.exit(0);
  }

  try {
    const res = packRelease({
      outDir: args.outDir,
      skipChecks: args.skipChecks,
      logger: args.json
        ? { info: () => {}, warn: () => {}, error: (...a) => console.error(...a) }
        : console,
    });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`[pack-release] Release archive ready:`);
      console.log(`  Version : v${res.version}`);
      console.log(`  Archive : ${res.archivePath} (${res.sizeBytes} bytes, ${res.files.length} files)`);
      console.log(`  SHA-256 : ${res.sha256}`);
      console.log(`  Checksum: ${res.sha256Path}`);
    }
  } catch (err) {
    console.error(`[pack-release] FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
