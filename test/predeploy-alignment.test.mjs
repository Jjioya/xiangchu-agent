// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import {
  resolveAdminToken,
  runApproveCli,
} from "../tools/approve-memories.mjs";
import {
  PrivateWorkspace,
  resolveWorkspacePaths,
  collectProtectedPrivatePaths,
  isPathInsidePrivateWorkspace,
} from "../src/core/private-workspace.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import {
  BookLibrary,
  mergeParagraphsIntoReadingSegments,
} from "../src/core/book-library.mjs";
import {
  WakeLoopWorker,
  containsForbiddenProactiveWording,
  isForbiddenPresenceActivity,
  isQuietHours,
} from "../src/worker/wake-loop.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import {
  importLingeringNotesFromFile,
  runImportCli,
} from "../tools/import-lingering-notes.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SILENT_LOGGER = { info() {}, warn() {}, error() {} };

/**
 * 跨平台构造 Unix Socket / Windows Named Pipe 测试路径
 * @param {string} tmpDir
 * @param {string} name
 */
function makeSocketPath(tmpDir, name = "memory.sock") {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\xc-predeploy-${crypto.randomUUID()}`;
  }
  return path.join(tmpDir, name);
}

/**
 * 启动模拟 xiangchu-mem NDJSON JSON-RPC Unix Socket 服务端
 * @param {string} socketPath
 * @param {{
 *   validToken: string,
 *   onRpc?: (frame: Record<string, any>) => Record<string, any>
 * }} opts
 */
async function startMockNdjsonServer(socketPath, opts) {
  /** @type {Array<Record<string, any>>} */
  const receivedFrames = [];
  const server = net.createServer((conn) => {
    let buf = "";
    let authed = false;
    conn.on("data", (chunk) => {
      buf += Buffer.from(chunk).toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const frame = JSON.parse(line);
          receivedFrames.push(frame);
          if (frame.method === "hello") {
            const tok = frame.params?.token;
            if (tok === opts.validToken) {
              authed = true;
              conn.write(
                JSON.stringify({
                  id: frame.id,
                  ok: true,
                  result: { ok: true, clientId: frame.params?.clientId },
                }) + "\n"
              );
            } else {
              conn.write(
                JSON.stringify({
                  id: frame.id,
                  ok: false,
                  error: { code: "UNAUTHORIZED", message: "invalid token" },
                }) + "\n"
              );
              conn.end();
            }
          } else if (!authed) {
            conn.write(
              JSON.stringify({
                id: frame.id,
                ok: false,
                error: { code: "UNAUTHENTICATED", message: "hello required first" },
              }) + "\n"
            );
          } else if (opts.onRpc) {
            const reply = opts.onRpc(frame);
            conn.write(JSON.stringify(reply) + "\n");
          } else {
            conn.write(JSON.stringify({ id: frame.id, ok: true, result: {} }) + "\n");
          }
        }
        idx = buf.indexOf("\n");
      }
    });
  });

  await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
  return {
    receivedFrames,
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

// ==================== 1. NDJSON JSON-RPC memory-client & approve-memories ====================

test("ReadOnlyMemoryClient communicates via NDJSON JSON-RPC (hello -> status / recall) and degrades on bad token", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-ndjson-mem-"));
  const sockPath = makeSocketPath(tmpDir);
  const tokenFile = path.join(tmpDir, "xiangchu-agent.token");
  fs.writeFileSync(tokenFile, "chat-ro-secret-254\n", "utf8");

  const mock = await startMockNdjsonServer(sockPath, {
    validToken: "chat-ro-secret-254",
    onRpc: (frame) => {
      if (frame.method === "status") {
        return { id: frame.id, ok: true, result: { version: "2.0.0", healthy: true } };
      }
      if (frame.method === "recall") {
        return {
          id: frame.id,
          ok: true,
          result: {
            items: [
              { content: "喜欢在雨天听爵士乐" },
              { summary: "周三晚上常去江边散步" },
            ],
          },
        };
      }
      return { id: frame.id, ok: false, error: { message: "unknown method" } };
    },
  });

  try {
    const client = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        protocol: "ndjson",
        clientId: "xiangchu-agent",
        socketPath: sockPath,
        tokenFile,
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
        timeoutMs: 2500,
      },
      { logger: SILENT_LOGGER }
    );

    // 1. status RPC
    const statusRes = await client.status();
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.protocol, "ndjson");
    assert.equal(statusRes.status?.healthy, true);

    // 2. recall RPC
    const recallRes = await client.recallWithStatus("雨天", { limit: 2 });
    assert.equal(recallRes.ok, true);
    assert.deepEqual(recallRes.items, [
      "喜欢在雨天听爵士乐",
      "周三晚上常去江边散步",
    ]);

    // Verify hello handshake preceded both status and recall
    assert.equal(mock.receivedFrames[0].method, "hello");
    assert.equal(mock.receivedFrames[0].params.clientId, "xiangchu-agent");
    assert.equal(mock.receivedFrames[0].params.token, "chat-ro-secret-254");
    assert.equal(mock.receivedFrames[1].method, "status");
    assert.equal(mock.receivedFrames[2].method, "hello");
    assert.equal(mock.receivedFrames[3].method, "recall");
    assert.equal(mock.receivedFrames[3].params.query, "雨天");

    // 3. Invalid token -> hello rejected, graceful degrade
    const badTokenFile = path.join(tmpDir, "bad.token");
    fs.writeFileSync(badTokenFile, "wrong-token\n", "utf8");
    const badClient = new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        socketPath: sockPath,
        tokenFile: badTokenFile,
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: SILENT_LOGGER }
    );
    const badRes = await badClient.recallWithStatus("雨天");
    assert.equal(badRes.ok, false);
    assert.deepEqual(badRes.items, []);
    assert.match(String(badRes.reason || ""), /hello handshake failed/i);
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tools/approve-memories.mjs supports NDJSON JSON-RPC with xiangchu-admin.token and falls back to legacy admin.token", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-ndjson-approve-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const sockPath = makeSocketPath(tmpDir);
  const newAdminTokenFile = path.join(tmpDir, "xiangchu-admin.token");
  const legacyAdminTokenFile = path.join(tmpDir, "admin.token");
  fs.writeFileSync(legacyAdminTokenFile, "legacy-admin-token-001\n", "utf8");

  // Fallback check: when xiangchu-admin.token missing, falls back to admin.token
  const fallbackTok = resolveAdminToken({
    fallbackTokenFiles: [newAdminTokenFile, legacyAdminTokenFile],
  });
  assert.equal(fallbackTok, "legacy-admin-token-001");

  // Priority check: when xiangchu-admin.token exists, prefers it over admin.token
  fs.writeFileSync(newAdminTokenFile, "xiangchu-admin-token-254\n", "utf8");
  const preferredTok = resolveAdminToken({
    fallbackTokenFiles: [newAdminTokenFile, legacyAdminTokenFile],
  });
  assert.equal(preferredTok, "xiangchu-admin-token-254");

  const store = new SessionStore(dbPath);
  store.addMemoryCandidate({
    id: "cand_ndjson_1",
    kind: "preference",
    dedupKey: "tea_jasmine",
    summary: "周末下午喜欢泡茉莉花茶",
    sourceQuote: "周末下午来一壶茉莉花茶最舒服了。",
    reason: "长期饮茶习惯",
    createdAt: 1_760_000_000_000,
  });
  store.close();

  const mock = await startMockNdjsonServer(sockPath, {
    validToken: "xiangchu-admin-token-254",
    onRpc: (frame) => {
      if (frame.method === "grant") {
        return {
          id: frame.id,
          ok: true,
          result: {
            authorizationId: "auth_predeploy_001",
            action: frame.params?.action,
            role: frame.params?.role,
          },
        };
      }
      return {
        id: frame.id,
        ok: true,
        result: { stored: true, dedup_key: frame.params?.dedup_key },
      };
    },
  });

  try {
    const code = await runApproveCli(
      [
        "--db",
        dbPath,
        "--approve",
        "cand_ndjson_1",
        "--socket",
        sockPath,
        "--admin-token-file",
        newAdminTokenFile,
        "--evidence-kind",
        "heard",
      ],
      { writeOut: () => {}, writeErr: () => {} }
    );
    assert.equal(code, 0);
    assert.equal(mock.receivedFrames.length, 3);
    assert.equal(mock.receivedFrames[0].method, "hello");
    assert.equal(mock.receivedFrames[0].params.clientId, "xiangchu-admin");
    assert.equal(mock.receivedFrames[0].params.token, "xiangchu-admin-token-254");
    assert.equal(mock.receivedFrames[1].method, "grant");
    assert.equal(mock.receivedFrames[1].params.action, "save");
    assert.equal(mock.receivedFrames[2].method, "save");
    assert.equal(mock.receivedFrames[2].params.authorizationId, "auth_predeploy_001");
    assert.equal(mock.receivedFrames[2].params.summary, "周末下午喜欢泡茉莉花茶");

    const verifyStore = new SessionStore(dbPath);
    assert.equal(verifyStore.getMemoryCandidate("cand_ndjson_1")?.status, "approved");
    verifyStore.close();
  } finally {
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 2. Multi-path workspace & sharedWorkspaceReadOnly ====================

test("PrivateWorkspace resolves split multi-path config, enforces sharedWorkspaceReadOnly=true by default, and blocks Feishu uploads", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-multipath-"));
  const diaryDir = path.join(tmpDir, "data", "助手", "日记");
  const notebookPath = path.join(tmpDir, "workspace", "本子", "本子.md");
  const scrapbookPath = path.join(tmpDir, "workspace", "剪贴本", "剪贴本.md");
  const scrapbookAttachmentsDir = path.join(tmpDir, "workspace", "剪贴本", "附件");
  const presencePath = path.join(tmpDir, "workspace", "presence.json");

  fs.mkdirSync(diaryDir, { recursive: true });
  fs.mkdirSync(path.dirname(notebookPath), { recursive: true });
  fs.mkdirSync(scrapbookAttachmentsDir, { recursive: true });
  fs.writeFileSync(path.join(diaryDir, "2026-12-16.md"), "今天天气很好", "utf8");
  fs.writeFileSync(notebookPath, "# 本子\n记录一条想法", "utf8");

  let readOnlyFlag = true;
  const getCfg = () => ({
    sharedWorkspaceReadOnly: readOnlyFlag,
    personaCorePath: path.join(tmpDir, "data", "persona-core.md"),
    diaryDir,
    legacyLingeringNotesPath: path.join(tmpDir, "data", "助手", "没说完的话.json"),
    notebookPath,
    scrapbookPath,
    scrapbookAttachmentsDir,
    presencePath,
    booksDir: path.join(tmpDir, "workspace", "书"),
    readingScriptsDir: path.join(tmpDir, "workspace", "念稿"),
    readingMaterialsPath: path.join(tmpDir, "workspace", "念书素材.md"),
    photosDir: path.join(tmpDir, "workspace", "photos"),
  });

  try {
    const resolved = resolveWorkspacePaths(getCfg(), tmpDir);
    assert.equal(resolved.sharedWorkspaceReadOnly, true);
    assert.equal(resolved.diaryDir, diaryDir);
    assert.equal(resolved.notebookPath, notebookPath);
    assert.equal(resolved.scrapbookAttachmentsDir, scrapbookAttachmentsDir);
    assert.equal(resolved.presencePath, presencePath);

    const ws = new PrivateWorkspace({
      getConfig: getCfg,
      projectRoot: tmpDir,
      logger: SILENT_LOGGER,
    });

    // Reading works even in read-only trial mode
    const listed = ws.listFiles("all");
    assert.equal(listed.ok, true);
    if (!listed.ok) throw new Error("unexpected");
    assert.ok(listed.files.includes("日记/2026-12-16.md"));
    assert.ok(listed.files.includes("本子/本子.md"));

    // sharedWorkspaceReadOnly=true blocks writing diary, notebook, and presence.json
    const blockDiary = ws.writeNoteFile("diary", "new-diary.md", "不应写入");
    assert.equal(blockDiary.ok, false);
    assert.equal(fs.existsSync(path.join(diaryDir, "new-diary.md")), false);

    const blockNotebook = ws.writeNoteFile("notebook", "new-note.md", "不应写入");
    assert.equal(blockNotebook.ok, false);

    const blockPresence = ws.writePresenceFile({ activity: "在阳台上给绿萝浇水" });
    assert.equal(blockPresence.ok, false);
    assert.equal(fs.existsSync(presencePath), false);

    // FeishuChannel blocks uploading from any split private path (diaryDir / notebook / scrapbook)
    const protectedDirs = collectProtectedPrivatePaths(getCfg(), tmpDir);
    assert.equal(isPathInsidePrivateWorkspace(path.join(diaryDir, "2026-12-16.md"), protectedDirs), true);
    assert.equal(isPathInsidePrivateWorkspace(notebookPath, protectedDirs), true);

    let uploadAttempted = false;
    const feishu = new FeishuChannel({
      appId: "app",
      appSecret: "sec",
      mappedUserId: "user1",
      butlerOutputDir: diaryDir,
      privateWorkspaceDir: () => ws.getProtectedDirs(),
      fetchImpl: /** @type {any} */ (async (url) => {
        if (String(url).includes("/im/v1/files")) uploadAttempted = true;
        return new Response(JSON.stringify({ code: 0, tenant_access_token: "t", expire: 3600 }));
      }),
      logger: SILENT_LOGGER,
    });
    await feishu.send("chat_1", {
      type: "file",
      text: "",
      filePath: path.join(diaryDir, "2026-12-16.md"),
      fileName: "2026-12-16.md",
    });
    assert.equal(uploadAttempted, false);

    // After formal cutover (sharedWorkspaceReadOnly = false): valid writes succeed, but 「在发呆」 is STILL blocked!
    readOnlyFlag = false;
    const idleBlocked = ws.writePresenceFile({ activity: "在发呆" });
    assert.equal(idleBlocked.ok, false);
    assert.equal(fs.existsSync(presencePath), false);

    const validPresence = ws.writePresenceFile({ activity: "在书桌前翻旧明信片" });
    assert.equal(validPresence.ok, true);
    assert.equal(fs.existsSync(presencePath), true);
    const writtenJson = JSON.parse(fs.readFileSync(presencePath, "utf8"));
    assert.equal(writtenJson.activity, "在书桌前翻旧明信片");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 3. Idempotent import-lingering-notes.mjs ====================

test("tools/import-lingering-notes.mjs imports array and object-wrapped legacy notes idempotently, preserves time & counts, and ignores legacy presence", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-import-ling-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const jsonPath = path.join(tmpDir, "没说完的话.json");

  const t1 = 1_760_000_100_000;
  const t2 = 1_760_000_200_000;
  fs.writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        此刻: { activity: "旧的此刻不应搬运" },
        notes: [
          {
            content: "上次提到想买个桌面加湿器",
            created_at: t1,
            mentioned_count: 1,
            last_mentioned_at: t1 + 3600_000,
          },
          {
            text: "周末想去公园看银杏",
            timestamp: Math.floor(t2 / 1000), // unix seconds
            mentions: 0,
          },
          {
            content: "  上次提到想买个桌面加湿器  ", // duplicate within same file
            created_at: t2,
          },
        ],
      },
      null,
      2
    ),
    "utf8"
  );

  try {
    // 1. --dry-run previews without writing to SQLite
    const dryRes = importLingeringNotesFromFile({
      filePath: jsonPath,
      dbPath,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.totalParsed, 3);
    assert.equal(dryRes.imported, 2);
    assert.equal(dryRes.skippedDuplicate, 1);

    const checkDryStore = new SessionStore(dbPath);
    assert.equal(checkDryStore.searchLingeringNotes("", 50).length, 0);
    checkDryStore.close();

    // 2. Real import via CLI
    /** @type {string[]} */
    const out1 = [];
    const code1 = runImportCli(["--file", jsonPath, "--db", dbPath, "--json"], {
      writeOut: (l) => out1.push(l),
      writeErr: () => {},
    });
    assert.equal(code1, 0);
    const parsedOut1 = JSON.parse(out1.join("\n"));
    assert.equal(parsedOut1.imported, 2);
    assert.equal(parsedOut1.skippedDuplicate, 1);

    // Verify original created_at & mentioned_count preserved, and presence NOT imported
    const verifyStore = new SessionStore(dbPath);
    const allNotes = verifyStore.searchLingeringNotes("", 50);
    assert.equal(allNotes.length, 2);
    const humidifier = allNotes.find((n) => n.content.includes("加湿器"));
    const ginkgo = allNotes.find((n) => n.content.includes("银杏"));
    assert.ok(humidifier);
    assert.equal(humidifier.created_at, t1);
    assert.equal(humidifier.mentioned_count, 1);
    assert.equal(humidifier.last_mentioned_at, t1 + 3600_000);
    assert.ok(ginkgo);
    assert.equal(ginkgo.created_at, t2);
    assert.equal(ginkgo.mentioned_count, 0);
    assert.equal(verifyStore.getPresenceState("user1"), null);
    verifyStore.close();

    // 3. Re-running import is 100% idempotent (0 new rows, 3 duplicates skipped)
    const secondRes = importLingeringNotesFromFile({
      filePath: jsonPath,
      dbPath,
      dryRun: false,
    });
    assert.equal(secondRes.imported, 0);
    assert.equal(secondRes.skippedDuplicate, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 4. Book reading whole-paragraph merging (1~3 substantial segments) ====================

test("BookLibrary merges natural paragraphs into 1~3 substantial segments (~120~260 chars each) without tiny fragmented sentences", () => {
  const store = new SessionStore(":memory:");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-book-merge-"));

  try {
    // 1. Short single paragraph is NEVER chopped into 2~3 tiny sentences
    const singleShort = mergeParagraphsIntoReadingSegments([
      "晚风吹过窗台，院子里的桂花香淡淡地飘进来。茶杯里的水温刚好。",
    ]);
    assert.equal(singleShort.length, 1);

    // 2. Multiple natural paragraphs merge into 1~3 substantial segments (<= 3 segments max)
    const pA =
      "初冬的傍晚天暗得很快，巷口卖烤红薯的炉子早就生起了火，甜丝丝的焦香味顺着风飘过半条街。放学和下班的人裹紧外套慢慢往家走，路灯一盏接一盏亮起来。";
    const pB =
      "回到屋里先烧上一壶热水，窗户玻璃上很快蒙了一层薄薄的白雾。把刚买回来的橘子放在桌角，顺手翻开昨晚没读完的那半页书，屋子里安静得只听见水壶咕嘟咕嘟响。";
    const pC =
      "窗外偶尔有晚归的公交车驶过，车灯在墙面上划出一道浅浅的光带又慢慢消散。这样的夜晚什么都不必急，只消听着书页轻轻翻动的声音就足够安心。";
    const pD =
      "等到茶凉到正好入口，外面的风也渐渐停了下来，远处的楼宇只剩零星几扇还亮着暖黄色的灯。";

    const merged = mergeParagraphsIntoReadingSegments([pA, pB, pC, pD]);
    assert.ok(merged.length >= 1 && merged.length <= 3);
    for (const seg of merged) {
      assert.ok(seg.length >= 100, `Segment too short/fragmented: ${seg.length}`);
    }

    // 3. End-to-end BookLibrary.readNextPassage returns <= 3 substantial segments
    const library = new BookLibrary({
      store,
      getBooksConfig: () => ({ uploadDir: path.join(tmpDir, "books"), externalDir: "" }),
      projectRoot: tmpDir,
      logger: SILENT_LOGGER,
    });
    const txtContent = ["第一章 冬夜炉火", pA, pB, pC, pD].join("\n");
    const ingested = library.ingestUpload(Buffer.from(txtContent, "utf8"), "winter.txt");
    assert.equal(ingested.ok, true);
    if (!ingested.ok) throw new Error("unexpected");

    const passage = library.readNextPassage(ingested.book.id);
    assert.equal(passage.ok, true);
    assert.ok(Array.isArray(passage.segments));
    assert.ok(passage.segments.length >= 1 && passage.segments.length <= 3);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ==================== 5. WakeLoop rules: quiet 22:00-08:00, cap 20/day, wording redline, no 「在发呆」, enabled=false ====================

test("WakeLoopWorker enforces enabled=false kill-switch, 22:00-08:00 quiet hours, 20/day cap, wording redline, and rejects 「在发呆」", async () => {
  const store = new SessionStore(":memory:");
  let llmCalls = 0;
  let nextReply = JSON.stringify({
    action: "SPEAK",
    activity: "在发呆",
    next_wake_minutes: 30,
    message: "我刚才被定时唤醒了，链子下次两点再醒找你。",
  });
  /** @type {Array<import('../src/types.mjs').OutboundAction>} */
  const spoken = [];

  const runtimeCfg = /** @type {any} */ ({
    models: {
      chat: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" },
      worker: { provider: "openai-compatible", baseUrl: "http://mock", apiKey: "k", model: "m" },
    },
    rollover: { softPromptTokens: 70000, idleMinutesAfterSoft: 20, hardTurnCap: 100, longGapHours: 6, tailTurnsKeep: 8 },
    depthInjection: { positionFromEnd: 2, role: "system", maxMemories: 2, maxOpenLoops: 3, openLoopTtlDays: 14, maxVerbalHabits: 2, verbalHabitTtlDays: 14 },
    audio: { inboundSttEnabled: false, unsupportedFallbackText: "", outboundTtsEnabled: false },
    wakeLoop: {
      enabled: false,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinutes: 0,
      maxProactivePerDay: 20,
      quietStartHour: 22,
      quietEndHour: 8,
      quietWakeMinute: 0,
    },
  });

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      llmCalls += 1;
      return { content: nextReply, usage: { prompt_tokens: 50 } };
    },
  });

  const worker = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeCfg,
    userId: "user1",
    onProactiveSpeak: async (action) => {
      spoken.push(action);
      return true;
    },
    logger: SILENT_LOGGER,
  });

  try {
    // 1. Default quiet hours 00:00 ~ 08:00 (v0.3.0) & explicit cross-midnight 22:00 ~ 08:00
    assert.equal(isQuietHours(new Date("2026-07-11T00:00:00+08:00").getTime()), true);
    assert.equal(isQuietHours(new Date("2026-07-11T07:59:00+08:00").getTime()), true);
    assert.equal(isQuietHours(new Date("2026-07-11T08:00:00+08:00").getTime()), false);
    assert.equal(isQuietHours(new Date("2026-07-10T23:30:00+08:00").getTime()), false);
    assert.equal(isQuietHours(new Date("2026-07-10T22:00:00+08:00").getTime(), 22, 8), true);
    assert.equal(isQuietHours(new Date("2026-07-10T21:59:00+08:00").getTime(), 22, 8), false);

    // 2. Wording redline & perfunctory presence helpers
    assert.equal(containsForbiddenProactiveWording("刚被链子唤醒"), true);
    assert.equal(containsForbiddenProactiveWording("我定时来提醒你喝水"), true);
    assert.equal(containsForbiddenProactiveWording("我过一会再醒来找你"), true);
    assert.equal(containsForbiddenProactiveWording("外面起风了，记得加件衣服呀。"), false);

    assert.equal(isForbiddenPresenceActivity("在发呆"), true);
    assert.equal(isForbiddenPresenceActivity("发呆呢"), true);
    assert.equal(isForbiddenPresenceActivity("空闲"), true);
    assert.equal(isForbiddenPresenceActivity("在书桌前翻《夜航船》"), false);

    // 3. wakeLoop.enabled === false -> SKIP_DISABLED (0 LLM calls)
    const noon = new Date("2026-07-10T12:00:00+08:00").getTime();
    const disabledRes = await worker.tick(noon);
    assert.equal(disabledRes.decision, "SKIP_DISABLED");
    assert.equal(llmCalls, 0);

    // 4. Enable wakeLoop -> blocks 「在发呆」 presence AND blocks forbidden proactive wording without deducting quota
    runtimeCfg.wakeLoop.enabled = true;
    const redlineRes = await worker.tick(noon);
    assert.equal(redlineRes.decision, "SILENT");
    assert.equal(spoken.length, 0);
    assert.equal(store.getPresenceState("user1"), null); // 「在发呆」 was NOT written!
    assert.equal(store.getWakeState("user1")?.proactive_count_today, 0);

    // 5. Daily proactive cap = 20 (allows 20, blocks 21st)
    nextReply = JSON.stringify({
      action: "SPEAK",
      activity: "在阳台收衣服",
      next_wake_minutes: 15,
      message: "外面阳光真好呀。",
    });
    let ts = new Date("2026-07-10T09:00:00+08:00").getTime();
    // Reset next_wake_at so 09:00 is due
    store.upsertWakeState({ user_id: "user1", next_wake_at: 0, proactive_count_today: 0, last_proactive_unread: false });
    for (let i = 0; i < 20; i += 1) {
      const r = await worker.tick(ts);
      assert.equal(r.decision, "SPEAK", `Expected SPEAK on attempt #${i + 1}`);
      // Clear unread lock as if user replied
      store.upsertWakeState({
        user_id: "user1",
        last_proactive_unread: false,
        next_wake_at: 0,
      });
      ts += 20 * 60_000;
    }
    assert.equal(spoken.length, 20);
    assert.equal(store.getPresenceState("user1")?.activity, "在阳台收衣服");

    // 21st attempt on same day -> SKIP_DAILY_CAP
    const cap21 = await worker.tick(ts);
    assert.equal(cap21.decision, "SKIP_DAILY_CAP");
    assert.equal(spoken.length, 20);
  } finally {
    store.close();
  }
});

