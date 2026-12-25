// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { BookLibrary } from "../src/core/book-library.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * 构造《示例小说》多章测试书（含序章、两篇同名子串章节、以及正文第 4 章「示例小说」）
 */
function createShoujieBookFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xiangchu-v0215-"));
  const store = new SessionStore(":memory:");
  const library = new BookLibrary({
    store,
    getBooksConfig: () => ({ uploadDir: path.join(tmpDir, "books") }),
    projectRoot: tmpDir,
  });

  const chapters = [
    {
      title: "版权与说明",
      paragraphs: [
        "本书收录汪曾祺短篇小说代表作若干篇，供日常慢读与语音朗读测试。",
        "出版说明第二段，用于验证 resetBookmark 回到 (0, 0) 后的推进逻辑。",
      ],
    },
    {
      title: "序章·水乡旧事",
      paragraphs: Array.from({ length: 16 }, (_v, idx) =>
        `序章第 ${idx + 1} 段：高邮湖畔的芦苇在晚风里轻轻晃动，远处传来船桨拍水的声音。`
      ),
    },
    {
      title: "第一章·大淖记事",
      paragraphs: [
        "大淖东头是一片水洼，春水涨起来的时候，白鹅沿着堤岸排成一长溜。",
        "十一子挑着担子从柳树底下走过，扁担一颤一颤的。",
      ],
    },
    {
      title: "第二章·示例小说导读",
      paragraphs: [
        "导读第一段：这篇导读标题里也包含「示例小说」二字，用来验证 chapterTitle 多章命中取首并注明。",
        "导读第二段：汪曾祺的文字冲淡平和，把水乡风物写得像一幅水墨小品。",
      ],
    },
    {
      title: "第三章·示例小说正文",
      paragraphs: [
        "明海出家已经四年了。他是十三岁那年来的，今年十七岁，法名明海，平时大伙儿都叫他小明子。",
        "荸荠庵在县城东门外，四周都是水，出门就得坐船，院子里种着几棵老银杏树。",
        "小英子每天撑着小划子去摘菱角，船桨点在水面上，荡开一圈一圈细碎的涟漪。",
      ],
    },
  ];

  const saved = store.saveBookWithChapters({
    sha256: "v0215_shoujie_test_hash_001",
    title: "示例小说",
    author: "汪曾祺",
    format: "epub",
    sourceType: "upload",
    filePath: path.join(tmpDir, "books", "shoujie.epub"),
    fileSize: 4096,
    chapters,
    now: Date.now(),
  });

  // 模拟 host 现网现场：书签停在序章 (1, 14)
  store.upsertBookBookmark(saved.book.id, 1, 14, Date.now());

  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({
      outputDir: path.join(tmpDir, "out"),
      inboxDir: path.join(tmpDir, "inbox"),
      allowedReadDirs: [],
    }),
    bookLibrary: library,
    projectRoot: tmpDir,
  });

  const ctx = {
    attachments: [],
    outputDir: path.join(tmpDir, "out"),
    allowedReadDirs: [],
  };

  return {
    tmpDir,
    store,
    library,
    bus,
    ctx,
    book: saved.book,
    cleanup() {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("1. v0.2.15 version & schema constraints + read_book_passage chapterIndex / paragraphIndex jump and bookmark update", async () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+/);
  assert.equal(SCHEMA_VERSION, 8);

  const fx = createShoujieBookFixture();
  try {
    // 1) 向后兼容：不传跳转参数时，从当前书签 (1, 14) 顺序往后读，并在返回结果中明确标出当前位置与总章数
    const seqRes = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", paragraphs: 1, advanceBookmark: false },
      fx.ctx
    );
    assert.equal(seqRes.ok, true);
    assert.match(seqRes.content, /chapterIndex=1/);
    assert.match(seqRes.content, /第 2\/5 章/);
    assert.match(seqRes.content, /序章·水乡旧事/);
    assert.match(seqRes.content, /paragraphIndex=14/);
    assert.match(seqRes.content, /序章第 15 段/);
    assert.match(seqRes.content, /书签未更新/);

    // 确认 advanceBookmark=false 未改动书签
    const bmStill = fx.store.getBookBookmark(fx.book.id);
    assert.equal(bmStill?.chapter_index, 1);
    assert.equal(bmStill?.paragraph_index, 14);

    // 2) 直接从序章 (1, 14) 跳转到正文 (4, 0)「明海出家已经四年了」并推进书签
    const jumpRes = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterIndex: 4, paragraphIndex: 0, paragraphs: 1 },
      fx.ctx
    );
    assert.equal(jumpRes.ok, true);
    assert.match(jumpRes.content, /chapterIndex=4/);
    assert.match(jumpRes.content, /第 5\/5 章/);
    assert.match(jumpRes.content, /第三章·示例小说正文/);
    assert.match(jumpRes.content, /paragraphIndex=0/);
    assert.match(jumpRes.content, /明海出家已经四年了/);
    assert.match(jumpRes.content, /最新书签已更新至：chapterIndex=4.*paragraphIndex=1/);

    const bmAfterJump = fx.store.getBookBookmark(fx.book.id);
    assert.equal(bmAfterJump?.chapter_index, 4);
    assert.equal(bmAfterJump?.paragraph_index, 1);

    // 3) 再次跳到 (4, 2) 读取指定段落
    const jumpPara2 = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterIndex: 4, paragraphIndex: 2, paragraphs: 1, advanceBookmark: false },
      fx.ctx
    );
    assert.equal(jumpPara2.ok, true);
    assert.match(jumpPara2.content, /paragraphIndex=2/);
    assert.match(jumpPara2.content, /小英子每天撑着小划子/);
  } finally {
    fx.cleanup();
  }
});

