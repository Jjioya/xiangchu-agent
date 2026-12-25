// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import {
  extractDocumentText,
  extractAndResolveStickerTag,
  resolveControlledOutputPath,
} from "../src/core/file-utils.mjs";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
]);

/**
 * 构造一个最小合法 ZIP / EPUB 缓冲区（含 OPF spine 与 XHTML 章节）
 * @param {Array<{ name: string, data: Buffer }>} files
 * @returns {Buffer}
 */
function buildMinimalZipBuffer(files) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const f of files) {
    const nameBuf = Buffer.from(f.name, "utf8");
    const deflated = zlib.deflateRawSync(f.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt32LE(0, 14); // crc (ignored by reader)
    localHeader.writeUInt32LE(deflated.length, 18);
    localHeader.writeUInt32LE(f.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, deflated);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(deflated.length, 20);
    centralHeader.writeUInt32LE(f.data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + deflated.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

/**
 * 构造一个含 FlateDecode 压缩流的最小合法 PDF 缓冲区
 * @param {string} asciiText
 * @returns {Buffer}
 */
function buildMinimalPdfBuffer(asciiText) {
  const streamBody = `BT /F1 12 Tf 72 720 Td (${asciiText}) Tj ET`;
  const compressed = zlib.deflateSync(Buffer.from(streamBody, "latin1"));
  return Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length " + compressed.length + " /Filter /FlateDecode >>\nstream\n", "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1"),
  ]);
}

test("Document parsers extract clean text from txt, epub (ZIP+OPF+XHTML), and pdf (FlateDecode)", () => {
  const txtRes = extractDocumentText(Buffer.from("\uFEFF第一行\n第二行", "utf8"), "a.txt");
  assert.equal(txtRes.text, "第一行\n第二行");

  const epubBuf = buildMinimalZipBuffer([
    { name: "mimetype", data: Buffer.from("application/epub+zip", "utf8") },
    {
      name: "OEBPS/content.opf",
      data: Buffer.from(
        `<package><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`,
        "utf8"
      ),
    },
    {
      name: "OEBPS/ch1.xhtml",
      data: Buffer.from(
        `<html><body><h1>第一章</h1><p>助手与墨露的测试章节 &amp; 记录。</p></body></html>`,
        "utf8"
      ),
    },
  ]);
  const epubRes = extractDocumentText(epubBuf, "book.epub");
  assert.match(epubRes.text, /第一章/);
  assert.match(epubRes.text, /助手与墨露的测试章节 & 记录。/);

  const pdfBuf = buildMinimalPdfBuffer("Hello Butler PDF 2026");
  const pdfRes = extractDocumentText(pdfBuf, "report.pdf");
  assert.equal(pdfRes.text, "Hello Butler PDF 2026");
});

test("POST /api/attachments/file enforces 401 auth, 413 size limit, 400 invalid ext/traversal, and txt/epub/pdf butler loop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-attach-io-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const uploadDir = path.join(tmpDir, "uploads");
  const outDir = path.join(tmpDir, "butler-out");
  const stickersDir = path.join(tmpDir, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.writeFileSync(path.join(stickersDir, "开心.png"), VALID_PNG);
  // 放一张目录外的敏感图片用于测试路径穿越拒绝
  fs.writeFileSync(path.join(tmpDir, "secret.png"), VALID_PNG);

  const store = new SessionStore(":memory:");
  const runtimeCfg = {
    models: {
      chat: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "mock",
        model: "mock-chat",
        stripHistoryThinking: true,
      },
      worker: {
        provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
        baseUrl: "http://mock.local",
        apiKey: "mock",
        model: "mock-worker",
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
      role: /** @type {'system'} */ ("system"),
      maxMemories: 2,
      maxOpenLoops: 3,
      openLoopTtlDays: 14,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音条这边暂时还听不了，先打字发我吧。",
      outboundTtsEnabled: false,
    },
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: outDir,
      mcpServers: [],
    },
    images: {
      whitelistDir: stickersDir,
    },
  };

  /** @type {string[]} */
  const parsedDocContents = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      if (role === "chat") {
        if (Array.isArray(opts?.tools) && opts.tools.length > 0) {
          return {
            content: "",
            usage: { prompt_tokens: 100 },
            toolCalls: [
              {
                id: "call_doc_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "解析用户上传的文档" }),
                },
              },
            ],
          };
        }
        const toolMsg = messages.find((m) => m.role === "tool");
        const summary = toolMsg ? JSON.parse(String(toolMsg.content)).summary : "";
        return {
          content: `文档读完啦：${summary} [img: 开心]`,
          usage: { prompt_tokens: 130 },
        };
      }

      // Worker: call parse_document first, then summarize
      const parseToolMsg = messages.find((m) => m.role === "tool" && m.name === "parse_document");
      if (!parseToolMsg) {
        return {
          content: "",
          usage: { prompt_tokens: 80 },
          toolCalls: [
            {
              id: "w_parse",
              type: "function",
              function: {
                name: "parse_document",
                arguments: JSON.stringify({}),
              },
            },
          ],
        };
      }
      const extracted = String(parseToolMsg.content || "");
      parsedDocContents.push(extracted);
      return {
        content: `已提取正文：${extracted.replace(/\s+/g, " ").slice(0, 80)}`,
        usage: { prompt_tokens: 110 },
      };
    },
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeCfg.butler,
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });
  const butlerRunner = new ButlerRunner({
    llmRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeCfg,
    logger: { info() {}, warn() {}, error() {} },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: false,
          appId: "",
          appSecret: "",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile },
      },
      ecosystem: {
        memory: {
          mode: "read_only",
          socketPath: "",
          tokenFile: "",
          owner: "assistant",
          namespace: "personal",
          persona: "assistant",
        },
      },
    },
    getRuntimeConfig: () => runtimeCfg,
    staticPrefixMessages: [{ role: "system", content: "STATIC" }],
    store,
    rollover: new RolloverCoordinator(store),
    memoryClient: new ReadOnlyMemoryClient(
      {
        mode: "read_only",
        socketPath: "",
        tokenFile: "",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
      { logger: { info() {}, warn() {}, error() {} } }
    ),
    llmRouter,
    butlerRunner,
    mcpBus,
    projectRoot: tmpDir,
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    uploadDir,
    butlerOutputDir: outDir,
    stickerWhitelistDir: stickersDir,
    maxFileBytes: 4096, // 小上限方便测试 413
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. Missing Bearer token -> 401
    const unauth = await fetch(`${base}/api/attachments/file`, {
      method: "POST",
      headers: { "X-File-Name": "a.txt" },
      body: "hello",
    });
    assert.equal(unauth.status, 401);

    // 2. Oversized file -> 413
    const tooBig = await fetch(`${base}/api/attachments/file`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": "big.txt",
      },
      body: Buffer.alloc(5000, 0x61),
    });
    assert.equal(tooBig.status, 413);

    // 3. Disallowed extension (.exe / .sh) -> 400
    const badExt = await fetch(`${base}/api/attachments/file`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": "malware.sh",
      },
      body: "#!/bin/sh\necho hi",
    });
    assert.equal(badExt.status, 400);

    // 4. Path traversal in filename -> 400
    const traversal = await fetch(`${base}/api/attachments/file`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "X-File-Name": encodeURIComponent("../../etc/passwd.txt"),
      },
      body: "fake",
    });
    assert.equal(traversal.status, 400);

    // 5. Valid PDF upload -> chat -> ask_butler parses PDF -> returns cleaned reply + matched sticker -> cleans temp upload
    const pdfBuf = buildMinimalPdfBuffer("PDF_E2E_TOKEN_9988");
    const upPdf = await fetch(`${base}/api/attachments/file`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/pdf",
        "X-File-Name": "demo.pdf",
      },
      body: pdfBuf,
    });
    assert.equal(upPdf.status, 200);
    const upPdfData = await upPdf.json();
    assert.equal(upPdfData.ok, true);
    assert.equal(upPdfData.fileName, "demo.pdf");
    const uploadedPath = path.join(uploadDir, upPdfData.attachmentId);
    assert.equal(fs.existsSync(uploadedPath), true);

    const chatRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${webchat.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "请帮我解析这个 PDF",
        attachments: [
          {
            kind: "file",
            attachmentId: upPdfData.attachmentId,
            fileName: "demo.pdf",
          },
        ],
      }),
    });
    assert.equal(chatRes.status, 200);
    const chatData = await chatRes.json();
    assert.equal(chatData.status, "handled");
    assert.equal(parsedDocContents.some((c) => c.includes("PDF_E2E_TOKEN_9988")), true);
    // Temp uploaded file is cleaned right after the turn
    assert.equal(fs.existsSync(uploadedPath), false);
    // [img: 开心] matched whitelist sticker & stripped from text
    assert.equal(chatData.action.text.includes("[img:"), false);
    assert.equal(chatData.action.imageName, "开心.png");
    assert.match(chatData.action.imageUrl, /^\/api\/stickers\//);

    // 6. Sticker endpoint enforces Bearer auth (401), serves whitelist sticker (200), blocks traversal (400)
    const stickerUnauth = await fetch(`${base}${chatData.action.imageUrl}`);
    assert.equal(stickerUnauth.status, 401);

    const stickerOk = await fetch(`${base}${chatData.action.imageUrl}`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(stickerOk.status, 200);
    assert.equal(stickerOk.headers.get("content-type"), "image/png");

    const stickerTrav = await fetch(`${base}/api/stickers/..%2Fsecret.png`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(stickerTrav.status, 400);

    // 7. Output file download endpoint enforces Bearer auth (401), traversal block (400), and serves controlled file (200)
    fs.mkdirSync(outDir, { recursive: true });
    const outFile = path.join(outDir, "out_test_summary.md");
    fs.writeFileSync(outFile, "# 测试摘要\n一切正常。", "utf8");

    const outUnauth = await fetch(`${base}/api/attachments/out/out_test_summary.md`);
    assert.equal(outUnauth.status, 401);

    const outTrav = await fetch(`${base}/api/attachments/out/..%2Fsecret.png`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(outTrav.status, 400);

    const outOk = await fetch(`${base}/api/attachments/out/out_test_summary.md`, {
      headers: { Authorization: `Bearer ${webchat.token}` },
    });
    assert.equal(outOk.status, 200);
    assert.equal(await outOk.text(), "# 测试摘要\n一切正常。");

    // 8. Direct sticker tag & controlled output path security checks
    const travTag = extractAndResolveStickerTag("看这个 [img: ../secret.png]", stickersDir);
    assert.equal(travTag.cleanText, "看这个");
    assert.equal(travTag.sticker, null);

    const missTag = extractAndResolveStickerTag("没有这张 [img: 不存在的表情]", stickersDir);
    assert.equal(missTag.cleanText, "没有这张");
    assert.equal(missTag.sticker, null);

    const outsideCheck = resolveControlledOutputPath(path.join(tmpDir, "secret.png"), outDir);
    assert.equal(outsideCheck.ok, false);
  } finally {
    await webchat.stop();
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
