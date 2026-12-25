#!/usr/bin/env node
// @ts-check
/**
 * 旧「没说完的话.json」一次性幂等导入工具
 *
 * 用法：
 *   node tools/import-lingering-notes.mjs --file <path> [--db <sqlitePath>] [--dry-run] [--ttl-days <n>] [--json]
 *
 * 说明：
 * - 兼容数组（[...]）或对象包裹格式（{ items/notes/lingering_notes/lingeringNotes/data: [...] }）；
 * - 按正文标准化去重后幂等导入 lingering_notes 表，保留原时间（created_at）与提及次数（mentioned_count）；
 * - 旧「此刻（presence）」字段明确忽略不搬运。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { SessionStore } from "../src/core/session-store.mjs";
import { loadDotEnv } from "../src/core/config-loader.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 标准化文本用于内容去重
 * @param {string} s
 * @returns {string}
 */
function normalizeContentKey(s) {
  return String(s || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * 解析时间戳（支持毫秒数、Unix 秒数或日期/ISO 字符串）
 * @param {unknown} raw
 * @param {number} fallback
 * @returns {number}
 */
export function parseLegacyTimestamp(raw, fallback) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // 若为 10 位 Unix 秒级时间戳，自动转毫秒
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d{10,13}$/.test(trimmed)) {
      const num = Number(trimmed);
      return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  return fallback;
}

/**
 * 解析旧「没说完的话.json」原始数据结构（兼容数组与多种对象包裹格式，严禁搬运旧「此刻」）
 * @param {unknown} rawData
 * @param {number} [defaultNow]
 * @returns {Array<{
 *   content: string,
 *   createdAt: number,
 *   mentionedCount: number,
 *   lastMentionedAt: number,
 *   expiresAt?: number,
 *   status?: 'active'|'archived'|'resolved'
 * }>}
 */
export function parseLegacyLingeringNotes(rawData, defaultNow = Date.now()) {
  /** @type {unknown[]} */
  let list = [];
  if (Array.isArray(rawData)) {
    list = rawData;
  } else if (rawData && typeof rawData === "object") {
    const obj = /** @type {Record<string, unknown>} */ (rawData);
    const wrapped =
      obj.items ??
      obj.notes ??
      obj.lingering_notes ??
      obj.lingeringNotes ??
      obj.list ??
      obj.data ??
      obj["没说完的话"];
    if (Array.isArray(wrapped)) {
      list = wrapped;
    } else if (
      typeof obj.content === "string" ||
      typeof obj.text === "string" ||
      typeof obj.summary === "string"
    ) {
      list = [obj];
    }
  }

  /** @type {Array<{
   *   content: string,
   *   createdAt: number,
   *   mentionedCount: number,
   *   lastMentionedAt: number,
   *   expiresAt?: number,
   *   status?: 'active'|'archived'|'resolved'
   * }>} */
  const parsed = [];

  for (const entry of list) {
    if (typeof entry === "string") {
      const content = entry.trim();
      if (!content) continue;
      parsed.push({
        content,
        createdAt: defaultNow,
        mentionedCount: 0,
        lastMentionedAt: 0,
      });
      continue;
    }

    if (!entry || typeof entry !== "object") continue;
    const rec = /** @type {Record<string, unknown>} */ (entry);
    const content = String(
      rec.content ?? rec.text ?? rec.summary ?? rec.note ?? rec.message ?? rec["内容"] ?? ""
    ).trim();
    if (!content) continue;

    const createdAt = parseLegacyTimestamp(
      rec.created_at ??
        rec.createdAt ??
        rec.created ??
        rec.timestamp ??
        rec.time ??
        rec.date ??
        rec["时间"],
      defaultNow
    );
    const rawMentioned =
      rec.mentioned_count ??
      rec.mentionedCount ??
      rec.mentioned ??
      rec.mentions ??
      rec.count ??
      rec["提及次数"] ??
      0;
    const mentionedCount = Math.max(0, Math.trunc(Number(rawMentioned) || 0));

    const lastMentionedAt = parseLegacyTimestamp(
      rec.last_mentioned_at ?? rec.lastMentionedAt ?? rec.last_mentioned ?? rec["上次提及时间"],
      0
    );

    const rawExpires = rec.expires_at ?? rec.expiresAt;
    const expiresAt =
      rawExpires !== undefined && rawExpires !== null
        ? parseLegacyTimestamp(rawExpires, 0)
        : undefined;

    const rawStatus = String(rec.status || "").trim().toLowerCase();
    /** @type {'active'|'archived'|'resolved'|undefined} */
    const status =
      rawStatus === "resolved" || rawStatus === "done"
        ? "resolved"
        : rawStatus === "archived" ||
            rawStatus === "expired" ||
            rawStatus === "dropped" ||
            rawStatus === "cancelled" ||
            rawStatus === "canceled"
          ? "archived"
          : rawStatus === "active" || rawStatus === "open"
            ? "active"
            : undefined;

    parsed.push({
      content,
      createdAt,
      mentionedCount,
      lastMentionedAt,
      ...(expiresAt && expiresAt > 0 ? { expiresAt } : {}),
      ...(status ? { status } : {}),
    });
  }

  return parsed;
}

/**
 * 从旧 JSON 文件幂等导入惦记事项到 agent.sqlite 的 lingering_notes 表
 * @param {{
 *   filePath: string,
 *   dbPath: string,
 *   dryRun?: boolean,
 *   ttlDays?: number,
 *   now?: number
 * }} opts
 * @returns {{
 *   ok: true,
 *   dryRun: boolean,
 *   filePath: string,
 *   dbPath: string,
 *   totalParsed: number,
 *   imported: number,
 *   skippedDuplicate: number,
 *   items: Array<{ content: string, action: 'imported' | 'would_import' | 'duplicate', createdAt: number, mentionedCount: number }>
 * }}
 */
export function importLingeringNotesFromFile(opts) {
  const absFile = path.resolve(opts.filePath);
  const absDb = path.resolve(opts.dbPath);
  const dryRun = Boolean(opts.dryRun);
  const ttlDays = Math.max(1, Number(opts.ttlDays ?? 7) || 7);
  const now = opts.now ?? Date.now();

  if (!fs.existsSync(absFile)) {
    throw new Error(`Legacy lingering notes file not found: ${absFile}`);
  }

  const rawText = fs.readFileSync(absFile, "utf8").replace(/^\uFEFF/, "").trim();
  const rawJson = rawText ? JSON.parse(rawText) : [];
  const entries = parseLegacyLingeringNotes(rawJson, now);

  const store = new SessionStore(absDb);
  try {
    const existingSet = new Set(
      store.searchLingeringNotes("", 100_000).map((r) => normalizeContentKey(r.content))
    );
    const seenInBatch = new Set();

    let imported = 0;
    let skippedDuplicate = 0;
    /** @type {Array<{ content: string, action: 'imported' | 'would_import' | 'duplicate', createdAt: number, mentionedCount: number }>} */
    const items = [];

    for (const entry of entries) {
      const key = normalizeContentKey(entry.content);
      if (existingSet.has(key) || seenInBatch.has(key)) {
        skippedDuplicate += 1;
        items.push({
          content: entry.content,
          action: "duplicate",
          createdAt: entry.createdAt,
          mentionedCount: entry.mentionedCount,
        });
        continue;
      }

      seenInBatch.add(key);

      if (dryRun) {
        imported += 1;
        items.push({
          content: entry.content,
          action: "would_import",
          createdAt: entry.createdAt,
          mentionedCount: entry.mentionedCount,
        });
        continue;
      }

      // 迁移语义：保留原 created_at 作为历史时间；源文件没有 expires_at 时，
      // TTL 从本次导入时刻起算，避免旧记录（如 11 月创建）一导入就因过期被归档。
      const effectiveExpiresAt =
        entry.expiresAt && entry.expiresAt > 0 ? entry.expiresAt : now + ttlDays * 86_400_000;
      const res = store.importLingeringNote({
        content: entry.content,
        createdAt: entry.createdAt,
        mentionedCount: entry.mentionedCount,
        lastMentionedAt: entry.lastMentionedAt,
        expiresAt: effectiveExpiresAt,
        status: entry.status,
        ttlDays,
      });

      if (res.inserted) {
        imported += 1;
        existingSet.add(key);
        items.push({
          content: entry.content,
          action: "imported",
          createdAt: entry.createdAt,
          mentionedCount: entry.mentionedCount,
        });
      } else {
        skippedDuplicate += 1;
        items.push({
          content: entry.content,
          action: "duplicate",
          createdAt: entry.createdAt,
          mentionedCount: entry.mentionedCount,
        });
      }
    }

    return {
      ok: true,
      dryRun,
      filePath: absFile,
      dbPath: absDb,
      totalParsed: entries.length,
      imported,
      skippedDuplicate,
      items,
    };
  } finally {
    store.close();
  }
}

/**
 * 解析命令行参数
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const args = {
    filePath: "",
    dbPath: "",
    dryRun: false,
    json: false,
    ttlDays: 7,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--file" && argv[i + 1]) {
      args.filePath = argv[++i];
    } else if (tok === "--db" && argv[i + 1]) {
      args.dbPath = argv[++i];
    } else if (tok === "--dry-run") {
      args.dryRun = true;
    } else if (tok === "--json") {
      args.json = true;
    } else if (tok === "--ttl-days" && argv[i + 1]) {
      args.ttlDays = Math.max(1, Number(argv[++i]) || 7);
    } else if (tok === "--help" || tok === "-h") {
      args.help = true;
    }
  }
  return args;
}

const HELP_TEXT = `Usage: node tools/import-lingering-notes.mjs --file <path> [options]

将旧「没说完的话.json」按内容去重后幂等导入 agent.sqlite 的 lingering_notes 表（保留原时间与提及次数）。
注意：旧「此刻（presence）」不会搬运。

Options:
  --file <path>      旧没说完的话.json 路径（必填，如 ./workspace/lingering-notes.json）
  --db <sqlitePath>  目标 agent.sqlite 路径（默认 ./data/agent.sqlite）
  --ttl-days <n>     缺省有效期天数（仅原记录无 expires_at 时使用，默认 7）
  --dry-run          仅演练预览，不实际写入 SQLite
  --json             以 JSON 格式输出导入摘要
  -h, --help         显示帮助信息`;

/**
 * CLI 入口（支持注入 stdout/stderr 便于测试）
 * @param {string[]} argv
 * @param {{ writeOut?: (s: string) => void, writeErr?: (s: string) => void }} [io]
 * @returns {number}
 */
export function runImportCli(argv, io = {}) {
  const writeOut = io.writeOut ?? ((s) => console.log(s));
  const writeErr = io.writeErr ?? ((s) => console.error(s));
  const args = parseCliArgs(argv);

  if (args.help) {
    writeOut(HELP_TEXT);
    return 0;
  }

  if (!args.filePath) {
    writeErr("Missing required argument: --file <path>");
    writeOut(HELP_TEXT);
    return 1;
  }

  loadDotEnv(path.join(PROJECT_ROOT, ".env"));
  const dbPath = path.resolve(
    args.dbPath ||
      process.env.AGENT_DB_PATH ||
      path.join(PROJECT_ROOT, "data", "agent.sqlite")
  );

  try {
    const res = importLingeringNotesFromFile({
      filePath: args.filePath,
      dbPath,
      dryRun: args.dryRun,
      ttlDays: args.ttlDays,
    });
    if (args.json) {
      writeOut(JSON.stringify(res, null, 2));
    } else {
      const modeLabel = res.dryRun ? "[dry-run] " : "";
      writeOut(
        `${modeLabel}Lingering notes import finished: parsed=${res.totalParsed}, ${res.dryRun ? "would_import" : "imported"}=${res.imported}, duplicate_skipped=${res.skippedDuplicate}`
      );
    }
    return 0;
  } catch (err) {
    writeErr(
      `[import-lingering-notes] Failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return 1;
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
  process.exitCode = runImportCli(process.argv.slice(2));
}
