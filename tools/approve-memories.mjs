#!/usr/bin/env node
// @ts-check

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { loadDotEnv } from "../src/core/config-loader.mjs";
import {
  DEFAULT_MEMORY_DB_PATH,
  sendNdjsonRpcSequenceOverUnixSocket,
} from "../src/core/memory-client.mjs";
import { createMemoryPlugin } from "xiangchu-mem";
import { openDb } from "xiangchu-mem/src/db.mjs";
import { DEFAULT_SCOPE } from "xiangchu-mem/src/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

export const DEFAULT_SOCKET_PATH = "";
export const DEFAULT_ADMIN_TOKEN_FILE = "";
export const LEGACY_ADMIN_TOKEN_FILE = "";
export const DEFAULT_ADMIN_CLIENT_ID = "xiangchu-admin";
export const DEFAULT_ADMIN_RPC_METHOD = "save";
const DEFAULT_WRITE_PATH = "/memories";

export const VALID_EVIDENCE_KINDS = Object.freeze(["heard", "inferred", "derived"]);
export const VALID_TIME_PRECISIONS = Object.freeze([
  "day",
  "week",
  "month",
  "season",
  "year",
  "approx",
  "unknown",
]);
const EMBEDDED_VALID_KINDS = new Set([
  "profile",
  "preference",
  "event",
  "promise",
  "boundary",
  "open_loop",
  "voice",
]);

/**
 * 提取首个非空值（跳过 undefined / null / 纯空白字符串，防止 "" 遮蔽后续 snake_case 字段）
 * @param {...unknown} vals
 * @returns {unknown}
 */
function pickNonEmptyOption(...vals) {
  for (const v of vals) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && !v.trim()) continue;
    return v;
  }
  return undefined;
}

/**
 * 规范化并校验 xiangchu-mem P0 可选字段：
 * - 未提供（undefined / null / 空串）时严禁强塞默认值，保持与老库 100% 兼容；
 * - 提供非空值时严格校验合法枚举/格式。
 *
 * @param {{
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number
 * }} source
 * @returns {{
 *   evidenceKind?: 'heard' | 'inferred' | 'derived',
 *   timePrecision?: 'day' | 'week' | 'month' | 'season' | 'year' | 'approx' | 'unknown',
 *   evidenceRef?: string,
 *   supersedesId?: string | number
 * }}
 */
export function normalizeMemV2P0Options(source = {}) {
  /** @type {{ evidenceKind?: 'heard'|'inferred'|'derived', timePrecision?: 'day'|'week'|'month'|'season'|'year'|'approx'|'unknown', evidenceRef?: string, supersedesId?: string|number }} */
  const out = {};

  if (source.evidenceKind !== undefined && source.evidenceKind !== null) {
    if (typeof source.evidenceKind !== "string") {
      throw new Error(
        `Invalid evidenceKind type "${typeof source.evidenceKind}". Expected string (${VALID_EVIDENCE_KINDS.join(", ")}).`
      );
    }
    const raw = source.evidenceKind.trim().toLowerCase();
    if (raw) {
      if (!VALID_EVIDENCE_KINDS.includes(/** @type {any} */ (raw))) {
        throw new Error(
          `Invalid evidenceKind "${source.evidenceKind}". Allowed values: ${VALID_EVIDENCE_KINDS.join(", ")}.`
        );
      }
      out.evidenceKind = /** @type {'heard'|'inferred'|'derived'} */ (raw);
    }
  }

  if (source.timePrecision !== undefined && source.timePrecision !== null) {
    if (typeof source.timePrecision !== "string") {
      throw new Error(
        `Invalid timePrecision type "${typeof source.timePrecision}". Expected string (${VALID_TIME_PRECISIONS.join(", ")}).`
      );
    }
    const raw = source.timePrecision.trim().toLowerCase();
    if (raw) {
      if (!VALID_TIME_PRECISIONS.includes(/** @type {any} */ (raw))) {
        throw new Error(
          `Invalid timePrecision "${source.timePrecision}". Allowed values: ${VALID_TIME_PRECISIONS.join(", ")}.`
        );
      }
      out.timePrecision = /** @type {'day'|'week'|'month'|'season'|'year'|'approx'|'unknown'} */ (raw);
    }
  }

  if (source.evidenceRef !== undefined && source.evidenceRef !== null) {
    if (typeof source.evidenceRef !== "string") {
      throw new Error(
        `Invalid evidenceRef type "${typeof source.evidenceRef}". Expected string.`
      );
    }
    const raw = source.evidenceRef.replace(/[\r\n]+/g, " ").trim();
    if (raw) {
      out.evidenceRef = raw.slice(0, 256);
    }
  }

  if (source.supersedesId !== undefined && source.supersedesId !== null) {
    if (typeof source.supersedesId === "number") {
      if (!Number.isInteger(source.supersedesId) || source.supersedesId <= 0) {
        throw new Error(
          `Invalid supersedesId "${source.supersedesId}". Expected positive integer or valid non-zero ID string.`
        );
      }
      out.supersedesId = source.supersedesId;
    } else if (typeof source.supersedesId === "string") {
      const raw = source.supersedesId.trim();
      if (raw) {
        if (/^[+-]?\d+$/.test(raw)) {
          const parsed = Number(raw);
          if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            throw new Error(
              `Invalid supersedesId "${source.supersedesId}". Numeric ID must be a positive integer.`
            );
          }
          out.supersedesId = parsed;
        } else if (
          /^(?:nan|infinity|-infinity|true|false|null|undefined)$/i.test(raw) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(raw)
        ) {
          throw new Error(
            `Invalid supersedesId "${source.supersedesId}". Expected positive integer or valid ID string.`
          );
        } else {
          out.supersedesId = raw;
        }
      }
    } else {
      throw new Error(
        `Invalid supersedesId type "${typeof source.supersedesId}". Expected positive integer or valid ID string.`
      );
    }
  }

  return out;
}

