#!/usr/bin/env node
// @ts-check

/**
 * 历史原文归档导入工具（DSH session.v4.jsonl/.jsonl.zstd & Honcho messages JSON/JSONL）
 *
 * 铁律：
 * - 默认 --dry-run 只读预览，必须显式传 --apply 才写入目标 archives/ 目录；
 * - 严禁触碰 xiangchu-mem 数据库或 agent.sqlite；
 * - 双道脱敏（无跳过开关）+ 落盘前二次残余高风险扫描（fail-closed 拦截，绝不打印原文）；
 * - 按年月合并分卷（legacy-honcho/YYYY-MM.md、legacy-dsh/YYYY-MM.md）+ 临时文件原子 rename；
 * - 隐藏状态账本 .import-state.json 维护已提交会话与分卷 SHA-256，校验冲突立即中止（仅 --rebuild 可强行重建）。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  redactArchiveText,
  scanResidualHighRisk,
  stripStructuredAuthFields,
} from "../src/core/archive-redactor.mjs";

const STATE_FILE_NAME = ".import-state.json";
const INDEX_FILE_NAME = "INDEX.md";
const ARCHIVE_DIR_MODE = 0o750;
const ARCHIVE_FILE_MODE = 0o640;

/**
 * 显式开头锚定的 DSH 框架自动注入伪用户消息规则（严禁匹配正文中间子串）
 */
export const FRAMEWORK_NOISE_RULES = Object.freeze([
  { name: "approval_policy_changed", re: /^The approval policy changed from\b/ },
  { name: "auto_generated_checkpoint", re: /^This is an automatically generated checkpoint\b/ },
  { name: "goal_round_tag", re: /^<goal_round>\s*(?:\r?\n|$)/ },
  { name: "team_message_from", re: /^Team message from\b/ },
  { name: "agent_sent_message", re: /^Agent\s+\S+\s+sent a message:/ },
]);

/**
 * 仅在开头锚定匹配框架注入噪声，返回命中的规则名或 null
 * @param {string} text
 * @returns {string | null}
 */
export function matchFrameworkNoiseRule(text) {
  const s = String(text || "");
  if (!s) return null;
  for (const rule of FRAMEWORK_NOISE_RULES) {
    if (rule.re.test(s)) return rule.name;
  }
  return null;
}

const FRAMEWORK_NOISE_TAG_PATTERN =
  "goal_round|system[_-]reminder|goal_state|checkpoint_summary|auto_checkpoint|framework_(?:noise|meta|control|event|checkpoint)";

const SINGLE_LINE_CLOSED_NOISE_RE = new RegExp(
  `^\\s*<(${FRAMEWORK_NOISE_TAG_PATTERN})(?:\\s[^>]*)?>.*<\\/\\1\\s*>\\s*$`,
  "i"
);
const OPEN_NOISE_LINE_RE = new RegExp(
  `^\\s*<(${FRAMEWORK_NOISE_TAG_PATTERN})(?:\\s[^>]*)?>(.*)$`,
  "i"
);
const CLOSE_NOISE_LINE_RE = new RegExp(
  `<\\/(${FRAMEWORK_NOISE_TAG_PATTERN})\\s*>\\s*$`,
  "i"
);
const STANDALONE_FRAMEWORK_CONTROL_TAG_LINE_RE = new RegExp(
  `^\\s*(?:<\\/(?:${FRAMEWORK_NOISE_TAG_PATTERN})\\s*>|<(?:${FRAMEWORK_NOISE_TAG_PATTERN})(?:\\s[^>]*)?\\/\\s*>)\\s*$`,
  "i"
);
const FENCE_OPEN_OR_CLOSE_RE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * 清洗归档 HTML 注释头字段值，防止空白/换行或 `-->` 注入破坏元数据头
 * @param {unknown} val
 * @returns {string}
 */
export function sanitizeArchiveHeaderMeta(val) {
  return String(val ?? "")
    .replace(/-->/g, "_")
    .replace(/[\r\n\s]+/g, "_")
    .replace(/^_+|_+$/g, "") || "unknown";
}

/**
 * 精准剔除明确闭合的框架噪声包裹块（如 <goal_round>...</goal_round>）及独立纯控制标签行（如 </goal_round>、<goal_round/>）：
 * - 单趟 O(N) 逐行扫描器（杜绝多未闭合标签二次回溯）；
 * - 自动跳过 Markdown ``` / ~~~ 围栏代码块，绝不误删代码示例；
 * - 按栈深度匹配同名嵌套标签，且未闭合起始标签绝不跨段吞没后续正常对话。
 *
 * @param {string} text
 * @returns {{ text: string, blocksStripped: number, charsStripped: number, ruleHits: Record<string, number> }}
 */
export function stripFrameworkNoiseBlocks(text) {
  const raw = String(text || "");
  if (!raw) {
    return { text: "", blocksStripped: 0, charsStripped: 0, ruleHits: {} };
  }

  let blocksStripped = 0;
  let charsStripped = 0;
  /** @type {Record<string, number>} */
  const ruleHits = {};

  const lines = raw.split(/\r?\n/);
  /** @type {string[]} */
  const keptLines = [];
  /** @type {Array<{ tag: string, lines: string[] }>} */
  const stack = [];
  /** @type {{ char: string, len: number } | null} */
  let fence = null;

  /**
   * @param {string} line
   * @param {boolean} inFence
   */
  const pushOutputLine = (line, inFence) => {
    if (stack.length > 0) {
      stack[stack.length - 1].lines.push(inFence ? line : line.trim());
    } else if (inFence) {
      keptLines.push(line);
    } else {
      const trimmed = line.trim();
      if (trimmed) keptLines.push(trimmed);
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();

    // 1. Markdown 围栏代码块（``` 或 ~~~）内原样保留，绝不剥离
    const fenceMatch = line.match(FENCE_OPEN_OR_CLOSE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const rest = (fenceMatch[2] || "").trim();
      if (!fence) {
        fence = { char: marker[0], len: marker.length };
        pushOutputLine(line, true);
        continue;
      }
      if (marker[0] === fence.char && marker.length >= fence.len && !rest) {
        fence = null;
        pushOutputLine(line, true);
        continue;
      }
    }
    if (fence) {
      pushOutputLine(line, true);
      continue;
    }

    if (!trimmed) {
      continue;
    }

    // 2. 单行闭合框架噪声块（如 <goal_round>...</goal_round>）
    const singleMatch = line.match(SINGLE_LINE_CLOSED_NOISE_RE);
    if (singleMatch) {
      const tagKey = `${String(singleMatch[1]).toLowerCase().replace(/-/g, "_")}_block`;
      blocksStripped += 1;
      charsStripped += trimmed.length;
      ruleHits[tagKey] = (ruleHits[tagKey] || 0) + 1;
      continue;
    }

    // 3. 栈非空时检查是否命中当前栈顶同名闭合标签
    if (stack.length > 0) {
      const closeMatch = line.match(CLOSE_NOISE_LINE_RE);
      if (closeMatch) {
        const closeTag = String(closeMatch[1]).toLowerCase();
        // 从栈顶向下找最近的同名未闭合帧
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s -= 1) {
          if (stack[s].tag === closeTag) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx !== -1) {
          // 若匹配帧上方有未闭合的不同名子帧，先把它合并进该匹配帧（视作块内内容一起剥离）
          const popped = stack.splice(matchIdx);
          const blockLines = [];
          for (const frame of popped) {
            blockLines.push(...frame.lines);
          }
          blockLines.push(trimmed);
          const strippedText = blockLines.join("\n").trim();
          blocksStripped += 1;
          charsStripped += strippedText.length;
          const tagKey = `${closeTag.replace(/-/g, "_")}_block`;
          ruleHits[tagKey] = (ruleHits[tagKey] || 0) + 1;
          continue;
        }
      }
    }

    // 4. 独立纯控制闭合/自闭合标签行（如 </goal_round>、<goal_round/>）
    if (STANDALONE_FRAMEWORK_CONTROL_TAG_LINE_RE.test(line)) {
      blocksStripped += 1;
      charsStripped += trimmed.length;
      ruleHits.control_tag_line = (ruleHits.control_tag_line || 0) + 1;
      continue;
    }

    // 5. 多行框架噪声块起始行（<goal_round> / <system-reminder> 等）
    const openMatch = line.match(OPEN_NOISE_LINE_RE);
    if (openMatch) {
      const openTag = String(openMatch[1]).toLowerCase();
      const trailing = String(openMatch[2] || "").trim();
      // 仅当起始标签独占行、或行尾不含正常问句/中文讨论（避免 "<goal_round> 是干嘛的？" 被压栈）
      const looksLikeInlineQuestion =
        trailing.length > 0 && /[？?。！!]|(?:是什么|干嘛|代表什么|意思|怎么|为什么)/.test(trailing);
      if (!looksLikeInlineQuestion) {
        stack.push({ tag: openTag, lines: [trimmed] });
        continue;
      }
    }

    pushOutputLine(line, false);
  }

  // 6. 到达文末仍未闭合的帧一律原样回放，绝不吞没正常对话
  for (const frame of stack) {
    for (const fl of frame.lines) {
      if (fl) keptLines.push(fl);
    }
  }

  return {
    text: keptLines.join("\n").trim(),
    blocksStripped,
    charsStripped,
    ruleHits,
  };
}

