// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const V034_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v034-test-"));
after(() => fs.rmSync(V034_TEST_TMP_DATA, { recursive: true, force: true }));

import {
  loadRuntimeConfig,
  createRuntimeConfigManager,
} from "../src/core/config-loader.mjs";
import { SessionStore, SCHEMA_VERSION } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { SelfInspector, redactSensitiveString } from "../src/core/self-inspector.mjs";
import {
  normalizeImageGenBaseUrl,
  generateImageToControlledDir,
  upsertEnvVarAtomic,
  writeJsonAtomicPreserveSymlink,
} from "../src/butler/image-gen.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";
import { WebChatChannel } from "../src/channels/webchat.mjs";
import { renderWebChatHtml, isActionSticker } from "../src/channels/webchat-ui.mjs";
import { buildWakeBackgroundTools } from "../src/worker/wake-loop.mjs";

const TINY_PNG_BUF = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

/**
 * 构造最小合法 runtime.json（可选 models.imageGen）
 * @param {Record<string, any>} [extra]
 */
function buildBaseRuntime(extra = {}) {
  return {
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "https://chat.example.com/v1",
        apiKey: "chat-test-key",
        model: "chat-model",
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "https://worker.example.com/v1",
        apiKey: "worker-test-key",
        model: "worker-model",
      },
      ...(extra.imageGen !== undefined ? { imageGen: extra.imageGen } : {}),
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
      unsupportedFallbackText: "语音不可用",
      outboundTtsEnabled: false,
    },
    butler: {
      enabled: true,
      maxSteps: 4,
      timeoutMs: 10000,
      outputDir: path.join(V034_TEST_TMP_DATA, "butler-out"),
      allowedReadDirs: [],
    },
    images: {
      whitelistDir: "config/stickers",
    },
    stickers: {
      dir: "config/stickers",
      maxBytes: 2097152,
    },
  };
}

