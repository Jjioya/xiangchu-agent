// @ts-check

import fs from "node:fs";
import path from "node:path";
import {
  assemblePromptMessages,
  buildLateNightAmbientHint,
  formatCurrentDateTimeAnchor,
  formatMemoryOverviewHint,
  formatSelfPulseHint,
  UNKNOWN_STICKER_FENCE,
} from "./prompt-slot.mjs";
import { formatDepth2ClockLine } from "./clock.mjs";
import { DEFAULT_UNSUPPORTED_AUDIO_FALLBACK } from "../audio/stt-pipeline.mjs";
import {
  DEFAULT_MEMORY_RECALL_LIMIT,
  extractMemoryListResult,
} from "./memory-client.mjs";
import { LorebookMatcher } from "./lorebook.mjs";
import { formatStructuredLog, sanitizeLogText } from "./log-sanitizer.mjs";
import { readImageFileAsDataUrl } from "./image-utils.mjs";
import {
  extractAndResolveStickerTag,
  resolveControlledOutputPath,
} from "./file-utils.mjs";
import {
  listStickers,
  resolveSticker,
  resolveStickersDirFromConfig,
} from "./sticker-store.mjs";
import {
  collectProtectedPrivatePaths,
  isPathInsidePrivateWorkspace,
} from "./private-workspace.mjs";
import {
  detectSleepSignal,
  computeSleepLockUntil,
  formatMemoryOldStoryCue,
  MY_WAKE_SCHEDULE_TOOL_DEFINITION,
} from "../worker/wake-loop.mjs";
import {
  createStreamGuard,
  parseXmlToolCalls,
  stripThinking,
  stripToolCalls,
} from "../llm/stream-guard.mjs";
import {
  ASK_BUTLER_TOOL_DEFINITION,
  normalizeButlerCallArgs,
  resolveActiveBookContext,
} from "../butler/butler-runner.mjs";
import { INSPECT_SELF_TOOL_DEFINITION } from "./self-inspector.mjs";
import {
  cleanupInboundImageRefs,
  listAvailableImageRefs,
  resolveGeneratedImagesDir,
  resolveImageGenLedgerPath,
  resolveInboundImageRefsDir,
  stageInboundImageRef,
  updateImageGenLedgerOutbound,
  verifyGeneratedImagePath,
} from "../butler/image-gen.mjs";
import {
  cleanupWorkspaceIo,
  getWorkspaceIoSummary,
  resolveWorkspaceIoDirs,
  verifyPackedArchivePath,
} from "../butler/archive-io.mjs";

/** 识别「光说不调」承诺动作（仅用于只读留证日志，严禁拦截或改写回复） */
const UNACTED_TOOL_PROMISE_RE =
  /(?:我现在(?:就)?(?:去)?(?:看|查|翻|读|听|搜|找)(?:一眼|一下|一条|一查|一翻)?|我这就(?:去)?(?:看|查|翻|读|听|搜|找)(?:一眼|一下|一条)?|我(?:马上|先|顺手)(?:去|再)?(?:看一眼|读一眼|查一下|翻一下|听一条|再听一条)|(?:^|[，。；！？、\s])(?:我去|这就去)(?:翻|查|看|读|听)(?:一下|一眼|一条)?|(?:再)?读一眼|再听一条)/;

/**
 * 检测本轮正文是否包含「我现在去看 / 读一眼 / 再听一条」等即时承诺动作（只读留证，不拦截）
 * @param {string} text
 * @returns {{ matched: boolean, phrase: string }}
 */
export function detectUnactedToolPromise(text) {
  const clean = String(text || "").trim();
  if (!clean) return { matched: false, phrase: "" };
  const m = clean.match(UNACTED_TOOL_PROMISE_RE);
  if (!m) return { matched: false, phrase: "" };
  const rawPhrase = String(m[0] || "").replace(/^[，。；！？、\s]+/, "").trim();
  return { matched: true, phrase: sanitizeLogText(rawPhrase, 24) };
}

/**
 * 将主聊自动召回的长期记忆条目格式化为带「旧事日期头」的文本列表（与 wake-loop.mjs 的
 * formatMemoryOldStoryCue 保持严格一致，绝不编造精确发生日，保留推断标注与完整正文）。
 *
 * @param {{ records?: Array<Record<string, any>>, items?: string[] } | null | undefined} memStatus
 * @returns {string[]}
 */
export function formatAutoRecallItems(memStatus) {
  if (Array.isArray(memStatus?.records) && memStatus.records.length > 0) {
    return /** @type {string[]} */ (
      memStatus.records
        .map((r) => formatMemoryOldStoryCue(r, Infinity))
        .filter(Boolean)
    );
  }
  return Array.isArray(memStatus?.items) ? memStatus.items : [];
}

/**
 * 统一读取附件类型（同时兼容 type 与 kind 字段，明确区分 "image" 与 "sticker"）
 * @param {import('../types.mjs').MediaAttachment | null | undefined} att
 * @returns {'image'|'sticker'|'audio'|'file'|''}
 */
export function getAttachmentType(att) {
  if (!att) return "";
  const raw = att.type || att.kind || "";
  if (raw === "image" || raw === "sticker" || raw === "audio" || raw === "file") {
    return raw;
  }
  return "";
}

/**
 * 补全已知本地库表情包的元数据（若仅传入 stickerId，尝试从白名单库补齐 stickerName / meaning）
 * @param {import('../types.mjs').InboundEvent} event
 * @param {string} stickersDir
 * @returns {import('../types.mjs').InboundEvent}
 */
function enrichKnownStickerAttachments(event, stickersDir) {
  if (!Array.isArray(event.attachments) || event.attachments.length === 0) {
    return event;
  }
  let changed = false;
  const nextAttachments = event.attachments.map((att) => {
    if (getAttachmentType(att) !== "sticker") return att;
    if (att.stickerName || att.meaning || !att.stickerId) return att;
    const found = resolveSticker(att.stickerId, stickersDir);
    if (!found) return att;
    changed = true;
    return {
      ...att,
      type: /** @type {'sticker'} */ ("sticker"),
      kind: /** @type {'sticker'} */ ("sticker"),
      stickerId: found.id,
      stickerName: found.name,
      meaning: found.meaning || undefined,
      fileName: att.fileName || found.fileName,
      mimeType: att.mimeType || found.mimeType,
      ephemeralImage: false,
    };
  });
  if (!changed) return event;
  return {
    ...event,
    attachments: nextAttachments,
  };
}

/**
 * 判断表情包附件是否属于“已知本地库表情包”（零多模态图片 Token 直达情绪）
 * @param {import('../types.mjs').MediaAttachment} att
 * @returns {boolean}
 */
function isKnownLibrarySticker(att) {
  return (
    getAttachmentType(att) === "sticker" &&
    Boolean(String(att.stickerName || "").trim() || String(att.meaning || "").trim())
  );
}

/**
 * 为当轮推理生成表情包语义提示/防“看图说话”围栏（仅当轮注入，绝不落库）
 * @param {import('../types.mjs').InboundEvent} event
 * @returns {string}
 */
export function buildInboundStickerHint(event) {
  if (!Array.isArray(event.attachments) || event.attachments.length === 0) {
    return "";
  }
  /** @type {string[]} */
  const hints = [];
  let hasUnknownSticker = false;

  for (const att of event.attachments) {
    if (getAttachmentType(att) !== "sticker") continue;
    if (isKnownLibrarySticker(att)) {
      const name = String(att.stickerName || "").trim();
      const meaning = String(att.meaning || "").trim();
      if (name && meaning) {
        hints.push(
          `[用户发来一个表情包：${name}（${meaning}），请直接顺着这个情绪自然接话，严禁描述画面细节]`
        );
      } else if (name) {
        hints.push(
          `[用户发来一个表情包：${name}，请直接顺着这个情绪自然接话，严禁描述画面细节]`
        );
      } else {
        hints.push(
          `[用户发来一个表情包（${meaning}），请直接顺着这个情绪自然接话，严禁描述画面细节]`
        );
      }
    } else {
      hasUnknownSticker = true;
    }
  }

  if (hasUnknownSticker) {
    hints.push(UNKNOWN_STICKER_FENCE);
  }

  return hints.join("\n").trim();
}

/**
 * 将入站语音的 acousticNote 格式化为可读语气提示（仅拼入当轮发给 LLM 的 user 消息，绝不落盘历史库）：
 * - 已带括号包装（如 "[对方语音语气：...]"、"（语音语气：...）"）原样保留；
 * - 裸标签（如 "平静"、"轻快"、"疲惫、叹气"）自动格式化为 "（语音语气：...）"。
 * @param {string | undefined | null} rawNote
 * @returns {string}
 */
export function formatAcousticNoteForPrompt(rawNote) {
  const trimmed = String(rawNote || "").trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("（") && trimmed.endsWith("）")) ||
    (trimmed.startsWith("(") && trimmed.endsWith(")"))
  ) {
    return trimmed;
  }
  return `（语音语气：${trimmed}）`;
}

/**
 * 将附件整理为轻量文本占位符，保证落盘历史干净且图片/表情包不污染后续多轮上下文
 * 严禁包含任何 base64 图片数据或系统围栏指令
 * @param {import('../types.mjs').InboundEvent} event
 * @returns {string}
 */
export function formatUserTurnText(event) {
  const parts = [];
  const baseText = String(event.text || "").trim();
  const attachments = Array.isArray(event.attachments) ? event.attachments : [];

  const imageAttachments = attachments.filter((att) => getAttachmentType(att) === "image");
  const stickerAttachments = attachments.filter((att) => getAttachmentType(att) === "sticker");
  const otherAttachments = attachments.filter((att) => {
    const t = getAttachmentType(att);
    return t !== "image" && t !== "sticker" && t !== "";
  });

  /** @type {string[]} */
  const prefixTokens = [];
  if (imageAttachments.length > 0) {
    if (baseText) {
      prefixTokens.push(
        imageAttachments.length === 1
          ? "[用户发了一张图片]"
          : `[用户发了 ${imageAttachments.length} 张图片]`
      );
    } else {
      prefixTokens.push(
        imageAttachments.length === 1
          ? "[图片]"
          : `[用户发了 ${imageAttachments.length} 张图片]`
      );
    }
  }

  for (const stk of stickerAttachments) {
    const stickerName = String(stk.stickerName || "").trim();
    prefixTokens.push(stickerName ? `[表情包：${stickerName}]` : "[表情包]");
  }

  if (prefixTokens.length > 0) {
    parts.push(
      baseText ? `${prefixTokens.join(" ")} ${baseText}` : prefixTokens.join(" ")
    );
  } else if (baseText) {
    parts.push(baseText);
  }

  for (const att of otherAttachments) {
    const attType = getAttachmentType(att);
    if (attType === "audio" && baseText) {
      // 已完成 STT 转写的入站语音仅保留音频附件元数据（如 durationSec），不再向文本正文追加冗余占位符
      continue;
    }
    if (attType === "file") {
      const displayName = att.fileName || "未命名文件";
      const bookHint = att.autoIngestedBook
        ? `（已自动放入书架：《${att.autoIngestedBook.title}》（${att.autoIngestedBook.chapterCount} 章））`
        : "";
      parts.push(`[用户发来了文件：${displayName}]${bookHint}`);
    } else {
      const label = att.fileName ? `${attType}: ${att.fileName}` : attType;
      parts.push(`[附件 ${label}]`);
    }
  }

  return parts.join("\n").trim();
}

/**
 * 读取当轮可注入的 ephemeralImage（仅用于当前轮推理，绝不落盘），并记录任何读取失败原因（防静默吞图）：
 * - 普通照片 (type="image")：当轮可见；
 * - 已知本地库表情包 (type="sticker" 且有 stickerName/meaning)：零图片 Token，绝不读取图片；
 * - 临时上传/外部未知表情包 (type="sticker" 且无名称/含义、带 localPath)：当轮可见并标 isSticker=true 触发防看图说话围栏。
 * @param {import('../types.mjs').InboundEvent} event
 * @param {Pick<Console, 'warn'>} logger
 * @param {Map<import('../types.mjs').MediaAttachment, { refId: string, refIndex: number }>} [stagedRefMap]
 * @returns {{ images: import('../types.mjs').EphemeralImageInput[], failures: string[] }}
 */
