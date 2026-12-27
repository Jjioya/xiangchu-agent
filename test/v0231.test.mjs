// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const V0231_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0231-test-"));
after(() => fs.rmSync(V0231_TEST_TMP_DATA, { recursive: true, force: true }));

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import {
  WakeLoopWorker,
  buildWakePromptContext,
  formatBookReadingCue,
} from "../src/worker/wake-loop.mjs";
import {
  NcmPlaylistClient,
  sanitizeNcmCookie,
  redactNcmSecrets,
} from "../src/butler/ncm-client.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { SenseVoiceSttPipeline, parseSenseVoiceOutput } from "../src/audio/stt-pipeline.mjs";
import { loadRuntimeConfig } from "../src/core/config-loader.mjs";

const MINUTE_MS = 60 * 1000;

/**
 * @param {Record<string, any>} [overrides]
 */
function makeRuntimeConfig(overrides = {}) {
  return /** @type {any} */ ({
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "test",
        model: "test-chat",
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "http://127.0.0.1:9999/v1",
        apiKey: "test",
        model: "test-worker",
      },
    },
    rollover: {
      softPromptTokens: 70000,
      idleMinutesAfterSoft: 20,
      hardTurnCap: 100,
      longGapHours: 6,
      tailTurnsKeep: 8,
    },
    depthInjection: {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 2,
      maxOpenLoops: 3,
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    },
    audio: {
      inboundSttEnabled: true,
      unsupportedFallbackText: "fallback",
      outboundTtsEnabled: false,
      senseVoice: {
        url: "http://127.0.0.1:8000/api/v1/asr",
        lang: "auto",
        timeoutMs: 5000,
      },
    },
    wakeLoop: {
      enabled: true,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 180,
      cooldownMinMinutes: 25,
      cooldownMaxMinutes: 45,
      temperature: 0.7,
      maxProactivePerDay: 10,
      quietStartHour: 23,
      quietEndHour: 7,
      quietWakeMinute: 0,
      ...(overrides.wakeLoop || {}),
    },
    books: {
      uploadDir: overrides.booksUploadDir || path.join(V0231_TEST_TMP_DATA, "books"),
    },
    butler: {
      enabled: true,
      allowedReadDirs: [],
      mcpServers: [],
      ...(overrides.butler || {}),
    },
    ...(overrides.ncm ? { ncm: overrides.ncm } : {}),
  });
}

function makeCapturingLogger() {
  /** @type {string[]} */
  const lines = [];
  return {
    lines,
    log: (/** @type {any} */ msg) => lines.push(String(msg)),
    info: (/** @type {any} */ msg) => lines.push(String(msg)),
    warn: (/** @type {any} */ msg) => lines.push(String(msg)),
    error: (/** @type {any} */ msg) => lines.push(String(msg)),
  };
}