/**
 * 跨平台安全固化 POSIX 权限位（Windows 或不支持 POSIX 权限的文件系统优雅忽略）
 * @param {string} targetPath
 * @param {number} mode
 * @param {(p: string, m: number) => void} [chmodImpl]
 */
export function chmodSafeSync(targetPath, mode, chmodImpl = fs.chmodSync) {
  if (process.platform === "win32" && chmodImpl === fs.chmodSync) return;
  try {
    chmodImpl(targetPath, mode);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
    if (code === "ENOSYS" || code === "EOPNOTSUPP" || code === "EINVAL") {
      return;
    }
    throw err;
  }
}

/**
 * @typedef {{
 *   source: 'dsh' | 'honcho',
 *   sessionId: string,
 *   messageId: string,
 *   role: string,
 *   timestamp: string,
 *   seq: number | null,
 *   content: string
 * }} NormalizedMessage
 */

const DEFAULT_PEER_ROLE_MAP = Object.freeze({
  user: "user",
  assistant: "assistant",
});

/**
 * 计算字符串或 Buffer 的 SHA-256 十六进制摘要
 * @param {string | Buffer} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * 原子写入文件（先写 *.tmp.<pid>.<rand> 再 rename，不受 umask 影响显式固化权限）
 * @param {string} targetPath
 * @param {string} content
 * @param {{ mode?: number }} [opts]
 */
export function atomicWriteFileSync(targetPath, content, opts = {}) {
  const fileMode = opts.mode ?? ARCHIVE_FILE_MODE;
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = crypto.randomBytes(4).toString("hex");
  const tmpPath = `${targetPath}.tmp.${process.pid}.${rand}`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    chmodSafeSync(tmpPath, fileMode);
    fs.renameSync(tmpPath, targetPath);
    chmodSafeSync(targetPath, fileMode);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * 归一化文本用于 tombstone 匹配与哈希计算
 * @param {string} text
 * @returns {string}
 */
function normalizeForTombstone(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 剥离 <think> 思考链、工具调用/返回、XML/JSON 残渣、base64 与多余空行
 * @param {unknown} rawContent
 * @returns {string}
 */
/**
 * 清洗单条消息正文（仅保留纯文本对话，剔除思考链/工具调用/base64）
 * @param {unknown} rawContent
 * @param {{ role?: string } | string} [opts]
 * @returns {string}
 */
export function cleanDialogueContent(rawContent, opts) {
  const role =
    typeof opts === "string"
      ? opts.trim().toLowerCase()
      : typeof opts?.role === "string"
        ? opts.role.trim().toLowerCase()
        : "";
  let text = "";
  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    const parts = [];
    for (const part of rawContent) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (part && typeof part === "object") {
        const p = /** @type {Record<string, any>} */ (part);
        if ("type" in p && p.type !== undefined && p.type !== null) {
          // 严格白名单：仅保留 type === "text"（严禁漏出 reasoning / tool-call / tool_use / image 等块）
          if (String(p.type).trim().toLowerCase() !== "text") {
            continue;
          }
          if (typeof p.text === "string") parts.push(p.text);
          continue;
        }
        if (typeof p.text === "string") parts.push(p.text);
        else if (typeof p.content === "string") parts.push(p.content);
      }
    }
    text = parts.join("\n");
  } else if (rawContent && typeof rawContent === "object") {
    const obj = /** @type {Record<string, any>} */ (rawContent);
    if (typeof obj.text === "string") text = obj.text;
    else if (typeof obj.content === "string") text = obj.content;
  }

  if (!text) return "";

  text = text
    // 剥离完整闭合的 <think>...</think> 思考链
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "");

  // 未闭合 <think> 仅在 role === "assistant" 且位于消息开头（不在反引号/引号内）时才剥离尾部
  if (role === "assistant" && /^\s*<think\b[^>]*>/i.test(text)) {
    text = text.replace(/^\s*<think\b[^>]*>[\s\S]*$/i, "");
  }

  text = text
    // 剥离工具调用与工具返回 XML 块
    .replace(/<(?:tool_call|tool_use|tool_response|tool_result|function_calls?|invoke)\b[^>]*>[\s\S]*?<\/(?:tool_call|tool_use|tool_response|tool_result|function_calls?|invoke)>/gi, "")
    // 剥离 data:image / base64 大块
    .replace(/data:[a-zA-Z0-9/+.-]+;base64,[A-Za-z0-9+/=\s]{32,}/gi, "[OMITTED:BASE64]")
    .replace(/(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{120,}={0,2}(?![A-Za-z0-9+/=])/g, "[OMITTED:BASE64]")
    // 剥离孤立的 XML 残渣标签行
    .replace(/^\s*<\/?(?:system|assistant|user|tool|function|result|observation|thought)[^>]*>\s*$/gim, "");

  // 逐行清理纯 JSON 工具调用残渣与纯空行
  const cleanedLines = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (
      trimmed.startsWith("{") &&
      trimmed.endsWith("}") &&
      /"(?:tool_calls?|function_call|tool_use_id|tool_name)"\s*:/.test(trimmed)
    ) {
      continue;
    }
    cleanedLines.push(trimmed);
  }

  return cleanedLines.join("\n").trim();
}

