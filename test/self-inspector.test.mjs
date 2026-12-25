// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SelfInspector,
  InMemoryLogBuffer,
  PromptSnapshotStore,
  redactSensitiveData,
  redactSensitiveString,
  DEFAULT_INSPECT_CHARS,
  MAX_INSPECT_CHARS,
  DEFAULT_LOGS_LIMIT,
  MAX_LOGS_LIMIT,
  DEFAULT_DB_TABLE_LIMIT,
  MAX_DB_TABLE_LIMIT,
  DEFAULT_SOURCE_READ_LINES,
  MAX_SOURCE_READ_LINES,
  MAX_IN_MEMORY_LOGS,
  MAX_CHAT_PROMPT_SNAPSHOTS,
  MAX_WAKE_PROMPT_SNAPSHOTS,
} from "../src/core/self-inspector.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { WakeLoopWorker } from "../src/worker/wake-loop.mjs";
import { LlmRouter } from "../src/llm/router.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function makeTmpProject() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xc-self-inspect-"));
  fs.mkdirSync(path.join(tmpRoot, "src", "core"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "tools"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "config"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "data", "cleared-backups"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "logs"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "node_modules", "fake-pkg"), { recursive: true });

  fs.writeFileSync(
    path.join(tmpRoot, "package.json"),
    JSON.stringify({ name: "xiangchu-agent", version: "0.2.19" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "src", "core", "demo.mjs"),
    [
      "// line 1",
      "export const GREETING = 'hello-self-inspector';",
      "export const FAKE_TOKEN_EXAMPLE = 'sk-abcdefgh12345678';",
      "export function add(a, b) {",
      "  return a + b;",
      "}",
    ].join("\n"),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "tools", "helper.mjs"),
    "export const TOOL_TAG = 'helper-tool';\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "node_modules", "fake-pkg", "index.js"),
    "module.exports = 'should-be-skipped';\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "config", "host-manual.md"),
    "# Host Manual\n- Line 2\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "config", "lorebook.json"),
    JSON.stringify([{ id: "l1", name: "测试词条", keywords: ["喝茶"], content: "泡壶乌龙" }], null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "config", "few-shots.json"),
    JSON.stringify([{ user: "你好", assistant: "在呢" }], null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "config", "persona-core.md"),
    "# Persona Core\n助手\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, ".env"),
    "OPENAI_API_KEY=sk-supersecret1234567890\nEMPTY_VAR=\nFEISHU_APP_SECRET=topsecretvalue\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "config", "browser.env"),
    "CDP_TOKEN=secret-cdp-token-999\nBROWSER_PROFILE=default\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "data", "webchat.token"),
    "raw-webchat-token-never-expose-123456\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "data", "cleared-backups", "old.txt"),
    "cleared-backup-secret-memory\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "data", "upgrade-state.json"),
    JSON.stringify({ version: "0.2.19", authToken: "must-redact" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(tmpRoot, "logs", "upgrade.log"),
    [
      "2026-12-18 10:00:00 upgrade started Bearer eyJhbGciOiJIUzI1NiJ9.secret",
      "2026-12-18 10:00:05 upgrade ok v0.2.19",
    ].join("\n"),
    "utf8"
  );

  return tmpRoot;
}

test("1. SelfInspector manifest, source_list/search/read pagination, path traversal & cleared-backups blocking", () => {
  const tmpRoot = makeTmpProject();
  const store = new SessionStore(":memory:");
  try {
    const inspector = new SelfInspector({
      projectRoot: tmpRoot,
      store,
      forbiddenExternalPaths: ["/opt/other-app", "workspace"],
      getRuntimeConfig: () => /** @type {any} */ ({
        models: { chat: { model: "mock", apiKey: "sk-1234567890abcdef" } },
      }),
    });

    // manifest lists forbidden external workspaces & private three-piece workspace
    const manifest = inspector.inspect({ action: "manifest" });
    assert.equal(manifest.ok, true);
    assert.equal(manifest.readOnly, true);
    assert.equal(manifest.defaultMaxChars, DEFAULT_INSPECT_CHARS);
    assert.equal(manifest.maxChars, MAX_INSPECT_CHARS);
    assert.equal(manifest.version, "0.2.19");
    assert.equal(manifest.schemaVersion, SCHEMA_VERSION);
    assert.ok(manifest.mountedMainTools.includes("inspect_self"));
    assert.ok(
      manifest.forbiddenTargets.some((t) => String(t).includes("私有三件套"))
    );
    assert.ok(
      manifest.forbiddenTargets.some((t) => String(t).includes("外部工作区与其他进程目录"))
    );

    // source_list skips node_modules / data / .env
    const listRes = inspector.inspect({ action: "source_list" });
    assert.equal(listRes.ok, true);
    const paths = listRes.files.map((f) => f.path);
    assert.ok(paths.includes("package.json"));
    assert.ok(paths.includes("src/core/demo.mjs"));
    assert.ok(paths.includes("tools/helper.mjs"));
    assert.equal(paths.some((p) => p.includes("node_modules")), false);
    assert.equal(paths.some((p) => p.includes(".env")), false);
    assert.equal(paths.some((p) => p.includes("cleared-backups")), false);

    // source_search finds keyword and redacts sk-*
    const searchRes = inspector.inspect({ action: "source_search", query: "FAKE_TOKEN" });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.matches.length, 1);
    assert.equal(searchRes.matches[0].file, "src/core/demo.mjs");
    assert.equal(searchRes.matches[0].line, 3);
    assert.equal(searchRes.matches[0].text.includes("sk-abcdefgh12345678"), false);
    assert.ok(searchRes.matches[0].text.includes("[REDACTED]"));

    // source_read returns numbered lines with pagination
    const readRes = inspector.inspect({
      action: "source_read",
      path: "src/core/demo.mjs",
      startLine: 1,
      endLine: 3,
    });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.startLine, 1);
    assert.equal(readRes.endLine, 3);
    assert.equal(readRes.hasMore, true);
    assert.equal(readRes.nextLine, 4);
    assert.ok(readRes.content.includes("1: // line 1"));
    assert.ok(readRes.content.includes("2: export const GREETING"));
    assert.equal(readRes.content.includes("sk-abcdefgh12345678"), false);

    // Path traversal, external workspaces, private workspace & forbidden targets hard-blocked
    const traversal = inspector.inspect({ action: "source_read", path: "../etc/passwd" });
    assert.equal(traversal.ok, false);
    const optDsh = inspector.inspect({ action: "source_read", path: "/opt/other-app/secret.mjs" });
    assert.equal(optDsh.ok, false);
    const extWs = inspector.inspect({ action: "source_read", path: "workspace/diary.md" });
    assert.equal(extWs.ok, false);
    const privWs = inspector.inspect({ action: "source_read", path: "private-workspace/notebook.md" });
    assert.equal(privWs.ok, false);
    const cleared = inspector.inspect({
      action: "source_read",
      path: "data/cleared-backups/old.txt",
    });
    assert.equal(cleared.ok, false);
    const envRead = inspector.inspect({ action: "source_read", path: ".env" });
    assert.equal(envRead.ok, false);

    // source_read default 80 lines & hard cap 160 lines
    const bigLines = Array.from({ length: 220 }, (_, i) => `const v${i + 1} = ${i + 1};`).join("\n");
    fs.writeFileSync(path.join(tmpRoot, "src", "core", "big.mjs"), bigLines, "utf8");
    const defaultSlice = inspector.inspect({ action: "source_read", path: "src/core/big.mjs", maxChars: 6000 });
    assert.equal(defaultSlice.ok, true);
    assert.equal(defaultSlice.endLine, DEFAULT_SOURCE_READ_LINES);
    const cappedSlice = inspector.inspect({
      action: "source_read",
      path: "src/core/big.mjs",
      startLine: 1,
      endLine: 220,
      maxChars: 6000,
    });
    assert.equal(cappedSlice.ok, true);
    assert.ok(cappedSlice.endLine <= MAX_SOURCE_READ_LINES);
  } finally {
    store.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("2. SelfInspector config recursive redaction & hard-blocking of .env / *.token / browser.env raw contents", () => {
  const tmpRoot = makeTmpProject();
  try {
    const inspector = new SelfInspector({
      projectRoot: tmpRoot,
      getRuntimeConfig: () => /** @type {any} */ ({
        models: {
          chat: {
            model: "deepseek-chat",
            apiKey: "sk-live-secret-99999999",
            headers: {
              Authorization: "Bearer super-secret-jwt",
              Cookie: "sid=abc123",
            },
          },
        },
        feishu: {
          appSecret: "feishu-secret-val",
          verificationToken: "verify-tok-val",
        },
        nested: {
          password: "my-password",
          auth: { user: "admin" },
          credential: "cred-val",
          note: "use Basic dXNlcjpwYXNz or sk-inline12345678",
        },
      }),
    });

    // Recursive redaction on runtime.json
    const rt = inspector.inspect({ action: "config", path: "runtime.json" });
    assert.equal(rt.ok, true);
    const serializedRt = JSON.stringify(rt);
    assert.equal(serializedRt.includes("sk-live-secret"), false);
    assert.equal(serializedRt.includes("super-secret-jwt"), false);
    assert.equal(serializedRt.includes("sid=abc123"), false);
    assert.equal(serializedRt.includes("feishu-secret-val"), false);
    assert.equal(serializedRt.includes("verify-tok-val"), false);
    assert.equal(serializedRt.includes("my-password"), false);
    assert.equal(serializedRt.includes("dXNlcjpwYXNz"), false);
    assert.equal(serializedRt.includes("sk-inline12345678"), false);
    assert.equal(rt.config.models.chat.apiKey, "[REDACTED]");
    assert.equal(rt.config.nested.auth, "[REDACTED]");

    // Hard block .env / *.token / browser.env raw content
    const envBlocked = inspector.inspect({ action: "config", path: ".env" });
    assert.equal(envBlocked.ok, false);
    assert.equal(envBlocked.blocked, true);
    assert.equal(JSON.stringify(envBlocked).includes("sk-supersecret1234567890"), false);
    assert.equal(envBlocked.metadata.exists, true);
    assert.deepEqual(envBlocked.metadata.configuredKeys, ["FEISHU_APP_SECRET", "OPENAI_API_KEY"]);
    assert.deepEqual(envBlocked.metadata.unsetKeys, ["EMPTY_VAR"]);

    const tokenBlocked = inspector.inspect({ action: "config", path: "data/webchat.token" });
    assert.equal(tokenBlocked.ok, false);
    assert.equal(tokenBlocked.blocked, true);
    assert.equal(JSON.stringify(tokenBlocked).includes("raw-webchat-token"), false);

    const browserEnvBlocked = inspector.inspect({ action: "config", path: "config/browser.env" });
    assert.equal(browserEnvBlocked.ok, false);
    assert.equal(browserEnvBlocked.blocked, true);
    assert.equal(JSON.stringify(browserEnvBlocked).includes("secret-cdp-token-999"), false);
    assert.deepEqual(browserEnvBlocked.metadata.configuredKeys, ["BROWSER_PROFILE", "CDP_TOKEN"]);

    // env_meta returns only existence, size, and key names
    const envMeta = inspector.inspect({ action: "config", path: "env_meta" });
    assert.equal(envMeta.ok, true);
    assert.equal(envMeta.dotEnv.exists, true);
    assert.equal(envMeta.webchatFile.exists, true);
    assert.equal(JSON.stringify(envMeta).includes("sk-supersecret"), false);
    assert.equal(JSON.stringify(envMeta).includes("raw-webchat-token"), false);

    // cleared-backups hard blocked in config too
    const clearedCfg = inspector.inspect({ action: "config", path: "data/cleared-backups/old.txt" });
    assert.equal(clearedCfg.ok, false);
    assert.equal(clearedCfg.blocked, true);

    // upgrade-state.json redacted
    const upg = inspector.inspect({ action: "config", path: "upgrade-state.json" });
    assert.equal(upg.ok, true);
    assert.equal(upg.content.includes("must-redact"), false);
    assert.ok(upg.content.includes("[REDACTED]"));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("3. SelfInspector db_schema / db_table whitelist read-only & active session rollover progress", () => {
  const store = new SessionStore(":memory:");
  const now = Date.now();
  try {
    const sess = store.createSession("u-db", now);
    store.appendMessage(sess.session_id, "user", "第一句测试", now);
    store.appendMessage(sess.session_id, "assistant", "收到啦", now + 1000);
    store.updateSessionMetrics(sess.session_id, {
      promptTokens: 35000,
      incrementTurn: true,
      now: now + 1000,
    });
    store.addFragment("刚泡了一壶茶", now);

    const inspector = new SelfInspector({
      projectRoot: PROJECT_ROOT,
      store,
      getRuntimeConfig: () => /** @type {any} */ ({
        rollover: { softPromptTokens: 70000, hardTurnCap: 100, idleMinutesAfterSoft: 20 },
      }),
    });

    const schema = inspector.inspect({ action: "db_schema" }, { userId: "u-db" });
    assert.equal(schema.ok, true);
    assert.equal(schema.schemaVersion, 8);
    assert.ok(schema.tables.some((t) => t.name === "fragments"));
    assert.equal(schema.rolloverProgress.turnCount, 1);
    assert.equal(schema.rolloverProgress.lastPromptTokens, 35000);
    assert.equal(schema.rolloverProgress.softPromptTokens, 70000);

    const fragRes = inspector.inspect({ action: "db_table", table: "fragments" }, { userId: "u-db" });
    assert.equal(fragRes.ok, true);
    assert.equal(fragRes.total, 1);
    assert.equal(fragRes.limit, DEFAULT_DB_TABLE_LIMIT);
    assert.equal(fragRes.rows[0].content, "刚泡了一壶茶");

    // db_table limit hard-capped at 30
    const cappedFrag = inspector.inspect(
      { action: "db_table", table: "fragments", limit: 999 },
      { userId: "u-db" }
    );
    assert.equal(cappedFrag.ok, true);
    assert.equal(cappedFrag.limit, MAX_DB_TABLE_LIMIT);

    // messages & sessions return summary counts + time ranges + rolloverProgress ONLY (ZERO chat body!)
    const msgRes = inspector.inspect({ action: "db_table", table: "messages" }, { userId: "u-db" });
    assert.equal(msgRes.ok, true);
    assert.equal(msgRes.summaryOnly, true);
    assert.equal(msgRes.total, 2);
    assert.equal(msgRes.userMessageCount, 1);
    assert.equal(msgRes.assistantMessageCount, 1);
    assert.equal(msgRes.rows, undefined);
    assert.equal(JSON.stringify(msgRes).includes("第一句测试"), false);
    assert.equal(JSON.stringify(msgRes).includes("收到啦"), false);

    const sessRes = inspector.inspect({ action: "db_table", table: "sessions" }, { userId: "u-db" });
    assert.equal(sessRes.ok, true);
    assert.equal(sessRes.summaryOnly, true);
    assert.equal(sessRes.total, 1);
    assert.equal(sessRes.activeSessionCount, 1);
    assert.equal(sessRes.rows, undefined);
    assert.equal(sessRes.rolloverProgress.turnCount, 1);

    // Non-whitelisted table / SQL injection blocked
    const badTable = inspector.inspect({ action: "db_table", table: "processed_events" });
    assert.equal(badTable.ok, false);
    const sqlInj = inspector.inspect({ action: "db_table", table: "fragments; DROP TABLE sessions;" });
    assert.equal(sqlInj.ok, false);
  } finally {
    store.close();
  }
});

test("4. SelfInspector InMemoryLogBuffer 500 cap, redaction, upgrade.log tail, and prompt_snapshot 3 chat + 5 wake", () => {
  const tmpRoot = makeTmpProject();
  try {
    const logBuffer = new InMemoryLogBuffer({
      maxEntries: MAX_IN_MEMORY_LOGS,
      forbiddenExternalPaths: ["/opt/other-app", "workspace"],
    });
    for (let i = 0; i < 520; i += 1) {
      logBuffer.push({
        level: i % 10 === 0 ? "error" : "info",
        tag: "wake-loop/tick",
        message: `tick #${i} key=sk-secretkey1234567890 Bearer tok_${i}`,
      });
    }
    const snapshotStore = new PromptSnapshotStore();
    for (let i = 1; i <= 5; i += 1) {
      snapshotStore.recordChat({
        eventId: `ev-${i}`,
        depth2Text: `depth2 turn ${i} Bearer mysecret${i}`,
        historyAnchors: [`[12-18 10:0${i} · 距上一条 20 分]`],
        lorebookTriggered: [`entry-${i}`],
        memoryCount: 1,
        memoryIds: [`mem_${i}`],
      });
    }
    for (let i = 1; i <= 7; i += 1) {
      snapshotStore.recordWake({
        at: 1000 * i,
        wakeSource: "auto",
        contextFields: { consecutiveSilentCount: i },
        modelOutput: { action: "SILENT", next_wake_minutes: 60, reason: `r${i}` },
      });
    }

    const inspector = new SelfInspector({
      projectRoot: tmpRoot,
      logBuffer,
      snapshotStore,
    });

    // logs default limit=15, hard cap=50, default maxChars=2500, strips note/chat/diary body & external paths
    logBuffer.push({
      level: "info",
      tag: "wake-loop/tick",
      fields: {
        outcome: "note",
        note: "PRIVATE_NOTE_SHOULD_NEVER_APPEAR",
        diary: "PRIVATE_DIARY_SHOULD_NEVER_APPEAR",
        userText: "CHAT_BODY_SHOULD_NEVER_APPEAR",
      },
    });
    logBuffer.push({
      level: "warn",
      tag: "host",
      message: 'checked /opt/other-app/agent and workspace/secret.md {"note":"INLINE_NOTE_SECRET"}',
    });

    const defaultLogs = inspector.inspect({ action: "logs" });
    assert.equal(defaultLogs.ok, true);
    assert.equal(defaultLogs.limit, DEFAULT_LOGS_LIMIT);
    assert.equal(defaultLogs.bufferedCount, MAX_IN_MEMORY_LOGS);
    assert.ok(defaultLogs.sinceBootAt > 0);
    assert.ok(JSON.stringify(defaultLogs).length <= DEFAULT_INSPECT_CHARS);
    const defaultLogsStr = JSON.stringify(defaultLogs);
    assert.equal(defaultLogsStr.includes("PRIVATE_NOTE_SHOULD_NEVER_APPEAR"), false);
    assert.equal(defaultLogsStr.includes("PRIVATE_DIARY_SHOULD_NEVER_APPEAR"), false);
    assert.equal(defaultLogsStr.includes("CHAT_BODY_SHOULD_NEVER_APPEAR"), false);
    assert.equal(defaultLogsStr.includes("INLINE_NOTE_SECRET"), false);
    assert.equal(defaultLogsStr.includes("/opt/other-app/agent"), false);
    assert.equal(defaultLogsStr.includes("workspace/secret.md"), false);

    const logsRes = inspector.inspect({ action: "logs", level: "error", limit: 10 });
    assert.equal(logsRes.ok, true);
    assert.equal(JSON.stringify(logsRes).includes("sk-secretkey1234567890"), false);
    assert.equal(JSON.stringify(logsRes).includes("Bearer tok_"), false);

    const cappedLogs = inspector.inspect({ action: "logs", limit: 200, maxChars: 6000 });
    assert.equal(cappedLogs.ok, true);
    assert.equal(cappedLogs.limit, MAX_LOGS_LIMIT);

    const upgLog = inspector.inspect({ action: "logs", kind: "upgrade" });
    assert.equal(upgLog.ok, true);
    assert.equal(upgLog.exists, true);
    assert.ok(upgLog.content.includes("upgrade ok v0.2.19"));
    assert.equal(upgLog.content.includes("eyJhbGciOiJIUzI1NiJ9"), false);

    // prompt_snapshot defaults to latest 1 turn (index=0), flips via index, stores 3 chat + 5 wake
    const snapLatest = inspector.inspect({ action: "prompt_snapshot", kind: "all" });
    assert.equal(snapLatest.ok, true);
    assert.equal(snapLatest.chatCount, MAX_CHAT_PROMPT_SNAPSHOTS);
    assert.equal(snapLatest.wakeCount, MAX_WAKE_PROMPT_SNAPSHOTS);
    assert.equal(snapLatest.chat.length, 1);
    assert.equal(snapLatest.chat[0].eventId, "ev-5");
    assert.equal(JSON.stringify(snapLatest.chat).includes("mysecret"), false);
    assert.equal(snapLatest.wake.length, 1);
    assert.equal(snapLatest.wake[0].modelOutput.reason, "r7");

    const snapPrev = inspector.inspect({ action: "prompt_snapshot", kind: "chat", index: 2 });
    assert.equal(snapPrev.ok, true);
    assert.equal(snapPrev.chat.length, 1);
    assert.equal(snapPrev.chat[0].eventId, "ev-3");

    // Hard 6000-char cap even when requesting maxChars: 99999
    const bigRes = inspector.inspect({ action: "logs", limit: 50, maxChars: 99999 });
    assert.ok(JSON.stringify(bigRes).length <= MAX_INSPECT_CHARS);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("5. redactSensitiveData & redactSensitiveString cover all required key and string patterns", () => {
  const input = {
    api_key: "a",
    apiKey: "b",
    token: "c",
    secret: "d",
    password: "e",
    cookie: "f",
    authorization: "g",
    auth: "h",
    credential: "i",
    bearer: "j",
    safe: "hello sk-1234567890abcd Bearer abc.def Basic ZGF0YQ==",
  };
  const out = redactSensitiveData(input);
  for (const k of [
    "api_key",
    "apiKey",
    "token",
    "secret",
    "password",
    "cookie",
    "authorization",
    "auth",
    "credential",
    "bearer",
  ]) {
    assert.equal(out[k], "[REDACTED]", `expected key ${k} to be redacted`);
  }
  assert.equal(out.safe, "hello [REDACTED] Bearer [REDACTED] Basic [REDACTED]");
  assert.equal(redactSensitiveString("Bearer xyz123"), "Bearer [REDACTED]");
});