/**
 * 将本地候选 kind 映射为 xiangchu-mem 合法 kind（如 fact -> event，preference 保持不变；允许 CLI 显式覆盖）
 * @param {string} rawKind
 * @param {string} [overrideKind]
 * @returns {string}
 */
export function mapCandidateKindToMemV2(rawKind, overrideKind) {
  const explicit = String(overrideKind || "").trim().toLowerCase();
  if (explicit) return explicit;
  const k = String(rawKind || "").trim().toLowerCase();
  if (!k || k === "fact") return "event";
  if (k === "preference") return "preference";
  return k;
}

/**
 * 规范化 JSON 序列化（按 key 字典序递归排序），用于计算稳定的 payloadHash
 * @param {unknown} value
 * @returns {string}
 */
function canonicalJsonStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item)).join(",")}]`;
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(obj[k])}`).join(",")}}`;
}

/**
 * 计算待写入载荷的 SHA-256 哈希（供 xiangchu-mem 外部 socket 两步授权 grant -> save 使用）
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
export function computePayloadHash(payload) {
  return crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(payload), "utf8")
    .digest("hex");
}

/**
 * 格式化时间戳为可读本地时间字符串（保留 ISO 便于核对）
 * @param {number} ts
 * @returns {string}
 */
export function formatTimestamp(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const pad = (/** @type {number} */ n) => String(n).padStart(2, "0");
  const local = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return `${local} (${d.toISOString()})`;
}

/**
 * 格式化单条候选记忆展示块：
 * 必须清晰展示：对话原话 (source_quote)、记录时间 (created_at)、为什么值得记 (reason) 和摘要 (summary)
 *
 * @param {import('../src/types.mjs').MemoryCandidateRecord} candidate
 * @param {number} [index]
 * @returns {string}
 */
export function formatCandidateForDisplay(candidate, index) {
  const prefix = typeof index === "number" ? `#${index + 1} ` : "";
  return [
    `${prefix}[${candidate.id}] (${candidate.kind}) · status=${candidate.status}`,
    `  摘要 (summary)       : ${candidate.summary}`,
    `  对话原话 (source_quote): ${candidate.source_quote}`,
    `  为什么值得记 (reason)  : ${candidate.reason}`,
    `  记录时间 (created_at)  : ${formatTimestamp(candidate.created_at)}`,
    `  去重键 (dedup_key)     : ${candidate.dedup_key}`,
  ].join("\n");
}

/**
 * 读取离线 admin token（仅外部 socket 模式使用；优先显式 token 参数 / XIANGCHU_MEM_ADMIN_TOKEN / admin token 文件）
 * 注意：运行时主宿主绝不读取此 token，仅本离线签批工具使用
 *
 * @param {{ adminToken?: string, adminTokenFile?: string, fallbackTokenFiles?: string[] }} opts
 * @returns {string}
 */
export function resolveAdminToken(opts) {
  if (opts.adminToken && opts.adminToken.trim()) {
    return opts.adminToken.trim();
  }
  if (process.env.XIANGCHU_MEM_ADMIN_TOKEN && process.env.XIANGCHU_MEM_ADMIN_TOKEN.trim()) {
    return process.env.XIANGCHU_MEM_ADMIN_TOKEN.trim();
  }

  const explicitFile =
    opts.adminTokenFile || process.env.XIANGCHU_MEM_ADMIN_TOKEN_FILE || "";
  const candidates = explicitFile
    ? [explicitFile]
    : opts.fallbackTokenFiles && opts.fallbackTokenFiles.length > 0
      ? opts.fallbackTokenFiles
      : [];

  const foundFile = candidates.find((p) => p && fs.existsSync(p));
  if (!foundFile) {
    throw new Error(
      `Admin token file not found${candidates.length ? ` (checked: ${candidates.join(", ")})` : ""}. Pass --admin-token-file <path> or set XIANGCHU_MEM_ADMIN_TOKEN.`
    );
  }
  const token = fs.readFileSync(foundFile, "utf8").trim();
  if (!token) {
    throw new Error(`Admin token file is empty: ${foundFile}`);
  }
  return token;
}

/**
 * 构造符合 xiangchu-mem save 协议的完整载荷：
 * - 补齐 tier / body / source / context / importance / confidence / sensitivity / privacy；
 * - 自动映射 kind（如 fact -> event，preference 保持不变，允许显式覆盖）；
 * - 支持签批前可选更新过时 summary / reason，同时严格保留原始 source_quote 不变。
 *
 * @param {import('../src/types.mjs').MemoryCandidateRecord} candidate
 * @param {{
 *   owner?: string,
 *   namespace?: string,
 *   persona?: string,
 *   kind?: string,
 *   tier?: string,
 *   source?: string,
 *   context?: string,
 *   importance?: number,
 *   confidence?: number,
 *   sensitivity?: string,
 *   privacy?: string,
 *   summary?: string,
 *   reason?: string,
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number
 * }} [opts]
 */
