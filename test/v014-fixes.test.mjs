// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore } from "../src/core/session-store.mjs";
import { PrivateWorkspace } from "../src/core/private-workspace.mjs";
import { BookLibrary, dedupeBookChapterTitle } from "../src/core/book-library.mjs";
import { WakeLoopWorker as WakeLoop } from "../src/worker/wake-loop.mjs";
import {
  parseSenseVoiceOutput,
  SenseVoiceSttPipeline,
} from "../src/audio/stt-pipeline.mjs";
import { createDefaultRuntimeConfig } from "../src/core/config-loader.mjs";

const SILENT_LOGGER = {
  info() {},
  warn() {},
  error() {},
};

function makeWakeRuntimeConfig(overrides = {}) {
  const base = createDefaultRuntimeConfig();
  return {
    ...base,
    wakeLoop: {
      ...base.wakeLoop,
      enabled: true,
      timezone: "Asia/Shanghai",
      quietStartHour: 0,
      quietEndHour: 6,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 240,
      dailyProactiveCap: 5,
      activeChatSkipMinutes: 10,
      maxToolRounds: 4,
      ...(overrides.wakeLoop || {}),
    },
    privateWorkspace: {
      ...base.privateWorkspace,
      ...(overrides.privateWorkspace || {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 1. filePresence bare object & { ok, payload } compatibility
// ---------------------------------------------------------------------------

test("1. WakeLoop reads bare object returned by PrivateWorkspace.readPresenceFile() into wake prompt", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v014-presence-"));
  const store = new SessionStore(":memory:");
  try {
    const presencePath = path.join(tmpDir, "presence.json");
    const cfg = makeWakeRuntimeConfig({
      privateWorkspace: {
        enabled: true,
        sharedWorkspaceReadOnly: false,
        rootDir: tmpDir,
        presencePath,
      },
    });
    const privateWorkspace = new PrivateWorkspace({
      getConfig: () => cfg.privateWorkspace,
      logger: SILENT_LOGGER,
    });

    const now = Date.UTC(2026, 11, 27, 6, 0, 0); // 14:00 Asia/Shanghai
    const writeRes = privateWorkspace.writePresenceFile({
      activity: "整理书桌",
      note: "顺手把旧书签归档",
      source: "wake_loop",
      updatedAt: now - 30 * 60_000,
    });
    assert.equal(writeRes.ok, true);

    // Confirm real readPresenceFile() returns a bare object without `ok`
    const bare = privateWorkspace.readPresenceFile();
    assert.ok(bare && !("ok" in bare));
    assert.equal(bare.activity, "整理书桌");

    /** @type {any[]} */
    const capturedPrompts = [];
    const llmRouter = {
      async complete(_profile, messages) {
        capturedPrompts.push(messages);
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "继续整理书桌",
            next_wake_minutes: 60,
          }),
          toolCalls: [],
        };
      },
    };

    const wakeLoop = new WakeLoop({
      store,
      llmRouter: /** @type {any} */ (llmRouter),
      getRuntimeConfig: () => cfg,
      privateWorkspace,
      userId: "user1",
      ledgerPath: path.join(tmpDir, "wake-ledger.json"),
      logger: SILENT_LOGGER,
    });

    store.upsertWakeState({
      user_id: "user1",
      activity: "",
      last_wake_at: now - 2 * 60 * 60_000,
      next_wake_at: now - 1_000,
      sleep_lock_until: 0,
      proactive_count_today: 0,
      proactive_date: "2026-12-27",
      last_proactive_unread: false,
      updated_at: now - 2 * 60 * 60_000,
    });

    const res = await wakeLoop.tick(now, { userId: "user1" });
    assert.equal(res.decision, "SILENT");
    assert.equal(capturedPrompts.length, 1);
    const promptText = capturedPrompts[0].map((m) => String(m.content || "")).join("\n");
    assert.match(promptText, /整理书桌/);
    assert.match(promptText, /顺手把旧书签归档/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("1b. WakeLoop also supports { ok, payload } return shape from readPresenceFile()", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v014-presence-wrap-"));
  const store = new SessionStore(":memory:");
  try {
    const cfg = makeWakeRuntimeConfig();
    const now = Date.UTC(2026, 11, 27, 6, 0, 0);
    const wrappedWorkspace = {
      readPresenceFile() {
        return {
          ok: true,
          payload: {
            activity: "泡一杯热茶",
            note: "乌龙茶刚泡好",
            updatedAt: now - 10 * 60_000,
          },
        };
      },
      isReadOnly: () => true,
      listFilesWithMeta: () => ({ ok: true, files: [] }),
    };

    /** @type {any[]} */
    const capturedPrompts = [];
    const llmRouter = {
      async complete(_profile, messages) {
        capturedPrompts.push(messages);
        return {
          content: JSON.stringify({
            action: "SILENT",
            activity: "泡一杯热茶",
            next_wake_minutes: 60,
          }),
          toolCalls: [],
        };
      },
    };

    const wakeLoop = new WakeLoop({
      store,
      llmRouter: /** @type {any} */ (llmRouter),
      getRuntimeConfig: () => cfg,
      privateWorkspace: /** @type {any} */ (wrappedWorkspace),
      userId: "user1",
      ledgerPath: path.join(tmpDir, "wake-ledger.json"),
      logger: SILENT_LOGGER,
    });

    store.upsertWakeState({
      user_id: "user1",
      activity: "",
      last_wake_at: now - 2 * 60 * 60_000,
      next_wake_at: now - 1_000,
      sleep_lock_until: 0,
      proactive_count_today: 0,
      proactive_date: "2026-12-27",
      last_proactive_unread: false,
      updated_at: now - 2 * 60 * 60_000,
    });

    const res = await wakeLoop.tick(now, { userId: "user1" });
    assert.equal(res.decision, "SILENT");
    const promptText = capturedPrompts[0].map((m) => String(m.content || "")).join("\n");
    assert.match(promptText, /泡一杯热茶/);
    assert.match(promptText, /乌龙茶刚泡好/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. toolPresenceUpdate tracking & detail preservation across closure
// ---------------------------------------------------------------------------

test("2. WakeLoop preserves toolPresenceUpdate activity & detail when closure omits activity or keeps same activity, and clears detail when activity changes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v014-tool-presence-"));
  const store = new SessionStore(":memory:");
  try {
    const presencePath = path.join(tmpDir, "presence.json");
    const cfg = makeWakeRuntimeConfig({
      privateWorkspace: {
        enabled: true,
        sharedWorkspaceReadOnly: false,
        rootDir: tmpDir,
        presencePath,
      },
    });
    const privateWorkspace = new PrivateWorkspace({
      getConfig: () => cfg.privateWorkspace,
      logger: SILENT_LOGGER,
    });

    const runScenario = async (now, finalActivity, extraToolCalls = []) => {
      let callIndex = 0;
      const llmRouter = {
        async complete() {
          callIndex += 1;
          if (callIndex === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "tc_1",
                  type: "function",
                  function: {
                    name: "update_presence_status",
                    arguments: JSON.stringify({
                      activity: "翻看旧笔记",
                      note: "整理到第三页",
                    }),
                  },
                },
                ...extraToolCalls,
              ],
            };
          }
          return {
            content: JSON.stringify({
              action: "SILENT",
              activity: finalActivity,
              next_wake_minutes: 60,
            }),
            toolCalls: [],
          };
        },
      };

      const wakeLoop = new WakeLoop({
        store,
        llmRouter: /** @type {any} */ (llmRouter),
        getRuntimeConfig: () => cfg,
        privateWorkspace,
        userId: "user1",
        ledgerPath: path.join(tmpDir, `wake-ledger-${now}.json`),
        logger: SILENT_LOGGER,
      });

      store.upsertWakeState({
        user_id: "user1",
        activity: "旧活动",
        last_wake_at: now - 2 * 60 * 60_000,
        next_wake_at: now - 1_000,
        sleep_lock_until: 0,
        proactive_count_today: 0,
        proactive_date: "2026-12-27",
        last_proactive_unread: false,
        updated_at: now - 2 * 60 * 60_000,
      });

      return wakeLoop.tick(now, { userId: "user1" });
    };

    // Case A: final JSON omits activity ("") -> falls back to toolPresenceUpdate.activity & preserves detail
    const t1 = Date.UTC(2026, 11, 27, 6, 0, 0);
    const r1 = await runScenario(t1, "");
    assert.equal(r1.decision, "SILENT");
    assert.equal(r1.activity, "翻看旧笔记");
    assert.equal(store.getPresenceState("user1")?.activity, "翻看旧笔记");
    assert.equal(store.getPresenceState("user1")?.detail, "整理到第三页");
    assert.equal(privateWorkspace.readPresenceFile()?.note, "整理到第三页");

    // Case B: final JSON repeats the SAME activity -> preserves toolPresenceUpdate.detail
    const t2 = Date.UTC(2026, 11, 27, 7, 0, 0);
    const r2 = await runScenario(t2, "翻看旧笔记");
    assert.equal(r2.decision, "SILENT");
    assert.equal(r2.activity, "翻看旧笔记");
    assert.equal(store.getPresenceState("user1")?.detail, "整理到第三页");
    assert.equal(privateWorkspace.readPresenceFile()?.detail, "整理到第三页");

    // Case C: multiple update_presence_status calls -> last successful wins (failed call ignored)
    const t3 = Date.UTC(2026, 11, 27, 8, 0, 0);
    const r3 = await runScenario(t3, "", [
      {
        id: "tc_2",
        type: "function",
        function: {
          name: "update_presence_status",
          arguments: JSON.stringify({ activity: "写读书摘录", note: "刚摘了一段话" }),
        },
      },
      {
        id: "tc_3",
        type: "function",
        function: {
          name: "update_presence_status",
          arguments: JSON.stringify({ activity: "在发呆", note: "应被拦截" }),
        },
      },
    ]);
    assert.equal(r3.decision, "SILENT");
    assert.equal(r3.activity, "写读书摘录");
    assert.equal(store.getPresenceState("user1")?.activity, "写读书摘录");
    assert.equal(store.getPresenceState("user1")?.detail, "刚摘了一段话");
    assert.equal(privateWorkspace.readPresenceFile()?.note, "刚摘了一段话");

    // Case D: final JSON switches to a DIFFERENT activity -> rawActivity wins and old detail is cleared
    const t4 = Date.UTC(2026, 11, 27, 9, 0, 0);
    const r4 = await runScenario(t4, "听雨声");
    assert.equal(r4.decision, "SILENT");
    assert.equal(r4.activity, "听雨声");
    assert.equal(store.getPresenceState("user1")?.activity, "听雨声");
    assert.equal(store.getPresenceState("user1")?.detail, "");
    assert.equal(privateWorkspace.readPresenceFile()?.note, "");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. STT: SING replaces SIGH, payloadDuration removed, raw_text -> text kept
// ---------------------------------------------------------------------------

test("3. STT maps <|Sing|> to 哼唱/歌声, drops <|Sigh|>, removes dead payloadDuration, and keeps raw_text/text compatibility", async () => {
  const sing = parseSenseVoiceOutput("<|zh|><|NEUTRAL|><|Sing|><|Speech|>啦啦啦今天天气真好");
  assert.equal(sing.text, "啦啦啦今天天气真好");
  assert.ok(sing.events.includes("SING"));
  assert.equal(sing.acousticNote, "[语音声学特征：声学事件：哼唱/歌声]");

  const sigh = parseSenseVoiceOutput("<|zh|><|NEUTRAL|><|Sigh|><|Speech|>终于忙完了");
  assert.equal(sigh.text, "终于忙完了");
  assert.equal(sigh.events.includes("SIGH"), false);
  assert.equal(sigh.acousticNote, "");

  // transcribe() ignores payload.duration / payload.result[0].durationSec and keeps payload.text fallback
  const stt = new SenseVoiceSttPipeline({
    getAudioConfig: () => ({
      inboundSttEnabled: true,
      unsupportedFallbackText: "fallback",
      outboundTtsEnabled: false,
      senseVoice: { url: "http://127.0.0.1:8000/api/v1/asr" },
    }),
    fetchImpl: /** @type {any} */ (async () =>
      new Response(
        JSON.stringify({
          duration: 99,
          durationSec: 99,
          result: [{ text: "<|zh|><|NEUTRAL|><|Sing|><|Speech|>哼着小调", durationSec: 88 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )),
    logger: SILENT_LOGGER,
  });

  const dummyOgg = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(24, 0x11)]);
  const res = await stt.transcribe(dummyOgg, { enableFfprobe: false });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.text, "哼着小调");
    assert.equal(res.durationSec, undefined);
    assert.ok(Array.isArray(res.acousticFeatures));
    assert.ok(res.acousticFeatures.some((f) => f.includes("声学事件：哼唱/歌声")));
  }
});

// ---------------------------------------------------------------------------
// 4. dedupeBookChapterTitle + peekBookmarkExcerpt + read_book_passage
// ---------------------------------------------------------------------------

test("4. dedupeBookChapterTitle handles curly quotes, author suffixes, and book-title prefixes without corrupting real chapters", () => {
  assert.equal(dedupeBookChapterTitle("三体", "三体"), "");
  assert.equal(dedupeBookChapterTitle("《三体》（刘慈欣）", "“三体”"), "");
  assert.equal(dedupeBookChapterTitle("三体 (刘慈欣 著)", "‘三体’"), "");
  assert.equal(dedupeBookChapterTitle("三体（刘慈欣）", "《三体》 第一章 科学边界"), "第一章 科学边界");
  assert.equal(dedupeBookChapterTitle("三体（刘慈欣）", "三体：第一章 科学边界"), "第一章 科学边界");
  assert.equal(dedupeBookChapterTitle("三体", "《三体》第一章"), "第一章");
  assert.equal(dedupeBookChapterTitle("三体", "《三体》（刘慈欣） - 第一章"), "第一章");
  assert.equal(dedupeBookChapterTitle("小王子", "“小王子” · 第1章"), "第1章");
  // Non-duplicate chapter title starting with same characters must stay intact
  assert.equal(dedupeBookChapterTitle("三体", "三体问题"), "三体问题");
  assert.equal(dedupeBookChapterTitle("小王子", "第1章"), "第1章");
});

test("4b. peekBookmarkExcerpt and WakeLoop read_book_passage both deduplicate repeated book titles in chapter headers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v014-book-dedupe-"));
  const store = new SessionStore(":memory:");
  try {
    const library = new BookLibrary({
      store,
      getBooksConfig: () => ({
        uploadDir: tmpDir,
        externalDir: "",
        maxFileSizeBytes: 10 * 1024 * 1024,
      }),
      logger: SILENT_LOGGER,
    });

    const saved = store.saveBookWithChapters({
      sha256: "hash_v014_1",
      title: "三体（刘慈欣）",
      author: "刘慈欣",
      format: "txt",
      sourceType: "upload",
      filePath: path.join(tmpDir, "santi.txt"),
      fileSize: 128,
      chapters: [
        {
          title: "“三体”",
          paragraphs: ["这是一段用来测试书签去重逻辑的正文内容。"],
        },
        {
          title: "《三体》：第一章 科学边界",
          paragraphs: ["汪淼觉得，来找他的这四个人是一个奇怪的组合。"],
        },
      ],
      now: 1000,
    });
    const bookId = saved.book.id;

    // peekBookmarkExcerpt at chapter 0 ("“三体”") -> chapterTitle deduplicated to ""
    const peek0 = library.peekBookmarkExcerpt("三体");
    assert.equal(peek0.ok, true);
    assert.equal(peek0.chapterTitle, "");

    // peekBookmarkExcerpt at chapter 1 ("《三体》：第一章 科学边界") -> prefix stripped
    store.upsertBookBookmark(bookId, 1, 0, 2000);
    const peek1 = library.peekBookmarkExcerpt("三体");
    assert.equal(peek1.ok, true);
    assert.equal(peek1.chapterTitle, "第一章 科学边界");

    // WakeLoop read_book_passage header formatting
    const wakeLoop = new WakeLoop({
      store,
      llmRouter: /** @type {any} */ ({ async complete() { return { content: "{}" }; } }),
      getRuntimeConfig: () => makeWakeRuntimeConfig(),
      bookLibrary: library,
      userId: "user1",
      ledgerPath: path.join(tmpDir, "wake-ledger.json"),
      logger: SILENT_LOGGER,
    });

    const toolRes0 = await wakeLoop._executeWakeTool(
      "read_book_passage",
      { book: "三体", chapterIndex: 0, paragraphIndex: 0, advanceBookmark: false },
      { userId: "user1", now: Date.UTC(2026, 11, 27, 6, 0, 0) }
    );
    assert.equal(toolRes0.ok, true, toolRes0.content);
    assert.match(toolRes0.content, /\[读书 \| 《三体（刘慈欣）》第 1 章 · 第 1 段起\]/);

    const toolRes1 = await wakeLoop._executeWakeTool(
      "read_book_passage",
      { book: "三体", chapterIndex: 1, paragraphIndex: 0, advanceBookmark: false },
      { userId: "user1", now: Date.UTC(2026, 11, 27, 6, 0, 0) }
    );
    assert.equal(toolRes1.ok, true);
    assert.match(toolRes1.content, /\[读书 \| 《三体（刘慈欣）》第 2 章 第一章 科学边界 · 第 1 段起\]/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
