// @ts-check

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import dns from "node:dns";
import crypto from "node:crypto";

export const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
export const DEFAULT_MAX_PAGE_CHARS = 6000;
export const DEFAULT_ACTION_TIMEOUT_MS = 15_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 2500;
export const DEFAULT_SPA_READY_WAIT_MS = 1200;
export const DEFAULT_SPA_POLL_INTERVAL_MS = 150;
export const DEFAULT_SNAPSHOT_RETRIES = 2;
export const DEFAULT_SNAPSHOT_RETRY_DELAY_MS = 250;
export const DEFAULT_MIN_INTERACT_INTERVAL_MS = 800;
export const DEFAULT_MAX_SCROLL_REPEATS = 3;
export const DEFAULT_SCROLL_DELTA_Y = 800;
export const DEFAULT_SCROLL_WAIT_MS = 1200;
export const DEFAULT_MAX_PAGE_IMAGES = 9;
export const HARD_MAX_PAGE_IMAGES = 9;
export const MAX_LAST_OPENED_BY_TAB = 64;
export const INTERACTIVE_ELEMENT_SELECTOR =
  "a[href], button, input, textarea, select, [role='button'], [role='link'], [contenteditable='true']";

/**
 * 受控按键白名单（仅允许导航、确认、退格与取消等常用按键）
 */
export const ALLOWED_PRESS_KEYS = Object.freeze({
  Enter: Object.freeze({
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
    isEnter: true,
  }),
  Escape: Object.freeze({
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  }),
  Tab: Object.freeze({
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    nativeVirtualKeyCode: 9,
  }),
  Backspace: Object.freeze({
    key: "Backspace",
    code: "Backspace",
    windowsVirtualKeyCode: 8,
    nativeVirtualKeyCode: 8,
  }),
  ArrowDown: Object.freeze({
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    nativeVirtualKeyCode: 40,
  }),
  ArrowUp: Object.freeze({
    key: "ArrowUp",
    code: "ArrowUp",
    windowsVirtualKeyCode: 38,
    nativeVirtualKeyCode: 38,
  }),
  PageDown: Object.freeze({
    key: "PageDown",
    code: "PageDown",
    windowsVirtualKeyCode: 34,
    nativeVirtualKeyCode: 34,
  }),
  PageUp: Object.freeze({
    key: "PageUp",
    code: "PageUp",
    windowsVirtualKeyCode: 33,
    nativeVirtualKeyCode: 33,
  }),
});

const GENERIC_SHELL_TITLE_RE =
  /^(?:\(无标题\)|untitled|new tab|新标签页|loading(?:\.{3}|…)?|加载中(?:\.{3}|…)?|just a moment(?:\.{3}|…)?|请稍候(?:\.{3}|…)?|react app|vite app|vue app|document|home)$/i;

export const RISK_CONTROL_HARD_STOP_NOTICE =
  "检测到站点风控/异常限制（如 300011 / 账号异常），必须立即停止所有浏览器重试，严禁更换 /discovery/item/ 与 /explore/ 路径重开，直接回报用户人工处理。";

const RISK_CONTROL_STRONG_PHRASE_RE =
  /(账号异常|帐号异常|安全限制|触发安全限制|访问受限|访问异常|访问过于频繁|操作过于频繁|请完成验证|请进行安全验证|人机验证|滑块验证|拖动滑块(?:完成)?验证|您的账号存在异常|当前笔记暂时无法浏览)/i;
const RISK_CONTROL_URL_OR_TITLE_RE =
  /(安全限制|账号异常|帐号异常|访问受限|请完成验证|滑块验证|人机验证|captcha|security[-_]?verify|risk[-_]?control)/i;

const TRACKING_QUERY_PARAM_SET = new Set([
  "xsec_token",
  "xsec_source",
  "source",
  "xhsshare",
  "appuid",
  "apptime",
  "share_from_user_hidden",
  "spm_id_from",
  "from_spmid",
  "vd_source",
  "spm",
  "share_source",
  "share_medium",
  "share_plat",
  "share_session_id",
  "share_tag",
  "share_times",
  "fbclid",
  "gclid",
  "msclkid",
  "yclid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref_src",
  "ref_url",
]);

/**
 * 归一化网页 URL 的 origin + pathname（严格剥离全部查询串、锚点与多余尾部斜杠）
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeBrowserOriginPathname(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    const normPath = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${normPath}`;
  } catch {
    return "";
  }
}

/**
 * 归一化同页重复 browser_open 去重键：
 * - 剥离 hash 与跟踪/签名类参数（xsec_token、xsec_source、source、xhsshare、spm_id_from、from_spmid、vd_source、utm_*、xsec_* 等）；
 * - 保留其余功能性查询参数（如 keyword、p、page、q、id 等）并按 key 字典序排序归一化，
 *   防止搜索换词与分页翻页被误判为同页短路；严禁直接写入日志或返回文本。
 * @param {unknown} rawUrl
 * @returns {string}
 */
export function normalizeBrowserOpenKey(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    const normPath = parsed.pathname.replace(/\/+$/, "") || "/";
    const base = `${parsed.origin.toLowerCase()}${normPath}`;
    /** @type {Array<[string, string]>} */
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      const lowerKey = k.toLowerCase();
      if (
        TRACKING_QUERY_PARAM_SET.has(lowerKey) ||
        lowerKey.startsWith("utm_") ||
        lowerKey.startsWith("xsec_")
      ) {
        continue;
      }
      kept.push([k, v]);
    }
    if (kept.length === 0) return base;
    kept.sort((a, b) =>
      a[0] === b[0]
        ? a[1] < b[1]
          ? -1
          : a[1] > b[1]
            ? 1
            : 0
        : a[0] < b[0]
          ? -1
          : 1
    );
    const normalizedQuery = new URLSearchParams(kept).toString();
    return normalizedQuery ? `${base}?${normalizedQuery}` : base;
  } catch {
    return "";
  }
}

/**
 * 检测网页是否命中站点风控/账号异常/验证码硬停信号（如小红书 300011 / 账号异常 / 安全限制 / 滑块验证）。
 * 兼顾防误伤：普通长文科普（正文 > 500 字）提及 300011 与“错误码”不会误判，
 * 仅在短错误页（<= 500 字）或错误/验证类 URL 路径下触发 300011 硬停。
 * @param {{ url?: string, title?: string, text?: string }} input
 * @returns {{ riskControlBlocked: boolean, riskControlSignal?: string, riskControlNotice?: string }}
 */
