// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_OPEN_LOOP_TTL_DAYS,
  computeOpenLoopExpiresAt,
  computeOpenLoopSemanticExpiresAt,
} from "./clock.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * 当前代码支持的 SQLite Schema 版本号（写入 PRAGMA user_version）：
 * - v1: Phase 1 核心表（sessions / messages / processed_events / open_loops / verbal_habits / memory_candidates）
 * - v2: Phase 2 自唤醒状态机与碎片（wake_state / fragments）
 * - v3: Phase 3C 书库 / 真实此刻 / 惦记事项 / 里程碑 / 攒料盒 / FTS5 时光机
 * - v4: Phase 4 断电捞回负载（processed_events.payload_json）与强版本门禁
 * - v5: Phase 4 红队加固（processed_events.attempts 毒丸死信计数）
 * - v6: Phase 4 Round 2 加固（messages.event_id 按事件角色幂等防重复落库）
 * - v7: v0.2.0-Part1 唤醒诊断观测（wake_state.last_action / last_reason）
 * - v8: v0.2.17 口癖退热器扩展字段（verbal_habits.kind / source / replacement）
 */
export const SCHEMA_VERSION = 8;

/**
 * Schema 版本不兼容错误（旧代码拒绝打开高版本数据库，严禁半读半写损坏数据）
 */
export class SchemaVersionError extends Error {
  /**
   * @param {number} dbVersion
   * @param {number} codeVersion
   * @param {string} dbPath
   */
  constructor(dbVersion, codeVersion, dbPath) {
    super(
      `Refusing to open database "${dbPath}": SQLite user_version (${dbVersion}) is newer than supported SCHEMA_VERSION (${codeVersion}). Upgrade the application or restore the matching pre-upgrade SQLite backup.`
    );
    this.name = "SchemaVersionError";
    this.code = "SCHEMA_VERSION_MISMATCH";
    this.dbVersion = dbVersion;
    this.codeVersion = codeVersion;
    this.dbPath = dbPath;
  }
}

/**
 * 转义 SQLite 字符串字面量（供 VACUUM INTO 路径参数使用）
 * @param {string} value
 * @returns {string}
 */
function escapeSqliteStringLiteral(value) {
  return String(value).replace(/'/g, "''");
}

/**
 * 对任意 SQLite 文件执行 WAL 模式安全一致性快照（严格使用 VACUUM INTO，严禁直接文件拷贝）
 * @param {string} srcDbPath
 * @param {string} destPath
 * @param {{ readOnly?: boolean }} [opts]
 * @returns {{ destPath: string, sizeBytes: number, schemaVersion: number, createdAt: number }}
 */
export function createConsistentBackupFromFile(srcDbPath, destPath, opts = {}) {
  const absSrc = path.resolve(srcDbPath);
  if (!fs.existsSync(absSrc)) {
    throw new Error(`Source SQLite database not found: ${absSrc}`);
  }
  const readOnly = opts?.readOnly !== false;
  const db = new DatabaseSync(absSrc, readOnly ? { readOnly: true } : undefined);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return runVacuumIntoBackup(db, destPath);
  } finally {
    db.close();
  }
}

/**
 * 使用 SQLite VACUUM INTO 在已打开连接上生成原子一致性快照并做 quick_check 校验
 * @param {DatabaseSync} db
 * @param {string} destPath
 * @returns {{ destPath: string, sizeBytes: number, schemaVersion: number, createdAt: number }}
 */
