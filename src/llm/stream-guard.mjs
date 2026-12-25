// @ts-check

import { extractVoiceInlineCues, S3_INLINE_CUE_MAP } from "../audio/tts-pipeline.mjs";

export { extractVoiceInlineCues, S3_INLINE_CUE_MAP };

const SILENT_TOKEN = "[SILENT]";
const SILENT_PREFIX_RE = /^\s*\[SILENT\](?:[\s.,!?;:。，！？；：]|$)/i;
const LEADING_VOICE_TAG_RE = /^\s*(\[voice\s*[:：]\s*([^\]]*)\])\s*/i;
const LEADING_INLINE_VOICE_TAG_RE = /^\[voice\s*[:：]\s*([^\]]*)\][ \t]*/i;
const INLINE_VOICE_TAG_RE = /\[voice\s*[:：]\s*[^\]]*\][ \t]*/gi;
const STICKER_TAG_RE = /`?\[(?:sticker|img)\s*[:：]\s*([^\]]*)\]`?/gi;
const LEADING_STICKER_TAG_RE = /^`?\[(?:sticker|img)\s*[:：]\s*([^\]]*)\]`?/i;
const TOOL_CALL_OPEN_RE = /<tool_call(?=\s|>|\/|:|$)/i;
const TOOL_CALL_BLOCK_RE = /<tool_call\b([^>]*)>([\s\S]*?)<\/tool_call\s*>/gi;
const TOOL_CALL_ORPHAN_CLOSE_RE = /<\/tool_call\s*>/gi;
const DSML_TAG_START_RE = /<\s*\/?\s*[|｜]\s*DSML\s*[|｜]/i;
const DSML_OPEN_RE = /<\s*[|｜]\s*DSML\s*[|｜]/i;
const DSML_CALLS_BLOCK_RE =
  /<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\b[^>]*>[\s\S]*?<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\s*>/gi;
const DSML_INVOKE_BLOCK_RE =
  /<\s*[|｜]\s*DSML\s*[|｜]\s*invoke\b([^>]*)>([\s\S]*?)<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s*>/gi;
const DSML_PARAM_BLOCK_RE =
  /<\s*[|｜]\s*DSML\s*[|｜]\s*parameter\b([^>]*)>([\s\S]*?)<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*parameter\s*>/gi;
const DSML_ANY_TAG_RE = /<\s*\/?\s*[|｜]\s*DSML\s*[|｜][^>]*>/gi;
const MAX_VOICE_HEADER_LEN = 64;
const MAX_STICKER_TAG_LEN = 64;

/** 相对语速档位映射（支持中文口语与规范英文枚举） */
const VOICE_SPEED_TIER_LABEL_MAP = Object.freeze({
  慢: "slow",
  放慢: "slow",
  偏慢: "slightly_slow",
  正常: "normal",
  偏快: "slightly_fast",
  快: "fast",
  急促: "fast",
  slow: "slow",
  slightly_slow: "slightly_slow",
  normal: "normal",
  slightly_fast: "slightly_fast",
  fast: "fast",
});

/** 仅单段标签时也视为速度档位的纯快慢词（不含兼具语气义的"急促"） */
const SOLO_SPEED_TIER_SET = new Set(["慢", "放慢", "偏慢", "正常", "偏快", "快"]);

/**
 * 解析句首 [voice: ...] 内部参数，兼容全/半角逗号与冒号/等号：
 * - 显式倍速：[voice: 轻快, speed=1.12] / [voice: 温柔, 语速=0.92] / [voice: 轻快, 1.12]
 * - 相对档位：[voice: 温柔, 慢] / 放慢 / 偏慢 / 正常 / 偏快 / 快 / 急促
 * - 仅写语气：[voice: 温柔]
 *
 * @param {string} rawInner
 * @returns {{
 *   voiceStyle: string,
 *   voiceSpeedOverride?: number,
 *   voiceSpeedTier?: 'slow' | 'slightly_slow' | 'normal' | 'slightly_fast' | 'fast'
 * }}
 */
export function parseVoiceHeaderSpec(rawInner) {
  const parts = String(rawInner || "")
    .split(/[,，]/)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return { voiceStyle: "natural" };
  }

  let voiceStyle = "";
  /** @type {number | undefined} */
  let voiceSpeedOverride;
  /** @type {'slow' | 'slightly_slow' | 'normal' | 'slightly_fast' | 'fast' | undefined} */
  let voiceSpeedTier;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const explicitMatch =
      part.match(/^(?:speed|语速)\s*[=:：]\s*(\d+(?:\.\d+)?)\s*(?:x|倍)?$/i) ||
      part.match(/^(\d+(?:\.\d+)?)\s*(?:x|倍)?$/i);
    if (explicitMatch) {
      const parsedNum = Number(explicitMatch[1]);
      if (Number.isFinite(parsedNum) && parsedNum > 0 && voiceSpeedOverride === undefined) {
        voiceSpeedOverride = parsedNum;
      }
      continue;
    }

    const lowerPart = part.toLowerCase();
    const mappedTier =
      VOICE_SPEED_TIER_LABEL_MAP[part] || VOICE_SPEED_TIER_LABEL_MAP[lowerPart];
    if (mappedTier && (i > 0 || (parts.length === 1 && SOLO_SPEED_TIER_SET.has(part)))) {
      if (!voiceSpeedTier) {
        voiceSpeedTier = mappedTier;
      }
      continue;
    }

    if (!voiceStyle) {
      voiceStyle = part;
    }
  }

  return {
    voiceStyle: voiceStyle || "natural",
    ...(voiceSpeedOverride !== undefined ? { voiceSpeedOverride } : {}),
    ...(voiceSpeedTier ? { voiceSpeedTier } : {}),
  };
}

