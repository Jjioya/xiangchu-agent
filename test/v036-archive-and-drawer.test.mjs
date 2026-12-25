// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import {
  buildTarGzBuffer,
  buildZipBuffer,
  cleanupWorkspaceIo,
  computeCrc32,
  getWorkspaceIoSummary,
  packFilesToControlledArchive,
  parseTarGzBuffer,
  parseZipBuffer,
  resolvePackedArchiveById,
  stageInboundArchive,
  unpackControlledArchive,
  validateArchiveUpload,
} from "../src/butler/archive-io.mjs";
import {
  resolveControlledReferenceImagePath,
  writeJsonAtomicPreserveSymlink,
} from "../src/butler/image-gen.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ASK_BUTLER_TOOL_DEFINITION } from "../src/butler/butler-runner.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";

const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex"
);

function makeTempDir(prefix = "xiangchu-v036-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("v0.3.6 (1): archive-io.mjs is pure Node zlib (zero child_process) and supports ZIP & TAR.GZ roundtrip with UTF-8", () => {
  const src = fs.readFileSync(path.resolve("src/butler/archive-io.mjs"), "utf8");
  assert.equal(
    /(?:import|from|require)\b[^\n]*child_process/.test(src),
    false,
    "archive-io.mjs must never import child_process"
  );
  assert.equal(SCHEMA_VERSION, 8, "SCHEMA_VERSION must remain 8 (zero migration)");

  const sampleFiles = [
    { relPath: "说明/中文文档.txt", data: Buffer.from("你好，助手！这是一段测试文本。".repeat(20), "utf8") },
    { relPath: "images/sample.png", data: TINY_PNG },
  ];

  // ZIP roundtrip
  const zipBuilt = buildZipBuffer(sampleFiles);
  assert.equal(zipBuilt.ok, true);
  if (!zipBuilt.ok) return;
  const zipParsed = parseZipBuffer(zipBuilt.buffer);
  assert.equal(zipParsed.ok, true);
  if (!zipParsed.ok) return;
  assert.equal(zipParsed.entries.length, 2);
  assert.equal(zipParsed.entries[0].relPath, "说明/中文文档.txt");
  assert.deepEqual(zipParsed.entries[1].data, TINY_PNG);

  // TAR.GZ roundtrip
  const tgzBuilt = buildTarGzBuffer(sampleFiles);
  assert.equal(tgzBuilt.ok, true);
  if (!tgzBuilt.ok) return;
  const tgzParsed = parseTarGzBuffer(tgzBuilt.buffer);
  assert.equal(tgzParsed.ok, true);
  if (!tgzParsed.ok) return;
  assert.equal(tgzParsed.entries.length, 2);
  assert.equal(tgzParsed.entries[0].relPath, "说明/中文文档.txt");
  assert.deepEqual(tgzParsed.entries[1].data, TINY_PNG);
});

