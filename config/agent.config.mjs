// @ts-check

/** @type {import('../src/types.mjs').StaticConfig} */
export default {
  agentId: "assistant",
  userId: "user",

  storage: {
    dbPath: process.env.AGENT_DB_PATH || "./data/agent.sqlite",
    runtimeConfigPath: process.env.RUNTIME_CONFIG_PATH || "./config/runtime.json",
    audioDir: process.env.AGENT_AUDIO_DIR || "./data/audio",
  },

  // 双层人设拆分：核心底色与宿主行为手册分离
  persona: {
    coreMdPath: process.env.PERSONA_CORE_PATH || "./config/persona-core.md",
    fallbackCoreMdPath: "./config/persona-core.sample.md",
    hostManualPath: "./config/host-manual.md",
    fewShotPath: "./config/few-shots.json",
  },

  // 通道配置（飞书 + WebChat）
  channels: {
    feishu: {
      enabled: process.env.FEISHU_ENABLED === "true",
      appId: process.env.FEISHU_APP_ID || "",
      appSecret: process.env.FEISHU_APP_SECRET || "",
      verificationToken: process.env.FEISHU_VERIFICATION_TOKEN || "",
      encryptKey: process.env.FEISHU_ENCRYPT_KEY || "",
      connectionMode: /** @type {'websocket'|'webhook'} */ (
        process.env.FEISHU_CONNECTION_MODE === "webhook" ? "webhook" : "websocket"
      ),
      webhookHost: process.env.FEISHU_WEBHOOK_HOST || "127.0.0.1",
      webhookPort: Number(process.env.FEISHU_WEBHOOK_PORT || 18092),
      defaultChatId: process.env.FEISHU_DEFAULT_CHAT_ID || "",
      eventDedupTtlHours: 24,
    },
    webchat: {
      enabled: process.env.WEBCHAT_ENABLED !== "false",
      host: process.env.WEBCHAT_HOST || "127.0.0.1",
      port: Number(process.env.WEBCHAT_PORT || 18090),
      tokenFile: process.env.WEBCHAT_TOKEN_FILE || "./data/webchat.token",
      deviceTokensFile: process.env.WEBCHAT_DEVICES_FILE || "./data/webchat-devices.json",
    },
  },

  // 记忆核只读对接：默认内嵌 xiangchu-mem 本地 SQLite，也支持可选外部 Unix Socket daemon
  ecosystem: {
    memory: {
      mode: "read_only",
      backend: /** @type {'embedded'|'socket'|'disabled'} */ (
        process.env.XIANGCHU_MEM_BACKEND === "socket"
          ? "socket"
          : process.env.XIANGCHU_MEM_BACKEND === "disabled"
            ? "disabled"
            : "embedded"
      ),
      dbPath: process.env.XIANGCHU_MEM_DB_PATH || "./data/memory.sqlite",
      protocol: /** @type {'ndjson'|'http'} */ (
        process.env.XIANGCHU_MEM_PROTOCOL === "http" ? "http" : "ndjson"
      ),
      clientId: process.env.XIANGCHU_MEM_CLIENT_ID || "xiangchu-agent",
      socketPath: process.env.XIANGCHU_MEM_SOCKET || "",
      tokenFile: process.env.XIANGCHU_MEM_TOKEN_FILE || "",
      owner: "owner-1",
      namespace: "personal",
      persona: "xiangchu-mem",
      timeoutMs: 2500,
      budgetTokens: 2800,
      limit: 2,
      minRecallScore: 0.45,
    },
  },
};
