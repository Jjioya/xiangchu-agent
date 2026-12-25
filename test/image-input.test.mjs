// @ts-check

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_IMAGE_BYTES,
  detectImageMimeFromMagicBytes,
  validateImageBuffer,
} from "../src/core/image-utils.mjs";
import { assemblePromptMessages } from "../src/core/prompt-slot.mjs";
import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { FeishuChannel, parseFeishuInboundPayload } from "../src/channels/feishu.mjs";

// Minimal valid headers for PNG / JPEG / GIF / WEBP
const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const VALID_GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const VALID_WEBP = Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00", "binary");

const RUNTIME_CFG = {
  models: {
    chat: {
      provider: /** @type {'openai-compatible'} */ ("openai-compatible"),
      baseUrl: "http://mock.local",
      apiKey: "mock",
      model: "mock-vision-chat",
      stripHistoryThinking: true,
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
};

test("image-utils validates PNG/JPEG/WEBP/GIF magic bytes and rejects fake or oversized buffers", () => {
  assert.equal(detectImageMimeFromMagicBytes(VALID_PNG), "image/png");
  assert.equal(detectImageMimeFromMagicBytes(VALID_JPEG), "image/jpeg");
  assert.equal(detectImageMimeFromMagicBytes(VALID_GIF), "image/gif");
  assert.equal(detectImageMimeFromMagicBytes(VALID_WEBP), "image/webp");
  assert.equal(detectImageMimeFromMagicBytes(Buffer.from("<svg></svg>")), null);
  assert.equal(detectImageMimeFromMagicBytes(Buffer.from("BM\x00\x00\x00\x00")), null);

  const okPng = validateImageBuffer(VALID_PNG);
  assert.equal(okPng.ok, true);
  if (okPng.ok) {
    assert.equal(okPng.mimeType, "image/png");
    assert.equal(okPng.ext, ".png");
  }

  const fake = validateImageBuffer(Buffer.from("not-really-a-png"));
  assert.equal(fake.ok, false);
  if (!fake.ok) {
    assert.equal(fake.statusCode, 400);
  }

  const oversized = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1)]);
  const tooBig = validateImageBuffer(oversized);
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) {
    assert.equal(tooBig.statusCode, 413);
  }
});

test("assemblePromptMessages injects ephemeralImages only on current-turn user message while locking prefix & Depth-2", () => {
  const staticMessages = [
    { role: /** @type {'system'} */ ("system"), content: "STATIC_CORE" },
    { role: /** @type {'user'} */ ("user"), content: "fs-u" },
    { role: /** @type {'assistant'} */ ("assistant"), content: "fs-a" },
  ];
  const dataUrl = `data:image/png;base64,${VALID_PNG.toString("base64")}`;

  const res = assemblePromptMessages({
    staticMessages,
    conversationMessages: [
      { role: "user", content: "[图片]" },
      { role: "assistant", content: "看到啦" },
      { role: "user", content: "[用户发了一张图片] 这是什么" },
    ],
    depth2Payload: { openLoops: ["明晚取快递"] },
    depthConfig: RUNTIME_CFG.depthInjection,
    ephemeralImages: [{ mimeType: "image/png", dataUrl }],
  });

  // Static prefix unchanged
  assert.deepEqual(res.messages.slice(0, 3), staticMessages);
  // Historical user turn stays plain string placeholder
  assert.equal(res.messages[3].content, "[图片]");
  // Depth-2 inserted before last 2 messages
  assert.equal(res.depth2InsertedAt, 4);
  assert.equal(res.messages[4].role, "system");
  // Current turn user message carries multimodal parts with image_url
  const lastMsg = res.messages[res.messages.length - 1];
  assert.equal(lastMsg.role, "user");
  assert.ok(Array.isArray(lastMsg.content));
  assert.deepEqual(lastMsg.content, [
    { type: "text", text: "[用户发了一张图片] 这是什么" },
    { type: "image_url", image_url: { url: dataUrl } },
  ]);
});