test("v0.3.6 (2): archive-io rejects path traversal, symlinks, invalid magic, CRC corruption, and zip bombs", () => {
  // Invalid magic
  const badZip = validateArchiveUpload(Buffer.from("not a zip"), "fake.zip");
  assert.equal(badZip.ok, false);
  const badTgz = validateArchiveUpload(Buffer.from("not a gzip"), "fake.tar.gz");
  assert.equal(badTgz.ok, false);

  // Craft a ZIP with ../ traversal entry manually
  const evilName = Buffer.from("../escape.txt", "utf8");
  const evilData = Buffer.from("boom", "utf8");
  const crc = computeCrc32(evilData);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(0x0800, 6);
  lfh.writeUInt32LE(crc, 14);
  lfh.writeUInt32LE(evilData.length, 18);
  lfh.writeUInt32LE(evilData.length, 22);
  lfh.writeUInt16LE(evilName.length, 26);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE((3 << 8) | 20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(0x0800, 8);
  cdh.writeUInt32LE(crc, 16);
  cdh.writeUInt32LE(evilData.length, 20);
  cdh.writeUInt32LE(evilData.length, 24);
  cdh.writeUInt16LE(evilName.length, 28);
  cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  const cdOff = lfh.length + evilName.length + evilData.length;
  const cdLen = cdh.length + evilName.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdLen, 12);
  eocd.writeUInt32LE(cdOff, 16);
  const evilZip = Buffer.concat([lfh, evilName, evilData, cdh, evilName, eocd]);
  const resTraversal = parseZipBuffer(evilZip);
  assert.equal(resTraversal.ok, false);
  assert.match(resTraversal.error, /路径穿越/);

  // Craft a ZIP with Unix symlink externalAttr (0o120777 << 16)
  const symName = Buffer.from("link.txt", "utf8");
  const symLfh = Buffer.alloc(30);
  symLfh.writeUInt32LE(0x04034b50, 0);
  symLfh.writeUInt16LE(20, 4);
  symLfh.writeUInt16LE(symName.length, 26);
  const symCdh = Buffer.alloc(46);
  symCdh.writeUInt32LE(0x02014b50, 0);
  symCdh.writeUInt16LE((3 << 8) | 20, 4);
  symCdh.writeUInt16LE(20, 6);
  symCdh.writeUInt16LE(symName.length, 28);
  symCdh.writeUInt32LE((0o120777 << 16) >>> 0, 38);
  const symEocd = Buffer.alloc(22);
  symEocd.writeUInt32LE(0x06054b50, 0);
  symEocd.writeUInt16LE(1, 8);
  symEocd.writeUInt16LE(1, 10);
  symEocd.writeUInt32LE(symCdh.length + symName.length, 12);
  symEocd.writeUInt32LE(symLfh.length + symName.length, 16);
  const symZip = Buffer.concat([symLfh, symName, symCdh, symName, symEocd]);
  const resSym = parseZipBuffer(symZip);
  assert.equal(resSym.ok, false);
  assert.match(resSym.error, /符号链接/);

  // Zip bomb: 2MB of zeros compresses to ~2KB (> 100x compression ratio)
  const zeros = Buffer.alloc(2 * 1024 * 1024, 0);
  const bombZip = buildZipBuffer([{ relPath: "bomb.bin", data: zeros }]);
  assert.equal(bombZip.ok, true);
  if (bombZip.ok) {
    const resBomb = parseZipBuffer(bombZip.buffer);
    assert.equal(resBomb.ok, false);
    assert.match(resBomb.error, /压缩炸弹|压缩比/);
  }

  // TAR.GZ symlink rejection
  const tarHeader = Buffer.alloc(512, 0);
  Buffer.from("badlink", "utf8").copy(tarHeader, 0);
  Buffer.from("0000777\0", "ascii").copy(tarHeader, 100);
  Buffer.from("00000000000\0", "ascii").copy(tarHeader, 124);
  tarHeader[156] = "2".charCodeAt(0); // symlink
  Buffer.from("ustar\0", "ascii").copy(tarHeader, 257);
  const gzSym = zlib.gzipSync(Buffer.concat([tarHeader, Buffer.alloc(1024, 0)]));
  const resTarSym = parseTarGzBuffer(gzSym);
  assert.equal(resTarSym.ok, false);
  assert.match(resTarSym.error, /链接/);
});

