// @ts-check

/**
 * 共享历史原文与归档双层脱敏模块（供 import-legacy-archive.mjs 与 search_archives / archives 读取链路复用）
 *
 * 设计原则：
 * 1. 多层清洗：PEM 私钥 -> Cookie/Authorization -> Bearer/JWT -> 常见 API Key -> 密码/密钥赋值 -> 手机号/身份证号/银行卡/邮箱；
 * 2. 二次残余高风险扫描（scanResidualHighRisk）：仅返回命中的规则名与次数，严禁打印或返回任何匹配原文；
 * 3. 无跳过开关：导入落盘前与检索/读档返回前均可安全重复调用（幂等，已脱敏占位符不会触发二次误报）。
 */

/**
 * @typedef {{
 *   name: string,
 *   pattern: RegExp,
 *   replace: string | ((...args: any[]) => string)
 * }} RedactionRule
 */

/** @type {RedactionRule[]} */
const REDACTION_RULES = [
  {
    name: "pem_private_key",
    pattern:
      /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 _-]*PRIVATE KEY-----/g,
    replace: "[REDACTED:PRIVATE_KEY]",
  },
  {
    name: "http_auth_cookie_header",
    pattern:
      /\b(set-cookie|cookie|authorization)\s*[:=]\s*[^\r\n]+/gi,
    replace: "$1: [REDACTED:HEADER]",
  },
  {
    name: "bearer_token",
    pattern: /\bBearer\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: "Bearer [REDACTED:TOKEN]",
  },
  {
    name: "jwt_token",
    pattern:
      /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,})?\b/g,
    replace: "[REDACTED:JWT]",
  },
  {
    name: "api_key_prefix",
    pattern:
      /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|(?:tok|pat|key)-[A-Za-z0-9_-]{16,}|t-[a-f0-9]{16,})\b/g,
    replace: "[REDACTED:API_KEY]",
  },
  {
    name: "secret_assignment",
    pattern:
      /("?(?:api[_-]?key|app[_-]?secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|tenant[_-]?access[_-]?token|session[_-]?token|encrypt[_-]?key|verification[_-]?token|private[_-]?key|auth[_-]?token|secret[_-]?key|password|passwd|secret)"?\s*[:=]\s*)(["']?)(?!\[REDACTED|\*{3,})([^\s"',;}{]{4,})\2/gi,
    replace: "$1$2[REDACTED:SECRET]$2",
  },
  {
    name: "cn_id_card",
    pattern:
      /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
    replace: "[REDACTED:ID_CARD]",
  },
  {
    name: "bank_card",
    pattern: /(?<![0-9A-Za-z])(?:[3456]\d{15,18})(?![0-9A-Za-z])/g,
    replace: "[REDACTED:BANK_CARD]",
  },
  {
    name: "cn_phone",
    pattern: /(?<![0-9A-Za-z])(?:\+?86[-\s]?)?1[3-9]\d{9}(?![0-9A-Za-z])/g,
    replace: "[REDACTED:PHONE]",
  },
  {
    name: "email_address",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replace: "[REDACTED:EMAIL]",
  },
];

/**
 * 二次残余高风险扫描规则（仅用于 fail-closed 拦截检测，绝不返回原文）
 * @type {Array<{ name: string, pattern: RegExp }>}
 */
const RESIDUAL_HIGH_RISK_RULES = [
  {
    name: "residual_pem_header",
    pattern: /-----BEGIN [A-Z0-9 _-]*PRIVATE KEY-----/g,
  },
  {
    name: "residual_api_key_prefix",
    pattern:
      /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,})\b/g,
  },
  {
    name: "residual_bearer_token",
    pattern: /\bBearer\s+(?!\[REDACTED|\*{3,})[A-Za-z0-9._~+/=-]{8,}/gi,
  },
  {
    name: "residual_jwt",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  },
  {
    name: "residual_plaintext_secret",
    pattern:
      /\b(?:password|passwd|private[_-]?key|api[_-]?key|app[_-]?secret|client[_-]?secret|access[_-]?token|secret[_-]?key)\s*[:=]\s*["']?(?!\[REDACTED|\*{3,}|<redacted>|null\b|undefined\b|true\b|false\b)[^\s"',;}{]{6,}/gi,
  },
];

/**
 * 对历史原文或归档内容执行多层脱敏清洗（幂等）
 * @param {unknown} rawText
 * @returns {{ text: string, redactedCount: number, ruleHits: Record<string, number> }}
 */
export function redactArchiveText(rawText) {
  let text = String(rawText ?? "");
  /** @type {Record<string, number>} */
  const ruleHits = {};
  let redactedCount = 0;

  if (!text) {
    return { text: "", redactedCount: 0, ruleHits };
  }

  for (const rule of REDACTION_RULES) {
    let hits = 0;
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    text = text.replace(re, (...args) => {
      hits += 1;
      if (typeof rule.replace === "function") {
        return rule.replace(...args);
      }
      // 模拟标准 $1/$2 替换
      return rule.replace.replace(/\$(\d+)/g, (_, idxStr) => {
        const idx = Number(idxStr);
        return typeof args[idx] === "string" ? args[idx] : "";
      });
    });
    if (hits > 0) {
      ruleHits[rule.name] = hits;
      redactedCount += hits;
    }
  }

  return { text, redactedCount, ruleHits };
}

/**
 * 二次残余高风险模式检测（仅返回规则名与命中次数，严禁打印或返回匹配原文）
 * @param {unknown} text
 * @returns {{ hasHighRisk: boolean, totalHits: number, ruleHits: Record<string, number> }}
 */
export function scanResidualHighRisk(text) {
  const str = String(text ?? "");
  /** @type {Record<string, number>} */
  const ruleHits = {};
  let totalHits = 0;

  if (!str) {
    return { hasHighRisk: false, totalHits: 0, ruleHits };
  }

  for (const rule of RESIDUAL_HIGH_RISK_RULES) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let hits = 0;
    while (re.exec(str) !== null) {
      hits += 1;
      if (hits > 1000) break;
    }
    if (hits > 0) {
      ruleHits[rule.name] = hits;
      totalHits += hits;
    }
  }

  return {
    hasHighRisk: totalHits > 0,
    totalHits,
    ruleHits,
  };
}

const STRUCTURED_SENSITIVE_KEY_RE =
  /^(?:authorization|cookie|set-cookie|api[_-]?key|app[_-]?secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|session[_-]?token|private[_-]?key|password|passwd|secret|env|environment|headers|credentials|auth|token)$/i;

/**
 * 结构化剔除对象中的认证/环境敏感字段（用于历史原文导入第一道结构化清洗）
 * @param {unknown} input
 * @param {number} [depth]
 * @returns {unknown}
 */
export function stripStructuredAuthFields(input, depth = 0) {
  if (depth > 8 || input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.map((item) => stripStructuredAuthFields(item, depth + 1));
  }
  if (typeof input === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (input))) {
      if (STRUCTURED_SENSITIVE_KEY_RE.test(k)) continue;
      out[k] = stripStructuredAuthFields(v, depth + 1);
    }
    return out;
  }
  return input;
}