test("WebChat /api/attachments/image enforces Bearer auth, magic bytes, 5MB limit, and end-to-end ephemeralImage isolation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-webchat-img-"));
  const tokenFile = path.join(tmpDir, "webchat.token");
  const uploadDir = path.join(tmpDir, "uploads");
  const store = new SessionStore(":memory:");

  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedLlmMessages = [];
  let shouldRejectMultimodal = false;

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async (_role, messages) => {
      capturedLlmMessages.push(messages);
      if (shouldRejectMultimodal) {
        throw new Error("LLM stream HTTP 400 (chat): model does not support image_url");
      }
      return {
        content: `收到啦（第 ${capturedLlmMessages.length} 轮）`,
        usage: { prompt_tokens: 320, completion_tokens: 12, total_tokens: 332 },
      };
    },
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
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const webchat = new WebChatChannel({
    host: "127.0.0.1",
    port: 0,
    tokenFile,
    uploadDir,
    agentId: "assistant",
    userId: "user1",
    store,
    chatEngine: engine,
  });

  await webchat.start();
  try {
    const base = webchat.getBaseUrl();

    // 1. UI exposes image button, drag/drop, Ctrl+V paste, preview & cancel controls
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /id="imageBtn"/);
    assert.match(html, /accept="image\/png,image\/jpeg,image\/webp,image\/gif"/);
    assert.match(html, /id="attachmentPreview"/);
    assert.match(html, /id="cancelAttachmentBtn"/);
    assert.match(html, /addEventListener\("paste"/);
    assert.match(html, /addEventListener\("drop"/);

    // 2. Upload without token -> 401
    const unauthUpload = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: VALID_PNG,
    });
    assert.equal(unauthUpload.status, 401);

    // 3. Upload with wrong token -> 401
    const wrongAuthUpload = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: "Bearer invalid-token",
      },
      body: VALID_PNG,
    });
    assert.equal(wrongAuthUpload.status, 401);

    // 4. Spoofed Content-Type: image/png with non-image bytes -> 400 magic bytes failure
    const fakeMagicRes = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: Buffer.from("<html><script>alert(1)</script></html>"),
    });
    assert.equal(fakeMagicRes.status, 400);

    // 5. Disallowed image format (image/svg+xml) -> 400
    const svgRes = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/svg+xml",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_PNG,
    });
    assert.equal(svgRes.status, 400);

    // 6. Oversized image (> 5MB) -> 413
    const oversizedBuf = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_IMAGE_BYTES + 16)]);
    const bigRes = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: oversizedBuf,
    });
    assert.equal(bigRes.status, 413);

    // 7. Path traversal attachmentId in /api/chat -> 400
    const traversalRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({
        text: "看看",
        attachments: [{ kind: "image", attachmentId: "../webchat.token", ephemeralImage: true }],
      }),
    });
    assert.equal(traversalRes.status, 400);

    // 8. Valid PNG upload -> 200
    const uploadRes = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-File-Name": encodeURIComponent("小猫.png"),
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_PNG,
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = /** @type {any} */ (await uploadRes.json());
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.mimeType, "image/png");
    assert.equal(uploaded.fileName, "小猫.png");
    assert.equal(uploaded.ephemeralImage, true);
    assert.match(uploaded.attachmentId, /^img_.+\.png$/);

    const uploadedFilePath = path.join(uploadDir, uploaded.attachmentId);
    assert.equal(fs.existsSync(uploadedFilePath), true);

    // 9. Turn 1: send image + caption -> current turn LLM receives image_url data URL
    const turn1Res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({
        text: "看看这只猫",
        attachments: [
          {
            kind: "image",
            attachmentId: uploaded.attachmentId,
            fileName: uploaded.fileName,
            mimeType: uploaded.mimeType,
            ephemeralImage: true,
          },
        ],
      }),
    });
    assert.equal(turn1Res.status, 200);
    const turn1Data = /** @type {any} */ (await turn1Res.json());
    assert.equal(turn1Data.status, "handled");
    assert.equal(turn1Data.action.text, "收到啦（第 1 轮）");

    // Ephemeral uploaded file is cleaned up after turn completes
    assert.equal(fs.existsSync(uploadedFilePath), false);

    // Assert Turn 1 LLM payload contains multimodal image_url
    assert.equal(capturedLlmMessages.length, 1);
    const turn1UserMsg = capturedLlmMessages[0][capturedLlmMessages[0].length - 1];
    assert.equal(turn1UserMsg.role, "user");
    assert.ok(Array.isArray(turn1UserMsg.content));
    assert.equal(turn1UserMsg.content[0].type, "text");
    assert.equal(turn1UserMsg.content[0].text, "[用户发了一张图片] 看看这只猫");
    assert.equal(turn1UserMsg.content[1].type, "image_url");
    assert.equal(
      turn1UserMsg.content[1].image_url.url,
      `data:image/png;base64,${VALID_PNG.toString("base64")}`
    );

    // Assert SQLite messages table stores ONLY clean text placeholder (0 base64 data)
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const dbMessages = store.getSessionMessages(session.session_id);
    assert.equal(dbMessages.length, 2);
    assert.equal(dbMessages[0].role, "user");
    assert.equal(dbMessages[0].content, "[用户发了一张图片] 看看这只猫");
    assert.equal(dbMessages[0].content.includes("data:image"), false);
    assert.equal(dbMessages[0].content.includes(VALID_PNG.toString("base64")), false);

    // 10. Turn 2: follow-up text -> LLM history contains ONLY placeholder string, NO image_url
    const turn2Res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({ text: "它可爱吗？" }),
    });
    assert.equal(turn2Res.status, 200);
    assert.equal(capturedLlmMessages.length, 2);
    const turn2Serialized = JSON.stringify(capturedLlmMessages[1]);
    assert.equal(turn2Serialized.includes("image_url"), false);
    assert.equal(turn2Serialized.includes("data:image"), false);
    assert.ok(
      capturedLlmMessages[1].some(
        (m) => m.role === "user" && m.content === "[用户发了一张图片] 看看这只猫"
      )
    );

    // 11. Turn 3: image-only (no caption) with model rejecting multimodal -> friendly notice, no crash
    const upload2Res = await fetch(`${base}/api/attachments/image`, {
      method: "POST",
      headers: {
        "Content-Type": "image/jpeg",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: VALID_JPEG,
    });
    assert.equal(upload2Res.status, 200);
    const uploaded2 = /** @type {any} */ (await upload2Res.json());

    shouldRejectMultimodal = true;
    const fallbackRes = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${webchat.token}`,
      },
      body: JSON.stringify({
        text: "",
        attachments: [
          {
            kind: "image",
            attachmentId: uploaded2.attachmentId,
            mimeType: uploaded2.mimeType,
            ephemeralImage: true,
          },
        ],
      }),
    });
    assert.equal(fallbackRes.status, 200);
    const fallbackData = /** @type {any} */ (await fallbackRes.json());
    assert.equal(fallbackData.status, "handled");
    assert.equal(fallbackData.action.type, "system");
    assert.match(fallbackData.action.text, /不支持直接查看图片/);
    // Turn 3 LLM request used "[图片]" text part alongside image_url
    const turn3UserMsg = capturedLlmMessages[2][capturedLlmMessages[2].length - 1];
    assert.ok(Array.isArray(turn3UserMsg.content));
    assert.equal(turn3UserMsg.content[0].type, "text");
    assert.equal(turn3UserMsg.content[0].text, "[图片]");
  } finally {
    await webchat.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Feishu msg_type=image downloads, validates, feeds standard InboundEvent.attachments to ChatEngine, and handles failures gracefully", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-feishu-img-"));
  const uploadDir = path.join(tmpDir, "uploads");
  const store = new SessionStore(":memory:");

  // 1. parseFeishuInboundPayload supports both message_type and msg_type = "image"
  const parsedMsgType = parseFeishuInboundPayload(
    {
      header: { event_id: "ev_img_parse" },
      event: {
        message: {
          message_id: "om_img_parse",
          chat_id: "oc_chat_img",
          msg_type: "image",
          content: JSON.stringify({ image_key: "img_v3_parse_key" }),
          create_time: "1700000000000",
        },
      },
    },
    "user1"
  );
  assert.ok(parsedMsgType);
  assert.equal(parsedMsgType.channel, "feishu");
  assert.equal(parsedMsgType.attachments?.length, 1);
  assert.equal(parsedMsgType.attachments?.[0].kind, "image");
  assert.equal(parsedMsgType.attachments?.[0].ephemeralImage, true);
  assert.equal(parsedMsgType.attachments?.[0].localPath, "img_v3_parse_key");

  /** @type {import('../src/types.mjs').PromptMessage[][]} */
  const capturedLlmMessages = [];
  /** @type {Array<{ url: string, msgType?: string, content?: any }>} */
  const sentFeishuMessages = [];
  /** @type {string[]} */
  const downloadUrls = [];

  /** @type {'ok' | 'http_500' | 'bad_magic' | 'oversized'} */
  let downloadMode = "ok";

  const mockFetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes("tenant_access_token")) {
      return new Response(
        JSON.stringify({ code: 0, tenant_access_token: "tok_fs_img", expire: 7200 }),
        { status: 200 }
      );
    }
    if (urlStr.includes("/resources/") || urlStr.includes("/im/v1/images/")) {
      downloadUrls.push(urlStr);
      if (downloadMode === "http_500") {
        return new Response("upstream error", { status: 500 });
      }
      if (downloadMode === "bad_magic") {
        return new Response(Buffer.from("<html>not-an-image</html>"), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      if (downloadMode === "oversized") {
        return new Response(
          Buffer.concat([VALID_PNG, Buffer.alloc(MAX_IMAGE_BYTES + 32)]),
          { status: 200, headers: { "Content-Type": "image/png" } }
        );
      }
      return new Response(VALID_PNG, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }
    if (urlStr.includes("/im/v1/messages")) {
      const body = JSON.parse(String(init?.body || "{}"));
      sentFeishuMessages.push({
        url: urlStr,
        msgType: body.msg_type,
        content: JSON.parse(body.content || "{}"),
      });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  };

  const llmRouter = new LlmRouter(() => RUNTIME_CFG, {
    mockResponder: async (_role, messages) => {
      capturedLlmMessages.push(messages);
      return {
        content: `飞书看图回复（第 ${capturedLlmMessages.length} 轮）`,
        usage: { prompt_tokens: 280, completion_tokens: 10, total_tokens: 290 },
      };
    },
  });

  const engine = new ChatEngine({
    staticConfig: {
      agentId: "assistant",
      userId: "user1",
      storage: { dbPath: ":memory:", runtimeConfigPath: "" },
      persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
      channels: {
        feishu: {
          enabled: true,
          appId: "cli_app",
          appSecret: "cli_secret",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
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
    getRuntimeConfig: () => RUNTIME_CFG,
    staticPrefixMessages: [{ role: "system", content: "STATIC_PERSONA" }],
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
      { logger: { warn: () => {}, info: () => {}, error: () => {} } }
    ),
    llmRouter,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const feishu = new FeishuChannel({
    appId: "cli_app",
    appSecret: "cli_secret",
    mappedUserId: "user1",
    uploadDir,
    fetchImpl: /** @type {any} */ (mockFetch),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });

  /** @type {import('../src/types.mjs').InboundEvent[]} */
  const receivedInbound = [];
  feishu._onEvent = async (ev) => {
    receivedInbound.push(ev);
    await engine.handleInbound(ev, {
      send: (chatId, action) => feishu.send(chatId, action),
    });
  };

  try {
    // 2. Valid Feishu image message -> downloads resource, passes ephemeralImage to ChatEngine, cleans up temp file
    downloadMode = "ok";
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_img_1" },
      event: {
        message: {
          message_id: "om_fs_img_1",
          chat_id: "oc_chat_img",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_v3_cat" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(downloadUrls.length, 1);
    assert.match(
      downloadUrls[0],
      /\/im\/v1\/messages\/om_fs_img_1\/resources\/img_v3_cat\?type=image$/
    );
    assert.equal(receivedInbound.length, 1);
    const inboundAtt = receivedInbound[0].attachments?.[0];
    assert.ok(inboundAtt);
    assert.equal(inboundAtt.kind, "image");
    assert.equal(inboundAtt.mimeType, "image/png");
    assert.equal(inboundAtt.ephemeralImage, true);
    // Temp file cleaned up after turn finishes
    assert.equal(fs.existsSync(inboundAtt.localPath), false);

    // Current turn LLM received multimodal image_url
    assert.equal(capturedLlmMessages.length, 1);
    const turn1UserMsg = capturedLlmMessages[0][capturedLlmMessages[0].length - 1];
    assert.equal(turn1UserMsg.role, "user");
    assert.ok(Array.isArray(turn1UserMsg.content));
    assert.equal(turn1UserMsg.content[0].type, "text");
    assert.equal(turn1UserMsg.content[0].text, "[图片]");
    assert.equal(turn1UserMsg.content[1].type, "image_url");
    assert.equal(
      turn1UserMsg.content[1].image_url.url,
      `data:image/png;base64,${VALID_PNG.toString("base64")}`
    );

    // SQLite history stores ONLY lightweight placeholder, zero base64
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const dbMessages = store.getSessionMessages(session.session_id);
    assert.equal(dbMessages[0].role, "user");
    assert.equal(dbMessages[0].content, "[图片]");
    assert.equal(dbMessages[0].content.includes("data:image"), false);

    // Feishu reply sent
    assert.equal(sentFeishuMessages.length, 1);
    assert.equal(sentFeishuMessages[0].msgType, "text");
    assert.equal(sentFeishuMessages[0].content.text, "飞书看图回复（第 1 轮）");

    // 3. Follow-up text turn -> history carries ONLY "[图片]", no image_url
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_txt_2" },
      event: {
        message: {
          message_id: "om_fs_txt_2",
          chat_id: "oc_chat_img",
          message_type: "text",
          content: JSON.stringify({ text: "刚那张好看吗" }),
          create_time: String(Date.now() + 1000),
        },
      },
    });
    assert.equal(capturedLlmMessages.length, 2);
    const turn2Json = JSON.stringify(capturedLlmMessages[1]);
    assert.equal(turn2Json.includes("image_url"), false);
    assert.equal(turn2Json.includes("data:image"), false);
    assert.ok(
      capturedLlmMessages[1].some((m) => m.role === "user" && m.content === "[图片]")
    );

    // 4. Download HTTP 500 failure -> sends friendly notice, does NOT call ChatEngine
    downloadMode = "http_500";
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_img_fail_500" },
      event: {
        message: {
          message_id: "om_fs_img_fail_500",
          chat_id: "oc_chat_img",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_v3_broken" }),
          create_time: String(Date.now() + 2000),
        },
      },
    });
    assert.equal(capturedLlmMessages.length, 2);
    assert.equal(sentFeishuMessages.length, 3);
    assert.match(sentFeishuMessages[2].content.text, /下载成功|重新发一次/);

    // 5. Invalid magic bytes -> sends friendly format notice, does NOT call ChatEngine
    downloadMode = "bad_magic";
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_img_fail_magic" },
      event: {
        message: {
          message_id: "om_fs_img_fail_magic",
          chat_id: "oc_chat_img",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_v3_fake" }),
          create_time: String(Date.now() + 3000),
        },
      },
    });
    assert.equal(capturedLlmMessages.length, 2);
    assert.equal(sentFeishuMessages.length, 4);
    assert.match(sentFeishuMessages[3].content.text, /格式暂时识别不了/);

    // 6. Oversized image (>5MB) -> sends friendly size notice, does NOT call ChatEngine
    downloadMode = "oversized";
    await feishu.handleRawEvent({
      header: { event_id: "ev_fs_img_fail_big" },
      event: {
        message: {
          message_id: "om_fs_img_fail_big",
          chat_id: "oc_chat_img",
          message_type: "image",
          content: JSON.stringify({ image_key: "img_v3_huge" }),
          create_time: String(Date.now() + 4000),
        },
      },
    });
    assert.equal(capturedLlmMessages.length, 2);
    assert.equal(sentFeishuMessages.length, 5);
    assert.match(sentFeishuMessages[4].content.text, /大小上限/);

    // 7. Channel-agnostic verification: hypothetical future "qq" channel reuses the exact same ChatEngine attachments contract
    const qqImgPath = path.join(tmpDir, "qq_sample.png");
    fs.writeFileSync(qqImgPath, VALID_PNG);
    const qqRes = await engine.handleInbound({
      eventId: "qq_ev_img_1",
      channel: "qq",
      channelChatId: "qq_dm_10001",
      userId: "user1",
      text: "QQ发来的图",
      attachments: [
        {
          kind: "image",
          localPath: qqImgPath,
          mimeType: "image/png",
          fileName: "qq_sample.png",
          ephemeralImage: true,
        },
      ],
      timestamp: Date.now() + 5000,
    });
    assert.equal(qqRes.status, "handled");
    assert.equal(capturedLlmMessages.length, 3);
    const qqTurnUser = capturedLlmMessages[2][capturedLlmMessages[2].length - 1];
    assert.ok(Array.isArray(qqTurnUser.content));
    assert.equal(qqTurnUser.content[0].type, "text");
    assert.equal(qqTurnUser.content[0].text, "[用户发了一张图片] QQ发来的图");
    assert.equal(qqTurnUser.content[1].type, "image_url");
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
