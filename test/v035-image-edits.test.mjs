// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";

import {
  normalizeImageGenBaseUrl,
  resolveInboundImageRefsDir,
  resolveImageGenLedgerPath,
  stageInboundImageRef,
  cleanupInboundImageRefs,
  listAvailableImageRefs,
  resolveControlledReferenceImagePath,
  editImageToControlledDir,
  generateImageToControlledDir,
  readImageGenLedger,
  updateImageGenLedgerOutbound,
} from "../src/butler/image-gen.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner, DEFAULT_CHUNK_SIZE_CHARS } from "../src/butler/butler-runner.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { SelfInspector } from "../src/core/self-inspector.mjs";
import { BackgroundExtractor } from "../src/worker/extractor.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml } from "../src/channels/webchat-ui.mjs";
import { alignSymlinkOwnershipIfNeeded } from "../tools/upgrade.mjs";

const TINY_PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const TINY_JPEG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseRuntime(rootDir, extraImageGen = {}) {
  return {
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "https://chat.example.com/v1",
        apiKey: "sk-chat-test-1234",
        model: "chat-test",
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "https://worker.example.com/v1",
        apiKey: "sk-worker-test-1234",
        model: "worker-test",
      },
      imageGen: {
        enabled: true,
        provider: "openai-compatible",
        baseUrl: "https://img.example.com/v1",
        apiKey: "sk-imggen-secret-9999",
        model: "gpt-image-2",
        size: "1024x1024",
        quality: "high",
        outputFormat: "png",
        timeoutMs: 30000,
        outputDir: path.join(rootDir, "data", "generated-images"),
        inboundRefTtlHours: 24,
        inboundRefMaxCount: 20,
        referenceDirs: [],
        ...extraImageGen,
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
      inboundSttEnabled: false,
      unsupportedFallbackText: "暂不支持语音",
      outboundTtsEnabled: false,
    },
    butler: {
      enabled: true,
      maxSummaryChars: 400,
      maxSteps: 4,
      timeoutMs: 20000,
      allowedReadDirs: [],
      inboxDir: path.join(rootDir, "data", "inbox"),
      outputDir: path.join(rootDir, "data", "butler-out"),
    },
    stickers: {
      dir: path.join(rootDir, "config", "stickers"),
    },
  };
}

function makeStaticConfig(rootDir) {
  return {
    agentId: "assistant",
    userId: "user_v035",
    storage: {
      dbPath: path.join(rootDir, "data", "agent.sqlite"),
      runtimeConfigPath: path.join(rootDir, "config", "runtime.json"),
    },
    persona: {
      coreMdPath: path.join(rootDir, "config", "persona-core.sample.md"),
      hostManualPath: path.join(rootDir, "config", "host-manual.md"),
      fewShotPath: path.join(rootDir, "config", "few-shots.json"),
    },
    channels: {
      feishu: { enabled: false, appId: "", appSecret: "", connectionMode: "websocket", eventDedupTtlHours: 24 },
      webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: path.join(rootDir, "data", "webchat.token") },
    },
    ecosystem: {
      memory: { mode: "read_only", socketPath: "", tokenFile: "", owner: "o", namespace: "n", persona: "p" },
    },
  };
}

