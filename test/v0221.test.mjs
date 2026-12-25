// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import {
  LightweightMcpBus,
  resolveWhitelistedReadPath,
} from "../src/butler/mcp-bus.mjs";
import {
  SelfInspector,
  InMemoryLogBuffer,
} from "../src/core/self-inspector.mjs";
import { runDoctor } from "../tools/doctor.mjs";
import { packSoul } from "../tools/pack-soul.mjs";
import { restoreSoul, isEncryptedSoulBundle } from "../tools/restore-soul.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

/**
 * 启动极简 NDJSON Unix Socket mock 服务端（仅测试记忆只读调用链路）
 * @param {(method: string, params: Record<string, any>) => { ok?: boolean, result?: any, error?: { message: string } }} handler
 */
async function startMockMemoryServer(handler) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-mem-v0221-"));
  const socketPath =
    process.platform === "win32"
      ? `\\\\.\\pipe\\xc-mem-v0221-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      : path.join(tmpDir, "mem.sock");
  const tokenFile = path.join(tmpDir, "ro.token");
  fs.writeFileSync(tokenFile, "ro-test-token", "utf8");

  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === "hello") {
          sock.write(JSON.stringify({ id: msg.id, ok: true, result: { ok: true } }) + "\n");
          continue;
        }
        const reply = handler(msg.method, msg.params || {});
        if (reply.error) {
          sock.write(JSON.stringify({ id: msg.id, ok: false, error: reply.error }) + "\n");
        } else {
          sock.write(JSON.stringify({ id: msg.id, ok: true, result: reply.result }) + "\n");
        }
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  return {
    socketPath,
    tokenFile,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("1. v0.2.21 archives/: relative/absolute normalization, strict traversal/symlink/private blocks, recursive listing, and 15KB full read", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0221-arch-"));
  const sharedDir = path.join(tmpRoot, "shared");
  const butlerReadDir = path.join(sharedDir, "butler-read");
  const archivesDir = path.join(butlerReadDir, "archives");
  const nestedDir = path.join(archivesDir, "2026-12", "open-source");
  const clearedDir = path.join(butlerReadDir, "cleared-backups");
  const outsideFile = path.join(tmpRoot, "outside-secret.md");
  const privateDir = path.join(tmpRoot, "private-ws");
  const diaryDir = path.join(privateDir, "日记");
  const releaseCwd = path.join(tmpRoot, "releases", "0.2.21");

  try {
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(clearedDir, { recursive: true });
    fs.mkdirSync(diaryDir, { recursive: true });
    fs.mkdirSync(releaseCwd, { recursive: true });

    const topArchive = path.join(archivesDir, "00-index.md");
    const nestedArchive = path.join(nestedDir, "release-notes.md");
    const long14kbText = "中文存档内容示例。".repeat(480) + "A".repeat(400) + "【文末标记】";
    fs.writeFileSync(topArchive, "# Top Index\n", "utf8");
    fs.writeFileSync(nestedArchive, long14kbText, "utf8");
    fs.writeFileSync(path.join(clearedDir, "deleted-backup.md"), "SHOULD_NEVER_READ", "utf8");
    fs.writeFileSync(outsideFile, "OUTSIDE_SECRET", "utf8");
    fs.writeFileSync(path.join(diaryDir, "2026-12.md"), "PRIVATE_DIARY_SECRET", "utf8");

    // Attempt symlink escape inside archives/
    const symlinkPath = path.join(archivesDir, "escape-link.md");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch {
      // Windows without symlink privilege
    }

    const privateWs = new PrivateWorkspace({
      getConfig: () => ({ dir: privateDir, sharedWorkspaceReadOnly: true }),
      projectRoot: releaseCwd,
    });

    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({
        enabled: true,
        allowedReadDirs: [butlerReadDir],
        inboxDir: path.join(tmpRoot, "inbox"),
        outputDir: path.join(tmpRoot, "out"),
      }),
      privateWorkspace: privateWs,
      projectRoot: releaseCwd,
    });

    const ctx = {
      attachments: [],
      outputDir: path.join(tmpRoot, "out"),
      allowedReadDirs: bus.getAllowedReadDirs(),
    };

    // Absolute, shared/butler-read/..., butler-read/..., archives/... all succeed
    for (const p of [
      nestedArchive,
      "shared/butler-read/archives/2026-12/open-source/release-notes.md",
      "butler-read/archives/2026-12/open-source/release-notes.md",
      "archives/2026-12/open-source/release-notes.md",
    ]) {
      const res = await bus.callTool("parse_document", { path: p }, ctx);
      assert.equal(res.ok, true, `Expected path to succeed: ${p}`);
      assert.ok(res.content.includes("【文末标记】"), `Expected full un-truncated read for ${p}`);
    }

    // Paging offset still works
    const pagedRes = await bus.callTool(
      "parse_document",
      {
        path: "shared/butler-read/archives/2026-12/open-source/release-notes.md",
        offset: 100,
        maxChars: 300,
      },
      ctx
    );
    assert.equal(pagedRes.ok, true);
    assert.match(pagedRes.content, /第 101~400 字/);

    // Hard rejections: traversal `..`, cleared-backups, private dir, escaping symlink
    for (const badPath of [
      "shared/butler-read/archives/../../outside-secret.md",
      "shared/butler-read/archives/../archives/00-index.md",
      "butler-read/cleared-backups/deleted-backup.md",
      path.join(clearedDir, "deleted-backup.md"),
      path.join(diaryDir, "2026-12.md"),
      ...(symlinkCreated ? [symlinkPath, "shared/butler-read/archives/escape-link.md"] : []),
    ]) {
      const res = await bus.callTool("parse_document", { path: badPath }, ctx);
      assert.equal(res.ok, false, `Expected security block for: ${badPath}`);
    }
    assert.equal(resolveWhitelistedReadPath(path.join(archivesDir, "..", "outside-secret.md"), [butlerReadDir]), null);

    // Recursive listing reveals nested archive files while excluding cleared-backups & symlink escapes
    const listRes = await bus.callTool("list_whitelist_files", {}, ctx);
    assert.equal(listRes.ok, true);
    assert.ok(listRes.content.includes("00-index.md"));
    assert.ok(listRes.content.includes("release-notes.md"));
    assert.equal(listRes.content.includes("deleted-backup.md"), false);
    assert.equal(listRes.content.includes("escape-link.md"), false);
    assert.equal(listRes.content.includes("2026-12.md"), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("2. v0.2.21 read-only memory direct ID lookup: get_memory, recall_memory ID routing, and clear fallback when get RPC unsupported", async () => {
  // Case A: server supports `get` RPC
  const serverWithGet = await startMockMemoryServer((method, params) => {
    if (method === "get") {
      if (Number(params.id) === 62) {
        return {
          result: {
            id: 62,
            date: "2026-12-18",
            title: "开源复盘存档指针",
            source: "shared/butler-read/archives/2026-12/open-source/release-notes.md",
            body: "这是第 62 条记忆的完整原文详情。",
          },
        };
      }
      return { result: { found: false } };
    }
    if (method === "recall") {
      return { result: { items: [] } };
    }
    return { error: { message: `unknown method: ${method}` } };
  });

  try {
    const client = new ReadOnlyMemoryClient({
      mode: "read_only",
      protocol: "ndjson",
      clientId: "xiangchu-agent",
      socketPath: serverWithGet.socketPath,
      tokenFile: serverWithGet.tokenFile,
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
      timeoutMs: 1500,
      budgetTokens: 2800,
      limit: 2,
      minRecallScore: 0.45,
    });
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true }),
      memoryClient: client,
    });
    const ctx = { attachments: [], outputDir: os.tmpdir(), allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    assert.ok(tools.some((t) => t.function.name === "get_memory"));

    // Direct get_memory
    const gmRes = await bus.callTool("get_memory", { id: "62" }, ctx);
    assert.equal(gmRes.ok, true);
    assert.match(gmRes.content, /ID:62/);
    assert.match(gmRes.content, /第 62 条记忆的完整原文详情/);

    // recall_memory with ID-like query routes cleanly to get_memory
    const rmRoute = await bus.callTool("recall_memory", { query: "#62" }, ctx);
    assert.equal(rmRoute.ok, true);
    assert.match(rmRoute.content, /第 62 条记忆的完整原文详情/);

    // Truly missing ID reports explicitly verified non-existence
    const missRes = await bus.callTool("get_memory", { id: "999" }, ctx);
    assert.equal(missRes.ok, true);
    assert.match(missRes.content, /不存在该 ID/);
  } finally {
    await serverWithGet.close();
  }

  // Case B: server does NOT support `get` RPC -> catalog metadata fallback or explicit error (never silent empty!)
  const serverNoGet = await startMockMemoryServer((method) => {
    if (method === "get") {
      return { error: { message: "unknown method: get" } };
    }
    if (method === "list") {
      return {
        result: {
          total: 1,
          items: [
            {
              id: 62,
              date: "2026-12-18",
              title: "开源复盘存档指针",
              source: "shared/butler-read/archives/2026-12/open-source/release-notes.md",
            },
          ],
        },
      };
    }
    return { error: { message: `unknown method: ${method}` } };
  });

  try {
    const client = new ReadOnlyMemoryClient({
      mode: "read_only",
      protocol: "ndjson",
      clientId: "xiangchu-agent",
      socketPath: serverNoGet.socketPath,
      tokenFile: serverNoGet.tokenFile,
      owner: "assistant",
      namespace: "personal",
      persona: "assistant",
      timeoutMs: 1500,
      budgetTokens: 2800,
      limit: 2,
      minRecallScore: 0.45,
    });
    const foundMeta = await client.getMemoryById(62);
    assert.equal(foundMeta.ok, true);
    assert.equal(foundMeta.found, true);
    assert.equal(foundMeta.catalogOnly, true);
    assert.equal(foundMeta.record?.source, "shared/butler-read/archives/2026-12/open-source/release-notes.md");

    const unknownMissing = await client.getMemoryById(777);
    assert.equal(unknownMissing.ok, false);
    assert.equal(unknownMissing.unsupported, true);
    assert.match(unknownMissing.reason || "", /切勿误判|无法仅凭此确认/);
  } finally {
    await serverNoGet.close();
  }
});

test("3. v0.2.21 doctor.mjs pointer check (WARN skip, PASS valid, WARN dead link) & inspect_self(logs) cooldown folding", async () => {
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0221-doc-"));
  try {
    fs.mkdirSync(path.join(tmpProj, "config"), { recursive: true });
    fs.mkdirSync(path.join(tmpProj, "data"), { recursive: true });
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "runtime.json.example"),
      path.join(tmpProj, "config", "runtime.json")
    );

    const commonEnv = {
      CHAT_API_BASE: "https://api.example.com/v1",
      CHAT_API_KEY: "sk-test",
      CHAT_MODEL: "gpt-4o-mini",
      FEISHU_ENABLED: "false",
    };

    // 3a. Disabled memory & no local archives -> WARN skipped, non-blocking
    const skipReport = await runDoctor({
      projectRoot: tmpProj,
      env: { ...commonEnv, XIANGCHU_MEM_BACKEND: "disabled" },
      probeNetFn: async () => ({ reachable: false, error: "offline" }),
      probeHttpFn: async () => ({ reachable: false, error: "offline" }),
    });
    assert.equal(skipReport.ok, true);
    const skipCheck = skipReport.checks.find((c) => c.id === "archives.pointer_integrity");
    assert.equal(skipCheck?.status, "WARN");
    assert.match(skipCheck?.message || "", /Skipped/i);

    // 3b. Valid archive pointer -> PASS
    const archRoot = path.join(tmpProj, "shared", "butler-read");
    const archSub = path.join(archRoot, "archives", "2026-12");
    fs.mkdirSync(archSub, { recursive: true });
    fs.writeFileSync(path.join(archSub, "ok.md"), "# ok\n", "utf8");

    const passReport = await runDoctor({
      projectRoot: tmpProj,
      env: commonEnv,
      archiveBaseDirs: [archRoot],
      memoryListFn: async () => ({
        ok: true,
        total: 1,
        sourceMethod: "list",
        items: [{ id: "62", source: "shared/butler-read/archives/2026-12/ok.md" }],
      }),
      probeNetFn: async () => ({ reachable: true }),
      probeHttpFn: async () => ({ reachable: true, status: 200 }),
    });
    assert.equal(passReport.ok, true);
    const passCheck = passReport.checks.find((c) => c.id === "archives.pointer_integrity");
    assert.equal(passCheck?.status, "PASS");

    // 3c. Dead archive pointer -> WARN with explicit dead pointer detail
    const deadReport = await runDoctor({
      projectRoot: tmpProj,
      env: commonEnv,
      archiveBaseDirs: [archRoot],
      memoryListFn: async () => ({
        ok: true,
        total: 2,
        sourceMethod: "list",
        items: [
          { id: "62", source: "shared/butler-read/archives/2026-12/ok.md" },
          { id: "63", source: "shared/butler-read/archives/2026-12/missing.md" },
        ],
      }),
      probeNetFn: async () => ({ reachable: true }),
      probeHttpFn: async () => ({ reachable: true, status: 200 }),
    });
    assert.equal(deadReport.ok, true);
    const deadCheck = deadReport.checks.find((c) => c.id === "archives.pointer_integrity");
    assert.equal(deadCheck?.status, "WARN");
    assert.match(deadCheck?.message || "", /missing\.md/);
    assert.equal(deadCheck?.detail?.deadCount, 1);

    // 3d. inspect_self(logs) folds consecutive cooldown_skip entries so default 15 window stays clear
    const logBuf = new InMemoryLogBuffer();
    const mkTs = (hh, mm) => new Date(2026, 11, 19, hh, mm, 0).getTime();
    logBuf.push({ ts: mkTs(10, 0), level: "info", tag: "boot", message: "service started" });
    for (let i = 0; i < 20; i += 1) {
      logBuf.push({
        ts: mkTs(10, 1 + i),
        level: "info",
        tag: "wake-loop/tick",
        fields: { outcome: "cooldown_skip", reason: "冷却中" },
      });
    }
    logBuf.push({ ts: mkTs(10, 30), level: "info", tag: "wake-loop/tick", fields: { outcome: "spoken" } });

    const inspector = new SelfInspector({ projectRoot: tmpProj, logBuffer: logBuf });
    const logsRes = inspector.inspect({ action: "logs" });
    assert.equal(logsRes.ok, true);
    assert.equal(logsRes.rawTotalMatched, 22);
    assert.equal(logsRes.totalMatched, 3);
    assert.equal(logsRes.foldedCount, 19);
    assert.equal(logsRes.items.length, 3);
    assert.equal(logsRes.items[0].tag, "wake-loop/tick");
    assert.equal(logsRes.items[1].folded, true);
    assert.equal(logsRes.items[1].count, 20);
    assert.equal(logsRes.items[1].summary, "10:01–10:20 冷却跳过 20 次（未进模型）");
    assert.equal(logsRes.items[2].message, "service started");
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test("4. v0.2.21 pack-soul & restore-soul: encrypted & plaintext round-trip, private trio separation, wrong passphrase, tampering, schema mismatch, non-empty target refusal", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0221-soul-"));
  const srcRoot = path.join(tmpBase, "src");
  const privRoot = path.join(tmpBase, "private-ws");
  const outEnc = path.join(tmpBase, "soul-backup.xcsoul");
  const outPlain = path.join(tmpBase, "soul-plain.tar.gz");
  const restoreEncDir = path.join(tmpBase, "restored-enc");
  const restorePlainDir = path.join(tmpBase, "restored-plain");
  const badTargetDir = path.join(tmpBase, "should-stay-empty");

  try {
    // Build realistic source project with live WAL SQLite DB
    fs.mkdirSync(path.join(srcRoot, "config", "stickers"), { recursive: true });
    fs.mkdirSync(path.join(srcRoot, "data", "books"), { recursive: true });
    fs.mkdirSync(path.join(srcRoot, "data", "cleared-backups"), { recursive: true });
    fs.mkdirSync(path.join(privRoot, "本子"), { recursive: true });
    fs.mkdirSync(path.join(privRoot, "剪贴本", "附件"), { recursive: true });
    fs.mkdirSync(path.join(privRoot, "日记"), { recursive: true });

    fs.writeFileSync(path.join(srcRoot, ".env"), "CHAT_API_KEY=sk-must-not-pack\n", "utf8");
    fs.writeFileSync(path.join(srcRoot, "data", "webchat.token"), "must-not-pack", "utf8");
    fs.writeFileSync(path.join(srcRoot, "data", "cleared-backups", "old.json"), "{}", "utf8");
    fs.writeFileSync(path.join(srcRoot, "config", "persona-core.md"), "# 助手核心人设\n", "utf8");
    fs.writeFileSync(path.join(srcRoot, "config", "host-manual.md"), "# 手册\n", "utf8");
    fs.writeFileSync(path.join(srcRoot, "config", "lorebook.json"), '{"entries":[]}\n', "utf8");
    fs.writeFileSync(path.join(srcRoot, "config", "few-shots.json"), "[]\n", "utf8");
    fs.writeFileSync(
      path.join(srcRoot, "config", "runtime.json"),
      JSON.stringify({
        privateWorkspace: {
          dir: privRoot,
          presencePath: path.join(privRoot, "presence.json"),
        },
        images: { whitelistDir: "config/stickers" },
        books: { uploadDir: path.join(srcRoot, "data", "books") },
      }),
      "utf8"
    );
    fs.writeFileSync(path.join(srcRoot, "config", "stickers", "stickers.json"), "[]\n", "utf8");
    fs.writeFileSync(path.join(srcRoot, "data", "wake-ledger.json"), '{"lastWakeAt":123}\n', "utf8");
    fs.writeFileSync(path.join(srcRoot, "data", "books", "sample.txt"), "一段书\n", "utf8");

    fs.writeFileSync(path.join(privRoot, "本子", "本子.md"), "私人本子内容\n", "utf8");
    fs.writeFileSync(path.join(privRoot, "剪贴本", "剪贴本.md"), "私人剪贴本内容\n", "utf8");
    fs.writeFileSync(path.join(privRoot, "剪贴本", "附件", "clip.txt"), "剪贴附件\n", "utf8");
    fs.writeFileSync(path.join(privRoot, "日记", "2026-12.md"), "私人日记内容\n", "utf8");
    fs.writeFileSync(path.join(privRoot, "presence.json"), '{"activity":"看窗外"}\n', "utf8");

    const dbPath = path.join(srcRoot, "data", "agent.sqlite");
    const store = new SessionStore(dbPath);
    const session = store.createSession("u1", Date.now());
    store.appendMessage(session.session_id, "user", "你好，这是测试搬家消息");
    // Keep WAL file open to prove VACUUM INTO handles live WAL DB safely without file copy!
    const pass = "SuperStrong#Passphrase2026";
    const encPack = await packSoul({
      projectRoot: srcRoot,
      outPath: outEnc,
      dbPath,
      passphrase: pass,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    store.close();

    assert.equal(encPack.ok, true);
    assert.equal(encPack.encrypted, true);
    assert.equal(encPack.schemaVersion, SCHEMA_VERSION);
    assert.equal(encPack.manifest.privateTrio.isolated, true);
    assert.equal(encPack.manifest.privateTrio.fileCount, 5);
    assert.ok(encPack.manifest.companionCore.fileCount >= 7);
    assert.equal(
      encPack.manifest.files.some((f) => f.bundlePath.includes(".env") || f.bundlePath.includes(".token") || f.bundlePath.includes("cleared-backups")),
      false
    );
    assert.equal(isEncryptedSoulBundle(fs.readFileSync(outEnc)), true);

    // Wrong passphrase -> throws, target untouched
    await assert.rejects(
      () =>
        restoreSoul({
          bundlePath: outEnc,
          targetDir: badTargetDir,
          passphrase: "WrongPassword123",
        }),
      /Decryption failed|wrong passphrase/i
    );
    assert.equal(fs.existsSync(badTargetDir), false);

    // Tampered encrypted bundle -> throws, target untouched
    const tamperedEnc = path.join(tmpBase, "tampered.xcsoul");
    const tamperedBuf = Buffer.from(fs.readFileSync(outEnc));
    tamperedBuf[tamperedBuf.length - 5] ^= 0xff;
    fs.writeFileSync(tamperedEnc, tamperedBuf);
    await assert.rejects(
      () =>
        restoreSoul({
          bundlePath: tamperedEnc,
          targetDir: badTargetDir,
          passphrase: pass,
        }),
      /Decryption failed|corrupted|tampered/i
    );
    assert.equal(fs.existsSync(badTargetDir), false);

    // Schema version incompatibility (pretend current code only supports SCHEMA_VERSION - 1) -> rejected, target untouched
    await assert.rejects(
      () =>
        restoreSoul({
          bundlePath: outEnc,
          targetDir: badTargetDir,
          passphrase: pass,
          maxSchemaVersion: SCHEMA_VERSION - 1,
        }),
      /newer than supported SCHEMA_VERSION/i
    );
    assert.equal(fs.existsSync(badTargetDir), false);

    // Successful encrypted restore -> verifies DB message, companion core, and isolated private trio
    const encRestored = await restoreSoul({
      bundlePath: outEnc,
      targetDir: restoreEncDir,
      passphrase: pass,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(encRestored.ok, true);
    assert.equal(encRestored.privateFileCount, 5);
    assert.equal(
      fs.readFileSync(path.join(restoreEncDir, "config", "persona-core.md"), "utf8"),
      "# 助手核心人设\n"
    );
    assert.equal(
      fs.readFileSync(path.join(restoreEncDir, "private", "diary", "2026-12.md"), "utf8"),
      "私人日记内容\n"
    );
    assert.equal(
      fs.readFileSync(path.join(restoreEncDir, "private", "notebook", "本子.md"), "utf8"),
      "私人本子内容\n"
    );
    assert.equal(
      fs.readFileSync(path.join(restoreEncDir, "private", "scrapbook", "剪贴本.md"), "utf8"),
      "私人剪贴本内容\n"
    );
    const verifyDb = new DatabaseSync(path.join(restoreEncDir, "data", "agent.sqlite"), {
      readOnly: true,
    });
    const msgRow = /** @type {{ content?: string } | undefined} */ (
      verifyDb.prepare("SELECT content FROM messages LIMIT 1").get()
    );
    verifyDb.close();
    assert.equal(msgRow?.content, "你好，这是测试搬家消息");

    // Non-empty target refused without --force
    await assert.rejects(
      () =>
        restoreSoul({
          bundlePath: outEnc,
          targetDir: restoreEncDir,
          passphrase: pass,
        }),
      /non-empty target directory/i
    );

    // Force overwrite succeeds with warning
    /** @type {string[]} */
    const warnMsgs = [];
    const forceRes = await restoreSoul({
      bundlePath: outEnc,
      targetDir: restoreEncDir,
      passphrase: pass,
      force: true,
      logger: {
        info: () => {},
        warn: (m) => warnMsgs.push(String(m)),
        error: () => {},
      },
    });
    assert.equal(forceRes.ok, true);
    assert.ok(warnMsgs.some((m) => m.includes("--force") && m.includes("backed up")));

    // Plaintext --no-encrypt round-trip prints prominent warning
    /** @type {string[]} */
    const plainWarns = [];
    const plainPack = await packSoul({
      projectRoot: srcRoot,
      outPath: outPlain,
      dbPath,
      noEncrypt: true,
      logger: {
        info: () => {},
        warn: (m) => plainWarns.push(String(m)),
        error: () => {},
      },
    });
    assert.equal(plainPack.encrypted, false);
    assert.ok(plainWarns.some((m) => m.includes("PLAINTEXT")));

    const plainRestored = await restoreSoul({
      bundlePath: outPlain,
      targetDir: restorePlainDir,
    });
    assert.equal(plainRestored.ok, true);
    assert.equal(plainRestored.encrypted, false);

    // Tampered file inside plaintext tar fails SHA-256 verification and leaves ZERO files in target
    const unpackTmp = path.join(tmpBase, "tamper-unpack");
    fs.mkdirSync(unpackTmp, { recursive: true });
    spawnSync("tar", ["-xzf", path.basename(outPlain), "-C", "tamper-unpack"], {
      cwd: tmpBase,
    });
    fs.writeFileSync(path.join(unpackTmp, "companion", "persona", "host-manual.md"), "TAMPERED!", "utf8");
    const tamperedPlain = path.join(tmpBase, "tampered-plain.tar.gz");
    spawnSync("tar", ["-czf", path.basename(tamperedPlain), "-C", "tamper-unpack", "."], {
      cwd: tmpBase,
    });
    await assert.rejects(
      () =>
        restoreSoul({
          bundlePath: tamperedPlain,
          targetDir: badTargetDir,
        }),
      /SHA-256 mismatch|size mismatch/i
    );
    assert.equal(fs.existsSync(badTargetDir), false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