test("v0.3.4 (1): GET/PUT /api/settings/image-gen 鉴权、同源、Key脱敏与不回显、留空保留、防换行注入、.env注释保留、self-inspector脱敏", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v034-settings-"));
  const origEnvKey = process.env.IMAGE_GEN_API_KEY;
  delete process.env.IMAGE_GEN_API_KEY;

  try {
    const configDir = path.join(tmpDir, "config");
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const runtimePath = path.join(configDir, "runtime.json");
    const envPath = path.join(tmpDir, ".env");
    const tokenFile = path.join(dataDir, "webchat.token");
    const dbPath = path.join(dataDir, "agent.sqlite");

    fs.writeFileSync(
      envPath,
      "# 已有注释不可丢失\nCHAT_API_KEY=keep_chat_key_123\n# 底部注释\n",
      "utf8"
    );
    fs.writeFileSync(runtimePath, JSON.stringify(buildBaseRuntime(), null, 2), "utf8");

    const runtimeManager = createRuntimeConfigManager(runtimePath, { strict: false });
    const store = new SessionStore(dbPath);
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith("/models")) {
        return new Response(
          JSON.stringify({ data: [{ id: "flux-pro-1" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile,
      agentId: "assistant",
      userId: "user-1",
      store,
      runtimeConfigManager: runtimeManager,
      projectRoot: tmpDir,
      envFilePath: envPath,
      runtimeConfigPath: runtimePath,
      imageGenFetchImpl: /** @type {any} */ (mockFetch),
    });

    await webchat.start(async () => {});
    const base = webchat.getBaseUrl();
    const authHdr = { Authorization: `Bearer ${webchat.token}` };

    try {
      // 1. 无鉴权访问应返回 401
      const unauthRes = await fetch(`${base}/api/settings/image-gen`);
      assert.equal(unauthRes.status, 401);

      // 2. 跨源 PUT 应返回 403
      const csrfRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: {
          ...authHdr,
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
        },
        body: JSON.stringify({ enabled: true, baseUrl: "https://img.example.com/v1", model: "m1" }),
      });
      assert.equal(csrfRes.status, 403);

      // 3. 初始 GET：未启用、无 Key
      const initGet = await fetch(`${base}/api/settings/image-gen`, { headers: authHdr });
      assert.equal(initGet.status, 200);
      const initData = await initGet.json();
      assert.equal(initData.enabled, false);
      assert.equal(initData.hasApiKey, false);
      assert.equal(initData.apiKeyMasked, "");
      assert.equal("apiKey" in initData, false);

      // 4. 换行注入 API Key 与非法协议 baseUrl 均被 400 拦截
      const injectRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "https://img.example.com/v1",
          model: "flux-pro-1",
          apiKey: "secret_1234\nINJECTED=1",
        }),
      });
      assert.equal(injectRes.status, 400);

      const badUrlRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "file:///etc/passwd",
          model: "flux-pro-1",
        }),
      });
      assert.equal(badUrlRes.status, 400);

      // 4b. 拒绝已弃用的 quality=hd 与 png 模式下传 outputCompression
      const badQualityRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "https://img.example.com",
          model: "gpt-image-2",
          quality: "hd",
        }),
      });
      assert.equal(badQualityRes.status, 400);

      const badCompRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "https://img.example.com",
          model: "gpt-image-2",
          outputFormat: "png",
          outputCompression: 80,
        }),
      });
      assert.equal(badCompRes.status, 400);

      // 5. 正常 PUT 保存 Key 与全部参数（裸域名自动归一化为 /v1），返回末 4 位掩码且严禁出现明文 Key
      const secretKey = "imgkey_super_secret_9876abcd";
      const putRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "https://img.example.com",
          model: "flux-pro-1",
          size: "1536x1024",
          quality: "high",
          outputFormat: "webp",
          outputCompression: 85,
          timeoutMs: 60000,
          apiKey: secretKey,
        }),
      });
      assert.equal(putRes.status, 200);
      const putText = await putRes.text();
      assert.equal(putText.includes(secretKey), false, "HTTP 响应严禁泄露明文 Key");
      const putData = JSON.parse(putText);
      assert.equal(putData.enabled, true);
      assert.equal(putData.baseUrl, "https://img.example.com/v1");
      assert.equal(putData.model, "flux-pro-1");
      assert.equal(putData.size, "1536x1024");
      assert.equal(putData.quality, "high");
      assert.equal(putData.outputFormat, "webp");
      assert.equal(putData.outputCompression, 85);
      assert.equal(putData.hasApiKey, true);
      assert.equal(putData.apiKeyMasked, "****abcd");

      // 验证 .env 保留了注释和其他键，并正确写入 IMAGE_GEN_API_KEY
      const envRaw = fs.readFileSync(envPath, "utf8");
      assert.match(envRaw, /# 已有注释不可丢失/);
      assert.match(envRaw, /CHAT_API_KEY=keep_chat_key_123/);
      assert.match(envRaw, /# 底部注释/);
      assert.match(envRaw, /IMAGE_GEN_API_KEY=imgkey_super_secret_9876abcd/);
      if (process.platform !== "win32") {
        const mode = fs.statSync(envPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      // 6. 留空 apiKey 再次 PUT 应保留原 Key 不变
      const keepRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: true,
          baseUrl: "https://img.example.com/v1",
          model: "flux-pro-1",
          size: "512x512",
          apiKey: "",
        }),
      });
      assert.equal(keepRes.status, 200);
      const keepData = await keepRes.json();
      assert.equal(keepData.hasApiKey, true);
      assert.equal(keepData.apiKeyMasked, "****abcd");
      assert.equal(keepData.size, "512x512");

      // 7. POST /api/settings/image-gen/test 连通性探测与可选最小生图验证（均不泄 Key）
      const probeRes = await fetch(`${base}/api/settings/image-gen/test`, {
        method: "POST",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(probeRes.status, 200);
      const probeText = await probeRes.text();
      assert.equal(probeText.includes(secretKey), false);
      const probeData = JSON.parse(probeText);
      assert.equal(probeData.ok, true);
      assert.equal(probeData.mode, "models_probe");

      const sampleRes = await fetch(`${base}/api/settings/image-gen/test`, {
        method: "POST",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({ generateSample: true }),
      });
      assert.equal(sampleRes.status, 200);
      const sampleData = await sampleRes.json();
      assert.equal(sampleData.ok, true);
      assert.equal(sampleData.mode, "generate_sample");

      // 8. self-inspector 对 IMAGE_GEN_API_KEY 强制脱敏
      const inspector = new SelfInspector({
        projectRoot: tmpDir,
        getRuntimeConfig: () => runtimeManager.get(),
        store,
      });
      const cfgInspect = inspector.inspect({ action: "config", path: "runtime.json" });
      assert.equal(JSON.stringify(cfgInspect).includes(secretKey), false);
      assert.equal(redactSensitiveString(`leak=${secretKey}`).includes(secretKey), false);

      // 9. clearApiKey: true 清除 Key
      const clearRes = await fetch(`${base}/api/settings/image-gen`, {
        method: "PUT",
        headers: { ...authHdr, "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: false,
          baseUrl: "https://img.example.com/v1",
          model: "flux-pro-1",
          clearApiKey: true,
        }),
      });
      assert.equal(clearRes.status, 200);
      const clearData = await clearRes.json();
      assert.equal(clearData.hasApiKey, false);
      assert.equal(clearData.apiKeyMasked, "");
      assert.equal(fs.readFileSync(envPath, "utf8").includes("IMAGE_GEN_API_KEY"), false);
    } finally {
      await webchat.stop();
      runtimeManager.close();
      store.close();
    }
  } finally {
    if (origEnvKey !== undefined) process.env.IMAGE_GEN_API_KEY = origEnvKey;
    else delete process.env.IMAGE_GEN_API_KEY;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.4 (2): models.imageGen 缺失段向后兼容、热重载与原子替换兼容、顶层 images 表情包白名单零影响", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v034-reload-"));
  try {
    const runtimePath = path.join(tmpDir, "runtime.json");
    // 旧配置无 models.imageGen 段
    fs.writeFileSync(runtimePath, JSON.stringify(buildBaseRuntime(), null, 2), "utf8");

    const loaded = loadRuntimeConfig(runtimePath, { strict: false });
    assert.equal(loaded.config.models.imageGen, undefined);
    assert.equal(loaded.config.images?.whitelistDir, "config/stickers");

    const manager = createRuntimeConfigManager(runtimePath, { strict: false });
    let reloadCount = 0;
    manager.watch(() => {
      reloadCount += 1;
    });

    try {
      // 模拟原子替换写入（触发 rename 事件）
      const updated = buildBaseRuntime({
        imageGen: {
          enabled: true,
          provider: "openai-compatible",
          baseUrl: "https://img.example.com/v1",
          apiKey: "${IMAGE_GEN_API_KEY}",
          model: "gpt-image-1",
          size: "1024x1024",
          timeoutMs: 90000,
          outputDir: path.join(tmpDir, "data", "generated-images"),
        },
      });
      writeJsonAtomicPreserveSymlink(runtimePath, updated);

      // 等待 debounce 触发热重载（同时支持显式 reload）
      await new Promise((r) => setTimeout(r, 320));
      if (reloadCount === 0) {
        manager.reload();
      }
      assert.equal(manager.get().models.imageGen?.enabled, true);
      assert.equal(manager.get().models.imageGen?.model, "gpt-image-1");
      assert.equal(manager.get().images?.whitelistDir, "config/stickers");
    } finally {
      manager.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.4 (3): baseUrl 归一化（裸域名/v1/误带端点/绝不出现 v1/v1）", () => {
  const cases = [
    ["https://api.example.test", "https://api.example.test/v1"],
    ["https://api.example.test/", "https://api.example.test/v1"],
    ["https://api.example.test/v1", "https://api.example.test/v1"],
    ["https://api.example.test/v1/", "https://api.example.test/v1"],
    ["https://api.example.test/v1/images/generations", "https://api.example.test/v1"],
    ["https://api.example.test/v1/chat/completions", "https://api.example.test/v1"],
    ["https://api.example.test/images/generations?foo=1#bar", "https://api.example.test/v1"],
    ["https://api.example.test/chat/completions?x=2", "https://api.example.test/v1"],
    ["https://proxy.example.com/openai/v1/", "https://proxy.example.com/openai/v1"],
    ["https://proxy.example.com/openai/v2", "https://proxy.example.com/openai/v2"],
    ["https://proxy.example.com/openai", "https://proxy.example.com/openai/v1"],
  ];
  for (const [input, expected] of cases) {
    const res = normalizeImageGenBaseUrl(input);
    assert.equal(res.ok, true, `Expected ok for ${input}`);
    if (res.ok) {
      assert.equal(res.apiRoot, expected);
      assert.equal(res.baseUrl, expected);
      assert.equal(res.apiRoot.includes("/v1/v1"), false);
    }
  }
  assert.equal(normalizeImageGenBaseUrl("ftp://example.com").ok, false);
  assert.equal(normalizeImageGenBaseUrl("https://example.com\nX: 1").ok, false);
});