export function buildMemV2SavePayload(candidate, opts = {}) {
  const effectiveSummary =
    typeof opts.summary === "string" && opts.summary.trim()
      ? opts.summary.trim()
      : candidate.summary;
  const effectiveReason =
    typeof opts.reason === "string" && opts.reason.trim()
      ? opts.reason.trim()
      : candidate.reason;
  const mappedKind = mapCandidateKindToMemV2(candidate.kind, opts.kind);
  const importanceNum =
    opts.importance !== undefined && Number.isFinite(Number(opts.importance))
      ? Number(opts.importance)
      : 0.7;
  const confidenceNum =
    opts.confidence !== undefined && Number.isFinite(Number(opts.confidence))
      ? Number(opts.confidence)
      : 0.9;

  const candAny = /** @type {Record<string, any>} */ (candidate || {});
  const p0Fields = normalizeMemV2P0Options({
    evidenceKind: /** @type {any} */ (
      pickNonEmptyOption(opts.evidenceKind, candAny.evidenceKind, candAny.evidence_kind)
    ),
    timePrecision: /** @type {any} */ (
      pickNonEmptyOption(opts.timePrecision, candAny.timePrecision, candAny.time_precision)
    ),
    evidenceRef: /** @type {any} */ (
      pickNonEmptyOption(opts.evidenceRef, candAny.evidenceRef, candAny.evidence_ref)
    ),
    supersedesId: /** @type {any} */ (
      pickNonEmptyOption(opts.supersedesId, candAny.supersedesId, candAny.supersedes_id)
    ),
  });

  return {
    owner: opts.owner || DEFAULT_SCOPE.owner_id,
    namespace: opts.namespace || DEFAULT_SCOPE.namespace,
    persona: opts.persona || DEFAULT_SCOPE.persona,
    kind: mappedKind,
    tier: opts.tier || "archive",
    body: effectiveSummary,
    content: effectiveSummary,
    summary: effectiveSummary,
    source: opts.source || "user_explicit",
    context: opts.context || "chat",
    importance: importanceNum,
    confidence: confidenceNum,
    sensitivity: opts.sensitivity || "normal",
    privacy: opts.privacy || "normal",
    dedup_key: candidate.dedup_key,
    // 严格保留原始对话原话，绝不篡改
    source_quote: candidate.source_quote,
    reason: effectiveReason,
    created_at: candidate.created_at,
    ...p0Fields,
  };
}

/**
 * 构造标准的 xiangchu-mem 长期记忆导入记录（同时供在线写入与离线 JSON 导出使用）
 * @param {import('../src/types.mjs').MemoryCandidateRecord} candidate
 * @param {{
 *   owner?: string,
 *   namespace?: string,
 *   persona?: string,
 *   kind?: string,
 *   tier?: string,
 *   source?: string,
 *   context?: string,
 *   importance?: number,
 *   confidence?: number,
 *   sensitivity?: string,
 *   privacy?: string,
 *   summary?: string,
 *   reason?: string,
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number,
 *   approvedAt?: number
 * }} [opts]
 */
export function buildMemV2ImportRecord(candidate, opts = {}) {
  return {
    id: candidate.id,
    ...buildMemV2SavePayload(candidate, opts),
    approved_at: opts.approvedAt ?? Date.now(),
  };
}

/**
 * 将单条已签批记录追加导出至 JSON 数组文件（供离线批量导入 xiangchu-mem）
 * @param {string} exportJsonPath
 * @param {ReturnType<typeof buildMemV2ImportRecord>} record
 */
function appendApprovedJsonExport(exportJsonPath, record) {
  const absPath = path.resolve(exportJsonPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  /** @type {Array<Record<string, unknown>>} */
  let existing = [];
  if (fs.existsSync(absPath)) {
    const raw = fs.readFileSync(absPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        existing = parsed;
      } else {
        throw new Error(`Export JSON file must contain a JSON array: ${absPath}`);
      }
    }
  }
  const idx = existing.findIndex((item) => item && item.dedup_key === record.dedup_key);
  if (idx >= 0) {
    existing[idx] = record;
  } else {
    existing.push(record);
  }
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmpPath, JSON.stringify(existing, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, absPath);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(absPath, 0o600);
    } catch {
      // ignore chmod failures on unsupported filesystems
    }
  }
}

/**
 * 内嵌模式直写本地 xiangchu-mem@0.4.0 SQLite（默认 ./data/memory.sqlite）：
 * - 强制透传 evidence（heard | inferred | derived），缺省时由 xiangchu-mem 抛 EVIDENCE_KIND_REQUIRED；
 * - 经 createMemoryPlugin().tools.memory_save 写入并正确关闭数据库。
 *
 * @param {import('../src/types.mjs').MemoryCandidateRecord} candidate
 * @param {{
 *   memoryDbPath?: string,
 *   owner?: string,
 *   namespace?: string,
 *   persona?: string,
 *   clientId?: string,
 *   kind?: string,
 *   tier?: string,
 *   source?: string,
 *   context?: string,
 *   importance?: number,
 *   confidence?: number,
 *   sensitivity?: string,
 *   privacy?: string,
 *   summary?: string,
 *   reason?: string,
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number
 * }} [opts]
 */