// ==================== 6. Deployment unit & DEPLOY.md host alignment check ====================

test("deploy/xiangchu-agent.service and deploy/DEPLOY.md align with standard Linux deployment and cutover checklist", () => {
  const serviceText = fs.readFileSync(
    path.join(PROJECT_ROOT, "deploy", "xiangchu-agent.service"),
    "utf8"
  );
  assert.match(serviceText, /^User=xiangchu$/m);
  assert.match(serviceText, /^Group=xiangchu$/m);
  assert.match(serviceText, /ExecStartPre=.*node /);
  assert.match(serviceText, /ExecStart=.*node /);
  assert.match(serviceText, /ReadWritePaths=\/opt\/xiangchu-agent\/shared \/opt\/xiangchu-agent\/logs$/m);

  const deployDoc = fs.readFileSync(
    path.join(PROJECT_ROOT, "deploy", "DEPLOY.md"),
    "utf8"
  );
  assert.match(deployDoc, /runtime\.json\.example.*runtime\.json/);
  assert.match(deployDoc, /node tools\/pack-release\.mjs/);
  assert.equal(/tar\s+--exclude=/.test(deployDoc), false);
  assert.match(deployDoc, /rollback_failed/);
  assert.match(deployDoc, /Pre-Feishu Cutover Checklist/);
});