/**
 * 规范化时间戳为 ISO 字符串（无效则回落 1970-01-01T00:00:00.000Z）
 * @param {unknown} rawTs
 * @returns {string}
 */
function normalizeTimestamp(rawTs) {
  if (rawTs === null || rawTs === undefined || rawTs === "") {
    return "1970-01-01T00:00:00.000Z";
  }
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    const ms = rawTs > 1e12 ? rawTs : rawTs * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const str = String(rawTs).trim();
  if (/^\d{10,13}$/.test(str)) {
    const n = Number(str);
    const ms = str.length >= 13 ? n : n * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  const d = new Date(str);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return "1970-01-01T00:00:00.000Z";
}

/**
 * 读取输入文件内容（支持 .zstd 自动通过 zstd CLI 流式解压）
 * @param {string} filePath
 * @returns {string}
 */
function readInputFileText(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".zstd") || lower.endsWith(".zst")) {
    const res = spawnSync("zstd", ["-dc", filePath], {
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024,
    });
    if (res.error) {
      const code = /** @type {NodeJS.ErrnoException} */ (res.error).code;
      if (code === "ENOENT") {
        throw new Error(
          `无法解压 ${path.basename(filePath)}：本机未找到 zstd CLI。请先安装 zstd（如 apt install zstd / brew install zstd）或手动解压为 .jsonl 后再导入。`
        );
      }
      throw new Error(`解压 ${path.basename(filePath)} 失败：${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(
        `zstd 解压 ${path.basename(filePath)} 退出码 ${res.status}：${String(res.stderr || "").trim()}`
      );
    }
    return String(res.stdout || "");
  }
  return fs.readFileSync(filePath, "utf8");
}

/**
 * 收集输入路径下的所有待处理文件
 * @param {string} inputPath
 * @returns {string[]}
 */
function collectInputFiles(inputPath) {
  const abs = path.resolve(inputPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`输入路径不存在：${abs}`);
  }
  const stat = fs.statSync(abs);
  if (stat.isFile()) return [abs];
  if (!stat.isDirectory()) return [];

  /** @type {string[]} */
  const files = [];
  /**
   * @param {string} dir
   */
  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(?:jsonl|json|jsonl\.zstd|jsonl\.zst)$/i.test(entry.name)) {
        files.push(full);
      }
    }
  }
  walk(abs);
  return files;
}

/**
 * 自动识别输入文件来源类型（dsh 或 honcho）
 * @param {string} filePath
 * @param {Record<string, any>[]} sampleRecords
 * @returns {'dsh' | 'honcho'}
 */
function detectSourceType(filePath, sampleRecords) {
  const base = path.basename(filePath).toLowerCase();
  if (base.includes("honcho")) return "honcho";
  if (base.includes("session.v4") || base.includes("dsh")) return "dsh";
  for (const rec of sampleRecords.slice(0, 10)) {
    if (
      "peer_id" in rec ||
      "peer_name" in rec ||
      "workspace_name" in rec ||
      "session_name" in rec ||
      "observer_id" in rec ||
      "is_user" in rec
    ) {
      return "honcho";
    }
  }
  return "dsh";
}

/**
 * 解析 JSON 或 JSONL 文本为对象数组
 * @param {string} rawText
 * @returns {Record<string, any>[]}
 */
function parseJsonOrJsonl(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const arr = JSON.parse(trimmed);
    return Array.isArray(arr) ? arr.filter((x) => x && typeof x === "object") : [];
  }
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj.messages)) return obj.messages;
      if (Array.isArray(obj.items)) return obj.items;
      if (Array.isArray(obj.data)) return obj.data;
      return [obj];
    } catch {
      // fall through to JSONL
    }
  }
  /** @type {Record<string, any>[]} */
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object") {
        out.push(parsed);
      }
    } catch {
      // skip malformed line
    }
  }
  return out;
}

/**
 * 加载 tombstone 排除规则（支持 JSON 数组 / { tombstones: [] } / 按行文本）
 * @param {string | undefined} tombstoneFile
 * @returns {{ hashes: Set<string>, phrases: string[] }}
 */
export function loadTombstones(tombstoneFile) {
  /** @type {Set<string>} */
  const hashes = new Set();
  /** @type {string[]} */
  const phrases = [];
  if (!tombstoneFile) return { hashes, phrases };

  const abs = path.resolve(tombstoneFile);
  if (!fs.existsSync(abs)) {
    throw new Error(`Tombstone 文件不存在：${abs}`);
  }
  const raw = fs.readFileSync(abs, "utf8").trim();
  if (!raw) return { hashes, phrases };

  /** @type {string[]} */
  let entries = [];
  if (raw.startsWith("[") || raw.startsWith("{")) {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed.tombstones)
        ? parsed.tombstones
        : [];
    entries = list.map((item) =>
      typeof item === "string"
        ? item
        : String(item?.hash || item?.text || item?.keyword || item?.snippet || "")
    );
  } else {
    entries = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  }

  for (const item of entries) {
    const clean = item.trim();
    if (!clean) continue;
    if (/^[a-f0-9]{64}$/i.test(clean)) {
      hashes.add(clean.toLowerCase());
    } else {
      const norm = normalizeForTombstone(clean);
      if (norm) phrases.push(norm);
    }
  }
  return { hashes, phrases };
}

/**
 * 判断文本是否命中 tombstone 排除列表
 * @param {string} text
 * @param {{ hashes: Set<string>, phrases: string[] }} tombstones
 * @returns {boolean}
 */
function matchesTombstone(text, tombstones) {
  if (tombstones.hashes.size === 0 && tombstones.phrases.length === 0) return false;
  const norm = normalizeForTombstone(text);
  if (!norm) return false;
  if (tombstones.hashes.size > 0) {
    const h = sha256Hex(norm);
    if (tombstones.hashes.has(h)) return true;
  }
  for (const phrase of tombstones.phrases) {
    if (norm.includes(phrase)) return true;
  }
  return false;
}

/**
 * 判断 sessionId 是否命中列表（支持完整匹配或 >=8 位前缀匹配）
 * @param {string} sessionId
 * @param {string[]} sessionList
 * @returns {boolean}
 */
function matchesSessionList(sessionId, sessionList) {
  const sid = String(sessionId || "").trim().toLowerCase();
  if (!sid) return false;
  for (const rawItem of sessionList) {
    const item = String(rawItem || "").trim().toLowerCase();
    if (!item) continue;
    if (sid === item) return true;
    if (item.length >= 8 && sid.startsWith(item)) return true;
  }
  return false;
}

/**
 * 判断 sessionId 是否命中模式列表（支持 * 通配符，或大小写不敏感前缀/子串匹配）
 * @param {string} sessionId
 * @param {string[]} patterns
 * @returns {boolean}
 */
function matchesSessionPatterns(sessionId, patterns) {
  const sid = String(sessionId || "").trim().toLowerCase();
  if (!sid) return false;
  for (const rawPat of patterns) {
    const pat = String(rawPat || "").trim().toLowerCase();
    if (!pat) continue;
    if (pat.includes("*")) {
      const escaped = pat
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      if (new RegExp(escaped, "i").test(sid)) return true;
    } else if (sid.startsWith(pat) || sid.includes(pat)) {
      return true;
    }
  }
  return false;
}

/**
 * 解析 --peer-role-map 规格字符串或对象为小写键映射表
 * @param {string | Record<string, string> | undefined} spec
 * @returns {Record<string, string>}
 */
export function buildPeerRoleMap(spec) {
  /** @type {Record<string, string>} */
  const map = { ...DEFAULT_PEER_ROLE_MAP };
  if (!spec) return map;
  if (typeof spec === "string") {
    for (const pair of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const peer = pair.slice(0, eq).trim().toLowerCase();
        const role = pair.slice(eq + 1).trim();
        if (peer && role) map[peer] = role;
      }
    }
  } else if (typeof spec === "object") {
    for (const [k, v] of Object.entries(spec)) {
      const peer = String(k || "").trim().toLowerCase();
      const role = String(v || "").trim();
      if (peer && role) map[peer] = role;
    }
  }
  return map;
}

/**
 * 提取会话分组前缀（如 qqbot / feishu / local-dm / session 等）
 * @param {string} sessionId
 * @returns {string}
 */
function extractSessionPrefix(sessionId) {
  const sid = String(sessionId || "").trim();
  if (!sid) return "unknown";
  const lower = sid.toLowerCase();
  for (const known of ["qqbot", "feishu", "local-dm", "webchat", "telegram", "discord"]) {
    if (lower === known || lower.startsWith(`${known}:`) || lower.startsWith(`${known}-`) || lower.startsWith(`${known}_`)) {
      return known;
    }
  }
  const colonIdx = sid.indexOf(":");
  if (colonIdx > 0) return sid.slice(0, colonIdx).toLowerCase();
  const dashIdx = sid.indexOf("-");
  if (dashIdx > 0) return sid.slice(0, dashIdx).toLowerCase();
  return "other";
}

/**
 * 生成脱敏且截断至 60 字的短预览
 * @param {string} content
 * @param {number} maxLen
 * @returns {string}
 */
function makeRedactedSample(content, maxLen = 60) {
  const red = redactArchiveText(content).text.replace(/\s+/g, " ").trim();
  if (red.length <= maxLen) return red;
  return `${red.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * 规范化有限数字序号
 * @param {unknown} val
 * @returns {number | null}
 */
function normalizeSeq(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) {
    const n = Number(val.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * 判断 DSH 默认会话 ID（优先首行 session.id，其次父目录 session-<uuid>，最后文件名去后缀）
 * @param {string} filePath
 * @param {Record<string, any>[]} records
 * @returns {string}
 */
function resolveDshDefaultSessionId(filePath, records) {
  for (const rec of records.slice(0, 5)) {
    if (String(rec?.type || "").toLowerCase() === "session") {
      const sid = String(rec.id || rec.data?.id || rec.session_id || "").trim();
      if (sid) return sid;
    }
  }
  const parentName = path.basename(path.dirname(filePath));
  if (/^session-[a-z0-9_-]+$/i.test(parentName)) {
    return parentName;
  }
  return path
    .basename(filePath)
    .replace(/\.(?:jsonl\.zstd|jsonl\.zst|jsonl|json)$/i, "");
}

/**
 * 读取或初始化 .import-state.json 账本
 * @param {string} targetDir
 * @param {boolean} rebuild
 */
function loadImportState(targetDir, rebuild) {
  const statePath = path.join(targetDir, STATE_FILE_NAME);
  if (rebuild || !fs.existsSync(statePath)) {
    return {
      version: 1,
      committedSessions: /** @type {Record<string, { source: string, month: string, fileHash: string, committedAt: string }>} */ ({}),
      dedupeKeys: /** @type {string[]} */ ([]),
      volumeChecksums: /** @type {Record<string, string>} */ ({}),
    };
  }
  const raw = fs.readFileSync(statePath, "utf8");
  const parsed = JSON.parse(raw);
  return {
    version: 1,
    committedSessions:
      parsed.committedSessions && typeof parsed.committedSessions === "object"
        ? parsed.committedSessions
        : {},
    dedupeKeys: Array.isArray(parsed.dedupeKeys) ? parsed.dedupeKeys : [],
    volumeChecksums:
      parsed.volumeChecksums && typeof parsed.volumeChecksums === "object"
        ? parsed.volumeChecksums
        : {},
  };
}

/**
 * 校验已有分卷的 SHA-256 是否与账本一致（不一致则立即中止）
 * @param {string} targetDir
 * @param {Record<string, string>} volumeChecksums
 */
function verifyExistingVolumeChecksums(targetDir, volumeChecksums) {
  for (const [relVol, expectedHash] of Object.entries(volumeChecksums || {})) {
    const absVol = path.join(targetDir, relVol);
    if (!fs.existsSync(absVol)) {
      throw new Error(
        `校验冲突：账本记录的分卷 ${relVol} 在磁盘上缺失。为防止静默覆盖或断链，已中止导入（如需强制重建请显式传 --rebuild）。`
      );
    }
    const actualHash = sha256Hex(fs.readFileSync(absVol));
    if (actualHash !== expectedHash) {
      throw new Error(
        `校验冲突：目标分卷 ${relVol} 的现有 SHA-256 (${actualHash.slice(0, 12)}…) 与账本记录 (${String(expectedHash).slice(0, 12)}…) 不一致，已中止导入（如需强制重建请显式传 --rebuild）。`
      );
    }
  }
}

/**
 * 生成或更新目标目录下的 INDEX.md
 * @param {string} targetDir
 * @param {Record<string, string>} volumeChecksums
 */
function buildIndexMarkdown(targetDir, volumeChecksums) {
  const volumes = Object.keys(volumeChecksums).sort();
  const lines = [
    "# 历史原文冷归档索引（Legacy Archives Index）",
    "",
    `> 最后更新：${new Date().toISOString()}`,
    `> 分卷总数：${volumes.length}`,
    "",
    "| 分卷路径 | 大小 (bytes) | SHA-256 (前 16 位) |",
    "| --- | ---: | --- |",
  ];
  for (const rel of volumes) {
    const abs = path.join(targetDir, rel);
    let size = 0;
    try {
      size = fs.statSync(abs).size;
    } catch {
      size = 0;
    }
    const hash = volumeChecksums[rel] || "";
    lines.push(`| \`${rel}\` | ${size} | \`${hash.slice(0, 16)}\` |`);
  }
  lines.push("");
  return lines.join("\n");
}

/**
 * 执行历史原文导入（支持 dry-run 与 apply）
 * @param {{
 *   input: string,
 *   target?: string,
 *   source?: 'auto' | 'dsh' | 'honcho',
 *   apply?: boolean,
 *   rebuild?: boolean,
 *   summary?: boolean,
 *   samplePerSession?: number,
 *   excludeTombstones?: string,
 *   excludeSessions?: string[],
 *   excludeSessionPatterns?: string[],
 *   includeSessions?: string[],
 *   includeSessionPatterns?: string[],
 *   excludeWorkspaces?: string[],
 *   peerRoleMap?: string | Record<string, string>,
 *   tagSessions?: Record<string, string>,
 *   stripFrameworkNoise?: boolean
 * }} opts
 */
export function runLegacyArchiveImport(opts) {
  const inputPath = path.resolve(opts.input);
  const apply = opts.apply === true;
  const rebuild = opts.rebuild === true;
  const summaryMode = opts.summary === true;
  const stripFrameworkNoise = opts.stripFrameworkNoise === true;
  const samplePerSession = Math.max(0, Number(opts.samplePerSession || 0) || 0);
  const targetDir = opts.target ? path.resolve(opts.target) : "";
  if (apply && !targetDir) {
    throw new Error("--apply 模式必须指定 --target <archives-dir>");
  }

  const excludeSessions = Array.isArray(opts.excludeSessions) ? opts.excludeSessions : [];
  const excludeSessionPatterns = Array.isArray(opts.excludeSessionPatterns)
    ? opts.excludeSessionPatterns
    : [];
  const includeSessions = Array.isArray(opts.includeSessions) ? opts.includeSessions : [];
  const includeSessionPatterns = Array.isArray(opts.includeSessionPatterns)
    ? opts.includeSessionPatterns
    : [];
  const hasWhitelist = includeSessions.length > 0 || includeSessionPatterns.length > 0;
  const excludeWorkspaces = new Set(
    (Array.isArray(opts.excludeWorkspaces) ? opts.excludeWorkspaces : [])
      .map((w) => String(w || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const peerRoleMap = buildPeerRoleMap(opts.peerRoleMap);
  const tagSessions = opts.tagSessions && typeof opts.tagSessions === "object" ? opts.tagSessions : {};
  const tombstones = loadTombstones(opts.excludeTombstones);

  const state = targetDir
    ? loadImportState(targetDir, rebuild)
    : {
        version: 1,
        committedSessions: /** @type {Record<string, { source: string, month: string, fileHash: string, committedAt: string }>} */ ({}),
        dedupeKeys: /** @type {string[]} */ ([]),
        volumeChecksums: /** @type {Record<string, string>} */ ({}),
      };
  // 无论 dry-run 还是 apply，非 rebuild 模式下先验证已有分卷校验和防篡改
  if (!rebuild && targetDir) {
    verifyExistingVolumeChecksums(targetDir, state.volumeChecksums);
  }

  const dedupeSet = new Set(state.dedupeKeys);
  const inputFiles = collectInputFiles(inputPath);

  const stats = {
    mode: apply ? "apply" : "dry-run",
    rebuild,
    inputFiles: inputFiles.length,
    totalRecords: 0,
    importedRecords: 0,
    skippedEmptyOrNonDialogue: 0,
    deletedSkipped: 0,
    skippedCommittedOrDuplicate: 0,
    tombstoneSkipped: 0,
    frameworkNoiseSkipped: 0,
    frameworkNoiseBlocksStripped: 0,
    frameworkNoiseCharsStripped: 0,
    frameworkNoiseHits: /** @type {Record<string, number>} */ ({}),
    potentialFrameworkNoiseCount: 0,
    excludedSessionsCount: 0,
    excludedWorkspacesCount: 0,
    redactedCount: 0,
    residualBlocked: 0,
    residualRuleHits: /** @type {Record<string, number>} */ ({}),
    volumesTouched: /** @type {string[]} */ ([]),
    indexUpdated: false,
    /** @type {{ prefixGroups: Array<{ prefix: string, sessions: number, messages: number, tsStart: string, tsEnd: string }>, sessions: Array<{ source: string, sessionId: string, prefix: string, count: number, tsStart: string, tsEnd: string, samples: string[] }> } | undefined} */
    summary: undefined,
  };

  /** @type {Map<string, { source: 'dsh'|'honcho', sessionId: string, fileHash: string, messages: NormalizedMessage[] }>} */
  const sessionGroups = new Map();

  for (const filePath of inputFiles) {
    const rawText = readInputFileText(filePath);
    const fileHash = sha256Hex(rawText);
    const records = parseJsonOrJsonl(rawText);
    const sourceType =
      opts.source && opts.source !== "auto"
        ? opts.source
        : detectSourceType(filePath, records);

    const defaultSessionId =
      sourceType === "dsh"
        ? resolveDshDefaultSessionId(filePath, records)
        : path.basename(filePath).replace(/\.(?:jsonl\.zstd|jsonl\.zst|jsonl|json)$/i, "");

    for (let idx = 0; idx < records.length; idx += 1) {
      stats.totalRecords += 1;
      // 第一道清洗：结构化剔除认证/环境字段
      const stripped = /** @type {Record<string, any>} */ (
        stripStructuredAuthFields(records[idx])
      );

      let role = "";
      /** @type {unknown} */
      let rawContent = "";
      let sessionId = "";
      let explicitMsgId = "";
      /** @type {number | null} */
      let seq = null;
      /** @type {unknown} */
      let rawTs = stripped.created_at ?? stripped.timestamp ?? stripped.ts ?? stripped.time;

      if (sourceType === "dsh") {
        const eventType = typeof stripped.type === "string" ? stripped.type.trim().toLowerCase() : "";
        if (eventType) {
          if (eventType === "user/message") {
            const data = stripped.data && typeof stripped.data === "object" ? stripped.data : {};
            const r = String(data.role || "user").trim().toLowerCase();
            role = r === "user" || r === "human" ? "user" : r === "assistant" || r === "ai" || r === "model" ? "assistant" : "";
            rawContent = data.content ?? data.text ?? "";
            explicitMsgId = String(data.id || stripped.id || "").trim();
            sessionId = String(
              stripped.session_id ||
                stripped.sessionId ||
                data.session_id ||
                data.sessionId ||
                defaultSessionId
            ).trim();
            seq = normalizeSeq(stripped.seq);
            rawTs = stripped.time ?? data.time ?? data.created_at ?? rawTs;
          } else if (eventType === "assistant/message") {
            const data = stripped.data && typeof stripped.data === "object" ? stripped.data : {};
            const msgObj = data.message && typeof data.message === "object" ? data.message : {};
            const r = String(msgObj.role || data.role || "assistant").trim().toLowerCase();
            role = r === "assistant" || r === "ai" || r === "model" ? "assistant" : r === "user" || r === "human" ? "user" : "";
            rawContent = msgObj.content ?? data.content ?? msgObj.text ?? data.text ?? "";
            explicitMsgId = String(msgObj.id || data.id || stripped.id || "").trim();
            sessionId = String(
              stripped.session_id ||
                stripped.sessionId ||
                data.session_id ||
                data.sessionId ||
                defaultSessionId
            ).trim();
            seq = normalizeSeq(stripped.seq);
            rawTs = stripped.time ?? msgObj.time ?? data.time ?? data.created_at ?? rawTs;
          } else {
            // 跳过 session / turn/start / tool/call / tool/result / step/start / job/* / permission/* 等非对话事件
            stats.skippedEmptyOrNonDialogue += 1;
            continue;
          }
        } else {
          // 兼容旧测试平铺格式
          const rawRole = String(stripped.role || stripped.author || stripped.sender || "")
            .trim()
            .toLowerCase();
          if (rawRole === "user" || rawRole === "human") role = "user";
          else if (rawRole === "assistant" || rawRole === "ai" || rawRole === "model") role = "assistant";
          rawContent = stripped.content ?? stripped.text ?? stripped.body ?? "";
          explicitMsgId = String(stripped.id || stripped.message_id || "").trim();
          sessionId = String(
            stripped.session_id ||
              stripped.sessionId ||
              stripped.conversation_id ||
              stripped.conversationId ||
              defaultSessionId
          ).trim();
          seq = normalizeSeq(stripped.seq);
        }
      } else {
        // Honcho: 强制过滤软删行
        if (
          stripped.deleted_at !== null &&
          stripped.deleted_at !== undefined &&
          String(stripped.deleted_at).trim() !== ""
        ) {
          stats.deletedSkipped += 1;
          continue;
        }

        // Honcho: 工作区排除
        const wsName = String(stripped.workspace_name || stripped.workspace || "")
          .trim()
          .toLowerCase();
        if (wsName && excludeWorkspaces.has(wsName)) {
          stats.excludedWorkspacesCount += 1;
          continue;
        }

        // Honcho 仅导入原始消息，跳过派生摘要/表示
        const recType = String(stripped.type || stripped.kind || "").toLowerCase();
        if (recType === "summary" || recType === "representation" || recType === "conclusion") {
          stats.skippedEmptyOrNonDialogue += 1;
          continue;
        }

        const rawRole = String(
          stripped.role ||
            stripped.author ||
            stripped.sender ||
            (stripped.is_user === true ? "user" : stripped.is_user === false ? "assistant" : "")
        )
          .trim()
          .toLowerCase();

        if (rawRole === "user" || rawRole === "human") role = "user";
        else if (rawRole === "assistant" || rawRole === "ai" || rawRole === "model") role = "assistant";
        else if (stripped.peer_name && String(stripped.peer_name).trim()) {
          const peerRaw = String(stripped.peer_name).trim();
          const mapped = peerRoleMap[peerRaw.toLowerCase()];
          role = mapped || peerRaw;
        } else if (stripped.peer_id && !rawRole) {
          role = String(stripped.peer_id).toLowerCase().includes("user") ? "user" : "assistant";
        }

        rawContent = stripped.content ?? stripped.text ?? stripped.body ?? "";
        explicitMsgId = String(stripped.public_id || stripped.id || stripped.message_id || "").trim();
        sessionId = String(
          stripped.session_name ||
            stripped.session_id ||
            stripped.sessionId ||
            stripped.conversation_id ||
            stripped.conversationId ||
            stripped.observer_id ||
            defaultSessionId
        ).trim();
        seq = normalizeSeq(stripped.seq_in_session ?? stripped.seq);
      }

      if (!role) {
        stats.skippedEmptyOrNonDialogue += 1;
        continue;
      }

      if (
        matchesSessionList(sessionId, excludeSessions) ||
        matchesSessionPatterns(sessionId, excludeSessionPatterns)
      ) {
        stats.excludedSessionsCount += 1;
        continue;
      }

      if (
        hasWhitelist &&
        !matchesSessionList(sessionId, includeSessions) &&
        !matchesSessionPatterns(sessionId, includeSessionPatterns)
      ) {
        stats.excludedSessionsCount += 1;
        continue;
      }

      let cleaned = cleanDialogueContent(rawContent, { role });
      if (!cleaned) {
        stats.skippedEmptyOrNonDialogue += 1;
        continue;
      }

      // 显式开启 --strip-framework-noise 时，先剥离明确闭合的框架噪声块（如 <goal_round>...</goal_round>）及独立纯控制标签行
      const blockProbe = stripFrameworkNoiseBlocks(cleaned);
      if (blockProbe.blocksStripped > 0) {
        if (stripFrameworkNoise) {
          stats.frameworkNoiseBlocksStripped += blockProbe.blocksStripped;
          stats.frameworkNoiseCharsStripped += blockProbe.charsStripped;
          for (const [k, v] of Object.entries(blockProbe.ruleHits)) {
            stats.frameworkNoiseHits[k] = (stats.frameworkNoiseHits[k] || 0) + v;
          }
          cleaned = blockProbe.text;
          if (!cleaned) {
            stats.frameworkNoiseSkipped += 1;
            continue;
          }
        } else {
          stats.potentialFrameworkNoiseCount += blockProbe.blocksStripped;
        }
      }

      if (role === "user") {
        const noiseRule = matchFrameworkNoiseRule(cleaned);
        if (noiseRule) {
          if (stripFrameworkNoise) {
            stats.frameworkNoiseSkipped += 1;
            stats.frameworkNoiseBlocksStripped += 1;
            stats.frameworkNoiseCharsStripped += cleaned.length;
            stats.frameworkNoiseHits[noiseRule] = (stats.frameworkNoiseHits[noiseRule] || 0) + 1;
            continue;
          }
          if (blockProbe.blocksStripped === 0) {
            stats.potentialFrameworkNoiseCount += 1;
          }
        }
      }

      if (matchesTombstone(cleaned, tombstones)) {
        stats.tombstoneSkipped += 1;
        continue;
      }

      const timestamp = normalizeTimestamp(rawTs);
      const messageId = explicitMsgId || `${sessionId}#${idx}`;

      const sessionKey = `${sourceType}:${sessionId}`;
      if (state.committedSessions[sessionKey]) {
        stats.skippedCommittedOrDuplicate += 1;
        continue;
      }

      const dedupeKey = explicitMsgId
        ? sha256Hex(`${sessionKey}|id:${explicitMsgId}`)
        : sha256Hex(`${sessionKey}|${timestamp}|${role}|${cleaned}`);
      if (dedupeSet.has(dedupeKey)) {
        stats.skippedCommittedOrDuplicate += 1;
        continue;
      }
      dedupeSet.add(dedupeKey);

      let group = sessionGroups.get(sessionKey);
      if (!group) {
        group = { source: sourceType, sessionId, fileHash, messages: [] };
        sessionGroups.set(sessionKey, group);
      }
      group.messages.push({
        source: sourceType,
        sessionId,
        messageId,
        role,
        timestamp,
        seq,
        content: cleaned,
      });
    }
  }

  /** @type {Map<string, string[]>} */
  const volumeAdditions = new Map();
  /** @type {Array<{ sessionKey: string, source: string, month: string, fileHash: string }>} */
  const newlyCommitted = [];
  /** @type {Array<{ source: string, sessionId: string, prefix: string, count: number, tsStart: string, tsEnd: string, samples: string[] }>} */
  const summarySessions = [];
  /** @type {Map<string, { prefix: string, sessions: number, messages: number, tsStart: string, tsEnd: string }>} */
  const prefixGroupMap = new Map();

  for (const [sessionKey, group] of sessionGroups.entries()) {
    if (group.messages.length === 0) continue;
    group.messages.sort((a, b) => {
      if (a.seq !== null && b.seq !== null && a.seq !== b.seq) {
        return a.seq - b.seq;
      }
      return a.timestamp.localeCompare(b.timestamp);
    });

    const tsStart = group.messages[0].timestamp;
    const tsEnd = group.messages[group.messages.length - 1].timestamp;
    const month = tsStart.slice(0, 7); // YYYY-MM
    const dateStr = tsStart.slice(0, 10); // YYYY-MM-DD
    const subFolder = group.source === "honcho" ? "legacy-honcho" : "legacy-dsh";
    const relVol = `${subFolder}/${month}.md`;

    if (summaryMode || samplePerSession > 0) {
      const prefix = extractSessionPrefix(group.sessionId);
      const samples =
        samplePerSession > 0
          ? group.messages
              .slice(0, samplePerSession)
              .map((m) => `${m.role}: ${makeRedactedSample(m.content, 60)}`)
          : [];
      summarySessions.push({
        source: group.source,
        sessionId: group.sessionId,
        prefix,
        count: group.messages.length,
        tsStart,
        tsEnd,
        samples,
      });
      const pg = prefixGroupMap.get(prefix);
      if (!pg) {
        prefixGroupMap.set(prefix, {
          prefix,
          sessions: 1,
          messages: group.messages.length,
          tsStart,
          tsEnd,
        });
      } else {
        pg.sessions += 1;
        pg.messages += group.messages.length;
        if (tsStart < pg.tsStart) pg.tsStart = tsStart;
        if (tsEnd > pg.tsEnd) pg.tsEnd = tsEnd;
      }
    }

    const tag = tagSessions[group.sessionId] || "";
    const safeSource = sanitizeArchiveHeaderMeta(group.source);
    const safeSessionId = sanitizeArchiveHeaderMeta(group.sessionId);
    const safeTsStart = sanitizeArchiveHeaderMeta(tsStart);
    const safeTsEnd = sanitizeArchiveHeaderMeta(tsEnd);
    const safeTag = tag ? sanitizeArchiveHeaderMeta(tag) : "";
    const tagMeta = safeTag ? ` tag:${safeTag}` : "";
    const tagHeading = safeTag ? ` (tag: ${safeTag})` : "";

    const msgLines = [];
    for (const m of group.messages) {
      // 第二道清洗：共享多层脱敏（无跳过开关）
      const red = redactArchiveText(m.content);
      stats.redactedCount += red.redactedCount;
      const singleOrMulti = red.text.replace(/\n/g, "\n  ");
      msgLines.push(`- **${m.role}** (${m.timestamp}): ${singleOrMulti}`);
    }

    const blockText = [
      `<!-- src:${safeSource} session:${safeSessionId} ts_start:${safeTsStart} ts_end:${safeTsEnd}${tagMeta} -->`,
      `## ${dateStr} | session: ${safeSessionId}${tagHeading}`,
      "",
      ...msgLines,
      "",
    ].join("\n");

    // 落盘前二次残余高风险扫描（fail-closed：命中则拦截该段，绝不打印原文）
    const residual = scanResidualHighRisk(blockText);
    if (residual.hasHighRisk) {
      stats.residualBlocked += 1;
      for (const [ruleName, count] of Object.entries(residual.ruleHits)) {
        stats.residualRuleHits[ruleName] = (stats.residualRuleHits[ruleName] || 0) + count;
      }
      continue;
    }

    stats.importedRecords += group.messages.length;
    const list = volumeAdditions.get(relVol) || [];
    list.push(blockText);
    volumeAdditions.set(relVol, list);
    newlyCommitted.push({
      sessionKey,
      source: group.source,
      month,
      fileHash: group.fileHash,
    });
  }

  stats.volumesTouched = Array.from(volumeAdditions.keys()).sort();

  if (summaryMode || samplePerSession > 0) {
    summarySessions.sort((a, b) => a.tsStart.localeCompare(b.tsStart) || a.sessionId.localeCompare(b.sessionId));
    const prefixGroups = Array.from(prefixGroupMap.values()).sort(
      (a, b) => b.messages - a.messages || a.prefix.localeCompare(b.prefix)
    );
    stats.summary = {
      prefixGroups,
      sessions: summarySessions,
    };
  }

  if (apply) {
    fs.mkdirSync(targetDir, { recursive: true });
    chmodSafeSync(targetDir, ARCHIVE_DIR_MODE);
    for (const [relVol, blocks] of volumeAdditions.entries()) {
      const absVol = path.join(targetDir, relVol);
      const volDir = path.dirname(absVol);
      fs.mkdirSync(volDir, { recursive: true });
      chmodSafeSync(volDir, ARCHIVE_DIR_MODE);
      const existing = !rebuild && fs.existsSync(absVol) ? fs.readFileSync(absVol, "utf8") : "";
      const header = existing
        ? existing.trimEnd() + "\n\n"
        : `# ${relVol.replace(/\.md$/i, "")}\n\n`;
      const nextContent = `${header}${blocks.join("\n")}`;
      atomicWriteFileSync(absVol, nextContent, { mode: ARCHIVE_FILE_MODE });
      chmodSafeSync(volDir, ARCHIVE_DIR_MODE);
      state.volumeChecksums[relVol] = sha256Hex(Buffer.from(nextContent, "utf8"));
    }

    const nowIso = new Date().toISOString();
    for (const item of newlyCommitted) {
      state.committedSessions[item.sessionKey] = {
        source: item.source,
        month: item.month,
        fileHash: item.fileHash,
        committedAt: nowIso,
      };
    }
    state.dedupeKeys = Array.from(dedupeSet);

    const indexContent = buildIndexMarkdown(targetDir, state.volumeChecksums);
    atomicWriteFileSync(path.join(targetDir, INDEX_FILE_NAME), indexContent, {
      mode: ARCHIVE_FILE_MODE,
    });
    stats.indexUpdated = true;

    atomicWriteFileSync(
      path.join(targetDir, STATE_FILE_NAME),
      JSON.stringify(state, null, 2) + "\n",
      { mode: ARCHIVE_FILE_MODE }
    );
    chmodSafeSync(targetDir, ARCHIVE_DIR_MODE);
  }

  return stats;
}

/**
 * 解析 CLI 参数
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const parsed = {
    input: "",
    target: "",
    source: /** @type {'auto' | 'dsh' | 'honcho'} */ ("auto"),
    apply: false,
    rebuild: false,
    summary: false,
    samplePerSession: 0,
    excludeTombstones: "",
    excludeSessions: /** @type {string[]} */ ([]),
    excludeSessionPatterns: /** @type {string[]} */ ([]),
    includeSessions: /** @type {string[]} */ ([]),
    includeSessionPatterns: /** @type {string[]} */ ([]),
    excludeWorkspaces: /** @type {string[]} */ ([]),
    peerRoleMap: "",
    tagSessions: /** @type {Record<string, string>} */ ({}),
    stripFrameworkNoise: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--input" && argv[i + 1]) {
      parsed.input = argv[++i];
    } else if (a === "--target" && argv[i + 1]) {
      parsed.target = argv[++i];
    } else if (a === "--source" && argv[i + 1]) {
      const s = argv[++i].toLowerCase();
      if (s === "dsh" || s === "honcho" || s === "auto") parsed.source = s;
    } else if (a === "--apply") {
      parsed.apply = true;
    } else if (a === "--dry-run") {
      parsed.apply = false;
    } else if (a === "--rebuild") {
      parsed.rebuild = true;
    } else if (a === "--summary") {
      parsed.summary = true;
    } else if (a === "--sample-per-session" && argv[i + 1]) {
      parsed.samplePerSession = Math.max(0, Number(argv[++i]) || 0);
    } else if (a === "--exclude-tombstones" && argv[i + 1]) {
      parsed.excludeTombstones = argv[++i];
    } else if (a === "--exclude-sessions" && argv[i + 1]) {
      const raw = argv[++i];
      for (const id of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
        parsed.excludeSessions.push(id);
      }
    } else if (a === "--exclude-session-patterns" && argv[i + 1]) {
      const raw = argv[++i];
      for (const p of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
        parsed.excludeSessionPatterns.push(p);
      }
    } else if (a === "--include-sessions" && argv[i + 1]) {
      const raw = argv[++i];
      for (const id of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
        parsed.includeSessions.push(id);
      }
    } else if (a === "--include-session-patterns" && argv[i + 1]) {
      const raw = argv[++i];
      for (const p of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
        parsed.includeSessionPatterns.push(p);
      }
    } else if (a === "--exclude-workspaces" && argv[i + 1]) {
      const raw = argv[++i];
      for (const w of raw.split(",").map((x) => x.trim()).filter(Boolean)) {
        parsed.excludeWorkspaces.push(w);
      }
    } else if (a === "--peer-role-map" && argv[i + 1]) {
      parsed.peerRoleMap = parsed.peerRoleMap
        ? `${parsed.peerRoleMap},${argv[++i]}`
        : argv[++i];
    } else if (a === "--tag-session" && argv[i + 1]) {
      const pair = argv[++i];
      const eq = pair.indexOf("=");
      if (eq > 0) {
        const sid = pair.slice(0, eq).trim();
        const tag = pair.slice(eq + 1).trim();
        if (sid && tag) parsed.tagSessions[sid] = tag;
      }
    } else if (a === "--strip-framework-noise") {
      parsed.stripFrameworkNoise = true;
    } else if (a === "--json") {
      parsed.json = true;
    } else if (a === "-h" || a === "--help") {
      parsed.help = true;
    }
  }
  return parsed;
}

/**
 * 判断当前脚本是否作为主模块直接运行（解析软链接）
 * @param {string | undefined} argv1
 * @param {string} metaUrl
 * @returns {boolean}
 */
export function isExecutedAsMainModule(argv1, metaUrl) {
  if (!argv1) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return fs.realpathSync(path.resolve(argv1)) === fs.realpathSync(path.resolve(selfPath));
  } catch {
    return path.resolve(argv1) === path.resolve(selfPath);
  }
}

const isMain = isExecutedAsMainModule(process.argv[1], import.meta.url);

if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const targetRequired = args.apply || !args.summary;
    if (args.help || !args.input || (targetRequired && !args.target)) {
      console.log(`Usage: node tools/import-legacy-archive.mjs --input <file|dir> --target <archives-dir> [options]

Options:
  --input <path>                     Source JSON/JSONL/JSONL.ZSTD file or directory
  --target <dir>                     Target archives/ directory (never touches SQLite)
  --source <auto|dsh|honcho>         Input format (default: auto)
  --dry-run                          Read-only preview (default)
  --apply                            Write merged monthly volumes, INDEX.md, and .import-state.json
  --rebuild                          Force rebuild even if existing volume SHA-256 differs
  --summary                          Print grouped summary table by prefix and session
  --sample-per-session <N>           Include N redacted samples (<=60 chars) per session in summary
  --peer-role-map <spec>             Honcho peer_name role map (default: user=user,assistant=assistant)
  --exclude-workspaces <names>       Comma-separated Honcho workspace_name values to skip
  --exclude-tombstones <file>        Skip records matching tombstone keywords or SHA-256 hashes
  --include-sessions <ids>           Whitelist comma-separated session IDs (or >=8 char prefixes)
  --include-session-patterns <pats>  Whitelist comma-separated session prefixes/keywords
  --exclude-sessions <ids>           Comma-separated session IDs (or >=8 char prefixes) to skip
  --exclude-session-patterns <pats>  Comma-separated session prefixes/keywords to skip (e.g. local-dm)
  --tag-session <id>=<tag>           Tag a session (e.g. test or retelling), repeatable
  --strip-framework-noise            Opt-in: strip closed framework noise blocks (e.g. <goal_round>...</goal_round>), pure control tag lines, and start-anchored DSH pseudo-user noise
  --json                             Output JSON report
  -h, --help                         Show this help
`);
      process.exit(args.help ? 0 : 1);
    }

    const report = runLegacyArchiveImport({
      input: args.input,
      target: args.target || undefined,
      source: args.source,
      apply: args.apply,
      rebuild: args.rebuild,
      summary: args.summary,
      samplePerSession: args.samplePerSession,
      excludeTombstones: args.excludeTombstones || undefined,
      excludeSessions: args.excludeSessions,
      excludeSessionPatterns: args.excludeSessionPatterns,
      includeSessions: args.includeSessions,
      includeSessionPatterns: args.includeSessionPatterns,
      excludeWorkspaces: args.excludeWorkspaces,
      peerRoleMap: args.peerRoleMap || undefined,
      tagSessions: args.tagSessions,
      stripFrameworkNoise: args.stripFrameworkNoise,
    });

    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `[import-legacy-archive] mode=${report.mode} total=${report.totalRecords} imported=${report.importedRecords} deletedSkipped=${report.deletedSkipped} skipped=${report.skippedCommittedOrDuplicate} tombstoneSkipped=${report.tombstoneSkipped} frameworkNoiseSkipped=${report.frameworkNoiseSkipped} frameworkNoiseBlocksStripped=${report.frameworkNoiseBlocksStripped} frameworkNoiseCharsStripped=${report.frameworkNoiseCharsStripped} potentialFrameworkNoise=${report.potentialFrameworkNoiseCount} excludedSessions=${report.excludedSessionsCount} redacted=${report.redactedCount} residualBlocked=${report.residualBlocked} volumes=${report.volumesTouched.length}`
      );
      if (report.frameworkNoiseSkipped > 0 || report.frameworkNoiseBlocksStripped > 0) {
        console.log(
          `[import-legacy-archive] frameworkNoiseHits=${JSON.stringify(report.frameworkNoiseHits)}`
        );
      }
      if (report.summary) {
        console.log("\n=== Prefix Summary ===");
        for (const pg of report.summary.prefixGroups) {
          console.log(
            `  ${pg.prefix} | sessions=${pg.sessions} | messages=${pg.messages} | ${pg.tsStart.slice(0, 10)} ~ ${pg.tsEnd.slice(0, 10)}`
          );
        }
        console.log("\n=== Session Summary ===");
        for (const s of report.summary.sessions) {
          console.log(
            `  [${s.source}] ${s.sessionId} | count=${s.count} | ${s.tsStart.slice(0, 10)} ~ ${s.tsEnd.slice(0, 10)}`
          );
          for (const sample of s.samples) {
            console.log(`    - ${sample}`);
          }
        }
      }
      if (report.residualBlocked > 0) {
        console.warn(
          `[import-legacy-archive] WARNING: ${report.residualBlocked} segment(s) blocked by residual high-risk scan (rules: ${JSON.stringify(report.residualRuleHits)}).`
        );
      }
    }
  } catch (err) {
    console.error(
      `[import-legacy-archive] Error: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exitCode = 1;
  }
}