export function writeApprovedMemoryToEmbeddedMem(candidate, opts = {}) {
  const saveFields = buildMemV2SavePayload(candidate, opts);
  const rawDbPath =
    String(opts.memoryDbPath || process.env.XIANGCHU_MEM_DB_PATH || DEFAULT_MEMORY_DB_PATH).trim() ||
    DEFAULT_MEMORY_DB_PATH;
  const resolvedDbPath =
    rawDbPath === ":memory:"
      ? ":memory:"
      : path.isAbsolute(rawDbPath)
        ? path.resolve(rawDbPath)
        : path.resolve(PROJECT_ROOT, rawDbPath);
  if (resolvedDbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true });
  }

  const ownerId = saveFields.owner || DEFAULT_SCOPE.owner_id;
  const namespace = saveFields.namespace || DEFAULT_SCOPE.namespace;
  const persona = saveFields.persona || DEFAULT_SCOPE.persona;
  const kind = EMBEDDED_VALID_KINDS.has(saveFields.kind) ? saveFields.kind : "event";
  const tier = saveFields.tier === "core" ? "core" : "archive";
  const privacy = saveFields.privacy === "private" ? "private" : "normal";
  const salience = Math.max(0, Math.min(1, Number(saveFields.importance ?? 0.7)));
  const timePrecision = saveFields.timePrecision || "unknown";
  const numericEvidenceRef =
    saveFields.evidenceRef && /^\d+$/.test(String(saveFields.evidenceRef).trim())
      ? Number(saveFields.evidenceRef)
      : null;
  const numericSupersedes =
    typeof saveFields.supersedesId === "number" && Number.isInteger(saveFields.supersedesId)
      ? saveFields.supersedesId
      : typeof saveFields.supersedesId === "string" && /^\d+$/.test(saveFields.supersedesId)
        ? Number(saveFields.supersedesId)
        : null;

  /** @type {Record<string, any>} */
  const draft = {
    kind,
    tier,
    body: saveFields.body,
    privacy,
    salience,
    time_precision: timePrecision,
    ...(timePrecision !== "unknown" && Number.isFinite(candidate.created_at)
      ? { event_at: candidate.created_at }
      : {}),
    ...(saveFields.evidenceKind ? { evidence: saveFields.evidenceKind } : {}),
    ...(numericEvidenceRef !== null ? { evidence_ref: numericEvidenceRef } : {}),
    ...(numericSupersedes !== null ? { supersedes: numericSupersedes } : {}),
  };

  const db = openDb(resolvedDbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const plugin = createMemoryPlugin(db, {
      owner_id: ownerId,
      persona,
      allowedNamespaces: [namespace],
      source_instance_id: opts.clientId || DEFAULT_ADMIN_CLIENT_ID,
    });
    const saved = plugin.tools.memory_save(
      {
        role: "admin",
        namespace,
        allowedNamespaces: [namespace],
        grantedFields: [
          "kind",
          "tier",
          "privacy",
          "salience",
          "evidence",
          "time_precision",
          "supersedes",
        ],
      },
      draft
    );
    return {
      backend: "embedded",
      dbPath: resolvedDbPath,
      id: saved.id,
      evidence: saved.evidence,
      time_precision: saved.time_precision,
      scope: saved.scope,
    };
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * 使用 admin token 将已签批的候选记忆通过外部 Unix Socket / HTTP 正式写入 xiangchu-mem：
 * - NDJSON 模式（默认）：严格走两步授权写入 `hello -> grant(save, admin, payloadHash) -> save(authorizationId, fullFields)`；
 * - HTTP 模式（兼容调试端点）：POST 完整字段载荷。
 *
 * @param {import('../src/types.mjs').MemoryCandidateRecord} candidate
 * @param {{
 *   socketPath?: string,
 *   endpointUrl?: string,
 *   protocol?: 'ndjson' | 'http',
 *   clientId?: string,
 *   rpcMethod?: string,
 *   writePath?: string,
 *   adminToken: string,
 *   owner?: string,
 *   namespace?: string,
 *   persona?: string,
 *   kind?: string,
 *   tier?: string,
 *   source?: string,
 *   context?: string,
 *   importance?: number,
 *   confidence?: number,
 *   sensitivity?: string,
 *   privacy?: string,
 *   summary?: string,
 *   reason?: string,
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number,
 *   timeoutMs?: number
 * }} opts
 * @returns {Promise<{ statusCode: number, body: string, protocol: 'ndjson' | 'http', authorizationId?: string, payloadHash?: string }>}
 */
export async function writeApprovedMemoryToMemV2(candidate, opts) {
  const saveFields = buildMemV2SavePayload(candidate, opts);
  const rpcMethod = opts.rpcMethod || DEFAULT_ADMIN_RPC_METHOD;
  const payloadHash = computePayloadHash(saveFields);

  const timeoutMs = opts.timeoutMs ?? 5000;
  const useHttpEndpoint = Boolean(opts.endpointUrl && /^https?:\/\//i.test(opts.endpointUrl));
  const protocol = useHttpEndpoint
    ? "http"
    : opts.protocol === "http"
      ? "http"
      : "ndjson";

  if (protocol === "ndjson") {
    let capturedAuthorizationId = "";
    const seq = await sendNdjsonRpcSequenceOverUnixSocket({
      socketPath: opts.socketPath || DEFAULT_SOCKET_PATH,
      clientId: opts.clientId || DEFAULT_ADMIN_CLIENT_ID,
      token: opts.adminToken,
      timeoutMs,
      steps: [
        {
          method: "grant",
          params: {
            action: rpcMethod,
            method: rpcMethod,
            role: "admin",
            scope: "admin",
            payloadHash,
          },
        },
        {
          method: rpcMethod,
          params: (prevResults) => {
            const grantRes = prevResults[0];
            const authId = String(
              grantRes?.authorizationId ||
                grantRes?.authorization_id ||
                grantRes?.grantId ||
                grantRes?.id ||
                ""
            ).trim();
            if (!authId) {
              throw new Error(
                "xiangchu-mem grant step did not return an authorizationId"
              );
            }
            capturedAuthorizationId = authId;
            return {
              authorizationId: authId,
              ...saveFields,
            };
          },
        },
      ],
    });
    const saveStep = seq.steps[seq.steps.length - 1];
    return {
      statusCode: 200,
      body: JSON.stringify(saveStep.response),
      protocol: "ndjson",
      authorizationId: capturedAuthorizationId,
      payloadHash,
    };
  }

  const payload = JSON.stringify(saveFields);

  return new Promise((resolve, reject) => {
    /** @type {http.RequestOptions} */
    let reqOpts;

    if (useHttpEndpoint && opts.endpointUrl) {
      const parsed = new URL(opts.endpointUrl);
      reqOpts = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${opts.adminToken}`,
        },
        timeout: timeoutMs,
      };
    } else {
      reqOpts = {
        socketPath: opts.socketPath || DEFAULT_SOCKET_PATH,
        path: opts.writePath || DEFAULT_WRITE_PATH,
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Bearer ${opts.adminToken}`,
        },
        timeout: timeoutMs,
      };
    }

    const req = http.request(reqOpts, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (c) => chunks.push(Buffer.from(c)));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 200 && statusCode < 300) {
          resolve({ statusCode, body, protocol: "http" });
        } else {
          reject(
            new Error(`xiangchu-mem admin write failed (HTTP ${statusCode}): ${body.slice(0, 300)}`)
          );
        }
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error(`xiangchu-mem admin write timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

/**
 * 签批单条候选记忆：
 * - 若传入 exportJsonPath，则离线导出标准 JSON 并标记 status='approved'；
 * - 若显式传入 socketPath / endpointUrl / adminToken / adminTokenFile（或 XIANGCHU_MEM_BACKEND=socket），则走外部 socket/HTTP admin 写入；
 * - 默认直写本地内嵌 xiangchu-mem@0.4.0 SQLite（./data/memory.sqlite）并标记 status='approved'。
 * @param {SessionStore} store
 * @param {string} id
 * @param {{
 *   memoryDbPath?: string,
 *   socketPath?: string,
 *   endpointUrl?: string,
 *   protocol?: 'ndjson' | 'http',
 *   clientId?: string,
 *   rpcMethod?: string,
 *   writePath?: string,
 *   adminToken?: string,
 *   adminTokenFile?: string,
 *   exportJsonPath?: string,
 *   owner?: string,
 *   namespace?: string,
 *   persona?: string,
 *   kind?: string,
 *   tier?: string,
 *   source?: string,
 *   context?: string,
 *   importance?: number,
 *   confidence?: number,
 *   sensitivity?: string,
 *   privacy?: string,
 *   summary?: string,
 *   reason?: string,
 *   evidenceKind?: string,
 *   timePrecision?: string,
 *   evidenceRef?: string,
 *   supersedesId?: string | number,
 *   dryRun?: boolean
 * }} opts
 * @returns {Promise<{ ok: boolean, message: string, candidate?: import('../src/types.mjs').MemoryCandidateRecord, exportedRecord?: ReturnType<typeof buildMemV2ImportRecord>, dryRunPayload?: Record<string, unknown>, embeddedResult?: Record<string, unknown> }>}
 */
export async function approveCandidateById(store, id, opts = {}) {
  const candidate = store.getMemoryCandidate(id);
  if (!candidate) {
    return { ok: false, message: `Candidate not found: ${id}` };
  }
  if (candidate.status !== "pending") {
    return {
      ok: false,
      message: `Candidate ${id} is already "${candidate.status}"`,
      candidate,
    };
  }

  const saveFields = buildMemV2SavePayload(candidate, opts);
  const rpcMethod = opts.rpcMethod || DEFAULT_ADMIN_RPC_METHOD;
  const payloadHash = computePayloadHash(saveFields);
  const useSocketMode = Boolean(
    opts.socketPath ||
      opts.endpointUrl ||
      opts.adminToken ||
      opts.adminTokenFile ||
      (!opts.memoryDbPath && process.env.XIANGCHU_MEM_BACKEND === "socket")
  );

  if (opts.dryRun) {
    const preview = {
      backend: useSocketMode ? "socket" : "embedded",
      ...(useSocketMode
        ? {
            rpcMethod,
            grant: {
              action: rpcMethod,
              role: "admin",
              payloadHash,
            },
          }
        : {
            memoryDbPath:
              opts.memoryDbPath || process.env.XIANGCHU_MEM_DB_PATH || DEFAULT_MEMORY_DB_PATH,
          }),
      save: saveFields,
    };
    const missingEvidenceNotice = !saveFields.evidenceKind
      ? "\n[注意] 未传入 --evidence-kind（heard | inferred | derived）；正式写入 save 时将强制要求显式指定。"
      : "";
    const header = opts.exportJsonPath
      ? `[dry-run] Would export candidate ${id} to ${opts.exportJsonPath} and mark approved.${missingEvidenceNotice}`
      : useSocketMode
        ? `[dry-run] Would grant(${rpcMethod}, admin, ${payloadHash.slice(0, 12)}…) -> ${rpcMethod} candidate ${id} to xiangchu-mem socket and mark approved.${missingEvidenceNotice}`
        : `[dry-run] Would save candidate ${id} to embedded xiangchu-mem SQLite (${preview.memoryDbPath}) and mark approved.${missingEvidenceNotice}`;
    return {
      ok: true,
      message: `${header}\n${JSON.stringify(preview, null, 2)}`,
      candidate,
      dryRunPayload: preview,
    };
  }

  if (!saveFields.evidenceKind) {
    return {
      ok: false,
      message:
        `Refusing formal save for candidate ${id}: --evidence-kind is required (heard | inferred | derived).`,
      candidate,
    };
  }

  if (opts.exportJsonPath) {
    const approvedAt = Date.now();
    const record = buildMemV2ImportRecord(candidate, {
      ...opts,
      owner: opts.owner || DEFAULT_SCOPE.owner_id,
      namespace: opts.namespace || DEFAULT_SCOPE.namespace,
      persona: opts.persona || DEFAULT_SCOPE.persona,
      approvedAt,
    });
    appendApprovedJsonExport(opts.exportJsonPath, record);
    store.reviewMemoryCandidate(id, "approved", approvedAt);
    return {
      ok: true,
      message: `Approved and exported JSON to ${path.resolve(opts.exportJsonPath)}: ${id}`,
      candidate: store.getMemoryCandidate(id) || candidate,
      exportedRecord: record,
    };
  }

  if (!useSocketMode) {
    const embeddedResult = writeApprovedMemoryToEmbeddedMem(candidate, {
      ...opts,
      owner: opts.owner || DEFAULT_SCOPE.owner_id,
      namespace: opts.namespace || DEFAULT_SCOPE.namespace,
      persona: opts.persona || DEFAULT_SCOPE.persona,
    });
    store.reviewMemoryCandidate(id, "approved", Date.now());
    return {
      ok: true,
      message: `Approved and saved to embedded xiangchu-mem (${embeddedResult.dbPath}, memId=${embeddedResult.id}): ${id}`,
      candidate: store.getMemoryCandidate(id) || candidate,
      embeddedResult,
    };
  }

  const adminToken = resolveAdminToken({
    adminToken: opts.adminToken,
    adminTokenFile: opts.adminTokenFile,
  });

  await writeApprovedMemoryToMemV2(candidate, {
    ...opts,
    socketPath: opts.socketPath || process.env.XIANGCHU_MEM_SOCKET || DEFAULT_SOCKET_PATH,
    endpointUrl: opts.endpointUrl,
    protocol: opts.protocol,
    clientId: opts.clientId,
    rpcMethod,
    writePath: opts.writePath || DEFAULT_WRITE_PATH,
    adminToken,
    owner: opts.owner || DEFAULT_SCOPE.owner_id,
    namespace: opts.namespace || DEFAULT_SCOPE.namespace,
    persona: opts.persona || DEFAULT_SCOPE.persona,
  });

  store.reviewMemoryCandidate(id, "approved", Date.now());
  return {
    ok: true,
    message: `Approved and written to xiangchu-mem socket: ${id}`,
    candidate: store.getMemoryCandidate(id) || candidate,
  };
}

/**
 * 拒绝单条候选记忆：仅本地标记 status='rejected'
 * @param {SessionStore} store
 * @param {string} id
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {{ ok: boolean, message: string, candidate?: import('../src/types.mjs').MemoryCandidateRecord }}
 */
export function rejectCandidateById(store, id, opts = {}) {
  const candidate = store.getMemoryCandidate(id);
  if (!candidate) {
    return { ok: false, message: `Candidate not found: ${id}` };
  }
  if (candidate.status !== "pending") {
    return {
      ok: false,
      message: `Candidate ${id} is already "${candidate.status}"`,
      candidate,
    };
  }
  if (opts.dryRun) {
    return {
      ok: true,
      message: `[dry-run] Would mark candidate ${id} as rejected.`,
      candidate,
    };
  }
  store.reviewMemoryCandidate(id, "rejected", Date.now());
  return {
    ok: true,
    message: `Rejected candidate: ${id}`,
    candidate: store.getMemoryCandidate(id) || candidate,
  };
}

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = {
    list: false,
    interactive: false,
    dryRun: false,
    json: false,
    help: false,
    /** @type {string[]} */
    approveIds: [],
    /** @type {string[]} */
    rejectIds: [],
    dbPath: "",
    memoryDbPath: "",
    socketPath: "",
    endpointUrl: "",
    protocol: /** @type {'ndjson'|'http'|undefined} */ (undefined),
    clientId: "",
    rpcMethod: "",
    writePath: DEFAULT_WRITE_PATH,
    adminTokenFile: "",
    exportJsonPath: "",
    kind: "",
    tier: "",
    source: "",
    context: "",
    privacy: "",
    sensitivity: "",
    importance: /** @type {number | undefined} */ (undefined),
    confidence: /** @type {number | undefined} */ (undefined),
    summary: "",
    reason: "",
    evidenceKind: "",
    timePrecision: "",
    evidenceRef: "",
    supersedesId: "",
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--list" || token === "-l") {
      args.list = true;
    } else if (token === "--interactive" || token === "-i") {
      args.interactive = true;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--approve" && argv[i + 1]) {
      args.approveIds.push(argv[++i]);
    } else if (token === "--reject" && argv[i + 1]) {
      args.rejectIds.push(argv[++i]);
    } else if (token === "--db" && argv[i + 1]) {
      args.dbPath = argv[++i];
    } else if (token === "--memory-db" && argv[i + 1]) {
      args.memoryDbPath = argv[++i];
    } else if (token === "--socket" && argv[i + 1]) {
      args.socketPath = argv[++i];
    } else if (token === "--endpoint" && argv[i + 1]) {
      args.endpointUrl = argv[++i];
    } else if (token === "--protocol" && argv[i + 1]) {
      const p = argv[++i].trim().toLowerCase();
      args.protocol = p === "http" ? "http" : "ndjson";
    } else if (token === "--client-id" && argv[i + 1]) {
      args.clientId = argv[++i];
    } else if (token === "--rpc-method" && argv[i + 1]) {
      args.rpcMethod = argv[++i];
    } else if (token === "--write-path" && argv[i + 1]) {
      args.writePath = argv[++i];
    } else if (token === "--admin-token-file" && argv[i + 1]) {
      args.adminTokenFile = argv[++i];
    } else if (token === "--export-json" && argv[i + 1]) {
      args.exportJsonPath = argv[++i];
    } else if (token === "--kind" && argv[i + 1]) {
      args.kind = argv[++i];
    } else if (token === "--tier" && argv[i + 1]) {
      args.tier = argv[++i];
    } else if (token === "--source" && argv[i + 1]) {
      args.source = argv[++i];
    } else if (token === "--context" && argv[i + 1]) {
      args.context = argv[++i];
    } else if (token === "--privacy" && argv[i + 1]) {
      args.privacy = argv[++i];
    } else if (token === "--sensitivity" && argv[i + 1]) {
      args.sensitivity = argv[++i];
    } else if (token === "--importance" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) args.importance = n;
    } else if (token === "--confidence" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) args.confidence = n;
    } else if (token === "--summary" && argv[i + 1]) {
      args.summary = argv[++i];
    } else if (token === "--reason" && argv[i + 1]) {
      args.reason = argv[++i];
    } else if (token === "--evidence-kind" && argv[i + 1]) {
      args.evidenceKind = argv[++i];
    } else if (token === "--time-precision" && argv[i + 1]) {
      args.timePrecision = argv[++i];
    } else if (token === "--evidence-ref" && argv[i + 1]) {
      args.evidenceRef = argv[++i];
    } else if (token === "--supersedes-id" && argv[i + 1]) {
      args.supersedesId = argv[++i];
    }
  }

  return args;
}

const HELP_TEXT = `Usage: node tools/approve-memories.mjs [options]

离线审阅本地 agent.sqlite 中 status='pending' 的长期记忆候选条目（memory_candidates）。
运行时主宿主严格只读，仅通过本工具正式写入内嵌 xiangchu-mem SQLite（或通过 --socket 写入外部 daemon）。

Options:
  --list, -l                  列出所有待审候选（展示摘要、对话原话、理由与记录时间）
  --interactive, -i           逐条交互审阅（默认模式，当未指定 --list/--approve/--reject 时启用）
  --approve <id>              签批候选（默认直写内嵌 ./data/memory.sqlite；传 --socket 走外部 daemon；传 --export-json 离线导出）
  --export-json <path>        与 --approve 配合使用：签批并导出标准 JSON 文件供离线导入 xiangchu-mem
  --reject <id>               本地标记为 rejected 驳回归档（可多次指定）
  --json                      配合 --list 输出 JSON 数组
  --db <path>                 指定 agent.sqlite 路径（默认 ./data/agent.sqlite）
  --memory-db <path>          指定内嵌 xiangchu-mem SQLite 路径（默认 ./data/memory.sqlite 或 XIANGCHU_MEM_DB_PATH）
  --socket <path>             显式启用外部 xiangchu-mem Unix Socket 写入模式（留空则使用内嵌 SQLite）
  --protocol <ndjson|http>    外部 Unix Socket 通信协议（默认 ndjson；保留 http 兼容）
  --client-id <id>            NDJSON hello 握手 clientId（默认 xiangchu-admin）
  --rpc-method <method>       NDJSON 写入 RPC 方法名（默认 save，先 grant 再 save）
  --kind <kind>               覆盖写入 kind（默认自动映射 fact->event，preference 保持不变）
  --tier <tier>               写入层级（默认 archive）
  --source <source>           写入来源（默认 user_explicit）
  --context <context>         写入语境（默认 chat）
  --privacy <privacy>         隐私级别（默认 normal）
  --sensitivity <level>       敏感度（默认 normal）
  --importance <0..1>         重要度（默认 0.7）
  --confidence <0..1>         置信度（默认 0.9）
  --summary <text>            签批前可选更新过时摘要（绝不修改原始 source_quote）
  --reason <text>             签批前可选更新理由（绝不修改原始 source_quote）
  --evidence-kind <kind>      正式写入必传（xiangchu-mem@0.4.0）：证据类型（heard | inferred | derived），--dry-run 缺省时提示
  --time-precision <prec>     可选：时间精度（day | week | month | season | year | approx | unknown），未传时不注入
  --evidence-ref <ref>        可选：证据来源锚点，未传时不注入
  --supersedes-id <id>        可选：被替代旧记忆 ID，未传时不注入
  --endpoint <url>            可选 HTTP 调试端点（如 http://127.0.0.1:19999/memories）
  --write-path <path>         HTTP 模式写入路径（默认 /memories）
  --admin-token-file <path>   外部 socket 模式 admin token 文件路径（或设置 XIANGCHU_MEM_ADMIN_TOKEN）
  --dry-run                   演练模式，预览实际写入载荷（保留原话）但不写库
  --help, -h                  显示帮助信息`;

/**
 * CLI 主流程（支持注入 stdout 便于测试）
 * @param {string[]} argv
 * @param {{
 *   writeOut?: (line: string) => void,
 *   writeErr?: (line: string) => void,
 *   promptFn?: (question: string) => Promise<string>
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runApproveCli(argv, io = {}) {
  const writeOut = io.writeOut ?? ((line) => console.log(line));
  const writeErr = io.writeErr ?? ((line) => console.error(line));
  const args = parseCliArgs(argv);

  if (args.help) {
    writeOut(HELP_TEXT);
    return 0;
  }

  loadDotEnv(path.join(PROJECT_ROOT, ".env"));

  const dbPath = path.resolve(
    args.dbPath ||
      process.env.AGENT_DB_PATH ||
      path.join(PROJECT_ROOT, "data", "agent.sqlite")
  );
  const store = new SessionStore(dbPath);

  try {
    let exitCode = 0;

    if (args.list) {
      const pending = store.listMemoryCandidates({ status: "pending", limit: 200 });
      if (args.json) {
        writeOut(JSON.stringify(pending, null, 2));
      } else if (pending.length === 0) {
        writeOut("当前没有待审阅（pending）的记忆候选条目。");
      } else {
        writeOut(`共 ${pending.length} 条待审记忆候选：\n`);
        pending.forEach((item, idx) => {
          writeOut(formatCandidateForDisplay(item, idx));
          writeOut("");
        });
      }
    }

    for (const id of args.approveIds) {
      try {
        const res = await approveCandidateById(store, id, {
          memoryDbPath: args.memoryDbPath || undefined,
          socketPath: args.socketPath || undefined,
          endpointUrl: args.endpointUrl || undefined,
          protocol: args.protocol,
          clientId: args.clientId || undefined,
          rpcMethod: args.rpcMethod || undefined,
          writePath: args.writePath,
          adminTokenFile: args.adminTokenFile || undefined,
          exportJsonPath: args.exportJsonPath || undefined,
          kind: args.kind || undefined,
          tier: args.tier || undefined,
          source: args.source || undefined,
          context: args.context || undefined,
          privacy: args.privacy || undefined,
          sensitivity: args.sensitivity || undefined,
          importance: args.importance,
          confidence: args.confidence,
          summary: args.summary || undefined,
          reason: args.reason || undefined,
          evidenceKind: args.evidenceKind || undefined,
          timePrecision: args.timePrecision || undefined,
          evidenceRef: args.evidenceRef || undefined,
          supersedesId: args.supersedesId || undefined,
          dryRun: args.dryRun,
        });
        if (res.ok) {
          writeOut(res.message);
        } else {
          writeErr(res.message);
          exitCode = 1;
        }
      } catch (err) {
        writeErr(
          `Failed to approve ${id}: ${err instanceof Error ? err.message : String(err)}`
        );
        exitCode = 1;
      }
    }

    for (const id of args.rejectIds) {
      const res = rejectCandidateById(store, id, { dryRun: args.dryRun });
      if (res.ok) {
        writeOut(res.message);
      } else {
        writeErr(res.message);
        exitCode = 1;
      }
    }

    const hasExplicitAction =
      args.list || args.approveIds.length > 0 || args.rejectIds.length > 0;
    const runInteractive = args.interactive || !hasExplicitAction;

    if (runInteractive) {
      const pending = store.listMemoryCandidates({ status: "pending", limit: 200 });
      if (pending.length === 0) {
        writeOut("当前没有待审阅（pending）的记忆候选条目。");
        return exitCode;
      }

      const rl = io.promptFn
        ? null
        : readline.createInterface({ input, output });
      const ask = io.promptFn ?? ((q) => /** @type {readline.Interface} */ (rl).question(q));

      try {
        writeOut(`共 ${pending.length} 条待审记忆候选，进入逐条签批模式：\n`);
        for (let i = 0; i < pending.length; i++) {
          const item = pending[i];
          writeOut(formatCandidateForDisplay(item, i));
          const answer = (
            await ask("请选择操作 [a]签批写入 / [r]拒绝 / [s]跳过 / [q]退出: ")
          )
            .trim()
            .toLowerCase();

          if (answer === "a" || answer === "approve") {
            const res = await approveCandidateById(store, item.id, {
              memoryDbPath: args.memoryDbPath || undefined,
              socketPath: args.socketPath || undefined,
              endpointUrl: args.endpointUrl || undefined,
              protocol: args.protocol,
              clientId: args.clientId || undefined,
              rpcMethod: args.rpcMethod || undefined,
              writePath: args.writePath,
              adminTokenFile: args.adminTokenFile || undefined,
              exportJsonPath: args.exportJsonPath || undefined,
              kind: args.kind || undefined,
              tier: args.tier || undefined,
              source: args.source || undefined,
              context: args.context || undefined,
              privacy: args.privacy || undefined,
              sensitivity: args.sensitivity || undefined,
              importance: args.importance,
              confidence: args.confidence,
              summary: args.summary || undefined,
              reason: args.reason || undefined,
              evidenceKind: args.evidenceKind || undefined,
              timePrecision: args.timePrecision || undefined,
              evidenceRef: args.evidenceRef || undefined,
              supersedesId: args.supersedesId || undefined,
              dryRun: args.dryRun,
            });
            writeOut(res.message + "\n");
          } else if (answer === "r" || answer === "reject") {
            const res = rejectCandidateById(store, item.id, { dryRun: args.dryRun });
            writeOut(res.message + "\n");
          } else if (answer === "q" || answer === "quit") {
            writeOut("已退出审阅。");
            break;
          } else {
            writeOut("已跳过。\n");
          }
        }
      } finally {
        rl?.close();
      }
    }

    return exitCode;
  } finally {
    store.close();
  }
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

const isDirectRun = isExecutedAsMainModule(process.argv[1], import.meta.url);

if (isDirectRun) {
  runApproveCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error("[approve-memories] Fatal error:", err);
      process.exitCode = 1;
    });
}
