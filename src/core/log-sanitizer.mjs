// @ts-check

/**
 * 轻量日志与自省账本脱敏工具：
 * - 严格剥离密钥、Token、Cookie、Authorization、JWT 与堆栈帧；
 * - 截断超长正文并压平为单行，确保 journald 与 wake-ledger.json 永不泄漏敏感信息或用户长正文。
 */

/**
 * 对任意错误或日志字段值执行脱敏与单行截断
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeLogText(raw, maxLen = 140) {
  const str = String(raw ?? "").trim();
  if (!str) return "";
  const limit = Math.max(16, Math.trunc(Number(maxLen) || 140));
  const cleaned = str
    .split(/\r?\n/)[0]
    .replace(/\s+at\s+\S+.*$/i, "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(
      /\b(set-cookie|cookie|authorization)\s*[:=]\s*[^;\r\n]+(?:;\s*[^;\r\n]+)*/gi,
      "$1=***"
    )
    .replace(
      /\b(api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|tenant[_-]?access[_-]?token|session[_-]?token|encrypt[_-]?key|verification[_-]?token|token|secret|password|passwd)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi,
      "$1=***"
    )
    .replace(/\b(?:sk|tok|key|pat|ghp|xox[baprs])-[A-Za-z0-9_-]{8,}\b/gi, "***")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g, "***")
    .replace(/\bt-[a-f0-9]{16,}\b/gi, "***")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > limit ? `${cleaned.slice(0, limit - 1)}…` : cleaned;
}

/**
 * 格式化单行结构化脱敏日志（适用于 journald 检索）
 * @param {string} tag
 * @param {Record<string, unknown>} fields
 * @returns {string}
 */
export function formatStructuredLog(tag, fields) {
  /** @type {Record<string, unknown>} */
  const safe = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined) continue;
    if (v === null || typeof v === "number" || typeof v === "boolean") {
      safe[k] = v;
    } else if (Array.isArray(v)) {
      safe[k] = v.slice(0, 8).map((item) =>
        typeof item === "string" ? sanitizeLogText(item, 60) : item
      );
    } else if (typeof v === "string") {
      const maxStrLen = tag === "butler/read-images" && k === "items" ? 320 : 120;
      safe[k] = sanitizeLogText(v, maxStrLen);
    } else {
      safe[k] = sanitizeLogText(String(v), 120);
    }
  }
  return `[${tag}] ${JSON.stringify(safe)}`;
}
