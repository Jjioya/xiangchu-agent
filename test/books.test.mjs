// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionStore } from "../src/core/session-store.mjs";
import {
  BookLibrary,
  computeBufferSha256,
  splitPassageIntoShortSegments,
} from "../src/core/book-library.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";

/**
 * 构造最小合法 Stored(method=0) ZIP/EPUB Buffer（零第三方依赖）
 * @param {Array<{ name: string, data: Buffer | string }>} files
 * @returns {Buffer}
 */
function buildStoredZip(files) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const dataBuf = Buffer.isBuffer(file.data)
      ? file.data
      : Buffer.from(file.data, "utf8");

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(dataBuf.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, dataBuf);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(dataBuf.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function makeSampleEpubBuffer() {
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>夜航船小记</dc:title>
    <dc:creator>测试作者</dc:creator>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="c1"/>
    <itemref idref="c2"/>
  </spine>
</package>`;

  const ncx = `<?xml version="1.0" encoding="utf-8"?>
<ncx><navMap>
  <navPoint id="n1"><navLabel><text>第一章 夜灯初上</text></navLabel><content src="ch1.xhtml"/></navPoint>
  <navPoint id="n2"><navLabel><text>第二章 晨雾渡口</text></navLabel><content src="ch2.xhtml"/></navPoint>
</navMap></ncx>`;

  const ch1 = `<html><body><h1>第一章 夜灯初上</h1>
<p>晚风拂过江面，远处的渔火一盏盏亮起来。船夫收起竹篙，轻轻哼着旧曲子。空气里带着一点淡淡的潮气。</p>
<p>舱里温着一壶花茶，杯口冒着细细的热气。大家都不急着说话，只听着水声拍打船帮。</p>
</body></html>`;

  const ch2 = `<html><body><h1>第二章 晨雾渡口</h1>
<p>天刚蒙蒙亮，渡口边的石阶还沾着露水。早起的挑夫已经走过青石板路。</p>
</body></html>`;

  return buildStoredZip([
    { name: "mimetype", data: "application/epub+zip" },
    { name: "OEBPS/content.opf", data: opf },
    { name: "OEBPS/toc.ncx", data: ncx },
    { name: "OEBPS/ch1.xhtml", data: ch1 },
    { name: "OEBPS/ch2.xhtml", data: ch2 },
  ]);
}

test("BookLibrary enforces SHA-256 deduplication, one-time chapter/paragraph SQLite cache, externalDir read-only mount, and bookmark reading", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-books-"));
  const uploadDir = path.join(tmpDir, "books-upload");
  const externalDir = path.join(tmpDir, "external-books");
  fs.mkdirSync(externalDir, { recursive: true });

  const extTxtPath = path.join(externalDir, "夏夜散记.txt");
  fs.writeFileSync(
    extTxtPath,
    [
      "第一章 院子里的风",
      "夏天的傍晚总是来得很慢，蝉鸣渐渐稀了下去。院子里的栀子花刚好开了两朵。",
      "搬一把竹椅坐在檐下，手边放着切好的冰西瓜。",
      "",
      "第二章 雨后晚霞",
      "阵雨刚停，西边的云被夕阳烧成橘红色。空气清凉得像刚洗过一样。",
    ].join("\n"),
    "utf8"
  );

  const store = new SessionStore(":memory:");
  const library = new BookLibrary({
    store,
    getBooksConfig: () => ({
      uploadDir,
      externalDir,
      maxBookBytes: 5 * 1024 * 1024,
    }),
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    // 1. Ingest EPUB upload -> splits once into book_chapters & book_paragraphs
    const epubBuf = makeSampleEpubBuffer();
    const first = library.ingestUpload(epubBuf, "night-boat.epub");
    assert.equal(first.ok, true);
    if (!first.ok) throw new Error("unexpected");
    assert.equal(first.deduplicated, false);
    assert.equal(first.book.title, "夜航船小记");
    assert.equal(first.book.author, "测试作者");
    assert.equal(first.book.format, "epub");
    assert.equal(first.book.sha256, computeBufferSha256(epubBuf));
    assert.equal(first.book.chapter_count, 2);
    assert.equal(first.book.paragraph_count, 3);
    assert.equal(first.bookmark.chapter_index, 0);
    assert.equal(first.bookmark.paragraph_index, 0);

    // 2. Duplicate upload (even under a different filename!) -> SHA-256 dedup returns existing record without re-splitting
    const dup = library.ingestUpload(epubBuf, "renamed-copy.epub");
    assert.equal(dup.ok, true);
    if (!dup.ok) throw new Error("unexpected");
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.book.id, first.book.id);
    assert.equal(store.listBookChapters(first.book.id).length, 2);

    // 3. ExternalDir read-only mount indexes TXT without copying original file into uploadDir
    const scan1 = library.scanExternalDir();
    assert.equal(scan1.scanned, 1);
    assert.equal(scan1.added, 1);
    const uploadEntries = fs.existsSync(uploadDir) ? fs.readdirSync(uploadDir) : [];
    assert.equal(uploadEntries.some((f) => f.includes("夏夜散记")), false);
    const extBook = store.findBookByQuery("夏夜散记");
    assert.ok(extBook);
    assert.equal(extBook.source_type, "external");
    assert.equal(extBook.chapter_count, 2);
    assert.equal(extBook.paragraph_count, 3);

    // Rescanning skips existing SHA-256
    const scan2 = library.scanExternalDir();
    assert.equal(scan2.added, 0);
    assert.equal(scan2.skipped, 1);

    // 4. Delete original EPUB file from disk to prove subsequent reads strictly hit SQLite index cache (never re-parse!)
    fs.unlinkSync(first.book.file_path);

    // 5. 「今晚念一段」 via BookLibrary & Butler MCP tool: 1~3 substantial paragraph segments (never tiny fragments) + voice hint + automatic bookmark advance
    const nightTs = new Date(2026, 6, 10, 23, 0, 0).getTime();
    const p1 = library.readNextPassage(first.book.id, { paragraphs: 1, now: nightTs });
    assert.equal(p1.ok, true);
    assert.equal(p1.finished, false);
    assert.equal(p1.chapterIndex, 0);
    assert.equal(p1.chapterTitle, "第一章 夜灯初上");
    assert.equal(p1.startParagraphIndex, 0);
    assert.ok(Array.isArray(p1.segments) && p1.segments.length >= 1 && p1.segments.length <= 3);
    assert.equal(p1.recommendedVoice, "[voice: 轻声]");
    assert.equal(p1.bookmark?.chapter_index, 0);
    assert.equal(p1.bookmark?.paragraph_index, 1);

    // Read next via Butler safe read-only tool
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, outputDir: path.join(tmpDir, "out") }),
      bookLibrary: library,
      projectRoot: tmpDir,
      logger: { info() {}, warn() {}, error() {} },
    });
    const ctx = { attachments: [], outputDir: path.join(tmpDir, "out"), allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    const toolNames = tools.map((t) => t.function.name);
    assert.equal(toolNames.includes("list_books"), true);
    assert.equal(toolNames.includes("read_book_passage"), true);

    const readToolRes = await bus.callTool(
      "read_book_passage",
      { book: "夜航船小记", paragraphs: 1 },
      ctx
    );
    assert.equal(readToolRes.ok, true);
    assert.match(readToolRes.content, /夜航船小记/);
    assert.match(readToolRes.content, /\[voice: (?:温柔|轻声)\]/);
    // Bookmark advanced from (0,1) -> (1,0) across chapter boundary!
    const bmAfterCh1 = store.getBookBookmark(first.book.id);
    assert.equal(bmAfterCh1?.chapter_index, 1);
    assert.equal(bmAfterCh1?.paragraph_index, 0);

    // Read final paragraph in chapter 2
    const p3 = library.readNextPassage(first.book.id, { paragraphs: 2 });
    assert.equal(p3.ok, true);
    assert.equal(p3.finished, false);
    assert.equal(p3.chapterIndex, 1);
    assert.equal(p3.chapterTitle, "第二章 晨雾渡口");

    // Next read reports finished cleanly
    const pEnd = library.readNextPassage(first.book.id, { paragraphs: 1 });
    assert.equal(pEnd.ok, true);
    assert.equal(pEnd.finished, true);

    // Short passage stays as 1 cohesive segment (never chopped into tiny fragmented sentences)
    const segs = splitPassageIntoShortSegments("第一句在这里。第二句在这里。第三句在这里。第四句在这里。");
    assert.ok(segs.length >= 1 && segs.length <= 3);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("WebChat POST /api/books and GET /api/books enforce Bearer auth, validation, and SHA-256 deduplication", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-books-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const store = new SessionStore(":memory:");
  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => ({
      uploadDir: path.join(tmpDir, "books"),
      externalDir: "",
      maxBookBytes: 1024 * 1024,
    }),
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    agentId: "assistant",
    userId: "user1",
    store,
    bookLibrary,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();
    const epubBuf = makeSampleEpubBuffer();

    // 1. Missing Bearer token -> 401
    const unauth = await fetch(`${base}/api/books`, {
      method: "POST",
      headers: { "X-File-Name": "night.epub" },
      body: epubBuf,
    });
    assert.equal(unauth.status, 401);

    // 2. Invalid extension (.pdf) or path traversal -> 400
    const badExt = await fetch(`${base}/api/books`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": "bad.pdf",
      },
      body: Buffer.from("%PDF-1.4 test"),
    });
    assert.equal(badExt.status, 400);

    const badPath = await fetch(`${base}/api/books`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": encodeURIComponent("../escape.txt"),
      },
      body: Buffer.from("hello"),
    });
    assert.equal(badPath.status, 400);

    // 3. Upload EPUB -> 200 & deduplicated=false
    const res1 = await fetch(`${base}/api/books`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": encodeURIComponent("夜航船.epub"),
      },
      body: epubBuf,
    });
    assert.equal(res1.status, 200);
    const data1 = /** @type {any} */ (await res1.json());
    assert.equal(data1.ok, true);
    assert.equal(data1.deduplicated, false);
    assert.equal(data1.book.title, "夜航船小记");

    // 4. Re-upload identical EPUB -> 200 & deduplicated=true, same book id
    const res2 = await fetch(`${base}/api/books`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": encodeURIComponent("夜航船-副本.epub"),
      },
      body: epubBuf,
    });
    assert.equal(res2.status, 200);
    const data2 = /** @type {any} */ (await res2.json());
    assert.equal(data2.ok, true);
    assert.equal(data2.deduplicated, true);
    assert.equal(data2.book.id, data1.book.id);

    // 5. GET /api/books lists single deduplicated book with bookmark
    const listRes = await fetch(`${base}/api/books`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(listRes.status, 200);
    const listData = /** @type {any} */ (await listRes.json());
    assert.equal(listData.books.length, 1);
    assert.equal(listData.books[0].bookmark.chapter_index, 0);
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