/**
 * 剥离正文非开头处误出现的闭合 [voice: ...] 标签（未触发语音合成时避免裸露在聊天气泡中）
 * 仅剥离完整闭合且标签头长度 <= maxVoiceHeaderLen 的标签，未闭合标签保留原样。
 * @param {string} text
 * @param {number} [maxVoiceHeaderLen]
 * @returns {string}
 */
export function stripInlineVoiceTags(text, maxVoiceHeaderLen = MAX_VOICE_HEADER_LEN) {
  const raw = String(text || "");
  if (!raw) return "";
  const limit = Math.max(8, maxVoiceHeaderLen);
  return raw
    .replace(INLINE_VOICE_TAG_RE, (full) => {
      const closePos = full.indexOf("]");
      return closePos !== -1 && closePos + 1 <= limit ? "" : full;
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 从文本中提取首个 [sticker: 名字] / [img: 名字] 标记并清洗所有此类标记
 * @param {string} text
 * @returns {{ cleanText: string, requestedSticker?: string }}
 */
export function stripOutboundStickerTags(text) {
  const raw = String(text || "");
  if (!raw) return { cleanText: "" };
  /** @type {string | undefined} */
  let requestedSticker;
  const cleanText = raw
    .replace(STICKER_TAG_RE, (_full, namePart) => {
      const candidate = String(namePart || "").trim();
      if (!requestedSticker && candidate) {
        requestedSticker = candidate;
      }
      return "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return requestedSticker ? { cleanText, requestedSticker } : { cleanText };
}

/**
 * 彻底剥离推理模型输出的 <think>...</think> 思考链
 * 支持多段 <think>、大小写、未闭合尾部 <think> 以及省略开标签的孤立 </think>
 *
 * @param {string} text
 * @returns {string}
 */
export function stripThinking(text) {
  if (typeof text !== "string" || !text) return "";

  let cleaned = text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "");

  // 若存在未闭合的 <think>（例如输出被截断），剥离其后的思考残留
  const unclosedIdx = cleaned.search(/<think\b[^>]*>/i);
  if (unclosedIdx !== -1) {
    cleaned = cleaned.slice(0, unclosedIdx);
  }

  // 若推理模型省略了开头 <think> 直接输出 "...推理内容...</think>正文"，剥离 </think> 之前的内容
  const orphanCloseMatch = cleaned.match(/<\/think>/i);
  if (orphanCloseMatch && orphanCloseMatch.index !== undefined) {
    cleaned = cleaned.slice(orphanCloseMatch.index + orphanCloseMatch[0].length);
  }

  return cleaned.trim();
}

/**
 * 彻底剥离模型误输出在正文中的 <tool_call ...>...</tool_call> 与 DeepSeek DSML 工具标签
 * （同时兼容半角 | 与全角 ｜ 及可选空白，含未闭合尾部及孤立闭合标签）
 * @param {string} text
 * @returns {string}
 */
export function stripToolCalls(text) {
  if (typeof text !== "string" || !text) return "";

  let cleaned = text.replace(/<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi, "");

  // 剥离 DeepSeek DSML 完整块（calls / function_calls / invoke / parameter）
  cleaned = cleaned.replace(DSML_CALLS_BLOCK_RE, "");
  cleaned = cleaned.replace(DSML_INVOKE_BLOCK_RE, "");
  cleaned = cleaned.replace(DSML_PARAM_BLOCK_RE, "");

  // 若存在未闭合的 <tool_call 或 DSML 起始标记，剥离其后的全部残留源码片段
  const unclosedXmlIdx = cleaned.search(TOOL_CALL_OPEN_RE);
  const unclosedDsmlIdx = cleaned.search(DSML_OPEN_RE);
  let unclosedIdx = -1;
  if (unclosedXmlIdx !== -1 && unclosedDsmlIdx !== -1) {
    unclosedIdx = Math.min(unclosedXmlIdx, unclosedDsmlIdx);
  } else {
    unclosedIdx = unclosedXmlIdx !== -1 ? unclosedXmlIdx : unclosedDsmlIdx;
  }
  if (unclosedIdx !== -1) {
    cleaned = cleaned.slice(0, unclosedIdx);
  }

  cleaned = cleaned.replace(TOOL_CALL_ORPHAN_CLOSE_RE, "");
  cleaned = cleaned.replace(DSML_ANY_TAG_RE, "");

  return cleaned
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * 从 DeepSeek DSML 文本正文中解析工具调用（兼容半角 `|` 与全角 `｜` 及竖线两侧可选空格）：
 * 支持多个 `<|DSML|invoke name="...">` 及其 `<|DSML|parameter name="..." string="true|false">`。
 * - `string="false"` 时按 JSON（number / boolean / null / object / array）转型；
 * - 若存在未闭合或畸形 DSML 标签，记录 malformedCount 供上层剥离并安全降级。
 *
 * @param {string} rawText
 * @returns {{
 *   hasToolCallMarkup: boolean,
 *   toolCalls: import('../types.mjs').LlmToolCall[],
 *   malformedCount: number,
 *   cleanText: string
 * }}
 */
export function parseDsmlToolCalls(rawText) {
  const withoutThink = stripThinking(typeof rawText === "string" ? rawText : String(rawText || ""));
  if (!DSML_TAG_START_RE.test(withoutThink)) {
    return {
      hasToolCallMarkup: false,
      toolCalls: [],
      malformedCount: 0,
      cleanText: withoutThink,
    };
  }

  /** @type {import('../types.mjs').LlmToolCall[]} */
  const toolCalls = [];
  let malformedCount = 0;

  // 逐个匹配完整闭合的 invoke 块
  let strippedInvokes = "";
  let lastInvokeEnd = 0;
  DSML_INVOKE_BLOCK_RE.lastIndex = 0;
  let invokeMatch;
  while ((invokeMatch = DSML_INVOKE_BLOCK_RE.exec(withoutThink)) !== null) {
    strippedInvokes += withoutThink.slice(lastInvokeEnd, invokeMatch.index);
    lastInvokeEnd = invokeMatch.index + invokeMatch[0].length;

    const invokeAttrs = invokeMatch[1] || "";
    const invokeBody = invokeMatch[2] || "";
    const nameMatch = invokeAttrs.match(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
    const toolName = (nameMatch?.[1] || nameMatch?.[2] || nameMatch?.[3] || "").trim();

    if (!toolName) {
      malformedCount += 1;
      continue;
    }

    /** @type {Record<string, unknown>} */
    const argsObj = {};
    let paramMalformed = false;
    let remainingBody = "";
    let lastParamEnd = 0;

    DSML_PARAM_BLOCK_RE.lastIndex = 0;
    let paramMatch;
    while ((paramMatch = DSML_PARAM_BLOCK_RE.exec(invokeBody)) !== null) {
      remainingBody += invokeBody.slice(lastParamEnd, paramMatch.index);
      lastParamEnd = paramMatch.index + paramMatch[0].length;

      const paramAttrs = paramMatch[1] || "";
      const rawParamVal = paramMatch[2] ?? "";
      const pNameMatch = paramAttrs.match(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
      const paramName = (pNameMatch?.[1] || pNameMatch?.[2] || pNameMatch?.[3] || "").trim();
      if (!paramName) {
        paramMalformed = true;
        continue;
      }

      const strFlagMatch = paramAttrs.match(/\bstring\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
      const isStringFlag = (strFlagMatch?.[1] || strFlagMatch?.[2] || strFlagMatch?.[3] || "")
        .trim()
        .toLowerCase();

      if (isStringFlag === "false") {
        const trimmedVal = rawParamVal.trim();
        if (!trimmedVal) {
          paramMalformed = true;
          continue;
        }
        try {
          argsObj[paramName] = JSON.parse(trimmedVal);
        } catch {
          paramMalformed = true;
        }
      } else {
        argsObj[paramName] = rawParamVal;
      }
    }
    remainingBody += invokeBody.slice(lastParamEnd);

    // 若 invoke 体内仍有未闭合或残留的 DSML parameter 标签，视为畸形
    if (DSML_TAG_START_RE.test(remainingBody)) {
      paramMalformed = true;
    }

    if (paramMalformed) {
      malformedCount += 1;
    } else {
      toolCalls.push({
        id: `call_dsml_${toolCalls.length + 1}`,
        type: "function",
        function: {
          name: toolName,
          arguments: JSON.stringify(argsObj),
        },
      });
    }
  }
  strippedInvokes += withoutThink.slice(lastInvokeEnd);

  // 检查剩余文本中是否存在未闭合的 invoke/parameter 或多余孤立 DSML 标记（排除合法成对 calls 容器）
  const withoutWrapperCalls = strippedInvokes.replace(
    /<\s*\/?\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\b[^>]*>/gi,
    ""
  );
  if (DSML_TAG_START_RE.test(withoutWrapperCalls)) {
    malformedCount += 1;
  }
  // 检查 outer calls 容器是否成对闭合（防止 < | DSML | calls> 截断未闭合）
  const openCallsCount = (
    strippedInvokes.match(/<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\b[^>]*>/gi) || []
  ).length;
  const closeCallsCount = (
    strippedInvokes.match(/<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\s*>/gi) || []
  ).length;
  if (openCallsCount !== closeCallsCount) {
    malformedCount += 1;
  }
  if (toolCalls.length === 0 && malformedCount === 0) {
    malformedCount += 1;
  }

  return {
    hasToolCallMarkup: true,
    toolCalls,
    malformedCount,
    cleanText: stripToolCalls(withoutThink),
  };
}

/**
 * 从模型文本正文中兜底解析 <tool_call name="...">JSON参数</tool_call> 与 DeepSeek DSML 工具调用
 * （支持单个或多个标签，容忍前后空白与换行，兼容半角 `|` 与全角 `｜`）
 * - 先剥离 <think>...</think>，避免推理思考链中的举例触发真实工具调用；
 * - 若检测到工具标记但存在未闭合标签、缺失工具名或参数畸形，记录 malformedCount 供上层安全降级。
 *
 * @param {string} rawText
 * @returns {{
 *   hasToolCallMarkup: boolean,
 *   toolCalls: import('../types.mjs').LlmToolCall[],
 *   malformedCount: number,
 *   cleanText: string
 * }}
 */
export function parseXmlToolCalls(rawText) {
  const withoutThink = stripThinking(typeof rawText === "string" ? rawText : String(rawText || ""));
  const hasXmlOpen = TOOL_CALL_OPEN_RE.test(withoutThink);
  const hasXmlClose = /<\/tool_call\s*>/i.test(withoutThink);
  const hasDsml = DSML_TAG_START_RE.test(withoutThink);

  if (!hasXmlOpen && !hasXmlClose && !hasDsml) {
    return {
      hasToolCallMarkup: false,
      toolCalls: [],
      malformedCount: 0,
      cleanText: withoutThink,
    };
  }

  /** @type {import('../types.mjs').LlmToolCall[]} */
  const toolCalls = [];
  let malformedCount = 0;

  if (hasXmlOpen || hasXmlClose) {
    let lastEnd = 0;

    TOOL_CALL_BLOCK_RE.lastIndex = 0;
    let match;
    while ((match = TOOL_CALL_BLOCK_RE.exec(withoutThink)) !== null) {
      const gap = withoutThink.slice(lastEnd, match.index);
      if (TOOL_CALL_OPEN_RE.test(gap) || /<\/tool_call\s*>/i.test(gap)) {
        malformedCount += 1;
      }

      const attrStr = match[1] || "";
      let bodyStr = (match[2] || "").trim();
      const fencedMatch = bodyStr.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
      if (fencedMatch) {
        bodyStr = fencedMatch[1].trim();
      }

      const nameMatch = attrStr.match(/\bname\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/i);
      let toolName = (nameMatch?.[1] || nameMatch?.[2] || nameMatch?.[3] || "").trim();

      let parsedOk = false;
      /** @type {Record<string, unknown>} */
      let argsObj = {};

      if (bodyStr) {
        try {
          const parsed = JSON.parse(bodyStr);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (!toolName && typeof parsed.name === "string" && parsed.name.trim()) {
              toolName = parsed.name.trim();
              if (parsed.arguments === undefined) {
                parsedOk = true;
              } else if (
                parsed.arguments &&
                typeof parsed.arguments === "object" &&
                !Array.isArray(parsed.arguments)
              ) {
                argsObj = parsed.arguments;
                parsedOk = true;
              } else if (typeof parsed.arguments === "string") {
                const nested = JSON.parse(parsed.arguments);
                if (nested && typeof nested === "object" && !Array.isArray(nested)) {
                  argsObj = nested;
                  parsedOk = true;
                }
              }
            } else {
              argsObj = parsed;
              parsedOk = true;
            }
          }
        } catch {
          parsedOk = false;
        }
      }

      if (parsedOk && toolName) {
        toolCalls.push({
          id: `call_xml_${toolCalls.length + 1}`,
          type: "function",
          function: {
            name: toolName,
            arguments: JSON.stringify(argsObj),
          },
        });
      } else {
        malformedCount += 1;
      }

      lastEnd = match.index + match[0].length;
    }

    const tail = withoutThink.slice(lastEnd);
    if (TOOL_CALL_OPEN_RE.test(tail) || /<\/tool_call\s*>/i.test(tail)) {
      malformedCount += 1;
    }
  }

  if (hasDsml) {
    const dsmlParsed = parseDsmlToolCalls(withoutThink);
    for (const tc of dsmlParsed.toolCalls) {
      toolCalls.push(tc);
    }
    malformedCount += dsmlParsed.malformedCount;
  }

  return {
    hasToolCallMarkup: true,
    toolCalls,
    malformedCount,
    cleanText: stripToolCalls(withoutThink),
  };
}

/**
 * 对整段模型原始输出执行出站清洗：
 * 1. 剥离 <think> 思考链；
 * 2. 拦截 [SILENT] 暗号；
 * 3. 仅当整条回复最开头（忽略前导空白）为合法 [voice: 语气]（标签头长度 <= 48）时判为 voice 模式并剥离句首标签；
 *    若闭合的 [voice: ...] 误出现在正文非开头处（如中间或第二行），不触发语音合成，并在出站前剥离该标签避免裸露在聊天气泡中。
 *
 * @param {string} rawText
 * @param {{ maxVoiceHeaderLen?: number }} [opts]
 * @returns {import('../types.mjs').OutboundAction}
 */
export function parseOutboundOutput(rawText, opts = {}) {
  const maxVoiceHeaderLen = Math.max(8, opts.maxVoiceHeaderLen ?? MAX_VOICE_HEADER_LEN);
  const withoutThink = stripToolCalls(stripThinking(rawText));
  if (!withoutThink || SILENT_PREFIX_RE.test(withoutThink)) {
    return { type: "silent", text: "" };
  }

  const voiceMatch = withoutThink.match(LEADING_VOICE_TAG_RE);
  if (voiceMatch && voiceMatch[1].length <= maxVoiceHeaderLen) {
    const parsedVoice = parseVoiceHeaderSpec(voiceMatch[2] || "");
    const rawVoiceBody = stripInlineVoiceTags(
      withoutThink.slice(voiceMatch[0].length),
      maxVoiceHeaderLen
    );
    if (!rawVoiceBody || SILENT_PREFIX_RE.test(rawVoiceBody)) {
      return { type: "silent", text: "" };
    }
    const { cleanText: bodyWithoutSticker, requestedSticker } = stripOutboundStickerTags(rawVoiceBody);
    const { cleanText, ttsInputText, inlineCueCount } = extractVoiceInlineCues(bodyWithoutSticker);
    if (!cleanText && !requestedSticker) {
      return { type: "silent", text: "" };
    }
    return {
      type: "voice",
      text: cleanText,
      ttsInputText,
      inlineCueCount,
      voiceStyle: parsedVoice.voiceStyle,
      ...(parsedVoice.voiceSpeedOverride !== undefined
        ? { voiceSpeedOverride: parsedVoice.voiceSpeedOverride }
        : {}),
      ...(parsedVoice.voiceSpeedTier ? { voiceSpeedTier: parsedVoice.voiceSpeedTier } : {}),
      ...(requestedSticker ? { requestedSticker } : {}),
    };
  }

  const withoutInlineVoice = stripInlineVoiceTags(withoutThink, maxVoiceHeaderLen);
  const { cleanText, requestedSticker } = stripOutboundStickerTags(withoutInlineVoice);
  return {
    type: "text",
    text: cleanText,
    ...(requestedSticker ? { requestedSticker } : {}),
  };
}

/**
 * 检查字符串是否可能是目标关键字（如 "[SILENT]"）的前缀
 * @param {string} candidate
 * @param {string} target
 * @returns {boolean}
 */
function couldBePrefix(candidate, target) {
  const lowerC = candidate.toLowerCase();
  const lowerT = target.toLowerCase();
  if (lowerC.length >= lowerT.length) {
    return lowerC.startsWith(lowerT);
  }
  return lowerT.startsWith(lowerC);
}

/**
 * 检查字符串是否可能是 DeepSeek DSML 标记（如 `< | DSML | ...` / `<｜DSML｜...` / `</ | DSML | ...`）的前缀
 * @param {string} str
 * @returns {boolean}
 */
function couldBeDsmlPrefix(str) {
  if (!str || !str.startsWith("<")) return false;
  const compact = str.replace(/\s+/g, "").replace(/｜/g, "|").toLowerCase();
  if (!compact.startsWith("<")) return false;
  if (compact === "<" || compact === "</") return true;
  if ("<|dsml|".startsWith(compact) || "</|dsml|".startsWith(compact)) return true;
  if (compact.startsWith("<|dsml|") || compact.startsWith("</|dsml|")) return true;
  return false;
}

/**
 * 检查去除前导空白后的首块文本是否处于 "[voice:" / "[voice：" 前缀或标签头缓冲阶段
 * @param {string} trimmedStart
 * @returns {boolean}
 */
function couldBeVoiceHeader(trimmedStart) {
  const lower = trimmedStart.toLowerCase();
  if (lower.length < 7) {
    return "[voice:".startsWith(lower) || "[voice：".startsWith(lower);
  }
  return /^\[voice\s*[:：]/i.test(trimmedStart) || /^\[voice\s+$/i.test(trimmedStart);
}

/**
 * 检查字符串开头是否可能是 [sticker: ...] / `[sticker: ...]` 或 [img: ...] 标记
 * @param {string} str
 * @returns {boolean}
 */
function couldBeStickerTag(str) {
  if (!str) return false;
  if (str === "`") return true;
  const inner = str.startsWith("`") ? str.slice(1) : str;
  if (!inner || !inner.startsWith("[")) return false;
  const lower = inner.toLowerCase();
  if (
    "[sticker:".startsWith(lower) ||
    "[sticker：".startsWith(lower) ||
    "[img:".startsWith(lower) ||
    "[img：".startsWith(lower)
  ) {
    return true;
  }
  return (
    /^\[(?:sticker|img)\s*[:：]/i.test(inner) ||
    /^\[(?:sticker|img)\s+$/i.test(inner)
  );
}

/**
 * 流式出站守卫：
 * - 在流式推送期间实时滤除 <think>...</think>；
 * - 首块缓冲门禁（判定前零输出）：在语义判定完成前严禁推送 onTyping / onCleanChunk；
 * - [SILENT] 判定：缓冲至最多 8 个有效字符，一旦前缀命中 [SILENT]，立即判为 silent，全程 0 typing、0 chunk；
 * - [voice: ...] 判定（仅认整条回复最开头）：前导空白后匹配 [voice: 则持续缓冲直至闭合 ']'（48 字符内未闭合降级普通文本），
 *   一旦提取到完整句首标签，整条回复判为 voice 模式，后续所有内容留在缓冲区直到流结束，全程 0 typing、0 chunk；
 * - 普通文本判定：排除 [SILENT] 与 [voice: 且满首块门禁字数后立即放行并流式推送后续 chunk。
 *
 * @param {{
 *   minFirstChunkChars?: number,
 *   maxVoiceHeaderLen?: number,
 *   onTyping?: () => void,
 *   onCleanChunk?: (chunk: string) => void
 * }} [opts]
 */
export function createStreamGuard(opts = {}) {
  const minFirstChunkChars = Math.max(1, opts.minFirstChunkChars ?? 8);
  const maxVoiceHeaderLen = Math.max(8, opts.maxVoiceHeaderLen ?? MAX_VOICE_HEADER_LEN);
  let rawAll = "";
  let inThink = false;
  let toolCallHeld = false;
  let tagBuffer = "";
  /** @type {'pending' | 'text' | 'voice' | 'silent'} */
  let mode = "pending";
  let typingEmitted = false;
  let prefixBuffer = "";
  let stickerTagBuffer = "";
  let emittedText = "";

  function emitTypingOnce() {
    if (typingEmitted || toolCallHeld || mode === "silent" || mode === "voice") return;
    typingEmitted = true;
    opts.onTyping?.();
  }

  /**
   * 推送最终可见片段（内部已剔除 [sticker: ...] / [img: ...]）
   * @param {string} safeText
   */
  function emitRawVisible(safeText) {
    if (!safeText || toolCallHeld || mode === "silent" || mode === "voice") return;
    emitTypingOnce();
    emittedText += safeText;
    opts.onCleanChunk?.(safeText);
  }

  /**
   * 过滤流式正文中的 [sticker: 名字] / [img: 名字] 标记后再推送可见文本
   * @param {string} text
   */
  function emitVisible(text) {
    if (!text || toolCallHeld || mode === "silent" || mode === "voice") return;
    let data = stickerTagBuffer + text;
    stickerTagBuffer = "";

    while (data.length > 0) {
      const bracketIdx = data.indexOf("[");
      const tickIdx = data.indexOf("`");
      let idx = -1;
      if (bracketIdx !== -1 && tickIdx !== -1) {
        idx = Math.min(bracketIdx, tickIdx);
      } else {
        idx = bracketIdx !== -1 ? bracketIdx : tickIdx;
      }
      if (idx === -1) {
        emitRawVisible(data);
        return;
      }
      if (idx > 0) {
        emitRawVisible(data.slice(0, idx));
        data = data.slice(idx);
      }
      // 若是反引号开头且尚未看到闭合反引号，检查是否是 `[sticker: ...]` 的前缀
      if (data.startsWith("`")) {
        const matchedWithTick = data.match(/^`\[(?:sticker|img)\s*[:：]\s*([^\]]*)\]`/i);
        if (matchedWithTick) {
          data = data.slice(matchedWithTick[0].length);
          continue;
        }
        const matchedHalfTick = data.match(/^`\[(?:sticker|img)\s*[:：]\s*([^\]]*)\]$/i);
        if (matchedHalfTick && data.length < MAX_STICKER_TAG_LEN) {
          stickerTagBuffer = data;
          return;
        }
        if (couldBeStickerTag(data) && data.length < MAX_STICKER_TAG_LEN) {
          const closeIdx = data.indexOf("]");
          if (closeIdx === -1) {
            stickerTagBuffer = data;
            return;
          }
        }
        emitRawVisible("`");
        data = data.slice(1);
        continue;
      }
      const matched = data.match(LEADING_STICKER_TAG_RE);
      if (matched) {
        data = data.slice(matched[0].length);
        continue;
      }
      const matchedVoice = data.match(LEADING_INLINE_VOICE_TAG_RE);
      if (matchedVoice) {
        const voiceClosePos = data.indexOf("]");
        if (voiceClosePos !== -1 && voiceClosePos + 1 <= maxVoiceHeaderLen) {
          data = data.slice(matchedVoice[0].length);
          continue;
        }
      }
      const closeIdx = data.indexOf("]");
      if (
        closeIdx === -1 &&
        ((couldBeStickerTag(data) && data.length < MAX_STICKER_TAG_LEN) ||
          (couldBeVoiceHeader(data) && data.length < maxVoiceHeaderLen))
      ) {
        stickerTagBuffer = data;
        return;
      }
      emitRawVisible("[");
      data = data.slice(1);
    }
  }

  /**
   * 尝试解析已积累的非 think 前缀缓冲
   */
  function flushPrefixBuffer() {
    if (toolCallHeld || mode === "silent" || mode === "voice") return;
    if (mode === "text") {
      if (prefixBuffer) {
        emitVisible(prefixBuffer);
        prefixBuffer = "";
      }
      return;
    }

    const trimmedStart = prefixBuffer.trimStart();
    if (!trimmedStart) return;

    // 0. 高危 <tool_call 与 DSML 前缀拦截：在首块门禁内绝不放行任何工具调用起始前缀
    if (
      couldBePrefix(trimmedStart, "<tool_call") ||
      TOOL_CALL_OPEN_RE.test(trimmedStart) ||
      couldBeDsmlPrefix(trimmedStart) ||
      DSML_TAG_START_RE.test(trimmedStart)
    ) {
      if (TOOL_CALL_OPEN_RE.test(trimmedStart) || DSML_TAG_START_RE.test(trimmedStart)) {
        toolCallHeld = true;
        prefixBuffer = "";
      }
      return;
    }

    // 1. 仍在可能是 [SILENT] 的前缀阶段：继续缓冲，不泄露任何字符
    if (couldBePrefix(trimmedStart, SILENT_TOKEN)) {
      if (trimmedStart.length >= SILENT_TOKEN.length) {
        if (SILENT_PREFIX_RE.test(trimmedStart)) {
          mode = "silent";
          prefixBuffer = "";
          return;
        }
        // 形如 "[SILENTx" 不再是合法暗号，继续走后续判定
      } else {
        return;
      }
    }

    // 2. 检查是否以 [voice: 开头（仅认整条回复最开头）：持续缓冲至闭合 ']'（48 字符内未闭合则降级普通文本）
    if (couldBeVoiceHeader(trimmedStart)) {
      const closeBracket = trimmedStart.indexOf("]");
      if (closeBracket === -1) {
        if (trimmedStart.length < maxVoiceHeaderLen) {
          return;
        }
        // 超过最大标签头长度仍未闭合 ']'，降级按普通文本放行
      } else if (
        closeBracket + 1 <= maxVoiceHeaderLen &&
        /^\[voice\s*[:：]/i.test(trimmedStart)
      ) {
        mode = "voice";
        prefixBuffer = "";
        return;
      }
    }

    // 2.5 若开头为 [sticker: ...] / [img: ...]：缓冲至闭合 ']' 并先剥离，不向前端泄露标记原文
    if (couldBeStickerTag(trimmedStart)) {
      const closeBracket = trimmedStart.indexOf("]");
      if (closeBracket === -1) {
        if (trimmedStart.length < MAX_STICKER_TAG_LEN) {
          return;
        }
      } else {
        const leadingSticker = trimmedStart.match(LEADING_STICKER_TAG_RE);
        if (leadingSticker) {
          prefixBuffer = trimmedStart.slice(leadingSticker[0].length);
          if (prefixBuffer.trimStart()) {
            flushPrefixBuffer();
          }
          return;
        }
      }
    }

    // 3. 首块 8 字符缓冲门禁：有效字符不足 minFirstChunkChars 时继续缓冲
    if (trimmedStart.length < minFirstChunkChars) {
      return;
    }

    // 4. 确认是正常可见正文且已满门禁字数，先推 typing 再放行首帧
    mode = "text";
    emitVisible(trimmedStart);
    prefixBuffer = "";
  }

  /**
   * 处理不含 <think> 标签的可见候选文本
   * @param {string} chunk
   */
  function feedCleanCandidate(chunk) {
    if (!chunk || toolCallHeld || mode === "silent" || mode === "voice") return;
    if (mode === "text") {
      emitVisible(chunk);
    } else {
      prefixBuffer += chunk;
      flushPrefixBuffer();
    }
  }

  return {
    /**
     * 推入一个模型原始分片
     * @param {string} chunk
     */
    push(chunk) {
      if (!chunk) return;
      rawAll += chunk;
      if (toolCallHeld || mode === "silent" || mode === "voice") {
        return;
      }
      let data = tagBuffer + chunk;
      tagBuffer = "";

      while (data.length > 0) {
        if (inThink) {
          const closeMatch = data.match(/<\/think>/i);
          if (closeMatch && closeMatch.index !== undefined) {
            inThink = false;
            data = data.slice(closeMatch.index + closeMatch[0].length);
            continue;
          }
          // 保留最后最多 8 字符防 "</think>" 被切分在两个 chunk 边界
          if (data.length > 8) {
            tagBuffer = data.slice(-8);
          } else {
            tagBuffer = data;
          }
          break;
        }

        const openMatch = data.match(/<think\b[^>]*>/i);
        const toolCallMatch = data.match(TOOL_CALL_OPEN_RE);
        const dsmlMatch = data.match(DSML_TAG_START_RE);
        const thinkIdx = openMatch?.index ?? -1;
        const xmlToolIdx = toolCallMatch?.index ?? -1;
        const dsmlIdx = dsmlMatch?.index ?? -1;
        let toolCallIdx = -1;
        if (xmlToolIdx !== -1 && dsmlIdx !== -1) {
          toolCallIdx = Math.min(xmlToolIdx, dsmlIdx);
        } else {
          toolCallIdx = xmlToolIdx !== -1 ? xmlToolIdx : dsmlIdx;
        }

        if (toolCallIdx !== -1 && (thinkIdx === -1 || toolCallIdx < thinkIdx)) {
          const before = data.slice(0, toolCallIdx);
          if (before) feedCleanCandidate(before);
          // 一旦正文出现 <tool_call 或 DSML 起始标记，立即截留后续文本，严禁流式透出任何源码
          toolCallHeld = true;
          data = "";
          break;
        }

        if (openMatch && thinkIdx !== -1) {
          const before = data.slice(0, thinkIdx);
          if (before) feedCleanCandidate(before);
          inThink = true;
          data = data.slice(thinkIdx + openMatch[0].length);
          continue;
        }

        // 剥离孤立的 </tool_call> 闭合标签，防止无开头标签时裸露
        const orphanCloseMatch = data.match(/<\/tool_call\s*>/i);
        if (orphanCloseMatch && orphanCloseMatch.index !== undefined) {
          const before = data.slice(0, orphanCloseMatch.index);
          if (before) feedCleanCandidate(before);
          data = data.slice(orphanCloseMatch.index + orphanCloseMatch[0].length);
          continue;
        }

        // 若末尾出现 '<'，可能是被截断的 "<think>" / "<tool_call" / "</tool_call>" / "< | DSML |" 开头，留待下一 chunk 判定
        const lastLt = data.lastIndexOf("<");
        if (lastLt !== -1 && data.length - lastLt <= 24) {
          const tail = data.slice(lastLt);
          const lowerTail = tail.toLowerCase();
          if (
            "<think>".startsWith(lowerTail) ||
            lowerTail.startsWith("<think") ||
            "<tool_call".startsWith(lowerTail) ||
            "</tool_call>".startsWith(lowerTail) ||
            couldBeDsmlPrefix(tail)
          ) {
            const safe = data.slice(0, lastLt);
            if (safe) feedCleanCandidate(safe);
            tagBuffer = tail;
            break;
          }
        }

        feedCleanCandidate(data);
        data = "";
      }
    },

    /**
     * 结束流式处理，返回最终规范化 OutboundAction
     * @returns {import('../types.mjs').OutboundAction}
     */
    finalize() {
      const action = parseOutboundOutput(rawAll, { maxVoiceHeaderLen });
      if (action.type === "silent") {
        mode = "silent";
        return action;
      }

      if (action.type === "voice") {
        mode = "voice";
        // voice 模式全程不走流式，留待上层先合成 TTS 再一次性发送
        return action;
      }

      // 普通文本：若短回复还在 prefixBuffer 中尚未推完（例如总长 < 8 字符的 "好呀"），补推剩余差量
      // action.text 已通过 parseOutboundOutput 剥离 <think> 与 <tool_call>，此处可安全解除流式截留补推干净余量
      toolCallHeld = false;
      if (mode !== "silent" && action.text && action.text.length > emittedText.length) {
        const remaining = action.text.startsWith(emittedText)
          ? action.text.slice(emittedText.length)
          : "";
        if (remaining) {
          mode = "text";
          emitVisible(remaining);
        }
      }
      return action;
    },

    getEmittedText() {
      return emittedText;
    },

    hasEmittedTyping() {
      return typingEmitted;
    },

    isSilent() {
      return mode === "silent";
    },

    isVoice() {
      return mode === "voice";
    },

    isToolCallHeld() {
      return toolCallHeld;
    },

    getMode() {
      return mode;
    },
  };
}