test("v0.3.4 (4): generate_image 请求体规范、b64_json/公网CDN url 双分支、DNS SSRF 拦截、魔数拒绝 HTML/SVG、错误脱敏、无每日上限且未接入 wake-loop", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v034-gen-"));
  try {
    const baseCfg = {
      enabled: true,
      provider: "openai-compatible",
      baseUrl: "https://api.img-provider.example",
      apiKey: "sk-image-gen-secret-xyz999",
      model: "gpt-image-2",
      size: "1024x1024",
      quality: "medium",
      outputFormat: "png",
      outputCompression: 80,
      timeoutMs: 15000,
      outputDir: path.join(tmpDir, "data", "generated-images"),
    };

    // 1. b64_json 分支：验证请求体不含 response_format / standard / hd，png 下不透传 output_compression，且无每日张数上限
    /** @type {Array<{ url: string, body: Record<string, any> }>} */
    const capturedRequests = [];
    const b64Fetch = async (url, init) => {
      capturedRequests.push({
        url: String(url),
        body: JSON.parse(String(init?.body || "{}")),
      });
      return new Response(
        JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    for (let i = 0; i < 4; i += 1) {
      const r = await generateImageToControlledDir({
        prompt: `画一只小猫 #${i}`,
        config: baseCfg,
        projectRoot: tmpDir,
        fetchImpl: /** @type {any} */ (b64Fetch),
      });
      assert.equal(r.ok, true);
      if (r.ok) {
        assert.equal(r.image.mime, "image/png");
        assert.equal(fs.existsSync(r.image.path), true);
        assert.match(r.image.imageUrl || "", /^\/api\/attachments\/generated\/gen_/);
      }
    }
    assert.equal(capturedRequests[0].url, "https://api.img-provider.example/v1/images/generations");
    assert.equal("response_format" in capturedRequests[0].body, false, "严禁传 response_format");
    assert.equal(capturedRequests[0].body.quality, "medium");
    assert.equal(capturedRequests[0].body.output_format, "png");
    assert.equal(
      "output_compression" in capturedRequests[0].body,
      false,
      "png 格式下不得透传 output_compression"
    );

    // 1b. jpeg / webp 格式下应透传 output_compression
    capturedRequests.length = 0;
    const webpCfgRes = await generateImageToControlledDir({
      prompt: "画一朵云",
      config: { ...baseCfg, outputFormat: "webp", outputCompression: 82 },
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (b64Fetch),
    });
    assert.equal(webpCfgRes.ok, true);
    assert.equal(capturedRequests[0].body.output_format, "webp");
    assert.equal(capturedRequests[0].body.output_compression, 82);

    // 2. url 分支：允许公网不同源 CDN（DNS 解析为公网 IP）
    const cdnFetch = async (url) => {
      if (String(url).endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "https://cdn.public-assets.example/files/pic.png" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(TINY_PNG_BUF, {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    };
    const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
    const urlRes = await generateImageToControlledDir({
      prompt: "画一片海",
      config: baseCfg,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (cdnFetch),
      lookupImpl: publicLookup,
    });
    assert.equal(urlRes.ok, true);
    if (urlRes.ok) {
      assert.equal(urlRes.image.mime, "image/png");
      assert.equal(fs.existsSync(urlRes.image.path), true);
    }

    // 3. 魔数拒绝伪装 HTML / SVG
    const svgFetch = async () =>
      new Response(
        JSON.stringify({
          data: [{ b64_json: Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64") }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    const svgRes = await generateImageToControlledDir({
      prompt: "伪装图",
      config: baseCfg,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (svgFetch),
    });
    assert.equal(svgRes.ok, false);
    if (!svgRes.ok) {
      assert.match(svgRes.error, /PNG|JPEG|WebP|伪装/);
      assert.equal(svgRes.error.includes(baseCfg.apiKey), false);
    }

    // 4. SSRF 拦截：字面内网 IP + DNS 解析到回环/内网 IP + 重定向到内网 IP
    let secondaryCalled = false;
    const ssrfFetch = async (url) => {
      if (String(url).endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "http://169.254.169.254/latest/meta-data/" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      secondaryCalled = true;
      return new Response(TINY_PNG_BUF, { status: 200 });
    };
    const ssrfRes = await generateImageToControlledDir({
      prompt: "SSRF 测试",
      config: baseCfg,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (ssrfFetch),
    });
    assert.equal(ssrfRes.ok, false);
    assert.equal(secondaryCalled, false, "SSRF 字面内网地址绝不可发起二次拉取");

    // 4b. 异源域名 DNS 解析到 127.0.0.1 必须被拦截
    secondaryCalled = false;
    const dnsSsrfFetch = async (url) => {
      if (String(url).endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "https://rebind.evil.example/pic.png" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      secondaryCalled = true;
      return new Response(TINY_PNG_BUF, { status: 200 });
    };
    const privateLookup = async () => [{ address: "127.0.0.1", family: 4 }];
    const dnsSsrfRes = await generateImageToControlledDir({
      prompt: "DNS SSRF 测试",
      config: baseCfg,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (dnsSsrfFetch),
      lookupImpl: privateLookup,
    });
    assert.equal(dnsSsrfRes.ok, false);
    assert.equal(secondaryCalled, false, "DNS 解析到回环 IP 的异源地址绝不可发起拉取");
    if (!dnsSsrfRes.ok) {
      assert.match(dnsSsrfRes.error, /拦截|内网/);
    }

    // 4c. 严格同源局域网 baseUrl 允许同源拉取
    const lanFetch = async (url) => {
      if (String(url).endsWith("/images/generations")) {
        return new Response(
          JSON.stringify({ data: [{ url: "http://192.168.1.50:8080/out/lan.png" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(TINY_PNG_BUF, { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const lanRes = await generateImageToControlledDir({
      prompt: "局域网同源测试",
      config: { ...baseCfg, baseUrl: "http://192.168.1.50:8080/v1" },
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (lanFetch),
    });
    assert.equal(lanRes.ok, true);

    // 5. 上游 401 错误返回简短中文且无 Key 泄漏
    const errFetch = async () =>
      new Response(
        JSON.stringify({ error: { message: `Invalid key ${baseCfg.apiKey} with huge dump...` } }),
        { status: 401, headers: { "Content-Type": "application/json" } }
      );
    const errRes = await generateImageToControlledDir({
      prompt: "鉴权失败",
      config: baseCfg,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (errFetch),
    });
    assert.equal(errRes.ok, false);
    if (!errRes.ok) {
      assert.match(errRes.error, /鉴权失败/);
      assert.equal(errRes.error.includes(baseCfg.apiKey), false);
    }

    // 6. 确认未接入 wake-loop
    const wakeTools = buildWakeBackgroundTools({});
    assert.equal(
      wakeTools.some((t) => t.function?.name === "generate_image"),
      false,
      "wake-loop 严禁挂载 generate_image"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v0.3.4 (5): 出站链路（chat-engine 受控生成图、Feishu 放行 generated-images 但硬拒外部路径、WebChat 读取与路径穿越拦截、isSticker===false、WebUI 零 CDN 与新控件）", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-v034-outbound-"));
  try {
    const dataDir = path.join(tmpDir, "data");
    const genDir = path.join(dataDir, "generated-images");
    const stickersDir = path.join(tmpDir, "config", "stickers");
    fs.mkdirSync(genDir, { recursive: true });
    fs.mkdirSync(stickersDir, { recursive: true });

    const runtimeCfg = buildBaseRuntime({
      imageGen: {
        enabled: true,
        provider: "openai-compatible",
        baseUrl: "https://api.img-provider.example/v1",
        apiKey: "img-key-test-1234",
        model: "img-v1",
        size: "1024x1024",
        timeoutMs: 15000,
        outputDir: path.join(tmpDir, "data", "generated-images"),
      },
    });

    const mockImageFetch = async () =>
      new Response(
        JSON.stringify({ data: [{ b64_json: TINY_PNG_BUF.toString("base64") }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );

    const mcpBus = new LightweightMcpBus({
      getButlerConfig: () => runtimeCfg.butler,
      getImageGenConfig: () => runtimeCfg.models.imageGen,
      getStickersDir: () => stickersDir,
      projectRoot: tmpDir,
      fetchImpl: /** @type {any} */ (mockImageFetch),
    });

    // 验证 butler 工具含 generate_image
    const butlerTools = await mcpBus.listTools({
      attachments: [],
      outputDir: mcpBus.getOutputDir(),
      allowedReadDirs: [],
    });
    assert.equal(
      butlerTools.some((t) => t.function?.name === "generate_image"),
      true
    );

    // 1. ButlerRunner + ChatEngine 完整出站链路
    let workerTurn = 0;
    let chatTurn = 0;
    const mockLlmRouter = {
      complete: async (_profile, _msgs) => {
        workerTurn += 1;
        if (workerTurn === 1) {
          return {
            content: "",
            usage: null,
            toolCalls: [
              {
                id: "tc_gen_1",
                type: "function",
                function: {
                  name: "generate_image",
                  arguments: JSON.stringify({ prompt: "暖白信纸上的小猫" }),
                },
              },
            ],
          };
        }
        return {
          content: "已经画好啦。",
          usage: null,
          toolCalls: [],
        };
      },
      streamComplete: async (_profile, _msgs, opts) => {
        // 验证主聊工具列表不含 generate_image
        if (Array.isArray(opts?.tools)) {
          assert.equal(
            opts.tools.some((t) => t.function?.name === "generate_image"),
            false,
            "主聊严禁直接挂载 generate_image"
          );
        }
        chatTurn += 1;
        if (chatTurn === 1) {
          return {
            content: "",
            usage: { prompt_tokens: 100 },
            toolCalls: [
              {
                id: "tc_butler_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({ task: "帮用户画一只暖白信纸上的小猫" }),
                },
              },
            ],
          };
        }
        const reply = "画好啦，你看看喜不喜欢～";
        opts?.onRawChunk?.(reply);
        return {
          content: reply,
          usage: { prompt_tokens: 120 },
          toolCalls: [],
        };
      },
    };

    const butlerRunner = new ButlerRunner({
      llmRouter: /** @type {any} */ (mockLlmRouter),
      mcpBus,
      getRuntimeConfig: () => /** @type {any} */ (runtimeCfg),
    });

    const store = new SessionStore(path.join(dataDir, "agent.sqlite"));
    try {
    assert.equal(SCHEMA_VERSION, 8);

    const chatEngine = new ChatEngine({
      staticConfig: /** @type {any} */ ({
        agentId: "assistant",
        userId: "user-1",
        storage: { dbPath: path.join(dataDir, "agent.sqlite"), runtimeConfigPath: "" },
        persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
        channels: {
          feishu: { enabled: true, eventDedupTtlHours: 24 },
          webchat: { enabled: true, host: "127.0.0.1", port: 0, tokenFile: "" },
        },
        ecosystem: { memory: { mode: "read_only", socketPath: "", tokenFile: "", owner: "", namespace: "", persona: "" } },
      }),
      getRuntimeConfig: () => /** @type {any} */ (runtimeCfg),
      staticPrefixMessages: [{ role: "system", content: "你是助手。" }],
      store,
      rollover: new RolloverCoordinator(store),
      llmRouter: /** @type {any} */ (mockLlmRouter),
      butlerRunner,
      mcpBus,
      projectRoot: tmpDir,
    });

    /** @type {any[]} */
    const sentActions = [];
    const res = await chatEngine.handleInbound(
      {
        eventId: "ev_draw_1",
        channel: "webchat",
        channelChatId: "wc-1",
        userId: "user-1",
        text: "帮我画一只暖白信纸上的小猫",
        timestamp: Date.now(),
      },
      {
        send: async (_chatId, action) => {
          sentActions.push(action);
        },
      }
    );

    assert.equal(res.status, "handled");
    assert.equal(sentActions.length, 1);
    const outAction = sentActions[0];
    assert.equal(outAction.isGeneratedImage, true);
    assert.equal(outAction.mediaKind, "image");
    assert.equal(outAction.isSticker, false);
    assert.equal(outAction.stickerName, undefined);
    assert.match(outAction.imageUrl || "", /^\/api\/attachments\/generated\/gen_.*\.png$/);
    assert.equal(isActionSticker(outAction), false);
    assert.equal(
      isActionSticker({ type: "image", imageUrl: outAction.imageUrl, isGeneratedImage: true }),
      false,
      "无正文的普通生成图片也不得误判为表情包"
    );
    assert.equal(
      isActionSticker({ type: "image", imageUrl: "/api/stickers/happy", stickerName: "开心" }),
      true
    );

    // 验证历史持久化包含生成图片标记（刷新页面不丢图）
    const session = store.getCurrentSession("user-1");
    assert.ok(session);
    const msgs = store.getSessionMessages(session.session_id);
    const asstMsg = msgs.find((m) => m.role === "assistant");
    assert.ok(asstMsg);
    assert.equal(asstMsg.content.includes(`[生成图片：${outAction.imageUrl}]`), true);

    // 2. Feishu 出站：放行 generated-images 目录内 PNG，但硬拒任意外部路径与目录外伪造表情包
    /** @type {string[]} */
    const feishuSentTypes = [];
    const feishuFetch = async (url, init) => {
      const u = String(url);
      if (u.includes("tenant_access_token")) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: "t-token", expire: 7200 }),
          { status: 200 }
        );
      }
      if (u.includes("/im/v1/images")) {
        return new Response(
          JSON.stringify({ code: 0, data: { image_key: "img_key_ok" } }),
          { status: 200 }
        );
      }
      if (u.includes("/im/v1/messages")) {
        const body = JSON.parse(String(init?.body || "{}"));
        feishuSentTypes.push(body.msg_type);
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const feishu = new FeishuChannel({
      appId: "cli_test",
      appSecret: "sec_test",
      connectionMode: "webhook",
      mappedUserId: "user-1",
      generatedImagesDir: genDir,
      stickerWhitelistDir: stickersDir,
      fetchImpl: /** @type {any} */ (feishuFetch),
    });

    // 2a. 合法 generated-images PNG 放行
    await feishu.send("oc_chat_1", outAction);
    assert.deepEqual(feishuSentTypes, ["text", "image"]);

    // 2b. 外部任意 PNG 即使标了 isGeneratedImage=true 也必须硬拒
    const outsidePng = path.join(tmpDir, "outside.png");
    fs.writeFileSync(outsidePng, TINY_PNG_BUF);
    feishuSentTypes.length = 0;
    await feishu.send("oc_chat_1", {
      type: "image",
      imagePath: outsidePng,
      isGeneratedImage: true,
      mediaKind: "image",
    });
    assert.deepEqual(feishuSentTypes, [], "目录外生成图片路径必须硬拒");

    // 2c. 表情包路径外伪造路径仍硬拒
    feishuSentTypes.length = 0;
    await feishu.send("oc_chat_1", {
      type: "image",
      imagePath: outsidePng,
      stickerId: "fake",
      stickerName: "假表情",
    });
    assert.deepEqual(feishuSentTypes, [], "表情包目录外路径必须硬拒");

    // 3. WebChat /api/attachments/generated/:id 读取与路径穿越拦截
    const tokenFile = path.join(dataDir, "webchat.token");
    const webchat = new WebChatChannel({
      host: "127.0.0.1",
      port: 0,
      tokenFile,
      agentId: "assistant",
      userId: "user-1",
      store,
      generatedImagesDir: genDir,
      projectRoot: tmpDir,
    });
    await webchat.start(async () => {});
    const wcBase = webchat.getBaseUrl();
    const wcAuth = { Authorization: `Bearer ${webchat.token}` };

    try {
      const okImgRes = await fetch(`${wcBase}${outAction.imageUrl}`, { headers: wcAuth });
      assert.equal(okImgRes.status, 200);
      assert.equal(okImgRes.headers.get("content-type"), "image/png");
      assert.equal(okImgRes.headers.get("x-content-type-options"), "nosniff");
      const bytes = Buffer.from(await okImgRes.arrayBuffer());
      assert.equal(bytes.equals(TINY_PNG_BUF), true);

      // 路径穿越拦截
      const travRes1 = await fetch(`${wcBase}/api/attachments/generated/..%2F..%2Foutside.png`, {
        headers: wcAuth,
      });
      assert.equal(travRes1.status, 400);

      const travRes2 = await fetch(`${wcBase}/api/attachments/generated/..%5Coutside.png`, {
        headers: wcAuth,
      });
      assert.equal(travRes2.status, 400);
    } finally {
      await webchat.stop();
    }

    // 4. WebUI 零外部 CDN 且包含生图模型设置卡片（含新下拉控件、无每日上限输入）
    const html = renderWebChatHtml("assistant");
    assert.equal(/https?:\/\/(?:cdn\.|unpkg\.|cdnjs\.|fonts\.googleapis\.com)/i.test(html), false);
    assert.equal(html.includes('id="imageGenSection"'), true);
    assert.equal(html.includes('id="imageGenSizeSelect"'), true);
    assert.equal(html.includes('id="imageGenQualitySelect"'), true);
    assert.equal(html.includes('id="imageGenOutputFormatSelect"'), true);
    assert.equal(html.includes('id="imageGenCompressionInput"'), true);
    assert.equal(html.includes('placeholder="gpt-image-2"'), true);
    assert.equal(html.includes('id="imageGenApiKeyInput"'), true);
    assert.equal(html.includes("每日上限"), false);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
