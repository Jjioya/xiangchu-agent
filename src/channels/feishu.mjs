// @ts-check

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import {
  MAX_IMAGE_BYTES,
  validateImageBuffer,
} from "../core/image-utils.mjs";
import {
  DEFAULT_MAX_AUDIO_BYTES,
  validateAudioBuffer,
  normalizeDurationSec,
} from "../audio/stt-pipeline.mjs";
import {
  MAX_DOCUMENT_BYTES,
  validateDocumentUpload,
  resolveControlledOutputPath,
  getMimeTypeForFile,
  persistFileToInboxDedup,
} from "../core/file-utils.mjs";
import { resolveSticker } from "../core/sticker-store.mjs";
import { isPathInsidePrivateWorkspace } from "../core/private-workspace.mjs";
import { stripToolCalls } from "../llm/stream-guard.mjs";
import { parseOggOpusDurationMs } from "../audio/tts-pipeline.mjs";
import { formatStructuredLog, sanitizeLogText } from "../core/log-sanitizer.mjs";
import { verifyGeneratedImagePath } from "../butler/image-gen.mjs";
import {
  FEISHU_MAX_UPLOAD_FILE_BYTES,
  MAX_INBOUND_ARCHIVE_BYTES,
  isSupportedArchiveFileName,
  stageInboundArchive,
  verifyPackedArchivePath,
} from "../butler/archive-io.mjs";

const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1 * 1024 * 1024;
const DEFAULT_MAX_WEBHOOK_TIMESTAMP_SKEW_SEC = 300;
/** 单条飞书 post 富文本消息最多提取的入站图片张数 */
export const MAX_INBOUND_POST_IMAGES = 6;

/**
 * 常量时间字符串比对（防时序侧信道）
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function timingSafeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * 校验飞书 Webhook 请求时间戳新鲜度（默认允许前后 300 秒偏差，拒绝过期重放）
 * @param {string | number} timestamp
 * @param {{ nowMs?: number, maxSkewSec?: number }} [opts]
 * @returns {boolean}
 */
export function isFeishuWebhookTimestampFresh(timestamp, opts = {}) {
  const tsRaw = String(timestamp ?? "").trim();
  if (!/^\d+$/.test(tsRaw)) return false;
  const tsSec = Number(tsRaw);
  if (!Number.isFinite(tsSec) || tsSec <= 0) return false;
  const maxSkewSec =
    typeof opts.maxSkewSec === "number" && opts.maxSkewSec >= 0
      ? opts.maxSkewSec
      : DEFAULT_MAX_WEBHOOK_TIMESTAMP_SKEW_SEC;
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  return Math.abs(nowSec - tsSec) <= maxSkewSec;
}

/**
 * 校验飞书 Webhook v2 签名：SHA256(timestamp + nonce + encryptKey + rawBody)
 * 同时校验 x-lark-request-timestamp 新鲜度窗口（默认允许前后 300 秒偏差，支持注入 nowMs 便于单测）
 * @param {{
 *   timestamp: string,
 *   nonce: string,
 *   encryptKey: string,
 *   rawBody: string,
 *   signature: string,
 *   nowMs?: number,
 *   maxTimestampSkewSec?: number
 * }} params
 * @returns {boolean}
 */
export function verifyFeishuWebhookSignature(params) {
  const { timestamp, nonce, encryptKey, rawBody, signature } = params;
  if (!timestamp || !nonce || !encryptKey || !signature) return false;
  if (
    !isFeishuWebhookTimestampFresh(timestamp, {
      nowMs: params.nowMs,
      maxSkewSec: params.maxTimestampSkewSec,
    })
  ) {
    return false;
  }
  const expected = crypto
    .createHash("sha256")
    .update(`${timestamp}${nonce}${encryptKey}${rawBody}`, "utf8")
    .digest("hex");
  return timingSafeStringEqual(expected.toLowerCase(), String(signature).trim().toLowerCase());
}

/**
 * 解析飞书消息入站载荷（兼容 im.message.receive_v1 长连接与 Webhook 事件格式）
 * @param {Record<string, any>} payload
 * @param {string} mappedUserId
 * @returns {import('../types.mjs').InboundEvent | null}
 */
export function parseFeishuInboundPayload(payload, mappedUserId) {
  const header = payload?.header ?? {};
  const event = payload?.event ?? payload;
  const message = event?.message;
  if (!message || !message.chat_id) {
    return null;
  }

  const eventId = String(
    header.event_id || message.message_id || `fs_${crypto.randomUUID()}`
  );
  const messageType = String(message.message_type || message.msg_type || "text");
  const chatId = String(message.chat_id);
  const tsRaw = Number(message.create_time);
  const timestamp = Number.isFinite(tsRaw) && tsRaw > 0 ? tsRaw : Date.now();

  /** @type {Record<string, any>} */
  let parsedContent = {};
  if (typeof message.content === "string") {
    try {
      parsedContent = JSON.parse(message.content);
    } catch {
      parsedContent = { text: message.content };
    }
  } else if (message.content && typeof message.content === "object") {
    parsedContent = message.content;
  }

  let text = "";
  /** @type {import('../types.mjs').MediaAttachment[]} */
  const attachments = [];
  /** @type {string[]} */
  const imageErrors = [];
  /** @type {string[]} */
  const fileErrors = [];

  if (messageType === "text") {
    text = String(parsedContent.text || "")
      .replace(/@_user_\d+\s*/g, "")
      .trim();
  } else if (messageType === "audio") {
    const durationSec = normalizeDurationSec(parsedContent.duration, { isMs: true });
    attachments.push({
      kind: "audio",
      type: "audio",
      localPath: String(parsedContent.file_key || ""),
      mimeType: "audio/opus",
      fileName: parsedContent.file_key ? `${parsedContent.file_key}.opus` : "voice.opus",
      ...(durationSec !== null ? { durationSec, duration: durationSec } : {}),
    });
  } else if (messageType === "image") {
    const imageKey = String(parsedContent.image_key || "").trim();
    if (imageKey) {
      attachments.push({
        kind: "image",
        type: "image",
        localPath: imageKey,
        ephemeralImage: true,
        fileName: imageKey || "image",
      });
    } else {
      imageErrors.push("图片消息缺少 image_key");
    }
  } else if (messageType === "sticker") {
    const fileKey = String(parsedContent.file_key || parsedContent.image_key || "").trim();
    attachments.push({
      kind: "sticker",
      type: "sticker",
      localPath: fileKey,
      stickerId: parsedContent.sticker_id ? String(parsedContent.sticker_id) : undefined,
      ephemeralImage: true,
      fileName: fileKey || "sticker",
    });
  } else if (messageType === "file") {
    attachments.push({
      kind: "file",
      type: "file",
      localPath: String(parsedContent.file_key || ""),
      fileName: String(parsedContent.file_name || parsedContent.file_key || "file"),
    });
  } else if (messageType === "post") {
    // 提取富文本中的全部文本段落、图片节点与文件节点（兼容顶层 content/files 与 zh_cn / en_us / ja_jp 包裹格式）
    const postBody = Array.isArray(parsedContent?.content)
      ? parsedContent
      : parsedContent?.zh_cn && Array.isArray(parsedContent.zh_cn.content)
        ? parsedContent.zh_cn
        : parsedContent?.en_us && Array.isArray(parsedContent.en_us.content)
          ? parsedContent.en_us
          : parsedContent?.ja_jp && Array.isArray(parsedContent.ja_jp.content)
            ? parsedContent.ja_jp
            : parsedContent;
    const title = typeof postBody?.title === "string" ? postBody.title.trim() : "";
    const blocks = Array.isArray(postBody?.content) ? postBody.content : [];
    /** @type {string[]} */
    const paragraphTexts = [];
    if (title) {
      paragraphTexts.push(title);
    }
    let totalImgNodes = 0;
    let imgAttachmentCount = 0;
    let missingImgKeyCount = 0;
    /** @type {Set<string>} */
    const seenFileKeys = new Set();

    /**
     * 防御性提取富文本中的文件节点（兼容 postBody.files 与 content 内 file/media 标签）
     * @param {any} rawFileNode
     * @param {string} sourceLabel
     */
    const collectPostFileNode = (rawFileNode, sourceLabel) => {
      if (!rawFileNode || typeof rawFileNode !== "object") {
        fileErrors.push(`富文本 ${sourceLabel} 节点格式无效`);
        return;
      }
      const fileKey = String(rawFileNode.file_key || rawFileNode.key || "").trim();
      const fileName = String(
        rawFileNode.file_name || rawFileNode.name || fileKey || "file"
      ).trim();
      if (!fileKey) {
        fileErrors.push(`富文本文件「${fileName || "未命名文件"}」缺少 file_key`);
        return;
      }
      if (seenFileKeys.has(fileKey)) return;
      seenFileKeys.add(fileKey);
      attachments.push({
        kind: "file",
        type: "file",
        localPath: fileKey,
        fileName: fileName || fileKey,
      });
    };

    for (const block of blocks) {
      const nodes = Array.isArray(block) ? block : block && typeof block === "object" ? [block] : [];
      /** @type {string[]} */
      const lineParts = [];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const tag = String(node.tag || "").toLowerCase();
        if (tag === "img") {
          totalImgNodes += 1;
          const imgKey = String(node.image_key || "").trim();
          if (!imgKey) {
            missingImgKeyCount += 1;
            continue;
          }
          if (imgAttachmentCount < MAX_INBOUND_POST_IMAGES) {
            imgAttachmentCount += 1;
            attachments.push({
              kind: "image",
              type: "image",
              localPath: imgKey,
              ephemeralImage: true,
              fileName: imgKey,
            });
          }
        } else if (tag === "file" || tag === "media") {
          collectPostFileNode(node, tag);
        } else if (typeof node.text === "string") {
          const cleaned = node.text.replace(/@_user_\d+\s*/g, "");
          if (cleaned) lineParts.push(cleaned);
        }
      }
      const para = lineParts.join("").trim();
      if (para) {
        paragraphTexts.push(para);
      }
    }

    // 真机实证：飞书 msg_type=post 混发文件位于顶层 postBody.files（或 parsedContent.files）
    /** @type {any[]} */
    const rawFilesList = [];
    if (Array.isArray(postBody?.files)) {
      rawFilesList.push(...postBody.files);
    } else if (postBody?.files !== undefined && postBody?.files !== null) {
      fileErrors.push("富文本 files 字段格式异常（非数组）");
    }
    if (postBody !== parsedContent) {
      if (Array.isArray(parsedContent?.files)) {
        rawFilesList.push(...parsedContent.files);
      } else if (parsedContent?.files !== undefined && parsedContent?.files !== null) {
        fileErrors.push("富文本顶层 files 字段格式异常（非数组）");
      }
    }
    for (const fileEntry of rawFilesList) {
      collectPostFileNode(fileEntry, "files");
    }

    text = paragraphTexts.join("\n").trim();
    if (missingImgKeyCount > 0) {
      imageErrors.push(`富文本中有 ${missingImgKeyCount} 张图片缺少 image_key`);
    }
    if (totalImgNodes > MAX_INBOUND_POST_IMAGES) {
      const skipped = totalImgNodes - MAX_INBOUND_POST_IMAGES;
      text = text
        ? `${text}\n[注：本条消息共含 ${totalImgNodes} 张图片，已读取前 ${MAX_INBOUND_POST_IMAGES} 张，省略其余 ${skipped} 张]`
        : `[注：本条消息共含 ${totalImgNodes} 张图片，已读取前 ${MAX_INBOUND_POST_IMAGES} 张，省略其余 ${skipped} 张]`;
    }
  }

  return {
    eventId,
    channel: "feishu",
    channelChatId: chatId,
    userId: mappedUserId,
    text,
    rawMessageType: messageType,
    ...(imageErrors.length > 0 ? { imageErrors } : {}),
    ...(fileErrors.length > 0 ? { fileErrors } : {}),
    attachments: attachments.length > 0 ? attachments : undefined,
    timestamp,
  };
}

