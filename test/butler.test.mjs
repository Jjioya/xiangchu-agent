// @ts-check

import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";

import { SessionStore } from "../src/core/session-store.mjs";
import { RolloverCoordinator } from "../src/core/rollover.mjs";
import { ReadOnlyMemoryClient } from "../src/core/memory-client.mjs";
import { LlmRouter } from "../src/llm/router.mjs";
import { ChatEngine } from "../src/core/chat-engine.mjs";
import { LightweightMcpBus } from "../src/butler/mcp-bus.mjs";
import { ButlerRunner } from "../src/butler/butler-runner.mjs";
import { FeishuChannel } from "../src/channels/feishu.mjs";

const BUTLER_TEST_TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "xc-butler-test-"));
after(() => fs.rmSync(BUTLER_TEST_TMP_DATA, { recursive: true, force: true }));

function makeRuntimeConfig(overrides = {}) {
  return {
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
      outputDir: path.join(BUTLER_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
    images: {
      whitelistDir: "config/stickers",
    },
    ...overrides,
  };
}

function makeStaticConfig() {
  return {
    agentId: "assistant",
    userId: "user1",
    storage: { dbPath: ":memory:", runtimeConfigPath: "" },
    persona: { coreMdPath: "", hostManualPath: "", fewShotPath: "" },
    channels: {
      feishu: {
        enabled: false,
        appId: "",
        appSecret: "",
        connectionMode: /** @type {'websocket'} */ ("websocket"),
        eventDedupTtlHours: 24,
      },
      webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
    },
    ecosystem: {
      memory: {
        mode: /** @type {'read_only'} */ ("read_only"),
        socketPath: "",
        tokenFile: "",
        owner: "assistant",
        namespace: "personal",
        persona: "assistant",
      },
    },
  };
}

test("ask_butler executes in isolated stateless sub-session and leaves ZERO tool traces in agent.sqlite", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-butler-iso-"));
  const outDir = path.join(tmpDir, "butler-out");
  const sampleTxt = path.join(tmpDir, "notes.txt");
  fs.writeFileSync(
    sampleTxt,
    "SECRET_RAW_DOC_LINE_1: 项目预算 12800 元。\nSECRET_RAW_DOC_LINE_2: 截止日期 2026-12-30。",
    "utf8"
  );

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: false,
      maxSummaryChars: 200,
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: outDir,
      mcpServers: [],
    },
  });

  /** @type {Array<{ role: string, tools: any, messages: any[] }>} */
  const llmCalls = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      llmCalls.push({ role, tools: opts?.tools, messages: structuredClone(messages) });

      if (role === "chat") {
        // First call with ask_butler available -> delegate to butler
        if (Array.isArray(opts?.tools) && opts.tools.length > 0) {
          return {
            content: "",
            usage: { prompt_tokens: 150 },
            toolCalls: [
              {
                id: "call_butler_1",
                type: "function",
                function: {
                  name: "ask_butler",
                  arguments: JSON.stringify({
                    task: "提取 notes.txt 的预算和截止日期，并生成 summary.md",
                    attachmentIds: ["att_notes_1"],
                  }),
                },
              },
            ],
          };
        }

        // Second call (follow-up after butler tool result) or disabled butler call
        const hasToolMsg = messages.some((m) => m.role === "tool");
        if (hasToolMsg) {
          return {
            content: "帮你看完啦，预算 12800 元、截止到年底 12 月 30 号，摘要也存成文件发你了。",
            usage: { prompt_tokens: 210 },
          };
        }
        return {
          content: "平时闲聊不会挂载工具。",
          usage: { prompt_tokens: 90 },
        };
      }

      // Isolated worker sub-context
      const hasParseResult = messages.some(
        (m) => m.role === "tool" && m.name === "parse_document"
      );
      const hasWriteResult = messages.some(
        (m) => m.role === "tool" && m.name === "write_output_file"
      );

      if (!hasParseResult) {
        return {
          content: "",
          usage: { prompt_tokens: 100 },
          toolCalls: [
            {
              id: "w_call_1",
              type: "function",
              function: {
                name: "parse_document",
                arguments: JSON.stringify({ attachmentId: "att_notes_1" }),
              },
            },
          ],
        };
      }

      if (!hasWriteResult) {
        return {
          content: "",
          usage: { prompt_tokens: 160 },
          toolCalls: [
            {
              id: "w_call_2",
              type: "function",
              function: {
                name: "write_output_file",
                arguments: JSON.stringify({
                  fileName: "summary.md",
                  content: "# 摘要\n- 预算：12800 元\n- 截止日期：2026-12-30\n",
                }),
              },
            },
          ],
        };
      }

      // Final butler summary (include <think> and > 200 chars to test stripping & clamping)
      return {
        content:
          "<think>内部副驾思考，绝不能泄露</think>预算 12800 元，截止日期 2026-12-30，已输出 summary.md。" +
          "补充说明".repeat(80),
        usage: { prompt_tokens: 190 },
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
    staticConfig: makeStaticConfig(),
    getRuntimeConfig: () => runtimeCfg,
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
      { logger: { info() {}, warn() {}, error() {} } }
    ),
    llmRouter,
    butlerRunner,
    mcpBus,
    projectRoot: tmpDir,
  });

  try {
    // 1. butler.enabled === false -> main chat MUST NOT mount any tools
    const r0 = await engine.handleInbound({
      eventId: "ev_butler_off",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "今天天气不错",
      timestamp: Date.now(),
    });
    assert.equal(r0.status, "handled");
    assert.equal(llmCalls[0].role, "chat");
    assert.equal(llmCalls[0].tools, undefined);

    // 2. butler.enabled === true -> main chat ONLY mounts single lightweight ask_butler tool
    runtimeCfg.butler.enabled = true;
    const r1 = await engine.handleInbound({
      eventId: "ev_butler_on",
      channel: "webchat",
      channelChatId: "wc:1",
      userId: "user1",
      text: "帮我看看这份文档的重点并导出摘要",
      attachments: [
        {
          kind: "file",
          localPath: sampleTxt,
          attachmentId: "att_notes_1",
          fileName: "notes.txt",
          mimeType: "text/plain",
        },
      ],
      timestamp: Date.now() + 1000,
    });

    assert.equal(r1.status, "handled");
    assert.equal(
      r1.action?.text,
      "帮你看完啦，预算 12800 元、截止到年底 12 月 30 号，摘要也存成文件发你了。"
    );
    assert.ok(r1.action?.filePath && fs.existsSync(r1.action.filePath));
    assert.equal(r1.action?.fileName, "summary.md");
    assert.match(String(r1.action?.fileUrl || ""), /^\/api\/attachments\/out\//);

    // Verify main chat first call ONLY mounted ask_butler (no fs/shell/mcp tools)
    const chatCall1 = llmCalls[1];
    assert.equal(chatCall1.role, "chat");
    assert.equal(chatCall1.tools.length, 1);
    assert.equal(chatCall1.tools[0].function.name, "ask_butler");

    // Verify butler summary returned to main chat was stripped of <think> and clamped <= 200 chars
    const chatFollowUp = llmCalls[llmCalls.length - 1];
    assert.equal(chatFollowUp.role, "chat");
    const toolMsg = chatFollowUp.messages.find((m) => m.role === "tool");
    assert.ok(toolMsg);
    const toolPayload = JSON.parse(String(toolMsg.content));
    assert.equal(toolPayload.ok, true);
    assert.ok(toolPayload.summary.length <= 200);
    assert.equal(toolPayload.summary.includes("<think>"), false);
    assert.equal(toolPayload.summary.includes("内部副驾思考"), false);

    // CRITICAL: Verify agent.sqlite messages table has ZERO tool calls, ZERO raw doc text, ZERO butler thoughts
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const savedMessages = store.getSessionMessages(session.session_id);
    const allSavedText = savedMessages.map((m) => `${m.role}:${m.content}`).join("\n");
    assert.equal(allSavedText.includes("ask_butler"), false);
    assert.equal(allSavedText.includes("parse_document"), false);
    assert.equal(allSavedText.includes("SECRET_RAW_DOC_LINE_1"), false);
    assert.equal(allSavedText.includes("内部副驾思考"), false);
    assert.equal(allSavedText.includes("[用户发来了文件：notes.txt]"), true);
    assert.equal(
      savedMessages.every((m) => m.role === "user" || m.role === "assistant"),
      true
    );
  } finally {
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("LightweightMcpBus mounts whitelisted HTTP & stdio MCP tools and blocks non-whitelisted tools", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-mcp-bus-"));
  const outDir = path.join(tmpDir, "out");

  // 1. Minimal local HTTP MCP server (JSON-RPC 2.0)
  const httpServer = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.from(c)));
    req.on("end", () => {
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "lookup_weather",
                  description: "Lookup weather",
                  inputSchema: { type: "object", properties: { city: { type: "string" } } },
                },
                {
                  name: "dangerous_exec",
                  description: "Should be filtered by allowedTools whitelist",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          })
        );
        return;
      }
      if (rpc.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [
                {
                  type: "text",
                  text: `HTTP_MCP_OK:${rpc.params.name}:${rpc.params.arguments?.city || ""}`,
                },
              ],
            },
          })
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (httpServer.address());

  // 2. Minimal local Stdio MCP server script
  const stdioScript = path.join(tmpDir, "mock-stdio-mcp.mjs");
  fs.writeFileSync(
    stdioScript,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "ping_note", description: "Ping stdio", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "STDIO_MCP_OK:" + (msg.params?.arguments?.q || "") }] } }) + "\\n");
  }
});
`,
    "utf8"
  );

  const bus = new LightweightMcpBus({
    getButlerConfig: () => ({
      enabled: true,
      outputDir: outDir,
      allowedReadDirs: [],
      mcpServers: [
        {
          name: "localhttp",
          transport: "http",
          url: `http://127.0.0.1:${addr.port}/mcp`,
          allowedTools: ["lookup_weather"],
        },
        {
          name: "localstdio",
          transport: "stdio",
          command: process.execPath,
          args: [stdioScript],
          allowedTools: ["ping_note"],
        },
      ],
    }),
    projectRoot: tmpDir,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const ctx = { attachments: [], outputDir: outDir, allowedReadDirs: [] };
    const tools = await bus.listTools(ctx);
    const names = tools.map((t) => t.function.name);

    assert.equal(names.includes("parse_document"), true);
    assert.equal(names.includes("write_output_file"), true);
    assert.equal(names.includes("mcp_localhttp__lookup_weather"), true);
    assert.equal(names.includes("mcp_localhttp__dangerous_exec"), false);
    assert.equal(names.includes("mcp_localstdio__ping_note"), true);

    const httpRes = await bus.callTool(
      "mcp_localhttp__lookup_weather",
      { city: "Shanghai" },
      ctx
    );
    assert.equal(httpRes.ok, true);
    assert.equal(httpRes.content, "HTTP_MCP_OK:lookup_weather:Shanghai");

    const stdioRes = await bus.callTool(
      "mcp_localstdio__ping_note",
      { q: "hello" },
      ctx
    );
    assert.equal(stdioRes.ok, true);
    assert.equal(stdioRes.content, "STDIO_MCP_OK:hello");

    const blockedRes = await bus.callTool("mcp_localhttp__dangerous_exec", {}, ctx);
    assert.equal(blockedRes.ok, false);
  } finally {
    bus.close();
    await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChatEngine parses XML <tool_call> fallback in content without leaking XML to Feishu/WebChat and executes mcp-bus", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xc-xml-toolcall-"));
  const outDir = path.join(tmpDir, "butler-out");
  const sampleTxt = path.join(tmpDir, "notes.txt");
  fs.writeFileSync(sampleTxt, "项目里程碑：周五上线测试版。", "utf8");

  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: outDir,
      mcpServers: [],
    },
  });

  /** @type {Array<{ role: string, messages: any[] }>} */
  const llmCalls = [];

  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async (role, messages, opts) => {
      llmCalls.push({ role, messages: structuredClone(messages) });

      if (role === "chat") {
        // Follow-up round after tool results
        const toolResults = messages.filter((m) => m.role === "tool");
        if (toolResults.length > 0) {
          return {
            content: "查到啦，笔记里写着周五要上线测试版。",
            usage: { prompt_tokens: 240 },
          };
        }

        // Simulate model outputting XML <tool_call> in content with empty structured tool_calls
        const lastUser = [...messages].reverse().find((m) => m.role === "user");
        const userText = String(lastUser?.content || "");
        if (userText.includes("多标签")) {
          return {
            content: [
              "<think>需要同时调两次</think>",
              '<tool_call name="ask_butler">\n  {"action": "read_file", "attachmentId": "att_notes_1"}\n</tool_call>',
              '\n\n<tool_call name="ask_butler">\n  {"task": "再确认一次要点"}\n</tool_call>\n',
            ].join(""),
            usage: { prompt_tokens: 180 },
          };
        }

        return {
          content: '<tool_call name="ask_butler">{"action": "read_file", "attachmentId": "att_notes_1"}</tool_call>',
          usage: { prompt_tokens: 160 },
        };
      }

      // Worker inside ButlerRunner also emits XML <tool_call> in content to exercise mcp-bus fallback
      const hasParsed = messages.some(
        (m) => m.role === "tool" && m.name === "parse_document"
      );
      if (!hasParsed && Array.isArray(opts?.tools) && opts.tools.length > 0) {
        return {
          content: '<tool_call name="parse_document">{"attachmentId": "att_notes_1"}</tool_call>',
          usage: { prompt_tokens: 100 },
        };
      }

      return {
        content: "文档记录：周五上线测试版。",
        usage: { prompt_tokens: 140 },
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
      ...makeStaticConfig(),
      channels: {
        feishu: {
          enabled: true,
          appId: "app",
          appSecret: "sec",
          connectionMode: "websocket",
          eventDedupTtlHours: 24,
        },
        webchat: { enabled: false, host: "127.0.0.1", port: 0, tokenFile: "" },
      },
    },
    getRuntimeConfig: () => runtimeCfg,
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
      { logger: { info() {}, warn() {}, error() {} } }
    ),
    llmRouter,
    butlerRunner,
    mcpBus,
    projectRoot: tmpDir,
  });

  try {
    /** @type {Array<{ chatId: string, action: import('../src/types.mjs').OutboundAction }>} */
    const sentToFeishu = [];
    /** @type {string[]} */
    const streamedChunks = [];
    const feishu = new FeishuChannel({
      appId: "app",
      appSecret: "sec",
      mappedUserId: "user1",
    });

    await feishu.start(async (ev) => {
      await engine.handleInbound(
        {
          ...ev,
          attachments: [
            {
              kind: "file",
              localPath: sampleTxt,
              attachmentId: "att_notes_1",
              fileName: "notes.txt",
              mimeType: "text/plain",
            },
          ],
        },
        {
          onCleanChunk: (chunk) => streamedChunks.push(chunk),
          send: async (chatId, action) => {
            sentToFeishu.push({ chatId, action });
          },
        }
      );
    });

    // 1. Single <tool_call name="ask_butler"> in content
    await feishu.handleRawEvent({
      header: { event_id: "ev_xml_single" },
      event: {
        message: {
          message_id: "m_xml_1",
          chat_id: "oc_chat_1",
          message_type: "text",
          content: JSON.stringify({ text: "帮我读下笔记里写了啥" }),
          create_time: String(Date.now()),
        },
      },
    });

    assert.equal(sentToFeishu.length, 1);
    assert.equal(sentToFeishu[0].action.type, "text");
    assert.equal(sentToFeishu[0].action.text, "查到啦，笔记里写着周五要上线测试版。");
    assert.equal(streamedChunks.join(""), "查到啦，笔记里写着周五要上线测试版。");
    assert.equal(streamedChunks.join("").includes("<tool_call"), false);

    // 2. Multiple <tool_call name="ask_butler"> tags with whitespace/newlines
    streamedChunks.length = 0;
    const rMulti = await engine.handleInbound(
      {
        eventId: "ev_xml_multi",
        channel: "webchat",
        channelChatId: "wc:1",
        userId: "user1",
        text: "多标签测试一下",
        attachments: [
          {
            kind: "file",
            localPath: sampleTxt,
            attachmentId: "att_notes_1",
            fileName: "notes.txt",
            mimeType: "text/plain",
          },
        ],
        timestamp: Date.now() + 1000,
      },
      {
        onCleanChunk: (c) => streamedChunks.push(c),
      }
    );
    assert.equal(rMulti.status, "handled");
    assert.equal(rMulti.action?.text, "查到啦，笔记里写着周五要上线测试版。");
    assert.equal(streamedChunks.join("").includes("<tool_call"), false);
    const lastChatCall = llmCalls[llmCalls.length - 1];
    assert.equal(lastChatCall.role, "chat");
    assert.equal(lastChatCall.messages.filter((m) => m.role === "tool").length, 2);

    // Verify SQLite history contains ZERO <tool_call> XML
    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const allDbText = store
      .getSessionMessages(session.session_id)
      .map((m) => m.content)
      .join("\n");
    assert.equal(allDbText.includes("<tool_call"), false);
    assert.equal(allDbText.includes("</tool_call>"), false);
    assert.equal(allDbText.includes("ask_butler"), false);
  } finally {
    mcpBus.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ChatEngine strips malformed or unclosed <tool_call> tags and degrades safely without leaking XML", async () => {
  const store = new SessionStore(":memory:");
  const runtimeCfg = makeRuntimeConfig({
    butler: {
      enabled: true,
      maxSummaryChars: 200,
      maxSteps: 4,
      timeoutMs: 10000,
      allowedReadDirs: [],
      outputDir: path.join(BUTLER_TEST_TMP_DATA, "butler-out"),
      mcpServers: [],
    },
  });

  let replyMode = "malformed_json";
  const llmRouter = new LlmRouter(() => runtimeCfg, {
    mockResponder: async () => {
      if (replyMode === "malformed_json") {
        return {
          content: '<tool_call name="ask_butler">{"action": "read_file", bad json}</tool_call>',
          usage: { prompt_tokens: 120 },
        };
      }
      if (replyMode === "unclosed_tag") {
        return {
          content: '我帮你看一眼\n<tool_call name="ask_butler">{"action": "read_file"',
          usage: { prompt_tokens: 130 },
        };
      }
      return {
        content: "普通回复",
        usage: { prompt_tokens: 100 },
      };
    },
  });

  let butlerCalled = 0;
  const fakeButler = /** @type {any} */ ({
    async run() {
      butlerCalled += 1;
      return { ok: true, summary: "ok", outputFiles: [] };
    },
  });

  const engine = new ChatEngine({
    staticConfig: makeStaticConfig(),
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
    butlerRunner: fakeButler,
  });

  try {
    /** @type {string[]} */
    const chunks1 = [];
    /** @type {import('../src/types.mjs').OutboundAction[]} */
    const sent1 = [];
    const r1 = await engine.handleInbound(
      {
        eventId: "ev_bad_json_toolcall",
        channel: "feishu",
        channelChatId: "chat_1",
        userId: "user1",
        text: "帮我读文件",
        timestamp: Date.now(),
      },
      {
        onCleanChunk: (c) => chunks1.push(c),
        send: async (_chatId, action) => {
          sent1.push(action);
        },
      }
    );

    assert.equal(r1.status, "system_notice");
    assert.equal(butlerCalled, 0);
    assert.equal(sent1.length, 1);
    assert.equal(sent1[0].type, "system");
    assert.ok(sent1[0].text && sent1[0].text.length > 0);
    assert.equal(sent1[0].text.includes("<tool_call"), false);
    assert.equal(sent1[0].text.includes("</tool_call>"), false);
    assert.equal(chunks1.join("").includes("<tool_call"), false);

    replyMode = "unclosed_tag";
    /** @type {string[]} */
    const chunks2 = [];
    /** @type {import('../src/types.mjs').OutboundAction[]} */
    const sent2 = [];
    const r2 = await engine.handleInbound(
      {
        eventId: "ev_unclosed_toolcall",
        channel: "webchat",
        channelChatId: "wc:1",
        userId: "user1",
        text: "再试一次",
        timestamp: Date.now() + 1000,
      },
      {
        onCleanChunk: (c) => chunks2.push(c),
        send: async (_chatId, action) => {
          sent2.push(action);
        },
      }
    );

    assert.equal(r2.status, "handled");
    assert.equal(butlerCalled, 0);
    assert.equal(sent2.length, 1);
    assert.equal(sent2[0].type, "text");
    assert.ok(sent2[0].text?.startsWith("我帮你看一眼"));
    assert.equal(sent2[0].text?.includes("<tool_call"), false);
    assert.equal(sent2[0].text?.includes("read_file"), false);
    assert.equal(chunks2.join("").includes("<tool_call"), false);

    const session = store.getCurrentSession("user1");
    assert.ok(session);
    const saved = store
      .getSessionMessages(session.session_id)
      .map((m) => m.content)
      .join("\n");
    assert.equal(saved.includes("<tool_call"), false);
    assert.equal(saved.includes("</tool_call>"), false);
  } finally {
    store.close();
  }
});