test("2. v0.2.15 read_book_passage supports chapterTitle substring match (with multi-match notice) and resetBookmark", async () => {
  const fx = createShoujieBookFixture();
  try {
    // 1) chapterTitle 命中多章（「示例小说」同时命中 chapterIndex=3 和 4），取首个并注明
    const multiRes = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterTitle: "示例小说", paragraphs: 1 },
      fx.ctx
    );
    assert.equal(multiRes.ok, true);
    assert.match(multiRes.content, /chapterIndex=3/);
    assert.match(multiRes.content, /第二章·示例小说导读/);
    assert.match(multiRes.content, /共命中 2 章/);
    assert.match(multiRes.content, /chapterIndex=4「第三章·示例小说正文」/);

    // 2) chapterTitle 精确命中正文 + paragraphIndex=1
    const exactTitleRes = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterTitle: "示例小说正文", paragraphIndex: 1, paragraphs: 1 },
      fx.ctx
    );
    assert.equal(exactTitleRes.ok, true);
    assert.match(exactTitleRes.content, /chapterIndex=4/);
    assert.match(exactTitleRes.content, /paragraphIndex=1/);
    assert.match(exactTitleRes.content, /荸荠庵在县城东门外/);

    // 3) resetBookmark: true 等同跳回 (0, 0) 并更新书签（即使误传 paragraphIndex 也不影响 reset）
    const resetRes = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", resetBookmark: true, paragraphIndex: 99, paragraphs: 1 },
      fx.ctx
    );
    assert.equal(resetRes.ok, true);
    assert.match(resetRes.content, /chapterIndex=0/);
    assert.match(resetRes.content, /paragraphIndex=0/);
    assert.match(resetRes.content, /版权与说明/);
    assert.match(resetRes.content, /本书收录汪曾祺短篇小说代表作/);

    const bmReset = fx.store.getBookBookmark(fx.book.id);
    assert.equal(bmReset?.chapter_index, 0);
    assert.equal(bmReset?.paragraph_index, 1);
  } finally {
    fx.cleanup();
  }
});

