#!/usr/bin/env node
// @ts-check
/**
 * xiangchu-agent 上机前全链路环境自检医生（Pre-Deploy Environment Doctor）
 *
 * 用法：
 *   node tools/doctor.mjs
 *   node tools/doctor.mjs --json
 *   node tools/doctor.mjs --project-root /opt/xiangchu-agent/current
 */

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  loadDotEnv,
  loadRuntimeConfig,
  validateRuntimeConfig,
} from "../src/core/config-loader.mjs";
import {
  DEFAULT_MEMORY_DB_PATH,
  createMemoryClient,
} from "../src/core/memory-client.mjs";
import {
  DEFAULT_ARCHIVE_MAX_SCAN_BYTES,
  hasRelativeTraversalSegment,
  isLegacyArchiveSubDirName,
  resolveArchiveMaxScanBytesValue,
  resolveRelativeCandidateAgainstWhitelist,
  resolveWhitelistedReadPath,
} from "../src/butler/mcp-bus.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * @typedef {'PASS' | 'WARN' | 'FAIL'} CheckStatus
 * @typedef {{
 *   id: string,
 *   name: string,
 *   status: CheckStatus,
 *   message: string,
 *   detail?: Record<string, unknown>
 * }} DoctorCheckItem
 * @typedef {{
 *   ok: boolean,
 *   timestamp: string,
 *   projectRoot: string,
 *   summary: { pass: number, warn: number, fail: number, total: number },
 *   checks: DoctorCheckItem[]
 * }} DoctorReport
 */

/**
 * 探测 TCP 端口或 Unix Domain Socket 可达性
 * @param {{ host?: string, port?: number, socketPath?: string, timeoutMs?: number }} target
 * @returns {Promise<{ reachable: boolean, error?: string }>}
 */