test("v0.3.5 (1): 进站图片（含 post 多图、连续单图、排除 sticker）受控暂存、编号标注、历史无 base64、TTL/数量滚动清理", async () => {
  const dir = makeTempDir("xc-v035-inbound-");
  try {
    assert.equal(SCHEMA_VERSION, 8);
    const runtime = makeBaseRuntime(dir, { inboundRefTtlHours: 24, inboundRefMaxCount: 3 });
    const store = new SessionStore(path.join(dir, "data", "agent.sqlite"));
    const rollover = new RolloverCoordinator(store);

    const img1Path = path.join(dir, "tmp1.png");
    const img2Path = path.join(dir, "tmp2.jpg");
    const stickerPath = path.join(dir, "stk.png");
    fs.writeFileSync(img1Path, TINY_PNG_BUF);
    fs.writeFileSync(img2Path, TINY_JPEG_BUF);
    fs.writeFileSync(stickerPath, TINY_PNG_BUF);

    /** @type {any[]} */
    const capturedPrompts = [];
    const llmRouter = {
      async streamComplete(_profile, messages) {
        capturedPrompts.push(messages);
        return { content: "收到这两张参考图啦", usage: { prompt_tokens: 120 } };
      },
      async complete() {
        return { content: "ok", usage: null };
      },
    };

    const engine = new ChatEngine({
      staticConfig: makeStaticConfig(dir),
      getRuntimeConfig: () => runtime,
      staticPrefixMessages: [{ role: "system", content: "测试人设" }],
      store,
      rollover,
      memoryClient: { async recall() { return []; } },
      llmRouter,
      projectRoot: dir,
      logger: { info() {}, warn() {}, error() {} },
    });

    const t0 = 1766370000000;
    // 1. 模拟飞书 post 多图 + 夹带一个 sticker（sticker 严禁进入 image-refs/inbound/）
    await engine.handleInbound(
      {
        eventId: "ev_post_multi_1",
        channel: "feishu",
        channelChatId: "chat_1",
        userId: "user_v035",
        rawMessageType: "post",
        text: "帮我把图1的脸和图2的风格融合",
        attachments: [
          { type: "image", kind: "image", localPath: img1Path, mimeType: "image/png", fileName: "face.png", ephemeralImage: true },
          { type: "image", kind: "image", localPath: img2Path, mimeType: "image/jpeg", fileName: "style.jpg", ephemeralImage: true },
          { type: "sticker", kind: "sticker", localPath: stickerPath, mimeType: "image/png", fileName: "laugh.png", ephemeralImage: true },
        ],
        timestamp: t0,
      },
      { send: async () => {} }
    );

    const inboundDir = resolveInboundImageRefsDir(runtime.models.imageGen, dir, runtime.stickers.dir);
    const listed1 = listAvailableImageRefs({
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      now: t0,
    });
    assert.equal(listed1.inbound.length, 2, "仅 2 张普通照片落盘，sticker 已排除");
    assert.ok(listed1.inbound.every((r) => r.refId.startsWith(`in_${t0}_`)));
    assert.ok(fs.existsSync(path.join(inboundDir, listed1.inbound[0].fileName)));

    // 校验当轮多模态消息包含极简编号标注 [参考图1: refId] / [参考图2: refId]
    const lastUserMsg = capturedPrompts[0][capturedPrompts[0].length - 1];
    assert.ok(Array.isArray(lastUserMsg.content));
    const allTextJoined = lastUserMsg.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    assert.ok(allTextJoined.includes(`[参考图1: in_${t0}_1]`));
    assert.ok(allTextJoined.includes(`[参考图2: in_${t0}_2]`));
    assert.equal(lastUserMsg.content[1]?.type, "image_url");

    // 校验落库 messages 历史严禁包含 base64
    const session = store.getCurrentSession("user_v035");
    const dbMsgs = store.getSessionMessages(session.session_id);
    for (const m of dbMsgs) {
      assert.ok(!String(m.content || "").includes("data:image/"), "messages 表绝不存 base64");
      assert.ok(!String(m.content || "").includes("iVBORw0KGgo"), "messages 表绝不存 base64 原文");
    }

    // 2. 连续发 2 条单图（超过 maxCount=3，自动滚动清理最早的 1 张）
    const t1 = t0 + 60_000;
    const t2 = t0 + 120_000;
    stageInboundImageRef({
      buffer: TINY_PNG_BUF,
      source: "webchat",
      turnTs: t1,
      orderIndex: 1,
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      now: t1,
    });
    stageInboundImageRef({
      buffer: TINY_JPEG_BUF,
      source: "webchat",
      turnTs: t2,
      orderIndex: 1,
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      now: t2,
    });

    const listedAfterCountCap = listAvailableImageRefs({
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      now: t2,
    });
    assert.equal(listedAfterCountCap.inbound.length, 3, "超出 maxCount=3 后自动滚动裁剪");

    // 3. TTL 过期清理（25 小时后全部过期清空）
    const cleaned = cleanupInboundImageRefs(inboundDir, {
      now: t2 + 25 * 60 * 60 * 1000,
      ttlHours: 24,
      maxCount: 3,
    });
    assert.equal(cleaned.kept.length, 0);
    assert.equal(cleaned.removed, 3);

    store.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (2): chat-engine -> butler-runner -> mcp-bus 可见当轮/近期 inbound 与 generated-images 参考图清单（零 base64）", async () => {
  const dir = makeTempDir("xc-v035-butler-vis-");
  try {
    const runtime = makeBaseRuntime(dir);
    const store = new SessionStore(path.join(dir, "data", "agent.sqlite"));
    const rollover = new RolloverCoordinator(store);

    // 预先放一张近期生成图
    const genDir = runtime.models.imageGen.outputDir;
    fs.mkdirSync(genDir, { recursive: true });
    fs.writeFileSync(path.join(genDir, "gen_1766360000000_abcd1234.png"), TINY_PNG_BUF);

    const inboundImg = path.join(dir, "upload.png");
    fs.writeFileSync(inboundImg, TINY_PNG_BUF);

    /** @type {any[]} */
    let capturedButlerMessages = [];
    let editFetchCalled = false;

    const mockImageFetch = async (url, init) => {
      assert.equal(String(url), "https://img.example.com/v1/images/edits");
      editFetchCalled = true;
      assert.ok(init.body instanceof FormData);
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => runtime.butler,
      getImageGenConfig: () => runtime.models.imageGen,
      getStickersDir: () => runtime.stickers.dir,
      projectRoot: dir,
      fetchImpl: mockImageFetch,
      logger: { info() {}, warn() {}, error() {} },
    });

    let chatRound = 0;
    let workerStep = 0;
    const llmRouter = {
      async streamComplete(_profile, _messages, opts) {
        chatRound += 1;
        if (chatRound === 1) {
          return {
            content: "",
            usage: { prompt_tokens: 100 },
            toolCalls: [
              {
                id: "call_butler_edit_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "把刚才发来的图和上次那张生成图融合一下" }),
                },
              },
            ],
          };
        }
        const reply = "融合好了，你看看喜不喜欢";
        opts?.onRawChunk?.(reply);
        return { content: reply, usage: { prompt_tokens: 150 } };
      },
      async complete(_profile, messages) {
        workerStep += 1;
        if (workerStep === 1) {
          capturedButlerMessages = messages;
          const userMsgText = String(messages[1]?.content || "");
          // 即使主聊没列 refId，butler 上下文也能直接看到当轮进站图与近期生成图，且不含 base64
          assert.ok(userMsgText.includes("可用参考图清单"));
          assert.ok(userMsgText.includes("gen_1766360000000_abcd1234.png"));
          assert.ok(!userMsgText.includes("data:image/"));
          const refMatch = userMsgText.match(/refId="(in_[^"]+)"/);
          assert.ok(refMatch, "butler 应自动看到当轮进站 refId");
          return {
            content: "",
            usage: null,
            toolCalls: [
              {
                id: "call_edit_1",
                type: "function",
                function: {
                  name: "edit_image",
                  arguments: JSON.stringify({
                    prompt: "把两张图自然融合",
                    references: [refMatch[1], "gen_1766360000000_abcd1234.png"],
                  }),
                },
              },
            ],
          };
        }
        return { content: "已融合完成。", usage: null };
      },
    };

    const butlerRunner = new ButlerRunner({
      llmRouter,
      mcpBus,
      getRuntimeConfig: () => runtime,
      logger: { info() {}, warn() {}, error() {} },
    });

    const engine = new ChatEngine({
      staticConfig: makeStaticConfig(dir),
      getRuntimeConfig: () => runtime,
      staticPrefixMessages: [{ role: "system", content: "测试人设" }],
      store,
      rollover,
      memoryClient: { async recall() { return []; } },
      llmRouter,
      butlerRunner,
      mcpBus,
      projectRoot: dir,
      logger: { info() {}, warn() {}, error() {} },
    });

    let sentAction = null;
    const res = await engine.handleInbound(
      {
        eventId: "ev_fusion_1",
        channel: "webchat",
        channelChatId: "wc_1",
        userId: "user_v035",
        text: "帮我融合一下",
        attachments: [
          { type: "image", kind: "image", localPath: inboundImg, mimeType: "image/png", fileName: "me.png", ephemeralImage: true },
        ],
        timestamp: 1766371000000,
      },
      { send: async (_cid, act) => { sentAction = act; } }
    );

    assert.equal(res.status, "handled");
    assert.equal(editFetchCalled, true);
    assert.ok(capturedButlerMessages.length >= 2);
    assert.ok(sentAction?.isGeneratedImage === true);
    assert.equal(sentAction?.isSticker, false);
    assert.equal(sentAction?.generatedImages?.length, 1);

    // 账本应自动记录 edit 成功 + webchat sent + feishu skipped
    const ledgerPath = resolveImageGenLedgerPath(runtime.models.imageGen, dir, runtime.stickers.dir);
    const ledger = readImageGenLedger(ledgerPath);
    assert.equal(ledger.total, 1);
    assert.equal(ledger.items[0].mode, "edit");
    assert.equal(ledger.items[0].status, "ok");
    assert.equal(ledger.items[0].refCount, 2);
    assert.equal(ledger.items[0].outbound.webchat?.status, "sent");
    assert.equal(ledger.items[0].outbound.feishu?.status, "skipped");

    store.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (3): normalizeImageGenBaseUrl 剥离 /images/edits；edit_image FormData 规范（image[]、mask、无手写 Content-Type、无 response_format/standard/hd、output_compression 仅 jpeg/webp）", async () => {
  const dir = makeTempDir("xc-v035-edits-api-");
  try {
    const n1 = normalizeImageGenBaseUrl("https://relay.example.com/v1/images/edits");
    assert.equal(n1.ok, true);
    assert.equal(n1.apiRoot, "https://relay.example.com/v1");

    const n2 = normalizeImageGenBaseUrl("https://relay.example.com/images/edits/");
    assert.equal(n2.ok, true);
    assert.equal(n2.apiRoot, "https://relay.example.com/v1");

    const cfgPng = makeBaseRuntime(dir, {
      outputFormat: "png",
      outputCompression: 80,
    }).models.imageGen;

    const r1 = stageInboundImageRef({
      buffer: TINY_PNG_BUF,
      source: "webchat",
      turnTs: 1766372000000,
      orderIndex: 1,
      config: cfgPng,
      projectRoot: dir,
    });
    const r2 = stageInboundImageRef({
      buffer: TINY_JPEG_BUF,
      source: "webchat",
      turnTs: 1766372000000,
      orderIndex: 2,
      config: cfgPng,
      projectRoot: dir,
    });
    const rMask = stageInboundImageRef({
      buffer: TINY_PNG_BUF,
      source: "webchat",
      turnTs: 1766372000000,
      orderIndex: 3,
      config: cfgPng,
      projectRoot: dir,
    });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(rMask.ok, true);

    /** @type {Array<{ url: string, headers: Record<string, string>, entries: Array<[string, any]> }>} */
    const calls = [];
    const mockFetch = async (url, init) => {
      const headersObj = init.headers || {};
      const entries = [];
      for (const [k, v] of init.body.entries()) {
        entries.push([k, v]);
      }
      calls.push({ url: String(url), headers: headersObj, entries });
      return new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    // 1. PNG 下不应发送 output_compression；无手写 Content-Type；含多张 image[] 与 mask
    const resPng = await editImageToControlledDir({
      prompt: "合成夜景人像",
      references: [r1.ref.refId, r2.ref.fileName],
      mask: rMask.ref.refId,
      size: "1024x1024",
      quality: "high",
      config: cfgPng,
      projectRoot: dir,
      fetchImpl: mockFetch,
    });
    assert.equal(resPng.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://img.example.com/v1/images/edits");
    assert.equal(calls[0].headers.Authorization, "Bearer sk-imggen-secret-9999");
    assert.equal("Content-Type" in calls[0].headers, false, "严禁手写 Content-Type");
    assert.equal("content-type" in calls[0].headers, false, "严禁手写 content-type");

    const imageEntries = calls[0].entries.filter(([k]) => k === "image[]");
    assert.equal(imageEntries.length, 2);
    assert.equal(imageEntries[0][1].type, "image/png");
    assert.equal(imageEntries[1][1].type, "image/jpeg");
    const maskEntries = calls[0].entries.filter(([k]) => k === "mask");
    assert.equal(maskEntries.length, 1);
    assert.equal(calls[0].entries.some(([k]) => k === "response_format"), false);
    assert.equal(calls[0].entries.some(([k]) => k === "output_compression"), false, "png 不传 output_compression");

    // 2. WebP 下允许传 output_compression
    const cfgWebp = makeBaseRuntime(dir, {
      outputFormat: "webp",
      outputCompression: 85,
    }).models.imageGen;
    const resWebp = await editImageToControlledDir({
      prompt: "柔光人像",
      references: [r1.ref.refId],
      config: cfgWebp,
      projectRoot: dir,
      fetchImpl: mockFetch,
    });
    assert.equal(resWebp.ok, true);
    const compEntry = calls[1].entries.find(([k]) => k === "output_compression");
    assert.equal(compEntry?.[1], "85");

    // 3. 拒绝已弃用的 standard / hd
    const resBadQuality = await editImageToControlledDir({
      prompt: "测试",
      references: [r1.ref.refId],
      quality: "hd",
      config: cfgPng,
      projectRoot: dir,
      fetchImpl: mockFetch,
    });
    assert.equal(resBadQuality.ok, false);
    assert.match(resBadQuality.error, /standard|hd/);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (4): realpathSync 路径穿越/软链逃逸拦截、私有目录硬拒绝、referenceDirs 放行、缺图返回简短中文不退回文生图", async () => {
  const dir = makeTempDir("xc-v035-sec-");
  try {
    const allowedRefDir = path.join(dir, "ref-gallery");
    const privateDiaryDir = path.join(dir, "data", "private-ws", "日记");
    const stickersDir = path.join(dir, "config", "stickers");
    const clearedDir = path.join(dir, "data", "cleared-backups");
    const outsideDir = path.join(dir, "outside-secret");
    fs.mkdirSync(allowedRefDir, { recursive: true });
    fs.mkdirSync(privateDiaryDir, { recursive: true });
    fs.mkdirSync(stickersDir, { recursive: true });
    fs.mkdirSync(clearedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(allowedRefDir, "portrait.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(privateDiaryDir, "secret.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(stickersDir, "happy.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(clearedDir, "old.png"), TINY_PNG_BUF);
    fs.writeFileSync(path.join(outsideDir, "leak.png"), TINY_PNG_BUF);

    const cfg = makeBaseRuntime(dir, {
      referenceDirs: [allowedRefDir, path.join(dir, "data", "private-ws")],
    }).models.imageGen;

    // 1. 显式 referenceDirs 内合法图片放行
    const okRef = resolveControlledReferenceImagePath("portrait.png", {
      config: cfg,
      projectRoot: dir,
      stickersDir,
      privateDirs: [path.join(dir, "data", "private-ws")],
    });
    assert.equal(okRef.ok, true);
    assert.equal(okRef.fileName, "portrait.png");

    // 2. 路径穿越拦截
    const trav = resolveControlledReferenceImagePath("../outside-secret/leak.png", {
      config: cfg,
      projectRoot: dir,
      stickersDir,
    });
    assert.equal(trav.ok, false);
    assert.equal(trav.blocked, true);

    // 3. 私有目录（日记/本子/剪贴本/此刻/cleared-backups/stickers）硬拒绝
    for (const forbiddenTarget of [
      path.join(privateDiaryDir, "secret.png"),
      path.join(stickersDir, "happy.png"),
      path.join(clearedDir, "old.png"),
      "本子/a.png",
      "此刻/b.png",
    ]) {
      const check = resolveControlledReferenceImagePath(forbiddenTarget, {
        config: cfg,
        projectRoot: dir,
        stickersDir,
        privateDirs: [path.join(dir, "data", "private-ws")],
      });
      assert.equal(check.ok, false, `必须硬拒受保护路径: ${forbiddenTarget}`);
    }

    // 4. 软链逃逸拦截（若当前平台允许创建文件软链）
    const inboundDir = resolveInboundImageRefsDir(cfg, dir, stickersDir);
    fs.mkdirSync(inboundDir, { recursive: true });
    const escapeLink = path.join(inboundDir, "escape.png");
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, "leak.png"), escapeLink, "file");
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const escCheck = resolveControlledReferenceImagePath("escape.png", {
        config: cfg,
        projectRoot: dir,
        stickersDir,
      });
      assert.equal(escCheck.ok, false);
      assert.equal(escCheck.blocked, true);
    }

    // 5. 缺图直接返回简短中文，绝不调用 fetch 退回文生图
    let fetchCalled = false;
    const resMissing = await editImageToControlledDir({
      prompt: "帮我换衣服",
      references: [],
      config: cfg,
      projectRoot: dir,
      stickersDir,
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error("should not call fetch");
      },
    });
    assert.equal(resMissing.ok, false);
    assert.equal(fetchCalled, false);
    assert.match(resMissing.error, /缺少参考图/);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (5): 生图留痕账本 0600 写入、出站状态回写、inspect_self 与 GET /api/settings/image-gen/ledger 只读零明文 Key、WebUI 零 CDN", async () => {
  const dir = makeTempDir("xc-v035-ledger-");
  try {
    const runtime = makeBaseRuntime(dir);
    const store = new SessionStore(path.join(dir, "data", "agent.sqlite"));
    const ledgerPath = resolveImageGenLedgerPath(runtime.models.imageGen, dir, runtime.stickers.dir);

    // 1. 一次成功 generate + 一次失败 generate（含密钥脱敏校验）
    const okGen = await generateImageToControlledDir({
      prompt: "月下猫猫",
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    assert.equal(okGen.ok, true);

    // 模拟飞书出站拦截回写
    updateImageGenLedgerOutbound(ledgerPath, okGen.ledgerId, "feishu", {
      status: "blocked",
      reason: "测试拦截",
    });
    updateImageGenLedgerOutbound(ledgerPath, okGen.ledgerId, "webchat", {
      status: "sent",
    });

    const failGen = await generateImageToControlledDir({
      prompt: "携带 sk-imggen-secret-9999 的描述",
      config: runtime.models.imageGen,
      projectRoot: dir,
      stickersDir: runtime.stickers.dir,
      fetchImpl: async () => new Response("rate limit", { status: 429 }),
    });
    assert.equal(failGen.ok, false);

    // 检查文件存在且不含明文 Key
    const rawLedger = fs.readFileSync(ledgerPath, "utf8");
    assert.ok(!rawLedger.includes("sk-imggen-secret-9999"), "账本绝不落明文 Key");
    if (process.platform !== "win32") {
      const mode = fs.statSync(ledgerPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // 2. SelfInspector 只读动作 image_gen_ledger
    const inspector = new SelfInspector({
      projectRoot: dir,
      getRuntimeConfig: () => runtime,
      store,
    });
    const inspRes = inspector.inspect({ action: "image_gen_ledger", limit: 10 });
    assert.equal(inspRes.ok, true);
    assert.equal(inspRes.total, 2);
    assert.equal(inspRes.okCount, 1);
    assert.equal(inspRes.failedCount, 1);
    assert.ok(!JSON.stringify(inspRes).includes("sk-imggen-secret-9999"));
    const okItem = inspRes.items.find((x) => x.id === okGen.ledgerId);
    assert.equal(okItem?.outbound?.feishu?.status, "blocked");
    assert.equal(okItem?.outbound?.webchat?.status, "sent");

    // 3. FeishuChannel 生成图出站回执（合法放行 vs 越界拦截）
    const feishu = new FeishuChannel({
      appId: "app_1",
      appSecret: "sec_1",
      connectionMode: "websocket",
      generatedImagesDir: () => runtime.models.imageGen.outputDir,
      stickerWhitelistDir: () => runtime.stickers.dir,
      fetchImpl: async (url) => {
        if (String(url).includes("tenant_access_token")) {
          return new Response(JSON.stringify({ code: 0, tenant_access_token: "t_1", expire: 7200 }), { status: 200 });
        }
        if (String(url).includes("/im/v1/images")) {
          return new Response(JSON.stringify({ code: 0, data: { image_key: "img_v3_ok" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: { message_id: "msg_1" } }), { status: 200 });
      },
      logger: { info() {}, warn() {}, error() {} },
    });
    const feishuAction = {
      type: "image",
      isGeneratedImage: true,
      mediaKind: "image",
      generatedImages: [
        okGen.image,
        { path: path.join(dir, "outside.png"), fileName: "outside.png", mime: "image/png", sizeBytes: 10, ledgerId: "ig_fake" },
      ],
    };
    await feishu.send("chat_test", feishuAction);
    assert.equal(feishuAction.generatedImageReceipts?.length, 2);
    assert.equal(feishuAction.generatedImageReceipts[0].status, "sent");
    assert.equal(feishuAction.generatedImageReceipts[1].status, "blocked");

    // 4. WebChat GET /api/settings/image-gen/ledger 鉴权只读 + test_sample 记账
    const tokenFile = path.join(dir, "data", "webchat.token");
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, "test-bearer-token-v035-1234567890\n", "utf8");
    const webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile,
      audioDir: path.join(dir, "data", "audio"),
      generatedImagesDir: () => runtime.models.imageGen.outputDir,
      stickerWhitelistDir: () => runtime.stickers.dir,
      envFilePath: path.join(dir, ".env"),
      runtimeConfigPath: path.join(dir, "config", "runtime.json"),
      agentId: "assistant",
      userId: "user_v035",
      store,
      runtimeConfigManager: { get: () => runtime, reload: () => {} },
      projectRoot: dir,
      imageGenFetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await webchat.start(async () => {});
    try {
      const base = webchat.getBaseUrl();
      // 未鉴权拒绝
      const unauth = await fetch(`${base}/api/settings/image-gen/ledger`);
      assert.equal(unauth.status, 401);

      // 触发一次 generateSample=true 测试生图，应自动写入 test_sample 账本记录
      const testRes = await fetch(`${base}/api/settings/image-gen/test`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-bearer-token-v035-1234567890",
          "Content-Type": "application/json",
          Origin: base,
        },
        body: JSON.stringify({
          baseUrl: "https://img.example.com/v1",
          model: "gpt-image-2",
          apiKey: "sk-imggen-secret-9999",
          generateSample: true,
        }),
      });
      assert.equal(testRes.status, 200);

      const ledRes = await fetch(`${base}/api/settings/image-gen/ledger?limit=5`, {
        headers: { Authorization: "Bearer test-bearer-token-v035-1234567890" },
      });
      assert.equal(ledRes.status, 200);
      const ledJson = await ledRes.json();
      assert.equal(ledJson.ok, true);
      assert.equal(ledJson.total, 3);
      assert.equal(ledJson.byMode.test_sample, 1);
      assert.ok(!JSON.stringify(ledJson).includes("sk-imggen-secret-9999"));
    } finally {
      await webchat.stop();
    }

    // 5. WebUI 包含最近生图留痕折叠块且零外部 CDN
    const html = renderWebChatHtml({ agentId: "assistant" });
    assert.ok(html.includes("imageGenLedgerDetails"));
    assert.ok(html.includes("/api/settings/image-gen/ledger"));
    assert.ok(!/https?:\/\/[^"'\s]*(?:cdn|unpkg|jsdelivr|googleapis|cloudflare)/i.test(html));

    store.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (6): 收口4小项（memory-client includePrivate:false、extractor 口癖日志无隐私正文、parse_document 分块阈值 6400、upgrade 软链属主对齐）", async () => {
  const dir = makeTempDir("xc-v035-cleanup-");
  try {
    // 1. parse_document Map-Reduce 分块阈值抬高至 6000~6500
    assert.ok(DEFAULT_CHUNK_SIZE_CHARS >= 6000 && DEFAULT_CHUNK_SIZE_CHARS <= 6500);
    assert.equal(DEFAULT_CHUNK_SIZE_CHARS, 6400);

    // 2. memory-client listMemories 显式传 includePrivate: false
    const sockPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\xc-v035-mem-${process.pid}-${Date.now()}`
        : path.join(dir, "mem.sock");
    const tokenFile = path.join(dir, "mem.token");
    fs.writeFileSync(tokenFile, "mem-token-1234567890\n", "utf8");

    /** @type {any} */
    let receivedListParams = null;
    const srv = net.createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const req = JSON.parse(trimmed);
          if (req.method === "list") {
            receivedListParams = req.params;
            socket.write(
              JSON.stringify({ id: req.id, ok: true, result: { total: 1, items: [] } }) + "\n"
            );
          } else {
            socket.write(JSON.stringify({ id: req.id, ok: true, result: {} }) + "\n");
          }
        }
      });
    });
    await new Promise((resolve) => srv.listen(sockPath, resolve));
    try {
      const memClient = new ReadOnlyMemoryClient({
        mode: "read_only",
        protocol: "ndjson",
        socketPath: sockPath,
        tokenFile,
        owner: "o",
        namespace: "n",
        persona: "p",
        timeoutMs: 2000,
      });
      const listRes = await memClient.listMemories({ limit: 10, offset: 0 });
      assert.equal(listRes.ok, true);
      assert.equal(receivedListParams?.includePrivate, false);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // 3. extractor 输出 addedVerbalHabits 计数与跳过原因（无隐私正文）
    const store = new SessionStore(path.join(dir, "data", "agent.sqlite"));
    const runtime = makeBaseRuntime(dir);
    /** @type {string[]} */
    const infoLogs = [];
    const extractor = new BackgroundExtractor(
      store,
      {
        async complete() {
          return {
            content: JSON.stringify({
              open_loops: [],
              close_open_loop_ids: [],
              verbal_habits: ["最近别老说绝密口癖词XYZ"],
              memory_candidates: [],
            }),
            usage: null,
          };
        },
      },
      () => runtime,
      { logger: { info: (m) => infoLogs.push(String(m)), warn() {}, error() {} } }
    );

    const s1 = await extractor.extractFromMessages(
      [{ session_id: "s1", role: "user", content: "私密对话内容ABC", created_at: Date.now() }],
      Date.now()
    );
    assert.equal(s1.addedVerbalHabits, 1);
    assert.ok(infoLogs.some((l) => l.includes("addedVerbalHabits") && !l.includes("绝密口癖词XYZ") && !l.includes("私密对话内容ABC")));

    // 填满 2 条槽位后再次提取，应记 verbalHabitSkipReason: "slot_full"
    store.addVerbalHabit("第二条口癖", Date.now(), 14);
    const s2 = await extractor.extractFromMessages(
      [{ session_id: "s1", role: "user", content: "再来一条", created_at: Date.now() }],
      Date.now()
    );
    assert.equal(s2.addedVerbalHabits, 0);
    assert.equal(s2.verbalHabitSkipReason, "slot_full");
    assert.ok(infoLogs.some((l) => l.includes("slot_full")));

    // 4. tools/upgrade.mjs alignSymlinkOwnershipIfNeeded 在 Linux root 下对齐软链属主
    let lchownCalledWith = null;
    const aligned = alignSymlinkOwnershipIfNeeded("/opt/xiangchu-agent/current", "/opt/xiangchu-agent/releases/0.3.5", undefined, {
      platform: "linux",
      getuid: () => 0,
      statSync: () => /** @type {any} */ ({ uid: 1001, gid: 1001 }),
      lstatSync: () => /** @type {any} */ ({ isSymbolicLink: () => true, uid: 0, gid: 0 }),
      lchownSync: (p, u, g) => {
        lchownCalledWith = { p, u, g };
      },
    });
    assert.equal(aligned, true);
    assert.deepEqual(lchownCalledWith, { p: "/opt/xiangchu-agent/current", u: 1001, g: 1001 });

    store.close();
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});

test("v0.3.5 (7): 生图轻量只读回看（visualAttached: true/false、多模态不支持优雅降级、禁止盲看复述提示与历史零 base64）", async () => {
  const dir = makeTempDir("xc-v035-visual-review-");
  try {
    // 0. 核对 host-manual.md 包含防盲看复述说明
    const hostManual = fs.readFileSync(path.resolve("config/host-manual.md"), "utf8");
    assert.ok(hostManual.includes("visualAttached: false"));
    assert.ok(hostManual.includes("严禁把提示词细节当成已经看到的成图效果去描述"));

    const runScenario = async (opts) => {
      const subDir = path.join(dir, opts.name);
      fs.mkdirSync(subDir, { recursive: true });
      const runtime = makeBaseRuntime(subDir, {
        ...(opts.visualSelfReview !== undefined ? { visualSelfReview: opts.visualSelfReview } : {}),
      });
      const store = new SessionStore(path.join(subDir, "data", "agent.sqlite"));
      const rollover = new RolloverCoordinator(store);

      const mcpBus = new LightweightMcpBus({
        getButlerConfig: () => runtime.butler,
        getImageGenConfig: () => runtime.models.imageGen,
        getStickersDir: () => runtime.stickers.dir,
        projectRoot: subDir,
        fetchImpl: async () =>
          new Response(JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        logger: { info() {}, warn() {}, error() {} },
      });

      /** @type {any[]} */
      const followUpCalls = [];
      let chatCalls = 0;
      let workerCalls = 0;
      const llmRouter = {
        async streamComplete(_profile, messages, streamOpts) {
          chatCalls += 1;
          if (chatCalls === 1) {
            return {
              content: "",
              usage: { prompt_tokens: 80 },
              toolCalls: [
                {
                  id: "call_butler_gen_1",
                  type: "function",
                  function: {
                    name: "ask_butler",
                    arguments: JSON.stringify({ task: "画一只窗台上的橘猫" }),
                  },
                },
              ],
            };
          }
          followUpCalls.push(messages);
          const hasImagePart = messages.some(
            (m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url")
          );
          if (opts.rejectMultimodal && hasImagePart) {
            throw new Error("LLM stream HTTP 400: model does not support image_url input");
          }
          const reply = hasImagePart ? "刚看了一眼成图，窗台橘猫画好了" : "图画好发给你啦，具体画面细节你替我看看";
          streamOpts?.onRawChunk?.(reply);
          return { content: reply, usage: { prompt_tokens: 130 } };
        },
        async complete() {
          workerCalls += 1;
          if (workerCalls === 1) {
            return {
              content: "",
              usage: null,
              toolCalls: [
                {
                  id: "call_gen_1",
                  type: "function",
                  function: {
                    name: "generate_image",
                    arguments: JSON.stringify({ prompt: "an orange cat on a sunlit windowsill" }),
                  },
                },
              ],
            };
          }
          return { content: "图片已生成。", usage: null };
        },
      };

      const butlerRunner = new ButlerRunner({
        llmRouter,
        mcpBus,
        getRuntimeConfig: () => runtime,
        logger: { info() {}, warn() {}, error() {} },
      });

      const engine = new ChatEngine({
        staticConfig: makeStaticConfig(subDir),
        getRuntimeConfig: () => runtime,
        staticPrefixMessages: [{ role: "system", content: "测试人设" }],
        store,
        rollover,
        memoryClient: { async recall() { return []; } },
        llmRouter,
        butlerRunner,
        mcpBus,
        projectRoot: subDir,
        logger: { info() {}, warn() {}, error() {} },
      });

      let sentAction = null;
      const res = await engine.handleInbound(
        {
          eventId: `ev_rev_${opts.name}`,
          channel: "webchat",
          channelChatId: "wc_1",
          userId: "user_v035",
          text: "帮我画一只窗台上的橘猫",
          timestamp: Date.now(),
        },
        { send: async (_cid, act) => { sentAction = act; } }
      );

      const session = store.getCurrentSession("user_v035");
      const dbMsgs = store.getSessionMessages(session.session_id);
      for (const m of dbMsgs) {
        assert.ok(!String(m.content || "").includes("data:image/"), "messages 历史绝不能含 base64");
        assert.ok(!String(m.content || "").includes("iVBORw0KGgo"), "messages 历史绝不能含 base64 原文");
      }
      store.close();
      return { res, sentAction, followUpCalls };
    };

    // 1. 默认开启回看：ephemeralImage 附带给主聊目视核对，visualAttached === true
    const sOn = await runScenario({ name: "on" });
    assert.equal(sOn.res.status, "handled");
    assert.equal(sOn.sentAction?.visualAttached, true);
    assert.equal(sOn.followUpCalls.length, 1);
    const onMsgs = sOn.followUpCalls[0];
    const onToolMsg = onMsgs.find((m) => m.role === "tool" && m.name === "ask_butler");
    assert.equal(JSON.parse(onToolMsg.content).visualAttached, true);
    assert.ok(
      onMsgs.some(
        (m) =>
          m.role === "user" &&
          Array.isArray(m.content) &&
          m.content.some((p) => p?.type === "image_url" && String(p.image_url?.url || "").startsWith("data:image/png;base64,"))
      ),
      "开启回看时应通过 ephemeralImage 将成图一次性附带给主聊"
    );

    // 2. 开关关闭（visualSelfReview: false）：visualAttached === false 且明确提示防盲看复述
    const sOff = await runScenario({ name: "off", visualSelfReview: false });
    assert.equal(sOff.res.status, "handled");
    assert.equal(sOff.sentAction?.visualAttached, false);
    assert.equal(sOff.followUpCalls.length, 1);
    const offMsgs = sOff.followUpCalls[0];
    const offToolParsed = JSON.parse(
      offMsgs.find((m) => m.role === "tool" && m.name === "ask_butler").content
    );
    assert.equal(offToolParsed.visualAttached, false);
    assert.match(offToolParsed.visualNotice, /未附带成图视觉画面/);
    assert.ok(
      !offMsgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url")),
      "关闭回看时绝不发送 image_url"
    );
    assert.ok(
      offMsgs.some((m) => m.role === "system" && String(m.content).includes("visualAttached: false")),
      "关闭回看时应明确注入防盲看复述系统提示"
    );

    // 3. 模型不支持多模态：优雅降级为 visualAttached === false 并重试成功
    const sDegrade = await runScenario({ name: "degrade", rejectMultimodal: true });
    assert.equal(sDegrade.res.status, "handled");
    assert.equal(sDegrade.sentAction?.visualAttached, false);
    assert.equal(sDegrade.followUpCalls.length, 2, "首次带图被拒后应降级无图重试");
    const retryMsgs = sDegrade.followUpCalls[1];
    const retryToolParsed = JSON.parse(
      retryMsgs.find((m) => m.role === "tool" && m.name === "ask_butler").content
    );
    assert.equal(retryToolParsed.visualAttached, false);
    assert.ok(
      !retryMsgs.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url"))
    );
    assert.ok(
      retryMsgs.some((m) => m.role === "system" && String(m.content).includes("visualAttached: false"))
    );
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows temp cleanup best-effort
    }
  }
});