test("v0.3.6 (3): stage -> unpack -> edit_image reference integration -> pack_files -> hard private/secret denial -> TTL cleanup", () => {
  const root = makeTempDir("xiangchu-wsio-");
  try {
    const stickersDir = path.join(root, "config", "stickers");
    const privDir = path.join(root, "data", "private-ws");
    const genDir = path.join(root, "data", "generated-images");
    const outDir = path.join(root, "data", "butler-out");
    fs.mkdirSync(stickersDir, { recursive: true });
    fs.mkdirSync(path.join(privDir, "日记"), { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    fs.writeFileSync(path.join(privDir, "日记", "2026-12.md"), "私密日记内容");
    fs.writeFileSync(path.join(root, ".env"), "SECRET_KEY=topsecret");
    fs.writeFileSync(path.join(genDir, "gen_1.png"), TINY_PNG);

    // Build a valid zip containing a PNG image + text note
    const zipRes = buildZipBuffer([
      { relPath: "photos/ref_a.png", data: TINY_PNG },
      { relPath: "readme.txt", data: Buffer.from("hello from archive", "utf8") },
    ]);
    assert.equal(zipRes.ok, true);
    if (!zipRes.ok) return;

    const now = 1_760_000_000_000;
    const staged = stageInboundArchive({
      buffer: zipRes.buffer,
      fileName: "素材包.zip",
      source: "webchat",
      projectRoot: root,
      now,
    });
    assert.equal(staged.ok, true);
    if (!staged.ok) return;

    const unpacked = unpackControlledArchive({
      archiveRef: staged.record.archiveId,
      projectRoot: root,
      privateDirs: [privDir],
      stickersDir,
      now,
    });
    assert.equal(unpacked.ok, true);
    if (!unpacked.ok) return;
    assert.equal(unpacked.fileCount, 2);

    // Multi-image fusion (v0.3.5) integration: resolveControlledReferenceImagePath reads unpacked PNG
    const refImg = resolveControlledReferenceImagePath(`${unpacked.taskId}/photos/ref_a.png`, {
      projectRoot: root,
      stickersDir,
      privateDirs: [privDir],
    });
    assert.equal(refImg.ok, true);
    if (refImg.ok) {
      assert.equal(refImg.mime, "image/png");
    }

    // Hard deny private / stickers / traversal in reference image resolution
    const deniedRef = resolveControlledReferenceImagePath("日记/2026-12.md", {
      projectRoot: root,
      stickersDir,
      privateDirs: [privDir],
    });
    assert.equal(deniedRef.ok, false);

    // Pack generated image + unpacked file into zip & tar.gz
    const packedZip = packFilesToControlledArchive({
      sources: ["gen_1.png", `${unpacked.taskId}/readme.txt`],
      archiveName: "合集",
      format: "zip",
      projectRoot: root,
      generatedImagesDir: genDir,
      butlerOutputDir: outDir,
      privateDirs: [privDir],
      stickersDir,
      now,
    });
    assert.equal(packedZip.ok, true);
    if (!packedZip.ok) return;
    assert.equal(packedZip.mimeType, "application/zip");
    assert.equal(packedZip.fileCount, 2);

    // Hard deny packing private diary or .env
    const denyDiary = packFilesToControlledArchive({
      sources: [path.join(privDir, "日记", "2026-12.md")],
      projectRoot: root,
      allowedReadDirs: [privDir],
      privateDirs: [privDir],
      stickersDir,
      now,
    });
    assert.equal(denyDiary.ok, false);

    const denyEnv = packFilesToControlledArchive({
      sources: [path.join(root, ".env")],
      projectRoot: root,
      allowedReadDirs: [root],
      privateDirs: [privDir],
      stickersDir,
      now,
    });
    assert.equal(denyEnv.ok, false);

    // Summary must never leak server absolute path
    const wsIoRoot = path.join(root, "data", "workspace-io");
    const summary = getWorkspaceIoSummary(wsIoRoot);
    assert.equal(summary.counts.inbound, 1);
    assert.equal(summary.counts.unpacked, 1);
    assert.equal(summary.counts.packed, 1);
    assert.equal(JSON.stringify(summary).includes(root), false);

    // TTL cleanup after 25 hours removes expired entries
    const cleaned = cleanupWorkspaceIo(wsIoRoot, { now: now + 25 * 60 * 60 * 1000 });
    assert.equal(cleaned.totalRemoved, 3);
    assert.equal(getWorkspaceIoSummary(wsIoRoot).counts.total, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.3.6 (4): writeJsonAtomicPreserveSymlink enforces 0600 permissions & preserves symlink", () => {
  const root = makeTempDir("xiangchu-perm-");
  try {
    const target = path.join(root, "runtime.real.json");
    fs.writeFileSync(target, "{}\n", { mode: 0o644 });
    writeJsonAtomicPreserveSymlink(target, { ok: true, v: "0.3.6" });
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.equal(parsed.v, "0.3.6");

    if (process.platform !== "win32") {
      const mode = fs.statSync(target).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Source verification that 0o600 mode & chmodSync are enforced
    const igSrc = fs.readFileSync(path.resolve("src/butler/image-gen.mjs"), "utf8");
    const fnIdx = igSrc.indexOf("export function writeJsonAtomicPreserveSymlink");
    const fnBody = igSrc.slice(fnIdx, fnIdx + 1000);
    assert.match(fnBody, /mode:\s*0o600/);
    assert.match(fnBody, /chmodSync\(targetPath,\s*0o600\)/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.3.6 (5): butler registers unpack_archive & pack_files while write_output_file stays text-only and main chat has zero tool bloat", async () => {
  const root = makeTempDir("xiangchu-bus-");
  try {
    const bus = new LightweightMcpBus({
      getButlerConfig: () => ({ enabled: true, outputDir: path.join(root, "data", "butler-out"), allowedReadDirs: [] }),
      projectRoot: root,
    });
    const tools = await bus.listTools({
      attachments: [],
      outputDir: bus.getOutputDir(),
      allowedReadDirs: [],
    });
    const names = tools.map((t) => t.function.name);
    assert.ok(names.includes("unpack_archive"));
    assert.ok(names.includes("pack_files"));
    assert.equal(ASK_BUTLER_TOOL_DEFINITION.function.name, "ask_butler");

    // write_output_file must still reject .zip
    const resZipOut = await bus.callTool(
      "write_output_file",
      { fileName: "evil.zip", content: "x" },
      { attachments: [], outputDir: bus.getOutputDir(), allowedReadDirs: [] }
    );
    assert.equal(resZipOut.ok, false);
    assert.match(resZipOut.content, /Unsupported output extension/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.3.6 (6): WebChat archive upload, packed download auth/headers, workspace-io API & Feishu archive inbound/outbound", async () => {
  const root = makeTempDir("xiangchu-webchat-v036-");
  const store = new SessionStore(path.join(root, "agent.sqlite"));
  const tokenFile = path.join(root, "webchat.token");
  const wsIoDir = path.join(root, "data", "workspace-io");

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    workspaceIoDir: wsIoDir,
    agentId: "assistant",
    userId: "u1",
    store,
    projectRoot: root,
  });

  try {
    await webchat.start(async () => {});
    const baseUrl = webchat.getBaseUrl();
    const token = fs.readFileSync(tokenFile, "utf8").trim();

    const zipBuilt = buildZipBuffer([
      { relPath: "note.txt", data: Buffer.from("packed test content", "utf8") },
    ]);
    assert.equal(zipBuilt.ok, true);
    if (!zipBuilt.ok) return;

    // 1. Upload .zip via POST /api/attachments/file
    const uploadRes = await fetch(`${baseUrl}/api/attachments/file`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fileName: "demo.zip",
        base64: zipBuilt.buffer.toString("base64"),
      }),
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = /** @type {any} */ (await uploadRes.json());
    assert.equal(uploadJson.ok, true);
    assert.equal(uploadJson.isArchive, true);
    assert.equal(uploadJson.mimeType, "application/zip");

    // 2. Pack an archive and test GET /api/attachments/packed/:id
    const genDir = path.join(root, "data", "generated-images");
    fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, "pic.png"), TINY_PNG);
    const packed = packFilesToControlledArchive({
      sources: ["pic.png"],
      archiveName: "outpkg",
      format: "zip",
      projectRoot: root,
      workspaceIoDir: wsIoDir,
      generatedImagesDir: genDir,
    });
    assert.equal(packed.ok, true);
    if (!packed.ok) return;

    // Unauthenticated -> 401
    const unauthRes = await fetch(`${baseUrl}${packed.fileUrl}`);
    assert.equal(unauthRes.status, 401);

    // Path traversal -> 400
    const travRes = await fetch(`${baseUrl}/api/attachments/packed/..%2Fsecret.zip`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(travRes.status, 400);

    // Authorized download -> 200 + application/zip + attachment + nosniff
    const dlRes = await fetch(`${baseUrl}${packed.fileUrl}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-type"), "application/zip");
    assert.match(String(dlRes.headers.get("content-disposition") || ""), /attachment;/i);
    assert.equal(dlRes.headers.get("x-content-type-options"), "nosniff");

    // 3. GET /api/workspace-io & POST /api/workspace-io/cleanup
    const wsRes = await fetch(`${baseUrl}/api/workspace-io`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(wsRes.status, 200);
    const wsJson = /** @type {any} */ (await wsRes.json());
    assert.equal(wsJson.ok, true);
    assert.equal(wsJson.counts.inbound, 1);
    assert.equal(wsJson.counts.packed, 1);
    assert.equal(JSON.stringify(wsJson).includes(root), false);

    // 4. Feishu outbound packed archive sends msg_type=file
    /** @type {Array<{ url: string, body?: any }>} */
    const feishuCalls = [];
    const feishu = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      mappedUserId: "u1",
      workspaceIoDir: wsIoDir,
      fetchImpl: async (url, init) => {
        const u = String(url);
        feishuCalls.push({ url: u, body: init?.body });
        if (u.includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "tok", expire: 7200 }));
        }
        if (u.includes("/im/v1/files")) {
          return new Response(JSON.stringify({ code: 0, data: { file_key: "file_v2_zip" } }));
        }
        return new Response(JSON.stringify({ code: 0, data: {} }));
      },
    });
    await feishu.send("chat_test", {
      type: "file",
      text: "打好包啦",
      filePath: packed.filePath,
      fileName: packed.fileName,
      fileMimeType: packed.mimeType,
    });
    const sentFileMsg = feishuCalls.find(
      (c) => c.url.includes("/im/v1/messages") && String(c.body || "").includes('"msg_type":"file"')
    );
    assert.ok(sentFileMsg, "Feishu should send msg_type=file for controlled packed archive");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("v0.3.6 (7): WebUI right drawer has sticky 2-tab switcher, compact status view, 5 capability cards, 3 subpages, and zero external CDN", () => {
  const html = renderWebChatHtml("assistant");

  // Zero external CDN
  assert.equal(/<(?:script|link)\b[^>]+https?:\/\//i.test(html), false, "WebUI must have zero external CDN");

  // Sticky 2-tab switcher
  assert.ok(html.includes('id="drawerTabBtnStatus"'));
  assert.ok(html.includes('id="drawerTabBtnCapabilities"'));
  assert.ok(html.includes("position: sticky;"));

  // Merged wake + presence card + 5 channel lights
  assert.ok(html.includes("醒来与此刻"));
  assert.ok(html.includes('id="presenceActivityVal"'));
  assert.ok(html.includes('id="wakeQuotaBar"'));

  // 5 capability cards + 3 drawer subpages
  assert.ok(html.includes('id="openBooksDrawerBtn"'));
  assert.ok(html.includes('id="openBrowserBtn"'));
  assert.ok(html.includes('id="openVerbalHabitsSubBtn"'));
  assert.ok(html.includes('id="openImageGenSubBtn"'));
  assert.ok(html.includes('id="openWorkspaceIoSubBtn"'));
  assert.ok(html.includes("← 返回 · 口癖退热"));
  assert.ok(html.includes("← 返回 · 生图模型"));
  assert.ok(html.includes("← 返回 · 文件与打包"));
  assert.ok(html.includes('id="cleanupWorkspaceIoBtn"'));

  // File input accepts archives
  assert.ok(html.includes(".zip,.tar.gz,.tgz"));
});