/**
 * 判断异常是否属于 AbortError / 超时中止类错误
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbortOrTimeoutError(err) {
  if (!err || typeof err !== "object") {
    return /\b(abort(?:ed)?|timeout|timed\s*out)\b|超时/i.test(String(err || ""));
  }
  const e = /** @type {{ name?: unknown, code?: unknown, message?: unknown, cause?: unknown }} */ (err);
  const name = String(e.name || "");
  const code = String(e.code || "");
  const message = String(e.message || "");
  if (
    name === "AbortError" ||
    name === "TimeoutError" ||
    code === "ABORT_ERR" ||
    code === "ETIMEDOUT" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT"
  ) {
    return true;
  }
  if (/\b(abort(?:ed)?|timeout|timed\s*out)\b|超时/i.test(message)) {
    return true;
  }
  if (e.cause && e.cause !== err) {
    return isAbortOrTimeoutError(e.cause);
  }
  return false;
}

/**
 * 从 processed_events.payload_json 中提取所有引用的本地附件绝对路径（规范化后便于比对）
 * @param {string | null | undefined} payloadJson
 * @returns {Set<string>}
 */
function collectPayloadAttachmentPaths(payloadJson) {
  /** @type {Set<string>} */
  const paths = new Set();
  if (!payloadJson || typeof payloadJson !== "string") return paths;
  try {
    const parsed = JSON.parse(payloadJson);
    const attachments = Array.isArray(parsed?.attachments) ? parsed.attachments : [];
    for (const att of attachments) {
      if (!att || typeof att !== "object") continue;
      if (typeof att.localPath === "string" && att.localPath.trim()) {
        paths.add(path.resolve(att.localPath.trim()));
      }
    }
  } catch {
    // ignore malformed payload_json
  }
  return paths;
}

/**
 * 飞书通道适配器（Phase 1：支持 WebSocket 长连接与 Webhook 两种入站模式、语音降级、Open API 回话）
 */
export class FeishuChannel {
  /**
   * @param {{
   *   appId: string,
   *   appSecret: string,
   *   verificationToken?: string,
   *   encryptKey?: string,
   *   maxWebhookBodyBytes?: number,
   *   connectionMode?: 'websocket'|'webhook',
   *   webhookHost?: string,
   *   webhookPort?: number,
   *   defaultChatId?: string,
   *   getDefaultChatId?: () => string,
   *   stateFilePath?: string,
   *   uploadDir?: string,
   *   inboxDir?: string | (() => string),
   *   butlerOutputDir?: string | (() => string),
   *   stickerWhitelistDir?: string | (() => string),
   *   privateWorkspaceDir?: string | string[] | (() => string | string[]),
   *   maxImageBytes?: number,
   *   maxFileBytes?: number,
   *   maxAudioBytes?: number,
   *   sttPipeline?: import('../audio/stt-pipeline.mjs').SenseVoiceSttPipeline,
   *   bookLibrary?: import('../core/book-library.mjs').BookLibrary | null,
   *   store?: import('../core/session-store.mjs').SessionStore | null,
   *   mappedUserId: string,
   *   fetchImpl?: typeof fetch,
   *   onInboundError?: (errInfo: { scope: string, code: string, message: string, durationMs?: number }) => void,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    /** @type {'feishu'} */
    this.name = "feishu";
    this.appId = opts.appId || "";
    this.appSecret = opts.appSecret || "";
    this.verificationToken = opts.verificationToken || "";
    this.encryptKey = opts.encryptKey || "";
    this.maxWebhookBodyBytes =
      typeof opts.maxWebhookBodyBytes === "number" && opts.maxWebhookBodyBytes > 0
        ? opts.maxWebhookBodyBytes
        : DEFAULT_MAX_WEBHOOK_BODY_BYTES;
    this.maxWebhookTimestampSkewSec =
      typeof opts.maxWebhookTimestampSkewSec === "number" && opts.maxWebhookTimestampSkewSec >= 0
        ? opts.maxWebhookTimestampSkewSec
        : DEFAULT_MAX_WEBHOOK_TIMESTAMP_SKEW_SEC;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.connectionMode = opts.connectionMode || "websocket";
    this.webhookHost = opts.webhookHost || "127.0.0.1";
    this.webhookPort = opts.webhookPort ?? 18092;
    this.uploadDir = path.resolve(
      opts.uploadDir || path.join(os.tmpdir(), "xiangchu-feishu-uploads")
    );
    this._inboxDirOpt = opts.inboxDir || "";
    this._butlerOutputDirOpt =
      opts.butlerOutputDir || path.resolve("./data/butler-out");
    this._generatedImagesDirOpt =
      opts.generatedImagesDir || path.resolve("./data/generated-images");
    this._workspaceIoDirOpt =
      opts.workspaceIoDir || path.resolve("./data/workspace-io");
    this._stickerWhitelistDirOpt =
      opts.stickerWhitelistDir || path.resolve("config/stickers");
    this._privateWorkspaceDirOpt = opts.privateWorkspaceDir || "";
    this.maxImageBytes = opts.maxImageBytes ?? MAX_IMAGE_BYTES;
    this.maxFileBytes = opts.maxFileBytes ?? MAX_DOCUMENT_BYTES;
    this.sttPipeline = opts.sttPipeline ?? null;
    this.bookLibrary = opts.bookLibrary ?? null;
    this.store = opts.store ?? null;
    this.maxAudioBytes =
      opts.maxAudioBytes ??
      this.sttPipeline?.getMaxAudioBytes() ??
      DEFAULT_MAX_AUDIO_BYTES;
    this.mappedUserId = opts.mappedUserId;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.onInboundError = typeof opts.onInboundError === "function" ? opts.onInboundError : null;
    this.logger = opts.logger ?? console;