export function probeNetReachable(target) {
  const timeoutMs = target.timeoutMs ?? 800;
  return new Promise((resolve) => {
    let settled = false;
    /** @param {{ reachable: boolean, error?: string }} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const socket = target.socketPath
      ? net.createConnection({ path: target.socketPath })
      : net.createConnection({ host: target.host || "127.0.0.1", port: Number(target.port || 0) });

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish({ reachable: true }));
    socket.once("timeout", () => finish({ reachable: false, error: `timeout after ${timeoutMs}ms` }));
    socket.once("error", (err) =>
      finish({ reachable: false, error: err instanceof Error ? err.message : String(err) })
    );
  });
}

/**
 * 探测 HTTP 端点（如远程浏览器 CDP /json/version）
 * @param {string} url
 * @param {number} [timeoutMs]
 * @returns {Promise<{ reachable: boolean, status?: number, body?: string, error?: string }>}
 */
async function probeHttpEndpoint(url, timeoutMs = 800) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    const body = await res.text().catch(() => "");
    return { reachable: res.ok, status: res.status, body: body.slice(0, 300) };
  } catch (err) {
    return {
      reachable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 判断凭证值是否已配置（非空且不含未解析的 ${VAR} 占位符）
 * @param {unknown} val
 * @returns {boolean}
 */
function isConfiguredValue(val) {
  const s = String(val ?? "").trim();
  if (!s) return false;
  if (/\$\{[^}]+\}/.test(s)) return false;
  return true;
}

/**
 * 判断来源锚点是否像本地存档/文件路径指针（排除 URL、chat: / session: 等非文件锚点）
 * @param {string} rawPointer
 * @returns {boolean}
 */
function isArchiveFilePointer(rawPointer) {
  const s = String(rawPointer || "").trim();
  if (!s) return false;
  if (/^(?:https?|mailto|chat|session|feishu|webchat|memory):/i.test(s)) return false;
  if (/(?:^|[\\/])(?:archives|butler-read)[\\/]/i.test(s)) return true;
  if (/\.(?:md|txt|json|csv|pdf|epub)(?:#.*)?$/i.test(s)) return true;
  return false;
}

/**
 * 剥离指针尾部的锚点片段（如 `#heading` 或 `:L10`），仅保留文件路径部分
 * @param {string} rawPointer
 * @returns {string}
 */
function stripPointerAnchorSuffix(rawPointer) {
  return String(rawPointer || "")
    .trim()
    .replace(/#.*$/, "")
    .replace(/:\d+(?:-\d+)?$/, "")
    .trim();
}

/**
 * 从本地 archives/ 目录下的 Markdown 文件中收集相对/存档链接与失效软链接；
 * 跳过 legacy-* 对话归档子目录（避免聊天正文随便提及的 .md 文件名触发假死链），
 * 继续保留对顶层策展文档与 INDEX.md 的校验。
 * @param {string[]} archiveDirs
 * @returns {{ links: Array<{ sourceFile: string, pointer: string }>, brokenSymlinks: string[], skippedLegacyDirs: string[] }}
 */
export function scanLocalArchivePointers(archiveDirs) {
  /** @type {Array<{ sourceFile: string, pointer: string }>} */
  const links = [];
  /** @type {string[]} */
  const brokenSymlinks = [];
  /** @type {string[]} */
  const skippedLegacyDirs = [];
  /** @type {Set<string>} */
  const seenDirs = new Set();

  const walk = (/** @type {string} */ curDir, /** @type {number} */ depth) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      if (entry.name.toLowerCase() === "cleared-backups") continue;
      const full = path.join(curDir, entry.name);
      let lstat;
      try {
        lstat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (lstat.isSymbolicLink() && !fs.existsSync(full)) {
        brokenSymlinks.push(full);
        continue;
      }
      if (lstat.isDirectory()) {
        if (isLegacyArchiveSubDirName(entry.name)) {
          skippedLegacyDirs.push(full);
          continue;
        }
        let realDir = full;
        try {
          realDir = fs.realpathSync(full);
        } catch {
          continue;
        }
        const key = process.platform === "win32" ? realDir.toLowerCase() : realDir;
        if (seenDirs.has(key)) continue;
        seenDirs.add(key);
        walk(realDir, depth + 1);
      } else if (lstat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        try {
          const text = fs.readFileSync(full, "utf8");
          const mdLinkRe = /\[[^\]]*\]\(([^)\s]+)\)/g;
          let m;
          while ((m = mdLinkRe.exec(text)) !== null) {
            const target = String(m[1] || "").trim().replace(/^<|>$/g, "");
            if (!target || target.startsWith("#")) continue;
            if (!isArchiveFilePointer(target)) continue;
            links.push({ sourceFile: full, pointer: target });
          }
        } catch {
          // ignore unreadable markdown
        }
      }
    }
  };

  for (const dir of archiveDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const real = fs.realpathSync(dir);
      const key = process.platform === "win32" ? real.toLowerCase() : real;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      walk(real, 0);
    } catch {
      // ignore inaccessible dir
    }
  }
  return { links, brokenSymlinks, skippedLegacyDirs };
}

/**
 * 字节数格式化为 MiB 字符串
 * @param {number} bytes
 * @returns {string}
 */
function formatMiB(bytes) {
  return `${(Math.max(0, bytes) / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * 统计本地 archives/ 目录中可读冷原文（.md/.txt）容量与 legacy-* 分卷数
 * @param {string[]} archiveDirs
 * @param {number} [maxScanBytes]
 * @returns {{
 *   fileCount: number,
 *   totalBytes: number,
 *   maxScanBytes: number,
 *   usageRatio: number,
 *   usagePct: number,
 *   legacyDirCount: number,
 *   legacyDirs: string[],
 *   legacyVolumeCount: number
 * }}
 */
export function scanArchiveCapacity(archiveDirs, maxScanBytes = DEFAULT_ARCHIVE_MAX_SCAN_BYTES) {
  const effectiveMax = resolveArchiveMaxScanBytesValue(maxScanBytes);
  /** @type {Set<string>} */
  const seenDirs = new Set();
  /** @type {Set<string>} */
  const seenFiles = new Set();
  /** @type {Set<string>} */
  const legacyDirSet = new Set();
  let fileCount = 0;
  let totalBytes = 0;
  let legacyVolumeCount = 0;

  /**
   * @param {string} curDir
   * @param {string} rootReal
   * @param {number} depth
   * @param {boolean} inLegacy
   */
  const walk = (curDir, rootReal, depth, inLegacy) => {
    if (depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      if (entry.name.toLowerCase() === "cleared-backups") continue;
      if (entry.name.includes(".tmp.") || entry.name.endsWith(".tmp")) continue;
      const full = path.join(curDir, entry.name);
      let realFull;
      let stat;
      try {
        realFull = fs.realpathSync(full);
        stat = fs.statSync(realFull);
      } catch {
        continue;
      }
      const cmpTarget = process.platform === "win32" ? realFull.toLowerCase() : realFull;
      const cmpRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
      if (!cmpTarget.startsWith(`${cmpRoot}${path.sep}`)) continue;

      if (stat.isDirectory()) {
        const isLeg = inLegacy || isLegacyArchiveSubDirName(entry.name);
        if (!inLegacy && isLegacyArchiveSubDirName(entry.name)) {
          legacyDirSet.add(path.relative(rootReal, realFull).replace(/\\/g, "/") || entry.name);
        }
        if (seenDirs.has(cmpTarget)) continue;
        seenDirs.add(cmpTarget);
        walk(realFull, rootReal, depth + 1, isLeg);
      } else if (stat.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (ext !== ".md" && ext !== ".txt") continue;
        if (seenFiles.has(cmpTarget)) continue;
        seenFiles.add(cmpTarget);
        fileCount += 1;
        totalBytes += stat.size;
        if (inLegacy) {
          legacyVolumeCount += 1;
        }
      }
    }
  };

  for (const dir of archiveDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    try {
      const real = fs.realpathSync(dir);
      const key = process.platform === "win32" ? real.toLowerCase() : real;
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      walk(real, real, 0, false);
    } catch {
      // ignore inaccessible dir
    }
  }

  const usageRatio = effectiveMax > 0 ? totalBytes / effectiveMax : 0;
  const usagePct = Math.round(usageRatio * 1000) / 10;
  const legacyDirs = Array.from(legacyDirSet).sort();
  return {
    fileCount,
    totalBytes,
    maxScanBytes: effectiveMax,
    usageRatio,
    usagePct,
    legacyDirCount: legacyDirs.length,
    legacyDirs,
    legacyVolumeCount,
  };
}

/**
 * 执行全链路环境体检
 * @param {{
 *   projectRoot?: string,
 *   env?: NodeJS.ProcessEnv,
 *   runtimeConfigPath?: string,
 *   dataDir?: string,
 *   memSocketPath?: string,
 *   senseVoiceUrl?: string,
 *   cdpUrl?: string,
 *   archiveBaseDirs?: string[],
 *   archiveMaxScanBytes?: number,
 *   memoryListFn?: (opts: { limit: number, offset: number }) => Promise<{ ok: boolean, total: number, items: Array<{ id?: string, source?: string }> , sourceMethod?: string, reason?: string }>,
 *   probeTimeoutMs?: number,
 *   probeNetFn?: typeof probeNetReachable,
 *   probeHttpFn?: typeof probeHttpEndpoint
 * }} [opts]
 * @returns {Promise<DoctorReport>}
 */
export async function runDoctor(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || DEFAULT_PROJECT_ROOT);
  const timeoutMs = opts.probeTimeoutMs ?? 800;
  const probeNet = opts.probeNetFn ?? probeNetReachable;
  const probeHttp = opts.probeHttpFn ?? probeHttpEndpoint;

  // 若未显式注入 env，加载项目根 .env（仅补缺，不覆盖已有环境变量）
  /** @type {NodeJS.ProcessEnv} */
  let env;
  if (opts.env) {
    env = { ...opts.env };
  } else {
    loadDotEnv(path.join(projectRoot, ".env"));
    env = { ...process.env };
  }

  /** @type {DoctorCheckItem[]} */
  const checks = [];

  // 1. Node.js 版本 (>= 24)
  const nodeVersion = process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  if (Number.isFinite(major) && major >= 24) {
    checks.push({
      id: "node.version",
      name: "Node.js Version (>= 24)",
      status: "PASS",
      message: `Node.js v${nodeVersion} satisfies >= 24.0.0`,
      detail: { nodeVersion, major },
    });
  } else {
    checks.push({
      id: "node.version",
      name: "Node.js Version (>= 24)",
      status: "FAIL",
      message: `Node.js v${nodeVersion} is below required >= 24.0.0`,
      detail: { nodeVersion, major },
    });
  }

  // 2. node:sqlite 原生可用性
  try {
    const sqliteMod = await import("node:sqlite");
    const db = new sqliteMod.DatabaseSync(":memory:");
    const row = /** @type {{ ok?: number } | undefined} */ (
      db.prepare("SELECT 1 AS ok").get()
    );
    db.close();
    if (Number(row?.ok) === 1) {
      checks.push({
        id: "node.sqlite",
        name: "Native node:sqlite Availability",
        status: "PASS",
        message: "node:sqlite DatabaseSync operational",
      });
    } else {
      checks.push({
        id: "node.sqlite",
        name: "Native node:sqlite Availability",
        status: "FAIL",
        message: "node:sqlite SELECT 1 returned unexpected result",
      });
    }
  } catch (err) {
    checks.push({
      id: "node.sqlite",
      name: "Native node:sqlite Availability",
      status: "FAIL",
      message: `node:sqlite unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 3. 目录读写权限检查
  const resolvedDataDir = path.resolve(
    projectRoot,
    opts.dataDir || (env.AGENT_DB_PATH ? path.dirname(env.AGENT_DB_PATH) : "./data")
  );
  const configDir = path.join(projectRoot, "config");
  try {
    fs.accessSync(configDir, fs.constants.R_OK);
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    const probeFile = path.join(resolvedDataDir, `.doctor-rw-${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(probeFile, "ok", "utf8");
    fs.unlinkSync(probeFile);
    checks.push({
      id: "fs.permissions",
      name: "Directory Read/Write Permissions",
      status: "PASS",
      message: `config/ readable and data dir writable (${resolvedDataDir})`,
      detail: { configDir, dataDir: resolvedDataDir },
    });
  } catch (err) {
    checks.push({
      id: "fs.permissions",
      name: "Directory Read/Write Permissions",
      status: "FAIL",
      message: `Directory permission check failed: ${err instanceof Error ? err.message : String(err)}`,
      detail: { configDir, dataDir: resolvedDataDir },
    });
  }

  // 4. config/runtime.json 合法性校验
  const runtimePath = path.resolve(
    projectRoot,
    opts.runtimeConfigPath || env.RUNTIME_CONFIG_PATH || "./config/runtime.json"
  );
  /** @type {import('../src/types.mjs').RuntimeConfig | null} */
  let runtimeConfig = null;
  if (!fs.existsSync(runtimePath)) {
    checks.push({
      id: "config.runtime",
      name: "config/runtime.json Validation",
      status: "WARN",
      message: `Runtime config not found at ${runtimePath} (copy config/runtime.json.example to config/runtime.json)`,
      detail: { runtimePath },
    });
  } else {
    try {
      const { config: loaded, missingVars } = loadRuntimeConfig(runtimePath, {
        env,
        strict: false,
        skipValidation: true,
      });
      const validation = validateRuntimeConfig(loaded);
      if (validation.ok) {
        runtimeConfig = loaded;
        checks.push({
          id: "config.runtime",
          name: "config/runtime.json Validation",
          status: "PASS",
          message: `Valid runtime config loaded from ${runtimePath}`,
          detail: {
            runtimePath,
            missingEnvVars: missingVars.map((m) => m.varName),
            unifiedConversation: loaded.session?.unifiedConversation !== false,
            wakeLoopEnabled: Boolean(loaded.wakeLoop?.enabled),
            butlerEnabled: Boolean(loaded.butler?.enabled),
            sharedWorkspaceReadOnly:
              loaded.privateWorkspace?.sharedWorkspaceReadOnly !== false,
            memoryProtocol: loaded.memory?.protocol || "ndjson",
          },
        });
      } else {
        checks.push({
          id: "config.runtime",
          name: "config/runtime.json Validation",
          status: "FAIL",
          message: `Invalid runtime config: ${validation.errors.join("; ")}`,
          detail: { runtimePath, errors: validation.errors },
        });
      }
    } catch (err) {
      checks.push({
        id: "config.runtime",
        name: "config/runtime.json Validation",
        status: "FAIL",
        message: `Failed to parse runtime config: ${err instanceof Error ? err.message : String(err)}`,
        detail: { runtimePath },
      });
    }
  }

  // 5. 关键 API 凭证：LLM（主聊 + 可选副模型）
  const chatProfile = runtimeConfig?.models?.chat;
  const chatBaseOk = isConfiguredValue(chatProfile?.baseUrl ?? env.CHAT_API_BASE);
  const chatKeyOk = isConfiguredValue(chatProfile?.apiKey ?? env.CHAT_API_KEY);
  const chatModelOk = isConfiguredValue(chatProfile?.model ?? env.CHAT_MODEL);
  if (chatBaseOk && chatKeyOk && chatModelOk) {
    checks.push({
      id: "credentials.llm",
      name: "LLM API Credentials",
      status: "PASS",
      message: "Primary chat LLM credentials (baseUrl / apiKey / model) are configured",
      detail: {
        model: chatProfile?.model || env.CHAT_MODEL || "",
        workerConfigured: isConfiguredValue(runtimeConfig?.models?.worker?.apiKey ?? env.WORKER_API_KEY),
      },
    });
  } else {
    const missing = [];
    if (!chatBaseOk) missing.push("CHAT_API_BASE");
    if (!chatKeyOk) missing.push("CHAT_API_KEY");
    if (!chatModelOk) missing.push("CHAT_MODEL");
    checks.push({
      id: "credentials.llm",
      name: "LLM API Credentials",
      status: "WARN",
      message: `Missing primary chat LLM credential(s): ${missing.join(", ")}`,
      detail: { missing },
    });
  }

  // 6. 关键 API 凭证：Fish Audio TTS
  const ttsEnabled = runtimeConfig ? runtimeConfig.audio?.outboundTtsEnabled !== false : true;
  const fishKeyOk = isConfiguredValue(runtimeConfig?.audio?.fishTts?.apiKey ?? env.FISH_API_KEY);
  if (!ttsEnabled) {
    checks.push({
      id: "credentials.fish_tts",
      name: "Fish Audio TTS Credentials",
      status: "PASS",
      message: "Outbound TTS is disabled in runtime.json",
    });
  } else if (fishKeyOk) {
    checks.push({
      id: "credentials.fish_tts",
      name: "Fish Audio TTS Credentials",
      status: "PASS",
      message: "FISH_API_KEY is configured for outbound TTS",
    });
  } else {
    checks.push({
      id: "credentials.fish_tts",
      name: "Fish Audio TTS Credentials",
      status: "WARN",
      message: "FISH_API_KEY is not set; outbound [voice] replies will degrade to plain text",
    });
  }

  // 7. 关键 API 凭证：飞书通道
  const feishuEnabled = env.FEISHU_ENABLED === "true";
  if (!feishuEnabled) {
    checks.push({
      id: "credentials.feishu",
      name: "Feishu Channel Credentials",
      status: "PASS",
      message: "Feishu channel is disabled (FEISHU_ENABLED != true); WebChat-only mode",
    });
  } else {
    const appIdOk = isConfiguredValue(env.FEISHU_APP_ID);
    const appSecretOk = isConfiguredValue(env.FEISHU_APP_SECRET);
    const mode = env.FEISHU_CONNECTION_MODE === "webhook" ? "webhook" : "websocket";
    const hasWebhookAuth =
      isConfiguredValue(env.FEISHU_VERIFICATION_TOKEN) || isConfiguredValue(env.FEISHU_ENCRYPT_KEY);
    if (!appIdOk || !appSecretOk) {
      checks.push({
        id: "credentials.feishu",
        name: "Feishu Channel Credentials",
        status: "FAIL",
        message: "FEISHU_ENABLED=true but FEISHU_APP_ID or FEISHU_APP_SECRET is missing",
        detail: { mode, appIdOk, appSecretOk },
      });
    } else if (mode === "webhook" && !hasWebhookAuth) {
      checks.push({
        id: "credentials.feishu",
        name: "Feishu Channel Credentials",
        status: "FAIL",
        message:
          "Feishu webhook mode requires FEISHU_VERIFICATION_TOKEN or FEISHU_ENCRYPT_KEY (fail-closed)",
        detail: { mode },
      });
    } else {
      checks.push({
        id: "credentials.feishu",
        name: "Feishu Channel Credentials",
        status: "PASS",
        message: `Feishu credentials ready (mode=${mode})`,
        detail: { mode },
      });
    }
  }

  // 8. 记忆层检测：区分默认内嵌 xiangchu-mem SQLite 与可选外部 Unix Socket
  const rawMemBackend = String(
    opts.memBackend ||
      runtimeConfig?.memory?.backend ||
      env.XIANGCHU_MEM_BACKEND ||
      (opts.memSocketPath ? "socket" : "embedded")
  )
    .trim()
    .toLowerCase();
  const memBackend =
    rawMemBackend === "socket" || rawMemBackend === "disabled" ? rawMemBackend : "embedded";
  const memDbPathRaw =
    opts.memDbPath ||
    runtimeConfig?.memory?.dbPath ||
    env.XIANGCHU_MEM_DB_PATH ||
    DEFAULT_MEMORY_DB_PATH;
  const memDbPath =
    memDbPathRaw === ":memory:"
      ? ":memory:"
      : path.isAbsolute(memDbPathRaw)
        ? path.resolve(memDbPathRaw)
        : path.resolve(projectRoot, memDbPathRaw);
  const memSocketPath =
    opts.memSocketPath ||
    runtimeConfig?.memory?.socketPath ||
    env.XIANGCHU_MEM_SOCKET ||
    "";
  const memTokenFile =
    runtimeConfig?.memory?.tokenFile ||
    env.XIANGCHU_MEM_TOKEN_FILE ||
    "";
  const memProtocol = runtimeConfig?.memory?.protocol || env.XIANGCHU_MEM_PROTOCOL || "ndjson";

  if (memBackend === "disabled") {
    checks.push({
      id: "optional.xiangchu_mem",
      name: "xiangchu-mem Memory Layer",
      status: "PASS",
      message: "xiangchu-mem memory layer is explicitly disabled",
      detail: { backend: "disabled" },
    });
  } else if (memBackend === "embedded") {
    const probeClient = createMemoryClient(
      {
        mode: "read_only",
        backend: "embedded",
        dbPath: memDbPath,
        owner: "owner-1",
        namespace: "personal",
        persona: "xiangchu-mem",
        socketPath: "",
        tokenFile: "",
      },
      { projectRoot }
    );
    try {
      const memStatus = await probeClient.status();
      if (memStatus.ok) {
        checks.push({
          id: "optional.xiangchu_mem",
          name: "xiangchu-mem Embedded SQLite",
          status: "PASS",
          message: `Embedded xiangchu-mem SQLite ready at ${memDbPath} (memories=${memStatus.status?.total ?? 0}, patch=${memStatus.status?.schema_patch ?? "?"})`,
          detail: {
            backend: "embedded",
            dbPath: memDbPath,
            total: memStatus.status?.total ?? 0,
            schemaPatch: memStatus.status?.schema_patch ?? null,
          },
        });
      } else {
        checks.push({
          id: "optional.xiangchu_mem",
          name: "xiangchu-mem Embedded SQLite",
          status: "WARN",
          message: `Embedded xiangchu-mem SQLite check failed at ${memDbPath} (${memStatus.reason || "unavailable"})`,
          detail: { backend: "embedded", dbPath: memDbPath, error: memStatus.reason },
        });
      }
    } finally {
      probeClient.close?.();
    }
  } else if (!memSocketPath) {
    checks.push({
      id: "optional.xiangchu_mem",
      name: "xiangchu-mem Socket (Optional)",
      status: "PASS",
      message: "xiangchu-mem socket mode configured without socketPath (memory recall disabled quietly)",
      detail: { backend: "socket", socketPath: "", protocol: memProtocol },
    });
  } else if (fs.existsSync(memSocketPath)) {
    const sockRes = await probeNet({ socketPath: memSocketPath, timeoutMs });
    if (sockRes.reachable) {
      const tokenReadable = Boolean(memTokenFile) && (() => {
        try {
          fs.accessSync(memTokenFile, fs.constants.R_OK);
          return true;
        } catch {
          return false;
        }
      })();
      checks.push({
        id: "optional.xiangchu_mem",
        name: "xiangchu-mem Socket (Optional)",
        status: tokenReadable ? "PASS" : "WARN",
        message: tokenReadable
          ? `xiangchu-mem socket reachable at ${memSocketPath} (protocol=${memProtocol}, token readable)`
          : `xiangchu-mem socket reachable at ${memSocketPath}, but token unreadable (${memTokenFile || "unset"})`,
        detail: { backend: "socket", socketPath: memSocketPath, tokenFile: memTokenFile, protocol: memProtocol, tokenReadable },
      });
    } else {
      checks.push({
        id: "optional.xiangchu_mem",
        name: "xiangchu-mem Socket (Optional)",
        status: "WARN",
        message: `xiangchu-mem socket exists but unreachable (${sockRes.error || "connect failed"})`,
        detail: { backend: "socket", socketPath: memSocketPath, tokenFile: memTokenFile, protocol: memProtocol, error: sockRes.error },
      });
    }
  } else {
    checks.push({
      id: "optional.xiangchu_mem",
      name: "xiangchu-mem Socket (Optional)",
      status: "WARN",
      message: `xiangchu-mem socket not found at ${memSocketPath} (protocol=${memProtocol}; read-only memory will degrade gracefully)`,
      detail: { backend: "socket", socketPath: memSocketPath, tokenFile: memTokenFile, protocol: memProtocol },
    });
  }

  // 9. 可选外部依赖：本机 SenseVoiceSmall STT
  const svUrlRaw =
    opts.senseVoiceUrl ||
    runtimeConfig?.audio?.senseVoice?.url ||
    env.SENSEVOICE_URL ||
    "http://127.0.0.1:8000/api/v1/asr";
  const sttEnabled = Boolean(runtimeConfig?.audio?.inboundSttEnabled);
  try {
    const parsed = new URL(svUrlRaw);
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    const svRes = await probeNet({ host: parsed.hostname, port, timeoutMs });
    if (svRes.reachable) {
      checks.push({
        id: "optional.sensevoice",
        name: "SenseVoiceSmall Local STT (Optional)",
        status: "PASS",
        message: `SenseVoiceSmall reachable at ${parsed.hostname}:${port} (inboundSttEnabled=${sttEnabled})`,
        detail: { url: svUrlRaw, inboundSttEnabled: sttEnabled },
      });
    } else {
      checks.push({
        id: "optional.sensevoice",
        name: "SenseVoiceSmall Local STT (Optional)",
        status: "WARN",
        message: `SenseVoiceSmall not reachable at ${parsed.hostname}:${port} (${svRes.error || "offline"}; inboundSttEnabled=${sttEnabled})`,
        detail: { url: svUrlRaw, inboundSttEnabled: sttEnabled, error: svRes.error },
      });
    }
  } catch (err) {
    checks.push({
      id: "optional.sensevoice",
      name: "SenseVoiceSmall Local STT (Optional)",
      status: "WARN",
      message: `Invalid SenseVoiceSmall URL "${svUrlRaw}": ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 10. 可选外部依赖：远程浏览器 CDP 127.0.0.1:9222
  const cdpUrl = opts.cdpUrl || env.BROWSER_CDP_URL || "http://127.0.0.1:9222/json/version";
  const cdpRes = await probeHttp(cdpUrl, timeoutMs);
  if (cdpRes.reachable) {
    checks.push({
      id: "optional.browser_cdp",
      name: "Remote Browser CDP 127.0.0.1:9222 (Optional)",
      status: "PASS",
      message: `Remote browser CDP reachable at ${cdpUrl}`,
      detail: { cdpUrl, status: cdpRes.status },
    });
  } else {
    checks.push({
      id: "optional.browser_cdp",
      name: "Remote Browser CDP 127.0.0.1:9222 (Optional)",
      status: "WARN",
      message: `Remote browser CDP not reachable at ${cdpUrl} (${cdpRes.error || `HTTP ${cdpRes.status ?? 0}`}; optional unless browser butler is used)`,
      detail: { cdpUrl, error: cdpRes.error },
    });
  }

  // 11. WebChat 监听地址安全边界（严防 0.0.0.0 / :: 暴露至 easytier 等虚拟网卡）
  const webchatHost = String(env.WEBCHAT_HOST || "127.0.0.1").trim();
  const normalizedHost = webchatHost.toLowerCase();
  const isWildcardHost =
    normalizedHost === "0.0.0.0" ||
    normalizedHost === "::" ||
    normalizedHost === "[::]" ||
    normalizedHost === "::0" ||
    normalizedHost === "0:0:0:0:0:0:0:0";
  if (isWildcardHost) {
    checks.push({
      id: "security.webchat_bind_host",
      name: "WebChat Bind Host Security",
      status: "WARN",
      message: `WEBCHAT_HOST is set to wildcard "${webchatHost}" — exposes WebChat on ALL interfaces including VPN/virtual NICs! Bind to 127.0.0.1 or a specific LAN IP instead.`,
      detail: { host: webchatHost, wildcard: true },
    });
  } else {
    checks.push({
      id: "security.webchat_bind_host",
      name: "WebChat Bind Host Security",
      status: "PASS",
      message: `WebChat bound to specific host "${webchatHost}" (not wildcard 0.0.0.0/::)`,
      detail: { host: webchatHost, wildcard: false },
    });
  }

  // 12. 只读指针防死链检查（记忆库 source 锚点 & 本地 archives/ 链接与软链接）
  const candidateBaseDirs = Array.from(
    new Set(
      [
        ...(Array.isArray(opts.archiveBaseDirs)
          ? opts.archiveBaseDirs.map((d) => path.resolve(projectRoot, d))
          : []),
        ...(Array.isArray(runtimeConfig?.butler?.allowedReadDirs)
          ? runtimeConfig.butler.allowedReadDirs
              .filter((d) => typeof d === "string" && d.trim())
              .map((d) => (path.isAbsolute(d) ? path.resolve(d) : path.resolve(projectRoot, d)))
          : []),
        path.join(projectRoot, "shared", "butler-read"),
        path.join(path.dirname(projectRoot), "shared", "butler-read"),
      ].filter((d) => d && fs.existsSync(d))
    )
  );
  const existingArchiveDirs = Array.from(
    new Set(
      candidateBaseDirs
        .flatMap((d) => {
          const baseLower = path.basename(d).toLowerCase();
          if (baseLower === "archives") return [d];
          const nested = path.join(d, "archives");
          return fs.existsSync(nested) ? [nested] : [];
        })
        .filter((d) => fs.existsSync(d))
    )
  );

  let memoryCatalogChecked = false;
  let memorySkipReason = "";
  /** @type {Array<{ origin: string, pointer: string, reason: string }>} */
  const deadPointers = [];
  let checkedPointerCount = 0;

  /** @type {Array<{ id?: string, source?: string }>} */
  const memoryItems = [];
  const memCheckItem = checks.find((c) => c.id === "optional.xiangchu_mem");
  const canQueryLiveMemory =
    Boolean(opts.memoryListFn) ||
    (memCheckItem?.status === "PASS" &&
      (memBackend === "embedded" || (memBackend === "socket" && Boolean(memSocketPath) && fs.existsSync(memSocketPath))));

  if (canQueryLiveMemory) {
    /** @type {ReturnType<typeof createMemoryClient> | null} */
    let doctorMemClient = null;
    try {
      const fetchPage = opts.memoryListFn
        ? opts.memoryListFn
        : (() => {
            doctorMemClient = createMemoryClient(
              {
                mode: "read_only",
                backend: memBackend,
                dbPath: memDbPath,
                protocol: memProtocol === "http" ? "http" : "ndjson",
                clientId: runtimeConfig?.memory?.clientId || "xiangchu-agent",
                socketPath: memSocketPath,
                tokenFile: memTokenFile,
                owner: "owner-1",
                namespace: "personal",
                persona: "xiangchu-mem",
                timeoutMs: Math.max(timeoutMs, 1500),
                budgetTokens: 2800,
                limit: 2,
                minRecallScore: 0.45,
              },
              { projectRoot }
            );
            return (/** @type {{ limit: number, offset: number }} */ p) =>
              /** @type {any} */ (doctorMemClient).listMemories(p);
          })();

      const pageSize = 100;
      for (let page = 0; page < 5; page += 1) {
        const res = await fetchPage({ limit: pageSize, offset: page * pageSize });
        if (!res.ok) {
          memorySkipReason = res.reason || "memory catalog unavailable";
          break;
        }
        if (res.sourceMethod && res.sourceMethod !== "list") {
          memorySkipReason = `memory server fell back to ${res.sourceMethod} (list unavailable)`;
          break;
        }
        memoryCatalogChecked = true;
        const rows = Array.isArray(res.items) ? res.items : [];
        memoryItems.push(...rows);
        if (rows.length < pageSize || page * pageSize + rows.length >= Number(res.total || 0)) {
          break;
        }
      }
    } catch (err) {
      memorySkipReason = err instanceof Error ? err.message : String(err);
    } finally {
      doctorMemClient?.close?.();
    }
  } else {
    memorySkipReason = "local memory socket/token unavailable or unreadable";
  }

  for (const item of memoryItems) {
    const rawSource = String(item?.source || "").trim();
    if (!isArchiveFilePointer(rawSource)) continue;
    const cleanPointer = stripPointerAnchorSuffix(rawSource);
    if (!cleanPointer) continue;
    checkedPointerCount += 1;

    if (hasRelativeTraversalSegment(cleanPointer)) {
      deadPointers.push({
        origin: `memory:${item?.id || "unknown"}`,
        pointer: rawSource,
        reason: "path traversal rejected",
      });
      continue;
    }

    const candidate = resolveRelativeCandidateAgainstWhitelist(
      cleanPointer,
      candidateBaseDirs,
      { projectRoot }
    );
    const resolved =
      candidate && candidateBaseDirs.length > 0
        ? resolveWhitelistedReadPath(candidate, candidateBaseDirs, [])
        : null;
    if (!resolved) {
      deadPointers.push({
        origin: `memory:${item?.id || "unknown"}`,
        pointer: rawSource,
        reason: "target file not found or outside readable archive whitelist",
      });
    }
  }

  const localScan = scanLocalArchivePointers(existingArchiveDirs);
  for (const sym of localScan.brokenSymlinks) {
    checkedPointerCount += 1;
    deadPointers.push({
      origin: "archives:symlink",
      pointer: sym,
      reason: "broken symlink",
    });
  }
  for (const link of localScan.links) {
    const cleanPointer = stripPointerAnchorSuffix(link.pointer);
    if (!cleanPointer) continue;
    checkedPointerCount += 1;
    const siblingCandidate =
      !path.isAbsolute(cleanPointer) && !hasRelativeTraversalSegment(cleanPointer)
        ? path.resolve(path.dirname(link.sourceFile), cleanPointer)
        : "";
    const hasSibling =
      Boolean(siblingCandidate) &&
      Boolean(resolveWhitelistedReadPath(siblingCandidate, candidateBaseDirs, []));
    if (hasSibling) continue;

    if (hasRelativeTraversalSegment(cleanPointer)) {
      deadPointers.push({
        origin: path.basename(link.sourceFile),
        pointer: link.pointer,
        reason: "path traversal rejected",
      });
      continue;
    }

    const candidate = resolveRelativeCandidateAgainstWhitelist(
      cleanPointer,
      candidateBaseDirs,
      { projectRoot }
    );
    const resolved =
      candidate && candidateBaseDirs.length > 0
        ? resolveWhitelistedReadPath(candidate, candidateBaseDirs, [])
        : null;
    if (!resolved) {
      deadPointers.push({
        origin: path.basename(link.sourceFile),
        pointer: link.pointer,
        reason: "target file not found or outside readable archive whitelist",
      });
    }
  }

  if (!memoryCatalogChecked && existingArchiveDirs.length === 0) {
    checks.push({
      id: "archives.pointer_integrity",
      name: "Memory/Archive Pointer Integrity (Optional)",
      status: "WARN",
      message: `Skipped pointer check: no local archives/ directory and ${memorySkipReason || "memory catalog unavailable"}`,
      detail: {
        checkedCount: 0,
        memoryCatalogChecked: false,
        archiveDirs: [],
        skippedLegacyDirs: localScan.skippedLegacyDirs,
        skipReason: memorySkipReason,
      },
    });
  } else if (deadPointers.length > 0) {
    checks.push({
      id: "archives.pointer_integrity",
      name: "Memory/Archive Pointer Integrity (Optional)",
      status: "WARN",
      message: `Found ${deadPointers.length} dead pointer(s) out of ${checkedPointerCount} checked (e.g. ${deadPointers
        .slice(0, 3)
        .map((d) => `${d.origin} -> ${d.pointer}`)
        .join("; ")})${!memoryCatalogChecked && memorySkipReason ? ` [memory skipped: ${memorySkipReason}]` : ""}`,
      detail: {
        checkedCount: checkedPointerCount,
        deadCount: deadPointers.length,
        deadPointers: deadPointers.slice(0, 20),
        memoryCatalogChecked,
        archiveDirs: existingArchiveDirs,
        skippedLegacyDirs: localScan.skippedLegacyDirs,
        ...(memorySkipReason ? { memorySkipReason } : {}),
      },
    });
  } else {
    checks.push({
      id: "archives.pointer_integrity",
      name: "Memory/Archive Pointer Integrity (Optional)",
      status: "PASS",
      message: `All ${checkedPointerCount} readable memory/archive pointer(s) resolve to existing files${!memoryCatalogChecked && memorySkipReason ? ` (memory catalog skipped: ${memorySkipReason})` : ""}`,
      detail: {
        checkedCount: checkedPointerCount,
        deadCount: 0,
        memoryCatalogChecked,
        archiveDirs: existingArchiveDirs,
        skippedLegacyDirs: localScan.skippedLegacyDirs,
        ...(memorySkipReason ? { memorySkipReason } : {}),
      },
    });
  }

  // 13. 只读冷原文容量摘要检查（平时 PASS，接近 scan 上限 >= 85% 时给 WARN）
  const effectiveArchiveScanLimit = resolveArchiveMaxScanBytesValue(
    opts.archiveMaxScanBytes ?? runtimeConfig?.butler?.archiveMaxScanBytes
  );
  const capacity = scanArchiveCapacity(existingArchiveDirs, effectiveArchiveScanLimit);
  const isNearCapacityLimit = capacity.usageRatio >= 0.85;
  checks.push({
    id: "archives.capacity",
    name: "Archives Capacity Summary",
    status: isNearCapacityLimit ? "WARN" : "PASS",
    message: isNearCapacityLimit
      ? `Cold archives approaching scan limit: ${capacity.fileCount} readable file(s), ${formatMiB(capacity.totalBytes)} / ${formatMiB(capacity.maxScanBytes)} (${capacity.usagePct.toFixed(1)}% >= 85%), ${capacity.legacyVolumeCount} legacy volume(s)`
      : `${capacity.fileCount} readable file(s), ${formatMiB(capacity.totalBytes)} / ${formatMiB(capacity.maxScanBytes)} (${capacity.usagePct.toFixed(1)}%), ${capacity.legacyVolumeCount} legacy volume(s) across ${capacity.legacyDirCount} legacy-* dir(s)`,
    detail: {
      ...capacity,
      archiveDirs: existingArchiveDirs,
      warnThresholdPct: 85,
    },
  });

  const summary = {
    pass: checks.filter((c) => c.status === "PASS").length,
    warn: checks.filter((c) => c.status === "WARN").length,
    fail: checks.filter((c) => c.status === "FAIL").length,
    total: checks.length,
  };

  return {
    ok: summary.fail === 0,
    timestamp: new Date().toISOString(),
    projectRoot,
    summary,
    checks,
  };
}

/**
 * 格式化可读文本诊断报告
 * @param {DoctorReport} report
 * @returns {string}
 */
export function formatDoctorReport(report) {
  const lines = [
    `xiangchu-agent Pre-Deploy Doctor (${report.timestamp})`,
    `Project Root: ${report.projectRoot}`,
    "",
  ];
  for (const item of report.checks) {
    lines.push(`[${item.status}] ${item.name}: ${item.message}`);
  }
  lines.push("");
  lines.push(
    `Summary: ${report.summary.pass} PASS, ${report.summary.warn} WARN, ${report.summary.fail} FAIL (total ${report.summary.total}) -> ${report.ok ? "READY" : "BLOCKED"}`
  );
  return lines.join("\n");
}

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
function parseArgs(argv) {
  /** @type {{ json: boolean, projectRoot?: string, help: boolean }} */
  const parsed = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--project-root" && argv[i + 1]) {
      parsed.projectRoot = argv[++i];
    } else if (arg === "--help" || arg === "-h") {
      parsed.help = true;
    }
  }
  return parsed;
}

/**
 * 判断当前脚本是否作为主模块直接运行（使用 fs.realpathSync 解析软链接，
 * 避免经 /opt/xiangchu-agent/current/tools/doctor.mjs 软链调用时静默空转）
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
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Usage: node tools/doctor.mjs [options]

Options:
  --json                 Output structured JSON report
  --project-root <dir>   Target project root directory (default: repo root)
  -h, --help             Show this help
`);
    process.exit(0);
  }

  runDoctor({ projectRoot: args.projectRoot })
    .then((report) => {
      if (args.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      process.exitCode = report.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error(`[doctor] Fatal error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