function runVacuumIntoBackup(db, destPath) {
  const cleanDest = String(destPath || "").trim();
  if (!cleanDest || cleanDest === ":memory:") {
    throw new Error("Backup destination path must be a valid filesystem path");
  }
  const absDest = path.resolve(cleanDest);
  fs.mkdirSync(path.dirname(absDest), { recursive: true });

  const tmpDest = `${absDest}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    db.exec(`VACUUM INTO '${escapeSqliteStringLiteral(tmpDest)}'`);

    // 打开快照验证完整性与版本号，并确保文件句柄在 rename 前已关闭（兼容 Windows）
    const verifyDb = new DatabaseSync(tmpDest);
    let schemaVersion = 0;
    try {
      const checkRow = /** @type {Record<string, unknown> | undefined} */ (
        verifyDb.prepare("PRAGMA quick_check").get()
      );
      const checkVal = checkRow ? String(Object.values(checkRow)[0] || "") : "";
      if (checkVal.toLowerCase() !== "ok") {
        throw new Error(`SQLite backup quick_check failed: ${checkVal || "unknown"}`);
      }
      const verRow = /** @type {{ user_version?: number } | undefined} */ (
        verifyDb.prepare("PRAGMA user_version").get()
      );
      schemaVersion = Number(verRow?.user_version ?? 0);
    } finally {
      verifyDb.close();
    }

    fs.renameSync(tmpDest, absDest);
    const stat = fs.statSync(absDest);
    return {
      destPath: absDest,
      sizeBytes: stat.size,
      schemaVersion,
      createdAt: Date.now(),
    };
  } catch (err) {
    try {
      if (fs.existsSync(tmpDest)) {
        fs.rmSync(tmpDest, { force: true });
      }
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * 标准化去重键（避免同一件事在多次巡检中重复插入候选队列）
 * @param {string} kind
 * @param {string} rawText
 * @returns {string}
 */
export function normalizeDedupKey(kind, rawText) {
  const cleanKind = String(kind || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_");
  const cleanBody = String(rawText || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanKind || !cleanBody) {
    throw new Error("dedup_key requires non-empty kind and content");
  }
  return `${cleanKind}:${cleanBody}`;
}

/**
 * 简单文本标准化（用于 open_loops / verbal_habits 防重）
 * @param {string} text
 * @returns {string}
 */
function normalizePlain(text) {
  return String(text || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * 格式化本地日期键 YYYY-MM-DD（用于隔天冷却与里程碑匹配）
 * @param {number} nowMs
 * @returns {string}
 */
function formatLocalDateKey(nowMs) {
  const d = new Date(nowMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * 安全转义 SQLite FTS5 MATCH 短语字面量
 * @param {string} raw
 * @returns {string}
 */
function escapeFts5Phrase(raw) {
  const cleaned = String(raw || "")
    .replace(/\0/g, "")
    .replace(/"/g, '""')
    .trim();
  if (!cleaned) return "";
  return `"${cleaned}"`;
}

/**
 * 基于 Node 24 原生 node:sqlite 的宿主本地状态库
 */
export class SessionStore {
  /**
   * @param {string} dbPath - 文件路径或 ":memory:"
   */
  constructor(dbPath) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    /** @type {{ checkedAt: number, writable: boolean }} */
    this._pingWriteCache = { checkedAt: 0, writable: false };
    /** @type {Set<(ev: Record<string, any>) => void>} */
    this._changeListeners = new Set();
    try {
      this._initSchema();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close failure on aborted init
      }
      throw err;
    }
  }

  /**
   * 读取当前数据库 PRAGMA user_version
   * @returns {number}
   */
  _readUserVersion() {
    const row = /** @type {{ user_version?: number } | undefined} */ (
      this.db.prepare("PRAGMA user_version").get()
    );
    return Number(row?.user_version ?? 0);
  }

  /**
   * 订阅数据库关键变更事件（新消息、切窗、清空、唤醒与此刻状态更新），返回注销函数
   * @param {(ev: Record<string, any>) => void} listener
   * @returns {() => void}
   */
  onChange(listener) {
    if (typeof listener !== "function") return () => {};
    this._changeListeners.add(listener);
    return () => {
      this._changeListeners.delete(listener);
    };
  }

  /**
   * 派发轻量变更事件（单个监听器异常不影响落库主流程）
   * @param {Record<string, any>} ev
   */
  _emitChange(ev) {
    if (!this._changeListeners || this._changeListeners.size === 0) return;
    for (const listener of this._changeListeners) {
      try {
        listener(ev);
      } catch {
        // ignore listener errors
      }
    }
  }

  /**
   * 获取当前数据库 Schema 版本号
   * @returns {number}
   */
  getSchemaVersion() {
    return this._readUserVersion();
  }

  /**
   * SQLite 连通性与可写性状态探针（供 /healthz 与 /api/health 调用）
   * 为降低高频健康探针对 SQLite 写锁的争抢，对写锁探针结果提供短周期缓存（默认 2000ms），
   * 并在探测写锁时临时缩短 busy_timeout 避免阻塞事件循环。
   * @param {{ writeProbeCacheMs?: number, forceWriteProbe?: boolean, nowMs?: number }} [opts]
   * @returns {{ ok: boolean, writable: boolean, schemaVersion: number, journalMode: string, cachedWriteProbe?: boolean, error?: string }}
   */
  ping(opts = {}) {
    try {
      const row = /** @type {{ ok?: number } | undefined} */ (
        this.db.prepare("SELECT 1 AS ok").get()
      );
      const jmRow = /** @type {{ journal_mode?: string } | undefined} */ (
        this.db.prepare("PRAGMA journal_mode").get()
      );
      const schemaVersion = this._readUserVersion();
      const now = opts.nowMs ?? Date.now();
      const cacheMs =
        typeof opts.writeProbeCacheMs === "number" && opts.writeProbeCacheMs >= 0
          ? opts.writeProbeCacheMs
          : 2000;
      const canUseCache =
        !opts.forceWriteProbe &&
        cacheMs > 0 &&
        this._pingWriteCache.writable &&
        this._pingWriteCache.checkedAt > 0 &&
        now - this._pingWriteCache.checkedAt < cacheMs;

      if (canUseCache) {
        return {
          ok: Number(row?.ok) === 1,
          writable: true,
          schemaVersion,
          journalMode: String(jmRow?.journal_mode || "unknown"),
          cachedWriteProbe: true,
        };
      }

      let writable = false;
      try {
        this.db.exec("PRAGMA busy_timeout = 200;");
        this.db.exec("BEGIN IMMEDIATE");
        this.db.exec("ROLLBACK");
        writable = true;
        this._pingWriteCache = { checkedAt: now, writable: true };
      } catch (writeErr) {
        this._pingWriteCache = { checkedAt: now, writable: false };
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw writeErr;
      } finally {
        try {
          this.db.exec("PRAGMA busy_timeout = 5000;");
        } catch {
          // ignore restore failure
        }
      }
      return {
        ok: Number(row?.ok) === 1 && writable,
        writable,
        schemaVersion,
        journalMode: String(jmRow?.journal_mode || "unknown"),
        cachedWriteProbe: false,
      };
    } catch (err) {
      return {
        ok: false,
        writable: false,
        schemaVersion: 0,
        journalMode: "unknown",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * WAL 模式一致性快照导出（严格使用 SQLite VACUUM INTO，严禁直接文件拷贝）
   * @param {string} destPath
   * @returns {{ destPath: string, sizeBytes: number, schemaVersion: number, createdAt: number }}
   */
  createConsistentBackup(destPath) {
    return runVacuumIntoBackup(this.db, destPath);
  }

  _initSchema() {
    this.db.exec("PRAGMA busy_timeout = 5000;");

    // 升级铁律 1：Schema 版本强门禁 —— 启动打开前先读取 PRAGMA user_version，
    // 若数据库版本高于当前代码支持的版本，立刻抛错拒绝启动，严禁半读半写损坏数据。
    const currentDbVersion = this._readUserVersion();
    if (currentDbVersion > SCHEMA_VERSION) {
      throw new SchemaVersionError(currentDbVersion, SCHEMA_VERSION, this.dbPath);
    }

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        turn_count INTEGER NOT NULL DEFAULT 0,
        last_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        last_message_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_user_status
        ON sessions (user_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        event_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_messages_session_id
        ON messages (session_id, id ASC);

      CREATE TABLE IF NOT EXISTS processed_events (
        event_id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'processing',
        attempts INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        payload_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_processed_events_status_updated
        ON processed_events (status, updated_at);

      CREATE TABLE IF NOT EXISTS open_loops (
        id TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        close_reason TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_open_loops_status_expires
        ON open_loops (status, expires_at);

      CREATE TABLE IF NOT EXISTS verbal_habits (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'agreement',
        source TEXT NOT NULL DEFAULT 'extractor',
        replacement TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_verbal_habits_expires
        ON verbal_habits (expires_at);

      CREATE TABLE IF NOT EXISTS memory_candidates (
        id TEXT PRIMARY KEY,
        dedup_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        source_quote TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        reviewed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_memory_candidates_status_created
        ON memory_candidates (status, created_at ASC);

      CREATE TABLE IF NOT EXISTS fragments (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_fragments_expires
        ON fragments (expires_at);

      CREATE TABLE IF NOT EXISTS wake_state (
        user_id TEXT PRIMARY KEY,
        activity TEXT NOT NULL DEFAULT '',
        last_wake_at INTEGER NOT NULL DEFAULT 0,
        next_wake_at INTEGER NOT NULL DEFAULT 0,
        last_msg_at INTEGER NOT NULL DEFAULT 0,
        sleep_lock_until INTEGER NOT NULL DEFAULT 0,
        watchdog_missed_count INTEGER NOT NULL DEFAULT 0,
        watchdog_last_alert_at INTEGER NOT NULL DEFAULT 0,
        proactive_date TEXT NOT NULL DEFAULT '',
        proactive_count_today INTEGER NOT NULL DEFAULT 0,
        last_proactive_unread INTEGER NOT NULL DEFAULT 0,
        last_action TEXT NOT NULL DEFAULT '',
        last_reason TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS presence_state (
        user_id TEXT PRIMARY KEY,
        activity TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'system',
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS lingering_notes (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        mentioned_count INTEGER NOT NULL DEFAULT 0,
        last_mentioned_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_lingering_notes_status_expires
        ON lingering_notes (status, expires_at);

      CREATE TABLE IF NOT EXISTS milestones (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        month INTEGER NOT NULL,
        day INTEGER NOT NULL,
        year INTEGER,
        recurring INTEGER NOT NULL DEFAULT 1,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_milestones_month_day
        ON milestones (month, day);

      CREATE TABLE IF NOT EXISTS books (
        id TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        author TEXT NOT NULL DEFAULT '',
        format TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'upload',
        file_path TEXT NOT NULL,
        file_size INTEGER NOT NULL DEFAULT 0,
        chapter_count INTEGER NOT NULL DEFAULT 0,
        paragraph_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS book_chapters (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id TEXT NOT NULL,
        chapter_index INTEGER NOT NULL,
        title TEXT NOT NULL,
        paragraph_count INTEGER NOT NULL DEFAULT 0,
        UNIQUE(book_id, chapter_index)
      );

      CREATE INDEX IF NOT EXISTS idx_book_chapters_lookup
        ON book_chapters (book_id, chapter_index);

      CREATE TABLE IF NOT EXISTS book_paragraphs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        book_id TEXT NOT NULL,
        chapter_index INTEGER NOT NULL,
        paragraph_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        UNIQUE(book_id, chapter_index, paragraph_index)
      );

      CREATE INDEX IF NOT EXISTS idx_book_paragraphs_lookup
        ON book_paragraphs (book_id, chapter_index, paragraph_index);

      CREATE TABLE IF NOT EXISTS book_bookmarks (
        book_id TEXT PRIMARY KEY,
        chapter_index INTEGER NOT NULL DEFAULT 0,
        paragraph_index INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS material_stash (
        id TEXT PRIMARY KEY,
        week_key TEXT NOT NULL UNIQUE,
        keywords_json TEXT NOT NULL DEFAULT '[]',
        raw_fragments_json TEXT NOT NULL DEFAULT '[]',
        note_file_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
    `);
    if (currentDbVersion < SCHEMA_VERSION) {
      this._migrateSchema();
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_event_role
        ON messages (event_id, role)
        WHERE event_id IS NOT NULL;
    `);
  }

  _migrateSchema() {
    const wakeCols = new Set(
      /** @type {Array<{ name: string }>} */ (
        this.db.prepare("PRAGMA table_info(wake_state)").all()
      ).map((r) => String(r.name))
    );
    const additions = [
      ["last_wake_at", "INTEGER NOT NULL DEFAULT 0"],
      ["sleep_lock_until", "INTEGER NOT NULL DEFAULT 0"],
      ["watchdog_missed_count", "INTEGER NOT NULL DEFAULT 0"],
      ["watchdog_last_alert_at", "INTEGER NOT NULL DEFAULT 0"],
      ["last_action", "TEXT NOT NULL DEFAULT ''"],
      ["last_reason", "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [col, def] of additions) {
      if (!wakeCols.has(col)) {
        this.db.exec(`ALTER TABLE wake_state ADD COLUMN ${col} ${def}`);
      }
    }

    const peCols = new Set(
      /** @type {Array<{ name: string }>} */ (
        this.db.prepare("PRAGMA table_info(processed_events)").all()
      ).map((r) => String(r.name))
    );
    if (!peCols.has("payload_json")) {
      this.db.exec("ALTER TABLE processed_events ADD COLUMN payload_json TEXT");
    }
    if (!peCols.has("attempts")) {
      this.db.exec("ALTER TABLE processed_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
    }

    const msgCols = new Set(
      /** @type {Array<{ name: string }>} */ (
        this.db.prepare("PRAGMA table_info(messages)").all()
      ).map((r) => String(r.name))
    );
    if (!msgCols.has("event_id")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN event_id TEXT");
    }

    const vhCols = new Set(
      /** @type {Array<{ name: string }>} */ (
        this.db.prepare("PRAGMA table_info(verbal_habits)").all()
      ).map((r) => String(r.name))
    );
    if (!vhCols.has("kind")) {
      this.db.exec("ALTER TABLE verbal_habits ADD COLUMN kind TEXT NOT NULL DEFAULT 'agreement'");
    }
    if (!vhCols.has("source")) {
      this.db.exec("ALTER TABLE verbal_habits ADD COLUMN source TEXT NOT NULL DEFAULT 'extractor'");
    }
    if (!vhCols.has("replacement")) {
      this.db.exec("ALTER TABLE verbal_habits ADD COLUMN replacement TEXT NOT NULL DEFAULT ''");
    }

    // 若旧库已有 messages 但尚未同步至 messages_fts，执行一次重建补齐索引
    const msgCountRow = /** @type {{ c: number } | undefined} */ (
      this.db.prepare("SELECT COUNT(*) AS c FROM messages").get()
    );
    if (msgCountRow && Number(msgCountRow.c) > 0) {
      const ftsCountRow = /** @type {{ c: number } | undefined} */ (
        this.db.prepare("SELECT COUNT(*) AS c FROM messages_fts").get()
      );
      if (!ftsCountRow || Number(ftsCountRow.c) === 0) {
        this.db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
      }
    }
  }

  close() {
    this.db.close();
  }

  // ==================== Sessions & Messages ====================

  /**
   * 获取当前未封存（active 或 pending_seal）会话
   * @param {string} userId
   * @returns {import('../types.mjs').SessionRecord | null}
   */
  getCurrentSession(userId) {
    const stmt = this.db.prepare(`
      SELECT session_id, user_id, status, turn_count, last_prompt_tokens, last_message_at, created_at
      FROM sessions
      WHERE user_id = ? AND status IN ('active', 'pending_seal')
      ORDER BY created_at DESC
      LIMIT 1
    `);
    const row = stmt.get(userId);
    return row ? /** @type {import('../types.mjs').SessionRecord} */ (row) : null;
  }

  /**
   * @param {string} sessionId
   * @returns {import('../types.mjs').SessionRecord | null}
   */
  getSessionById(sessionId) {
    const stmt = this.db.prepare(`
      SELECT session_id, user_id, status, turn_count, last_prompt_tokens, last_message_at, created_at
      FROM sessions
      WHERE session_id = ?
    `);
    const row = stmt.get(sessionId);
    return row ? /** @type {import('../types.mjs').SessionRecord} */ (row) : null;
  }

  /**
   * 创建新会话，可选原子写入继承的尾窗历史
   * @param {string} userId
   * @param {number} [now]
   * @param {Array<{ role: 'user'|'assistant', content: string, created_at?: number }>} [seedMessages]
   * @returns {import('../types.mjs').SessionRecord}
   */
  createSession(userId, now = Date.now(), seedMessages = []) {
    const sessionId = `sess_${crypto.randomUUID()}`;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`
          INSERT INTO sessions (session_id, user_id, status, turn_count, last_prompt_tokens, last_message_at, created_at)
          VALUES (?, ?, 'active', 0, 0, ?, ?)
        `)
        .run(sessionId, userId, now, now);

      if (seedMessages.length > 0) {
        const insertMsg = this.db.prepare(`
          INSERT INTO messages (session_id, role, content, created_at)
          VALUES (?, ?, ?, ?)
        `);
        for (const msg of seedMessages) {
          insertMsg.run(sessionId, msg.role, msg.content, msg.created_at ?? now);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return /** @type {import('../types.mjs').SessionRecord} */ (
      this.getSessionById(sessionId)
    );
  }

  /**
   * 原子切窗：封存旧会话并建立新会话，原样继承最近 N 轮干净原文尾窗
   * @param {string} oldSessionId
   * @param {string} userId
   * @param {number} tailTurnsKeep
   * @param {number} [now]
   * @returns {{ oldSessionId: string, newSession: import('../types.mjs').SessionRecord, inheritedMessages: import('../types.mjs').MessageRecord[] }}
   */
  atomicRollover(oldSessionId, userId, tailTurnsKeep = 8, now = Date.now()) {
    const tail = this.getTailTurnMessages(oldSessionId, tailTurnsKeep);
    const newSessionId = `sess_${crypto.randomUUID()}`;

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`UPDATE sessions SET status = 'sealed' WHERE session_id = ?`)
        .run(oldSessionId);

      this.db
        .prepare(`
          INSERT INTO sessions (session_id, user_id, status, turn_count, last_prompt_tokens, last_message_at, created_at)
          VALUES (?, ?, 'active', 0, 0, ?, ?)
        `)
        .run(newSessionId, userId, now, now);

      const insertMsg = this.db.prepare(`
        INSERT INTO messages (session_id, role, content, created_at)
        VALUES (?, ?, ?, ?)
      `);
      for (const msg of tail) {
        insertMsg.run(newSessionId, msg.role, msg.content, msg.created_at);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const newSession = /** @type {import('../types.mjs').SessionRecord} */ (
      this.getSessionById(newSessionId)
    );
    this._emitChange({
      type: "session_rollover",
      userId,
      oldSessionId,
      sessionId: newSessionId,
      session: newSession,
      inheritedCount: tail.length,
    });
    return {
      oldSessionId,
      newSession,
      inheritedMessages: tail,
    };
  }

  /**
   * 写入一条干净正文消息（调用方必须先剥离 <think>）。
   * 若传入 opts.eventId，则按 (event_id, role) 幂等写入：已存在同事件同角色消息时直接返回原行 ID，绝不重复落库。
   * @param {string} sessionId
   * @param {'user'|'assistant'} role
   * @param {string} content
   * @param {number} [now]
   * @param {{ eventId?: string | null }} [opts]
   * @returns {number}
   */
  appendMessage(sessionId, role, content, now = Date.now(), opts = {}) {
    const cleanEventId =
      opts && typeof opts.eventId === "string" && opts.eventId.trim()
        ? opts.eventId.trim()
        : null;

    if (cleanEventId) {
      const existing = /** @type {{ id: number } | undefined} */ (
        this.db
          .prepare(`SELECT id FROM messages WHERE event_id = ? AND role = ? LIMIT 1`)
          .get(cleanEventId, role)
      );
      if (existing) {
        return Number(existing.id);
      }

      const res = this.db
        .prepare(`
          INSERT OR IGNORE INTO messages (session_id, role, content, created_at, event_id)
          VALUES (?, ?, ?, ?, ?)
        `)
        .run(sessionId, role, content, now, cleanEventId);

      if (Number(res.changes) === 0) {
        const after = /** @type {{ id: number } | undefined} */ (
          this.db
            .prepare(`SELECT id FROM messages WHERE event_id = ? AND role = ? LIMIT 1`)
            .get(cleanEventId, role)
        );
        return after ? Number(after.id) : 0;
      }

      this.db
        .prepare(`UPDATE sessions SET last_message_at = ? WHERE session_id = ?`)
        .run(now, sessionId);
      const insertedId = Number(res.lastInsertRowid);
      this._emitChange({
        type: "message",
        sessionId,
        message: {
          id: insertedId,
          session_id: sessionId,
          role,
          content,
          created_at: now,
          event_id: cleanEventId,
        },
      });
      return insertedId;
    }

    const res = this.db
      .prepare(`
        INSERT INTO messages (session_id, role, content, created_at, event_id)
        VALUES (?, ?, ?, ?, NULL)
      `)
      .run(sessionId, role, content, now);
    this.db
      .prepare(`UPDATE sessions SET last_message_at = ? WHERE session_id = ?`)
      .run(now, sessionId);
    const insertedId = Number(res.lastInsertRowid);
    this._emitChange({
      type: "message",
      sessionId,
      message: {
        id: insertedId,
        session_id: sessionId,
        role,
        content,
        created_at: now,
        event_id: null,
      },
    });
    return insertedId;
  }

  /**
   * 检查指定 event_id + role 的消息是否已落库
   * @param {string} eventId
   * @param {'user'|'assistant'} role
   * @returns {boolean}
   */
  hasMessageForEvent(eventId, role) {
    const clean = String(eventId || "").trim();
    if (!clean) return false;
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM messages WHERE event_id = ? AND role = ? LIMIT 1`)
      .get(clean, role);
    return Boolean(row);
  }

  /**
   * 按 event_id 删除关联消息（供 [SILENT] 静默回合零痕迹清理）
   * @param {string} eventId
   * @returns {number}
   */
  deleteMessagesByEventId(eventId) {
    const clean = String(eventId || "").trim();
    if (!clean) return 0;
    const res = this.db
      .prepare(`DELETE FROM messages WHERE event_id = ?`)
      .run(clean);
    return Number(res.changes || 0);
  }

  /**
   * 使用真实 API usage.prompt_tokens 更新会话指标并递增轮次
   * @param {string} sessionId
   * @param {{ promptTokens?: number | null, incrementTurn?: boolean, now?: number }} metrics
   * @returns {import('../types.mjs').SessionRecord | null}
   */
  updateSessionMetrics(sessionId, metrics) {
    const now = metrics.now ?? Date.now();
    const inc = metrics.incrementTurn === false ? 0 : 1;
    const hasPromptTokens =
      typeof metrics.promptTokens === "number" &&
      Number.isFinite(metrics.promptTokens) &&
      metrics.promptTokens >= 0;

    if (hasPromptTokens) {
      this.db
        .prepare(`
          UPDATE sessions
          SET turn_count = turn_count + ?,
              last_prompt_tokens = ?,
              last_message_at = ?
          WHERE session_id = ?
        `)
        .run(inc, Math.trunc(/** @type {number} */ (metrics.promptTokens)), now, sessionId);
    } else {
      this.db
        .prepare(`
          UPDATE sessions
          SET turn_count = turn_count + ?,
              last_message_at = ?
          WHERE session_id = ?
        `)
        .run(inc, now, sessionId);
    }

    return this.getSessionById(sessionId);
  }

  /**
   * @param {string} sessionId
   * @param {'active'|'pending_seal'|'sealed'} status
   */
  setSessionStatus(sessionId, status) {
    this.db
      .prepare(`UPDATE sessions SET status = ? WHERE session_id = ?`)
      .run(status, sessionId);
  }

  /**
   * @param {string} sessionId
   * @returns {import('../types.mjs').MessageRecord[]}
   */
  getSessionMessages(sessionId) {
    const rows = this.db
      .prepare(`
        SELECT id, session_id, role, content, created_at, event_id
        FROM messages
        WHERE session_id = ?
        ORDER BY id ASC
      `)
      .all(sessionId);
    return /** @type {import('../types.mjs').MessageRecord[]} */ (rows);
  }

  /**
   * 清空指定会话的历史消息（保留 session_id 不变，重置轮次与 token 计数）
   * @param {string} sessionId
   * @param {number} [now]
   * @returns {{ deletedCount: number, session: import('../types.mjs').SessionRecord | null }}
   */
  clearSessionMessages(sessionId, now = Date.now()) {
    const existing = this.getSessionById(sessionId);
    if (!existing) {
      return { deletedCount: 0, session: null };
    }

    let deletedCount = 0;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = this.db
        .prepare(`DELETE FROM messages WHERE session_id = ?`)
        .run(sessionId);
      deletedCount = Number(res.changes);

      this.db
        .prepare(`
          UPDATE sessions
          SET turn_count = 0,
              last_prompt_tokens = 0,
              last_message_at = ?,
              status = 'active'
          WHERE session_id = ?
        `)
        .run(now, sessionId);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const updated = this.getSessionById(sessionId);
    this._emitChange({
      type: "session_clear",
      sessionId,
      deletedCount,
      session: updated,
    });
    return {
      deletedCount,
      session: updated,
    };
  }

  /**
   * 提取最近 N 轮（以 user 发言计轮）干净原文尾窗
   * @param {string} sessionId
   * @param {number} [tailTurns]
   * @returns {import('../types.mjs').MessageRecord[]}
   */
  getTailTurnMessages(sessionId, tailTurns = 8) {
    if (tailTurns <= 0) return [];
    const all = this.getSessionMessages(sessionId);
    if (all.length === 0) return [];

    let userTurnsSeen = 0;
    let startIndex = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].role === "user") {
        userTurnsSeen += 1;
        if (userTurnsSeen === tailTurns) {
          startIndex = i;
          break;
        }
      }
    }
    return all.slice(startIndex);
  }

  // ==================== Idempotent Events (processed_events) ====================

  /**
   * 入站事件幂等抢占状态机（防重推 + 防中途崩溃丢消息 + 断电捞回负载落库 + 毒丸死信上限）
   * @param {string} eventId
   * @param {string} channel
   * @param {number} [now]
   * @param {number} [processingTimeoutMs]
   * @param {Record<string, unknown> | null} [payload]
   * @param {{ maxAttempts?: number }} [opts]
   * @returns {{ action: 'claimed' | 'ignore_done' | 'ignore_processing' | 'ignore_dead' | 'marked_dead', recovered: boolean, attempts: number }}
   */
  claimEvent(
    eventId,
    channel,
    now = Date.now(),
    processingTimeoutMs = 60_000,
    payload = null,
    opts = {}
  ) {
    const payloadJson = payload ? JSON.stringify(payload) : null;
    const maxAttempts =
      typeof opts.maxAttempts === "number" && Number.isFinite(opts.maxAttempts)
        ? Math.max(0, Math.floor(opts.maxAttempts))
        : 3;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = /** @type {import('../types.mjs').ProcessedEventRecord | undefined} */ (
        this.db
          .prepare(`
            SELECT event_id, channel, status, attempts, received_at, updated_at, payload_json
            FROM processed_events
            WHERE event_id = ?
          `)
          .get(eventId)
      );

      if (existing) {
        const currentAttempts = Number(existing.attempts ?? 0);
        if (existing.status === "done") {
          this.db.exec("COMMIT");
          return { action: "ignore_done", recovered: false, attempts: currentAttempts };
        }
        if (existing.status === "dead") {
          this.db.exec("COMMIT");
          return { action: "ignore_dead", recovered: false, attempts: currentAttempts };
        }
        if (
          existing.status === "processing" &&
          processingTimeoutMs > 0 &&
          now - existing.updated_at < processingTimeoutMs
        ) {
          this.db.exec("COMMIT");
          return { action: "ignore_processing", recovered: false, attempts: currentAttempts };
        }
        const nextAttempts = currentAttempts + 1;
        if (maxAttempts > 0 && nextAttempts > maxAttempts) {
          this.db
            .prepare(`
              UPDATE processed_events
              SET status = 'dead',
                  attempts = ?,
                  updated_at = ?
              WHERE event_id = ?
            `)
            .run(nextAttempts, now, eventId);
          this.db.exec("COMMIT");
          return { action: "marked_dead", recovered: false, attempts: nextAttempts };
        }
        this.db
          .prepare(`
            UPDATE processed_events
            SET status = 'processing',
                attempts = ?,
                updated_at = ?,
                payload_json = COALESCE(?, payload_json)
            WHERE event_id = ?
          `)
          .run(nextAttempts, now, payloadJson, eventId);
        this.db.exec("COMMIT");
        return { action: "claimed", recovered: true, attempts: nextAttempts };
      }

      this.db
        .prepare(`
          INSERT INTO processed_events (event_id, channel, status, attempts, received_at, updated_at, payload_json)
          VALUES (?, ?, 'processing', 1, ?, ?, ?)
        `)
        .run(eventId, channel, now, now, payloadJson);
      this.db.exec("COMMIT");
      return { action: "claimed", recovered: false, attempts: 1 };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /**
   * 续约正在处理中的事件租约（防止长回合推理超过 60s 被重投误判为超时恢复）
   * @param {string} eventId
   * @param {number} [now]
   * @returns {boolean}
   */
  renewEventLease(eventId, now = Date.now()) {
    const res = this.db
      .prepare(`
        UPDATE processed_events
        SET updated_at = ?
        WHERE event_id = ? AND status = 'processing'
      `)
      .run(now, eventId);
    return Number(res.changes || 0) > 0;
  }

  /**
   * 将超出重试上限的毒丸事件标记为死信（dead），不再重放且不阻塞队列
   * @param {string} eventId
   * @param {number} [now]
   */
  markEventDead(eventId, now = Date.now()) {
    this.db
      .prepare(`
        UPDATE processed_events
        SET status = 'dead', updated_at = ?
        WHERE event_id = ? AND status != 'done'
      `)
      .run(now, eventId);
  }

  /**
   * 标记事件已成功发送完成
   * @param {string} eventId
   * @param {number} [now]
   */
  markEventDone(eventId, now = Date.now()) {
    this.db
      .prepare(`
        UPDATE processed_events
        SET status = 'done', updated_at = ?, payload_json = NULL
        WHERE event_id = ?
      `)
      .run(now, eventId);
  }

  /**
   * @param {string} eventId
   * @returns {import('../types.mjs').ProcessedEventRecord | null}
   */
  getProcessedEvent(eventId) {
    const row = this.db
      .prepare(`
        SELECT event_id, channel, status, attempts, received_at, updated_at, payload_json
        FROM processed_events
        WHERE event_id = ?
      `)
      .get(eventId);
    return row ? /** @type {import('../types.mjs').ProcessedEventRecord} */ (row) : null;
  }

  /**
   * 列出所有仍处于 processing 状态的未完成事件（排除 dead / done，供进程重启/断电捞回）
   * @param {{ limit?: number, maxAgeMs?: number, now?: number }} [opts]
   * @returns {Array<import('../types.mjs').ProcessedEventRecord & { payload: import('../types.mjs').InboundEvent | null }>}
   */
  listProcessingEvents(opts = {}) {
    const limit = opts.limit ?? 50;
    const now = opts.now ?? Date.now();
    const minReceivedAt =
      typeof opts.maxAgeMs === "number" && opts.maxAgeMs > 0 ? now - opts.maxAgeMs : 0;

    const rows = /** @type {import('../types.mjs').ProcessedEventRecord[]} */ (
      this.db
        .prepare(`
          SELECT event_id, channel, status, attempts, received_at, updated_at, payload_json
          FROM processed_events
          WHERE status = 'processing' AND received_at >= ?
          ORDER BY received_at ASC
          LIMIT ?
        `)
        .all(minReceivedAt, limit)
    );

    return rows.map((row) => {
      /** @type {import('../types.mjs').InboundEvent | null} */
      let payload = null;
      if (row.payload_json) {
        try {
          const parsed = JSON.parse(row.payload_json);
          if (parsed && typeof parsed === "object" && typeof parsed.eventId === "string") {
            payload = /** @type {import('../types.mjs').InboundEvent} */ (parsed);
          }
        } catch {
          payload = null;
        }
      }
      return {
        ...row,
        payload,
      };
    });
  }

  /**
   * 清理超过 TTL（默认 24 小时）的 done 事件记录
   * @param {number} [now]
   * @param {number} [ttlHours]
   * @returns {number}
   */
  cleanupDoneEvents(now = Date.now(), ttlHours = 24) {
    const cutoff = now - ttlHours * HOUR_MS;
    const res = this.db
      .prepare(`
        DELETE FROM processed_events
        WHERE status = 'done' AND updated_at <= ?
      `)
      .run(cutoff);
    return Number(res.changes);
  }

  // ==================== Open Loops ====================

  /**
   * 新增明确约定的待办（带轻量文本去重，默认 5 天 TTL + 本地时区相对时间语义截止）
   * @param {string} summary
   * @param {number} [now]
   * @param {number} [ttlDays]
   * @returns {{ inserted: boolean, record: import('../types.mjs').OpenLoopRecord }}
   */
  addOpenLoop(summary, now = Date.now(), ttlDays = DEFAULT_OPEN_LOOP_TTL_DAYS) {
    const clean = String(summary || "").trim();
    if (!clean) {
      throw new Error("open_loop summary cannot be empty");
    }
    this.expireOpenLoops(now);
    const active = this.listActiveOpenLoops(now, 100);
    const norm = normalizePlain(clean);
    const dup = active.find((item) => normalizePlain(item.summary) === norm);
    if (dup) {
      return { inserted: false, record: dup };
    }

    const id = `loop_${crypto.randomUUID()}`;
    const expiresAt = computeOpenLoopExpiresAt(clean, now, ttlDays);
    this.db
      .prepare(`
        INSERT INTO open_loops (id, summary, status, close_reason, created_at, expires_at)
        VALUES (?, ?, 'open', NULL, ?, ?)
      `)
      .run(id, clean, now, expiresAt);

    return {
      inserted: true,
      record: {
        id,
        summary: clean,
        status: "open",
        close_reason: null,
        created_at: now,
        expires_at: expiresAt,
      },
    };
  }

  /**
   * 清理已过 TTL 或已过相对时间语义截止的 open_loops（含历史库中旧 14 天 TTL 遗留条目）
   * @param {number} [now]
   * @returns {number}
   */
  expireOpenLoops(now = Date.now()) {
    const res = this.db
      .prepare(`
        UPDATE open_loops
        SET status = 'expired', close_reason = COALESCE(close_reason, 'expired_ttl')
        WHERE status = 'open' AND expires_at <= ?
      `)
      .run(now);
    let totalExpired = Number(res.changes);

    const openRows = this.db
      .prepare(`
        SELECT id, summary, created_at, expires_at
        FROM open_loops
        WHERE status = 'open'
      `)
      .all();
    if (openRows.length > 0) {
      const expireStmt = this.db.prepare(`
        UPDATE open_loops
        SET status = 'expired',
            close_reason = COALESCE(close_reason, 'expired_semantic'),
            expires_at = MIN(expires_at, ?)
        WHERE id = ? AND status = 'open'
      `);
      for (const rawRow of openRows) {
        const row = /** @type {{ id: string, summary: string, created_at: number, expires_at: number }} */ (
          rawRow
        );
        const semanticExpiresAt = computeOpenLoopSemanticExpiresAt(row.summary, row.created_at);
        if (semanticExpiresAt !== null && semanticExpiresAt <= now) {
          const r = expireStmt.run(semanticExpiresAt, row.id);
          totalExpired += Number(r.changes);
        }
      }
    }
    return totalExpired;
  }

  /**
   * @param {number} [now]
   * @param {number} [limit]
   * @returns {import('../types.mjs').OpenLoopRecord[]}
   */
  listActiveOpenLoops(now = Date.now(), limit = 3) {
    this.expireOpenLoops(now);
    const rows = this.db
      .prepare(`
        SELECT id, summary, status, close_reason, created_at, expires_at
        FROM open_loops
        WHERE status = 'open'
          AND status NOT IN ('dropped', 'closed', 'expired', 'archived', 'cancelled')
          AND COALESCE(close_reason, '') != 'dropped'
          AND expires_at > ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(now, limit);
    return /** @type {import('../types.mjs').OpenLoopRecord[]} */ (rows);
  }

  /**
   * @param {string} id
   * @param {string} [reason]
   * @returns {boolean}
   */
  closeOpenLoop(id, reason = "completed") {
    const res = this.db
      .prepare(`
        UPDATE open_loops
        SET status = 'closed', close_reason = ?
        WHERE id = ? AND status = 'open'
      `)
      .run(reason, id);
    return Number(res.changes) > 0;
  }

  // ==================== Verbal Habits ====================

  /**
   * 新增带时间感的近期口头约定或手动口癖退热项（默认 14 天自然淡出，退热项支持 7~14 天自定义 TTL 与正向平替提示）
   * @param {string} content
   * @param {number} [now]
   * @param {number} [ttlDays]
   * @param {{
   *   kind?: 'agreement' | 'cooldown',
   *   source?: 'extractor' | 'manual',
   *   replacement?: string,
   *   expiresAt?: number
   * }} [opts]
   * @returns {{ inserted: boolean, record: import('../types.mjs').VerbalHabitRecord }}
   */
  addVerbalHabit(content, now = Date.now(), ttlDays = 14, opts = {}) {
    const clean = String(content || "").trim();
    if (!clean) {
      throw new Error("verbal_habit content cannot be empty");
    }
    const kind = opts?.kind === "cooldown" ? "cooldown" : "agreement";
    const source = opts?.source === "manual" ? "manual" : "extractor";
    const replacement = String(opts?.replacement || "").trim();
    const effectiveTtlDays =
      Number.isFinite(Number(ttlDays)) && Number(ttlDays) > 0 ? Number(ttlDays) : 14;
    const expiresAt =
      typeof opts?.expiresAt === "number" && Number.isFinite(opts.expiresAt) && opts.expiresAt > now
        ? Math.trunc(opts.expiresAt)
        : now + Math.round(effectiveTtlDays * DAY_MS);

    this.purgeExpiredVerbalHabits(now);
    const active = this.listActiveVerbalHabits(now, 100);
    const norm = normalizePlain(clean);
    const dup = active.find(
      (item) => normalizePlain(item.content) === norm && (item.kind || "agreement") === kind
    );
    if (dup) {
      if (
        source === "manual" &&
        (dup.replacement !== replacement || dup.expires_at !== expiresAt)
      ) {
        this.db
          .prepare(`
            UPDATE verbal_habits
            SET replacement = ?, expires_at = ?
            WHERE id = ?
          `)
          .run(replacement, expiresAt, dup.id);
        return {
          inserted: false,
          record: {
            ...dup,
            replacement,
            expires_at: expiresAt,
          },
        };
      }
      return { inserted: false, record: dup };
    }

    const id = `habit_${crypto.randomUUID()}`;
    this.db
      .prepare(`
        INSERT INTO verbal_habits (id, content, kind, source, replacement, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, clean, kind, source, replacement, now, expiresAt);

    return {
      inserted: true,
      record: {
        id,
        content: clean,
        kind,
        source,
        replacement,
        created_at: now,
        expires_at: expiresAt,
      },
    };
  }

  /**
   * 按 ID 手动删除单条口头约定或口癖退热项
   * @param {string} id
   * @returns {boolean}
   */
  deleteVerbalHabit(id) {
    const cleanId = String(id || "").trim();
    if (!cleanId) return false;
    const res = this.db
      .prepare(`DELETE FROM verbal_habits WHERE id = ?`)
      .run(cleanId);
    return Number(res.changes || 0) > 0;
  }

  /**
   * @param {number} [now]
   * @returns {number}
   */
  purgeExpiredVerbalHabits(now = Date.now()) {
    const res = this.db
      .prepare(`DELETE FROM verbal_habits WHERE expires_at <= ?`)
      .run(now);
    return Number(res.changes);
  }

  /**
   * @param {number} [now]
   * @param {number} [limit]
   * @returns {import('../types.mjs').VerbalHabitRecord[]}
   */
  listActiveVerbalHabits(now = Date.now(), limit = 2) {
    this.purgeExpiredVerbalHabits(now);
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(`
          SELECT id, content, kind, source, replacement, created_at, expires_at
          FROM verbal_habits
          WHERE expires_at > ?
          ORDER BY created_at DESC
          LIMIT ?
        `)
        .all(now, limit)
    );
    return rows.map((r) => ({
      id: String(r.id),
      content: String(r.content || ""),
      kind: String(r.kind || "agreement"),
      source: String(r.source || "extractor"),
      replacement: String(r.replacement || ""),
      created_at: Number(r.created_at || 0),
      expires_at: Number(r.expires_at || 0),
    }));
  }

  // ==================== Inner Fragments (3-day default TTL / per-row expires_at) ====================

  /**
   * 写入一条内心碎片（默认 3 天 TTL；支持按行自定义 expiresAt / ttlMs，如撞冷却的 2 小时短时留白）
   * @param {string} content
   * @param {number} [now]
   * @param {number | { ttlDays?: number, ttlMs?: number, expiresAt?: number }} [ttlDaysOrOpts]
   * @returns {{ inserted: boolean, record: import('../types.mjs').FragmentRecord }}
   */
  addFragment(content, now = Date.now(), ttlDaysOrOpts = 3) {
    const clean = String(content || "").trim();
    if (!clean) {
      throw new Error("fragment content cannot be empty");
    }
    this.purgeExpiredFragments(now);
    const active = this.listActiveFragments(now, 50);
    const norm = normalizePlain(clean);
    const dup = active.find((item) => normalizePlain(item.content) === norm);
    if (dup) {
      return { inserted: false, record: dup };
    }

    const id = `frag_${crypto.randomUUID()}`;
    let expiresAt;
    if (ttlDaysOrOpts && typeof ttlDaysOrOpts === "object") {
      if (
        typeof ttlDaysOrOpts.expiresAt === "number" &&
        Number.isFinite(ttlDaysOrOpts.expiresAt) &&
        ttlDaysOrOpts.expiresAt > now
      ) {
        expiresAt = Math.trunc(ttlDaysOrOpts.expiresAt);
      } else if (
        typeof ttlDaysOrOpts.ttlMs === "number" &&
        Number.isFinite(ttlDaysOrOpts.ttlMs) &&
        ttlDaysOrOpts.ttlMs > 0
      ) {
        expiresAt = now + Math.trunc(ttlDaysOrOpts.ttlMs);
      } else {
        const d = Number(ttlDaysOrOpts.ttlDays ?? 3);
        expiresAt = now + (Number.isFinite(d) && d > 0 ? d : 3) * DAY_MS;
      }
    } else {
      const d = Number(ttlDaysOrOpts ?? 3);
      expiresAt = now + (Number.isFinite(d) && d > 0 ? d : 3) * DAY_MS;
    }

    this.db
      .prepare(`
        INSERT INTO fragments (id, content, created_at, expires_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(id, clean, now, expiresAt);

    return {
      inserted: true,
      record: {
        id,
        content: clean,
        created_at: now,
        expires_at: expiresAt,
      },
    };
  }

  /**
   * 清理已过期的内心碎片
   * @param {number} [now]
   * @returns {number}
   */
  purgeExpiredFragments(now = Date.now()) {
    const res = this.db
      .prepare(`DELETE FROM fragments WHERE expires_at <= ?`)
      .run(now);
    return Number(res.changes);
  }

  /**
   * 列出未过期的活跃内心碎片（供 Depth-2 轻背景注入）
   * @param {number} [now]
   * @param {number} [limit]
   * @returns {import('../types.mjs').FragmentRecord[]}
   */
  listActiveFragments(now = Date.now(), limit = 2) {
    this.purgeExpiredFragments(now);
    const rows = this.db
      .prepare(`
        SELECT id, content, created_at, expires_at
        FROM fragments
        WHERE expires_at > ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(now, limit);
    return /** @type {import('../types.mjs').FragmentRecord[]} */ (rows);
  }

  // ==================== Wake Loop State ====================

  /**
   * @param {string} userId
   * @returns {import('../types.mjs').WakeStateRecord | null}
   */
  getWakeState(userId) {
    const row = /** @type {any} */ (
      this.db
        .prepare(`
          SELECT user_id, activity, last_wake_at, next_wake_at, last_msg_at,
                 sleep_lock_until, watchdog_missed_count, watchdog_last_alert_at,
                 proactive_date, proactive_count_today, last_proactive_unread,
                 last_action, last_reason, updated_at
          FROM wake_state
          WHERE user_id = ?
        `)
        .get(userId)
    );
    if (!row) return null;
    return {
      user_id: String(row.user_id),
      activity: String(row.activity || ""),
      last_wake_at: Number(row.last_wake_at || 0),
      next_wake_at: Number(row.next_wake_at || 0),
      last_msg_at: Number(row.last_msg_at || 0),
      sleep_lock_until: Number(row.sleep_lock_until || 0),
      watchdog_missed_count: Number(row.watchdog_missed_count || 0),
      watchdog_last_alert_at: Number(row.watchdog_last_alert_at || 0),
      proactive_date: String(row.proactive_date || ""),
      proactive_count_today: Number(row.proactive_count_today || 0),
      last_proactive_unread: Boolean(row.last_proactive_unread),
      last_action: String(row.last_action || ""),
      last_reason: String(row.last_reason || ""),
      updated_at: Number(row.updated_at || 0),
    };
  }

  /**
   * @param {Partial<import('../types.mjs').WakeStateRecord> & { user_id: string }} state
   * @returns {import('../types.mjs').WakeStateRecord}
   */
  upsertWakeState(state) {
    const existing = this.getWakeState(state.user_id);
    const merged = {
      user_id: state.user_id,
      activity: state.activity ?? existing?.activity ?? "",
      last_wake_at: state.last_wake_at ?? existing?.last_wake_at ?? 0,
      next_wake_at: state.next_wake_at ?? existing?.next_wake_at ?? 0,
      last_msg_at: state.last_msg_at ?? existing?.last_msg_at ?? 0,
      sleep_lock_until: state.sleep_lock_until ?? existing?.sleep_lock_until ?? 0,
      watchdog_missed_count:
        state.watchdog_missed_count ?? existing?.watchdog_missed_count ?? 0,
      watchdog_last_alert_at:
        state.watchdog_last_alert_at ?? existing?.watchdog_last_alert_at ?? 0,
      proactive_date: state.proactive_date ?? existing?.proactive_date ?? "",
      proactive_count_today:
        state.proactive_count_today ?? existing?.proactive_count_today ?? 0,
      last_proactive_unread:
        state.last_proactive_unread ?? existing?.last_proactive_unread ?? false,
      last_action: state.last_action ?? existing?.last_action ?? "",
      last_reason: state.last_reason ?? existing?.last_reason ?? "",
      updated_at: state.updated_at ?? Date.now(),
    };

    this.db
      .prepare(`
        INSERT INTO wake_state (
          user_id, activity, last_wake_at, next_wake_at, last_msg_at,
          sleep_lock_until, watchdog_missed_count, watchdog_last_alert_at,
          proactive_date, proactive_count_today, last_proactive_unread,
          last_action, last_reason, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          activity = excluded.activity,
          last_wake_at = excluded.last_wake_at,
          next_wake_at = excluded.next_wake_at,
          last_msg_at = excluded.last_msg_at,
          sleep_lock_until = excluded.sleep_lock_until,
          watchdog_missed_count = excluded.watchdog_missed_count,
          watchdog_last_alert_at = excluded.watchdog_last_alert_at,
          proactive_date = excluded.proactive_date,
          proactive_count_today = excluded.proactive_count_today,
          last_proactive_unread = excluded.last_proactive_unread,
          last_action = excluded.last_action,
          last_reason = excluded.last_reason,
          updated_at = excluded.updated_at
      `)
      .run(
        merged.user_id,
        merged.activity,
        merged.last_wake_at,
        merged.next_wake_at,
        merged.last_msg_at,
        merged.sleep_lock_until,
        merged.watchdog_missed_count,
        merged.watchdog_last_alert_at,
        merged.proactive_date,
        merged.proactive_count_today,
        merged.last_proactive_unread ? 1 : 0,
        merged.last_action,
        merged.last_reason,
        merged.updated_at
      );
    const saved = /** @type {import('../types.mjs').WakeStateRecord} */ (
      this.getWakeState(state.user_id)
    );
    this._emitChange({
      type: "wake_state",
      userId: state.user_id,
      updatedAt: merged.updated_at,
    });
    return saved;
  }

  // ==================== Real Presence State ====================

  /**
   * 获取当前真实活动状态（presence_state）
   * @param {string} userId
   * @returns {import('../types.mjs').PresenceStateRecord | null}
   */
  getPresenceState(userId) {
    const row = /** @type {any} */ (
      this.db
        .prepare(`
          SELECT user_id, activity, detail, source, updated_at
          FROM presence_state
          WHERE user_id = ?
        `)
        .get(userId)
    );
    if (!row) return null;
    return {
      user_id: String(row.user_id),
      activity: String(row.activity || ""),
      detail: String(row.detail || ""),
      source: String(row.source || "system"),
      updated_at: Number(row.updated_at || 0),
    };
  }

  /**
   * 写入真实活动状态（由后台 wakeLoop 或主聊同步写入）
   * @param {{ user_id: string, activity: string, detail?: string, source?: string, updated_at?: number }} state
   * @returns {import('../types.mjs').PresenceStateRecord}
   */
  upsertPresenceState(state) {
    const now = state.updated_at ?? Date.now();
    this.db
      .prepare(`
        INSERT INTO presence_state (user_id, activity, detail, source, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          activity = excluded.activity,
          detail = excluded.detail,
          source = excluded.source,
          updated_at = excluded.updated_at
      `)
      .run(
        state.user_id,
        String(state.activity || "").trim(),
        String(state.detail || "").trim(),
        String(state.source || "system").trim(),
        now
      );
    const saved = /** @type {import('../types.mjs').PresenceStateRecord} */ (
      this.getPresenceState(state.user_id)
    );
    this._emitChange({
      type: "presence_state",
      userId: state.user_id,
      updatedAt: now,
    });
    return saved;
  }

  // ==================== Lingering Notes (惦记事项状态机) ====================

  /**
   * 新增轻量的“没说完的话”惦记事项
   * @param {string} content
   * @param {number} [now]
   * @param {number} [ttlDays]
   * @returns {{ inserted: boolean, record: import('../types.mjs').LingeringNoteRecord }}
   */
  addLingeringNote(content, now = Date.now(), ttlDays = 7) {
    const clean = String(content || "").trim();
    if (!clean) {
      throw new Error("lingering_note content cannot be empty");
    }
    this.archiveExpiredLingeringNotes(now);
    const activeRows = /** @type {import('../types.mjs').LingeringNoteRecord[]} */ (
      this.db
        .prepare(`
          SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
          FROM lingering_notes
          WHERE status = 'active'
          ORDER BY created_at DESC
          LIMIT 100
        `)
        .all()
    );
    const norm = normalizePlain(clean);
    const dup = activeRows.find((r) => normalizePlain(r.content) === norm);
    if (dup) {
      return { inserted: false, record: dup };
    }

    const id = `ling_${crypto.randomUUID()}`;
    const expiresAt = now + Math.max(1, ttlDays) * DAY_MS;
    this.db
      .prepare(`
        INSERT INTO lingering_notes (id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at)
        VALUES (?, ?, 'active', 0, 0, ?, ?)
      `)
      .run(id, clean, now, expiresAt);

    return {
      inserted: true,
      record: {
        id,
        content: clean,
        status: "active",
        mentioned_count: 0,
        last_mentioned_at: 0,
        created_at: now,
        expires_at: expiresAt,
      },
    };
  }

  /**
   * 幂等导入历史惦记事项（保留原创建时间、提及次数与状态，按标准化正文全表去重）
   * @param {{
   *   content: string,
   *   createdAt?: number,
   *   mentionedCount?: number,
   *   lastMentionedAt?: number,
   *   expiresAt?: number,
   *   status?: 'active'|'archived'|'resolved',
   *   ttlDays?: number
   * }} input
   * @returns {{ inserted: boolean, duplicate: boolean, record: import('../types.mjs').LingeringNoteRecord }}
   */
  importLingeringNote(input) {
    const clean = String(input.content || "").trim();
    if (!clean) {
      throw new Error("lingering_note content cannot be empty");
    }
    const existingRows = /** @type {import('../types.mjs').LingeringNoteRecord[]} */ (
      this.db
        .prepare(`
          SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
          FROM lingering_notes
        `)
        .all()
    );
    const norm = normalizePlain(clean);
    const dup = existingRows.find((r) => normalizePlain(r.content) === norm);
    if (dup) {
      return { inserted: false, duplicate: true, record: dup };
    }

    const createdAt =
      typeof input.createdAt === "number" && Number.isFinite(input.createdAt) && input.createdAt > 0
        ? Math.trunc(input.createdAt)
        : Date.now();
    const mentionedCount = Math.max(0, Math.trunc(Number(input.mentionedCount ?? 0) || 0));
    const lastMentionedAt =
      typeof input.lastMentionedAt === "number" &&
      Number.isFinite(input.lastMentionedAt) &&
      input.lastMentionedAt > 0
        ? Math.trunc(input.lastMentionedAt)
        : 0;
    const ttlDays = Math.max(1, Number(input.ttlDays ?? 7) || 7);
    const expiresAt =
      typeof input.expiresAt === "number" && Number.isFinite(input.expiresAt) && input.expiresAt > 0
        ? Math.trunc(input.expiresAt)
        : createdAt + ttlDays * DAY_MS;

    /** @type {'active'|'archived'|'resolved'} */
    const rawStatus = String(input.status || "").trim().toLowerCase();
    let status =
      rawStatus === "resolved"
        ? "resolved"
        : rawStatus === "archived" ||
            rawStatus === "dropped" ||
            rawStatus === "cancelled" ||
            rawStatus === "canceled" ||
            mentionedCount >= 2
          ? "archived"
          : "active";

    const id = `ling_${crypto.randomUUID()}`;
    this.db
      .prepare(`
        INSERT INTO lingering_notes (id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, clean, status, mentionedCount, lastMentionedAt, createdAt, expiresAt);

    return {
      inserted: true,
      duplicate: false,
      record: {
        id,
        content: clean,
        status,
        mentioned_count: mentionedCount,
        last_mentioned_at: lastMentionedAt,
        created_at: createdAt,
        expires_at: expiresAt,
      },
    };
  }

  /**
   * 自动归档沉底：提满 2 次或已过期的惦记事项标记为 archived（不再主动提及，但检索可见）
   * @param {number} [now]
   * @returns {number}
   */
  archiveExpiredLingeringNotes(now = Date.now()) {
    const res = this.db
      .prepare(`
        UPDATE lingering_notes
        SET status = 'archived'
        WHERE status = 'active' AND (expires_at <= ? OR mentioned_count >= 2)
      `)
      .run(now);
    return Number(res.changes);
  }

  /**
   * 只读统计当前有效期内活跃的「没说完的话（lingering_notes）」条数（严禁修改数据）
   * @param {number} [now]
   * @returns {number}
   */
  countActiveLingeringNotes(now = Date.now()) {
    const row = /** @type {{ cnt?: number } | undefined} */ (
      this.db
        .prepare(`
          SELECT COUNT(*) AS cnt
          FROM lingering_notes
          WHERE status = 'active'
            AND status NOT IN ('dropped', 'archived', 'resolved', 'cancelled')
            AND expires_at > ? AND mentioned_count < 2
        `)
        .get(now)
    );
    return Number(row?.cnt ?? 0);
  }

  /**
   * 列出当前允许自然带一嘴的惦记事项：
   * - mentioned_count == 0：可首次提及；
   * - mentioned_count == 1：仅在冷却期过后（隔天，本地日期晚于 last_mentioned_at）可再自然带一嘴；
   * - mentioned_count >= 2 或已过期：已自动归档沉底，绝不返回。
   *
   * @param {number} [now]
   * @param {number} [limit]
   * @returns {import('../types.mjs').LingeringNoteRecord[]}
   */
  listMentionableLingeringNotes(now = Date.now(), limit = 2) {
    this.archiveExpiredLingeringNotes(now);
    const rows = /** @type {import('../types.mjs').LingeringNoteRecord[]} */ (
      this.db
        .prepare(`
          SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
          FROM lingering_notes
          WHERE status = 'active'
            AND status NOT IN ('dropped', 'archived', 'resolved', 'cancelled')
            AND expires_at > ? AND mentioned_count < 2
          ORDER BY created_at DESC
          LIMIT 50
        `)
        .all(now)
    );
    const todayKey = formatLocalDateKey(now);
    /** @type {import('../types.mjs').LingeringNoteRecord[]} */
    const eligible = [];
    for (const row of rows) {
      if (row.mentioned_count === 0) {
        eligible.push(row);
      } else if (row.mentioned_count === 1) {
        const lastKey =
          row.last_mentioned_at > 0 ? formatLocalDateKey(row.last_mentioned_at) : "";
        if (lastKey && todayKey > lastKey && now > row.last_mentioned_at) {
          eligible.push(row);
        }
      }
      if (eligible.length >= limit) break;
    }
    return eligible;
  }

  /**
   * 记录惦记事项被提及一次：
   * - 提过 1 次未接住 -> mentioned_count=1，当日进入冷却期，隔天可再带一嘴；
   * - 提满 2 次 -> mentioned_count=2，立即自动归档沉底（status='archived'）。
   *
   * @param {string} id
   * @param {number} [now]
   * @returns {import('../types.mjs').LingeringNoteRecord | null}
   */
  markLingeringNoteMentioned(id, now = Date.now()) {
    const existing = this.getLingeringNote(id);
    if (!existing || existing.status !== "active") return existing;
    const nextCount = existing.mentioned_count + 1;
    const nextStatus = nextCount >= 2 ? "archived" : "active";
    this.db
      .prepare(`
        UPDATE lingering_notes
        SET mentioned_count = ?, last_mentioned_at = ?, status = ?
        WHERE id = ?
      `)
      .run(nextCount, now, nextStatus, id);
    return this.getLingeringNote(id);
  }

  /**
   * 标记惦记事项已被接住解决
   * @param {string} id
   * @returns {boolean}
   */
  resolveLingeringNote(id) {
    const res = this.db
      .prepare(`
        UPDATE lingering_notes
        SET status = 'resolved'
        WHERE id = ? AND status = 'active'
      `)
      .run(id);
    return Number(res.changes) > 0;
  }

  /**
   * @param {string} id
   * @returns {import('../types.mjs').LingeringNoteRecord | null}
   */
  getLingeringNote(id) {
    const row = this.db
      .prepare(`
        SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
        FROM lingering_notes
        WHERE id = ?
      `)
      .get(id);
    return row ? /** @type {import('../types.mjs').LingeringNoteRecord} */ (row) : null;
  }

  /**
   * 检索惦记事项（包含已归档沉底的条目，满足“不再主动提及，但检索可见”）
   * @param {string} [query]
   * @param {number} [limit]
   * @returns {import('../types.mjs').LingeringNoteRecord[]}
   */
  searchLingeringNotes(query = "", limit = 20) {
    const clean = String(query || "").trim();
    if (!clean) {
      const rows = this.db
        .prepare(`
          SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
          FROM lingering_notes
          ORDER BY created_at DESC
          LIMIT ?
        `)
        .all(limit);
      return /** @type {import('../types.mjs').LingeringNoteRecord[]} */ (rows);
    }
    const rows = this.db
      .prepare(`
        SELECT id, content, status, mentioned_count, last_mentioned_at, created_at, expires_at
        FROM lingering_notes
        WHERE content LIKE ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(`%${clean}%`, limit);
    return /** @type {import('../types.mjs').LingeringNoteRecord[]} */ (rows);
  }

  // ==================== Milestones (生活里程碑) ====================

  /**
   * 记录重要日子（支持每年循环）
   * @param {{
   *   title: string,
   *   month: number,
   *   day: number,
   *   year?: number | null,
   *   recurring?: boolean,
   *   note?: string,
   *   createdAt?: number
   * }} input
   * @returns {import('../types.mjs').MilestoneRecord}
   */
  addMilestone(input) {
    const title = String(input.title || "").trim();
    const month = Math.trunc(Number(input.month));
    const day = Math.trunc(Number(input.day));
    if (!title) throw new Error("milestone title cannot be empty");
    if (!Number.isFinite(month) || month < 1 || month > 12) {
      throw new Error(`Invalid milestone month: ${input.month}`);
    }
    if (!Number.isFinite(day) || day < 1 || day > 31) {
      throw new Error(`Invalid milestone day: ${input.day}`);
    }
    const recurring = input.recurring !== false;
    const year =
      input.year !== undefined && input.year !== null && Number.isFinite(Number(input.year))
        ? Math.trunc(Number(input.year))
        : null;
    const note = String(input.note || "").trim();
    const createdAt = input.createdAt ?? Date.now();
    const id = `ms_${crypto.randomUUID()}`;

    this.db
      .prepare(`
        INSERT INTO milestones (id, title, month, day, year, recurring, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, title, month, day, year, recurring ? 1 : 0, note, createdAt);

    return {
      id,
      title,
      month,
      day,
      year,
      recurring,
      note,
      created_at: createdAt,
    };
  }

  /**
   * @returns {import('../types.mjs').MilestoneRecord[]}
   */
  listMilestones() {
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(`
          SELECT id, title, month, day, year, recurring, note, created_at
          FROM milestones
          ORDER BY month ASC, day ASC, created_at ASC
        `)
        .all()
    );
    return rows.map((r) => ({
      id: String(r.id),
      title: String(r.title),
      month: Number(r.month),
      day: Number(r.day),
      year: r.year === null || r.year === undefined ? null : Number(r.year),
      recurring: Boolean(r.recurring),
      note: String(r.note || ""),
      created_at: Number(r.created_at || 0),
    }));
  }

  /**
   * 仅匹配“当天”或“前一天（即明天是该里程碑）”的重要日子（支持每年循环）
   * 严禁提前两天以上或过期后仍触发提示
   * @param {number} [now]
   * @returns {Array<import('../types.mjs').MilestoneRecord & { timing: 'today'|'tomorrow', hint: string }>}
   */
  listUpcomingMilestones(now = Date.now()) {
    const today = new Date(now);
    const todayY = today.getFullYear();
    const todayM = today.getMonth() + 1;
    const todayD = today.getDate();

    const tomorrow = new Date(todayY, today.getMonth(), todayD + 1);
    const tomY = tomorrow.getFullYear();
    const tomM = tomorrow.getMonth() + 1;
    const tomD = tomorrow.getDate();

    const all = this.listMilestones();
    /** @type {Array<import('../types.mjs').MilestoneRecord & { timing: 'today'|'tomorrow', hint: string }>} */
    const matched = [];
    for (const m of all) {
      const isToday =
        m.month === todayM &&
        m.day === todayD &&
        (m.recurring || m.year === null || m.year === todayY);
      if (isToday) {
        matched.push({
          ...m,
          timing: "today",
          hint: m.note ? `今天是${m.title}（${m.note}）` : `今天是${m.title}`,
        });
        continue;
      }
      const isTomorrow =
        m.month === tomM &&
        m.day === tomD &&
        (m.recurring || m.year === null || m.year === tomY);
      if (isTomorrow) {
        matched.push({
          ...m,
          timing: "tomorrow",
          hint: m.note ? `明天是${m.title}（${m.note}）` : `明天是${m.title}`,
        });
      }
    }
    return matched;
  }

  // ==================== Native Book Library (一次拆章拆段缓存 + 精确书签) ====================

  /**
   * @param {string} sha256
   * @returns {import('../types.mjs').BookRecord | null}
   */
  getBookByHash(sha256) {
    const row = this.db
      .prepare(`
        SELECT id, sha256, title, author, format, source_type, file_path, file_size,
               chapter_count, paragraph_count, created_at
        FROM books
        WHERE sha256 = ?
      `)
      .get(sha256);
    return row ? /** @type {import('../types.mjs').BookRecord} */ (row) : null;
  }

  /**
   * @param {string} id
   * @returns {import('../types.mjs').BookRecord | null}
   */
  getBookById(id) {
    const row = this.db
      .prepare(`
        SELECT id, sha256, title, author, format, source_type, file_path, file_size,
               chapter_count, paragraph_count, created_at
        FROM books
        WHERE id = ?
      `)
      .get(id);
    return row ? /** @type {import('../types.mjs').BookRecord} */ (row) : null;
  }

  /**
   * 按 ID 或书名模糊查找书籍（若为空则返回最近更新书签/入库的书籍）
   * @param {string} [query]
   * @returns {import('../types.mjs').BookRecord | null}
   */
  findBookByQuery(query = "") {
    const clean = String(query || "").trim();
    if (!clean) {
      const row = this.db
        .prepare(`
          SELECT b.id, b.sha256, b.title, b.author, b.format, b.source_type, b.file_path, b.file_size,
                 b.chapter_count, b.paragraph_count, b.created_at
          FROM books b
          LEFT JOIN book_bookmarks bm ON bm.book_id = b.id
          ORDER BY COALESCE(bm.updated_at, b.created_at) DESC
          LIMIT 1
        `)
        .get();
      return row ? /** @type {import('../types.mjs').BookRecord} */ (row) : null;
    }

    const byId = this.getBookById(clean);
    if (byId) return byId;

    const exact = this.db
      .prepare(`
        SELECT id, sha256, title, author, format, source_type, file_path, file_size,
               chapter_count, paragraph_count, created_at
        FROM books
        WHERE title = ?
        LIMIT 1
      `)
      .get(clean);
    if (exact) return /** @type {import('../types.mjs').BookRecord} */ (exact);

    const fuzzy = this.db
      .prepare(`
        SELECT id, sha256, title, author, format, source_type, file_path, file_size,
               chapter_count, paragraph_count, created_at
        FROM books
        WHERE title LIKE ?
        ORDER BY created_at DESC
        LIMIT 1
      `)
      .get(`%${clean}%`);
    return fuzzy ? /** @type {import('../types.mjs').BookRecord} */ (fuzzy) : null;
  }

  /**
   * @returns {Array<import('../types.mjs').BookRecord & { bookmark: import('../types.mjs').BookBookmarkRecord }>}
   */
  listBooks() {
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(`
          SELECT b.id, b.sha256, b.title, b.author, b.format, b.source_type, b.file_path, b.file_size,
                 b.chapter_count, b.paragraph_count, b.created_at,
                 COALESCE(bm.chapter_index, 0) AS bm_chapter_index,
                 COALESCE(bm.paragraph_index, 0) AS bm_paragraph_index,
                 COALESCE(bm.updated_at, b.created_at) AS bm_updated_at
          FROM books b
          LEFT JOIN book_bookmarks bm ON bm.book_id = b.id
          ORDER BY COALESCE(bm.updated_at, b.created_at) DESC
        `)
        .all()
    );
    return rows.map((r) => ({
      id: String(r.id),
      sha256: String(r.sha256),
      title: String(r.title),
      author: String(r.author || ""),
      format: /** @type {'epub'|'txt'} */ (r.format),
      source_type: /** @type {'upload'|'external'} */ (r.source_type),
      file_path: String(r.file_path),
      file_size: Number(r.file_size || 0),
      chapter_count: Number(r.chapter_count || 0),
      paragraph_count: Number(r.paragraph_count || 0),
      created_at: Number(r.created_at || 0),
      bookmark: {
        book_id: String(r.id),
        chapter_index: Number(r.bm_chapter_index || 0),
        paragraph_index: Number(r.bm_paragraph_index || 0),
        updated_at: Number(r.bm_updated_at || 0),
      },
    }));
  }

  /**
   * 原子写入一本书及其已拆分好的章节/段落索引与初始书签（若 sha256 已存在则直接去重返回已有记录）
   * @param {{
   *   sha256: string,
   *   title: string,
   *   author?: string,
   *   format: 'epub'|'txt',
   *   sourceType: 'upload'|'external',
   *   filePath: string,
   *   fileSize: number,
   *   chapters: Array<{ title: string, paragraphs: string[] }>,
   *   now?: number
   * }} input
   * @returns {{ deduplicated: boolean, book: import('../types.mjs').BookRecord, bookmark: import('../types.mjs').BookBookmarkRecord }}
   */
  saveBookWithChapters(input) {
    const existing = this.getBookByHash(input.sha256);
    if (existing) {
      const bm = this.getBookBookmark(existing.id) ?? {
        book_id: existing.id,
        chapter_index: 0,
        paragraph_index: 0,
        updated_at: existing.created_at,
      };
      return { deduplicated: true, book: existing, bookmark: bm };
    }

    const now = input.now ?? Date.now();
    const bookId = `book_${crypto.randomUUID().slice(0, 12)}`;
    const chapters = Array.isArray(input.chapters) ? input.chapters : [];
    let totalParagraphs = 0;
    for (const ch of chapters) {
      totalParagraphs += Array.isArray(ch.paragraphs) ? ch.paragraphs.length : 0;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(`
          INSERT INTO books (
            id, sha256, title, author, format, source_type, file_path, file_size,
            chapter_count, paragraph_count, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          bookId,
          input.sha256,
          String(input.title || "未命名书籍").trim(),
          String(input.author || "").trim(),
          input.format,
          input.sourceType,
          input.filePath,
          input.fileSize,
          chapters.length,
          totalParagraphs,
          now
        );

      const insertChapter = this.db.prepare(`
        INSERT INTO book_chapters (book_id, chapter_index, title, paragraph_count)
        VALUES (?, ?, ?, ?)
      `);
      const insertPara = this.db.prepare(`
        INSERT INTO book_paragraphs (book_id, chapter_index, paragraph_index, content)
        VALUES (?, ?, ?, ?)
      `);

      for (let cIdx = 0; cIdx < chapters.length; cIdx += 1) {
        const ch = chapters[cIdx];
        const paras = Array.isArray(ch.paragraphs) ? ch.paragraphs : [];
        insertChapter.run(
          bookId,
          cIdx,
          String(ch.title || `第 ${cIdx + 1} 章`).trim(),
          paras.length
        );
        for (let pIdx = 0; pIdx < paras.length; pIdx += 1) {
          insertPara.run(bookId, cIdx, pIdx, paras[pIdx]);
        }
      }

      this.db
        .prepare(`
          INSERT INTO book_bookmarks (book_id, chapter_index, paragraph_index, updated_at)
          VALUES (?, 0, 0, ?)
        `)
        .run(bookId, now);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const saved = /** @type {import('../types.mjs').BookRecord} */ (
      this.getBookById(bookId)
    );
    const bookmark = /** @type {import('../types.mjs').BookBookmarkRecord} */ (
      this.getBookBookmark(bookId)
    );
    return { deduplicated: false, book: saved, bookmark };
  }

  /**
   * @param {string} bookId
   * @param {number} chapterIndex
   * @returns {import('../types.mjs').BookChapterRecord | null}
   */
  getBookChapter(bookId, chapterIndex) {
    const row = this.db
      .prepare(`
        SELECT id, book_id, chapter_index, title, paragraph_count
        FROM book_chapters
        WHERE book_id = ? AND chapter_index = ?
      `)
      .get(bookId, chapterIndex);
    return row ? /** @type {import('../types.mjs').BookChapterRecord} */ (row) : null;
  }

  /**
   * @param {string} bookId
   * @returns {import('../types.mjs').BookChapterRecord[]}
   */
  listBookChapters(bookId) {
    const rows = this.db
      .prepare(`
        SELECT id, book_id, chapter_index, title, paragraph_count
        FROM book_chapters
        WHERE book_id = ?
        ORDER BY chapter_index ASC
      `)
      .all(bookId);
    return /** @type {import('../types.mjs').BookChapterRecord[]} */ (rows);
  }

  /**
   * 统计单本书各章节字符数（不改动表结构，复用 idx_book_paragraphs_lookup）
   * @param {string} bookId
   * @returns {Map<number, number>}
   */
  getBookChapterCharCounts(bookId) {
    const rows = this.db
      .prepare(`
        SELECT chapter_index, COALESCE(SUM(LENGTH(content)), 0) AS char_count
        FROM book_paragraphs
        WHERE book_id = ?
        GROUP BY chapter_index
      `)
      .all(bookId);
    /** @type {Map<number, number>} */
    const map = new Map();
    for (const r of rows) {
      map.set(Number(r.chapter_index), Number(r.char_count) || 0);
    }
    return map;
  }

  /**
   * 按 (chapter_index, paragraph_index) 索引秒开读取连续段落（绝不重拆原书）
   * @param {string} bookId
   * @param {number} chapterIndex
   * @param {number} paragraphIndex
   * @param {number} [limit]
   * @returns {import('../types.mjs').BookParagraphRecord[]}
   */
  getBookParagraphsFrom(bookId, chapterIndex, paragraphIndex, limit = 2) {
    const rows = this.db
      .prepare(`
        SELECT id, book_id, chapter_index, paragraph_index, content
        FROM book_paragraphs
        WHERE book_id = ?
          AND (chapter_index > ? OR (chapter_index = ? AND paragraph_index >= ?))
        ORDER BY chapter_index ASC, paragraph_index ASC
        LIMIT ?
      `)
      .all(bookId, chapterIndex, chapterIndex, paragraphIndex, Math.max(1, limit));
    return /** @type {import('../types.mjs').BookParagraphRecord[]} */ (rows);
  }

  /**
   * @param {string} bookId
   * @returns {import('../types.mjs').BookBookmarkRecord | null}
   */
  getBookBookmark(bookId) {
    const row = this.db
      .prepare(`
        SELECT book_id, chapter_index, paragraph_index, updated_at
        FROM book_bookmarks
        WHERE book_id = ?
      `)
      .get(bookId);
    return row ? /** @type {import('../types.mjs').BookBookmarkRecord} */ (row) : null;
  }

  /**
   * @param {string} bookId
   * @param {number} chapterIndex
   * @param {number} paragraphIndex
   * @param {number} [now]
   * @returns {import('../types.mjs').BookBookmarkRecord}
   */
  upsertBookBookmark(bookId, chapterIndex, paragraphIndex, now = Date.now()) {
    this.db
      .prepare(`
        INSERT INTO book_bookmarks (book_id, chapter_index, paragraph_index, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(book_id) DO UPDATE SET
          chapter_index = excluded.chapter_index,
          paragraph_index = excluded.paragraph_index,
          updated_at = excluded.updated_at
      `)
      .run(bookId, Math.max(0, Math.trunc(chapterIndex)), Math.max(0, Math.trunc(paragraphIndex)), now);
    return /** @type {import('../types.mjs').BookBookmarkRecord} */ (
      this.getBookBookmark(bookId)
    );
  }

  // ==================== Time Machine FTS5 (旧会话时光机检索) ====================

  /**
   * 旧会话 SQLite FTS5 全文检索（仅按需由 butler 触发，绝不主动翻旧账）
   * - >= 3 字符查询直接走 FTS5 trigram 索引；
   * - 1~2 字符短中文词自动兼容 LIKE 补充召回。
   *
   * @param {string} query
   * @param {{ limit?: number, excludeSessionId?: string }} [opts]
   * @returns {import('../types.mjs').TimeMachineHit[]}
   */
  searchHistoryTimeMachine(query, opts = {}) {
    const clean = String(query || "").trim();
    if (!clean) return [];
    const limit = Math.min(30, Math.max(1, opts.limit ?? 8));
    const excludeSessionId = opts.excludeSessionId || "";

    /** @type {import('../types.mjs').TimeMachineHit[]} */
    let hits = [];
    if (clean.length >= 3) {
      const ftsPhrase = escapeFts5Phrase(clean);
      if (ftsPhrase) {
        try {
          const rows = excludeSessionId
            ? this.db
                .prepare(`
                  SELECT m.id, m.session_id, m.role, m.content, m.created_at
                  FROM messages_fts f
                  JOIN messages m ON m.id = f.rowid
                  WHERE messages_fts MATCH ? AND m.session_id != ?
                  ORDER BY m.created_at DESC
                  LIMIT ?
                `)
                .all(ftsPhrase, excludeSessionId, limit)
            : this.db
                .prepare(`
                  SELECT m.id, m.session_id, m.role, m.content, m.created_at
                  FROM messages_fts f
                  JOIN messages m ON m.id = f.rowid
                  WHERE messages_fts MATCH ?
                  ORDER BY m.created_at DESC
                  LIMIT ?
                `)
                .all(ftsPhrase, limit);
          hits = /** @type {import('../types.mjs').TimeMachineHit[]} */ (rows);
        } catch {
          hits = [];
        }
      }
    }

    if (hits.length === 0 && clean.length < 3) {
      const rows = excludeSessionId
        ? this.db
            .prepare(`
              SELECT id, session_id, role, content, created_at
              FROM messages
              WHERE content LIKE ? AND session_id != ?
              ORDER BY created_at DESC
              LIMIT ?
            `)
            .all(`%${clean}%`, excludeSessionId, limit)
        : this.db
            .prepare(`
              SELECT id, session_id, role, content, created_at
              FROM messages
              WHERE content LIKE ?
              ORDER BY created_at DESC
              LIMIT ?
            `)
            .all(`%${clean}%`, limit);
      hits = /** @type {import('../types.mjs').TimeMachineHit[]} */ (rows);
    }

    return hits;
  }

  /**
   * 列出指定时间之后的原始消息片段（仅供每周后台攒料盒使用）
   * @param {number} sinceMs
   * @param {number} [limit]
   * @returns {import('../types.mjs').MessageRecord[]}
   */
  listRecentMessagesSince(sinceMs, limit = 120) {
    const rows = this.db
      .prepare(`
        SELECT id, session_id, role, content, created_at
        FROM messages
        WHERE created_at >= ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(sinceMs, limit);
    return /** @type {import('../types.mjs').MessageRecord[]} */ (rows);
  }

  // ==================== Weekly Material Stash (每周攒料盒) ====================

  /**
   * @param {string} weekKey
   * @returns {import('../types.mjs').MaterialStashRecord | null}
   */
  getMaterialStashByWeek(weekKey) {
    const row = /** @type {any} */ (
      this.db
        .prepare(`
          SELECT id, week_key, keywords_json, raw_fragments_json, note_file_path, created_at, updated_at
          FROM material_stash
          WHERE week_key = ?
        `)
        .get(weekKey)
    );
    if (!row) return null;
    return {
      id: String(row.id),
      week_key: String(row.week_key),
      keywords: JSON.parse(String(row.keywords_json || "[]")),
      raw_fragments: JSON.parse(String(row.raw_fragments_json || "[]")),
      note_file_path: String(row.note_file_path || ""),
      created_at: Number(row.created_at || 0),
      updated_at: Number(row.updated_at || 0),
    };
  }

  /**
   * @param {{
   *   weekKey: string,
   *   keywords: string[],
   *   rawFragments: string[],
   *   noteFilePath?: string,
   *   now?: number
   * }} input
   * @returns {import('../types.mjs').MaterialStashRecord}
   */
  upsertMaterialStash(input) {
    const now = input.now ?? Date.now();
    const existing = this.getMaterialStashByWeek(input.weekKey);
    const id = existing?.id || `stash_${crypto.randomUUID().slice(0, 12)}`;
    const createdAt = existing?.created_at || now;
    const kwJson = JSON.stringify(input.keywords || []);
    const fragJson = JSON.stringify(input.rawFragments || []);
    const notePath = String(input.noteFilePath || "");

    this.db
      .prepare(`
        INSERT INTO material_stash (id, week_key, keywords_json, raw_fragments_json, note_file_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(week_key) DO UPDATE SET
          keywords_json = excluded.keywords_json,
          raw_fragments_json = excluded.raw_fragments_json,
          note_file_path = excluded.note_file_path,
          updated_at = excluded.updated_at
      `)
      .run(id, input.weekKey, kwJson, fragJson, notePath, createdAt, now);

    return /** @type {import('../types.mjs').MaterialStashRecord} */ (
      this.getMaterialStashByWeek(input.weekKey)
    );
  }

  /**
   * @param {number} [limit]
   * @returns {import('../types.mjs').MaterialStashRecord[]}
   */
  listMaterialStashes(limit = 12) {
    const rows = /** @type {any[]} */ (
      this.db
        .prepare(`
          SELECT id, week_key, keywords_json, raw_fragments_json, note_file_path, created_at, updated_at
          FROM material_stash
          ORDER BY week_key DESC
          LIMIT ?
        `)
        .all(limit)
    );
    return rows.map((row) => ({
      id: String(row.id),
      week_key: String(row.week_key),
      keywords: JSON.parse(String(row.keywords_json || "[]")),
      raw_fragments: JSON.parse(String(row.raw_fragments_json || "[]")),
      note_file_path: String(row.note_file_path || ""),
      created_at: Number(row.created_at || 0),
      updated_at: Number(row.updated_at || 0),
    }));
  }

  // ==================== Memory Candidates (Local Approval Queue) ====================

  /**
   * 写入本地长期记忆候选队列（含标准化 dedup_key 去重保护，严禁重复插入）
   * @param {{
   *   id?: string,
   *   dedupKey?: string,
   *   kind: string,
   *   summary: string,
   *   sourceQuote: string,
   *   reason: string,
   *   createdAt?: number
   * }} input
   * @returns {{ inserted: boolean, candidate: import('../types.mjs').MemoryCandidateRecord }}
   */
  addMemoryCandidate(input) {
    const kind = String(input.kind || "").trim();
    const summary = String(input.summary || "").trim();
    const sourceQuote = String(input.sourceQuote || "").trim();
    const reason = String(input.reason || "").trim();

    if (!kind) throw new Error("memory_candidate requires non-empty kind");
    if (!summary) throw new Error("memory_candidate requires non-empty summary");
    if (!sourceQuote) throw new Error("memory_candidate requires non-empty sourceQuote");
    if (!reason) throw new Error("memory_candidate requires non-empty reason");

    const dedupKey = input.dedupKey
      ? normalizeDedupKey(kind, input.dedupKey)
      : normalizeDedupKey(kind, summary);
    const id = input.id || `cand_${crypto.randomUUID()}`;
    const createdAt = input.createdAt ?? Date.now();

    const res = this.db
      .prepare(`
        INSERT OR IGNORE INTO memory_candidates
          (id, dedup_key, kind, summary, source_quote, reason, status, created_at, reviewed_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
      `)
      .run(id, dedupKey, kind, summary, sourceQuote, reason, createdAt);

    const candidate = /** @type {import('../types.mjs').MemoryCandidateRecord} */ (
      this.db
        .prepare(`
          SELECT id, dedup_key, kind, summary, source_quote, reason, status, created_at, reviewed_at
          FROM memory_candidates
          WHERE dedup_key = ?
        `)
        .get(dedupKey)
    );

    return {
      inserted: Number(res.changes) > 0,
      candidate,
    };
  }

  /**
   * @param {{ status?: 'pending'|'approved'|'rejected'|'all', limit?: number }} [opts]
   * @returns {import('../types.mjs').MemoryCandidateRecord[]}
   */
  listMemoryCandidates(opts = {}) {
    const status = opts.status ?? "pending";
    const limit = opts.limit ?? 100;
    if (status === "all") {
      const rows = this.db
        .prepare(`
          SELECT id, dedup_key, kind, summary, source_quote, reason, status, created_at, reviewed_at
          FROM memory_candidates
          ORDER BY created_at ASC
          LIMIT ?
        `)
        .all(limit);
      return /** @type {import('../types.mjs').MemoryCandidateRecord[]} */ (rows);
    }
    const rows = this.db
      .prepare(`
        SELECT id, dedup_key, kind, summary, source_quote, reason, status, created_at, reviewed_at
        FROM memory_candidates
        WHERE status = ?
        ORDER BY created_at ASC
        LIMIT ?
      `)
      .all(status, limit);
    return /** @type {import('../types.mjs').MemoryCandidateRecord[]} */ (rows);
  }

  /**
   * @param {string} id
   * @returns {import('../types.mjs').MemoryCandidateRecord | null}
   */
  getMemoryCandidate(id) {
    const row = this.db
      .prepare(`
        SELECT id, dedup_key, kind, summary, source_quote, reason, status, created_at, reviewed_at
        FROM memory_candidates
        WHERE id = ?
      `)
      .get(id);
    return row
      ? /** @type {import('../types.mjs').MemoryCandidateRecord} */ (row)
      : null;
  }

  /**
   * 标记候选条目审阅结果（仅离线 admin 签批工具调用）
   * @param {string} id
   * @param {'approved'|'rejected'} status
   * @param {number} [reviewedAt]
   * @returns {boolean}
   */
  reviewMemoryCandidate(id, status, reviewedAt = Date.now()) {
    if (status !== "approved" && status !== "rejected") {
      throw new Error(`Invalid review status: ${status}`);
    }
    const res = this.db
      .prepare(`
        UPDATE memory_candidates
        SET status = ?, reviewed_at = ?
        WHERE id = ? AND status = 'pending'
      `)
      .run(status, reviewedAt, id);
    return Number(res.changes) > 0;
  }

  /**
   * 查询指定用户最近一次助手开口（role = 'assistant'）的时间戳（纯只读，零 Schema 变更）
   * @param {string} userId
   * @returns {number}
   */
  getLastAssistantMessageAt(userId) {
    if (!userId) return 0;
    const row = /** @type {{ ts?: number | null } | undefined} */ (
      this.db
        .prepare(`
          SELECT MAX(m.created_at) AS ts
          FROM messages m
          INNER JOIN sessions s ON s.session_id = m.session_id
          WHERE s.user_id = ? AND m.role = 'assistant'
        `)
        .get(userId)
    );
    const ts = Number(row?.ts || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : 0;
  }
}
