// @ts-check

import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  loadDotEnv,
  loadStaticConfig,
  createRuntimeConfigManager,
  resolveConfigPath,
} from "./core/config-loader.mjs";
import { SessionStore } from "./core/session-store.mjs";
import { createMemoryClient } from "./core/memory-client.mjs";
import { sanitizeLogText } from "./core/log-sanitizer.mjs";
import { RolloverCoordinator } from "./core/rollover.mjs";
import { loadStaticPrefix } from "./core/prompt-slot.mjs";
import { LlmRouter } from "./llm/router.mjs";
import { BackgroundExtractor } from "./worker/extractor.mjs";
import {
  WakeLoopWorker,
  startWakeLoopScheduler,
  deliverProactiveToChannels,
} from "./worker/wake-loop.mjs";
import { MaterialStashWorker } from "./worker/material-stash.mjs";
import { FishAudioTtsPipeline } from "./audio/tts-pipeline.mjs";
import { SenseVoiceSttPipeline } from "./audio/stt-pipeline.mjs";
import { LightweightMcpBus } from "./butler/mcp-bus.mjs";
import { ButlerRunner } from "./butler/butler-runner.mjs";
import { CdpBrowserClient } from "./butler/cdp-browser.mjs";
import { NcmPlaylistClient } from "./butler/ncm-client.mjs";
import { BookLibrary } from "./core/book-library.mjs";
import { PrivateWorkspace } from "./core/private-workspace.mjs";
import {
  ensureStickerLibrary,
  resolveStickersDirFromConfig,
} from "./core/sticker-store.mjs";
import { ChatEngine } from "./core/chat-engine.mjs";
import {
  InMemoryLogBuffer,
  PromptSnapshotStore,
  SelfInspector,
  createCapturingLogger,
} from "./core/self-inspector.mjs";
import { assertChannelAdapter } from "./channels/interface.mjs";
import { WebChatChannel } from "./channels/webchat.mjs";
import { FeishuChannel } from "./channels/feishu.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