test("1. cooldown branch never shortens a future 90m auto wake plan (only defers)", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0231-cd-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const store = new SessionStore(dbPath);
  try {
    // Reproduce 2026-12-20 21:39:27 scenario (quietStartHour=23 so 21:xx is awake)
    const tLastMsg = new Date("2026-12-20T21:13:47+08:00").getTime();
    const tWake = new Date("2026-12-20T21:39:27+08:00").getTime();
    const tNext90m = tWake + 90 * MINUTE_MS; // 23:09:27
    const tCooldownTick = new Date("2026-12-20T21:40:27+08:00").getTime();
    const tFourMinLater = new Date("2026-12-20T21:43:27+08:00").getTime();

    // Seed initial state: last_msg_at = 21:13:47, previous cooldown was 25m -> 21:38:47 (already elapsed at 21:39:27)
    store.upsertWakeState({
      user_id: "u_cd",
      activity: "泡茶看书",
      last_wake_at: tLastMsg - 60 * MINUTE_MS,
      next_wake_at: tWake - 30 * 1000,
      last_msg_at: tLastMsg,
      sleep_lock_until: 0,
      watchdog_missed_count: 0,
      watchdog_last_alert_at: 0,
      proactive_date: "2026-12-20",
      proactive_count_today: 0,
      last_proactive_unread: false,
      updated_at: tLastMsg,
    });

    // Random returns 0.0 -> 25m on first read, then 0.2 -> 29m on finalizeLedger
    const randSeq = [0.0, 0.0, 0.2];
    let randIdx = 0;
    let llmCalls = 0;

    const worker = new WakeLoopWorker({
      store,
      ledgerPath,
      llmRouter: /** @type {any} */ ({
        complete: async () => {
          llmCalls += 1;
          return {
            content: JSON.stringify({
              action: "SILENT",
              activity: "翻看《示例小说》",
              next_wake_minutes: 90,
            }),
          };
        },
      }),
      getRuntimeConfig: () => makeRuntimeConfig(),
      userId: "u_cd",
      nowFn: () => tWake,
      randomFn: () => {
        const v = randSeq[Math.min(randIdx, randSeq.length - 1)];
        randIdx += 1;
        return v;
      },
      logger: makeCapturingLogger(),
    });

    // 1) Wake fires at 21:39:27 -> schedules next_wake_at = 23:09:27 (90m) and samples 29m cooldown
    const res1 = await worker.tick(tWake);
    assert.equal(res1.decision, "SILENT");
    assert.equal(res1.nextWakeAt, tNext90m);
    assert.equal(llmCalls, 1);

    // 2) Tick at 21:40:27: v0.3.0 has no inbound cooldown deferral -> simply SKIP_NOT_DUE and keeps nextWakeAt = 23:09:27
    const res2 = await worker.tick(tCooldownTick);
    assert.equal(res2.decision, "SKIP_NOT_DUE");
    assert.equal(res2.nextWakeAt, tNext90m);
    assert.equal(store.getWakeState("u_cd")?.next_wake_at, tNext90m);

    // 3) Tick at 21:43:27: still SKIP_NOT_DUE, never wakes early!
    const res3 = await worker.tick(tFourMinLater);
    assert.equal(res3.decision, "SKIP_NOT_DUE");
    assert.equal(res3.nextWakeAt, tNext90m);
    assert.equal(llmCalls, 1);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. recentEvents & wake-loop/tick log record lightCueKind (blank/memory/book) and softened SPEAK stays balanced", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0231-cue-"));
  const dbPath = path.join(tmpDir, "agent.sqlite");
  const ledgerPath = path.join(tmpDir, "wake-ledger.json");
  const booksDir = path.join(tmpDir, "books");
  fs.mkdirSync(booksDir, { recursive: true });
  const store = new SessionStore(dbPath);
  const bookLib = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: booksDir }),
    projectRoot: tmpDir,
  });

  try {
    // Check v0.3.0 neutral 3-option closing without bias/priority labels
    const promptMsgs = buildWakePromptContext({
      now: new Date("2026-12-20T15:00:00+08:00").getTime(),
      wakeSource: "auto",
    });
    const userPrompt = String(promptMsgs[1]?.content || "");
    assert.match(userPrompt, /在以下三种收口里任选一种/);
    assert.equal(userPrompt.includes("（优先）"), false);
    assert.equal(userPrompt.includes("连静默"), false);

    // Ingest a book and verify wake tool loop records sanitized toolCalls in recentEvents & logs (no blind-box lightCue)
    const bookText = "第一章 窗边\n\n午后的光线落在木桌上，茶水微温，风从半开的窗缝里吹进来。\n";
    assert.equal(bookLib.ingestUpload(Buffer.from(bookText, "utf8"), "散文集.txt").ok, true);

    const logger = makeCapturingLogger();
    const t0 = new Date("2026-12-20T14:00:00+08:00").getTime();
    let callIdx = 0;

    const worker = new WakeLoopWorker({
      store,
      ledgerPath,
      bookLibrary: bookLib,
      llmRouter: /** @type {any} */ ({
        complete: async () => {
          callIdx += 1;
          if (callIdx === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "tc_book_1",
                  type: "function",
                  function: {
                    name: "read_book_passage",
                    arguments: JSON.stringify({ book: "散文集", paragraphs: 1 }),
                  },
                },
              ],
            };
          }
          return {
            content: JSON.stringify({
              action: "SILENT",
              activity: "翻看《散文集》",
              next_wake_minutes: 30,
            }),
          };
        },
      }),
      getRuntimeConfig: () => makeRuntimeConfig({ booksUploadDir: booksDir }),
      userId: "u_cue",
      nowFn: () => t0,
      logger,
    });

    await worker.tick(t0);

    // Verify recentEvents in memory and on disk record sanitized toolCalls
    const status = worker.getWakeStatus(t0 + MINUTE_MS);
    assert.deepEqual(status.lastWakeToolCalls, ["read_book_passage×1"]);
    assert.deepEqual(status.recentEvents[status.recentEvents.length - 1]?.toolCalls, [
      "read_book_passage×1",
    ]);

    const diskLedger = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    assert.deepEqual(diskLedger.users.u_cue.recentEvents[0].toolCalls, ["read_book_passage×1"]);

    // Verify wake-loop/tick structured logs include toolCalls and NEVER leak book body
    const tickLogs = logger.lines.filter((l) => l.includes("wake-loop/tick"));
    assert.ok(tickLogs.some((l) => l.includes("read_book_passage×1")));
    assert.equal(tickLogs.some((l) => l.includes("午后的光线落在木桌上")), false);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("3. ncm-client.mjs & MCP bus: cookie sanitization, locked playlist, no del, dedupe after removal, 502 compat, no cookie leak", async () => {
  // Cookie sanitization unit check
  assert.equal(
    sanitizeNcmCookie('  "MUSIC_U=secret_token_value_123456; __csrf=csrf_abc123;"  '),
    "MUSIC_U=secret_token_value_123456; __csrf=csrf_abc123"
  );
  assert.equal(
    sanitizeNcmCookie("'MUSIC_U=only_one;;;'"),
    "MUSIC_U=only_one"
  );
  assert.equal(
    redactNcmSecrets("err MUSIC_U=secret_token_value_123456 failed", "MUSIC_U=secret_token_value_123456"),
    "err [REDACTED_NCM_COOKIE] failed"
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0231-ncm-"));
  const envFilePath = path.join(tmpDir, "ncm.env");
  const recommendedPath = path.join(tmpDir, "shared", "data", "ncm-recommended.json");
  const rawSecretCookie = '"MUSIC_U=super_secret_ncm_cookie_999888; __csrf=csrf_token_777666;"';
  const expectedSanitizedCookie = "MUSIC_U=super_secret_ncm_cookie_999888; __csrf=csrf_token_777666";
  fs.writeFileSync(
    envFilePath,
    `NCM_TARGET_PLAYLIST_ID=900001001\nNCM_COOKIE=${rawSecretCookie}\n`,
    "utf8"
  );

  // Mock NetEaseCloudMusicApi HTTP server
  /** @type {Array<{ id: number, name: string, ar: Array<{ name: string }>, al: { name: string } }>} */
  let playlistSongs = [
    { id: 1001, name: "晴天", ar: [{ name: "周杰伦" }], al: { name: "叶惠美" } },
  ];
  let return502Next = false;
  let forceHttp500WithCookieEcho = false;
  /** @type {Array<{ pathname: string, timestamp: string | null, body: any }>} */
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const body = rawBody ? JSON.parse(rawBody) : {};
      requests.push({
        pathname: urlObj.pathname,
        timestamp: urlObj.searchParams.get("timestamp"),
        body,
      });

      if (forceHttp500WithCookieEcho) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`upstream failed for cookie ${body.cookie || ""}`);
        return;
      }

      if (urlObj.pathname === "/playlist/track/all") {
        const offset = Number(body.offset || 0);
        const limit = Number(body.limit || 100);
        const slice = playlistSongs.slice(offset, offset + limit);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 200, songs: slice }));
        return;
      }

      if (urlObj.pathname === "/cloudsearch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            code: 200,
            result: {
              songCount: 2,
              songs: [
                { id: 2001, name: "夏夜晚风", ar: [{ name: "伍佰" }], al: { name: "爱情的尽头" } },
                { id: 2002, name: "稻香", ar: [{ name: "周杰伦" }], al: { name: "魔杰座" } },
              ],
            },
          })
        );
        return;
      }

      if (urlObj.pathname === "/playlist/tracks") {
        if (return502Next) {
          return502Next = false;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: 200, body: { code: 502, message: "歌单内歌曲重复" } }));
          return;
        }
        const ids = String(body.tracks || "")
          .split(",")
          .map((x) => Number(x.trim()))
          .filter((n) => n > 0);
        for (const id of ids) {
          playlistSongs.push({ id, name: `Song-${id}`, ar: [{ name: "Artist" }], al: { name: "Album" } });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: 200, body: { code: 200, count: ids.length } }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 404 }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const apiBase = `http://127.0.0.1:${addr.port}`;

  try {
    const logger = makeCapturingLogger();
    const ncmClient = new NcmPlaylistClient({
      getNcmConfig: () => ({
        enabled: true,
        apiBase,
        envFile: envFilePath,
        recommendedStorePath: recommendedPath,
        timeoutMs: 5000,
      }),
      projectRoot: tmpDir,
      logger,
    });

    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [], mcpServers: [] }),
      ncmClient,
      projectRoot: tmpDir,
      logger,
    });

    const ctx = { attachments: [], outputDir: tmpDir, allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    const ncmToolNames = tools
      .map((t) => t.function.name)
      .filter((n) => n.startsWith("ncm_"))
      .sort();
    assert.deepEqual(ncmToolNames, ["ncm_add_songs", "ncm_get_playlist", "ncm_search_songs"]);
    assert.equal(ncmToolNames.some((n) => /del|remove|delete|create/i.test(n)), false);

    // 1) Search songs via MCP bus
    const searchOut = await bus.callTool("ncm_search_songs", { keywords: "夏夜晚风", limit: 5 }, ctx);
    assert.equal(searchOut.ok, true);
    assert.match(searchOut.content, /夏夜晚风/);
    assert.match(searchOut.content, /2001/);

    // Verify timestamp param & sanitized cookie (no trailing semicolon!)
    assert.ok(requests[0].timestamp && /^\d+$/.test(requests[0].timestamp));
    assert.equal(requests[0].body.cookie, expectedSanitizedCookie);
    assert.equal(requests[0].body.type, 1);

    // 2) Reject writing to foreign playlist pid (zero write requests made)
    const reqCountBeforeReject = requests.length;
    const rejectRes = await ncmClient.addSongs({ pid: "999999999", songIds: ["2001"] });
    assert.equal(rejectRes.ok, false);
    assert.match(rejectRes.error, /拒绝写入非锁定歌单/);
    assert.equal(requests.length, reqCountBeforeReject);

    // 3) Reject > 10 songs
    const tooManyRes = await ncmClient.addSongs({
      songIds: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"],
    });
    assert.equal(tooManyRes.ok, false);
    assert.match(tooManyRes.error, /单次最多追加 10 首/);

    // 4) Add song 2001 + already-in-playlist 1001 via MCP bus -> only 2001 added, persisted to ncm-recommended.json
    const addOut = await bus.callTool(
      "ncm_add_songs",
      {
        songs: [
          { id: "1001", name: "晴天", artists: ["周杰伦"] },
          { id: "2001", name: "夏夜晚风", artists: ["伍佰"] },
        ],
      },
      ctx
    );
    assert.equal(addOut.ok, true);
    assert.match(addOut.content, /夏夜晚风/);
    assert.match(addOut.content, /晴天/);
    const lastWriteReq = requests.find((r) => r.pathname === "/playlist/tracks");
    assert.ok(lastWriteReq);
    assert.equal(lastWriteReq.body.op, "add");
    assert.equal(lastWriteReq.body.pid, "900001001");
    assert.equal(lastWriteReq.body.tracks, "2001");
    assert.equal(lastWriteReq.body.cookie, expectedSanitizedCookie);

    const recFile = JSON.parse(fs.readFileSync(recommendedPath, "utf8"));
    assert.equal(recFile.records.length, 1);
    assert.equal(recFile.records[0].song_id, "2001");
    assert.equal(recFile.records[0].name, "夏夜晚风");
    assert.ok(recFile.records[0].added_at);

    // 5) Simulate user removing 2001 from playlist -> ncm-recommended.json MUST still block re-recommending it
    playlistSongs = playlistSongs.filter((s) => s.id !== 2001);
    const reAddRes = await ncmClient.addSongs({
      songs: [{ id: "2001", name: "夏夜晚风" }],
    });
    assert.equal(reAddRes.ok, true);
    if (reAddRes.ok) {
      assert.equal(reAddRes.added.length, 0);
      assert.equal(reAddRes.skipped.length, 1);
      assert.equal(reAddRes.skipped[0].reason, "already_recommended");
    }

    // 6) Outer 200 + inner body.code === 502 compatibility
    return502Next = true;
    const res502 = await ncmClient.addSongs({
      songs: [{ id: "2002", name: "稻香" }],
    });
    assert.equal(res502.ok, true);
    if (res502.ok) {
      assert.equal(res502.duplicateFromApi, true);
      assert.equal(res502.added.length, 0);
    }

    // 7) Error log & return value MUST NOT leak NCM_COOKIE plaintext
    forceHttp500WithCookieEcho = true;
    const errRes = await ncmClient.searchSongs({ keywords: "test" });
    assert.equal(errRes.ok, false);
    if (!errRes.ok) {
      assert.equal(errRes.error.includes("super_secret_ncm_cookie_999888"), false);
      assert.equal(errRes.error.includes("csrf_token_777666"), false);
    }
    for (const line of logger.lines) {
      assert.equal(line.includes("super_secret_ncm_cookie_999888"), false);
      assert.equal(line.includes("csrf_token_777666"), false);
    }

    // 8) Disabled config exposes zero NCM tools & runtime.json.example validates cleanly
    const disabledBus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, allowedReadDirs: [], mcpServers: [] }),
      ncmClient: new NcmPlaylistClient({ getNcmConfig: () => ({ enabled: false }) }),
      projectRoot: tmpDir,
      logger,
    });
    const disabledTools = await disabledBus.listTools(ctx);
    assert.equal(disabledTools.some((t) => t.function.name.startsWith("ncm_")), false);

    const exampleCfg = loadRuntimeConfig(
      path.resolve("config/runtime.json.example"),
      { strict: false }
    );
    assert.equal(exampleCfg.config.ncm?.enabled, false);
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. Book cue dedupes repeated title (《示例小说》示例小说) & STT pipeline regression stays green", async () => {
  // 1) Direct formatBookReadingCue dedupe
  const cue1 = formatBookReadingCue({
    title: "示例小说",
    chapterIndex: 4,
    chapterTitle: "示例小说",
    paragraphIndex: 33,
    excerpt: "明海出家已经四年了，庵里人叫他小明子。",
  });
  assert.ok(cue1);
  assert.equal(cue1.includes("《示例小说》示例小说"), false);
  assert.match(cue1, /《示例小说》（第5章第34段附近）/);

  // 2) BookLibrary.peekBookmarkExcerpt dedupe when chapter title equals book title
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v0231-book-"));
  const store = new SessionStore(path.join(tmpDir, "agent.sqlite"));
  const bookLib = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: tmpDir }),
    projectRoot: tmpDir,
  });
  try {
    const rawTxt = "示例小说\n\n明海出家已经四年了，庵里人叫他小明子，心里干净得像秋天的水。\n";
    const ingested = bookLib.ingestUpload(Buffer.from(rawTxt, "utf8"), "示例小说.txt");
    assert.equal(ingested.ok, true);
    const peek = bookLib.peekBookmarkExcerpt("示例小说", { maxChars: 260 });
    assert.equal(peek.ok, true);
    assert.equal(peek.chapterTitle, "");
    const cue2 = formatBookReadingCue(peek);
    assert.ok(cue2);
    assert.equal(cue2.includes("《示例小说》示例小说"), false);
    assert.match(cue2, /《示例小说》（第1章第1段附近）/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3) Standard SenseVoiceSmall regression (duration, local speech rate, event tags, raw emotion tag)
  const parsed = parseSenseVoiceOutput("<|zh|><|HAPPY|><|Laughter|><|Speech|>今天天气真不错", {
    durationSec: 2.0,
  });
  assert.equal(parsed.text, "今天天气真不错");
  assert.match(parsed.acousticNote, /时长 2s/);
  assert.match(parsed.acousticNote, /语速约 3\.5 字\/秒/);
  assert.match(parsed.acousticNote, /声学事件：笑声/);
  assert.match(parsed.acousticNote, /SenseVoice原始标签：HAPPY/);

  const stt = new SenseVoiceSttPipeline({
    getAudioConfig: () => ({
      ...makeRuntimeConfig().audio,
      sttHotwords: ["助手"],
      sttHomophoneMap: { 知下: "助手" },
    }),
    fetchImpl: /** @type {any} */ (async () =>
      new Response(
        JSON.stringify({
          result: [{ raw_text: "<|zh|><|NEUTRAL|><|Breath|><|Speech|>知下早点休息" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )),
    logger: makeCapturingLogger(),
  });
  const sttRes = await stt.transcribe(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(16, 0x22)]), {
    durationSec: 2,
    enableFfprobe: false,
  });
  assert.equal(sttRes.ok, true);
  if (sttRes.ok) {
    assert.equal(sttRes.text, "助手早点休息");
    assert.match(sttRes.acousticNote, /时长 2s/);
    assert.match(sttRes.acousticNote, /声学事件：换气\/停顿/);
  }
});

test("5. listMemories() & list_memories tool default to limit=100 (no silent truncation at 50)", async () => {
  // 1) LightweightMcpBus.callTool("list_memories", {}) defaults to limit=100
  /** @type {Array<{ limit?: number, offset?: number }>} */
  const busCalls = [];
  const fakeItems = Array.from({ length: 60 }, (_, i) => ({
    id: `m_${i + 1}`,
    date: "2026-12-01",
    title: `记忆条目 ${i + 1}`,
    source: `sess#line${i + 1}`,
  }));
  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => ({ enabled: true, allowedReadDirs: [], mcpServers: [] }),
    memoryClient: /** @type {any} */ ({
      listMemories: async (/** @type {{ limit?: number, offset?: number }} */ opts) => {
        busCalls.push(opts);
        const cap = opts?.limit ?? 50;
        const off = opts?.offset ?? 0;
        return {
          ok: true,
          configured: true,
          total: fakeItems.length,
          items: fakeItems.slice(off, off + cap),
          sourceMethod: "list",
        };
      },
    }),
    projectRoot: os.tmpdir(),
    logger: makeCapturingLogger(),
  });
  const toolRes = await mcpBus.callTool("list_memories", {});
  assert.equal(toolRes.ok, true);
  assert.equal(busCalls.length, 1);
  assert.equal(busCalls[0].limit, 100);
  assert.equal(busCalls[0].offset, 0);
  assert.match(toolRes.content, /共 60 条，本次展示 60 条/);

  // 2) MemoryClient.listMemories() defaults to limit=100 when omitted
  /** @type {any} */
  let capturedBody = null;
  const memClient = new ReadOnlyMemoryClient({
    mode: "read_only",
    protocol: "http",
    socketPath: "/tmp/fake.sock",
    tokenFile: "/tmp/fake.token",
    owner: "assistant",
    namespace: "personal",
    persona: "assistant",
    timeoutMs: 1000,
    budgetTokens: 2800,
    limit: 2,
    minRecallScore: 0.45,
  });
  memClient._readToken = () => "fake-token";
  memClient._postUnixSocket = async (_sock, _route, _tok, body) => {
    capturedBody = JSON.parse(body);
    return JSON.stringify({ total: 60, items: fakeItems });
  };
  const listRes = await memClient.listMemories();
  assert.equal(listRes.ok, true);
  assert.equal(capturedBody?.limit, 100);
  assert.equal(capturedBody?.offset, 0);
  assert.equal(listRes.items.length, 60);
});