    /** @type {((ev: import('../types.mjs').InboundEvent) => Promise<void>) | null} */
    this._onEvent = null;
    /** @type {http.Server | null} */
    this._webhookServer = null;
    /** @type {any} */
    this._wsClient = null;
    /** @type {boolean} */
    this._wsConnected = false;
    /** @type {string} */
    this._wsError = "";

    /** @type {{ token: string, expiresAt: number } | null} */
    this._tenantTokenCache = null;
    /** @type {string} */
    this._defaultChatId = String(opts.defaultChatId || "").trim();
    /** @type {(() => string) | null} */
    this._getDefaultChatId =
      typeof opts.getDefaultChatId === "function" ? opts.getDefaultChatId : null;
    /** @type {string} */
    this._stateFilePath =
      typeof opts.stateFilePath === "string" && opts.stateFilePath.trim()
        ? path.resolve(opts.stateFilePath.trim())
        : "";
    /** @type {string} */
    this._lastChatId = "";
    this._restorePersistedLastChatId();
  }

  /**
   * 解析配置的默认兜底 chatId（静态 defaultChatId 与动态 runtime.json 兜底）
   * @returns {string}
   */
  _resolveDefaultChatId() {
    if (this._getDefaultChatId) {
      try {
        const dynamicId = String(this._getDefaultChatId() || "").trim();
        if (dynamicId) return dynamicId;
      } catch (err) {
        this.logger.warn(
          `[feishu] Failed to read dynamic defaultChatId: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    return this._defaultChatId;
  }

  /**
   * 启动时从运行态文件恢复最近一次入站认领的飞书 chatId（绝不输出完整 chatId）
   */
  _restorePersistedLastChatId() {
    if (!this._stateFilePath) return;
    try {
      if (!fs.existsSync(this._stateFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this._stateFilePath, "utf8"));
      const saved = typeof raw?.lastChatId === "string" ? raw.lastChatId.trim() : "";
      if (saved) {
        this._lastChatId = saved;
        this.logger.info("[feishu] Restored persisted lastChatId from runtime state.");
      }
    } catch (err) {
      this.logger.warn(
        `[feishu] Failed to restore persisted lastChatId: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * 原子持久化最近一次入站认领的飞书 chatId 到运行态目录（0600 权限，严禁写入仓库目录）
   * @param {string} chatId
   */
  _persistLastChatId(chatId) {
    const clean = String(chatId || "").trim();
    if (!clean || !this._stateFilePath) return;
    const dir = path.dirname(this._stateFilePath);
    const tmpPath = `${this._stateFilePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const payload =
        JSON.stringify(
          {
            version: 1,
            lastChatId: clean,
            updatedAt: this.nowFn(),
          },
          null,
          2
        ) + "\n";
      fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmpPath, this._stateFilePath);
      try {
        fs.chmodSync(this._stateFilePath, 0o600);
      } catch {
        // Windows NTFS 上 chmod 仅部分生效，忽略非 POSIX 错误
      }
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup failure
      }
      this.logger.warn(
        `[feishu] Failed to persist lastChatId: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * 输出单行脱敏飞书入站异常日志并可选写入自省账本（严禁输出密钥、Token、Cookie 或用户长正文）
   * @param {{ stage: string, code: string, message: string, eventId?: string, msgType?: string, durationMs?: number }} info
   */
  _logInboundError(info) {
    const line = formatStructuredLog("feishu/inbound-error", {
      stage: info.stage,
      code: info.code,
      eventId: info.eventId || "",
      msgType: info.msgType || "",
      durationMs: info.durationMs ?? 0,
      message: info.message,
    });
    if (typeof this.logger?.error === "function") {
      this.logger.error(line);
    } else {
      console.error(line);
    }
    try {
      this.onInboundError?.({
        scope: "feishu",
        code: info.code,
        message: info.message,
        durationMs: info.durationMs ?? 0,
      });
    } catch {
      // ignore error reporter failures
    }
  }

  /**
   * 只读返回当前飞书通道连接状态（供 /api/telemetry 遥测灯展示，绝不泄露凭证）
   * @returns {{ enabled: boolean, mode: 'websocket'|'webhook', connected: boolean, reason: string }}
   */
  getConnectionStatus() {
    if (this.connectionMode === "webhook") {
      if (this._webhookServer) {
        return {
          enabled: true,
          mode: "webhook",
          connected: true,
          reason: `Webhook 监听中（${this.webhookHost}:${this.webhookPort}）`,
        };
      }
      return {
        enabled: true,
        mode: "webhook",
        connected: false,
        reason: "Webhook 服务未启动",
      };
    }
    if (!this.appId || !this.appSecret) {
      return {
        enabled: true,
        mode: "websocket",
        connected: false,
        reason: "缺少飞书 AppID/AppSecret 凭证",
      };
    }
    if (this._wsConnected) {
      return {
        enabled: true,
        mode: "websocket",
        connected: true,
        reason: "WebSocket 长连接运行中",
      };
    }
    return {
      enabled: true,
      mode: "websocket",
      connected: false,
      reason: this._wsError || "WebSocket 长连接未建立",
    };
  }

  /**
   * 获取最近一次活跃的飞书会话 chat_id（优先使用持久化认领值，其次回退配置的 defaultChatId 兜底）
   * @returns {string}
   */
  getLastChatId() {
    return this._lastChatId || this._resolveDefaultChatId();
  }

  /**
   * 下载飞书入站图片资源并校验大小（<=5MB）与真实魔数格式（PNG/JPEG/WEBP/GIF），
   * 暂存至本地临时目录供当轮 ephemeralImage 推理使用（用后自动清理）。
   * @param {string} messageId
   * @param {string} imageKey
   * @returns {Promise<{ localPath: string, mimeType: string, fileName: string, size: number }>}
   */
  async _downloadImageResource(messageId, imageKey) {
    const cleanKey = String(imageKey || "").trim();
    if (!cleanKey) {
      throw new Error("Feishu image message missing image_key");
    }

    const token = await this._getTenantAccessToken();
    const resourceUrl = messageId
      ? `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(cleanKey)}?type=image`
      : `https://open.feishu.cn/open-apis/im/v1/images/${encodeURIComponent(cleanKey)}`;

    const res = await this.fetchImpl(resourceUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const safeDetail = detail ? sanitizeLogText(detail, 160) : "";
      throw new Error(
        `Feishu download image failed: HTTP ${res.status}${safeDetail ? ` ${safeDetail}` : ""}`
      );
    }

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > this.maxImageBytes) {
      const limitMb = Math.round((this.maxImageBytes / (1024 * 1024)) * 10) / 10;
      const err = /** @type {Error & { userMessage?: string }} */ (
        new Error(
          `Feishu image exceeds max size (${contentLength} > ${this.maxImageBytes})`
        )
      );
      err.userMessage = `这张图片超过 ${limitMb}MB 大小上限啦，压缩一下再发给我吧。`;
      throw err;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const check = validateImageBuffer(buf, this.maxImageBytes);
    if (!check.ok) {
      const err = /** @type {Error & { userMessage?: string }} */ (
        new Error(check.error)
      );
      err.userMessage =
        check.statusCode === 413
          ? `这张图片超过大小上限啦（${check.error}），压缩一下再发给我吧。`
          : `这张图片格式暂时识别不了（${check.error}），换一张 PNG / JPEG / WEBP / GIF 图片试试吧。`;
      throw err;
    }

    fs.mkdirSync(this.uploadDir, { recursive: true });
    const safeBase =
      cleanKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60) || "feishu_image";
    const tempFileName = `fs_img_${crypto.randomUUID()}${check.ext}`;
    const localPath = path.join(this.uploadDir, tempFileName);
    fs.writeFileSync(localPath, buf, { mode: 0o600 });

    return {
      localPath,
      mimeType: check.mimeType,
      fileName: `${safeBase}${check.ext}`,
      size: check.size,
    };
  }

  /**
   * 下载飞书入站表情包资源（msg_type="sticker"）并校验大小与图片/GIF 魔数，
   * 暂存至本地临时目录供当轮 ephemeralImage + 防“看图说话”围栏使用（用后自动清理）。
   * @param {string} messageId
   * @param {string} fileKey
   * @returns {Promise<{ localPath: string, mimeType: string, fileName: string, size: number }>}
   */
  async _downloadStickerResource(messageId, fileKey) {
    const cleanKey = String(fileKey || "").trim();
    if (!cleanKey) {
      throw new Error("Feishu sticker message missing file_key");
    }

    const token = await this._getTenantAccessToken();
    const primaryUrl = messageId
      ? `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(cleanKey)}?type=file`
      : `https://open.feishu.cn/open-apis/im/v1/files/${encodeURIComponent(cleanKey)}`;

    let res = await this.fetchImpl(primaryUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok && messageId) {
      const fallbackUrl = `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(cleanKey)}?type=image`;
      res = await this.fetchImpl(fallbackUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const safeDetail = detail ? sanitizeLogText(detail, 160) : "";
      throw new Error(
        `Feishu download sticker failed: HTTP ${res.status}${safeDetail ? ` ${safeDetail}` : ""}`
      );
    }

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > this.maxImageBytes) {
      const limitMb = Math.round((this.maxImageBytes / (1024 * 1024)) * 10) / 10;
      const err = /** @type {Error & { userMessage?: string }} */ (
        new Error(
          `Feishu sticker exceeds max size (${contentLength} > ${this.maxImageBytes})`
        )
      );
      err.userMessage = `这个表情包超过 ${limitMb}MB 上限啦。`;
      throw err;
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const check = validateImageBuffer(buf, this.maxImageBytes);
    if (!check.ok) {
      const err = /** @type {Error & { userMessage?: string }} */ (
        new Error(check.error)
      );
      err.userMessage = "这个表情包格式我这边暂时打不开呢。";
      throw err;
    }

    fs.mkdirSync(this.uploadDir, { recursive: true });
    const safeBase =
      cleanKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60) || "feishu_sticker";
    const tempFileName = `fs_stk_${crypto.randomUUID()}${check.ext}`;
    const localPath = path.join(this.uploadDir, tempFileName);
    fs.writeFileSync(localPath, buf, { mode: 0o600 });

    return {
      localPath,
      mimeType: check.mimeType,
      fileName: `${safeBase}${check.ext}`,
      size: check.size,
    };
  }

  /**
   * 下载飞书入站音频资源并校验大小（<=10MB）与音频格式合法性
   * @param {string} messageId
   * @param {string} fileKey
   * @returns {Promise<{ buffer: Buffer, mimeType: string, fileName: string, size: number }>}
   */
  async _downloadAudioResource(messageId, fileKey) {
    const cleanKey = String(fileKey || "").trim();
    if (!cleanKey) {
      throw new Error("Feishu audio message missing file_key");
    }

    const token = await this._getTenantAccessToken();
    const resourceUrl = messageId
      ? `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(cleanKey)}?type=file`
      : `https://open.feishu.cn/open-apis/im/v1/files/${encodeURIComponent(cleanKey)}`;

    const res = await this.fetchImpl(resourceUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const safeDetail = detail ? sanitizeLogText(detail, 160) : "";
      throw new Error(
        `Feishu download audio failed: HTTP ${res.status}${safeDetail ? ` ${safeDetail}` : ""}`
      );
    }

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > this.maxAudioBytes) {
      throw new Error(
        `Feishu audio exceeds max size (${contentLength} > ${this.maxAudioBytes})`
      );
    }

    const buf = Buffer.from(await res.arrayBuffer());
    const declaredMime = String(res.headers?.get?.("content-type") || "");
    const check = validateAudioBuffer(buf, declaredMime, this.maxAudioBytes);
    if (!check.ok) {
      throw new Error(check.error);
    }

    const safeBase =
      cleanKey.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60) || "feishu_voice";
    return {
      buffer: buf,
      mimeType: check.mimeType,
      fileName: `${safeBase}${check.ext}`,
      size: check.size,
    };
  }

  /**
   * 获取飞书入站文件持久化白名单 inbox 目录绝对路径（未配置时返回空串）
   * @returns {string}
   */
  _getInboxDir() {
    const raw =
      typeof this._inboxDirOpt === "function"
        ? this._inboxDirOpt()
        : this._inboxDirOpt;
    const clean = String(raw || "").trim();
    return clean ? path.resolve(clean) : "";
  }

  /**
   * 获取受控输出目录绝对路径
   * @returns {string}
   */
  _getButlerOutputDir() {
    const raw =
      typeof this._butlerOutputDirOpt === "function"
        ? this._butlerOutputDirOpt()
        : this._butlerOutputDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取受控工作区目录（workspace-io）绝对路径
   * @returns {string}
   */
  _getWorkspaceIoDir() {
    const raw =
      typeof this._workspaceIoDirOpt === "function"
        ? this._workspaceIoDirOpt()
        : this._workspaceIoDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取受控生成图片目录绝对路径
   * @returns {string}
   */
  _getGeneratedImagesDir() {
    const raw =
      typeof this._generatedImagesDirOpt === "function"
        ? this._generatedImagesDirOpt()
        : this._generatedImagesDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取白名单表情包目录绝对路径
   * @returns {string}
   */
  _getStickerWhitelistDir() {
    const raw =
      typeof this._stickerWhitelistDirOpt === "function"
        ? this._stickerWhitelistDirOpt()
        : this._stickerWhitelistDirOpt;
    return path.resolve(raw);
  }

  /**
   * 获取私有三件套目录绝对路径或目录列表（严禁上传飞书）
   * @returns {string[]}
   */
  _getPrivateWorkspaceDir() {
    const raw =
      typeof this._privateWorkspaceDirOpt === "function"
        ? this._privateWorkspaceDirOpt()
        : this._privateWorkspaceDirOpt;
    if (Array.isArray(raw)) {
      return raw.filter(Boolean).map((p) => path.resolve(p));
    }
    return raw ? [path.resolve(raw)] : [];
  }

  /**
   * 下载飞书入站文件资源并执行与 WebChat 一致的安全校验（大小上限、扩展名白名单、防路径穿越）
   * @param {string} messageId
   * @param {string} fileKey
   * @param {string} rawFileName
   * @returns {Promise<{ localPath: string, attachmentId: string, mimeType: string, fileName: string, size: number }>}
   */
  async _downloadFileResource(messageId, fileKey, rawFileName) {
    const cleanKey = String(fileKey || "").trim();
    if (!cleanKey) {
      throw new Error("Feishu file message missing file_key");
    }

    const token = await this._getTenantAccessToken();
    const resourceUrl = messageId
      ? `https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(cleanKey)}?type=file`
      : `https://open.feishu.cn/open-apis/im/v1/files/${encodeURIComponent(cleanKey)}`;

    const res = await this.fetchImpl(resourceUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      const safeDetail = detail ? sanitizeLogText(detail, 160) : "";
      throw new Error(
        `Feishu download file failed: HTTP ${res.status}${safeDetail ? ` ${safeDetail}` : ""}`
      );
    }

    const isArchive = isSupportedArchiveFileName(rawFileName || "");
    const effectiveMaxBytes = isArchive
      ? Math.max(this.maxFileBytes, MAX_INBOUND_ARCHIVE_BYTES)
      : this.maxFileBytes;

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (Number.isFinite(contentLength) && contentLength > effectiveMaxBytes) {
      const limitMb = Math.round((effectiveMaxBytes / (1024 * 1024)) * 10) / 10;
      const err = /** @type {Error & { userMessage?: string }} */ (
        new Error(`Feishu file exceeds max size (${contentLength} > ${effectiveMaxBytes})`)
      );
      err.userMessage = `这份文件超过 ${limitMb}MB 大小上限啦，拆分或压缩后再发我吧。`;
      throw err;
    }

    const buf = Buffer.from(await res.arrayBuffer());

    // 进站压缩包（.zip / .tar.gz / .tgz）：按魔数校验并受控落盘至 workspace-io/inbound/（0600）
    if (isArchive) {
      const wsIoDir = this._getWorkspaceIoDir();
      const staged = stageInboundArchive({
        buffer: buf,
        fileName: rawFileName || cleanKey,
        source: "feishu",
        projectRoot: path.dirname(wsIoDir),
        workspaceIoDir: wsIoDir,
      });
      if (!staged.ok) {
        const err = /** @type {Error & { userMessage?: string }} */ (new Error(staged.error));
        err.userMessage =
          staged.statusCode === 413
            ? `这份压缩包超过 50MB 上限啦（${staged.error}）。`
            : `这份压缩包暂时无法接收（${staged.error}）。`;
        throw err;
      }
      return {
        localPath: staged.filePath,
        inboxPath: staged.filePath,
        attachmentId: staged.record.storedName,
        mimeType: staged.record.mimeType,
        fileName: staged.record.fileName,
        size: staged.record.sizeBytes,
      };
    }

    const check = validateDocumentUpload(buf, rawFileName || cleanKey, this.maxFileBytes);
    if (!check.ok) {
      const err = /** @type {Error & { userMessage?: string }} */ (new Error(check.error));
      err.userMessage =
        check.statusCode === 413
          ? `这份文件超过大小上限啦（${check.error}）。`
          : `这份文件暂时无法接收（${check.error}）。`;
      throw err;
    }

    const inboxDir = this._getInboxDir();
    let localPath = "";
    let inboxPath = "";
    const attachmentId = `fs_doc_${crypto.randomUUID()}${check.ext}`;

    if (inboxDir) {
      const persisted = persistFileToInboxDedup(inboxDir, check.fileName, buf);
      localPath = persisted.filePath;
      inboxPath = persisted.filePath;
    } else {
      fs.mkdirSync(this.uploadDir, { recursive: true });
      localPath = path.join(this.uploadDir, attachmentId);
      fs.writeFileSync(localPath, buf, { mode: 0o600 });
    }

    /** @type {{ id: string, title: string, chapterCount: number, deduplicated: boolean } | undefined} */
    let autoIngestedBook;
    // 飞书收到 .epub 时按 SHA-256 去重自动入书架（不误吞普通 .txt 备忘录）
    if (check.ext === ".epub" && this.bookLibrary) {
      try {
        const ingested = this.bookLibrary.ingestUpload(buf, check.fileName);
        if (ingested.ok) {
          autoIngestedBook = {
            id: ingested.book.id,
            title: ingested.book.title,
            chapterCount: ingested.book.chapter_count,
            deduplicated: ingested.deduplicated,
          };
        }
      } catch (err) {
        this.logger.warn(
          `[feishu] Auto-ingest epub into bookLibrary failed (${check.fileName}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return {
      localPath,
      inboxPath: inboxPath || undefined,
      ...(autoIngestedBook ? { autoIngestedBook } : {}),
      attachmentId,
      mimeType: check.mimeType,
      fileName: check.fileName,
      size: check.size,
    };
  }

  /**
   * 直接注入一条飞书原始事件（供 Webhook / WSClient / 单测统一复用）
   * 若入站为图片消息，自动下载资源、校验魔数与大小并封装为标准 ephemeralImage 附件；
   * 下载或校验失败时友好提示用户，不崩溃主流程。
   * @param {Record<string, any>} rawPayload
   */
  async handleRawEvent(rawPayload) {
    if (!this._onEvent) return;
    const inbound = parseFeishuInboundPayload(rawPayload, this.mappedUserId);
    if (!inbound) return;
    if (inbound.channelChatId) {
      const changed = inbound.channelChatId !== this._lastChatId;
      this._lastChatId = inbound.channelChatId;
      if (changed || (this._stateFilePath && !fs.existsSync(this._stateFilePath))) {
        this._persistLastChatId(inbound.channelChatId);
      }
    }

    const rawEvent = rawPayload?.event ?? rawPayload;
    const messageId = String(rawEvent?.message?.message_id || "").trim();
    if (Array.isArray(inbound.fileErrors) && inbound.fileErrors.length > 0) {
      this.logger.warn(
        `[feishu] Inbound message file parse warning (msg=${messageId || "unknown"}, type=${inbound.rawMessageType || "unknown"}): ${inbound.fileErrors.join("；")}`
      );
    }
    /** @type {string[]} */
    const tempPathsToClean = [];

    if (Array.isArray(inbound.attachments) && inbound.attachments.length > 0) {
      /** @type {import('../types.mjs').MediaAttachment[]} */
      const resolvedAttachments = [];
      for (const att of inbound.attachments) {
        const attType = att.type || att.kind;
        if (attType === "image") {
          const alreadyLocalFile = Boolean(
            att.localPath &&
              path.isAbsolute(att.localPath) &&
              fs.existsSync(att.localPath) &&
              fs.statSync(att.localPath).isFile()
          );
          if (alreadyLocalFile) {
            resolvedAttachments.push({
              ...att,
              kind: "image",
              type: "image",
              ephemeralImage: att.ephemeralImage !== false,
            });
            continue;
          }
          try {
            const downloaded = await this._downloadImageResource(
              messageId,
              att.localPath || ""
            );
            tempPathsToClean.push(downloaded.localPath);
            resolvedAttachments.push({
              kind: "image",
              type: "image",
              localPath: downloaded.localPath,
              mimeType: downloaded.mimeType,
              fileName: downloaded.fileName,
              ephemeralImage: true,
            });
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `[feishu] Failed to download/validate inbound image (msg=${messageId || "unknown"}, type=${inbound.rawMessageType || "image"}): ${reason}`
            );
            // 富文本 post 或带文字/多图消息：绝不静默丢弃整条消息，改为记录失败原因并继续传给主聊
            if (
              inbound.rawMessageType === "post" ||
              Boolean(inbound.text) ||
              (inbound.attachments && inbound.attachments.length > 1)
            ) {
              if (!Array.isArray(inbound.imageErrors)) {
                inbound.imageErrors = [];
              }
              inbound.imageErrors.push(reason);
              continue;
            }
            const userNotice =
              err &&
              typeof err === "object" &&
              "userMessage" in err &&
              typeof err.userMessage === "string"
                ? err.userMessage
                : "这张图片我这边没能下载成功，麻烦重新发一次，或者先用文字告诉我吧。";
            try {
              await this.send(inbound.channelChatId, {
                type: "text",
                text: userNotice,
              });
            } catch (sendErr) {
              this.logger.warn(
                `[feishu] Failed to send image-error notice: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`
              );
            }
            return;
          }
        } else if (attType === "sticker") {
          if (att.stickerName || att.meaning) {
            resolvedAttachments.push({
              ...att,
              kind: "sticker",
              type: "sticker",
              ephemeralImage: false,
            });
            continue;
          }
          const alreadyLocalSticker = Boolean(
            att.localPath &&
              path.isAbsolute(att.localPath) &&
              fs.existsSync(att.localPath) &&
              fs.statSync(att.localPath).isFile()
          );
          if (alreadyLocalSticker) {
            resolvedAttachments.push({
              ...att,
              kind: "sticker",
              type: "sticker",
              ephemeralImage: att.ephemeralImage !== false,
            });
            continue;
          }
          try {
            const downloaded = await this._downloadStickerResource(
              messageId,
              att.localPath || ""
            );
            tempPathsToClean.push(downloaded.localPath);
            resolvedAttachments.push({
              kind: "sticker",
              type: "sticker",
              localPath: downloaded.localPath,
              stickerId: att.stickerId,
              mimeType: downloaded.mimeType,
              fileName: downloaded.fileName,
              ephemeralImage: true,
            });
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `[feishu] Failed to download/validate inbound sticker (msg=${messageId || "unknown"}): ${reason}`
            );
            const userNotice =
              err &&
              typeof err === "object" &&
              "userMessage" in err &&
              typeof err.userMessage === "string"
                ? err.userMessage
                : "这个表情包我这边刚刚没加载出来呢。";
            try {
              await this.send(inbound.channelChatId, {
                type: "text",
                text: userNotice,
              });
            } catch (sendErr) {
              this.logger.warn(
                `[feishu] Failed to send sticker-error notice: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`
              );
            }
            return;
          }
        } else if (attType === "audio") {
          if (!this.sttPipeline || !this.sttPipeline.isEnabled()) {
            resolvedAttachments.push(att);
            continue;
          }
          try {
            /** @type {Buffer} */
            let audioBuf;
            let fileName = att.fileName || "voice.opus";
            let mimeType = att.mimeType || "audio/opus";

            const alreadyLocalAudio = Boolean(
              att.localPath &&
                path.isAbsolute(att.localPath) &&
                fs.existsSync(att.localPath) &&
                fs.statSync(att.localPath).isFile()
            );
            if (alreadyLocalAudio) {
              audioBuf = fs.readFileSync(att.localPath);
            } else {
              const downloaded = await this._downloadAudioResource(
                messageId,
                att.localPath
              );
              audioBuf = downloaded.buffer;
              fileName = downloaded.fileName;
              mimeType = downloaded.mimeType;
            }

            const sttRes = await this.sttPipeline.transcribe(audioBuf, {
              fileName,
              mimeType,
              durationSec: att.durationSec ?? att.duration,
            });
            if (sttRes.ok && sttRes.text) {
              inbound.text = inbound.text
                ? `${inbound.text}\n${sttRes.text}`
                : sttRes.text;
              if (sttRes.acousticNote) {
                inbound.acousticNote = sttRes.acousticNote;
              }
              if (Array.isArray(sttRes.acousticFeatures) && sttRes.acousticFeatures.length > 0) {
                inbound.acousticFeatures = sttRes.acousticFeatures;
              }
              const durationSec =
                sttRes.durationSec ?? sttRes.duration ?? att.durationSec ?? att.duration;
              if (typeof durationSec === "number" && durationSec > 0) {
                resolvedAttachments.push({
                  kind: "audio",
                  type: "audio",
                  fileName,
                  mimeType,
                  durationSec,
                  duration: durationSec,
                });
              }
            } else {
              resolvedAttachments.push({
                ...att,
                localPath: "",
              });
            }
          } catch (err) {
            this.logger.warn(
              `[feishu] Failed to download/transcribe inbound audio (msg=${messageId || "unknown"}): ${err instanceof Error ? err.message : String(err)}`
            );
            resolvedAttachments.push({
              ...att,
              localPath: "",
            });
          }
        } else if (attType === "file") {
          const alreadyLocalDoc = Boolean(
            att.localPath &&
              path.isAbsolute(att.localPath) &&
              fs.existsSync(att.localPath) &&
              fs.statSync(att.localPath).isFile()
          );
          if (alreadyLocalDoc) {
            resolvedAttachments.push({
              ...att,
              attachmentId: att.attachmentId || path.basename(att.localPath),
            });
            continue;
          }
          try {
            const downloaded = await this._downloadFileResource(
              messageId,
              att.localPath,
              att.fileName || ""
            );
            // 若已落盘至白名单 inbox 目录则持久化保留，供后续轮次随时读取；否则作为临时上传在回合后清理
            if (!downloaded.inboxPath) {
              tempPathsToClean.push(downloaded.localPath);
            }
            resolvedAttachments.push({
              kind: "file",
              type: "file",
              localPath: downloaded.localPath,
              ...(downloaded.inboxPath ? { inboxPath: downloaded.inboxPath } : {}),
              ...(downloaded.autoIngestedBook
                ? { autoIngestedBook: downloaded.autoIngestedBook }
                : {}),
              attachmentId: downloaded.attachmentId,
              mimeType: downloaded.mimeType,
              fileName: downloaded.fileName,
              size: downloaded.size,
            });
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.logger.warn(
              `[feishu] Failed to download/validate inbound file (msg=${messageId || "unknown"}, type=${inbound.rawMessageType || "file"}): ${reason}`
            );
            // 富文本 post 或带文字/多附件消息：绝不静默丢弃整条消息或吞掉文字，记录失败原因并继续传入主聊
            if (
              inbound.rawMessageType === "post" ||
              Boolean(inbound.text) ||
              (inbound.attachments && inbound.attachments.length > 1)
            ) {
              if (!Array.isArray(inbound.fileErrors)) {
                inbound.fileErrors = [];
              }
              const fileLabel = att.fileName ? `${att.fileName}：` : "";
              inbound.fileErrors.push(`${fileLabel}${reason}`);
              continue;
            }
            const userNotice =
              err &&
              typeof err === "object" &&
              "userMessage" in err &&
              typeof err.userMessage === "string"
                ? err.userMessage
                : "这份文件我这边没能下载成功，麻烦确认格式（txt/md/pdf/epub/json/csv）后重新发一次吧。";
            try {
              await this.send(inbound.channelChatId, {
                type: "text",
                text: userNotice,
              });
            } catch (sendErr) {
              this.logger.warn(
                `[feishu] Failed to send file-error notice: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`
              );
            }
            return;
          }
        } else {
          resolvedAttachments.push(att);
        }
      }
      inbound.attachments =
        resolvedAttachments.length > 0 ? resolvedAttachments : undefined;
    }

    const handleStartedAt = Date.now();
    try {
      await this._onEvent(inbound);
    } catch (err) {
      this._logInboundError({
        stage: "handle_event",
        code: "FEISHU_INBOUND_HANDLER_ERROR",
        eventId: inbound.eventId,
        msgType: inbound.rawMessageType || "",
        durationMs: Math.max(0, Date.now() - handleStartedAt),
        message: err instanceof Error ? err.message : String(err),
      });
      if (isAbortOrTimeoutError(err)) {
        if (inbound.channelChatId) {
          try {
            await this.send(inbound.channelChatId, {
              type: "text",
              text: "刚刚这边卡了一下超时没回出来，你再发我一次或者接着说就好。",
            });
          } catch (sendErr) {
            this.logger.warn(
              `[feishu] Failed to send abort/timeout fallback notice (event=${inbound.eventId}): ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`
            );
          }
        }
        if (this.store && inbound.eventId) {
          try {
            this.store.markEventDead(inbound.eventId, this.nowFn());
          } catch (deadErr) {
            this.logger.warn(
              `[feishu] Failed to mark aborted event dead (${inbound.eventId}): ${deadErr instanceof Error ? deadErr.message : String(deadErr)}`
            );
          }
        }
      }
    } finally {
      /** @type {Set<string>} */
      let preservedPaths = new Set();
      if (tempPathsToClean.length > 0 && this.store && inbound.eventId) {
        try {
          const eventRecord = this.store.getProcessedEvent(inbound.eventId);
          if (eventRecord?.status === "processing") {
            preservedPaths = collectPayloadAttachmentPaths(eventRecord.payload_json);
          }
        } catch (checkErr) {
          this.logger.warn(
            `[feishu] Failed to inspect processed event before temp cleanup (${inbound.eventId}): ${checkErr instanceof Error ? checkErr.message : String(checkErr)}`
          );
        }
      }
      for (const filePath of tempPathsToClean) {
        if (preservedPaths.has(path.resolve(filePath))) {
          continue;
        }
        try {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  /**
   * @param {(ev: import('../types.mjs').InboundEvent) => Promise<void>} onEvent
   * @returns {Promise<void>}
   */
  async start(onEvent) {
    this._onEvent = onEvent;

    if (this.connectionMode === "webhook") {
      await this._startWebhookServer();
      return;
    }

    if (!this.appId || !this.appSecret) {
      this.logger.warn(
        "[feishu] FEISHU_APP_ID / FEISHU_APP_SECRET not configured; skipping Feishu WebSocket startup."
      );
      return;
    }

    try {
      const sdkName = "@larksuiteoapi/node-sdk";
      const lark = await import(sdkName);
      const dispatcher = new lark.EventDispatcher({}).register({
        "im.message.receive_v1": async (data) => {
          try {
            await this.handleRawEvent({ event: data });
          } catch (err) {
            this._logInboundError({
              stage: "ws_dispatch",
              code: "FEISHU_WS_DISPATCH_ERROR",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        },
      });

      this._wsClient = new lark.WSClient({
        appId: this.appId,
        appSecret: this.appSecret,
        loggerLevel: lark.LoggerLevel?.warn,
      });
      await this._wsClient.start({ eventDispatcher: dispatcher });
      this._wsConnected = true;
      this._wsError = "";
      this.logger.info("[feishu] WebSocket long-connection started.");
    } catch (err) {
      this._wsConnected = false;
      this._wsError = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[feishu] Could not start WebSocket client (install optional "@larksuiteoapi/node-sdk" for live Feishu WS): ${this._wsError}`
      );
    }
  }

  async _startWebhookServer() {
    if (this._webhookServer) return;
    if (!this.verificationToken && !this.encryptKey) {
      this.logger.error(
        "[feishu] Webhook mode started without FEISHU_VERIFICATION_TOKEN or FEISHU_ENCRYPT_KEY; all incoming webhook requests will be rejected (fail-closed)."
      );
    }
    this._webhookServer = http.createServer((req, res) => {
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }

      // 0. 默认闭锁（fail-closed）：webhook 模式下若 verificationToken 与 encryptKey 均未配置，严禁跳过鉴权
      if (!this.verificationToken && !this.encryptKey) {
        this.logger.error(
          "[feishu] Rejecting webhook request (fail-closed): neither FEISHU_VERIFICATION_TOKEN nor FEISHU_ENCRYPT_KEY is configured"
        );
        res
          .writeHead(503)
          .end(
            "Service Unavailable: Feishu webhook auth not configured (require FEISHU_VERIFICATION_TOKEN or FEISHU_ENCRYPT_KEY)"
          );
        req.resume();
        return;
      }

      const contentLength = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLength) && contentLength > this.maxWebhookBodyBytes) {
        res.writeHead(413).end("Payload Too Large");
        req.resume();
        return;
      }

      /** @type {Buffer[]} */
      const chunks = [];
      let totalBytes = 0;
      let abortedBySize = false;

      req.on("data", (c) => {
        if (abortedBySize) return;
        const buf = Buffer.from(c);
        totalBytes += buf.length;
        if (totalBytes > this.maxWebhookBodyBytes) {
          abortedBySize = true;
          if (!res.headersSent) {
            res.writeHead(413).end("Payload Too Large");
          }
          req.resume();
          return;
        }
        chunks.push(buf);
      });

      req.on("end", async () => {
        if (abortedBySize) return;
        try {
          const rawBody = Buffer.concat(chunks).toString("utf8");
          const payload = JSON.parse(rawBody || "{}");

          // 1. 强制校验 verificationToken：只要配置了 verificationToken，缺失或省略 header.token/token 必须直接拒绝
          if (this.verificationToken) {
            const incomingToken = String(
              payload?.header?.token ?? payload?.token ?? ""
            ).trim();
            if (!incomingToken) {
              res.writeHead(401).end("Unauthorized: missing verification token");
              return;
            }
            if (!timingSafeStringEqual(incomingToken, this.verificationToken)) {
              res.writeHead(403).end("Forbidden: invalid verification token");
              return;
            }
          }

          // 2. 只要配置了 encryptKey，强制校验飞书 Webhook 请求头签名
          if (this.encryptKey) {
            const ts = String(req.headers["x-lark-request-timestamp"] || "").trim();
            const nonce = String(req.headers["x-lark-request-nonce"] || "").trim();
            const sig = String(req.headers["x-lark-signature"] || "").trim();
            if (!ts || !nonce || !sig) {
              res.writeHead(401).end("Unauthorized: missing webhook signature headers");
              return;
            }
            const nowMs = this.nowFn();
            if (
              !isFeishuWebhookTimestampFresh(ts, {
                nowMs,
                maxSkewSec: this.maxWebhookTimestampSkewSec,
              })
            ) {
              res.writeHead(403).end("Forbidden: webhook timestamp expired or out of window");
              return;
            }
            const sigOk = verifyFeishuWebhookSignature({
              timestamp: ts,
              nonce,
              encryptKey: this.encryptKey,
              rawBody,
              signature: sig,
              nowMs,
              maxTimestampSkewSec: this.maxWebhookTimestampSkewSec,
            });
            if (!sigOk) {
              res.writeHead(403).end("Forbidden: invalid webhook signature");
              return;
            }
          }

          if (payload.type === "url_verification" && payload.challenge) {
            const body = JSON.stringify({ challenge: payload.challenge });
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(body);
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          await this.handleRawEvent(payload);
        } catch (err) {
          this._logInboundError({
            stage: "webhook",
            code: "FEISHU_WEBHOOK_ERROR",
            message: err instanceof Error ? err.message : String(err),
          });
          if (!res.headersSent) {
            res.writeHead(400).end("Bad request");
          }
        }
      });
    });

    await new Promise((resolve, reject) => {
      this._webhookServer?.once("error", reject);
      this._webhookServer?.listen(this.webhookPort, this.webhookHost, () => {
        this._webhookServer?.removeListener("error", reject);
        resolve(undefined);
      });
    });
  }

  /**
   * 获取并缓存飞书 tenant_access_token
   * @returns {Promise<string>}
   */
  async _getTenantAccessToken() {
    const now = Date.now();
    if (this._tenantTokenCache && this._tenantTokenCache.expiresAt > now + 60_000) {
      return this._tenantTokenCache.token;
    }
    if (!this.appId || !this.appSecret) {
      throw new Error("Feishu appId/appSecret missing for outbound send");
    }

    const res = await this.fetchImpl(
      "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          app_id: this.appId,
          app_secret: this.appSecret,
        }),
      }
    );
    const data = /** @type {any} */ (await res.json());
    if (!res.ok || data.code !== 0 || !data.tenant_access_token) {
      const safeMsg = sanitizeLogText(String(data?.msg || res.status), 160);
      throw new Error(`Feishu tenant_access_token error: ${safeMsg}`);
    }

    this._tenantTokenCache = {
      token: data.tenant_access_token,
      expiresAt: now + Number(data.expire || 7200) * 1000,
    };
    return this._tenantTokenCache.token;
  }

  /**
   * 上传本地音频文件到飞书并返回 file_key
   * 飞书 OpenAPI 要求 msg_type="audio" 对应的上传 file_type 必须为 "opus"
   * @param {string} token
   * @param {string} filePath
   * @param {string} [fileName]
   * @param {string} [mimeType]
   * @param {number | null} [durationMs]
   * @returns {Promise<string>}
   */
  async _uploadAudioFile(token, filePath, fileName, mimeType, durationMs) {
    const audioBuf = fs.readFileSync(filePath);
    const name = fileName || path.basename(filePath) || "voice.opus";
    const ext = path.extname(name || filePath).toLowerCase();
    const resolvedMime =
      mimeType ||
      (ext === ".opus" || ext === ".ogg"
        ? "audio/ogg"
        : ext === ".wav"
          ? "audio/wav"
          : ext === ".mp3"
            ? "audio/mpeg"
            : "audio/ogg");

    const resolvedDurationMs =
      typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0
        ? Math.round(durationMs)
        : parseOggOpusDurationMs(audioBuf);

    const form = new FormData();
    form.append("file_type", "opus");
    form.append("file_name", name);
    if (typeof resolvedDurationMs === "number" && resolvedDurationMs > 0) {
      form.append("duration", String(Math.round(resolvedDurationMs)));
    }
    form.append("file", new Blob([audioBuf], { type: resolvedMime }), name);

    const res = await this.fetchImpl("https://open.feishu.cn/open-apis/im/v1/files", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
    });
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || data.code !== 0 || !data?.data?.file_key) {
      throw new Error(
        `Feishu upload audio failed: HTTP ${res.status} ${data?.msg || ""}`
      );
    }
    return String(data.data.file_key);
  }

  /**
   * 上传受控输出文档到飞书并返回 file_key
   * @param {string} token
   * @param {string} filePath
   * @param {string} [fileName]
   * @param {string} [mimeType]
   * @returns {Promise<string>}
   */
  async _uploadDocumentFile(token, filePath, fileName, mimeType) {
    const fileBuf = fs.readFileSync(filePath);
    const name = fileName || path.basename(filePath) || "output.txt";
    const ext = path.extname(name || filePath).toLowerCase();
    const feishuFileType = ext === ".pdf" ? "pdf" : "stream";
    const resolvedMime = mimeType || getMimeTypeForFile(ext);

    const form = new FormData();
    form.append("file_type", feishuFileType);
    form.append("file_name", name);
    form.append("file", new Blob([fileBuf], { type: resolvedMime }), name);

    const res = await this.fetchImpl("https://open.feishu.cn/open-apis/im/v1/files", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
    });
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || data.code !== 0 || !data?.data?.file_key) {
      throw new Error(
        `Feishu upload file failed: HTTP ${res.status} ${data?.msg || ""}`
      );
    }
    return String(data.data.file_key);
  }

  /**
   * 上传白名单表情包/配图到飞书并返回 image_key
   * @param {string} token
   * @param {string} imagePath
   * @param {string} [imageName]
   * @param {string} [mimeType]
   * @returns {Promise<string>}
   */
  async _uploadImageFile(token, imagePath, imageName, mimeType) {
    const imgBuf = fs.readFileSync(imagePath);
    const name = imageName || path.basename(imagePath) || "sticker.png";
    const resolvedMime = mimeType || getMimeTypeForFile(name);

    const form = new FormData();
    form.append("image_type", "message");
    form.append("image", new Blob([imgBuf], { type: resolvedMime }), name);

    const res = await this.fetchImpl("https://open.feishu.cn/open-apis/im/v1/images", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
    });
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || data.code !== 0 || !data?.data?.image_key) {
      throw new Error(
        `Feishu upload image failed: HTTP ${res.status} ${data?.msg || ""}`
      );
    }
    return String(data.data.image_key);
  }

  /**
   * 发送单条飞书消息（文本/文件/图片通用底层）
   * @param {string} token
   * @param {string} chatId
   * @param {'text'|'audio'|'file'|'image'} msgType
   * @param {Record<string, unknown>} contentObj
   */
  async _postFeishuMessage(token, chatId, msgType, contentObj) {
    const res = await this.fetchImpl(
      "https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          receive_id: chatId,
          msg_type: msgType,
          content: JSON.stringify(contentObj),
        }),
      }
    );
    const data = /** @type {any} */ (await res.json().catch(() => ({})));
    if (!res.ok || (typeof data.code === "number" && data.code !== 0)) {
      throw new Error(
        `Feishu send ${msgType} failed: HTTP ${res.status} ${data?.msg || ""}`
      );
    }
  }

  /**
   * 发送消息回飞书会话：
   * - [SILENT] 静默不发送；
   * - 命中 [voice] 且有合成音频时仅发送语音条消息（不重复发文本）；
   * - 含受控输出文件（action.filePath）时上传并发送 msg_type="file"；
   * - 含白名单表情包（action.imagePath）时上传并发送 msg_type="image"；
   * - 含文本时发送 msg_type="text"。
   * @param {string} chatId
   * @param {import('../types.mjs').OutboundAction} action
   * @returns {Promise<void>}
   */
  async send(chatId, action) {
    if (action.type === "silent") return;

    // 命中 [voice] 且已生成本地音频文件：仅发语音条，不重复发文本
    if (action.type === "voice" && action.filePath) {
      const token = await this._getTenantAccessToken();
      const fileKey = await this._uploadAudioFile(
        token,
        action.filePath,
        action.fileName,
        action.audioMimeType,
        action.audioDurationMs
      );
      await this._postFeishuMessage(token, chatId, "audio", { file_key: fileKey });
      return;
    }

    const rawOutboundText = action.text ? stripToolCalls(action.text) : "";
    const safeOutboundText =
      action.type === "system" && rawOutboundText
        ? /^\[系统提示\]/.test(rawOutboundText)
          ? rawOutboundText
          : `[系统提示] ${rawOutboundText}`
        : rawOutboundText;
    const hasText = Boolean(safeOutboundText);
    const hasFile = Boolean(action.filePath && action.type !== "voice");
    const hasImage = Boolean(
      action.imagePath ||
        (Array.isArray(action.generatedImages) && action.generatedImages.length > 0)
    );
    if (!hasText && !hasFile && !hasImage) return;

    const token = await this._getTenantAccessToken();

    if (hasText && safeOutboundText) {
      await this._postFeishuMessage(token, chatId, "text", { text: safeOutboundText });
    }

    const privDir = this._getPrivateWorkspaceDir();

    if (hasImage) {
      const isGeneratedImageAction = Boolean(
        action.isGeneratedImage === true || action.mediaKind === "image"
      );

      if (isGeneratedImageAction) {
        const genDir = this._getGeneratedImagesDir();
        const candidateItems =
          Array.isArray(action.generatedImages) && action.generatedImages.length > 0
            ? action.generatedImages
                .filter((g) => g && g.path)
                .map((g) => ({
                  path: g.path,
                  fileName: g.fileName || path.basename(g.path),
                  ledgerId: g.ledgerId,
                }))
            : action.imagePath
              ? [
                  {
                    path: action.imagePath,
                    fileName: action.imageName || path.basename(action.imagePath),
                    ledgerId: undefined,
                  },
                ]
              : [];

        if (!Array.isArray(action.generatedImageReceipts)) {
          action.generatedImageReceipts = [];
        }

        for (const item of candidateItems) {
          const imgPath = item.path;
          if (privDir && isPathInsidePrivateWorkspace(imgPath, privDir)) {
            this.logger.warn(
              `[feishu] Blocked private workspace generated image from uploading to Feishu: ${imgPath}`
            );
            action.generatedImageReceipts.push({
              ledgerId: item.ledgerId,
              fileName: item.fileName,
              channel: "feishu",
              status: "blocked",
              reason: "位于受保护私有目录，已拦截上传",
            });
            continue;
          }
          const verifiedGen = verifyGeneratedImagePath(imgPath, genDir);
          if (!verifiedGen.ok) {
            this.logger.warn(
              `[feishu] Blocked outbound generated image outside controlled generatedImagesDir: ${imgPath} (${verifiedGen.error})`
            );
            action.generatedImageReceipts.push({
              ledgerId: item.ledgerId,
              fileName: item.fileName,
              channel: "feishu",
              status: "blocked",
              reason: verifiedGen.error,
            });
            continue;
          }
          try {
            const imageKey = await this._uploadImageFile(
              token,
              verifiedGen.resolvedPath,
              verifiedGen.fileName,
              verifiedGen.mime
            );
            await this._postFeishuMessage(token, chatId, "image", {
              image_key: imageKey,
            });
            action.generatedImageReceipts.push({
              ledgerId: item.ledgerId,
              fileName: verifiedGen.fileName,
              channel: "feishu",
              status: "sent",
            });
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            action.generatedImageReceipts.push({
              ledgerId: item.ledgerId,
              fileName: verifiedGen.fileName,
              channel: "feishu",
              status: "failed",
              reason,
            });
            throw err;
          }
        }
      } else if (action.imagePath) {
        if (privDir && isPathInsidePrivateWorkspace(action.imagePath, privDir)) {
          this.logger.warn(
            `[feishu] Blocked private workspace image from uploading to Feishu: ${action.imagePath}`
          );
          if (action.stickerReceipt) {
            action.stickerReceipt.delivered = false;
            action.stickerReceipt.reason = "位于受保护私有目录，已拦截上传";
          }
        } else {
          const whitelistDir = this._getStickerWhitelistDir();
          const verifiedSticker = resolveSticker(
            action.stickerId || action.imageName || path.basename(action.imagePath),
            whitelistDir
          );
          if (
            verifiedSticker &&
            fs.realpathSync(action.imagePath) === verifiedSticker.filePath
          ) {
            try {
              const imageKey = await this._uploadImageFile(
                token,
                verifiedSticker.filePath,
                verifiedSticker.fileName,
                verifiedSticker.mimeType
              );
              await this._postFeishuMessage(token, chatId, "image", {
                image_key: imageKey,
              });
              if (action.stickerReceipt) {
                action.stickerReceipt.delivered = true;
              }
            } catch (err) {
              const reason = err instanceof Error ? err.message : String(err);
              this.logger.warn(`[feishu] Failed to upload/send sticker image: ${reason}`);
              if (action.stickerReceipt) {
                action.stickerReceipt.delivered = false;
                action.stickerReceipt.reason = reason;
              }
              throw err;
            }
          } else {
            this.logger.warn(
              `[feishu] Blocked outbound image outside whitelistDir: ${action.imagePath}`
            );
            if (action.stickerReceipt) {
              action.stickerReceipt.delivered = false;
              action.stickerReceipt.reason = "未通过白名单目录校验";
            }
          }
        }
      }
    }

    if (hasFile && action.filePath) {
      if (privDir && isPathInsidePrivateWorkspace(action.filePath, privDir)) {
        this.logger.warn(
          `[feishu] Blocked private workspace file from uploading to Feishu: ${action.filePath}`
        );
      } else {
        const outDir = this._getButlerOutputDir();
        let verifiedFile = resolveControlledOutputPath(action.filePath, outDir);
        if (!verifiedFile.ok) {
          const packedDir = path.join(this._getWorkspaceIoDir(), "packed");
          const verifiedPacked = verifyPackedArchivePath(action.filePath, packedDir);
          if (verifiedPacked.ok) {
            verifiedFile = verifiedPacked;
          }
        }
        if (verifiedFile.ok) {
          if (verifiedFile.size > FEISHU_MAX_UPLOAD_FILE_BYTES) {
            const sizeMb = (verifiedFile.size / (1024 * 1024)).toFixed(1);
            this.logger.warn(
              `[feishu] Packed/output file exceeds Feishu 30MB upload limit (${sizeMb}MB): ${verifiedFile.fileName}`
            );
            await this._postFeishuMessage(token, chatId, "text", {
              text: `打包好的文件「${action.fileName || verifiedFile.fileName}」有 ${sizeMb}MB，超过了飞书 30MB 的单文件上传上限，你可以直接去 WebChat 聊天页里点卡片下载。`,
            });
          } else {
            const fileKey = await this._uploadDocumentFile(
              token,
              verifiedFile.resolvedPath,
              action.fileName || verifiedFile.fileName,
              action.fileMimeType || verifiedFile.mimeType
            );
            await this._postFeishuMessage(token, chatId, "file", {
              file_key: fileKey,
            });
          }
        } else {
          this.logger.warn(
            `[feishu] Blocked outbound file outside controlled outputDir/packedDir: ${verifiedFile.error}`
          );
        }
      }
    }
  }

  /**
   * @returns {Promise<void>}
   */
  async stop() {
    if (this._webhookServer) {
      const srv = this._webhookServer;
      this._webhookServer = null;
      await new Promise((resolve) => srv.close(() => resolve(undefined)));
    }
    if (this._wsClient && typeof this._wsClient.close === "function") {
      try {
        await this._wsClient.close();
      } catch {
        // ignore
      }
      this._wsClient = null;
    }
    this._wsConnected = false;
  }
}