test("3. v0.2.15 read_book_passage out-of-bounds & invalid jump parameters return clear errors", async () => {
  const fx = createShoujieBookFixture();
  try {
    // chapterIndex 越界（大于等于总章数）
    const highCh = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterIndex: 5 },
      fx.ctx
    );
    assert.equal(highCh.ok, false);
    assert.match(highCh.content, /越界或无效/);
    assert.match(highCh.content, /共 5 章/);

    // chapterIndex 负数
    const negCh = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterIndex: -1 },
      fx.ctx
    );
    assert.equal(negCh.ok, false);
    assert.match(negCh.content, /越界或无效/);
    assert.match(negCh.content, /共 5 章/);

    // paragraphIndex 越界（chapterIndex=4 仅 3 段，有效范围 0~2）
    const highPara = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterIndex: 4, paragraphIndex: 3 },
      fx.ctx
    );
    assert.equal(highPara.ok, false);
    assert.match(highPara.content, /paragraphIndex=3/);
    assert.match(highPara.content, /共 3 段/);

    // chapterTitle 未命中任何章节
    const missTitle = await fx.bus.callTool(
      "read_book_passage",
      { book: "示例小说", chapterTitle: "不存在的章节名" },
      fx.ctx
    );
    assert.equal(missTitle.ok, false);
    assert.match(missTitle.content, /未找到标题包含/);
    assert.match(missTitle.content, /共 5 章/);
    assert.match(missTitle.content, /list_book_chapters/);

    // 越界报错不得污染原书签 (1, 14)
    const bmUnchanged = fx.store.getBookBookmark(fx.book.id);
    assert.equal(bmUnchanged?.chapter_index, 1);
    assert.equal(bmUnchanged?.paragraph_index, 14);
  } finally {
    fx.cleanup();
  }
});

test("4. v0.2.15 list_book_chapters returns TOC (chapterIndex, title, paragraphs, chars) and current bookmark", async () => {
  const fx = createShoujieBookFixture();
  try {
    const tools = await fx.bus.listTools(fx.ctx);
    const toolNames = tools.map((t) => t.function.name);
    assert.equal(toolNames.includes("list_book_chapters"), true);

    const readTool = tools.find((t) => t.function.name === "read_book_passage");
    const props = /** @type {Record<string, any>} */ (readTool?.function?.parameters?.properties || {});
    assert.ok(props.chapterIndex);
    assert.ok(props.paragraphIndex);
    assert.ok(props.chapterTitle);
    assert.ok(props.resetBookmark);

    // 底层结构化返回校验
    const structured = fx.library.listBookChapters("示例小说");
    assert.equal(structured.ok, true);
    if (structured.ok) {
      assert.equal(structured.totalChapters, 5);
      assert.equal(structured.chapters.length, 5);
      assert.equal(structured.chapters[4].chapterIndex, 4);
      assert.equal(structured.chapters[4].title, "第三章·示例小说正文");
      assert.equal(structured.chapters[4].paragraphCount, 3);
      assert.ok(structured.chapters[4].charCount > 80);
      assert.equal(structured.bookmark.chapter_index, 1);
      assert.equal(structured.bookmark.paragraph_index, 14);
    }

    // MCP 工具输出校验
    const tocRes = await fx.bus.callTool("list_book_chapters", { book: "示例小说" }, fx.ctx);
    assert.equal(tocRes.ok, true);
    assert.match(tocRes.content, /《示例小说》目录/);
    assert.match(tocRes.content, /共 5 章/);
    assert.match(tocRes.content, /当前书签：chapterIndex=1.*paragraphIndex=14/);
    assert.match(tocRes.content, /\[chapterIndex=1\] 序章·水乡旧事（16 段，约 \d+ 字） ← 当前书签/);
    assert.match(tocRes.content, /\[chapterIndex=4\] 第三章·示例小说正文（3 段，约 \d+ 字）/);

    // 分页参数 limit / offset 校验
    const pageRes = await fx.bus.callTool(
      "list_book_chapters",
      { book: "示例小说", limit: 2, offset: 3 },
      fx.ctx
    );
    assert.equal(pageRes.ok, true);
    assert.match(pageRes.content, /本次展示 2 章，起始偏移 3/);
    assert.match(pageRes.content, /\[chapterIndex=3\] 第二章·示例小说导读/);
    assert.match(pageRes.content, /\[chapterIndex=4\] 第三章·示例小说正文/);
  } finally {
    fx.cleanup();
  }
});