async function main() {
  loadDotEnv(path.join(PROJECT_ROOT, ".env"));

  const staticConfigPath = path.join(PROJECT_ROOT, "config", "agent.config.mjs");
  const staticConfig = await loadStaticConfig(staticConfigPath);

  const logBuffer = new InMemoryLogBuffer();
  const snapshotStore = new PromptSnapshotStore();
  const appLogger = createCapturingLogger(console, logBuffer);

  const runtimePath = resolveConfigPath(
    PROJECT_ROOT,
    staticConfig.storage.runtimeConfigPath
  );
  const runtimeManager = createRuntimeConfigManager(runtimePath, {
    strict: false,
    allowFallback: true,
    logger: appLogger,
  });
  runtimeManager.watch(
    () => appLogger.info("[config] runtime.json hot-reloaded."),
    (err) =>
      appLogger.error(
        `[config] runtime.json reload failed: ${err instanceof Error ? err.message : String(err)}`
      )
  );

  const dbPath = resolveConfigPath(PROJECT_ROOT, staticConfig.storage.dbPath);
  const audioDir = resolveConfigPath(
    PROJECT_ROOT,
    staticConfig.storage.audioDir || "./data/audio"
  );
  const store = new SessionStore(dbPath);

  const { staticMessages, coreSourcePath, coreMd } = loadStaticPrefix(
    {
      coreMdPath: resolveConfigPath(PROJECT_ROOT, staticConfig.persona.coreMdPath),
      fallbackCoreMdPath: staticConfig.persona.fallbackCoreMdPath
        ? resolveConfigPath(PROJECT_ROOT, staticConfig.persona.fallbackCoreMdPath)
        : undefined,
      hostManualPath: resolveConfigPath(
        PROJECT_ROOT,
        staticConfig.persona.hostManualPath
      ),
      fewShotPath: resolveConfigPath(PROJECT_ROOT, staticConfig.persona.fewShotPath),
    },
    { logger: appLogger }
  );
  console.info(
    `[persona] Static prefix locked (${staticMessages.length} msgs, core: ${coreSourcePath})`
  );

  const initialRuntimeForInit = runtimeManager.get();
  const memoryClient = createMemoryClient(
    {
      ...staticConfig.ecosystem.memory,
      ...(initialRuntimeForInit.memory || {}),
      mode: "read_only",
    },
    { logger: appLogger, projectRoot: PROJECT_ROOT }
  );
  const llmRouter = new LlmRouter(() => runtimeManager.get());
  const extractor = new BackgroundExtractor(
    store,
    llmRouter,
    () => runtimeManager.get(),
    { logger: appLogger }
  );

  const rollover = new RolloverCoordinator(store, {
    onExtractBeforeSeal: async (_session, tailMessages, reason) => {
      appLogger.info(
        `[rollover] Running isolated extractor before seal (reason=${reason}, tailMsgs=${tailMessages.length})`
      );
      const extractStats = await extractor.extractFromMessages(tailMessages);
      appLogger.info(
        `[rollover] Extractor before seal finished (reason=${reason}, ok=${extractStats.ok}, addedOpenLoops=${extractStats.addedOpenLoops}, closedOpenLoops=${extractStats.closedOpenLoops}, addedVerbalHabits=${extractStats.addedVerbalHabits}, verbalHabitSkipReason=${extractStats.verbalHabitSkipReason || "none"}, addedMemoryCandidates=${extractStats.addedMemoryCandidates})`
      );
    },
  });

  const ttsPipeline = new FishAudioTtsPipeline({
    getAudioConfig: () => runtimeManager.get().audio,
    audioDir,
  });

  const sttPipeline = new SenseVoiceSttPipeline({
    getAudioConfig: () => runtimeManager.get().audio,
  });

  // 确保白名单表情包目录与 stickers.json 清单在启动时存在
  const getStickerWhitelistDir = () => {
    return ensureStickerLibrary(
      resolveStickersDirFromConfig(runtimeManager.get(), PROJECT_ROOT)
    );
  };
  getStickerWhitelistDir();

  // 原生书库（SHA-256 去重 + 一次拆章拆段缓存 + 只读挂载 externalDir）
  const bookLibrary = new BookLibrary({
    store,
    getBooksConfig: () => runtimeManager.get().books,
    getTimeZone: () => runtimeManager.get().wakeLoop?.timezone,
    projectRoot: PROJECT_ROOT,
  });
  bookLibrary.scanExternalDir();

  // 私有三件套（本子/剪贴本/日记）：仅限后台 Worker 与 butler 访问，与 stickers 物理隔离，严禁进主聊自动注入，也严禁外发或上传至任何外部连接平台/通道
  const privateWorkspace = new PrivateWorkspace({
    getConfig: () => runtimeManager.get().privateWorkspace,
    getStickersDir: getStickerWhitelistDir,
    projectRoot: PROJECT_ROOT,
  });
  if (privateWorkspace.getProtectedDirs().length > 0) {
    const isoCheck = privateWorkspace.ensureStructure();
    if (!isoCheck.ok) {
      console.warn(`[private-workspace] ${isoCheck.error}`);
    }
  }

  // 每周后台「攒料盒」（原始碎片与关键词，严禁代写文章或周报）
  const materialStashWorker = new MaterialStashWorker({
    store,
    llmRouter,
    privateWorkspace,
  });

  // 默认只读原生 CDP 浏览器客户端（隔离在 butler 与遥测探活内，主聊零膨胀）
  const cdpBrowser = new CdpBrowserClient({
    getBrowserConfig: () => runtimeManager.get().browser,
    screenshotDir: () => path.join(path.dirname(dbPath), "cdp-screenshots"),
  });

  // 网易云无头歌单受限客户端（默认关闭，按 runtime.json ncm.enabled 启用，锁死单歌单只增不删）
  const ncmClient = new NcmPlaylistClient({
    getNcmConfig: () => runtimeManager.get().ncm,
    projectRoot: PROJECT_ROOT,
    logger: appLogger,
  });

  const mcpBus = new LightweightMcpBus({
    getButlerConfig: () => runtimeManager.get().butler,
    getImageGenConfig: () => runtimeManager.get().models?.imageGen,
    getStickersDir: getStickerWhitelistDir,
    bookLibrary,
    memoryClient,
    store,
    privateWorkspace,
    cdpBrowser,
    ncmClient,
    projectRoot: PROJECT_ROOT,
    logger: appLogger,
  });

  const butlerRunner = new ButlerRunner({
    llmRouter,
    mcpBus,
    getRuntimeConfig: () => runtimeManager.get(),
    logger: appLogger,
  });

  /** @type {WebChatChannel | null} */
  let webchatChannel = null;
  /** @type {FeishuChannel | null} */
  let feishuChannel = null;

  const initialRuntime = runtimeManager.get();
  const defaultPrimaryChannel =
    String(
      initialRuntime.session?.primaryChannel ||
        initialRuntime.wakeLoop?.primaryChannel ||
        (staticConfig.channels.feishu.enabled && !staticConfig.channels.webchat.enabled
          ? "feishu"
          : "webchat")
    ).trim() || "webchat";

  const wakeLoop = new WakeLoopWorker({
    store,
    llmRouter,
    getRuntimeConfig: () => runtimeManager.get(),
    userId: staticConfig.userId,
    primaryChannel: defaultPrimaryChannel,
    personaCoreText: coreMd,
    staticPrefixMessages: staticMessages,
    bookLibrary,
    memoryClient,
    privateWorkspace,
    cdpBrowser,
    ncmClient,
    mcpBus,
    snapshotStore,
    logger: appLogger,
    onProactiveSpeak: async (action) =>
      deliverProactiveToChannels({
        action,
        webchatChannel,
        feishuChannel,
        webchatEnabled: Boolean(staticConfig.channels.webchat.enabled),
        feishuEnabled: Boolean(staticConfig.channels.feishu.enabled),
        logger: appLogger,
      }),
  });

  const getFeishuStatus = () =>
    feishuChannel
      ? feishuChannel.getConnectionStatus()
      : {
          enabled: Boolean(staticConfig.channels.feishu.enabled),
          mode: staticConfig.channels.feishu.connectionMode,
          connected: false,
          reason: staticConfig.channels.feishu.enabled
            ? "飞书长连接初始化中"
            : "飞书通道未启用",
        };

  const selfInspector = new SelfInspector({
    projectRoot: PROJECT_ROOT,
    staticConfig,
    getRuntimeConfig: () => runtimeManager.get(),
    store,
    wakeLoop,
    memoryClient,
    bookLibrary,
    cdpBrowser,
    getFeishuStatus,
    logBuffer,
    snapshotStore,
  });

  const chatEngine = new ChatEngine({
    staticConfig,
    getRuntimeConfig: () => runtimeManager.get(),
    staticPrefixMessages: staticMessages,
    store,
    rollover,
    memoryClient,
    llmRouter,
    sttPipeline,
    ttsPipeline,
    wakeLoop,
    selfInspector,
    snapshotStore,
    butlerRunner,
    mcpBus,
    bookLibrary,
    cdpBrowser,
    materialStashWorker,
    projectRoot: PROJECT_ROOT,
    logger: appLogger,
  });
  selfInspector.attachRuntime({ chatEngine, wakeLoop, getFeishuStatus });

  /** @type {import('./types.mjs').ChannelAdapter[]} */
  const activeChannels = [];

  if (staticConfig.channels.webchat.enabled) {
    const tokenFile = resolveConfigPath(
      PROJECT_ROOT,
      staticConfig.channels.webchat.tokenFile
    );
    const deviceTokensFile = resolveConfigPath(
      PROJECT_ROOT,
      staticConfig.channels.webchat.deviceTokensFile || "./data/webchat-devices.json"
    );
    const webchat = assertChannelAdapter(
      new WebChatChannel({
        host: staticConfig.channels.webchat.host,
        port: staticConfig.channels.webchat.port,
        tokenFile,
        deviceTokensFile,
        audioDir,
        inboxDir: () => mcpBus.getInboxDir(),
        butlerOutputDir: () => mcpBus.getOutputDir(),
        generatedImagesDir: () => mcpBus.getGeneratedImagesDir(),
        workspaceIoDir: () => mcpBus.getWorkspaceIoDir(),
        stickerWhitelistDir: getStickerWhitelistDir,
        envFilePath: path.join(PROJECT_ROOT, ".env"),
        runtimeConfigPath: runtimePath,
        agentId: staticConfig.agentId,
        userId: staticConfig.userId,
        store,
        chatEngine,
        memoryClient,
        sttPipeline,
        ttsPipeline,
        bookLibrary,
        wakeLoop,
        cdpBrowser,
        getFeishuStatus: () =>
          feishuChannel
            ? feishuChannel.getConnectionStatus()
            : {
                enabled: Boolean(staticConfig.channels.feishu.enabled),
                mode: staticConfig.channels.feishu.connectionMode,
                connected: false,
                reason: staticConfig.channels.feishu.enabled
                  ? "飞书长连接初始化中"
                  : "飞书通道未启用",
              },
        runtimeConfigManager: runtimeManager,
        projectRoot: PROJECT_ROOT,
      })
    );
    await webchat.start(async () => {});
    webchatChannel = webchat;
    activeChannels.push(webchat);
    console.info(
      `[webchat] Listening at ${webchat.getBaseUrl()} (Bearer token file: ${tokenFile})`
    );
  }

  if (staticConfig.channels.feishu.enabled) {
    const feishu = assertChannelAdapter(
      new FeishuChannel({
        appId: staticConfig.channels.feishu.appId,
        appSecret: staticConfig.channels.feishu.appSecret,
        verificationToken: staticConfig.channels.feishu.verificationToken,
        encryptKey: staticConfig.channels.feishu.encryptKey,
        connectionMode: staticConfig.channels.feishu.connectionMode,
        webhookHost: staticConfig.channels.feishu.webhookHost,
        webhookPort: staticConfig.channels.feishu.webhookPort,
        defaultChatId: String(
          runtimeManager.get()?.feishu?.defaultChatId ||
            staticConfig.channels.feishu.defaultChatId ||
            process.env.FEISHU_DEFAULT_CHAT_ID ||
            ""
        ).trim(),
        getDefaultChatId: () =>
          String(
            runtimeManager.get()?.feishu?.defaultChatId ||
              staticConfig.channels.feishu.defaultChatId ||
              process.env.FEISHU_DEFAULT_CHAT_ID ||
              ""
          ).trim(),
        stateFilePath: path.join(path.dirname(dbPath), "feishu-state.json"),
        uploadDir: path.join(path.dirname(dbPath), "uploads"),
        inboxDir: () => mcpBus.getInboxDir(),
        butlerOutputDir: () => mcpBus.getOutputDir(),
        generatedImagesDir: () => mcpBus.getGeneratedImagesDir(),
        workspaceIoDir: () => mcpBus.getWorkspaceIoDir(),
        stickerWhitelistDir: getStickerWhitelistDir,
        privateWorkspaceDir: () => privateWorkspace.getProtectedDirs(),
        sttPipeline,
        bookLibrary,
        store,
        mappedUserId: staticConfig.userId,
        onInboundError: (errInfo) => {
          wakeLoop.recordError({
            scope: errInfo.scope,
            code: errInfo.code,
            message: errInfo.message,
            durationMs: errInfo.durationMs,
          });
        },
      })
    );
    await feishu.start(async (ev) => {
      await chatEngine.handleInbound(ev, {
        send: (chatId, action) => feishu.send(chatId, action),
      });
    });
    feishuChannel = feishu;
    activeChannels.push(feishu);
  }

  // 断电/重启自动捞回中断前仍处于 processing 状态的未完成事件并重新入队处理
  chatEngine
    .recoverPendingEvents({
      resolveCallbacks: (ev) => {
        if (ev.channel === "feishu" && feishuChannel) {
          return {
            send: (chatId, action) =>
              /** @type {FeishuChannel} */ (feishuChannel).send(chatId, action),
          };
        }
        if (ev.channel === "webchat" && webchatChannel) {
          return {
            send: async (_chatId, action) => {
              // ChatEngine.handleInbound 已先落库，此处仅广播 SSE 严禁重复 appendMessage
              await /** @type {WebChatChannel} */ (webchatChannel).broadcastProactive(action, {
                persist: false,
              });
            },
          };
        }
        return {};
      },
    })
    .then((res) => {
      if (res.totalFound > 0) {
        console.info(
          `[recovery] Processed interrupted events: found=${res.totalFound}, recovered=${res.recovered}, skipped=${res.skipped}, failed=${res.failed}`
        );
      }
    })
    .catch((err) => {
      console.warn(
        `[recovery] startup recovery error: ${err instanceof Error ? err.message : String(err)}`
      );
    });

  // 每分钟执行一次轻量空闲检查（仅在满足 70K+20m 时标 pending_seal 并清理 24h 旧事件、过期音频，绝不空转建窗）
  const maintenanceTimer = setInterval(() => {
    chatEngine.runMaintenanceTick().catch((err) => {
      console.warn(
        `[maintenance] tick error: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }, 60_000);
  maintenanceTimer.unref();

  // 当 runtime.json 中 wakeLoop.enabled === true 时，启动后台自唤醒轻量轮询调度器
  const wakeLoopScheduler = startWakeLoopScheduler({
    wakeLoop,
    getRuntimeConfig: () => runtimeManager.get(),
  });
  if (wakeLoopScheduler.timer) {
    console.info("[wake-loop] Background proactive scheduler started.");
  }

  let shuttingDown = false;
  /**
   * @param {string} signal
   * @param {number} [exitCode]
   */
  async function shutdown(signal, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[host] Received ${signal}, waiting for active turns to drain...`);
    clearInterval(maintenanceTimer);
    wakeLoopScheduler.stop();
    const drainTimeoutMs = exitCode === 0 ? 15_000 : 3_000;
    const idleRes = await chatEngine.waitForIdle(drainTimeoutMs);
    if (!idleRes.idle) {
      console.warn(
        `[host] Graceful drain timeout after ${idleRes.waitedMs}ms (${idleRes.activeTurns} turn(s) still active)`
      );
    }
    try {
      mcpBus.close();
    } catch {
      // ignore
    }
    try {
      runtimeManager.close();
    } catch {
      // ignore
    }
    for (const ch of activeChannels) {
      await ch.stop().catch(() => {});
    }
    try {
      memoryClient.close?.();
    } catch {
      // ignore
    }
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(exitCode);
  }

  activeShutdown = shutdown;

  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
}

/** @type {((signal: string, exitCode?: number) => Promise<void>) | null} */
let activeShutdown = null;
let fatalExitTriggered = false;

// 全局异步/未捕获异常兜底：
// - unhandledRejection：输出结构化错误日志，防止单次外部通道或模型瞬时异常静默打崩整进程
// - uncaughtException：写完结构化 fatal 日志后触发优雅停机并 process.exit(1)，交由 systemd cleanly 拉起新进程，避免半损坏进程带病运行
process.on("unhandledRejection", (reason) => {
  const errObj = reason instanceof Error ? reason : new Error(String(reason));
  console.error(
    JSON.stringify({
      level: "error",
      event: "unhandledRejection",
      ts: new Date().toISOString(),
      message: sanitizeLogText(errObj.message, 500),
      stack: sanitizeLogText(errObj.stack || "", 2000),
    })
  );
});

process.on("uncaughtException", (err, origin) => {
  const errObj = err instanceof Error ? err : new Error(String(err));
  console.error(
    JSON.stringify({
      level: "fatal",
      event: "uncaughtException",
      origin: String(origin || "uncaughtException"),
      ts: new Date().toISOString(),
      message: sanitizeLogText(errObj.message, 500),
      stack: sanitizeLogText(errObj.stack || "", 2000),
    })
  );
  if (fatalExitTriggered) {
    process.exit(1);
    return;
  }
  fatalExitTriggered = true;
  if (activeShutdown) {
    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, 5_000);
    forceTimer.unref();
    void activeShutdown("uncaughtException", 1).catch(() => {
      process.exit(1);
    });
  } else {
    process.exit(1);
  }
});

main().catch((err) => {
  const errObj = err instanceof Error ? err : new Error(String(err));
  console.error(
    `[host] Fatal startup error: ${sanitizeLogText(errObj.message, 500)}`
  );
  process.exit(1);
});