export function detectBrowserRiskControl(input = {}) {
  const url = String(input?.url || "").trim();
  const title = String(input?.title || "").trim();
  const text = String(input?.text || "").trim();
  const safeUrlPart = normalizeBrowserOriginPathname(url) || url.split(/[?#]/)[0];

  const titleOrUrlMatch =
    title.match(RISK_CONTROL_URL_OR_TITLE_RE) || safeUrlPart.match(RISK_CONTROL_URL_OR_TITLE_RE);
  if (titleOrUrlMatch) {
    return {
      riskControlBlocked: true,
      riskControlSignal: titleOrUrlMatch[1] || titleOrUrlMatch[0],
      riskControlNotice: RISK_CONTROL_HARD_STOP_NOTICE,
    };
  }

  const combined = `${title}\n${text}`.trim();
  if (!combined) {
    return { riskControlBlocked: false };
  }

  const has300011 = /\b300011\b/.test(combined);
  if (has300011) {
    const isShortErrorPage = text.length <= 500;
    const hasErrorUrl = /\/(?:error|404|403|verify|captcha|security|website-login)(?:\/|$)/i.test(safeUrlPart);
    if (isShortErrorPage || hasErrorUrl) {
      return {
        riskControlBlocked: true,
        riskControlSignal: "300011",
        riskControlNotice: RISK_CONTROL_HARD_STOP_NOTICE,
      };
    }
  }

  // 强风控提示语：常规风控/拦截页正文通常较短（<= 1000 字），避免误伤长篇科普文章讨论风控概念
  if (text.length <= 1000) {
    const phraseMatch = combined.match(RISK_CONTROL_STRONG_PHRASE_RE);
    if (phraseMatch) {
      return {
        riskControlBlocked: true,
        riskControlSignal: phraseMatch[1] || phraseMatch[0],
        riskControlNotice: RISK_CONTROL_HARD_STOP_NOTICE,
      };
    }
  }

  return { riskControlBlocked: false };
}

/**
 * 判断页面标题是否为通用空壳占位标题（常出现在 SPA 未渲染完阶段）
 * @param {string} title
 * @returns {boolean}
 */
export function isGenericShellTitle(title) {
  const clean = String(title || "").trim();
  if (!clean) return true;
  return GENERIC_SHELL_TITLE_RE.test(clean);
}

const FOOTER_LINE_MAX_CHARS = 160;
const FOOTER_MAX_STRIP_RATIO = 0.4;
const FOOTER_RATIO_MIN_INPUT_CHARS = 400;
const FOOTER_MIN_REMAINING_CHARS = 20;

const TRAILING_SITE_FOOTER_KEYWORD_RE =
  /(?:下载小黑盒|打开\s*APP|ICP[备证]|公网安备|举报(?:电话|邮箱|专区|中心)|Copyright\s*©|版权所有)/i;

const TRAILING_SITE_FOOTER_LINE_PATTERNS = [
  /^(?:立即)?下载小黑盒(?:\s*APP)?$/i,
  /^(?:扫码|立即)下载.{0,12}APP$/i,
  /^打开\s*APP\s*(?:查看|浏览)(?:更多|全文)?$/i,
  /^(?:(?:网站)?备案号?\s*[:：]?\s*)?(?:京|沪|粤|浙|苏|川|渝|鲁|闽|鄂|湘|皖|赣|辽|吉|黑|晋|冀|豫|陕|甘|青|琼|贵|云|桂|蒙|藏|宁|新)ICP[备证]\s*\d+号(?:-\d+)?(?:\s*[|｜/·]?\s*(?:京|沪|粤|浙|苏|川|渝|鲁|闽|鄂|湘|皖|赣|辽|吉|黑|晋|冀|豫|陕|甘|青|琼|贵|云|桂|蒙|藏|宁|新)?公网安备\s*\d+号)?$/i,
  /^(?:京|沪|粤|浙|苏|川|渝|鲁|闽|鄂|湘|皖|赣|辽|吉|黑|晋|冀|豫|陕|甘|青|琼|贵|云|桂|蒙|藏|宁|新)?公网安备\s*\d+号$/i,
  /^(?:违法和不良信息|涉未成年人|网络内容|有害信息)?举报(?:电话|邮箱|专区|中心)(?:\s*[:：]\s*[0-9A-Za-z._%+@-]{3,48})?(?:\s*[|｜/·]\s*(?:违法和不良信息|涉未成年人|网络内容|有害信息)?举报(?:电话|邮箱|专区|中心)(?:\s*[:：]\s*[0-9A-Za-z._%+@-]{3,48})?)*$/i,
  /^(?:Copyright\s*©|©\s*\d{4}|版权所有\s*[:：]?)[^。！？!?]{0,80}$/i,
  /^(?:关于我们|联系我们|用户协议|隐私政策|加入我们|商务合作)(?:\s*[|｜/·]\s*(?:关于我们|联系我们|用户协议|隐私政策|加入我们|商务合作|帮助中心|意见反馈))+$/,
];

/**
 * 保守剥离正文末尾的站点固定页脚噪声（自底向上逐行匹配，遇到首条正文或超长行即停，带双重防误删安全阀）
 * @param {string} rawText
 * @returns {{ text: string, footerStripped: boolean, strippedLines: number, footerStripFallback?: string }}
 */
export function stripTrailingSiteFooter(rawText) {
  const input = String(rawText || "");
  if (!input.trim()) {
    return { text: input, footerStripped: false, strippedLines: 0 };
  }
  const lines = input.split(/\r?\n/);
  let end = lines.length;
  let strippedLines = 0;
  let sawLongFooterHintLine = false;

  while (end > 0) {
    const trimmed = lines[end - 1].trim();
    if (!trimmed) {
      end -= 1;
      continue;
    }
    // 硬安全阀 1：单行超长一律视为可能包含正文，绝不整行删除
    if (trimmed.length > FOOTER_LINE_MAX_CHARS) {
      if (TRAILING_SITE_FOOTER_KEYWORD_RE.test(trimmed)) {
        sawLongFooterHintLine = true;
      }
      break;
    }
    const isFooter = TRAILING_SITE_FOOTER_LINE_PATTERNS.some((re) => re.test(trimmed));
    if (!isFooter) break;
    end -= 1;
    strippedLines += 1;
  }

  if (strippedLines === 0) {
    return {
      text: input,
      footerStripped: false,
      strippedLines: 0,
      ...(sawLongFooterHintLine ? { footerStripFallback: "line_too_long" } : {}),
    };
  }

  const remaining = lines.slice(0, end).join("\n").trimEnd();
  const inputLen = input.trim().length;
  const remainingLen = remaining.trim().length;
  // 防误伤：若剥离后正文为空，则保留原文
  if (remainingLen === 0) {
    return {
      text: input,
      footerStripped: false,
      strippedLines: 0,
      footerStripFallback: "empty_remaining",
    };
  }
  // 硬安全阀 2：长文本剥离比例过高（> 40% 且原文 > 400 字符）或仅剩极短残片时回退原文
  const removedRatio = (inputLen - remainingLen) / inputLen;
  if (inputLen > FOOTER_RATIO_MIN_INPUT_CHARS && removedRatio > FOOTER_MAX_STRIP_RATIO) {
    return {
      text: input,
      footerStripped: false,
      strippedLines: 0,
      footerStripFallback: "ratio_exceeded",
    };
  }
  if (inputLen > 40 && remainingLen < FOOTER_MIN_REMAINING_CHARS) {
    return {
      text: input,
      footerStripped: false,
      strippedLines: 0,
      footerStripFallback: "remaining_too_short",
    };
  }
  return {
    text: remaining,
    footerStripped: true,
    strippedLines,
  };
}

/**
 * 仅允许的只读浏览器导航动作白名单（严禁 click / type / fill / submit / eval）
 */
export const ALLOWED_READONLY_NAV_ACTIONS = new Set([
  "scroll",
  "back",
  "forward",
  "reload",
  "switch_tab",
  "close_tab",
]);

/**
 * 解析 IPv4 字符串为 32 位无符号整数（无效返回 null）
 * @param {string} ip
 * @returns {number | null}
 */
function parseIpv4ToUint32(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = (acc * 256) + n;
  }
  return acc >>> 0;
}

/**
 * 判断 IPv4 地址是否落入回环/内网/链路本地/未指定/组播/保留/CGNAT/云元数据段
 * 注：198.18.0.0/15（RFC 2544）在透明代理 Fake-IP 环境下会被代理用作虚拟 IP，默认不硬封，
 * 如无 Fake-IP 代理冲突需求可通过 opts.blockBenchmarkNet = true 显式开启。
 * @param {string} ip
 * @param {{ blockBenchmarkNet?: boolean }} [opts]
 * @returns {boolean}
 */
export function isPrivateOrBlockedIpv4(ip, opts = {}) {
  const n = parseIpv4ToUint32(ip);
  if (n === null) return true; // fail-closed
  const first = (n >>> 24) & 0xff;
  const second = (n >>> 16) & 0xff;
  const third = (n >>> 8) & 0xff;

  if (first === 0) return true; // 0.0.0.0/8 unspecified
  if (first === 10) return true; // 10.0.0.0/8 private
  if (first === 100 && second >= 64 && second <= 127) return true; // 100.64.0.0/10 CGNAT
  if (first === 127) return true; // 127.0.0.0/8 loopback
  if (first === 169 && second === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (first === 172 && second >= 16 && second <= 31) return true; // 172.16.0.0/12 private
  if (first === 192 && second === 0 && third === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (first === 192 && second === 168) return true; // 192.168.0.0/16 private
  if (opts?.blockBenchmarkNet === true && first === 198 && (second === 18 || second === 19)) {
    return true; // 198.18.0.0/15 RFC 2544 benchmark (opt-in to avoid Fake-IP proxy conflicts)
  }
  if (first >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

/**
 * 将 IPv6 字符串展开为 8 个 16-bit 整数数组（支持 :: 压缩与尾部 IPv4 映射），无效返回 null
 * @param {string} rawIp
 * @returns {number[] | null}
 */
function expandIpv6ToWords(rawIp) {
  let ip = String(rawIp || "").trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  // 去掉 zone index（如 fe80::1%eth0）
  const pctIdx = ip.indexOf("%");
  if (pctIdx !== -1) {
    ip = ip.slice(0, pctIdx);
  }
  if (!ip) return null;

  // 处理尾部嵌入的 IPv4（如 ::ffff:127.0.0.1）
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4Part = ip.slice(lastColon + 1);
    const v4Num = parseIpv4ToUint32(v4Part);
    if (v4Num === null) return null;
    const hi = ((v4Num >>> 16) & 0xffff).toString(16);
    const lo = (v4Num & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblParts = ip.split("::");
  if (dblParts.length > 2) return null;

  /** @param {string} s */
  const parseSide = (s) => {
    if (!s) return [];
    const segs = s.split(":");
    /** @type {number[]} */
    const out = [];
    for (const seg of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      out.push(Number.parseInt(seg, 16));
    }
    return out;
  };

  if (dblParts.length === 1) {
    const words = parseSide(dblParts[0]);
    return words && words.length === 8 ? words : null;
  }

  const left = parseSide(dblParts[0]);
  const right = parseSide(dblParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/**
 * 判断 IPv6 地址是否落入回环/未指定/唯一本地/链路本地/组播或映射私网 IPv4
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrBlockedIpv6(ip) {
  const words = expandIpv6ToWords(ip);
  if (!words) return true; // fail-closed

  // ::/96（涵盖 :: 未指定、::1 回环与所有 IPv4 兼容地址 ::a.b.c.d）
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0
  ) {
    return true;
  }

  // IPv4-mapped IPv6 ::ffff:0:0/96
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0 &&
    words[5] === 0xffff
  ) {
    const v4 = `${(words[6] >>> 8) & 0xff}.${words[6] & 0xff}.${(words[7] >>> 8) & 0xff}.${words[7] & 0xff}`;
    return isPrivateOrBlockedIpv4(v4);
  }

  // SIIT IPv4-translated ::ffff:0:0:0/96
  if (
    words[0] === 0 &&
    words[1] === 0 &&
    words[2] === 0 &&
    words[3] === 0 &&
    words[4] === 0xffff &&
    words[5] === 0
  ) {
    return true;
  }

  // NAT64 well-known 64:ff9b::/96 & local-use 64:ff9b:1::/48
  if (words[0] === 0x0064 && words[1] === 0xff9b) {
    if (
      (words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) ||
      words[2] === 0x0001
    ) {
      return true;
    }
  }

  // Discard-Only 100::/64
  if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) {
    return true;
  }

  // Teredo 2001::/32 & Documentation 2001:db8::/32
  if (words[0] === 0x2001 && (words[1] === 0x0000 || words[1] === 0x0db8)) {
    return true;
  }

  // 6to4 2002::/16（提取高 16~47 位嵌入 IPv4 递归校验）
  if (words[0] === 0x2002) {
    const v4 = `${(words[1] >>> 8) & 0xff}.${words[1] & 0xff}.${(words[2] >>> 8) & 0xff}.${words[2] & 0xff}`;
    if (isPrivateOrBlockedIpv4(v4)) return true;
  }

  // fc00::/7 Unique Local
  if ((words[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 Link-Local
  if ((words[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 Multicast
  if ((words[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * 统一判断任意 IP（IPv4 或 IPv6）是否属于拦截段
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrBlockedIp(ip) {
  let clean = String(ip || "").trim();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const pctIdx = clean.indexOf("%");
  if (pctIdx !== -1) {
    clean = clean.slice(0, pctIdx);
  }
  const ver = net.isIP(clean);
  if (ver === 4) return isPrivateOrBlockedIpv4(clean);
  if (ver === 6) return isPrivateOrBlockedIpv6(clean);
  return true; // fail-closed
}

/**
 * 多层防 SSRF URL 校验（协议白名单 + 字面量 IP/localhost + 真实 DNS 解析全量 IP 校验）
 * @param {string} rawUrl
 * @param {{
 *   allowPrivateHosts?: boolean,
 *   dnsLookup?: (hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>
 * }} [opts]
 * @returns {Promise<{ url: string, hostname: string, resolvedIps: string[] }>}
 */
export async function assertSafeBrowserUrl(rawUrl, opts = {}) {
  const input = String(rawUrl || "").trim();
  if (!input) {
    throw new Error("URL 不能为空");
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new Error(`无效 URL 格式：${input.slice(0, 120)}`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`安全拦截：不允许访问非 HTTP(S) 协议（${parsed.protocol}）`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("安全拦截：URL 严禁包含明文认证凭证");
  }

  const rawHost = parsed.hostname.toLowerCase();
  const bareHost = rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1)
    : rawHost;

  if (!bareHost) {
    throw new Error("无效 URL：缺少主机名");
  }

  if (opts.allowPrivateHosts === true) {
    return { url: parsed.toString(), hostname: bareHost, resolvedIps: [] };
  }

  // 字面量回环/本地域名拦截
  if (
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost.endsWith(".internal")
  ) {
    throw new Error(`安全拦截：禁止访问回环或本地主机（${bareHost}）`);
  }

  const ipVer = net.isIP(bareHost);
  if (ipVer === 4 || ipVer === 6) {
    if (isPrivateOrBlockedIp(bareHost)) {
      throw new Error(`安全拦截：禁止访问内网或受限 IP 地址（${bareHost}）`);
    }
    return { url: parsed.toString(), hostname: bareHost, resolvedIps: [bareHost] };
  }

  // 非 IP 字面量域名：必须做真实 DNS 解析并逐一校验返回的全部 IP（fail-closed）
  const lookupFn =
    opts.dnsLookup ??
    ((host, lookupOpts) => dns.promises.lookup(host, lookupOpts));

  /** @type {Array<{ address: string, family: number }>} */
  let records;
  try {
    const res = await lookupFn(bareHost, { all: true, verbatim: true });
    records = Array.isArray(res) ? res : [];
  } catch (err) {
    throw new Error(
      `安全拦截：域名 DNS 解析失败（${bareHost}）：${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (records.length === 0) {
    throw new Error(`安全拦截：域名 DNS 解析结果为空（${bareHost}）`);
  }

  /** @type {string[]} */
  const resolvedIps = [];
  for (const rec of records) {
    const addr = String(rec?.address || "").trim();
    if (!addr || isPrivateOrBlockedIp(addr)) {
      throw new Error(
        `安全拦截：域名 ${bareHost} 解析命中内网或受限 IP（${addr || "unknown"}）`
      );
    }
    resolvedIps.push(addr);
  }

  return { url: parsed.toString(), hostname: bareHost, resolvedIps };
}

/**
 * 判断域名是否命中 authNoticeDomains 提示列表
 * @param {string} hostname
 * @param {string[]} [authNoticeDomains]
 * @returns {string | null}
 */
export function matchAuthNoticeDomain(hostname, authNoticeDomains) {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host || !Array.isArray(authNoticeDomains) || authNoticeDomains.length === 0) {
    return null;
  }
  for (const rawDomain of authNoticeDomains) {
    const dom = String(rawDomain || "").trim().toLowerCase().replace(/^\.+/, "");
    if (!dom) continue;
    if (host === dom || host.endsWith(`.${dom}`)) {
      return dom;
    }
  }
  return null;
}

/**
 * 规范化 CDP HTTP 基址（移除尾部斜杠）
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeCdpBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || DEFAULT_CDP_URL).trim().replace(/\/+$/, "");
  return trimmed || DEFAULT_CDP_URL;
}

/**
 * 固定只读正文、可见链接与短期可交互元素引用提取脚本（绝不接受外部动态 JS，仅在原文档上只读遍历提取并保留块级换行，绝不修改 DOM）
 * @param {number} maxPageChars
 * @param {{ includeRefs?: boolean, maxRefs?: number }} [opts]
 * @returns {string}
 */
export function buildReadOnlySnapshotExpression(maxPageChars, opts = {}) {
  const safeMax = Math.max(500, Math.min(20000, Math.trunc(maxPageChars) || DEFAULT_MAX_PAGE_CHARS));
  const includeRefs = opts.includeRefs !== false;
  const safeMaxRefs = Math.max(10, Math.min(100, Math.trunc(Number(opts.maxRefs) || 60)));
  return `(() => {
    const MAX_CHARS = ${safeMax};
    const INCLUDE_REFS = ${includeRefs ? "true" : "false"};
    const MAX_REFS = ${safeMaxRefs};
    const INTERACTIVE_SEL = ${JSON.stringify(INTERACTIVE_ELEMENT_SELECTOR)};
    const url = String(window.location.href || "");
    const title = String(document.title || "").trim();
    const hasComputedStyle = typeof window.getComputedStyle === "function";

    const isHidden = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const ariaHidden = typeof el.getAttribute === "function" ? el.getAttribute("aria-hidden") : null;
      if (el.hidden || ariaHidden === "true") return true;
      if (hasComputedStyle) {
        try {
          const st = window.getComputedStyle(el);
          if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) {
            return true;
          }
        } catch {}
      }
      return false;
    };

    const noisyTags = new Set([
      "SCRIPT", "STYLE", "NOSCRIPT", "SVG", "CANVAS", "IFRAME",
      "NAV", "HEADER", "FOOTER", "ASIDE", "TEMPLATE"
    ]);
    const noisySelectors = [
      "script", "style", "noscript", "svg", "canvas", "iframe",
      "nav", "header", "footer", "aside", "template",
      "[aria-hidden='true']", "[hidden]",
      "#comments", ".comments", "[class*='comment-list' i]", "[class*='comment-section' i]",
      "[class*='comment-box' i]", "[class*='hot-comment' i]", "[data-testid='comments']",
      "#replies", "[class*='reply-list' i]",
      ".recommend", "[class*='recommend-list' i]", ".recommendations",
      ".sidebar", "#sidebar", "[role='complementary']",
      ".advert", ".advertisement", "[class*='ad-banner' i]"
    ];
    const noisySelectorStr = noisySelectors.join(",");
    const blockTags = new Set([
      "P", "DIV", "LI", "UL", "OL", "DL", "DT", "DD",
      "H1", "H2", "H3", "H4", "H5", "H6",
      "SECTION", "ARTICLE", "MAIN", "BLOCKQUOTE", "PRE",
      "TABLE", "THEAD", "TBODY", "TFOOT", "TR",
      "FIGURE", "FIGCAPTION", "FORM", "FIELDSET", "ADDRESS", "HR"
    ]);
    const cellTags = new Set(["TD", "TH"]);

    const isNoisy = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || el.nodeName || "").toUpperCase();
      if (noisyTags.has(tag)) return true;
      if (typeof el.matches === "function") {
        try {
          if (el.matches(noisySelectorStr)) return true;
        } catch {}
      }
      return false;
    };

    const isPreformatted = (el, inheritedPre) => {
      if (inheritedPre) return true;
      const tag = String(el.tagName || el.nodeName || "").toUpperCase();
      if (tag === "PRE") return true;
      if (hasComputedStyle) {
        try {
          const st = window.getComputedStyle(el);
          if (st && typeof st.whiteSpace === "string" && /^(?:pre|pre-wrap|pre-line|break-spaces)$/i.test(st.whiteSpace)) {
            return true;
          }
        } catch {}
      }
      return false;
    };

    const isBlockElement = (el, tag) => {
      if (!blockTags.has(tag)) return false;
      if (hasComputedStyle) {
        try {
          const st = window.getComputedStyle(el);
          if (st && st.display === "inline") return false;
        } catch {}
      }
      return true;
    };

    const mainRoot = document.querySelector("main, [role='main']");
    const articles = !mainRoot && typeof document.querySelectorAll === "function"
      ? document.querySelectorAll("article")
      : null;
    const singleArticle = articles && articles.length === 1 ? articles[0] : null;
    const root = mainRoot || singleArticle || document.body;
    let bodyText = "";
    if (root) {
      const childNodes = root.childNodes;
      if (childNodes && childNodes.length > 0) {
        const parts = [];
        let lastChar = "\\n";
        const pushBreak = () => {
          if (parts.length > 0 && lastChar !== "\\n") {
            parts.push("\\n");
            lastChar = "\\n";
          }
        };
        const pushText = (str) => {
          if (!str) return;
          parts.push(str);
          lastChar = str[str.length - 1];
        };
        const walk = (node, inPre) => {
          if (!node) return;
          if (node.nodeType === 3) {
            let raw = String(node.nodeValue !== undefined && node.nodeValue !== null ? node.nodeValue : (node.textContent || ""));
            if (!raw) return;
            if (inPre || !hasComputedStyle) {
              raw = raw.replace(/\\r\\n?/g, "\\n").replace(/[ \\t]+/g, " ");
            } else {
              raw = raw.replace(/\\s+/g, " ");
            }
            if (lastChar === "\\n") {
              raw = raw.replace(/^[ \\t]+/, "");
            }
            if (!raw) return;
            pushText(raw);
            return;
          }
          if (node.nodeType !== 1) return;
          if (node !== root && (isHidden(node) || isNoisy(node))) return;
          const tag = String(node.tagName || node.nodeName || "").toUpperCase();
          if (tag === "BR") {
            pushText("\\n");
            return;
          }
          const isBlock = node !== root && isBlockElement(node, tag);
          const isCell = cellTags.has(tag);
          const nextPre = isPreformatted(node, inPre);
          if (isBlock) pushBreak();
          const children = node.childNodes || [];
          for (let i = 0; i < children.length; i += 1) {
            walk(children[i], nextPre);
          }
          if (isCell && lastChar !== "\\n" && lastChar !== " ") {
            pushText(" ");
          }
          if (isBlock) pushBreak();
        };
        walk(root, false);
        bodyText = parts.join("");
      } else {
        bodyText = String(root.innerText || root.textContent || "");
      }
      bodyText = bodyText
        .replace(/\\r/g, "")
        .replace(/[ \\t]+\\n/g, "\\n")
        .replace(/\\n[ \\t]+/g, "\\n")
        .replace(/\\n{3,}/g, "\\n\\n")
        .replace(/[ \\t]{2,}/g, " ")
        .trim();
    }

    const totalChars = bodyText.length;
    const truncated = totalChars > MAX_CHARS;
    const text = truncated ? bodyText.slice(0, MAX_CHARS) : bodyText;

    const links = [];
    const seenHref = new Set();
    const anchors = Array.from(document.querySelectorAll("a[href]"));
    for (const a of anchors) {
      if (links.length >= 25) break;
      if (isHidden(a)) continue;
      const href = String(a.href || "").trim();
      if (!href || (!href.startsWith("http://") && !href.startsWith("https://"))) continue;
      if (seenHref.has(href)) continue;
      const label = String(a.innerText || a.textContent || a.getAttribute("title") || "")
        .replace(/\\s+/g, " ")
        .trim()
        .slice(0, 60);
      if (!label) continue;
      seenHref.add(href);
      links.push({ text: label, href });
    }

    const elements = [];
    if (INCLUDE_REFS && typeof document.querySelectorAll === "function") {
      let candidates = [];
      try {
        candidates = Array.from(document.querySelectorAll(INTERACTIVE_SEL));
      } catch {
        candidates = [];
      }
      for (let domIndex = 0; domIndex < candidates.length; domIndex += 1) {
        if (elements.length >= MAX_REFS) break;
        const el = candidates[domIndex];
        if (!el || isHidden(el)) continue;
        if (typeof el.getBoundingClientRect === "function") {
          try {
            const rect = el.getBoundingClientRect();
            if (rect && typeof rect.width === "number" && typeof rect.height === "number" && rect.width === 0 && rect.height === 0) {
              continue;
            }
          } catch {}
        }
        const tag = String(el.tagName || el.nodeName || "").toLowerCase();
        const role = typeof el.getAttribute === "function"
          ? String(el.getAttribute("role") || "").trim().toLowerCase()
          : "";
        const rawType = tag === "input"
          ? String(el.type || (typeof el.getAttribute === "function" ? el.getAttribute("type") : "") || "text").trim().toLowerCase()
          : "";
        const isPassword = tag === "input" && rawType === "password";
        const placeholder = typeof el.getAttribute === "function"
          ? String(el.getAttribute("placeholder") || "").replace(/\\s+/g, " ").trim().slice(0, 40)
          : "";
        const ariaLabel = typeof el.getAttribute === "function"
          ? String(el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim().slice(0, 40)
          : "";
        const titleAttr = typeof el.getAttribute === "function"
          ? String(el.getAttribute("title") || "").replace(/\\s+/g, " ").trim().slice(0, 40)
          : "";
        const rawText = String(el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60);
        const label = rawText || ariaLabel || placeholder || titleAttr;
        let href = "";
        if (tag === "a" || (typeof el.href === "string" && el.href)) {
          const candidateHref = String(el.href || "").trim();
          if (candidateHref.startsWith("http://") || candidateHref.startsWith("https://")) {
            href = candidateHref;
          }
        }
        if (!label && !href && tag !== "input" && tag !== "textarea" && tag !== "select") {
          continue;
        }
        let selector = "";
        const elId = typeof el.id === "string" ? el.id.trim() : "";
        if (elId && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(elId)) {
          try {
            if (document.querySelectorAll("#" + elId).length === 1) {
              selector = "#" + elId;
            }
          } catch {}
        }
        const ref = "e" + (elements.length + 1);
        elements.push({
          ref,
          tag,
          ...(role ? { role } : {}),
          ...(rawType ? { type: rawType } : {}),
          isPassword,
          text: rawText,
          ...(placeholder ? { placeholder } : {}),
          ...(ariaLabel ? { ariaLabel } : {}),
          ...(href ? { href } : {}),
          domIndex,
          ...(selector ? { selector } : {}),
        });
      }
    }

    const hasPasswordInput = Boolean(document.querySelector("input[type='password']"));
    const hasLoginMarker = /登录|登入|sign\\s*in|log\\s*in|扫码登录/i.test(title + " " + text.slice(0, 400));
    const hasLoggedInMarker = Boolean(
      document.querySelector("[class*='avatar' i], [class*='user-info' i], [data-testid*='user' i]")
    );

    return {
      url,
      title,
      text,
      totalChars,
      truncated,
      links,
      elements,
      authSignals: {
        hasPasswordInput,
        hasLoginMarker,
        hasLoggedInMarker
      }
    };
  })()`;
}

/**
 * 固定只读页面图片 URL 提取脚本（优先定位笔记/帖子正文与轮播媒体容器，按文档顺序去重并保守过滤头像/图标/SVG/小缩略图，绝不修改 DOM）
 * @param {number} [maxImages]
 * @returns {string}
 */
export function buildReadOnlyPageImagesExpression(maxImages = DEFAULT_MAX_PAGE_IMAGES) {
  const safeMax = Math.max(
    1,
    Math.min(HARD_MAX_PAGE_IMAGES, Math.trunc(Number(maxImages) || DEFAULT_MAX_PAGE_IMAGES))
  );
  return `(() => {
    const MAX_IMAGES = ${safeMax};
    const baseHref = String(window.location.href || "");
    const hasComputedStyle = typeof window.getComputedStyle === "function";

    const META_URL_RE = /(?:^|[\\/._-])(?:avatar|avatars|headimg|icon|icons|favicon|logo|emoji|emojis|badge|sticker)(?:[\\/._-]|$)/i;
    const META_ATTR_RE = /(?:^|[\\s_-])(?:avatar|avatars|user-avatar|author-avatar|headimg|icon|icons|favicon|logo|emoji|emojis|badge|sticker)(?:$|[\\s_-])/i;
    const CONTAINER_SELECTORS = [
      "[class*='note-content' i]",
      "[class*='swiper' i]",
      "[class*='media-container' i]",
      "[class*='slider' i]",
      "[class*='carousel' i]",
      "[class*='note-slider' i]",
      "article",
      "main",
      "[role='main']"
    ];

    const normalizeUrl = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return { url: "", skippedMeta: false };
      if (/^data:/i.test(s) || /^blob:/i.test(s) || /^javascript:/i.test(s)) {
        return { url: "", skippedMeta: true };
      }
      let candidate = s;
      if (candidate.startsWith("//")) {
        candidate = "https:" + candidate;
      }
      try {
        const parsed = new URL(candidate, baseHref || "https://example.invalid/");
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { url: "", skippedMeta: true };
        }
        const pathnameLower = String(parsed.pathname || "").toLowerCase();
        if (pathnameLower.endsWith(".svg") || pathnameLower.includes(".svg/") || pathnameLower.endsWith(".ico")) {
          return { url: "", skippedMeta: true };
        }
        if (META_URL_RE.test(pathnameLower)) {
          return { url: "", skippedMeta: true };
        }
        return { url: parsed.toString(), skippedMeta: false };
      } catch {
        return { url: "", skippedMeta: false };
      }
    };

    const parseSrcsetBest = (rawSrcset) => {
      const s = String(rawSrcset || "").trim();
      if (!s) return "";
      const entries = s.split(/,(?=\\s*(?:https?:\\/\\/|\\/\\/|\\/|[A-Za-z0-9_.-]+\\/))/);
      let bestUrl = "";
      let bestScore = -1;
      for (const part of entries) {
        const tokens = String(part || "").trim().split(/\\s+/);
        const u = tokens[0] || "";
        if (!u) continue;
        const desc = tokens[1] || "";
        let score = 0;
        const wMatch = desc.match(/^(\\d+(?:\\.\\d+)?)w$/i);
        const xMatch = desc.match(/^(\\d+(?:\\.\\d+)?)x$/i);
        if (wMatch) score = Number(wMatch[1]);
        else if (xMatch) score = Number(xMatch[1]) * 1000;
        if (score >= bestScore) {
          bestScore = score;
          bestUrl = u;
        }
      }
      return bestUrl;
    };

    const hasMetaClue = (el) => {
      let cur = el;
      for (let depth = 0; cur && depth < 2; depth += 1) {
        const cls = typeof cur.className === "string"
          ? cur.className
          : (typeof cur.getAttribute === "function" ? String(cur.getAttribute("class") || "") : "");
        const id = typeof cur.id === "string" ? cur.id : "";
        const alt = typeof cur.getAttribute === "function" ? String(cur.getAttribute("alt") || "") : "";
        const combined = cls + " " + id + " " + alt;
        if (META_ATTR_RE.test(combined)) return true;
        cur = cur.parentElement || null;
      }
      return false;
    };

    const isKnownTooSmall = (el) => {
      const natW = Number(el && el.naturalWidth ? el.naturalWidth : 0);
      const natH = Number(el && el.naturalHeight ? el.naturalHeight : 0);
      if (natW > 0 && natH > 0 && natW < 120 && natH < 120) {
        return true;
      }
      if (el && typeof el.getBoundingClientRect === "function") {
        try {
          const rect = el.getBoundingClientRect();
          const rw = Number(rect && rect.width ? rect.width : 0);
          const rh = Number(rect && rect.height ? rect.height : 0);
          if (rw > 0 && rh > 0 && rw < 120 && rh < 120) {
            return true;
          }
        } catch {}
      }
      return false;
    };

    const extractBgUrls = (el) => {
      const out = [];
      let bg = "";
      if (el && el.style && typeof el.style.backgroundImage === "string" && el.style.backgroundImage) {
        bg = el.style.backgroundImage;
      } else if (hasComputedStyle) {
        try {
          const st = window.getComputedStyle(el);
          if (st && typeof st.backgroundImage === "string" && st.backgroundImage && st.backgroundImage !== "none") {
            bg = st.backgroundImage;
          }
        } catch {}
      }
      if (!bg || !bg.includes("url(")) return out;
      const re = /url\\(\\s*(?:"([^"]+)"|'([^']+)'|([^)"'\\s]+))\\s*\\)/gi;
      let m;
      while ((m = re.exec(bg)) !== null) {
        const u = m[1] || m[2] || m[3] || "";
        if (u) out.push(u);
      }
      return out;
    };

    const collectFromRoots = (roots) => {
      const collected = [];
      const seen = new Set();
      let skippedSmallOrMeta = 0;
      let skippedDuplicate = 0;

      const pushCandidate = (rawUrl, el) => {
        if (!rawUrl) return;
        if (hasMetaClue(el)) {
          skippedSmallOrMeta += 1;
          return;
        }
        const norm = normalizeUrl(rawUrl);
        if (!norm.url) {
          if (norm.skippedMeta) skippedSmallOrMeta += 1;
          return;
        }
        if (isKnownTooSmall(el)) {
          skippedSmallOrMeta += 1;
          return;
        }
        if (seen.has(norm.url)) {
          skippedDuplicate += 1;
          return;
        }
        seen.add(norm.url);
        collected.push(norm.url);
      };

      for (const root of roots) {
        if (!root || typeof root.querySelectorAll !== "function") continue;
        let imgs = [];
        try {
          imgs = Array.from(root.querySelectorAll("img"));
        } catch {
          imgs = [];
        }
        for (const img of imgs) {
          const rawCandidates = [];
          if (typeof img.currentSrc === "string" && img.currentSrc.trim()) {
            rawCandidates.push(img.currentSrc.trim());
          }
          if (typeof img.getAttribute === "function") {
            const attrSrc = String(img.getAttribute("src") || "").trim();
            if (attrSrc) rawCandidates.push(attrSrc);
            const dataSrc = String(img.getAttribute("data-src") || "").trim();
            if (dataSrc) rawCandidates.push(dataSrc);
            const dataOrig = String(img.getAttribute("data-original") || "").trim();
            if (dataOrig) rawCandidates.push(dataOrig);
            const dataLazy = String(img.getAttribute("data-lazy-src") || "").trim();
            if (dataLazy) rawCandidates.push(dataLazy);
            const srcset = String(img.getAttribute("srcset") || img.getAttribute("data-srcset") || "").trim();
            if (srcset) {
              const best = parseSrcsetBest(srcset);
              if (best) rawCandidates.push(best);
            }
          }
          if (typeof img.src === "string" && img.src.trim()) {
            rawCandidates.push(img.src.trim());
          }

          let chosen = "";
          let hadSkippedMeta = false;
          for (const cand of rawCandidates) {
            const norm = normalizeUrl(cand);
            if (norm.url) {
              chosen = cand;
              break;
            }
            if (norm.skippedMeta) hadSkippedMeta = true;
          }
          if (chosen) {
            pushCandidate(chosen, img);
          } else if (hadSkippedMeta) {
            skippedSmallOrMeta += 1;
          }
        }

        // 容器内 background-image: url(...) 兜底
        let bgNodes = [];
        try {
          bgNodes = Array.from(root.querySelectorAll("[style*='background'], [class*='slide' i], [class*='swiper' i], [class*='image' i], [class*='img' i], [class*='photo' i], [class*='media' i]"));
        } catch {
          bgNodes = [];
        }
        for (const el of bgNodes) {
          if (!el || String(el.tagName || el.nodeName || "").toUpperCase() === "IMG") continue;
          const bgUrls = extractBgUrls(el);
          for (const bgUrl of bgUrls) {
            pushCandidate(bgUrl, el);
          }
        }
      }

      return { collected, skippedSmallOrMeta, skippedDuplicate };
    };

    const primaryRoots = [];
    const seenRoots = new Set();
    if (typeof document.querySelectorAll === "function") {
      for (const sel of CONTAINER_SELECTORS) {
        try {
          const matched = Array.from(document.querySelectorAll(sel));
          for (const el of matched) {
            if (el && !seenRoots.has(el)) {
              seenRoots.add(el);
              primaryRoots.push(el);
            }
          }
        } catch {}
      }
    }

    let result = primaryRoots.length > 0
      ? collectFromRoots(primaryRoots)
      : { collected: [], skippedSmallOrMeta: 0, skippedDuplicate: 0 };

    if (result.collected.length === 0 && document.body) {
      const fallback = collectFromRoots([document.body]);
      result = {
        collected: fallback.collected,
        skippedSmallOrMeta: Math.max(result.skippedSmallOrMeta, fallback.skippedSmallOrMeta),
        skippedDuplicate: Math.max(result.skippedDuplicate, fallback.skippedDuplicate),
      };
    }

    const pageTitle = String(document.title || "").trim();
    const textPreview = String((document.body && document.body.innerText) || "").trim().slice(0, 500);

    return {
      url: baseHref,
      title: pageTitle,
      textPreview,
      imageUrls: result.collected.slice(0, MAX_IMAGES),
      totalFound: result.collected.length,
      skippedSmallOrMeta: result.skippedSmallOrMeta,
      skippedDuplicate: result.skippedDuplicate,
    };
  })()`;
}

/**
 * 轻量原生 CDP WebSocket 会话（基于 Node 24 内置 globalThis.WebSocket）
 */
class CdpWsSession {
  /**
   * @param {string} wsUrl
   * @param {{
   *   WebSocketImpl?: typeof WebSocket,
   *   timeoutMs?: number
   * }} [opts]
   */
  constructor(wsUrl, opts = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = opts.WebSocketImpl ?? globalThis.WebSocket;
    this.timeoutMs = Math.max(1000, opts.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS);
    /** @type {any} */
    this.ws = null;
    this.nextId = 1;
    /** @type {Map<number, { resolve: (v: any) => void, reject: (e: Error) => void, timer: ReturnType<typeof setTimeout> }>} */
    this.pending = new Map();
    /** @type {Map<string, Set<(params: any) => void>>} */
    this.eventListeners = new Map();
    this.closed = false;
  }

  /**
   * @returns {Promise<void>}
   */
  connect() {
    if (typeof this.WebSocketImpl !== "function") {
      return Promise.reject(new Error("Runtime does not provide native WebSocket"));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new Error(`CDP WebSocket connect timed out (${this.timeoutMs}ms)`));
        }
      }, this.timeoutMs);

      const onOpen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      const onError = (ev) => {
        const msg = ev?.message || ev?.error?.message || "CDP WebSocket error";
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg));
        }
        this._rejectAll(new Error(msg));
      };

      const onClose = () => {
        this.closed = true;
        this._rejectAll(new Error("CDP WebSocket closed"));
      };

      const onMessage = (ev) => {
        const raw = typeof ev?.data === "string"
          ? ev.data
          : Buffer.isBuffer(ev?.data)
            ? ev.data.toString("utf8")
            : String(ev?.data ?? "");
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (entry) {
            clearTimeout(entry.timer);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            } else {
              entry.resolve(msg.result);
            }
          }
          return;
        }
        if (typeof msg.method === "string") {
          const listeners = this.eventListeners.get(msg.method);
          if (listeners) {
            for (const fn of listeners) {
              try {
                fn(msg.params || {});
              } catch {
                // ignore listener error
              }
            }
          }
        }
      };

      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen);
        ws.addEventListener("error", onError);
        ws.addEventListener("close", onClose);
        ws.addEventListener("message", onMessage);
      } else if (typeof ws.on === "function") {
        ws.on("open", onOpen);
        ws.on("error", onError);
        ws.on("close", onClose);
        ws.on("message", (data) => onMessage({ data }));
      }
    });
  }

  /**
   * @param {string} eventName
   * @param {(params: any) => void} handler
   * @returns {() => void}
   */
  on(eventName, handler) {
    let set = this.eventListeners.get(eventName);
    if (!set) {
      set = new Set();
      this.eventListeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.ws || this.closed) {
      return Promise.reject(new Error(`CDP WebSocket not connected (${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out (${timeoutMs}ms)`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * @param {Error} err
   */
  _rejectAll(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  close() {
    this.closed = true;
    this._rejectAll(new Error("CDP WebSocket closed"));
    this.eventListeners.clear();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }
}

/**
 * 默认只读原生 CDP 浏览器客户端（隔离在 butler 内使用）：
 * - 零 Playwright / Puppeteer 依赖，直接通过 Node 24 fetch + WebSocket 通信；
 * - 严禁暴露 click / type / fill / submit / 任意 JS 改状态等写权限工具；
 * - 全链路 SSRF 拦截：字面量 IP + DNS 真实解析全量校验 + CDP Fetch 重定向逐跳拦截 + 落地 URL 复核。
 */
export class CdpBrowserClient {
  /**
   * @param {{
   *   getBrowserConfig?: () => import('../types.mjs').BrowserConfig | undefined,
   *   fetchImpl?: typeof fetch,
   *   WebSocketImpl?: typeof WebSocket,
   *   dnsLookup?: (hostname: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
   *   sleepFn?: (ms: number) => Promise<void>,
   *   randomFn?: () => number,
   *   spaWaitMs?: number,
   *   spaPollIntervalMs?: number,
   *   snapshotRetries?: number,
   *   snapshotRetryDelayMs?: number,
   *   screenshotDir?: string | (() => string),
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} [opts]
   */
  constructor(opts = {}) {
    this.getBrowserConfig = opts.getBrowserConfig ?? (() => undefined);
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.WebSocketImpl = opts.WebSocketImpl ?? globalThis.WebSocket;
    this.dnsLookup = opts.dnsLookup;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.randomFn = opts.randomFn ?? Math.random;
    this.spaWaitMs = Math.max(
      300,
      Math.min(1500, Number(opts.spaWaitMs) || DEFAULT_SPA_READY_WAIT_MS)
    );
    this.spaPollIntervalMs = Math.max(
      50,
      Math.min(500, Number(opts.spaPollIntervalMs) || DEFAULT_SPA_POLL_INTERVAL_MS)
    );
    this.snapshotRetries = Math.max(
      0,
      Math.min(3, Math.trunc(Number(opts.snapshotRetries ?? DEFAULT_SNAPSHOT_RETRIES)))
    );
    this.snapshotRetryDelayMs = Math.max(
      50,
      Math.min(600, Number(opts.snapshotRetryDelayMs) || DEFAULT_SNAPSHOT_RETRY_DELAY_MS)
    );
    this._screenshotDirOpt = opts.screenshotDir || "";
    this.logger = opts.logger ?? console;

    /** @type {string} */
    this._activeTabId = "";
    /** @type {Set<string>} */
    this._ownedTabIds = new Set();
    /** @type {number} */
    this._lastConnectedAt = 0;
    /** @type {number} */
    this._lastInteractAt = 0;
    /** @type {Map<string, { url: string, createdAt: number, refs: Map<string, any> }>} */
    this._tabRefs = new Map();
    /** @type {Map<string, { openKey: string, url: string, title: string }>} */
    this._lastOpenedByTab = new Map();
  }

  /**
   * 记录指定标签页最近一次成功打开的归一化键（超过上限 64 条时淘汰最老插入项，防止无界增长）
   * @param {string} tabId
   * @param {{ openKey: string, url: string, title: string }} entry
   */
  _recordLastOpened(tabId, entry) {
    if (!tabId || !entry?.openKey) return;
    if (this._lastOpenedByTab.has(tabId)) {
      this._lastOpenedByTab.delete(tabId);
    }
    this._lastOpenedByTab.set(tabId, entry);
    while (this._lastOpenedByTab.size > MAX_LAST_OPENED_BY_TAB) {
      const oldestKey = this._lastOpenedByTab.keys().next().value;
      if (oldestKey === undefined) break;
      this._lastOpenedByTab.delete(oldestKey);
    }
  }

  /**
   * @returns {{
   *   enabled: boolean,
   *   cdpUrl: string,
   *   allowPrivateHosts: boolean,
   *   allowInteract: boolean,
   *   minInteractIntervalMs: number,
   *   maxScrollRepeats: number,
   *   maxPageChars: number,
   *   actionTimeoutMs: number,
   *   authNoticeDomains: string[]
   * }}
   */
  getEffectiveConfig() {
    const cfg = this.getBrowserConfig() ?? {};
    const rawMinInterval =
      cfg.minInteractIntervalMs !== undefined && Number.isFinite(Number(cfg.minInteractIntervalMs))
        ? Number(cfg.minInteractIntervalMs)
        : DEFAULT_MIN_INTERACT_INTERVAL_MS;
    const rawMaxScroll =
      cfg.maxScrollRepeats !== undefined && Number.isFinite(Number(cfg.maxScrollRepeats))
        ? Math.trunc(Number(cfg.maxScrollRepeats))
        : DEFAULT_MAX_SCROLL_REPEATS;
    return {
      enabled: cfg.enabled !== false,
      cdpUrl: normalizeCdpBaseUrl(cfg.cdpUrl || DEFAULT_CDP_URL),
      allowPrivateHosts: cfg.allowPrivateHosts === true,
      allowInteract: cfg.allowInteract === true,
      minInteractIntervalMs: Math.max(0, Math.min(60000, rawMinInterval)),
      maxScrollRepeats: Math.max(1, Math.min(20, rawMaxScroll)),
      maxPageChars: Math.max(500, Math.min(20000, Number(cfg.maxPageChars) || DEFAULT_MAX_PAGE_CHARS)),
      actionTimeoutMs: Math.max(2000, Math.min(60000, Number(cfg.actionTimeoutMs) || DEFAULT_ACTION_TIMEOUT_MS)),
      authNoticeDomains: Array.isArray(cfg.authNoticeDomains)
        ? cfg.authNoticeDomains.map((d) => String(d || "").trim().toLowerCase()).filter(Boolean)
        : [],
    };
  }

  /**
   * @returns {boolean}
   */
  isEnabled() {
    return this.getEffectiveConfig().enabled;
  }

  /**
   * @returns {boolean}
   */
  isInteractAllowed() {
    const cfg = this.getEffectiveConfig();
    return cfg.enabled && cfg.allowInteract === true;
  }

  /**
   * 校验交互总开关（browser.enabled && browser.allowInteract === true）
   * @param {ReturnType<CdpBrowserClient['getEffectiveConfig']>} cfg
   * @returns {{ ok: false, error: string } | null}
   */
  _assertInteractAllowed(cfg) {
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器能力已关闭。" };
    }
    if (!cfg.allowInteract) {
      return {
        ok: false,
        error:
          "当前未开启浏览器交互权限（browser.allowInteract=false），仅允许只读浏览。如需点击、输入、按键或滚屏交互，请在 runtime.json 中将 browser.allowInteract 设为 true。",
      };
    }
    return null;
  }

  /**
   * 校验非私网放行模式下禁止操作非 Butler 自建标签页
   * @param {{ id: string }} targetTab
   * @param {ReturnType<CdpBrowserClient['getEffectiveConfig']>} cfg
   * @returns {{ ok: false, error: string } | null}
   */
  _assertTabInteractable(targetTab, cfg) {
    if (!cfg.allowPrivateHosts && !this._ownedTabIds.has(targetTab.id)) {
      return {
        ok: false,
        error: `安全拦截：禁止在非 Butler 自建标签页上执行交互操作（tabId=${targetTab.id}）。请先使用 browser_open(..., newTab=true) 打开受控标签页。`,
      };
    }
    return null;
  }

  /**
   * 交互动作节流：保证相邻两次交互至少间隔 minInteractIntervalMs
   * @param {ReturnType<CdpBrowserClient['getEffectiveConfig']>} cfg
   * @returns {Promise<number>} 实际节流等待毫秒数
   */
  async _throttleInteract(cfg) {
    let waited = 0;
    const minInterval = cfg.minInteractIntervalMs;
    if (this._lastInteractAt > 0 && minInterval > 0) {
      const elapsed = Date.now() - this._lastInteractAt;
      if (elapsed < minInterval) {
        waited = minInterval - elapsed;
        await this.sleepFn(waited);
      }
    }
    this._lastInteractAt = Date.now();
    return waited;
  }

  /**
   * 清除指定标签页的短期元素引用缓存
   * @param {string} tabId
   */
  _clearTabRefs(tabId) {
    if (tabId) {
      this._tabRefs.delete(tabId);
    }
  }

  /**
   * 刷新指定标签页的短期元素引用缓存
   * @param {string} tabId
   * @param {string} url
   * @param {Array<Record<string, any>>} elements
   */
  _setTabRefs(tabId, url, elements) {
    if (!tabId) return;
    const refs = new Map();
    for (const el of Array.isArray(elements) ? elements : []) {
      if (el && typeof el.ref === "string" && el.ref) {
        refs.set(el.ref, el);
      }
    }
    this._tabRefs.set(tabId, {
      url: String(url || ""),
      createdAt: Date.now(),
      refs,
    });
  }

  /**
   * 短超时健康探活（/json/version + /json/list）
   * @param {{ timeoutMs?: number }} [opts]
   * @returns {Promise<{
   *   ok: boolean,
   *   enabled: boolean,
   *   browserVersion: string,
   *   tabCount: number,
   *   lastConnectedAt: number,
   *   reason: string,
   *   error?: string
   * }>}
   */
  async probeCdpHealth(opts = {}) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return {
        ok: false,
        enabled: false,
        browserVersion: "",
        tabCount: 0,
        lastConnectedAt: this._lastConnectedAt,
        reason: "CDP 浏览器只读能力已关闭",
      };
    }

    const timeoutMs = Math.max(500, Number(opts.timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS);
    try {
      const version = await this._cdpHttpJson(`${cfg.cdpUrl}/json/version`, { timeoutMs });
      const listRaw = await this._cdpHttpJson(`${cfg.cdpUrl}/json/list`, { timeoutMs });
      const tabs = this._filterPageTabs(listRaw);
      const browserVersion = String(version?.Browser || version?.["User-Agent"] || "Chrome").trim();
      this._lastConnectedAt = Date.now();
      return {
        ok: true,
        enabled: true,
        browserVersion,
        tabCount: tabs.length,
        lastConnectedAt: this._lastConnectedAt,
        reason: `${browserVersion} · ${tabs.length} 个标签页`,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const shortReason = /abort|timeout/i.test(rawMsg)
        ? "CDP 端口响应超时"
        : "CDP 浏览器未连接";
      return {
        ok: false,
        enabled: true,
        browserVersion: "",
        tabCount: 0,
        lastConnectedAt: this._lastConnectedAt,
        reason: shortReason,
        error: rawMsg,
      };
    }
  }

  /**
   * @param {string} url
   * @param {{ method?: string, timeoutMs?: number }} [opts]
   * @returns {Promise<any>}
   */
  async _cdpHttpJson(url, opts = {}) {
    const timeoutMs = opts.timeoutMs ?? this.getEffectiveConfig().actionTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await this.fetchImpl(url, {
        method: opts.method || "GET",
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`CDP HTTP ${res.status}`);
      }
      const text = await res.text();
      if (!text.trim()) return {};
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 过滤出业务 page 标签页（剔除 devtools / extension / background_page）
   * @param {unknown} rawList
   * @returns {Array<{ id: string, title: string, url: string, webSocketDebuggerUrl: string }>}
   */
  _filterPageTabs(rawList) {
    if (!Array.isArray(rawList)) return [];
    /** @type {Array<{ id: string, title: string, url: string, webSocketDebuggerUrl: string }>} */
    const out = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      if (item.type !== "page") continue;
      const url = String(item.url || "");
      if (url.startsWith("devtools://") || url.startsWith("chrome-extension://")) continue;
      out.push({
        id: String(item.id || ""),
        title: String(item.title || "").trim(),
        url,
        webSocketDebuggerUrl: String(item.webSocketDebuggerUrl || ""),
      });
    }
    return out;
  }

  /**
   * @param {string} [preferredTabId]
   * @returns {Promise<{ id: string, title: string, url: string, webSocketDebuggerUrl: string }>}
   */
  async _resolveTargetTab(preferredTabId) {
    const cfg = this.getEffectiveConfig();
    const listRaw = await this._cdpHttpJson(`${cfg.cdpUrl}/json/list`, {
      timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
    });
    const tabs = this._filterPageTabs(listRaw);
    if (tabs.length === 0) {
      throw new Error("当前没有可用的浏览器标签页，请先使用 browser_open 打开网页。");
    }
    const wantId = String(preferredTabId || this._activeTabId || "").trim();
    const matched = (wantId && tabs.find((t) => t.id === wantId)) || tabs[0];
    this._activeTabId = matched.id;
    return matched;
  }

  /**
   * 在临时 CDP WebSocket 会话中执行操作并确保退出时关闭连接
   * @template T
   * @param {string} wsUrl
   * @param {(session: CdpWsSession) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async _withTabSession(wsUrl, fn) {
    if (!wsUrl) {
      throw new Error("目标标签页缺少 webSocketDebuggerUrl，无法连接 CDP 会话。");
    }
    const cfg = this.getEffectiveConfig();
    const session = new CdpWsSession(wsUrl, {
      WebSocketImpl: this.WebSocketImpl,
      timeoutMs: cfg.actionTimeoutMs,
    });
    await session.connect();
    try {
      return await fn(session);
    } finally {
      session.close();
    }
  }

  /**
   * 开启 CDP Fetch 文档级请求拦截，对每一跳重定向与导航 URL 执行 assertSafeBrowserUrl 校验
   * @param {CdpWsSession} session
   * @param {boolean} allowPrivateHosts
   * @returns {Promise<{ getBlockedError: () => Error | null, cleanup: () => void }>}
   */
  async _attachHopByHopSsrfGuard(session, allowPrivateHosts) {
    /** @type {Error | null} */
    let blockedError = null;

    const unsub = session.on("Fetch.requestPaused", (params) => {
      const requestId = params?.requestId;
      const reqUrl = String(params?.request?.url || "").trim();
      if (!requestId) return;

      void (async () => {
        try {
          await assertSafeBrowserUrl(reqUrl, {
            allowPrivateHosts,
            dnsLookup: this.dnsLookup,
          });
          await session.send("Fetch.continueRequest", { requestId }).catch(() => {});
        } catch (err) {
          const blockErr = err instanceof Error ? err : new Error(String(err));
          if (!blockedError) {
            blockedError = blockErr;
          }
          await session
            .send("Fetch.failRequest", {
              requestId,
              errorReason: "AccessDenied",
            })
            .catch(() => {});
        }
      })();
    });

    await session.send("Fetch.enable", {
      patterns: [
        {
          urlPattern: "http://*",
          requestStage: "Request",
        },
        {
          urlPattern: "https://*",
          requestStage: "Request",
        },
        {
          urlPattern: "*",
          resourceType: "Document",
          requestStage: "Request",
        },
      ],
    });

    return {
      getBlockedError: () => blockedError,
      cleanup: () => {
        unsub();
        void session.send("Fetch.disable", {}).catch(() => {});
      },
    };
  }

  /**
   * 落地 URL 复核：在读取正文或截图前复核当前 frame.url，防止异常落入非法协议或内网地址
   * @param {CdpWsSession} session
   * @param {boolean} allowPrivateHosts
   * @returns {Promise<{ url: string, hostname: string }>}
   */
  async _verifyLandingUrl(session, allowPrivateHosts) {
    let currentUrl = "";
    try {
      const tree = await session.send("Page.getFrameTree", {});
      currentUrl = String(tree?.frameTree?.frame?.url || "").trim();
    } catch {
      // fallback to Runtime.evaluate location.href
    }
    if (!currentUrl) {
      const evalRes = await session.send("Runtime.evaluate", {
        expression: "String(window.location.href || '')",
        returnByValue: true,
      });
      currentUrl = String(evalRes?.result?.value || "").trim();
    }
    const checked = await assertSafeBrowserUrl(currentUrl, {
      allowPrivateHosts,
      dnsLookup: this.dnsLookup,
    });
    return { url: checked.url, hostname: checked.hostname };
  }

  /**
   * browser_status：查看 CDP 连通状态与标签页列表（不泄露 webSocketDebuggerUrl）
   */
  async getStatus() {
    const health = await this.probeCdpHealth();
    if (!health.ok) {
      return {
        ok: false,
        ...health,
        tabs: [],
      };
    }
    const cfg = this.getEffectiveConfig();
    const listRaw = await this._cdpHttpJson(`${cfg.cdpUrl}/json/list`, {
      timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
    });
    const tabs = this._filterPageTabs(listRaw).map((t) => {
      let displayUrl = t.url;
      let hiddenPrivate = false;
      if (!cfg.allowPrivateHosts && t.url && t.url !== "about:blank") {
        try {
          const parsed = new URL(t.url);
          const proto = parsed.protocol.toLowerCase();
          const host = parsed.hostname.toLowerCase();
          const isPrivateHost =
            (proto !== "http:" && proto !== "https:") ||
            host === "localhost" ||
            host.endsWith(".localhost") ||
            host.endsWith(".local") ||
            host.endsWith(".internal") ||
            (/^[0-9.:\[\]a-f]+$/i.test(host) && isPrivateOrBlockedIp(host));
          if (isPrivateHost) {
            displayUrl = "(私网/受限标签页 URL 已隐藏)";
            hiddenPrivate = true;
          }
        } catch {
          displayUrl = "(受限标签页 URL 已隐藏)";
          hiddenPrivate = true;
        }
      }
      return {
        id: t.id,
        title: hiddenPrivate ? "(私网/受限标签页)" : t.title || "(无标题)",
        url: displayUrl,
        active: t.id === this._activeTabId,
        ownedByButler: this._ownedTabIds.has(t.id),
        ...(hiddenPrivate ? { hiddenPrivate: true } : {}),
      };
    });
    return {
      ok: true,
      ...health,
      tabs,
    };
  }

  /**
   * load 后的短轮询正文就绪等待（上限 300–1500ms），缓解 SPA 尚未渲染完的竞态
   * @param {CdpWsSession} session
   * @returns {Promise<{ title: string, bodyTextLength: number | undefined, textPreview: string }>}
   */
  async _waitForContentReady(session) {
    const probeExpr =
      "(() => { const raw = String((document.body && document.body.innerText) || '').trim(); return { title: String(document.title || '').trim(), textLen: raw.length, textPreview: raw.slice(0, 500) }; })()";
    const startedAt = Date.now();
    const deadline = startedAt + this.spaWaitMs;
    /** @type {string | null} */
    let initialTitle = null;
    /** @type {number | null} */
    let initialTextLen = null;
    let lastTitle = "";
    /** @type {number | undefined} */
    let lastTextLen;
    let lastTextPreview = "";
    let elapsed = 0;

    while (true) {
      const probeRes = await session
        .send("Runtime.evaluate", {
          expression: probeExpr,
          returnByValue: true,
        })
        .catch(() => null);
      const val = probeRes?.result?.value;

      // 兼容仅返回字符串标题的旧 mock 或异常返回
      if (!val || typeof val !== "object" || typeof val.textLen !== "number") {
        const fallbackTitle = typeof val === "string" ? val.trim() : lastTitle;
        return { title: fallbackTitle, bodyTextLength: undefined, textPreview: lastTextPreview };
      }

      lastTitle = String(val.title || "").trim();
      lastTextLen = Math.max(0, Math.trunc(val.textLen));
      lastTextPreview = typeof val.textPreview === "string" ? val.textPreview : "";

      if (initialTitle === null || initialTextLen === null) {
        initialTitle = lastTitle;
        initialTextLen = lastTextLen;
      }

      const bodyReady = lastTextLen >= 80;
      const bodyGrew = lastTextLen > initialTextLen && lastTextLen >= 20;
      const titleSettled =
        lastTitle.length > 0 &&
        !isGenericShellTitle(lastTitle) &&
        lastTitle !== initialTitle &&
        lastTextLen > 0;

      if (bodyReady || bodyGrew || titleSettled) {
        return { title: lastTitle, bodyTextLength: lastTextLen, textPreview: lastTextPreview };
      }

      if (Date.now() >= deadline || elapsed >= this.spaWaitMs) {
        return { title: lastTitle, bodyTextLength: lastTextLen, textPreview: lastTextPreview };
      }

      const stepMs = Math.min(this.spaPollIntervalMs, Math.max(10, this.spaWaitMs - elapsed));
      await this.sleepFn(stepMs);
      elapsed += stepMs;
    }
  }

  /**
   * browser_open：只读打开/导航 URL（多层 SSRF + 逐跳重定向拦截 + 落地复核 + SPA 就绪等待）
   * @param {{ url: string, newTab?: boolean, tabId?: string }} args
   */
  async openUrl(args) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器只读能力已关闭。" };
    }

    const safeTarget = await assertSafeBrowserUrl(args?.url, {
      allowPrivateHosts: cfg.allowPrivateHosts,
      dnsLookup: this.dnsLookup,
    });
    const requestedOpenKey = normalizeBrowserOpenKey(safeTarget.url);

    let targetTab;
    if (args?.newTab) {
      // 先开空白页，再通过 WS 挂载 Fetch 拦截器后导航，确保第一跳也在 SSRF 监控之下
      const created = await this._cdpHttpJson(
        `${cfg.cdpUrl}/json/new?${encodeURIComponent("about:blank")}`,
        { method: "PUT", timeoutMs: Math.min(5000, cfg.actionTimeoutMs) }
      ).catch(() =>
        this._cdpHttpJson(`${cfg.cdpUrl}/json/new?${encodeURIComponent("about:blank")}`, {
          method: "GET",
          timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
        })
      );
      targetTab = {
        id: String(created?.id || ""),
        title: String(created?.title || ""),
        url: String(created?.url || "about:blank"),
        webSocketDebuggerUrl: String(created?.webSocketDebuggerUrl || ""),
      };
      if (targetTab.id) {
        this._activeTabId = targetTab.id;
        this._ownedTabIds.add(targetTab.id);
      }
    } else {
      targetTab = await this._resolveTargetTab(args?.tabId);
      // 同标签页防重复 open：仅当剥离跟踪参数后的归一化键（含功能性查询参数）完全一致时才短路，不误拦搜索换词与翻页
      const lastOpened = targetTab.id ? this._lastOpenedByTab.get(targetTab.id) : null;
      const currentTabOpenKey = normalizeBrowserOpenKey(targetTab.url);
      if (
        requestedOpenKey &&
        lastOpened &&
        lastOpened.openKey === requestedOpenKey &&
        (!currentTabOpenKey || currentTabOpenKey === requestedOpenKey)
      ) {
        return {
          ok: true,
          skippedDuplicateOpen: true,
          tabId: targetTab.id,
          url: targetTab.url || lastOpened.url,
          title: lastOpened.title || targetTab.title || "(无标题)",
          waitMs: 0,
          retries: 0,
          footerStripped: false,
          duplicateOpenNotice:
            "当前标签页已停留在该页面，请直接调 browser_read_images 或 browser_snapshot，不要重复 open。",
        };
      }
    }

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        let loadResolve;
        const loadPromise = new Promise((resolve) => {
          loadResolve = resolve;
        });
        const unsubLoad = session.on("Page.loadEventFired", () => {
          loadResolve?.();
        });
        try {
          const navRes = await session.send("Page.navigate", { url: safeTarget.url });
          if (guard.getBlockedError()) {
            throw guard.getBlockedError();
          }
          if (navRes?.errorText) {
            throw new Error(`页面导航失败：${navRes.errorText}`);
          }
          // 等待 loadEventFired 或短延迟兜底（避免 SPA/长轮询卡死）
          await Promise.race([
            loadPromise,
            new Promise((resolve) =>
              setTimeout(resolve, Math.min(2500, Math.floor(cfg.actionTimeoutMs / 2)))
            ),
          ]);
        } finally {
          unsubLoad();
        }

        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }

        // 落地复核
        const landing = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        // load 后短轮询等待 SPA 正文/标题就绪（上限 300–1500ms）
        const waitStartedAt = Date.now();
        const readiness = await this._waitForContentReady(session);
        const waitMs = Math.max(0, Date.now() - waitStartedAt);
        const title = readiness.title || "(无标题)";
        const authDomain = matchAuthNoticeDomain(landing.hostname, cfg.authNoticeDomains);
        const riskCheck = detectBrowserRiskControl({
          url: landing.url,
          title,
          text: readiness.textPreview,
        });
        // 导航后清空该标签页旧的元素引用，防陈旧 ref 误点
        this._clearTabRefs(targetTab.id);
        const landingOpenKey = normalizeBrowserOpenKey(landing.url);
        if (targetTab.id) {
          if (riskCheck.riskControlBlocked) {
            // 风控页严禁写入去重表，确保误重试仍透传风控硬停信号
            this._lastOpenedByTab.delete(targetTab.id);
          } else if (landingOpenKey) {
            this._recordLastOpened(targetTab.id, {
              openKey: landingOpenKey,
              url: landing.url,
              title,
            });
          }
        }

        this._lastConnectedAt = Date.now();
        return {
          ok: true,
          tabId: targetTab.id,
          url: landing.url,
          title,
          waitMs,
          retries: 0,
          footerStripped: false,
          ...(typeof readiness.bodyTextLength === "number"
            ? { bodyTextLength: readiness.bodyTextLength }
            : {}),
          ...(riskCheck.riskControlBlocked
            ? {
                riskControlBlocked: true,
                riskControlSignal: riskCheck.riskControlSignal,
                riskControlNotice: riskCheck.riskControlNotice,
              }
            : {}),
          ...(authDomain
            ? {
                authNotice: `站点 ${authDomain} 可能需要账号登录态，继续翻阅前请留意并提前告知对方。`,
              }
            : {}),
        };
      } finally {
        guard.cleanup();
      }
    });
  }

  /**
   * browser_snapshot：提取干净正文主文本（去噪 + 截断）与可见链接列表
   * @param {{ tabId?: string, maxChars?: number }} [args]
   */
  async snapshotPage(args = {}) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器只读能力已关闭。" };
    }
    const maxChars = Math.max(
      500,
      Math.min(cfg.maxPageChars, Number(args?.maxChars) || cfg.maxPageChars)
    );
    const targetTab = await this._resolveTargetTab(args?.tabId);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      // 读取正文前必须复核落地 URL
      const landing = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);

      /** @type {any} */
      let val = null;
      const waitStartedAt = Date.now();
      let retries = 0;
      const maxAttempts = 1 + this.snapshotRetries;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        retries = attempt;
        const evalRes = await session.send("Runtime.evaluate", {
          expression: buildReadOnlySnapshotExpression(maxChars, { includeRefs: true }),
          returnByValue: true,
        });

        val = evalRes?.result?.value;
        if (!val || typeof val !== "object") {
          if (attempt < maxAttempts - 1) {
            await this.sleepFn(this.snapshotRetryDelayMs);
            continue;
          }
          return { ok: false, error: "页面正文提取失败（返回为空）。" };
        }

        const cleanText = String(val.text || "").trim();
        const cleanTitle = String(val.title || "").trim();
        if (cleanText.length > 0 && !isGenericShellTitle(cleanTitle)) {
          break;
        }
        if (attempt < maxAttempts - 1) {
          await this.sleepFn(this.snapshotRetryDelayMs);
        }
      }
      const waitMs = Math.max(0, Date.now() - waitStartedAt);

      // 再次核验提取结果中的 URL（防瞬间客户端跳转）
      if (val.url && val.url !== landing.url) {
        await assertSafeBrowserUrl(val.url, {
          allowPrivateHosts: cfg.allowPrivateHosts,
          dnsLookup: this.dnsLookup,
        });
      }

      const footerResult = stripTrailingSiteFooter(String(val.text || ""));
      const authDomain = matchAuthNoticeDomain(landing.hostname, cfg.authNoticeDomains);
      const signals = val.authSignals || {};
      const authNotes = [];
      if (authDomain) {
        authNotes.push(`目标站点（${authDomain}）属于需留意登录态的站点`);
      }
      if (signals.hasPasswordInput || signals.hasLoginMarker) {
        authNotes.push("页面检测到登录入口或需登录提示");
      } else if (signals.hasLoggedInMarker) {
        authNotes.push("页面检测到已有账号登录态");
      }

      const elements = Array.isArray(val.elements) ? val.elements.slice(0, 60) : [];
      this._setTabRefs(targetTab.id, landing.url, elements);
      const safeTitle = String(val.title || "").trim() || "(无标题)";
      const riskCheck = detectBrowserRiskControl({
        url: landing.url,
        title: safeTitle,
        text: footerResult.text,
      });

      this._lastConnectedAt = Date.now();
      return {
        ok: true,
        tabId: targetTab.id,
        url: landing.url,
        title: safeTitle,
        text: footerResult.text,
        totalChars: Number(val.totalChars || 0),
        truncated: Boolean(val.truncated),
        waitMs,
        retries,
        footerStripped: footerResult.footerStripped,
        ...(footerResult.footerStripFallback
          ? { footerStripFallback: footerResult.footerStripFallback }
          : {}),
        links: Array.isArray(val.links) ? val.links.slice(0, 25) : [],
        elements,
        ...(riskCheck.riskControlBlocked
          ? {
              riskControlBlocked: true,
              riskControlSignal: riskCheck.riskControlSignal,
              riskControlNotice: riskCheck.riskControlNotice,
            }
          : {}),
        ...(authNotes.length > 0 ? { authNotice: authNotes.join("；") } : {}),
      };
    });
  }

  /**
   * browser_navigate：仅限只读导航动作（scroll / back / forward / reload / switch_tab / close_tab）
   * @param {{ action: string, direction?: 'up'|'down'|'top'|'bottom', tabId?: string }} args
   */
  async navigate(args) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器只读能力已关闭。" };
    }
    const action = String(args?.action || "").trim().toLowerCase();
    if (!ALLOWED_READONLY_NAV_ACTIONS.has(action)) {
      return {
        ok: false,
        error: `不允许的导航动作 "${action}"（仅支持只读动作：scroll / back / forward / reload / switch_tab / close_tab）。`,
      };
    }

    if (action === "switch_tab") {
      const wantId = String(args?.tabId || "").trim();
      if (!wantId) {
        return { ok: false, error: "switch_tab 需要指定 tabId。" };
      }
      if (!cfg.allowPrivateHosts && !this._ownedTabIds.has(wantId)) {
        return {
          ok: false,
          error: `安全拦截：禁止切换至非 Butler 自建的标签页（tabId=${wantId}）。`,
        };
      }
      const listRaw = await this._cdpHttpJson(`${cfg.cdpUrl}/json/list`, {
        timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
      });
      const tabs = this._filterPageTabs(listRaw);
      const target = tabs.find((t) => t.id === wantId);
      if (!target) {
        return { ok: false, error: `未找到标签页：${wantId}` };
      }
      if (!cfg.allowPrivateHosts && target.url && target.url !== "about:blank") {
        await assertSafeBrowserUrl(target.url, {
          allowPrivateHosts: false,
          dnsLookup: this.dnsLookup,
        });
      }
      await this._cdpHttpJson(`${cfg.cdpUrl}/json/activate/${encodeURIComponent(wantId)}`, {
        timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
      }).catch(() => {});
      this._activeTabId = wantId;
      return {
        ok: true,
        action,
        tabId: target.id,
        title: target.title || "(无标题)",
        url: target.url,
      };
    }

    if (action === "close_tab") {
      const wantId = String(args?.tabId || this._activeTabId || "").trim();
      if (!wantId) {
        return { ok: false, error: "close_tab 需要指定 tabId。" };
      }
      if (!cfg.allowPrivateHosts && !this._ownedTabIds.has(wantId)) {
        return {
          ok: false,
          error: `安全拦截：禁止关闭非 Butler 自建的用户标签页（tabId=${wantId}）。`,
        };
      }
      await this._cdpHttpJson(`${cfg.cdpUrl}/json/close/${encodeURIComponent(wantId)}`, {
        timeoutMs: Math.min(5000, cfg.actionTimeoutMs),
      });
      this._ownedTabIds.delete(wantId);
      this._clearTabRefs(wantId);
      this._lastOpenedByTab.delete(wantId);
      if (this._activeTabId === wantId) {
        this._activeTabId = "";
      }
      return { ok: true, action, tabId: wantId };
    }

    const targetTab = await this._resolveTargetTab(args?.tabId);
    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});

      if (action === "scroll") {
        await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        const dir = String(args?.direction || "down").trim().toLowerCase();
        const expr =
          dir === "top"
            ? "window.scrollTo(0, 0); ({ scrollY: window.scrollY, maxY: document.body.scrollHeight })"
            : dir === "bottom"
              ? "window.scrollTo(0, document.body.scrollHeight); ({ scrollY: window.scrollY, maxY: document.body.scrollHeight })"
              : dir === "up"
                ? "window.scrollBy(0, -Math.max(400, Math.floor(window.innerHeight * 0.85))); ({ scrollY: window.scrollY, maxY: document.body.scrollHeight })"
                : "window.scrollBy(0, Math.max(400, Math.floor(window.innerHeight * 0.85))); ({ scrollY: window.scrollY, maxY: document.body.scrollHeight })";
        const evalRes = await session.send("Runtime.evaluate", {
          expression: expr,
          returnByValue: true,
        });
        return {
          ok: true,
          action,
          direction: dir,
          tabId: targetTab.id,
          scroll: evalRes?.result?.value || {},
        };
      }

      // back / forward / reload 均挂载逐跳 SSRF 拦截器并在完成后复核落地 URL
      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        if (action === "reload") {
          await session.send("Page.reload", {});
        } else {
          const hist = await session.send("Page.getNavigationHistory", {});
          const entries = Array.isArray(hist?.entries) ? hist.entries : [];
          const curIdx = Number(hist?.currentIndex ?? -1);
          const nextIdx = action === "back" ? curIdx - 1 : curIdx + 1;
          if (nextIdx < 0 || nextIdx >= entries.length) {
            return {
              ok: false,
              error: action === "back" ? "已经是历史记录第一页，无法后退。" : "已经是历史记录最新页，无法前进。",
            };
          }
          const nextEntry = entries[nextIdx];
          if (nextEntry?.url) {
            await assertSafeBrowserUrl(nextEntry.url, {
              allowPrivateHosts: cfg.allowPrivateHosts,
              dnsLookup: this.dnsLookup,
            });
          }
          await session.send("Page.navigateToHistoryEntry", { entryId: nextEntry.id });
        }

        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }
        const landing = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        this._clearTabRefs(targetTab.id);
        this._lastOpenedByTab.delete(targetTab.id);
        return {
          ok: true,
          action,
          tabId: targetTab.id,
          url: landing.url,
        };
      } finally {
        guard.cleanup();
      }
    });
  }

  /**
   * browser_screenshot：截取当前页面保存为临时 PNG 文件路径（严禁把 base64 落盘进 SQLite）
   * @param {{ tabId?: string }} [args]
   */
  async takeScreenshot(args = {}) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器只读能力已关闭。" };
    }
    const targetTab = await this._resolveTargetTab(args?.tabId);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const landing = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      const shot = await session.send("Page.captureScreenshot", {
        format: "png",
      });
      const base64Data = String(shot?.data || "").trim();
      if (!base64Data) {
        return { ok: false, error: "页面截图返回为空。" };
      }

      const rawDir =
        typeof this._screenshotDirOpt === "function"
          ? this._screenshotDirOpt()
          : this._screenshotDirOpt;
      const outDir = rawDir
        ? path.resolve(rawDir)
        : path.join(os.tmpdir(), "xiangchu-cdp-screenshots");
      fs.mkdirSync(outDir, { recursive: true });
      const fileName = `cdp_shot_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}.png`;
      const filePath = path.join(outDir, fileName);
      const buf = Buffer.from(base64Data, "base64");
      fs.writeFileSync(filePath, buf, { mode: 0o600 });

      return {
        ok: true,
        tabId: targetTab.id,
        url: landing.url,
        filePath,
        fileName,
        size: buf.length,
      };
    });
  }

  /**
   * browser_read_images 底层只读提取：按文档顺序提取当前页面正文/轮播容器内最多 9 张内容图 URL，
   * 支持 startIndex（1-based，默认 1）与 limit（1..9，兼容 maxImages 别名）分批切片。
   * 仅返回脱敏后的页面 url 字段（去除 query/hash），同时保留完整签名 imageUrls 供内部下载使用。
   * @param {{ startIndex?: number, limit?: number, maxImages?: number, tabId?: string }} [args]
   */
  async extractPageImageUrls(args = {}) {
    const cfg = this.getEffectiveConfig();
    if (!cfg.enabled) {
      return { ok: false, error: "CDP 浏览器只读能力已关闭。" };
    }
    const rawStartIndex =
      args?.startIndex !== undefined && Number.isFinite(Number(args.startIndex))
        ? Math.trunc(Number(args.startIndex))
        : 1;
    const safeStartIndex = Math.max(1, rawStartIndex);
    const requestedLimitRaw =
      args?.limit !== undefined && Number.isFinite(Number(args.limit))
        ? Math.trunc(Number(args.limit))
        : args?.maxImages !== undefined && Number.isFinite(Number(args.maxImages))
          ? Math.trunc(Number(args.maxImages))
          : DEFAULT_MAX_PAGE_IMAGES;
    const safeLimit = Math.max(1, Math.min(HARD_MAX_PAGE_IMAGES, requestedLimitRaw || DEFAULT_MAX_PAGE_IMAGES));
    const targetTab = await this._resolveTargetTab(args?.tabId);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const landing = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      const evalRes = await session.send("Runtime.evaluate", {
        expression: buildReadOnlyPageImagesExpression(HARD_MAX_PAGE_IMAGES),
        returnByValue: true,
      });
      const val = evalRes?.result?.value;
      if (!val || typeof val !== "object") {
        return { ok: false, error: "页面图片提取失败（返回为空）。" };
      }

      const rawList = Array.isArray(val.imageUrls)
        ? val.imageUrls.map((u) => String(u || "").trim()).filter(Boolean)
        : [];
      /** @type {string[]} */
      const deduped = [];
      const seen = new Set();
      let nodeDuplicates = 0;
      for (const u of rawList) {
        if (seen.has(u)) {
          nodeDuplicates += 1;
          continue;
        }
        seen.add(u);
        if (deduped.length < HARD_MAX_PAGE_IMAGES) {
          deduped.push(u);
        }
      }

      const effectiveTotal = deduped.length;
      const totalFound = Math.max(effectiveTotal, Math.trunc(Number(val.totalFound) || 0));
      const cappedOverLimit = Math.max(0, totalFound - effectiveTotal);
      const skippedDuplicate =
        Math.max(0, Math.trunc(Number(val.skippedDuplicate) || 0)) + nodeDuplicates;
      const sliceStart = safeStartIndex - 1;
      const sliced =
        sliceStart < effectiveTotal
          ? deduped.slice(sliceStart, sliceStart + safeLimit)
          : [];

      let sanitizedPageUrl = landing.url;
      try {
        const parsedLanding = new URL(landing.url);
        sanitizedPageUrl = `${parsedLanding.origin}${parsedLanding.pathname}`;
      } catch {
        sanitizedPageUrl = landing.url.split(/[?#]/)[0];
      }

      const riskCheck = detectBrowserRiskControl({
        url: landing.url,
        title: typeof val.title === "string" ? val.title : "",
        text: typeof val.textPreview === "string" ? val.textPreview : "",
      });

      this._lastConnectedAt = Date.now();
      return {
        ok: true,
        tabId: targetTab.id,
        url: sanitizedPageUrl,
        rawUrl: landing.url,
        imageUrls: sliced,
        totalFound,
        effectiveTotal,
        cappedOverLimit,
        skippedDuplicate,
        startIndex: safeStartIndex,
        limit: safeLimit,
        skippedSmallOrMeta: Math.max(0, Math.trunc(Number(val.skippedSmallOrMeta) || 0)),
        ...(riskCheck.riskControlBlocked
          ? {
              riskControlBlocked: true,
              riskControlSignal: riskCheck.riskControlSignal,
              riskControlNotice: riskCheck.riskControlNotice,
            }
          : {}),
      };
    });
  }

  /**
   * 派发可靠 Enter 键序列（rawKeyDown → char → keyUp，携带 windowsVirtualKeyCode: 13 / text: "\r"）
   * @param {CdpWsSession} session
   */
  async _dispatchEnterKey(session) {
    const enter = ALLOWED_PRESS_KEYS.Enter;
    await session.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: enter.key,
      code: enter.code,
      windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
      nativeVirtualKeyCode: enter.nativeVirtualKeyCode,
      text: enter.text,
      unmodifiedText: enter.unmodifiedText,
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "char",
      key: enter.key,
      code: enter.code,
      windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
      nativeVirtualKeyCode: enter.nativeVirtualKeyCode,
      text: enter.text,
      unmodifiedText: enter.unmodifiedText,
    });
    await session.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: enter.key,
      code: enter.code,
      windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
      nativeVirtualKeyCode: enter.nativeVirtualKeyCode,
    });
  }

  /**
   * 构造定位元素并滚动入视口（可选聚焦/清空）的受控脚本
   * @param {{
   *   refEntry?: Record<string, any> | null,
   *   selector?: string,
   *   text?: string,
   *   mode: 'click' | 'type',
   *   clear?: boolean
   * }} opts
   * @returns {string}
   */
  _buildLocateAndPrepareExpression(opts) {
    const payload = JSON.stringify({
      interactiveSelector: INTERACTIVE_ELEMENT_SELECTOR,
      refEntry: opts.refEntry || null,
      selector: opts.selector || "",
      text: opts.text || "",
      mode: opts.mode,
      clear: opts.clear !== false,
    });
    return `(() => {
      const cfg = ${payload};
      const isVisible = (el) => {
        if (!el || el.nodeType !== 1) return false;
        if (el.hidden || el.getAttribute?.("aria-hidden") === "true") return false;
        if (typeof window.getComputedStyle === "function") {
          try {
            const st = window.getComputedStyle(el);
            if (st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0")) {
              return false;
            }
          } catch {}
        }
        return true;
      };
      let target = null;
      if (cfg.refEntry) {
        if (cfg.refEntry.selector) {
          try {
            const bySel = document.querySelector(cfg.refEntry.selector);
            if (bySel && isVisible(bySel)) target = bySel;
          } catch {}
        }
        if (!target && typeof cfg.refEntry.domIndex === "number") {
          try {
            const all = Array.from(document.querySelectorAll(cfg.interactiveSelector));
            const cand = all[cfg.refEntry.domIndex];
            if (cand && isVisible(cand)) {
              const candTag = String(cand.tagName || cand.nodeName || "").toLowerCase();
              if (!cfg.refEntry.tag || candTag === cfg.refEntry.tag) {
                target = cand;
              }
            }
            if (!target) {
              for (const el of all) {
                if (!isVisible(el)) continue;
                const elTag = String(el.tagName || el.nodeName || "").toLowerCase();
                if (cfg.refEntry.tag && elTag !== cfg.refEntry.tag) continue;
                if (cfg.refEntry.href && String(el.href || "").trim() === cfg.refEntry.href) {
                  target = el;
                  break;
                }
                const elText = String(el.innerText || el.textContent || el.getAttribute?.("aria-label") || el.getAttribute?.("placeholder") || "").replace(/\\s+/g, " ").trim();
                if (cfg.refEntry.text && elText && elText.includes(cfg.refEntry.text)) {
                  target = el;
                  break;
                }
              }
            }
          } catch {}
        }
      } else if (cfg.selector) {
        try {
          target = document.querySelector(cfg.selector);
        } catch (err) {
          return { ok: false, error: "无效 CSS 选择器：" + String(err && err.message ? err.message : err) };
        }
      } else if (cfg.text) {
        const needle = cfg.text.trim().toLowerCase();
        try {
          const all = Array.from(document.querySelectorAll(cfg.interactiveSelector));
          for (const el of all) {
            if (!isVisible(el)) continue;
            const label = String(el.innerText || el.textContent || el.getAttribute?.("aria-label") || el.getAttribute?.("placeholder") || el.getAttribute?.("title") || "").replace(/\\s+/g, " ").trim().toLowerCase();
            if (label && label.includes(needle)) {
              target = el;
              break;
            }
          }
        } catch {}
      }

      if (!target) {
        return { ok: false, error: "未在当前页面找到匹配的可见元素。" };
      }

      const tag = String(target.tagName || target.nodeName || "").toLowerCase();
      const inputType = tag === "input"
        ? String(target.type || target.getAttribute?.("type") || "text").trim().toLowerCase()
        : "";
      const isPassword =
        (tag === "input" && inputType === "password") ||
        (typeof target.matches === "function" && (() => { try { return target.matches("input[type='password']"); } catch { return false; } })());

      if (cfg.mode === "type" && isPassword) {
        return { ok: false, isPassword: true, error: "安全拦截：禁止向密码输入框（input[type=\\"password\\"]）自动输入内容。" };
      }

      if (typeof target.scrollIntoView === "function") {
        try {
          target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        } catch {
          try { target.scrollIntoView(); } catch {}
        }
      }

      const rect = typeof target.getBoundingClientRect === "function"
        ? target.getBoundingClientRect()
        : { left: 100, top: 100, width: 40, height: 20 };
      const x = Math.round((Number(rect.left) || 0) + Math.max(2, (Number(rect.width) || 20) / 2));
      const y = Math.round((Number(rect.top) || 0) + Math.max(2, (Number(rect.height) || 20) / 2));

      if (cfg.mode === "type") {
        if (typeof target.focus === "function") {
          try { target.focus(); } catch {}
        }
        if (cfg.clear) {
          try {
            if (tag === "input" || tag === "textarea") {
              const proto = tag === "textarea"
                ? window.HTMLTextAreaElement?.prototype
                : window.HTMLInputElement?.prototype;
              const desc = proto ? Object.getOwnPropertyDescriptor(proto, "value") : null;
              if (desc && typeof desc.set === "function") {
                desc.set.call(target, "");
              } else {
                target.value = "";
              }
              if (typeof Event === "function" && typeof target.dispatchEvent === "function") {
                target.dispatchEvent(new Event("input", { bubbles: true }));
              }
            } else if (target.isContentEditable || target.getAttribute?.("contenteditable") === "true") {
              target.textContent = "";
              if (typeof Event === "function" && typeof target.dispatchEvent === "function") {
                target.dispatchEvent(new Event("input", { bubbles: true }));
              }
            }
          } catch {}
        }
      }

      const label = String(
        target.innerText ||
        target.textContent ||
        target.getAttribute?.("aria-label") ||
        target.getAttribute?.("placeholder") ||
        target.getAttribute?.("title") ||
        ""
      ).replace(/\\s+/g, " ").trim().slice(0, 60);

      return {
        ok: true,
        x,
        y,
        tag,
        isPassword,
        label,
      };
    })()`;
  }

  /**
   * browser_click：受控点击元素（需 allowInteract=true，按 mouseMoved → mousePressed → mouseReleased 派发）
   * @param {{ ref?: string, selector?: string, text?: string, tabId?: string }} args
   */
  async clickElement(args = {}) {
    const cfg = this.getEffectiveConfig();
    const blocked = this._assertInteractAllowed(cfg);
    if (blocked) return blocked;

    const ref = typeof args?.ref === "string" ? args.ref.trim() : "";
    const selector = typeof args?.selector === "string" ? args.selector.trim() : "";
    const text = typeof args?.text === "string" ? args.text.trim() : "";
    if (!ref && !selector && !text) {
      return { ok: false, error: "browser_click 需要提供 ref、selector 或 text 至少一项。" };
    }

    const targetTab = await this._resolveTargetTab(args?.tabId);
    const tabBlocked = this._assertTabInteractable(targetTab, cfg);
    if (tabBlocked) return tabBlocked;

    let refEntry = null;
    let tabRefCache = null;
    if (ref) {
      tabRefCache = this._tabRefs.get(targetTab.id) || null;
      refEntry = tabRefCache?.refs?.get(ref) || null;
      if (!refEntry) {
        return {
          ok: false,
          error: `元素引用 ${ref} 不存在或已失效，请先调用 browser_snapshot 获取最新页面引用。`,
        };
      }
    }

    const startedAt = Date.now();
    await this._throttleInteract(cfg);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const beforeLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      if (ref && tabRefCache?.url && tabRefCache.url !== beforeLanding.url) {
        this._clearTabRefs(targetTab.id);
        return {
          ok: false,
          error: `页面已跳转，旧元素引用 ${ref} 已失效，请重新调用 browser_snapshot。`,
        };
      }

      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        const locateRes = await session.send("Runtime.evaluate", {
          expression: this._buildLocateAndPrepareExpression({
            refEntry,
            selector,
            text,
            mode: "click",
          }),
          returnByValue: true,
        });
        const loc = locateRes?.result?.value;
        if (!loc || !loc.ok) {
          return {
            ok: false,
            error: loc?.error || "定位点击目标失败。",
          };
        }

        const x = Number(loc.x);
        const y = Number(loc.y);
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y,
        });
        await session.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          clickCount: 1,
        });
        await session.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          clickCount: 1,
        });

        await this.sleepFn(Math.min(350, this.snapshotRetryDelayMs));
        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }
        const afterLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        const readiness = await this._waitForContentReady(session);
        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }

        this._clearTabRefs(targetTab.id);
        this._lastConnectedAt = Date.now();
        return {
          ok: true,
          action: "click",
          tabId: targetTab.id,
          url: afterLanding.url,
          title: readiness.title || "(无标题)",
          navigated: afterLanding.url !== beforeLanding.url,
          targetLabel: String(loc.label || ref || selector || text).slice(0, 60),
          waitMs: Math.max(0, Date.now() - startedAt),
        };
      } finally {
        guard.cleanup();
      }
    });
  }

  /**
   * browser_type：受控输入文本（需 allowInteract=true，硬拒 input[type="password"]，使用 Input.insertText）
   * @param {{ ref?: string, selector?: string, text: string, clear?: boolean, submit?: boolean, tabId?: string }} args
   */
  async typeText(args) {
    const cfg = this.getEffectiveConfig();
    const blocked = this._assertInteractAllowed(cfg);
    if (blocked) return blocked;

    const ref = typeof args?.ref === "string" ? args.ref.trim() : "";
    const selector = typeof args?.selector === "string" ? args.selector.trim() : "";
    if (!ref && !selector) {
      return { ok: false, error: "browser_type 需要提供 ref 或 selector。" };
    }
    if (typeof args?.text !== "string") {
      return { ok: false, error: "browser_type 需要提供字符串参数 text。" };
    }
    const inputText = args.text;
    const clear = args.clear !== false;
    const submit = args.submit === true;

    const targetTab = await this._resolveTargetTab(args?.tabId);
    const tabBlocked = this._assertTabInteractable(targetTab, cfg);
    if (tabBlocked) return tabBlocked;

    let refEntry = null;
    let tabRefCache = null;
    if (ref) {
      tabRefCache = this._tabRefs.get(targetTab.id) || null;
      refEntry = tabRefCache?.refs?.get(ref) || null;
      if (!refEntry) {
        return {
          ok: false,
          error: `元素引用 ${ref} 不存在或已失效，请先调用 browser_snapshot 获取最新页面引用。`,
        };
      }
      if (refEntry.isPassword === true) {
        return {
          ok: false,
          error: "安全拦截：禁止向密码输入框（input[type=\"password\"]）自动输入内容，请提示用户到远程桌面手动处理。",
        };
      }
    }

    const startedAt = Date.now();
    await this._throttleInteract(cfg);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const beforeLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      if (ref && tabRefCache?.url && tabRefCache.url !== beforeLanding.url) {
        this._clearTabRefs(targetTab.id);
        return {
          ok: false,
          error: `页面已跳转，旧元素引用 ${ref} 已失效，请重新调用 browser_snapshot。`,
        };
      }

      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        const locateRes = await session.send("Runtime.evaluate", {
          expression: this._buildLocateAndPrepareExpression({
            refEntry,
            selector,
            mode: "type",
            clear,
          }),
          returnByValue: true,
        });
        const loc = locateRes?.result?.value;
        if (!loc || !loc.ok) {
          return {
            ok: false,
            error: loc?.error || "定位输入框失败。",
          };
        }
        if (loc.isPassword === true) {
          return {
            ok: false,
            error: "安全拦截：禁止向密码输入框（input[type=\"password\"]）自动输入内容，请提示用户到远程桌面手动处理。",
          };
        }

        await session.send("Input.insertText", { text: inputText });

        let title = "";
        if (submit) {
          await this._dispatchEnterKey(session);
          await this.sleepFn(Math.min(350, this.snapshotRetryDelayMs));
          if (guard.getBlockedError()) {
            throw guard.getBlockedError();
          }
          const readiness = await this._waitForContentReady(session);
          title = readiness.title || "";
        }

        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }
        const afterLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        if (submit || afterLanding.url !== beforeLanding.url) {
          this._clearTabRefs(targetTab.id);
        }
        this._lastConnectedAt = Date.now();
        return {
          ok: true,
          action: "type",
          tabId: targetTab.id,
          url: afterLanding.url,
          ...(title ? { title } : {}),
          submitted: submit,
          navigated: afterLanding.url !== beforeLanding.url,
          textLength: inputText.length,
          waitMs: Math.max(0, Date.now() - startedAt),
        };
      } finally {
        guard.cleanup();
      }
    });
  }

  /**
   * browser_press：受控按键（需 allowInteract=true，仅允许白名单按键；Enter 派发 rawKeyDown → char → keyUp）
   * @param {{ key: string, tabId?: string }} args
   */
  async pressKey(args) {
    const cfg = this.getEffectiveConfig();
    const blocked = this._assertInteractAllowed(cfg);
    if (blocked) return blocked;

    const rawKey = String(args?.key || "").trim();
    const matchedEntry = Object.values(ALLOWED_PRESS_KEYS).find(
      (k) => k.key.toLowerCase() === rawKey.toLowerCase()
    );
    if (!matchedEntry) {
      return {
        ok: false,
        error: `不支持的按键 "${rawKey || "(空)"}"（仅允许白名单按键：${Object.keys(ALLOWED_PRESS_KEYS).join(" / ")}）。`,
      };
    }

    const targetTab = await this._resolveTargetTab(args?.tabId);
    const tabBlocked = this._assertTabInteractable(targetTab, cfg);
    if (tabBlocked) return tabBlocked;

    const startedAt = Date.now();
    await this._throttleInteract(cfg);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      const beforeLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        if ("isEnter" in matchedEntry && matchedEntry.isEnter) {
          await this._dispatchEnterKey(session);
          await this.sleepFn(Math.min(350, this.snapshotRetryDelayMs));
        } else {
          await session.send("Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            key: matchedEntry.key,
            code: matchedEntry.code,
            windowsVirtualKeyCode: matchedEntry.windowsVirtualKeyCode,
            nativeVirtualKeyCode: matchedEntry.nativeVirtualKeyCode,
          });
          await session.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: matchedEntry.key,
            code: matchedEntry.code,
            windowsVirtualKeyCode: matchedEntry.windowsVirtualKeyCode,
            nativeVirtualKeyCode: matchedEntry.nativeVirtualKeyCode,
          });
        }

        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }
        const afterLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        if (afterLanding.url !== beforeLanding.url) {
          this._clearTabRefs(targetTab.id);
        }
        this._lastConnectedAt = Date.now();
        return {
          ok: true,
          action: "press",
          key: matchedEntry.key,
          tabId: targetTab.id,
          url: afterLanding.url,
          navigated: afterLanding.url !== beforeLanding.url,
          waitMs: Math.max(0, Date.now() - startedAt),
        };
      } finally {
        guard.cleanup();
      }
    });
  }

  /**
   * browser_scroll：受控滚轮滚动（需 allowInteract=true，repeat 钳位 1..maxScrollRepeats，同时传 deltaX=0 与 deltaY）
   * @param {{ direction?: 'down'|'up', deltaY?: number, repeat?: number, waitMs?: number, tabId?: string }} [args]
   */
  async scrollPage(args = {}) {
    const cfg = this.getEffectiveConfig();
    const blocked = this._assertInteractAllowed(cfg);
    if (blocked) return blocked;

    const rawDir = String(args?.direction || "down").trim().toLowerCase();
    const direction = rawDir === "up" ? "up" : "down";
    const rawDelta =
      args?.deltaY !== undefined && Number.isFinite(Number(args.deltaY))
        ? Math.abs(Math.trunc(Number(args.deltaY)))
        : DEFAULT_SCROLL_DELTA_Y;
    const clampedAbsDelta = Math.max(100, Math.min(2400, rawDelta || DEFAULT_SCROLL_DELTA_Y));
    const signedDeltaY = direction === "up" ? -clampedAbsDelta : clampedAbsDelta;

    const requestedRepeat =
      args?.repeat !== undefined && Number.isFinite(Number(args.repeat))
        ? Math.trunc(Number(args.repeat))
        : 1;
    const actualRepeat = Math.max(1, Math.min(cfg.maxScrollRepeats, requestedRepeat || 1));

    const rawWait =
      args?.waitMs !== undefined && Number.isFinite(Number(args.waitMs))
        ? Math.trunc(Number(args.waitMs))
        : DEFAULT_SCROLL_WAIT_MS;
    const baseWaitMs = Math.max(200, Math.min(5000, rawWait));

    const targetTab = await this._resolveTargetTab(args?.tabId);
    const tabBlocked = this._assertTabInteractable(targetTab, cfg);
    if (tabBlocked) return tabBlocked;

    const startedAt = Date.now();
    await this._throttleInteract(cfg);

    return this._withTabSession(targetTab.webSocketDebuggerUrl, async (session) => {
      await session.send("Page.enable", {});
      await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
      const guard = await this._attachHopByHopSsrfGuard(session, cfg.allowPrivateHosts);
      try {
        const readMetricsExpr =
          "({ scrollY: Math.round(Number(window.scrollY || window.pageYOffset || 0)), scrollHeight: Math.round(Number((document.documentElement && document.documentElement.scrollHeight) || (document.body && document.body.scrollHeight) || 0)), innerHeight: Math.round(Number(window.innerHeight || 720)), innerWidth: Math.round(Number(window.innerWidth || 1280)) })";
        const beforeRes = await session.send("Runtime.evaluate", {
          expression: readMetricsExpr,
          returnByValue: true,
        });
        const beforeVal = beforeRes?.result?.value || {};
        const before = {
          scrollY: Number(beforeVal.scrollY || 0),
          scrollHeight: Number(beforeVal.scrollHeight || 0),
          innerHeight: Number(beforeVal.innerHeight || 720),
          innerWidth: Number(beforeVal.innerWidth || 1280),
        };
        const wheelX = Math.max(10, Math.floor(before.innerWidth / 2));
        const wheelY = Math.max(10, Math.floor(before.innerHeight / 2));

        let totalSleepMs = 0;
        for (let i = 0; i < actualRepeat; i += 1) {
          await session.send("Input.dispatchMouseEvent", {
            type: "mouseWheel",
            x: wheelX,
            y: wheelY,
            deltaX: 0,
            deltaY: signedDeltaY,
          });
          const randRaw = typeof this.randomFn === "function" ? Number(this.randomFn()) : Math.random();
          const safeRand = Number.isFinite(randRaw) ? Math.max(0, Math.min(0.999999, randRaw)) : 0;
          const jitterMs = Math.floor(safeRand * 401);
          const stepWaitMs = baseWaitMs + jitterMs;
          await this.sleepFn(stepWaitMs);
          totalSleepMs += stepWaitMs;
        }

        if (guard.getBlockedError()) {
          throw guard.getBlockedError();
        }
        const afterRes = await session.send("Runtime.evaluate", {
          expression: readMetricsExpr,
          returnByValue: true,
        });
        const afterVal = afterRes?.result?.value || {};
        const after = {
          scrollY: Number(afterVal.scrollY || 0),
          scrollHeight: Number(afterVal.scrollHeight || 0),
          innerHeight: Number(afterVal.innerHeight || before.innerHeight || 720),
        };
        const afterLanding = await this._verifyLandingUrl(session, cfg.allowPrivateHosts);
        const scrollDeltaY = after.scrollY - before.scrollY;
        const scrollHeightDelta = after.scrollHeight - before.scrollHeight;
        const reachedBottom =
          direction === "down" &&
          ((after.scrollHeight > 0 && after.scrollY + after.innerHeight >= after.scrollHeight - 20) ||
            (scrollDeltaY === 0 && scrollHeightDelta === 0));

        this._clearTabRefs(targetTab.id);
        this._lastConnectedAt = Date.now();
        return {
          ok: true,
          action: "scroll",
          direction,
          repeat: actualRepeat,
          requestedRepeat,
          deltaY: signedDeltaY,
          tabId: targetTab.id,
          url: afterLanding.url,
          before: { scrollY: before.scrollY, scrollHeight: before.scrollHeight },
          after: { scrollY: after.scrollY, scrollHeight: after.scrollHeight },
          scrollDeltaY,
          scrollHeightDelta,
          reachedBottom,
          waitMs: Math.max(totalSleepMs, Date.now() - startedAt),
        };
      } finally {
        guard.cleanup();
      }
    });
  }
}