function loadEphemeralImages(event, logger, stagedRefMap) {
  if (!Array.isArray(event.attachments) || event.attachments.length === 0) {
    return { images: [], failures: [] };
  }
  /** @type {import('../types.mjs').EphemeralImageInput[]} */
  const images = [];
  /** @type {string[]} */
  const failures = [];
  for (const att of event.attachments) {
    const attType = getAttachmentType(att);
    if (attType !== "image" && attType !== "sticker") {
      continue;
    }
    if (attType === "sticker" && isKnownLibrarySticker(att)) {
      // 已知本地库表情包走轻量情绪提示直达，零多模态图片 Token
      continue;
    }
    if (att.ephemeralImage === false) {
      continue;
    }
    if (!att.localPath) {
      if (attType === "image") {
        const reason = `图片附件(${att.fileName || "未命名"})缺少本地路径`;
        logger.warn(`[chat-engine] ${reason}`);
        failures.push(reason);
      }
      continue;
    }
    try {
      const encoded = readImageFileAsDataUrl(att.localPath);
      if (encoded) {
        const stagedMeta = attType === "image" ? stagedRefMap?.get(att) : undefined;
        images.push({
          mimeType: encoded.mimeType,
          dataUrl: encoded.dataUrl,
          isSticker: attType === "sticker" ? true : undefined,
          ...(stagedMeta ? { refId: stagedMeta.refId, refIndex: stagedMeta.refIndex } : {}),
        });
      } else if (attType === "image") {
        const reason = `图片文件不可读或格式不受支持(${att.fileName || path.basename(att.localPath)})`;
        logger.warn(`[chat-engine] ${reason}`);
        failures.push(reason);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(
        `[chat-engine] Failed to read ephemeral image "${att.localPath}": ${errMsg}`
      );
      if (attType === "image") {
        failures.push(errMsg);
      }
    }
  }
  return { images, failures };
}

/**
 * 判断模型接口报错是否属于“不支持多模态图片输入”
 * @param {unknown} err
 * @returns {boolean}
 */
export function isMultimodalUnsupportedError(err) {
  const msg = err instanceof Error ? err.message : String(err || "");
  if (!msg) return false;
  if (/LLM (?:stream )?HTTP (?:400|415|422)\b/i.test(msg)) {
    return true;
  }
  return /image_url|multimodal|vision|image input|does not support image|unsupported.*image|not support.*image|expected.*string|content.*string|invalid_request_error|media type|unknown variant/i.test(
    msg
  );
}

/**
 * 统一解析会话用户键（供 ChatEngine、WebChatChannel、WakeLoopWorker 共用）：
 * - unifiedConversation !== false：飞书与 WebChat 共享同一条活跃主会话时间线（归入 defaultUserId）；
 * - unifiedConversation === false：按通道与 userId 隔离（`${channel}:${baseUser}`）。
 * @param {{
 *   channel?: string,
 *   userId?: string,
 *   defaultUserId?: string,
 *   unifiedConversation?: boolean
 * }} params
 * @returns {string}
 */
export function resolveSessionUserKey(params) {
  const unified = params.unifiedConversation !== false;
  if (unified) {
    return params.defaultUserId || params.userId || "";
  }
  const baseUser = params.userId || params.defaultUserId || "";
  return `${params.channel || "default"}:${baseUser}`;
}

/**
 * 判断该入站事件是否为仅含音频、无文本的语音消息
 * @param {import('../types.mjs').InboundEvent} event
 * @returns {boolean}
 */
function isAudioOnlyEvent(event) {
  const hasAudio = Boolean(
    event.attachments?.some((att) => getAttachmentType(att) === "audio")
  );
  const hasText = Boolean(String(event.text || "").trim());
  return hasAudio && !hasText;
}

/**
 * Phase 1 纯净主聊引擎：
 * 入站幂等抢占 -> 语音降级 -> 懒切窗 -> 静态前缀 + Depth-2 + 只读记忆召回
 * -> 主聊推理 + 流式 <think>/[SILENT] 守卫 -> 干净落盘 + usage.prompt_tokens 更新 -> 回话 -> 标记 done
 */
export class ChatEngine {
  /**
   * @param {{
   *   staticConfig: import('../types.mjs').StaticConfig,
   *   getRuntimeConfig: () => import('../types.mjs').RuntimeConfig,
   *   staticPrefixMessages: ReadonlyArray<import('../types.mjs').PromptMessage>,
   *   store: import('./session-store.mjs').SessionStore,
   *   rollover: import('./rollover.mjs').RolloverCoordinator,
   *   memoryClient: import('./memory-client.mjs').ReadOnlyMemoryClient,
   *   llmRouter: import('../llm/router.mjs').LlmRouter,
   *   sttPipeline?: import('../audio/stt-pipeline.mjs').SenseVoiceSttPipeline,
   *   ttsPipeline?: import('../audio/tts-pipeline.mjs').FishAudioTtsPipeline,
   *   wakeLoop?: import('../worker/wake-loop.mjs').WakeLoopWorker,
   *   selfInspector?: import('./self-inspector.mjs').SelfInspector | null,
   *   snapshotStore?: import('./self-inspector.mjs').PromptSnapshotStore | null,
   *   butlerRunner?: import('../butler/butler-runner.mjs').ButlerRunner,
   *   mcpBus?: import('../butler/mcp-bus.mjs').LightweightMcpBus,
   *   bookLibrary?: import('./book-library.mjs').BookLibrary | null,
   *   cdpBrowser?: import('../butler/cdp-browser.mjs').CdpBrowserClient | null,
   *   cdpHealthProbe?: () => Promise<{ ok: boolean, enabled?: boolean }>,
   *   materialStashWorker?: import('../worker/material-stash.mjs').MaterialStashWorker,
   *   lorebookPath?: string,
   *   lorebookMatcher?: LorebookMatcher,
   *   projectRoot?: string,
   *   maxEventAttempts?: number,
   *   leaseRenewIntervalMs?: number,
   *   nowFn?: () => number,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} deps
   */
  constructor(deps) {
    this.staticConfig = deps.staticConfig;
    this.getRuntimeConfig = deps.getRuntimeConfig;
    this.staticPrefixMessages = deps.staticPrefixMessages;
    this.store = deps.store;
    this.rollover = deps.rollover;
    this.memoryClient = deps.memoryClient;
    this.llmRouter = deps.llmRouter;
    this.sttPipeline = deps.sttPipeline ?? null;
    this.ttsPipeline = deps.ttsPipeline ?? null;
    this.wakeLoop = deps.wakeLoop ?? null;
    this.selfInspector = deps.selfInspector ?? null;
    this.snapshotStore = deps.snapshotStore ?? deps.selfInspector?.snapshotStore ?? null;
    this.butlerRunner = deps.butlerRunner ?? null;
    this.mcpBus = deps.mcpBus ?? null;
    this.bookLibrary = deps.bookLibrary ?? deps.mcpBus?.bookLibrary ?? null;
    this.cdpBrowser = deps.cdpBrowser ?? deps.mcpBus?.cdpBrowser ?? null;
    this.cdpHealthProbe =
      deps.cdpHealthProbe ??
      (this.cdpBrowser ? () => this.cdpBrowser.probeCdpHealth() : null);
    this.materialStashWorker = deps.materialStashWorker ?? null;
    this.projectRoot = deps.projectRoot ? path.resolve(deps.projectRoot) : process.cwd();
    this.lorebookMatcher =
      deps.lorebookMatcher ??
      new LorebookMatcher({
        projectRoot: this.projectRoot,
        explicitPath: deps.lorebookPath,
        logger: deps.logger ?? console,
      });
    this.maxEventAttempts = Math.max(1, Number(deps.maxEventAttempts ?? 3));
    this.leaseRenewIntervalMs = Math.max(1000, Number(deps.leaseRenewIntervalMs ?? 30_000));
    this.nowFn = deps.nowFn ?? (() => Date.now());
    this.logger = deps.logger ?? console;
    /** @type {{ cdp: { checkedAt: number, status: 'online'|'offline'|'disabled'|'unknown' } | null, memory: { checkedAt: number, status: 'online'|'offline'|'disabled'|'unknown' } | null, memoryOverview: { checkedAt: number, value: string } | null }} */
    this._homePulseCache = { cdp: null, memory: null, memoryOverview: null };

    /** @type {Map<string, Promise<unknown>>} */
    this._userLocks = new Map();
    /** @type {Map<string, string[]>} */
    this._pendingHonestNotices = new Map();
    /** @type {Map<string, string[]>} */
    this._pendingDeliveryReceipts = new Map();
    /** @type {Array<Record<string, any>>} */
    this._recentDiagnostics = [];
    /** @type {Set<(diag: Record<string, any>) => void>} */
    this._diagnosticsListeners = new Set();
    /** @type {number} */
    this._activeTurns = 0;
    /** @type {Set<() => void>} */
    this._idleWaiters = new Set();
  }

  /**
   * 获取最近若干轮结构化诊断观测记录（供 Part 2「聊诊一体」WebUI 展示）
   * @param {number} [limit]
   * @returns {Array<Record<string, any>>}
   */
  getRecentDiagnostics(limit = 20) {
    const n = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
    return this._recentDiagnostics.slice(-n);
  }

  /**
   * 获取当前已挂载的轻量世界书（lorebook.json）只读状态（供 /api/telemetry 与抽屉展示）
   * @param {string} [sessionKey]
   */
  getActiveLorebookState(sessionKey) {
    if (!this.lorebookMatcher || typeof this.lorebookMatcher.getActiveState !== "function") {
      return { active: [], updatedAt: 0, loadedCount: 0 };
    }
    const snap = this.lorebookMatcher.getActiveState(sessionKey);
    return {
      active: snap.active,
      updatedAt: snap.updatedAt,
      loadedCount: snap.loadedCount,
    };
  }

  /**
   * 订阅单轮诊断回执更新，返回注销函数
   * @param {(diag: Record<string, any>) => void} listener
   * @returns {() => void}
   */
  onDiagnostics(listener) {
    if (typeof listener !== "function") return () => {};
    this._diagnosticsListeners.add(listener);
    return () => {
      this._diagnosticsListeners.delete(listener);
    };
  }

  /**
   * 记录单轮结构化诊断元数据（仅保留最近 50 轮）
   * @param {Record<string, any>} diag
   */
  _recordDiagnostics(diag) {
    this._recentDiagnostics.push(diag);
    if (this._recentDiagnostics.length > 50) {
      this._recentDiagnostics.splice(0, this._recentDiagnostics.length - 50);
    }
    for (const listener of this._diagnosticsListeners) {
      try {
        listener(diag);
      } catch {
        // ignore listener errors
      }
    }
  }

  /**
   * 记录待在下一轮注入的表情包等发送回执（解决模型不知道发没发出去）
   * @param {string} userId
   * @param {string} receipt
   */
  _pushPendingDeliveryReceipt(userId, receipt) {
    if (!receipt) return;
    const list = this._pendingDeliveryReceipts.get(userId) ?? [];
    list.push(receipt);
    this._pendingDeliveryReceipts.set(userId, list.slice(-2));
  }

  /**
   * 消费并清空某用户的待注入发送回执
   * @param {string} userId
   * @returns {string[]}
   */
  _consumePendingDeliveryReceipts(userId) {
    const list = this._pendingDeliveryReceipts.get(userId) ?? [];
    if (list.length > 0) {
      this._pendingDeliveryReceipts.delete(userId);
    }
    return list;
  }

  /**
   * 当前正在执行的活跃推理回合数（供优雅停机与热升级第 2 关探测）
   * @returns {number}
   */
  get activeTurns() {
    return this._activeTurns;
  }

  /**
   * 通知所有等待回合收尾的监听者
   */
  _notifyIdleWaiters() {
    if (this._activeTurns > 0) return;
    for (const notify of this._idleWaiters) {
      try {
        notify();
      } catch {
        // ignore
      }
    }
    this._idleWaiters.clear();
  }

  /**
   * 优雅等待所有活跃推理回合收尾（超时返回当前剩余回合数）
   * @param {number} [timeoutMs]
   * @returns {Promise<{ idle: boolean, activeTurns: number, waitedMs: number }>}
   */
  waitForIdle(timeoutMs = 15_000) {
    const startedAt = Date.now();
    if (this._activeTurns === 0) {
      return Promise.resolve({ idle: true, activeTurns: 0, waitedMs: 0 });
    }
    const safeTimeout = Math.max(0, Number(timeoutMs) || 0);
    if (safeTimeout === 0) {
      return Promise.resolve({
        idle: this._activeTurns === 0,
        activeTurns: this._activeTurns,
        waitedMs: 0,
      });
    }
    return new Promise((resolve) => {
      /** @type {NodeJS.Timeout | null} */
      let timer = null;
      const done = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this._idleWaiters.delete(done);
        resolve({
          idle: this._activeTurns === 0,
          activeTurns: this._activeTurns,
          waitedMs: Date.now() - startedAt,
        });
      };
      this._idleWaiters.add(done);
      timer = setTimeout(done, safeTimeout);
      timer.unref?.();
    });
  }

  /**
   * 进程启动/重启恢复：自动捞回中断前仍处于 processing 状态的未完成事件并重新入队处理
   * @param {{
   *   resolveCallbacks?: (event: import('../types.mjs').InboundEvent) => ({
   *     send?: (chatId: string, action: import('../types.mjs').OutboundAction) => Promise<void>,
   *     onTyping?: () => void,
   *     onCleanChunk?: (chunk: string) => void
   *   } | null | undefined),
   *   maxAgeMs?: number,
   *   limit?: number,
   *   maxDurationMs?: number
   * }} [opts]
   * @returns {Promise<{ totalFound: number, recovered: number, skipped: number, failed: number, dead: number, eventIds: string[] }>}
   */
  async recoverPendingEvents(opts = {}) {
    const maxAgeMs = opts.maxAgeMs ?? 24 * 60 * 60 * 1000;
    const limit = opts.limit ?? 50;
    const maxDurationMs = opts.maxDurationMs ?? 60_000;
    const startedAt = Date.now();
    const pending = this.store.listProcessingEvents({
      maxAgeMs,
      limit,
      now: this.nowFn(),
    });
    let recovered = 0;
    let skipped = 0;
    let failed = 0;
    let dead = 0;
    /** @type {string[]} */
    const eventIds = [];

    for (const row of pending) {
      if (maxDurationMs > 0 && Date.now() - startedAt >= maxDurationMs) {
        this.logger.warn(
          `[chat-engine] Startup recovery time budget (${maxDurationMs}ms) reached; deferring remaining events`
        );
        break;
      }
      if (!row.payload) {
        skipped += 1;
        this.logger.warn(
          `[chat-engine] Skipping legacy processing event without payload snapshot: ${row.event_id}`
        );
        continue;
      }
      const receivedAt = Number(row.received_at || 0);
      const sessionUserId = this.resolveSessionUserId(row.payload, this.getRuntimeConfig());
      const currentSession = this.store.getCurrentSession(sessionUserId);
      const hasNewerActivity =
        Boolean(currentSession && receivedAt > 0) &&
        this.store.getSessionMessages(currentSession.session_id).some(
          (m) =>
            (m.role === "user" || m.role === "assistant") &&
            Number(m.created_at || 0) > receivedAt &&
            m.event_id !== row.event_id
        );
      if (hasNewerActivity) {
        this.store.markEventDead(row.event_id, this.nowFn());
        dead += 1;
        skipped += 1;
        this.logger.info(
          `[chat-engine] Skipping stale pending event ${row.event_id} (received_at=${receivedAt}): newer user/assistant message exists in session ${currentSession.session_id}; marked dead`
        );
        continue;
      }
      const callbacks = opts.resolveCallbacks?.(row.payload) ?? {};
      try {
        this.logger.info(
          `[chat-engine] Recovering interrupted event ${row.event_id} (channel=${row.channel}, prevAttempts=${row.attempts ?? 0})`
        );
        const res = await this.handleInbound(row.payload, callbacks, {
          forceRecover: true,
        });
        if (res.status === "dead_letter") {
          dead += 1;
        } else if (res.status !== "ignored_done" && res.status !== "ignored_processing") {
          recovered += 1;
          eventIds.push(row.event_id);
        } else {
          skipped += 1;
        }
      } catch (err) {
        failed += 1;
        const latest = this.store.getProcessedEvent(row.event_id);
        if (latest?.status === "dead") {
          dead += 1;
        }
        this.logger.error(
          `[chat-engine] Failed to recover event ${row.event_id}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return {
      totalFound: pending.length,
      recovered,
      skipped,
      failed,
      dead,
      eventIds,
    };
  }

  /**
   * 依据 session.unifiedConversation（默认 true）解析本次入站路由到的主会话用户键：
   * - true（默认）：飞书与 WebChat 共享同一条活跃主会话时间线（统一归入 staticConfig.userId）；
   * - false：按通道与 userId 隔离会话。
   * @param {import('../types.mjs').InboundEvent} event
   * @param {import('../types.mjs').RuntimeConfig} runtime
   * @returns {string}
   */
  resolveSessionUserId(event, runtime) {
    return resolveSessionUserKey({
      channel: event.channel || "default",
      userId: event.userId,
      defaultUserId: this.staticConfig.userId,
      unifiedConversation: runtime?.session?.unifiedConversation !== false,
    });
  }

  /**
   * 解析当前配置下的主通道会话键（用于 wakeLoop / 定时维护与飞书或 WebChat 主通道严格对齐）
   * @param {import('../types.mjs').RuntimeConfig} [runtime]
   * @returns {string}
   */
  resolvePrimarySessionUserId(runtime = this.getRuntimeConfig()) {
    const unified = runtime?.session?.unifiedConversation !== false;
    if (unified) {
      return this.staticConfig.userId;
    }
    const primaryChannel =
      String(
        runtime?.session?.primaryChannel ||
          runtime?.wakeLoop?.primaryChannel ||
          this.wakeLoop?.primaryChannel ||
          (this.staticConfig.channels?.feishu?.enabled && !this.staticConfig.channels?.webchat?.enabled
            ? "feishu"
            : "webchat")
      ).trim() || "webchat";
    return resolveSessionUserKey({
      channel: primaryChannel,
      userId: this.staticConfig.userId,
      defaultUserId: this.staticConfig.userId,
      unifiedConversation: false,
    });
  }

  /**
   * 记录待在下一轮推理注入的诚实报错提示（如上一条 TTS 合成失败降级为纯文本）
   * @param {string} userId
   * @param {string} notice
   */
  _pushPendingHonestNotice(userId, notice) {
    if (!notice) return;
    const list = this._pendingHonestNotices.get(userId) ?? [];
    if (!list.includes(notice)) {
      list.push(notice);
    }
    this._pendingHonestNotices.set(userId, list.slice(-3));
  }

  /**
   * 消费并清空某用户的待注入诚实提示
   * @param {string} userId
   * @returns {string[]}
   */
  _consumePendingHonestNotices(userId) {
    const list = this._pendingHonestNotices.get(userId) ?? [];
    if (list.length > 0) {
      this._pendingHonestNotices.delete(userId);
    }
    return list;
  }

  /**
   * 同一用户的入站消息串行执行，避免并发读写会话和重复切窗
   * @template T
   * @param {string} userId
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  _enqueueForUser(userId, task) {
    const prev = this._userLocks.get(userId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tail = next
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        if (this._userLocks.get(userId) === tail) {
          this._userLocks.delete(userId);
        }
      });
    this._userLocks.set(userId, tail);
    return next;
  }

  /**
   * 汇总极简的自身作息与家里脉搏（短缓存 + 非阻塞短超时，绝不阻塞主聊）
   * 注意：xiangchu-mem 返回 identity.role === "readonly" 为预期安全状态，视为在线健康。
   * @param {string} sessionUserId
   * @param {import('../types.mjs').RuntimeConfig} currentRuntime
   * @param {number} now
   * @param {{ ok: boolean, configured: boolean } | null} recentMemRecall
   * @returns {Promise<string>}
   */
  async _buildSelfPulseHint(sessionUserId, currentRuntime, now, recentMemRecall) {
    const cacheTtlMs = 10_000;
    const probeTimeoutMs = 350;

    // 1. 记忆库状态：优先复用本轮刚完成的 recall 状态；否则走短缓存 status() 探测
    /** @type {'online'|'offline'|'disabled'|'unknown'} */
    let memoryStatus = "unknown";
    if (recentMemRecall) {
      if (!recentMemRecall.configured) {
        memoryStatus = "disabled";
      } else {
        memoryStatus = recentMemRecall.ok ? "online" : "offline";
      }
      this._homePulseCache.memory = { checkedAt: now, status: memoryStatus };
    } else if (
      this._homePulseCache.memory &&
      now - this._homePulseCache.memory.checkedAt < cacheTtlMs
    ) {
      memoryStatus = this._homePulseCache.memory.status;
    } else if (this.memoryClient && typeof this.memoryClient.status === "function") {
      try {
        const ms = await Promise.race([
          this.memoryClient.status(),
          new Promise((resolve) => setTimeout(() => resolve(null), probeTimeoutMs)),
        ]);
        if (ms && typeof ms === "object") {
          if (!ms.configured) {
            memoryStatus = "disabled";
          } else {
            // identity.role === "readonly" 是方案 A 预期只读安全状态，只要 ms.ok === true 即在线
            memoryStatus = ms.ok ? "online" : "offline";
          }
          this._homePulseCache.memory = { checkedAt: now, status: memoryStatus };
        }
      } catch {
        memoryStatus = "offline";
        this._homePulseCache.memory = { checkedAt: now, status: memoryStatus };
      }
    }

    // 2. 浏览器 CDP 状态（短缓存 + 短超时，不阻塞主聊）
    /** @type {'online'|'offline'|'disabled'|'unknown'} */
    let cdpStatus = "unknown";
    if (currentRuntime?.browser?.enabled === false) {
      cdpStatus = "disabled";
    } else if (
      this._homePulseCache.cdp &&
      now - this._homePulseCache.cdp.checkedAt < cacheTtlMs
    ) {
      cdpStatus = this._homePulseCache.cdp.status;
    } else if (typeof this.cdpHealthProbe === "function") {
      try {
        const probe = await Promise.race([
          this.cdpHealthProbe(),
          new Promise((resolve) => setTimeout(() => resolve(null), probeTimeoutMs)),
        ]);
        if (probe && typeof probe === "object") {
          cdpStatus = probe.enabled === false ? "disabled" : probe.ok ? "online" : "offline";
          this._homePulseCache.cdp = { checkedAt: now, status: cdpStatus };
        }
      } catch {
        cdpStatus = "offline";
        this._homePulseCache.cdp = { checkedAt: now, status: cdpStatus };
      }
    }

    // 3. 书架本数（本地 SQLite 瞬时读取，不扫描外部目录避免阻塞）
    let bookCount;
    try {
      if (this.bookLibrary && typeof this.bookLibrary.listBooks === "function") {
        bookCount = this.bookLibrary.listBooks({ scanExternal: false }).length;
      } else if (typeof this.store.listBooks === "function") {
        bookCount = this.store.listBooks().length;
      }
    } catch {
      bookCount = undefined;
    }

    // 4. 自身作息账本
    const wakeStatus =
      this.wakeLoop && typeof this.wakeLoop.getWakeStatus === "function"
        ? this.wakeLoop.getWakeStatus(now, sessionUserId)
        : null;

    if (!wakeStatus && memoryStatus === "unknown" && cdpStatus === "unknown" && bookCount === undefined) {
      return "";
    }

    const wakeNote =
      wakeStatus?.customWake?.note ||
      wakeStatus?.lastWakeNote ||
      "";

    return formatSelfPulseHint({
      wakeEnabled: wakeStatus ? wakeStatus.enabled : currentRuntime?.wakeLoop?.enabled === true,
      nextWakeAt: wakeStatus?.nextWakeAt || 0,
      nextWakeSource: wakeStatus?.nextWakeSource || "auto",
      lastWakeAt: wakeStatus?.lastWakeAt || 0,
      lastEventAt: wakeStatus?.lastEventAt || 0,
      lastWakeOutcome: wakeStatus?.lastWakeOutcome || "",
      queuedWakeCount: wakeStatus?.queuedWakeCount || 0,
      wakeNote,
      cdpStatus,
      bookCount,
      memoryStatus,
      timeZone: currentRuntime?.wakeLoop?.timezone,
    });
  }

  /**
   * 构造极简的长期记忆库总览脉搏（只读 + 30s 短缓存 + 350ms 短超时，不阻塞主聊、不塞正文、空库/离线优雅降级）
   * @param {number} now
   * @param {{ ok: boolean, configured: boolean } | null} recentMemRecall
   * @returns {Promise<string>}
   */
  async _buildMemoryOverviewHint(now, recentMemRecall) {
    if (recentMemRecall && (!recentMemRecall.configured || !recentMemRecall.ok)) {
      return "";
    }
    if (!this.memoryClient) {
      return "";
    }
    const hasStatus = typeof this.memoryClient.status === "function";
    const hasList = typeof this.memoryClient.listMemories === "function";
    if (!hasStatus && !hasList) {
      return "";
    }

    const cacheTtlMs = 30_000;
    const probeTimeoutMs = 350;
    if (
      this._homePulseCache.memoryOverview &&
      now - this._homePulseCache.memoryOverview.checkedAt < cacheTtlMs
    ) {
      return this._homePulseCache.memoryOverview.value;
    }

    try {
      // 优先从 status() 获取全库真实总条数，同时结合 listMemories({ limit: 5 }) 提取最新更新日期
      const settled = await Promise.race([
        Promise.all([
          hasStatus
            ? this.memoryClient.status().catch(() => null)
            : Promise.resolve(null),
          hasList
            ? this.memoryClient.listMemories({ limit: 5, offset: 0 }).catch(() => null)
            : Promise.resolve(null),
        ]),
        new Promise((resolve) => setTimeout(() => resolve(null), probeTimeoutMs)),
      ]);
      if (!Array.isArray(settled)) {
        return "";
      }
      const [statusRes, listRes] = settled;

      const statusParsed =
        statusRes &&
        typeof statusRes === "object" &&
        statusRes.ok &&
        statusRes.configured &&
        statusRes.status &&
        typeof statusRes.status === "object"
          ? extractMemoryListResult(statusRes.status, 5)
          : null;
      const statusHasExplicitTotal = Boolean(statusParsed?.hasExplicitTotal);
      const listOk = Boolean(
        listRes && typeof listRes === "object" && listRes.ok && listRes.configured
      );

      if (!statusHasExplicitTotal && !listOk) {
        return "";
      }

      const resolvedTotal = statusHasExplicitTotal
        ? /** @type {NonNullable<typeof statusParsed>} */ (statusParsed).total
        : listRes.total;
      const resolvedItems = listOk ? listRes.items : (statusParsed?.items ?? []);
      const statusLatest = statusParsed?.latestDate || "";
      const listLatest = listOk ? listRes.latestDate || "" : "";
      const resolvedLatestDate =
        statusLatest && listLatest
          ? statusLatest >= listLatest
            ? statusLatest
            : listLatest
          : listLatest || statusLatest;

      const hint = formatMemoryOverviewHint(
        {
          ok: true,
          configured: true,
          total: resolvedTotal,
          ...(resolvedLatestDate ? { latestDate: resolvedLatestDate } : {}),
          items: resolvedItems,
        },
        this.getRuntimeConfig()?.wakeLoop?.timezone
      );
      this._homePulseCache.memoryOverview = { checkedAt: now, value: hint };
      return hint;
    } catch {
      return "";
    }
  }

  /**
   * 处理一条入站事件
   * @param {import('../types.mjs').InboundEvent} event
   * @param {{
   *   send?: (chatId: string, action: import('../types.mjs').OutboundAction) => Promise<void>,
   *   onTyping?: () => void,
   *   onCleanChunk?: (chunk: string) => void
   * }} [callbacks]
   * @param {{ forceRecover?: boolean }} [options]
   * @returns {Promise<{
   *   status: 'handled' | 'ignored_done' | 'ignored_processing' | 'dead_letter' | 'audio_fallback' | 'silent',
   *   sessionId?: string,
   *   rolledOver?: boolean,
   *   rolloverReason?: string,
   *   action?: import('../types.mjs').OutboundAction,
   *   promptTokens?: number | null
   * }>}
   */
  async handleInbound(event, callbacks = {}, options = {}) {
    const now = event.timestamp ?? this.nowFn();
    const recoveryPayload = {
      eventId: event.eventId,
      channel: event.channel,
      channelChatId: event.channelChatId,
      userId: event.userId,
      text: event.text,
      acousticNote: event.acousticNote,
      acousticFeatures: event.acousticFeatures,
      rawMessageType: event.rawMessageType,
      imageErrors: event.imageErrors,
      fileErrors: event.fileErrors,
      attachments: event.attachments,
      timestamp: now,
    };
    const claim = this.store.claimEvent(
      event.eventId,
      event.channel,
      now,
      options.forceRecover ? 0 : 60_000,
      recoveryPayload,
      { maxAttempts: this.maxEventAttempts }
    );
    if (claim.action === "ignore_done") {
      return { status: "ignored_done" };
    }
    if (claim.action === "ignore_processing") {
      return { status: "ignored_processing" };
    }
    if (claim.action === "ignore_dead" || claim.action === "marked_dead") {
      this.logger.error(
        `[chat-engine] Poison-pill event ${event.eventId} marked dead (attempts=${claim.attempts}, maxAttempts=${this.maxEventAttempts}); skipping replay`
      );
      return { status: "dead_letter" };
    }

    // 租约续约心跳：防止长回合推理（>60s）期间重投误判为超时恢复
    const leaseTimer = setInterval(() => {
      try {
        this.store.renewEventLease(event.eventId, this.nowFn());
      } catch {
        // ignore lease heartbeat errors
      }
    }, this.leaseRenewIntervalMs);
    if (typeof leaseTimer.unref === "function") {
      leaseTimer.unref();
    }

    this._activeTurns += 1;
    try {
      const runtime = this.getRuntimeConfig();
      /** @type {import('../types.mjs').InboundEvent} */
      let workingEvent = event;

      // 2. 入站语音处理：开启 STT 且存在本地音频时尝试转写；未开启、服务离线/超时或识别为空时优雅降级
      if (isAudioOnlyEvent(workingEvent)) {
        let transcribed = false;
        if (runtime.audio?.inboundSttEnabled && this.sttPipeline) {
          const audioAtt = workingEvent.attachments?.find(
            (att) =>
              att &&
              getAttachmentType(att) === "audio" &&
              att.localPath &&
              fs.existsSync(att.localPath)
          );
          if (audioAtt) {
            const sttRes = await this.sttPipeline.transcribe(audioAtt.localPath, {
              fileName: audioAtt.fileName,
              mimeType: audioAtt.mimeType,
              durationSec: audioAtt.durationSec ?? audioAtt.duration,
            });
            if (sttRes.ok && sttRes.text) {
              const durationSec =
                typeof sttRes.durationSec === "number" && sttRes.durationSec > 0
                  ? sttRes.durationSec
                  : typeof audioAtt.durationSec === "number" && audioAtt.durationSec > 0
                    ? audioAtt.durationSec
                    : typeof audioAtt.duration === "number" && audioAtt.duration > 0
                      ? audioAtt.duration
                      : undefined;
              const updatedAttachments = (workingEvent.attachments || []).map((att) => {
                if (att !== audioAtt) return att;
                return {
                  ...att,
                  ...(durationSec ? { durationSec, duration: durationSec } : {}),
                };
              });
              workingEvent = {
                ...workingEvent,
                text: sttRes.text,
                acousticNote: sttRes.acousticNote || workingEvent.acousticNote,
                acousticFeatures:
                  Array.isArray(sttRes.acousticFeatures) && sttRes.acousticFeatures.length > 0
                    ? sttRes.acousticFeatures
                    : workingEvent.acousticFeatures,
                attachments:
                  updatedAttachments.length > 0 ? updatedAttachments : undefined,
              };
              transcribed = true;
            }
          }
        }

        if (!transcribed) {
          /** @type {import('../types.mjs').OutboundAction} */
          const fallbackAction = {
            type: "system",
            text:
              runtime.audio?.unsupportedFallbackText ||
              DEFAULT_UNSUPPORTED_AUDIO_FALLBACK,
          };
          if (callbacks.send) {
            await callbacks.send(workingEvent.channelChatId, fallbackAction);
          }
          this.store.markEventDone(workingEvent.eventId, this.nowFn());
          return {
            status: "audio_fallback",
            action: fallbackAction,
          };
        }
      }

      const sessionUserId = this.resolveSessionUserId(workingEvent, runtime);

      return await this._enqueueForUser(sessionUserId, async () => {
      // 场景 B 串行仲裁：若 important 唤醒正在推理/发送，先短暂排队等其投递完再进主聊（带 45s 超时保护）
      if (this.wakeLoop && typeof this.wakeLoop.waitForActiveImportantWake === "function") {
        await this.wakeLoop.waitForActiveImportantWake(sessionUserId);
      }
      // 场景 A 串行仲裁：标记主聊回合开始，回合结算后在 finally 中立即触发 pendingFire important 补执行
      const trackedWakeChatTurn = Boolean(
        this.wakeLoop && typeof this.wakeLoop.beginChatTurn === "function"
      );
      if (trackedWakeChatTurn) {
        this.wakeLoop?.beginChatTurn(sessionUserId);
      }
      try {
      const turnNow = workingEvent.timestamp ?? this.nowFn();
      const currentRuntime = this.getRuntimeConfig();

      // 读取后台 wakeLoop 写入的真实此刻状态（presence_state），在 onUserMessage 覆盖前保留以供“在干嘛”如实回答
      const priorPresence = this.store.getPresenceState(sessionUserId);
      const priorWakeState = this.store.getWakeState(sessionUserId);

      // 3. 用户发来新消息（凌晨也照常秒回，夜间静默仅限后台主动消息）：
      //    刷新 last_msg_at、解除未读锁；仅在晚间时段且识别到明确“睡了/困了/晚安”睡意信号（排除否定与转述）时触发动态睡眠锁
      const userHasSleepSignal = detectSleepSignal(workingEvent.text || "", {
        nowMs: turnNow,
      });
      if (this.wakeLoop) {
        this.wakeLoop.onUserMessage(sessionUserId, turnNow, {
          userText: workingEvent.text || "",
        });
        if (userHasSleepSignal) {
          this.wakeLoop.triggerSleepLock(sessionUserId, turnNow);
        }
      } else if (userHasSleepSignal) {
        const wakeCfg = currentRuntime.wakeLoop ?? {};
        const lockUntil = computeSleepLockUntil(
          turnNow,
          wakeCfg.quietEndHour ?? 8,
          wakeCfg.quietWakeMinute ?? 30
        );
        this.store.upsertWakeState({
          user_id: sessionUserId,
          sleep_lock_until: lockUntil,
          next_wake_at: Math.max(priorWakeState?.next_wake_at || 0, lockUntil),
          last_msg_at: turnNow,
          updated_at: turnNow,
        });
      }

      // 4. 懒切窗判定（6h / pending_seal / 70K+20m / 100轮）
      const rolloverResult = await this.rollover.ensureActiveSessionForInbound(
        sessionUserId,
        currentRuntime.rollover,
        turnNow
      );
      const session = rolloverResult.session;

      const stickersDir = resolveStickersDirFromConfig(currentRuntime, this.projectRoot);
      const effectiveEvent = enrichKnownStickerAttachments(workingEvent, stickersDir);

      // 受控暂存进站普通照片（排除 sticker）至 dataDir/image-refs/inbound/，供后台 butler 按 refId/fileName 可见且零 base64 污染历史
      /** @type {Map<import('../types.mjs').MediaAttachment, { refId: string, refIndex: number }>} */
      const stagedRefMap = new Map();
      /** @type {string[]} */
      const currentTurnImageRefIds = [];
      if (Array.isArray(effectiveEvent.attachments) && effectiveEvent.attachments.length > 0) {
        let inboundImgOrder = 0;
        for (const att of effectiveEvent.attachments) {
          if (getAttachmentType(att) !== "image" || !att.localPath) continue;
          inboundImgOrder += 1;
          const staged = stageInboundImageRef({
            localPath: att.localPath,
            source: effectiveEvent.channel || "inbound",
            turnTs: turnNow,
            orderIndex: inboundImgOrder,
            config: currentRuntime.models?.imageGen,
            projectRoot: this.projectRoot,
            stickersDir,
            now: turnNow,
          });
          if (staged.ok) {
            stagedRefMap.set(att, { refId: staged.ref.refId, refIndex: inboundImgOrder });
            currentTurnImageRefIds.push(staged.ref.refId);
          }
        }
      }

      const { images: ephemeralImages, failures: ephemeralImageFailures } =
        loadEphemeralImages(effectiveEvent, this.logger, stagedRefMap);

      /** @type {string[]} */
      const allImageFailures = [
        ...(Array.isArray(effectiveEvent.imageErrors) ? effectiveEvent.imageErrors : []),
        ...ephemeralImageFailures,
      ].filter(Boolean);
      const imageErrorText =
        allImageFailures.length > 0
          ? allImageFailures.map((reason) => `[图片读取失败：${reason}]`).join("\n")
          : "";

      /** @type {string[]} */
      const allFileFailures = (
        Array.isArray(effectiveEvent.fileErrors) ? effectiveEvent.fileErrors : []
      ).filter(Boolean);
      const fileErrorText =
        allFileFailures.length > 0
          ? allFileFailures.map((reason) => `[文件读取失败：${reason}]`).join("\n")
          : "";

      let cleanUserText = formatUserTurnText(effectiveEvent);
      if (!cleanUserText) {
        if (
          imageErrorText ||
          fileErrorText ||
          effectiveEvent.rawMessageType === "post" ||
          effectiveEvent.rawMessageType === "image" ||
          effectiveEvent.rawMessageType === "file" ||
          (Array.isArray(effectiveEvent.attachments) && effectiveEvent.attachments.length > 0)
        ) {
          const combinedFailure = [imageErrorText, fileErrorText].filter(Boolean).join("\n");
          const fallbackReason =
            combinedFailure ||
            (effectiveEvent.rawMessageType === "file"
              ? "[文件读取失败：消息未提取到有效文件内容]"
              : "[图片读取失败：消息未提取到可读文本或有效图片内容]");
          this.logger.warn(
            `[chat-engine] Non-empty media/post event (${effectiveEvent.eventId}, type=${effectiveEvent.rawMessageType || "unknown"}) extracted empty text; injecting explicit failure notice instead of silent drop`
          );
          cleanUserText = fallbackReason;
        } else {
          this.logger.warn(
            `[chat-engine] Empty inbound event (${effectiveEvent.eventId}, channel=${effectiveEvent.channel}); marking done as silent`
          );
          this.store.markEventDone(effectiveEvent.eventId, this.nowFn());
          return {
            status: "silent",
            sessionId: session.session_id,
            rolledOver: rolloverResult.rolledOver,
            rolloverReason: rolloverResult.reason,
            action: { type: "silent", text: "" },
          };
        }
      }

      const acousticNote = formatAcousticNoteForPrompt(effectiveEvent.acousticNote);
      const stickerHint = buildInboundStickerHint(effectiveEvent);
      const imageFailureHint =
        imageErrorText && !cleanUserText.includes(imageErrorText) ? imageErrorText : "";
      const fileFailureHint =
        fileErrorText && !cleanUserText.includes(fileErrorText) ? fileErrorText : "";
      const currentTurnUserText = [
        acousticNote,
        stickerHint,
        imageFailureHint,
        fileFailureHint,
        cleanUserText,
      ]
        .filter(Boolean)
        .join("\n");

      // 4. 拼装上下文：只读记忆召回 + 活跃 open_loops / verbal_habits / 惦记事项 / 里程碑 / 深夜软提示 -> Depth-2
      //    严禁将 privateWorkspace 私有目录自动注入主聊上下文
      //    入站事件通过去重抢占后立即将用户原话按 event_id 幂等前置落库，避免模型 5xx 重放进死信后丢失用户消息；
      //    构造本轮上下文时排除同 event_id 已落库行，防止重放时重复拼入 prompt。
      const historyRows = this.store
        .getSessionMessages(session.session_id)
        .filter((m) => !(m.event_id && m.event_id === effectiveEvent.eventId));
      this.store.appendMessage(session.session_id, "user", cleanUserText, turnNow, {
        eventId: effectiveEvent.eventId,
      });
      const conversationMessages = [
        ...historyRows.map((m) => ({
          role: m.role,
          content: m.content,
          created_at: m.created_at,
        })),
        {
          role: /** @type {'user'} */ ("user"),
          content: currentTurnUserText,
          created_at: turnNow,
        },
      ];

      /** @type {string[]} */
      const honestNotices = this._consumePendingHonestNotices(sessionUserId);
      /** @type {string[]} */
      const deliveryReceipts = this._consumePendingDeliveryReceipts(sessionUserId);

      /** @type {string[]} */
      let recalledMemories = [];
      /** @type {{ ok: boolean, configured: boolean } | null} */
      let recentMemRecall = null;
      const maxMemoriesCap = Math.max(
        0,
        Number(currentRuntime.depthInjection?.maxMemories ?? DEFAULT_MEMORY_RECALL_LIMIT)
      );
      const recallLimit =
        currentRuntime.memory?.limit !== undefined
          ? Math.max(0, Math.trunc(Number(currentRuntime.memory.limit)))
          : maxMemoriesCap;
      const recallBudgetTokens =
        currentRuntime.memory?.budgetTokens !== undefined
          ? Math.max(100, Math.trunc(Number(currentRuntime.memory.budgetTokens)))
          : undefined;
      const recallMinScore =
        currentRuntime.memory?.minRecallScore !== undefined &&
        Number.isFinite(Number(currentRuntime.memory.minRecallScore))
          ? Math.max(0, Math.min(1, Number(currentRuntime.memory.minRecallScore)))
          : undefined;
      const recallMaxKeywords =
        currentRuntime.memory?.maxRecallKeywords !== undefined &&
        Number.isFinite(Number(currentRuntime.memory.maxRecallKeywords))
          ? Math.max(1, Math.min(5, Math.trunc(Number(currentRuntime.memory.maxRecallKeywords))))
          : undefined;
      try {
        const recallOpts = {
          limit: recallLimit,
          ...(recallBudgetTokens !== undefined ? { budgetTokens: recallBudgetTokens } : {}),
        };
        if (typeof this.memoryClient.recallAutoWithStatus === "function") {
          const memStatus = await this.memoryClient.recallAutoWithStatus(cleanUserText, {
            ...recallOpts,
            ...(recallMinScore !== undefined ? { minScore: recallMinScore } : {}),
            ...(recallMaxKeywords !== undefined ? { maxKeywords: recallMaxKeywords } : {}),
          });
          recalledMemories = formatAutoRecallItems(memStatus);
          recentMemRecall = {
            ok: Boolean(memStatus.ok),
            configured: Boolean(memStatus.configured),
          };
          if (!memStatus.ok) {
            honestNotices.push(
              `长期记忆召回服务（xiangchu-mem）当前不可用（${memStatus.reason || "连接异常"}），涉及长期记忆请如实告知对方`
            );
          }
        } else if (typeof this.memoryClient.recallWithStatus === "function") {
          const memStatus = await this.memoryClient.recallWithStatus(cleanUserText, recallOpts);
          recalledMemories = formatAutoRecallItems(memStatus);
          recentMemRecall = {
            ok: Boolean(memStatus.ok),
            configured: Boolean(memStatus.configured),
          };
          if (!memStatus.ok) {
            honestNotices.push(
              `长期记忆召回服务（xiangchu-mem）当前不可用（${memStatus.reason || "连接异常"}），涉及长期记忆请如实告知对方`
            );
          }
        } else {
          recalledMemories = await this.memoryClient.recall(cleanUserText, recallOpts);
        }
      } catch (err) {
        recentMemRecall = { ok: false, configured: true };
        honestNotices.push(
          `长期记忆召回服务（xiangchu-mem）本次调用失败（${err instanceof Error ? err.message : String(err)}），涉及长期记忆请如实告知对方`
        );
      }

      const activeOpenLoops = this.store
        .listActiveOpenLoops(turnNow, currentRuntime.depthInjection.maxOpenLoops)
        .filter((item) => item && item.status === "open" && item.close_reason !== "dropped")
        .map((item) => item.summary);
      const activeVerbalHabits = this.store
        .listActiveVerbalHabits(turnNow, currentRuntime.depthInjection.maxVerbalHabits)
        .map((item) => ({
          content: item.content,
          kind: item.kind,
          replacement: item.replacement,
        }));
      const maxFragments = currentRuntime.wakeLoop?.maxInjectedFragments ?? 2;
      const activeFragments = this.store
        .listActiveFragments(turnNow, maxFragments)
        .map((item) => item.content);

      const maxLingeringNotes = currentRuntime.depthInjection.maxLingeringNotes ?? 2;
      const mentionableLingering = this.store
        .listMentionableLingeringNotes(turnNow, maxLingeringNotes)
        .filter((item) => item && item.status === "active");
      const upcomingMilestones = this.store.listUpcomingMilestones(turnNow);
      const ambientTimeHint = buildLateNightAmbientHint(
        turnNow,
        currentRuntime.wakeLoop
      );

      const latestPresence = this.store.getPresenceState(sessionUserId);
      const latestWakeState = this.store.getWakeState(sessionUserId);

      // 计算本条之前的精确时间间隔与唤醒账本，扩展现有 Depth-2「当前时间」行（不新增第三份时间）
      let lastUserMsgAt = 0;
      let lastAssistantMsgAt = 0;
      let lastInteractionAt = 0;
      for (let i = historyRows.length - 1; i >= 0; i -= 1) {
        const ts = Number(historyRows[i]?.created_at || 0);
        if (!Number.isFinite(ts) || ts <= 0) continue;
        if (lastInteractionAt === 0) lastInteractionAt = ts;
        if (historyRows[i].role === "user" && lastUserMsgAt === 0) {
          lastUserMsgAt = ts;
        } else if (historyRows[i].role === "assistant" && lastAssistantMsgAt === 0) {
          lastAssistantMsgAt = ts;
        }
        if (lastUserMsgAt > 0 && lastAssistantMsgAt > 0) break;
      }
      if (lastUserMsgAt === 0 && priorWakeState?.last_msg_at) {
        lastUserMsgAt = Number(priorWakeState.last_msg_at || 0);
      }
      const wakeTimeZone = currentRuntime.wakeLoop?.timezone;
      const wakeStatusNow = this.wakeLoop?.getWakeStatus?.(turnNow, sessionUserId) ?? null;
      const currentDateTime =
        formatDepth2ClockLine({
          nowMs: turnNow,
          lastUserMsgAt,
          lastInteractionAt,
          lastAssistantMsgAt,
          lastWakeAt: wakeStatusNow?.lastWakeAt || latestWakeState?.last_wake_at || 0,
          lastEventAt: wakeStatusNow?.lastEventAt || 0,
          lastWakeOutcome: wakeStatusNow?.lastWakeOutcome || "",
          lastActualWakeOutcome: wakeStatusNow?.lastActualWakeOutcome || "",
          nextWakeAt: wakeStatusNow?.nextWakeAt || latestWakeState?.next_wake_at || 0,
          nextWakeSource: wakeStatusNow?.nextWakeSource || "auto",
          wakeEnabled:
            wakeStatusNow !== null
              ? wakeStatusNow.enabled
              : currentRuntime.wakeLoop?.enabled === true,
          timeZone: wakeTimeZone,
        }) || formatCurrentDateTimeAnchor(turnNow, wakeTimeZone);
      // 若上一刻来自后台 wakeLoop 真实活动，优先向主聊呈现真实活动状态（回答“在干嘛”如实读取）；
      // 无有效 presence_state 时明确为空，不再借用 latestWakeState.activity 冒充“此刻”
      const realActivity =
        (priorPresence && priorPresence.source === "wake_loop" && priorPresence.activity) ||
        latestPresence?.activity ||
        undefined;

      const butlerEnabled = Boolean(currentRuntime.butler?.enabled && this.butlerRunner);
      const fileAttachments = (effectiveEvent.attachments || []).filter(
        (att) => getAttachmentType(att) === "file" && att.localPath
      );
      const butlerHint =
        butlerEnabled && fileAttachments.length > 0
          ? `本轮附件：${fileAttachments
              .map(
                (att, idx) =>
                  `${att.attachmentId || `file_${idx + 1}`}(${att.fileName || "文档"}${att.inboxPath ? `, 已存入可读目录 ${att.inboxPath}` : ""})`
              )
              .join("、")}，用户要求查看时可后台查阅`
          : undefined;

      const availableStickers = listStickers(stickersDir)
        .map((s) => s.name || s.id)
        .filter(Boolean);

      const selfPulse = await this._buildSelfPulseHint(
        sessionUserId,
        currentRuntime,
        turnNow,
        recentMemRecall
      );
      const memoryOverview = await this._buildMemoryOverviewHint(turnNow, recentMemRecall);

      const lorebookMatch = this.lorebookMatcher.match({
        sessionKey: session.session_id || sessionUserId,
        recentMessages: conversationMessages,
        now: turnNow,
      });

      const {
        messages: promptMessages,
        depth2InsertedAt,
        depth2MemoryChars,
        attachedHistoryAnchors,
      } = assemblePromptMessages({
        staticMessages: this.staticPrefixMessages,
        conversationMessages,
        depth2Payload: {
          currentDateTime,
          currentActivity: realActivity,
          selfPulse: selfPulse || undefined,
          memoryOverview: memoryOverview || undefined,
          openLoops: activeOpenLoops,
          recalledMemories,
          verbalHabits: activeVerbalHabits,
          fragments: activeFragments,
          lingeringNotes: mentionableLingering.map((n) => n.content),
          milestones: upcomingMilestones.map((m) => m.hint),
          ambientTimeHint: ambientTimeHint || undefined,
          lorebookHints:
            lorebookMatch.lines.length > 0 ? lorebookMatch.lines : undefined,
          availableStickers,
          deliveryReceipts: deliveryReceipts.length > 0 ? deliveryReceipts : undefined,
          honestNotices: honestNotices.length > 0 ? honestNotices : undefined,
          butlerHint,
        },
        depthConfig: currentRuntime.depthInjection,
        stripHistoryThinking: currentRuntime.models.chat.stripHistoryThinking !== false,
        timeZone: wakeTimeZone,
        ephemeralImages,
      });

      if (this.snapshotStore && typeof this.snapshotStore.recordChat === "function") {
        const depth2TextForSnap =
          typeof depth2InsertedAt === "number" &&
          typeof promptMessages[depth2InsertedAt]?.content === "string"
            ? /** @type {string} */ (promptMessages[depth2InsertedAt].content)
            : "";
        const recalledMemIds = recalledMemories
          .map((item) => {
            const m = String(item || "").match(/\b(?:mem[_-]?[A-Za-z0-9_-]+|id[:=]\s*([A-Za-z0-9_-]+))/i);
            return m ? m[1] || m[0] : "";
          })
          .filter(Boolean);
        this.snapshotStore.recordChat({
          at: turnNow,
          eventId: effectiveEvent.eventId,
          sessionId: session.session_id,
          channel: effectiveEvent.channel,
          depth2Text: depth2TextForSnap,
          historyAnchors: attachedHistoryAnchors || [],
          lorebookTriggered: Array.isArray(lorebookMatch.active)
            ? lorebookMatch.active.map((e) => e.name || e.id || String(e))
            : lorebookMatch.lines || [],
          memoryCount: recalledMemories.length,
          memoryIds: recalledMemIds,
          memoryChars: depth2MemoryChars,
        });
      }

      // 4.9 零配置冷启动守卫：未配置对话模型时不调上游、不抛 500、不让事件卡在 processing
      if (
        typeof this.llmRouter?.isConfigured === "function" &&
        !this.llmRouter.isConfigured("chat")
      ) {
        /** @type {import('../types.mjs').OutboundAction} */
        const unconfiguredAction = {
          type: "system",
          text: "尚未配置对话模型。请先在项目根目录复制 .env.example 为 .env，填写 CHAT_API_BASE、CHAT_API_KEY 与 CHAT_MODEL（本地 Ollama / vLLM 回环地址可留空 CHAT_API_KEY）后重启服务。",
        };
        if (callbacks.send) {
          await callbacks.send(workingEvent.channelChatId, unconfiguredAction);
        }
        this.store.markEventDone(effectiveEvent.eventId, this.nowFn());
        return {
          status: "system_notice",
          sessionId: session.session_id,
          rolledOver: rolloverResult.rolledOver,
          rolloverReason: rolloverResult.reason,
          action: unconfiguredAction,
          promptTokens: null,
        };
      }

      // 5. 模型推理 + 流式 <think> 剥离、8 字符首块门禁与 [SILENT] 拦截
      //    主聊仅按需挂载极薄轻量工具（ask_butler / my_wake_schedule / inspect_self），严禁挂载任何重型工具
      let guard = createStreamGuard({
        onTyping: callbacks.onTyping,
        onCleanChunk: callbacks.onCleanChunk,
      });

      /** @type {import('../types.mjs').LlmToolDefinition[]} */
      const activeChatTools = [];
      if (butlerEnabled) {
        activeChatTools.push(ASK_BUTLER_TOOL_DEFINITION);
      }
      if (this.wakeLoop) {
        activeChatTools.push(MY_WAKE_SCHEDULE_TOOL_DEFINITION);
      }
      if (this.selfInspector) {
        activeChatTools.push(INSPECT_SELF_TOOL_DEFINITION);
      }
      const chatTools = activeChatTools.length > 0 ? activeChatTools : undefined;
      /** @type {import('../types.mjs').ButlerOutputFile[]} */
      const butlerOutputFiles = [];

      let llmRes;
      try {
        llmRes = await this.llmRouter.streamComplete("chat", promptMessages, {
          tools: chatTools,
          onRawChunk: (delta) => guard.push(delta),
        });
      } catch (err) {
        if (ephemeralImages.length > 0 && isMultimodalUnsupportedError(err)) {
          this.logger.warn(
            `[chat-engine] Chat model rejected multimodal image input, returning friendly notice: ${err instanceof Error ? err.message : String(err)}`
          );
          /** @type {import('../types.mjs').OutboundAction} */
          const fallbackAction = {
            type: "system",
            text: "当前对话服务不支持直接查看图片，请用文字说明。",
          };
          if (callbacks.send) {
            await callbacks.send(event.channelChatId, fallbackAction);
          }
          this.store.markEventDone(event.eventId, this.nowFn());
          return {
            status: "handled",
            sessionId: session.session_id,
            rolledOver: rolloverResult.rolledOver,
            rolloverReason: rolloverResult.reason,
            action: fallbackAction,
            promptTokens: null,
          };
        }
        throw err;
      }

      // 5.5 若主聊触发了 ask_butler / my_wake_schedule（结构化 tool_calls 或正文 DSML/XML 兜底），
      //     则在物理隔离的无状态子上下文中执行后台查阅/排期任务，
      //     仅把客观结论以临时工具消息回填当轮推理，绝不写入 sessions / messages 表；
      //     最多允许 4 轮工具调用，防正常多步调用在 post_tool_loop 被截断剥空。
      const MAX_CHAT_TOOL_ROUNDS = 4;
      let toolRound = 0;
      let ranToolLoop = false;
      /** @type {import('../types.mjs').ButlerGeneratedImage[]} */
      const butlerGeneratedImages = [];
      /** @type {boolean} */
      let generatedVisualAttached = false;
      /** @type {Array<Record<string, unknown>>} */
      const turnToolCalls = [];
      /** @type {import('../types.mjs').PromptMessage[]} */
      let loopMessages = promptMessages;
      /** @type {{ hasToolCallMarkup: boolean, toolCalls: import('../types.mjs').LlmToolCall[], malformedCount: number, cleanText: string }} */
      let lastXmlToolParse = {
        hasToolCallMarkup: false,
        toolCalls: [],
        malformedCount: 0,
        cleanText: "",
      };

      while (toolRound < MAX_CHAT_TOOL_ROUNDS) {
        const hasStructuredToolCalls =
          Array.isArray(llmRes.toolCalls) && llmRes.toolCalls.length > 0;
        const xmlToolParse = !hasStructuredToolCalls
          ? parseXmlToolCalls(llmRes.content || "")
          : {
              hasToolCallMarkup: false,
              toolCalls: /** @type {import('../types.mjs').LlmToolCall[]} */ ([]),
              malformedCount: 0,
              cleanText: "",
            };
        lastXmlToolParse = xmlToolParse;
        const effectiveToolCalls = hasStructuredToolCalls
          ? llmRes.toolCalls
          : xmlToolParse.toolCalls;

        if (
          !hasStructuredToolCalls &&
          (xmlToolParse.hasToolCallMarkup ||
            xmlToolParse.toolCalls.length > 0 ||
            xmlToolParse.malformedCount > 0)
        ) {
          const isDsmlFallback = /<\s*\/?\s*[|｜]\s*DSML\s*[|｜]/i.test(
            llmRes.content || ""
          );
          const fallbackLine = formatStructuredLog("chat-engine/dsml-fallback", {
            eventId: effectiveEvent.eventId,
            channel: effectiveEvent.channel,
            sessionId: session.session_id,
            format: isDsmlFallback ? "dsml" : "xml",
            round: toolRound + 1,
            maxToolRounds: MAX_CHAT_TOOL_ROUNDS,
            toolCount: xmlToolParse.toolCalls.length,
            tools: xmlToolParse.toolCalls.map((tc) => tc.function?.name || "unknown"),
            malformedCount: xmlToolParse.malformedCount,
          });
          if (typeof /** @type {any} */ (this.logger)?.log === "function") {
            /** @type {any} */ (this.logger).log(fallbackLine);
          } else if (typeof this.logger?.info === "function") {
            this.logger.info(fallbackLine);
          } else {
            console.log(fallbackLine);
          }
          if (xmlToolParse.malformedCount > 0) {
            this.wakeLoop?.recordError?.({
              at: this.nowFn(),
              scope: isDsmlFallback ? "dsml" : "tool_fallback",
              code: isDsmlFallback ? "MALFORMED_DSML" : "MALFORMED_TOOL_XML",
              message: `检测到 ${xmlToolParse.malformedCount} 处畸形工具调用标记已安全剥离`,
              durationMs: 0,
              userId: sessionUserId,
            });
          }
        }

        if (
          activeChatTools.length === 0 ||
          !Array.isArray(effectiveToolCalls) ||
          effectiveToolCalls.length === 0
        ) {
          break;
        }

        ranToolLoop = true;
        toolRound += 1;
        const stepHint =
          toolRound >= MAX_CHAT_TOOL_ROUNDS
            ? `[第 ${toolRound}/${MAX_CHAT_TOOL_ROUNDS} 步，已达本轮工具上限，下一步请直接向对方开口]`
            : `[第 ${toolRound}/${MAX_CHAT_TOOL_ROUNDS} 步]`;
        /** @type {import('../types.mjs').PromptMessage[]} */
        const toolResultMessages = [];
        /** @type {string[]} */
        const butlerFailures = [];
        /** @type {import('../types.mjs').EphemeralImageInput[]} */
        const roundReviewImages = [];
        let roundHasGeneratedImages = false;

        if (!hasStructuredToolCalls && xmlToolParse.malformedCount > 0) {
          butlerFailures.push("部分 <tool_call> 参数格式异常已被忽略");
        }

        for (const tc of effectiveToolCalls) {
          const fnName = tc.function?.name || "";

          if (fnName === "inspect_self" && this.selfInspector) {
            // inspect_self 原始返回值仅在当轮临时 loopMessages 内可见，用完即弃，绝不写入 messages 表或拼入后续轮次历史
            /** @type {Record<string, any>} */
            let inspectArgs = {};
            try {
              inspectArgs = JSON.parse(tc.function.arguments || "{}");
            } catch {
              inspectArgs = { action: "manifest" };
            }
            const inspectStart = Date.now();
            const inspectRes = this.selfInspector.inspect(inspectArgs, {
              userId: sessionUserId,
              now: this.nowFn(),
            });
            turnToolCalls.push({
              toolName: "inspect_self",
              durationMs: Math.max(0, Date.now() - inspectStart),
              status: inspectRes?.ok ? "ok" : "error",
              ...(typeof inspectArgs.action === "string" && inspectArgs.action.trim()
                ? { action: sanitizeLogText(inspectArgs.action, 40) }
                : {}),
              ...(typeof inspectArgs.query === "string"
                ? { queryLength: inspectArgs.query.trim().length }
                : {}),
            });
            toolResultMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: "inspect_self",
              content: JSON.stringify({
                ...inspectRes,
                stepHint,
              }),
            });
            continue;
          }

          if (fnName === "my_wake_schedule" && this.wakeLoop) {
            /** @type {Record<string, any>} */
            let scheduleArgs = {};
            try {
              scheduleArgs = JSON.parse(tc.function.arguments || "{}");
            } catch {
              scheduleArgs = { action: "status" };
            }
            const schedStart = Date.now();
            const scheduleRes = this.wakeLoop.handleSelfSchedule(scheduleArgs, {
              now: this.nowFn(),
              userId: sessionUserId,
            });
            turnToolCalls.push({
              toolName: "my_wake_schedule",
              durationMs: Math.max(0, Date.now() - schedStart),
              status: scheduleRes?.ok ? "ok" : "error",
              ...(typeof scheduleArgs.action === "string" && scheduleArgs.action.trim()
                ? { action: sanitizeLogText(scheduleArgs.action, 40) }
                : {}),
            });
            if (!scheduleRes.ok) {
              const dur = Math.max(0, Date.now() - schedStart);
              this.wakeLoop.recordError?.({
                at: this.nowFn(),
                scope: "my_wake_schedule",
                code: "WAKE_SCHEDULE_REJECTED",
                message: scheduleRes.error || "自排闹钟调用失败",
                durationMs: dur,
                userId: sessionUserId,
              });
            }
            toolResultMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: "my_wake_schedule",
              content: JSON.stringify({
                ...scheduleRes,
                stepHint,
                toneHint:
                  "日常正文里不要主动播报「下一跳定在几点/闹钟建好了/已新建排期」等系统腔（除非用户主动问起）。",
              }),
            });
            continue;
          }

          if (fnName !== "ask_butler" || !butlerEnabled || !this.butlerRunner) {
            const errLine = formatStructuredLog("chat-engine/tool-error", {
              eventId: effectiveEvent.eventId,
              channel: effectiveEvent.channel,
              sessionId: session.session_id,
              round: toolRound,
              tool: fnName || "unknown",
              code: "UNSUPPORTED_OR_DISABLED_TOOL",
              butlerEnabled,
              durationMs: 0,
              message: "主聊仅支持调用 ask_butler、my_wake_schedule 与 inspect_self 接口",
            });
            if (typeof this.logger?.error === "function") {
              this.logger.error(errLine);
            } else {
              console.error(errLine);
            }
            this.wakeLoop?.recordError?.({
              at: this.nowFn(),
              scope: "tool",
              code: "UNSUPPORTED_OR_DISABLED_TOOL",
              message: `工具 ${sanitizeLogText(fnName || "unknown", 40)} 未启用或不受支持`,
              durationMs: 0,
              userId: sessionUserId,
            });
            toolResultMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: fnName || "unknown",
              content: JSON.stringify({
                ok: false,
                stepHint,
                summary: "主聊仅支持调用 ask_butler、my_wake_schedule 与 inspect_self 接口。",
              }),
            });
            continue;
          }

          /** @type {Record<string, any>} */
          let parsedArgs = {};
          try {
            parsedArgs = JSON.parse(tc.function.arguments || "{}");
          } catch {
            parsedArgs = { task: String(tc.function.arguments || "") };
          }

          const normalizedArgs = normalizeButlerCallArgs(parsedArgs, cleanUserText);
          const activeBookCtx = resolveActiveBookContext({
            bookLibrary: this.bookLibrary,
            store: this.store,
          });
          const butlerStartedAt = Date.now();

          /** @type {import('../types.mjs').ButlerResult} */
          let butlerResult;
          const availableImageRefs = listAvailableImageRefs({
            config: currentRuntime.models?.imageGen,
            projectRoot: this.projectRoot,
            stickersDir,
            currentTurnRefIds: currentTurnImageRefIds,
            now: turnNow,
          });
          const workspaceIoRoot =
            typeof this.mcpBus?.getWorkspaceIoDir === "function"
              ? this.mcpBus.getWorkspaceIoDir()
              : resolveWorkspaceIoDirs(this.projectRoot).rootDir;
          const availableWorkspaceIo = getWorkspaceIoSummary(workspaceIoRoot, { limit: 12 });
          try {
            butlerResult = await this.butlerRunner.run({
              task: normalizedArgs.task,
              action: normalizedArgs.action,
              path: normalizedArgs.path,
              attachmentIds: normalizedArgs.attachmentIds,
              availableAttachments: fileAttachments,
              availableImageRefs,
              availableWorkspaceIo,
              ...(activeBookCtx?.summary ? { activeBookContext: activeBookCtx.summary } : {}),
              traceContext: {
                eventId: effectiveEvent.eventId,
                sessionId: session.session_id,
              },
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            butlerResult = {
              ok: false,
              summary: `后台查阅异常：${errMsg}`,
              outputFiles: [],
              toolCalls: [],
              error: errMsg,
            };
          }

          if (Array.isArray(butlerResult.toolCalls) && butlerResult.toolCalls.length > 0) {
            for (const tcEntry of butlerResult.toolCalls) {
              if (turnToolCalls.length < 40) {
                turnToolCalls.push(tcEntry);
              }
            }
          } else {
            const fallbackEntry = {
              toolName: "ask_butler",
              durationMs: Math.max(0, Date.now() - butlerStartedAt),
              status: butlerResult.ok ? "ok" : "error",
              ...(normalizedArgs.action ? { action: sanitizeLogText(normalizedArgs.action, 40) } : {}),
            };
            if (turnToolCalls.length < 40) {
              turnToolCalls.push(fallbackEntry);
            }
          }

          if (!butlerResult.ok) {
            const butlerDurMs = Math.max(0, Date.now() - butlerStartedAt);
            const rawErr = butlerResult.error || butlerResult.summary || "后台查阅失败";
            const isTimeout = /abort|timeout|timed\s*out|ETIMEDOUT|超时/i.test(rawErr);
            const errCode = isTimeout ? "BUTLER_TIMEOUT" : "BUTLER_FAILED";
            const errLine = formatStructuredLog("chat-engine/tool-error", {
              eventId: effectiveEvent.eventId,
              channel: effectiveEvent.channel,
              sessionId: session.session_id,
              round: toolRound,
              tool: "ask_butler",
              action: normalizedArgs.action || "",
              code: errCode,
              durationMs: butlerDurMs,
              message: rawErr,
            });
            if (typeof this.logger?.error === "function") {
              this.logger.error(errLine);
            } else {
              console.error(errLine);
            }
            this.wakeLoop?.recordError?.({
              at: this.nowFn(),
              scope: "butler",
              code: errCode,
              message: rawErr,
              durationMs: butlerDurMs,
              userId: sessionUserId,
            });
            butlerFailures.push(rawErr);
          }

          if (Array.isArray(butlerResult.outputFiles) && butlerResult.outputFiles.length > 0) {
            butlerOutputFiles.push(...butlerResult.outputFiles);
          }
          let callVisualAttached = false;
          const hasCallGeneratedImages =
            Array.isArray(butlerResult.generatedImages) && butlerResult.generatedImages.length > 0;
          if (hasCallGeneratedImages) {
            roundHasGeneratedImages = true;
            butlerGeneratedImages.push(...butlerResult.generatedImages);
            const visualSelfReviewEnabled =
              currentRuntime.models?.imageGen?.visualSelfReview !== false;
            if (visualSelfReviewEnabled) {
              const controlledGenDir = resolveGeneratedImagesDir(
                currentRuntime.models?.imageGen,
                this.projectRoot,
                stickersDir
              );
              const privateDirs = collectProtectedPrivatePaths(
                currentRuntime.privateWorkspace,
                this.projectRoot
              );
              /** @type {import('../types.mjs').MediaAttachment[]} */
              const reviewAttachments = [];
              for (const g of butlerResult.generatedImages) {
                if (!g?.path) continue;
                if (privateDirs.length > 0 && isPathInsidePrivateWorkspace(g.path, privateDirs)) {
                  continue;
                }
                const verified = verifyGeneratedImagePath(g.path, controlledGenDir);
                if (!verified.ok) continue;
                reviewAttachments.push({
                  type: "image",
                  kind: "image",
                  localPath: verified.resolvedPath,
                  mimeType: verified.mime,
                  fileName: verified.fileName,
                  ephemeralImage: true,
                });
              }
              if (reviewAttachments.length > 0) {
                const encodedReview = loadEphemeralImages(
                  /** @type {import('../types.mjs').InboundEvent} */ ({
                    eventId: effectiveEvent.eventId,
                    channel: effectiveEvent.channel,
                    channelChatId: effectiveEvent.channelChatId,
                    userId: effectiveEvent.userId,
                    text: "",
                    timestamp: turnNow,
                    attachments: reviewAttachments,
                  }),
                  this.logger
                );
                if (encodedReview.images.length > 0) {
                  roundReviewImages.push(...encodedReview.images);
                  callVisualAttached = true;
                }
              }
            }
          }

          toolResultMessages.push({
            role: "tool",
            tool_call_id: tc.id,
            name: "ask_butler",
            content: JSON.stringify({
              ok: butlerResult.ok,
              stepHint,
              summary: butlerResult.summary,
              error: butlerResult.ok ? undefined : butlerResult.error,
              outputFiles: (butlerResult.outputFiles || []).map((f) => ({
                fileName: f.fileName,
                size: f.size,
              })),
              generatedImages: (butlerResult.generatedImages || []).map((g) => ({
                fileName: g.fileName,
                mime: g.mime,
                sizeBytes: g.sizeBytes,
              })),
              ...(hasCallGeneratedImages
                ? {
                    visualAttached: callVisualAttached,
                    ...(!callVisualAttached
                      ? {
                          visualNotice:
                            "未附带成图视觉画面，严禁把提示词细节当成已看到的成图效果去描述，请如实说明画面细节还需对方替着看。",
                        }
                      : {}),
                  }
                : {}),
            }),
          });
        }

        const assistantContentForFollowUp =
          stripToolCalls(stripThinking(llmRes.content || "")) || null;

        // 临时拼接二次主聊推理（达上限后不再携带 tools，防止无限递归），返回后立即丢弃，绝不落库
        const baseLoopMessages = [
          ...loopMessages,
          {
            role: /** @type {'assistant'} */ ("assistant"),
            content: assistantContentForFollowUp,
            tool_calls: effectiveToolCalls,
          },
          ...toolResultMessages,
        ];

        // 若后台查阅失败，向当轮二次推理显式注入诚实报错系统提示，绝不隐瞒或假装已完成
        if (butlerFailures.length > 0) {
          baseLoopMessages.push({
            role: "system",
            content: `（系统诚实提示：刚才后台查阅失败，原因：${butlerFailures.join("；")}。请用自己的自然第一人称口吻如实告知用户这次没查成或没看成，绝不要隐瞒、瞎编或假装已经完成，也严禁说出内部工程词。）`,
          });
        }

        if (roundHasGeneratedImages && roundReviewImages.length === 0) {
          generatedVisualAttached = false;
          baseLoopMessages.push({
            role: "system",
            content:
              "（系统提示：本次生成/编辑的图片未附带视觉画面（visualAttached: false），严禁把提示词细节当成已经看到的成图效果去描述，请如实说明画面细节还需对方替着看。）",
          });
        }

        if (roundReviewImages.length > 0) {
          /** @type {import('../types.mjs').PromptMessage} */
          const transientVisualReviewMsg = {
            role: "user",
            content: [
              {
                type: "text",
                text: "（系统附带：这是刚才生成的成图画面，仅本轮临时供你目视核对，绝不落盘。请如实根据真实画面回应对方，不要编造画面里没有的细节。）",
              },
              ...roundReviewImages.map((img) => ({
                type: /** @type {'image_url'} */ ("image_url"),
                image_url: { url: img.dataUrl },
              })),
            ],
          };
          loopMessages = [...baseLoopMessages, transientVisualReviewMsg];
        } else {
          loopMessages = baseLoopMessages;
        }

        guard = createStreamGuard({
          onTyping: callbacks.onTyping,
          onCleanChunk: callbacks.onCleanChunk,
        });

        try {
          llmRes = await this.llmRouter.streamComplete("chat", loopMessages, {
            ...(toolRound < MAX_CHAT_TOOL_ROUNDS ? { tools: chatTools } : {}),
            onRawChunk: (delta) => guard.push(delta),
          });
          if (roundReviewImages.length > 0) {
            generatedVisualAttached = true;
          }
        } catch (followUpErr) {
          if (roundReviewImages.length > 0 && isMultimodalUnsupportedError(followUpErr)) {
            this.logger.warn(
              `[chat-engine] Chat model rejected generated-image visual review; degrading to visualAttached=false: ${followUpErr instanceof Error ? followUpErr.message : String(followUpErr)}`
            );
            generatedVisualAttached = false;
            const degradedToolMessages = toolResultMessages.map((tm) => {
              if (tm.name !== "ask_butler" || typeof tm.content !== "string") return tm;
              try {
                const parsed = JSON.parse(tm.content);
                if (Array.isArray(parsed?.generatedImages) && parsed.generatedImages.length > 0) {
                  parsed.visualAttached = false;
                  parsed.visualNotice =
                    "当前对话模型不支持多模态目视回看，未附带成图视觉画面，严禁把提示词细节当成已看到的成图效果去描述，请如实说明画面细节还需对方替着看。";
                  return { ...tm, content: JSON.stringify(parsed) };
                }
              } catch {
                // ignore
              }
              return tm;
            });
            loopMessages = [
              ...baseLoopMessages.slice(0, baseLoopMessages.length - toolResultMessages.length - (butlerFailures.length > 0 ? 1 : 0)),
              ...degradedToolMessages,
              ...(butlerFailures.length > 0
                ? [
                    {
                      role: /** @type {'system'} */ ("system"),
                      content: `（系统诚实提示：刚才后台查阅失败，原因：${butlerFailures.join("；")}。请用自己的自然第一人称口吻如实告知用户这次没查成或没看成，绝不要隐瞒、瞎编或假装已经完成，也严禁说出内部工程词。）`,
                    },
                  ]
                : []),
              {
                role: /** @type {'system'} */ ("system"),
                content:
                  "（系统提示：当前对话模型不支持多模态目视回看，本次生成/编辑的图片未附带视觉画面（visualAttached: false），严禁把提示词细节当成已经看到的成图效果去描述，请如实说明画面细节还需对方替着看。）",
              },
            ];
            guard = createStreamGuard({
              onTyping: callbacks.onTyping,
              onCleanChunk: callbacks.onCleanChunk,
            });
            llmRes = await this.llmRouter.streamComplete("chat", loopMessages, {
              ...(toolRound < MAX_CHAT_TOOL_ROUNDS ? { tools: chatTools } : {}),
              onRawChunk: (delta) => guard.push(delta),
            });
          } else {
            throw followUpErr;
          }
        }
      }

      let action = guard.finalize();
      const finalXmlToolParse = parseXmlToolCalls(llmRes.content || "");
      const hasUnresolvedXmlToolCall =
        (!ranToolLoop && lastXmlToolParse.hasToolCallMarkup) ||
        finalXmlToolParse.hasToolCallMarkup;

      if (hasUnresolvedXmlToolCall) {
        const cleanBody = stripToolCalls(action.text || "");
        const shouldDegradeNotice =
          !cleanBody ||
          action.type === "silent" ||
          (!ranToolLoop && lastXmlToolParse.malformedCount > 0) ||
          finalXmlToolParse.malformedCount > 0 ||
          finalXmlToolParse.hasToolCallMarkup;
        if (shouldDegradeNotice) {
          const rawContentStr = String(llmRes.content || "");
          const stage = ranToolLoop ? "post_tool_loop" : "initial_reply";
          const markupType = /<\s*\/?\s*[|｜]\s*DSML\s*[|｜]/i.test(rawContentStr)
            ? "dsml"
            : "xml";
          const activeParse = ranToolLoop ? finalXmlToolParse : lastXmlToolParse;
          const errLine = formatStructuredLog("chat-engine/unresolved-tool-markup", {
            event: "unresolved_tool_markup",
            eventId: effectiveEvent.eventId,
            channel: effectiveEvent.channel,
            sessionId: session.session_id,
            stage,
            ranToolLoop,
            toolRounds: toolRound,
            maxToolRounds: MAX_CHAT_TOOL_ROUNDS,
            rawLength: rawContentStr.length,
            cleanLength: cleanBody.length,
            actionType: action.type,
            markupType,
            parsedToolCount: activeParse.toolCalls.length,
            parsedTools: activeParse.toolCalls.map((tc) => tc.function?.name || "unknown"),
            malformedCount: activeParse.malformedCount,
          });
          if (typeof this.logger?.error === "function") {
            this.logger.error(errLine);
          } else {
            console.error(errLine);
          }
          this.wakeLoop?.recordError?.({
            at: this.nowFn(),
            scope: "chat-engine",
            code: "UNRESOLVED_TOOL_MARKUP",
            message: `阶段 ${stage} 触发无工具收尾重推（标记=${markupType}，轮次=${toolRound}，rawLength=${rawContentStr.length}）`,
            durationMs: 0,
            userId: sessionUserId,
          });

          // 禁代笔铁律：严禁拼接冒充助手口吻的硬编码文案；
          // 剥掉 tools 后注入客观短事实再推理一轮，由她本人开口；仅当二次推理仍失败/无正文时才发系统提示条。
          const objectiveFactPrompt =
            toolRound >= MAX_CHAT_TOOL_ROUNDS
              ? `（客观事实：本轮已执行 ${toolRound}/${MAX_CHAT_TOOL_ROUNDS} 步工具调用，达到本轮上限，无法再继续调用工具。请直接用你自己的话如实告诉对方当前查到或没查到的情况，不要再输出任何工具调用标记。）`
              : `（客观事实：刚才的工具调用标记格式异常，未能成功执行。请直接用你自己的话如实告诉对方这件事没调成，不要再输出任何工具调用标记。）`;
          /** @type {import('../types.mjs').PromptMessage[]} */
          const finalRecoveryMessages = [
            ...loopMessages,
            ...(cleanBody
              ? [{ role: /** @type {'assistant'} */ ("assistant"), content: cleanBody }]
              : []),
            { role: /** @type {'system'} */ ("system"), content: objectiveFactPrompt },
          ];
          const recoveryGuard = createStreamGuard({
            onTyping: callbacks.onTyping,
            onCleanChunk: callbacks.onCleanChunk,
          });
          let recoveredOk = false;
          try {
            const recoveryRes = await this.llmRouter.streamComplete("chat", finalRecoveryMessages, {
              onRawChunk: (delta) => recoveryGuard.push(delta),
            });
            const recoveryAction = recoveryGuard.finalize();
            const recoveryClean = stripToolCalls(recoveryAction.text || "").trim();
            if (recoveryAction.type !== "silent" && recoveryClean) {
              llmRes = recoveryRes;
              action = {
                ...recoveryAction,
                text: recoveryClean,
              };
              recoveredOk = true;
            }
          } catch (recoveryErr) {
            this.logger.warn(
              `[chat-engine] No-tool recovery round failed: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`
            );
          }

          if (!recoveredOk) {
            action = {
              type: "system",
              text: "当前对话服务未能完成本次回复，请稍后重试。",
            };
          }
        }
      }
      const replyAt = this.nowFn();
      const promptTokens = llmRes.usage?.prompt_tokens ?? null;

      // 5.9 系统提示条（仅主聊模型彻底失联/二次收尾仍失败时）：严禁伪装为助手气泡落盘
      if (action.type === "system") {
        if (callbacks.send) {
          await callbacks.send(workingEvent.channelChatId, action);
        }
        this.store.markEventDone(effectiveEvent.eventId, this.nowFn());
        return {
          status: "system_notice",
          sessionId: session.session_id,
          rolledOver: rolloverResult.rolledOver,
          rolloverReason: rolloverResult.reason,
          action,
          promptTokens,
        };
      }

      // 6. 静默回合零痕迹：不向前端发送气泡/typing，且撤回本轮前置落库的用户消息，不在 agent.sqlite 留下残影
      if (action.type === "silent") {
        this.store.deleteMessagesByEventId(effectiveEvent.eventId);
        this.store.markEventDone(event.eventId, this.nowFn());
        return {
          status: "silent",
          sessionId: session.session_id,
          rolledOver: rolloverResult.rolledOver,
          rolloverReason: rolloverResult.reason,
          action,
          promptTokens,
        };
      }

      // 6.5 白名单目录表情包 / 配图解析（支持 [sticker: 名字] 并向下兼容 [img: 名字]，容忍外层反引号）：
      //     严格按白名单库 ID/名称或精确文件名匹配，严禁越权路径；生成明确白名单命中与发送回执
      const rawModelOutput = String(llmRes.content || "");
      const hasInlineStickerTag = Boolean(
        action.text && /`?\[(?:sticker|img)\s*[:：]/i.test(action.text)
      );
      /** @type {string | null} */
      let stickerRequestedName = action.requestedSticker || null;
      let stickerWhitelistHit = false;
      if (action.requestedSticker || hasInlineStickerTag) {
        let matchedSticker = null;
        if (hasInlineStickerTag && action.text) {
          const stickerRes = extractAndResolveStickerTag(action.text, stickersDir);
          action.text = stickerRes.cleanText;
          if (!stickerRequestedName && stickerRes.requestedName) {
            stickerRequestedName = stickerRes.requestedName;
          }
          matchedSticker = stickerRes.sticker;
        }
        if (!matchedSticker && action.requestedSticker) {
          matchedSticker = resolveSticker(action.requestedSticker, stickersDir);
        }
        if (matchedSticker) {
          stickerWhitelistHit = true;
          action.imagePath = matchedSticker.filePath;
          action.imageName = matchedSticker.fileName;
          action.imageUrl = `/api/stickers/${encodeURIComponent(matchedSticker.id)}`;
          action.imageMimeType = matchedSticker.mimeType;
          action.isSticker = true;
          action.stickerId = matchedSticker.id;
          action.stickerName = matchedSticker.name;
          action.stickerReceipt = {
            requested: stickerRequestedName || matchedSticker.name,
            matched: true,
            delivered: false,
            stickerId: matchedSticker.id,
            stickerName: matchedSticker.name,
          };
          if (!action.text && action.type === "text") {
            action.type = "image";
          }
        } else if (stickerRequestedName) {
          action.stickerReceipt = {
            requested: stickerRequestedName,
            matched: false,
            delivered: false,
            reason: "未命中白名单表情库",
          };
          this._pushPendingDeliveryReceipt(
            sessionUserId,
            `上一轮表情包「${stickerRequestedName}」未命中白名单表情库，未发出`
          );
        }
        delete action.requestedSticker;
      }

      // 7. 当 stream-guard 判为 voice 时，先调用 Fish Audio S3 合成 .opus 音频，再向通道投递；
      //    未开启 TTS / 无 Key / 合成失败或超时时，优雅回退为发送清洗后的纯文本消息，并记录诚实降级提示
      /** @type {number | null} */
      let resolvedVoiceSpeed = null;
      /** @type {'explicit' | 'tier' | 'style_offset' | 'default' | null} */
      let resolvedVoiceSpeedSource = null;
      /** @type {string | null} */
      let resolvedFishTag = null;
      /** @type {number} */
      let resolvedInlineCueCount =
        typeof action.inlineCueCount === "number" && Number.isFinite(action.inlineCueCount)
          ? Math.max(0, Math.trunc(action.inlineCueCount))
          : 0;
      /** @type {string | null} */
      let resolvedTtsPrefix = null;
      if (action.type === "voice") {
        let ttsResult = null;
        let ttsFailReason = "";
        let ttsWasDisabled = false;
        const voiceSpeedOpts = {
          ...(action.voiceSpeedOverride !== undefined
            ? { voiceSpeedOverride: action.voiceSpeedOverride }
            : {}),
          ...(action.voiceSpeedTier ? { voiceSpeedTier: action.voiceSpeedTier } : {}),
          ...(typeof action.ttsInputText === "string" && action.ttsInputText.trim()
            ? { ttsInputText: action.ttsInputText }
            : {}),
          ...(typeof action.inlineCueCount === "number"
            ? { inlineCueCount: action.inlineCueCount }
            : {}),
        };
        if (action.text && this.ttsPipeline) {
          try {
            if (typeof this.ttsPipeline.synthesizeWithStatus === "function") {
              const status = await this.ttsPipeline.synthesizeWithStatus(
                action.text,
                action.voiceStyle,
                voiceSpeedOpts
              );
              if (status.ok) {
                ttsResult = status.result;
              } else {
                ttsWasDisabled = Boolean(status.disabled);
                ttsFailReason = status.reason || "Fish Audio TTS 合成失败";
              }
            } else {
              ttsResult = await this.ttsPipeline.synthesize(
                action.text,
                action.voiceStyle,
                voiceSpeedOpts
              );
              if (!ttsResult) {
                ttsFailReason = "Fish Audio TTS 合成失败";
              }
            }
          } catch (err) {
            ttsFailReason = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `[chat-engine] TTS synthesize threw, falling back to plain text: ${ttsFailReason}`
            );
          }
        }
        // 内部 TTS 专用文本绝不外泄到出站消息体
        delete action.ttsInputText;
        if (ttsResult) {
          action.type = "voice";
          action.audioId = ttsResult.audioId;
          action.audioUrl = `/api/audio/${ttsResult.audioId}`;
          action.audioMimeType = ttsResult.mimeType;
          action.filePath = ttsResult.filePath;
          action.fileName = ttsResult.audioId;
          if (typeof ttsResult.durationMs === "number" && ttsResult.durationMs > 0) {
            action.audioDurationMs = Math.round(ttsResult.durationMs);
          }
          if (typeof ttsResult.speed === "number" && Number.isFinite(ttsResult.speed)) {
            resolvedVoiceSpeed = ttsResult.speed;
            action.voiceSpeed = ttsResult.speed;
          }
          if (ttsResult.speedSource) {
            resolvedVoiceSpeedSource = ttsResult.speedSource;
            action.voiceSpeedSource = ttsResult.speedSource;
          }
          if (ttsResult.fishTag) {
            resolvedFishTag = ttsResult.fishTag;
          }
          if (typeof ttsResult.inlineCueCount === "number" && Number.isFinite(ttsResult.inlineCueCount)) {
            resolvedInlineCueCount = Math.max(0, Math.trunc(ttsResult.inlineCueCount));
            action.inlineCueCount = resolvedInlineCueCount;
          }
          const rawPrefix =
            typeof ttsResult.ttsPrefix === "string" && ttsResult.ttsPrefix
              ? ttsResult.ttsPrefix
              : String(ttsResult.ttsText || "").slice(0, 48);
          resolvedTtsPrefix = rawPrefix ? sanitizeLogText(rawPrefix, 48) : null;
          this.logger.info(
            formatStructuredLog("chat-engine/tts", {
              eventId: effectiveEvent.eventId,
              voiceStyle: action.voiceStyle || "natural",
              fishTag: resolvedFishTag,
              inlineCueCount: resolvedInlineCueCount,
              ttsPrefix: resolvedTtsPrefix,
              voiceSpeed: resolvedVoiceSpeed,
              voiceSpeedSource: resolvedVoiceSpeedSource,
              durationMs: action.audioDurationMs ?? null,
            })
          );
        } else {
          action.type = "text";
          if (!ttsWasDisabled && ttsFailReason) {
            action.degradedFromVoice = true;
            action.degradeReason = ttsFailReason;
            this._pushPendingHonestNotice(
              sessionUserId,
              `上一条语音回复因 Fish Audio TTS 合成失败（${ttsFailReason}）已降级为纯文本发出，若对方问起或需要说明请如实告知`
            );
          }
        }
      }

      // 7.5 若 ask_butler 产出了结果文件，严格校验位于受控输出目录且严禁来自 privateWorkspace 后挂载至出站 action
      if (butlerOutputFiles.length > 0) {
        const rawOutDir = currentRuntime.butler?.outputDir || "./data/butler-out";
        const controlledOutDir = path.isAbsolute(rawOutDir)
          ? rawOutDir
          : path.resolve(this.projectRoot, rawOutDir);
        const workspaceIoRoot =
          typeof this.mcpBus?.getWorkspaceIoDir === "function"
            ? this.mcpBus.getWorkspaceIoDir()
            : resolveWorkspaceIoDirs(this.projectRoot).rootDir;
        const controlledPackedDir = path.join(workspaceIoRoot, "packed");
        const privateDirs = collectProtectedPrivatePaths(
          currentRuntime.privateWorkspace,
          this.projectRoot
        );
        /** @type {import('../types.mjs').ButlerOutputFile[]} */
        const verifiedFiles = [];
        for (const f of butlerOutputFiles) {
          if (privateDirs.length > 0 && isPathInsidePrivateWorkspace(f.filePath, privateDirs)) {
            this.logger.warn(
              `[chat-engine] Blocked private workspace file from outbound delivery: ${f.filePath}`
            );
            continue;
          }
          const check = resolveControlledOutputPath(f.filePath, controlledOutDir);
          if (check.ok) {
            verifiedFiles.push({
              filePath: check.resolvedPath,
              fileName: f.fileName || check.fileName,
              fileId: check.fileId,
              fileUrl: `/api/attachments/out/${encodeURIComponent(check.fileId)}`,
              mimeType: f.mimeType || check.mimeType,
              size: check.size,
            });
            continue;
          }
          const packedCheck = verifyPackedArchivePath(f.filePath, controlledPackedDir);
          if (packedCheck.ok) {
            verifiedFiles.push({
              filePath: packedCheck.resolvedPath,
              fileName: f.fileName || packedCheck.fileName,
              fileId: packedCheck.fileId,
              fileUrl: `/api/attachments/packed/${encodeURIComponent(packedCheck.fileId)}`,
              mimeType: packedCheck.mimeType,
              size: packedCheck.size,
            });
          }
        }
        if (verifiedFiles.length > 0) {
          action.outputFiles = verifiedFiles;
          if (action.type !== "voice") {
            const primary = verifiedFiles[0];
            action.filePath = primary.filePath;
            action.fileName = primary.fileName;
            action.fileId = primary.fileId;
            action.fileUrl = primary.fileUrl;
            action.fileMimeType = primary.mimeType;
            if (!action.text && action.type === "text") {
              action.type = "file";
            }
          }
        }
      }

      // 7.6 若 ask_butler 产出了受控生成图片，经 generated-images 目录 realpathSync 二次校验后映射为普通图片出站（绝不走表情包白名单，不复用 /api/stickers/:id）
      const imageGenLedgerPath = resolveImageGenLedgerPath(
        currentRuntime.models?.imageGen,
        this.projectRoot,
        stickersDir
      );
      /** @type {import('../types.mjs').ButlerGeneratedImage[]} */
      const verifiedGeneratedImages = [];
      if (butlerGeneratedImages.length > 0) {
        const controlledGenDir = resolveGeneratedImagesDir(
          currentRuntime.models?.imageGen,
          this.projectRoot,
          stickersDir
        );
        const privateDirs = collectProtectedPrivatePaths(
          currentRuntime.privateWorkspace,
          this.projectRoot
        );
        for (const img of butlerGeneratedImages) {
          if (!img || !img.path) continue;
          if (privateDirs.length > 0 && isPathInsidePrivateWorkspace(img.path, privateDirs)) {
            this.logger.warn(
              `[chat-engine] Blocked private workspace image from outbound delivery: ${img.path}`
            );
            if (img.ledgerId) {
              updateImageGenLedgerOutbound(imageGenLedgerPath, img.ledgerId, effectiveEvent.channel || "outbound", {
                status: "blocked",
                reason: "位于受保护私有目录，已拦截外发",
                at: this.nowFn(),
              });
            }
            continue;
          }
          const check = verifyGeneratedImagePath(img.path, controlledGenDir);
          if (check.ok) {
            verifiedGeneratedImages.push({
              path: check.resolvedPath,
              mime: check.mime,
              sizeBytes: check.sizeBytes,
              fileName: check.fileName,
              imageUrl: `/api/attachments/generated/${encodeURIComponent(check.fileName)}`,
              ...(img.ledgerId ? { ledgerId: img.ledgerId } : {}),
              ...(img.mode ? { mode: img.mode } : {}),
            });
          } else {
            this.logger.warn(
              `[chat-engine] Blocked generated image outside controlled directory: ${check.error}`
            );
            if (img.ledgerId) {
              updateImageGenLedgerOutbound(imageGenLedgerPath, img.ledgerId, effectiveEvent.channel || "outbound", {
                status: "blocked",
                reason: check.error,
                at: this.nowFn(),
              });
            }
          }
        }
        if (verifiedGeneratedImages.length > 0) {
          const primaryImg = verifiedGeneratedImages[0];
          action.generatedImages = verifiedGeneratedImages;
          action.imagePath = primaryImg.path;
          action.imageName = primaryImg.fileName;
          action.imageUrl = primaryImg.imageUrl;
          action.imageMimeType = primaryImg.mime;
          action.isGeneratedImage = true;
          action.mediaKind = "image";
          action.isSticker = false;
          action.visualAttached = generatedVisualAttached;
          delete action.stickerId;
          delete action.stickerName;
          if (!action.text && action.type === "text") {
            action.type = "image";
          }
        }
      }

      // 8. 干净落盘：仅存干净口语正文（严禁写入任何工具调用、后台日志或原始文档正文）；
      //    用户消息已在推理前按 event_id 幂等前置落库，此处同样按 event_id 幂等写入助手回复，防崩溃重放重复落库
      const assistantAlreadyPersisted = this.store.hasMessageForEvent(
        effectiveEvent.eventId,
        "assistant"
      );
      this.store.appendMessage(session.session_id, "user", cleanUserText, turnNow, {
        eventId: effectiveEvent.eventId,
      });
      if (verifiedGeneratedImages.length > 0) {
        const genMarkers = verifiedGeneratedImages
          .map((g) => `[生成图片：${g.imageUrl}]`)
          .join("\n");
        const persistedBody = action.text ? `${action.text}\n${genMarkers}` : genMarkers;
        this.store.appendMessage(session.session_id, "assistant", persistedBody, replyAt, {
          eventId: effectiveEvent.eventId,
        });
      } else if (action.text) {
        this.store.appendMessage(session.session_id, "assistant", action.text, replyAt, {
          eventId: effectiveEvent.eventId,
        });
      } else if (action.stickerName || action.imageName) {
        this.store.appendMessage(
          session.session_id,
          "assistant",
          `[表情包：${action.stickerName || action.imageName}]`,
          replyAt,
          { eventId: effectiveEvent.eventId }
        );
      } else if (action.fileName && action.type === "file") {
        this.store.appendMessage(
          session.session_id,
          "assistant",
          `[发送了文件：${action.fileName}]`,
          replyAt,
          { eventId: effectiveEvent.eventId }
        );
      }

      // 若本轮 Depth-2 递入了可自然带一嘴的惦记事项，推进其状态机（1次入冷却，2次自动归档）
      for (const note of mentionableLingering) {
        this.store.markLingeringNoteMentioned(note.id, replyAt);
      }

      // 严格使用 API 返回的 usage.prompt_tokens 更新 last_prompt_tokens
      const updatedSession = this.store.updateSessionMetrics(session.session_id, {
        promptTokens,
        incrementTurn: !assistantAlreadyPersisted,
        now: replyAt,
      });

      // 达到 100 轮硬上限时立刻提取并标记 pending_seal（等下次消息才切窗，绝不空转）
      if (updatedSession) {
        await this.rollover.handlePostTurn(updatedSession, currentRuntime.rollover);
      }

      // 9. 出站发送（并更新表情包与生成图发送回执）
      let sendErr = null;
      if (callbacks.send) {
        try {
          await callbacks.send(event.channelChatId, action);
        } catch (err) {
          sendErr = err;
        }
      }
      if (verifiedGeneratedImages.length > 0) {
        const ch = effectiveEvent.channel === "feishu" ? "feishu" : "webchat";
        const otherCh = ch === "feishu" ? "webchat" : "feishu";
        const receipts = Array.isArray(action.generatedImageReceipts)
          ? action.generatedImageReceipts
          : [];
        for (const gImg of verifiedGeneratedImages) {
          if (!gImg.ledgerId) continue;
          const matchedReceipt = receipts.find(
            (r) =>
              (r.ledgerId && r.ledgerId === gImg.ledgerId) ||
              (r.fileName && r.fileName === gImg.fileName && r.channel === ch)
          );
          if (matchedReceipt) {
            updateImageGenLedgerOutbound(imageGenLedgerPath, gImg.ledgerId, ch, {
              status: matchedReceipt.status,
              ...(matchedReceipt.reason ? { reason: matchedReceipt.reason } : {}),
              at: this.nowFn(),
            });
          } else if (sendErr) {
            updateImageGenLedgerOutbound(imageGenLedgerPath, gImg.ledgerId, ch, {
              status: "failed",
              reason: sendErr instanceof Error ? sendErr.message : String(sendErr),
              at: this.nowFn(),
            });
          } else if (callbacks.send) {
            updateImageGenLedgerOutbound(imageGenLedgerPath, gImg.ledgerId, ch, {
              status: "sent",
              at: this.nowFn(),
            });
          } else {
            updateImageGenLedgerOutbound(imageGenLedgerPath, gImg.ledgerId, ch, {
              status: "skipped",
              reason: "无出站投递回调",
              at: this.nowFn(),
            });
          }
          updateImageGenLedgerOutbound(imageGenLedgerPath, gImg.ledgerId, otherCh, {
            status: "skipped",
            reason: ch === "feishu" ? "当前为飞书会话" : "当前为 WebChat 会话",
            at: this.nowFn(),
          });
        }
      }
      if (sendErr) {
        throw sendErr;
      }
      if (action.stickerReceipt && action.stickerReceipt.matched) {
        if (action.stickerReceipt.delivered === false && !action.stickerReceipt.reason) {
          // 通道未报错即视为已成功送达（FeishuChannel 若被拦截会写入 delivered=false + reason）
          action.stickerReceipt.delivered = true;
        }
        if (action.stickerReceipt.delivered) {
          this._pushPendingDeliveryReceipt(
            sessionUserId,
            `上一轮表情包「${action.stickerReceipt.stickerName || action.stickerReceipt.requested}」已成功发出`
          );
        } else {
          this._pushPendingDeliveryReceipt(
            sessionUserId,
            `上一轮表情包「${action.stickerReceipt.stickerName || action.stickerReceipt.requested}」发送失败（${action.stickerReceipt.reason || "通道拦截或异常"}）`
          );
        }
      }

      // 9.2 只读留证日志：正文出现「我现在去看 / 读一眼 / 再听一条」等承诺动作但本轮未调用工具时仅记一行脱敏日志（不拦截、不改行为）
      if (!ranToolLoop && action.text) {
        const promiseHit = detectUnactedToolPromise(action.text);
        if (promiseHit.matched) {
          const promiseLine = formatStructuredLog("chat-engine/unacted-promise", {
            eventId: effectiveEvent.eventId,
            channel: effectiveEvent.channel,
            sessionId: session.session_id,
            toolRounds: toolRound,
            ranToolLoop: false,
            phrase: promiseHit.phrase,
            replyChars: action.text.length,
          });
          if (typeof /** @type {any} */ (this.logger)?.info === "function") {
            /** @type {any} */ (this.logger).info(promiseLine);
          } else if (typeof /** @type {any} */ (this.logger)?.log === "function") {
            /** @type {any} */ (this.logger).log(promiseLine);
          } else {
            console.log(promiseLine);
          }
        }
      }

      // 9.5 记录本轮结构化诊断观测元数据（供 Part 2「聊诊一体」WebUI 展示）
      const personaStaticChars = this.staticPrefixMessages.reduce(
        (sum, m) => sum + (typeof m.content === "string" ? m.content.length : 0),
        0
      );
      const memoryChars = depth2MemoryChars;
      const depth2MsgContent =
        typeof depth2InsertedAt === "number" &&
        typeof promptMessages[depth2InsertedAt]?.content === "string"
          ? /** @type {string} */ (promptMessages[depth2InsertedAt].content)
          : "";
      const externalInjectChars = Math.max(0, depth2MsgContent.length - memoryChars);
      const historyChars = historyRows.reduce((sum, m) => sum + String(m.content || "").length, 0);
      const diagnostics = {
        eventId: effectiveEvent.eventId,
        sessionId: session.session_id,
        channel: effectiveEvent.channel,
        timestamp: replyAt,
        sticker: {
          requested: stickerRequestedName,
          whitelistHit: stickerWhitelistHit,
          delivered: action.stickerReceipt ? action.stickerReceipt.delivered : null,
          reason: action.stickerReceipt?.reason || null,
        },
        outboundCleaning: {
          rawLength: rawModelOutput.length,
          cleanLength: (action.text || "").length,
          hadThinking: /<think\b|<\/think>/i.test(rawModelOutput),
          hadToolCallMarkup: Boolean(
            hasUnresolvedXmlToolCall || lastXmlToolParse.hasToolCallMarkup
          ),
          ranToolLoop: Boolean(ranToolLoop),
          hadStickerTag: Boolean(stickerRequestedName),
          hadVoiceTag: Boolean(action.voiceStyle),
          voiceStyle: action.voiceStyle || null,
          fishTag: resolvedFishTag,
          inlineCueCount: resolvedInlineCueCount,
          ttsPrefix: resolvedTtsPrefix,
          voiceSpeed: resolvedVoiceSpeed,
          voiceSpeedSource: resolvedVoiceSpeedSource,
        },
        toolCalls: turnToolCalls,
        inboundAudio: {
          acousticNote: effectiveEvent.acousticNote || null,
          acousticFeatures: Array.isArray(effectiveEvent.acousticFeatures)
            ? [...effectiveEvent.acousticFeatures]
            : [],
        },
        promptCharCounts: {
          personaStaticChars,
          memoryChars,
          externalInjectChars,
          historyChars,
          currentUserChars: currentTurnUserText.length,
        },
      };
      this._recordDiagnostics(diagnostics);
      if (this.snapshotStore && typeof this.snapshotStore.patchChatByEventId === "function") {
        this.snapshotStore.patchChatByEventId(effectiveEvent.eventId, {
          outboundCleaning: diagnostics.outboundCleaning,
        });
      }

      // 10. 仅在回复发送完成后才把事件置为 done（中途崩溃可被重放恢复）
      this.store.markEventDone(event.eventId, this.nowFn());

      return {
        status: "handled",
        sessionId: session.session_id,
        rolledOver: rolloverResult.rolledOver,
        rolloverReason: rolloverResult.reason,
        action,
        promptTokens,
        diagnostics,
      };
      } finally {
        if (trackedWakeChatTurn && typeof this.wakeLoop?.endChatTurn === "function") {
          this.wakeLoop.endChatTurn(sessionUserId);
        }
      }
      });
    } catch (err) {
      if (claim.attempts >= this.maxEventAttempts) {
        try {
          this.store.markEventDead(event.eventId, this.nowFn());
          this.logger.error(
            `[chat-engine] Event ${event.eventId} exceeded maxAttempts (${claim.attempts}/${this.maxEventAttempts}) on failure; marked dead`
          );
        } catch {
          // ignore
        }
      }
      throw err;
    } finally {
      clearInterval(leaseTimer);
      this._activeTurns = Math.max(0, this._activeTurns - 1);
      if (this._activeTurns === 0) {
        this._notifyIdleWaiters();
      }
    }
  }

  /**
   * 手动封存当前会话并开启新会话（串行排队，避免与在途入站消息并发冲突）
   * @param {string} [userId]
   * @param {{ inheritTail?: boolean }} [opts]
   * @returns {Promise<{
   *   session: import('../types.mjs').SessionRecord,
   *   rolledOver: boolean,
   *   reason: string,
   *   previousSessionId?: string,
   *   inheritedCount: number,
   *   messages: import('../types.mjs').MessageRecord[]
   * }>}
   */
  async manualRollover(userId = this.staticConfig.userId, opts = {}) {
    return this._enqueueForUser(userId, async () => {
      const runtime = this.getRuntimeConfig();
      const result = await this.rollover.manualRollover(
        userId,
        runtime.rollover,
        { inheritTail: opts.inheritTail !== false },
        this.nowFn()
      );
      const messages = this.store.getSessionMessages(result.session.session_id);
      return { ...result, messages };
    });
  }

  /**
   * 清空当前活跃会话的历史消息（保留当前 session_id 不变）
   * @param {string} [userId]
   * @returns {Promise<{
   *   cleared: boolean,
   *   deletedCount: number,
   *   session: import('../types.mjs').SessionRecord | null,
   *   messages: import('../types.mjs').MessageRecord[]
   * }>}
   */
  async clearCurrentSessionMessages(userId = this.staticConfig.userId) {
    return this._enqueueForUser(userId, async () => {
      const current = this.store.getCurrentSession(userId);
      if (!current) {
        return {
          cleared: false,
          deletedCount: 0,
          session: null,
          messages: [],
        };
      }
      const { deletedCount, session } = this.store.clearSessionMessages(
        current.session_id,
        this.nowFn()
      );
      return {
        cleared: true,
        deletedCount,
        session,
        messages: [],
      };
    });
  }

  /**
   * 后台定时维护：
   * 1. 检查是否达到 70K prompt_tokens + 20m 静默，仅标记 pending_seal + 提取，不空转建新窗；
   * 2. 清理超过 24 小时的 done 事件记录；
   * 3. 过期 14 天到期的 open_loops 与 verbal_habits。
   *
   * @param {number} [now]
   */
  async runMaintenanceTick(now = this.nowFn()) {
    const runtime = this.getRuntimeConfig();
    const idleResult = await this.rollover.sweepIdleSession(
      this.resolvePrimarySessionUserId(runtime),
      runtime.rollover,
      now
    );
    const cleanedEvents = this.store.cleanupDoneEvents(
      now,
      this.staticConfig.channels.feishu.eventDedupTtlHours ?? 24
    );
    const expiredLoops = this.store.expireOpenLoops(now);
    const purgedHabits = this.store.purgeExpiredVerbalHabits(now);
    const purgedFragments = this.store.purgeExpiredFragments(now);
    const archivedLingeringNotes = this.store.archiveExpiredLingeringNotes(now);
    const watchdog = this.wakeLoop ? this.wakeLoop.checkWatchdog(now) : null;
    const weeklyStash = this.materialStashWorker
      ? await this.materialStashWorker.runWeeklyStash(now).catch(() => null)
      : null;
    const cleanedAudio = this.ttsPipeline
      ? this.ttsPipeline.cleanupExpiredAudio(now, runtime.audio?.audioTtlDays ?? 7)
      : 0;
    const cleanedButlerOutputs = this.mcpBus
      ? this.mcpBus.cleanupExpiredOutputs(now, runtime.butler?.outputTtlDays ?? 7)
      : 0;
    const inboundRefDir = resolveInboundImageRefsDir(
      runtime.models?.imageGen,
      this.projectRoot,
      resolveStickersDirFromConfig(runtime, this.projectRoot)
    );
    const cleanedInboundRefs = cleanupInboundImageRefs(inboundRefDir, {
      now,
      ttlHours: runtime.models?.imageGen?.inboundRefTtlHours,
      maxCount: runtime.models?.imageGen?.inboundRefMaxCount,
    }).removed;
    const workspaceIoRoot =
      typeof this.mcpBus?.getWorkspaceIoDir === "function"
        ? this.mcpBus.getWorkspaceIoDir()
        : resolveWorkspaceIoDirs(this.projectRoot).rootDir;
    const cleanedWorkspaceIo = cleanupWorkspaceIo(workspaceIoRoot, { now }).totalRemoved;
    return {
      idleResult,
      cleanedEvents,
      expiredLoops,
      purgedHabits,
      purgedFragments,
      archivedLingeringNotes,
      watchdog,
      weeklyStash,
      cleanedAudio,
      cleanedButlerOutputs,
      cleanedInboundRefs,
      cleanedWorkspaceIo,
    };
  }
}
