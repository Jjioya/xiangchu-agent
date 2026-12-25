// @ts-check

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 按北京时间（Asia/Shanghai，UTC+8）格式化消息时间戳
 * @param {number | null | undefined} ts
 * @returns {{ dateKey: string, hhmm: string, full: string, iso: string } | null}
 */
export function formatBeijingMessageTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n + BEIJING_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const dateKey = `${yyyy}-${mm}-${dd}`;
  return {
    dateKey,
    hhmm: `${hh}:${mi}`,
    full: `${dateKey} ${hh}:${mi}:${ss}`,
    iso: `${dateKey}T${hh}:${mi}:${ss}+08:00`,
  };
}

/**
 * 渲染「无框信纸风（Editorial Letter-Paper）」WebChat 单屏工作台 HTML（v0.2.2）
 * - A 无框信纸：清透暖白纸底 #FCFBF8、深墨正文 #1E1D1B、鼠尾草绿 #5C7A67、淡绿用户气泡 #EAF2EC、陶土橙 #C86D51，大幅去硬边框与胶囊堆砌
 * - B 抽屉收纳：右侧诊断与工具抽屉默认收起（Ctrl/Cmd + . 快捷键唤出），异常通道点亮顶栏/角标提示
 * - C 局部轻磨砂：仅在底部悬浮输入条、右上角菜单、右侧抽屉与弹窗使用克制半透明 + backdrop-filter（带纯色回退）
 * - 100% 离线零外部 CDN 依赖（纯原生 HTML + CSS + ES Module + 内联 SVG）
 * - 绝不包含任何 Bearer Token 或内部密钥
 *
 * @param {string} agentId
 * @returns {string}
 */
export function renderWebChatHtml(agentId) {
  const safeAgentId = String(agentId || "assistant").replace(/[<>&"']/g, "");
  const displayName = safeAgentId === "assistant" ? "xiangchu-agent" : safeAgentId;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="application-name" content="xiangchu-agent" />
  <title>${displayName}</title>
  <style>
    :root {
      --paper-bg: #FCFBF8;
      --card-bg: #FFFFFF;
      --surface-tint: #F4F2EC;
      --linen-border: #E4DFD6;
      --hairline: rgba(30, 29, 27, 0.085);
      --ink-primary: #1E1D1B;
      --ink-secondary: #4A4640;
      --ink-muted: #6E685F;
      --placeholder-ink: #7A746B;
      --sage: #5C7A67;
      --sage-soft: #EAF2EC;
      --sage-border: rgba(92, 122, 103, 0.22);
      --assistant-bubble-bg: #F4F0E8;
      --terracotta: #C86D51;
      --terracotta-soft: #FAF0EC;
      --crimson: #B04A3E;
      --crimson-soft: #F9ECEA;
      --glass-bg: rgba(255, 255, 255, 0.90);
      --glass-strong: rgba(255, 255, 255, 0.95);
      --glass-border: rgba(224, 219, 210, 0.88);
      --shadow-float: 0 8px 30px rgba(30, 29, 27, 0.06), 0 1px 3px rgba(30, 29, 27, 0.04);
      --shadow-pop: 0 12px 36px rgba(30, 29, 27, 0.10), 0 1px 3px rgba(30, 29, 27, 0.05);
      --radius-sm: 8px;
      --radius-md: 14px;
      --radius-lg: 18px;
      --drawer-width: 340px;
      --content-width: 720px;
      --font-sans: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif;
      --font-serif: Georgia, "Songti SC", "STSong", "Noto Serif CJK SC", serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background: var(--paper-bg);
      color: var(--ink-primary);
      font-family: var(--font-sans);
      -webkit-font-smoothing: antialiased;
    }

    body {
      height: 100dvh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    /* ── 极简顶栏 ──────────────────────────────────────────── */
    header.topbar {
      height: 54px;
      padding: 0 22px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
      background: var(--paper-bg);
      border-bottom: 1px solid var(--hairline);
      z-index: 30;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .brand-name {
      font-family: var(--font-serif);
      font-weight: 600;
      font-size: 16.5px;
      letter-spacing: 0.02em;
      color: var(--ink-primary);
      white-space: nowrap;
    }

    .brand-status {
      font-size: 12.5px;
      color: var(--ink-muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 42vw;
    }
    .brand-status.warn { color: var(--terracotta); }

    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #C4BEB4;
      flex-shrink: 0;
      transition: background 0.25s ease;
    }
    .dot.ok {
      background: var(--sage);
      animation: gentleBreath 3.2s infinite ease-in-out;
    }
    .dot.warn { background: var(--terracotta); }
    .dot.err { background: var(--crimson); }

    @keyframes gentleBreath {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.92); }
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      position: relative;
      flex-shrink: 0;
    }

    button.top-btn {
      border: none;
      background: transparent;
      color: var(--ink-secondary);
      height: 32px;
      padding: 0 11px;
      border-radius: 999px;
      cursor: pointer;
      font-size: 13px;
      font-family: inherit;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      transition: background 0.16s ease, color 0.16s ease;
      white-space: nowrap;
      position: relative;
    }
    button.top-btn:hover:not(:disabled) {
      background: rgba(44, 42, 41, 0.055);
      color: var(--ink-primary);
    }
    button.top-btn:disabled {
      opacity: 0.4;
      cursor: not-allowed;
    }
    button.top-btn.icon-only {
      width: 34px;
      padding: 0;
    }
    button.top-btn.active {
      background: var(--sage-soft);
      color: var(--sage);
    }

    .alert-badge-dot {
      position: absolute;
      top: 5px;
      right: 5px;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--terracotta);
      border: 1.5px solid var(--paper-bg);
      display: none;
    }
    .alert-badge-dot.show { display: block; }

    /* ── 局部轻磨砂弹层（右上角 ··· 菜单 & 底部 ＋ 菜单） ──── */
    .glass-popover {
      position: absolute;
      background: var(--card-bg);
      border: 1px solid var(--glass-border);
      border-radius: var(--radius-md);
      box-shadow: var(--shadow-pop);
      padding: 6px;
      z-index: 60;
      display: none;
      flex-direction: column;
      gap: 2px;
    }
    @supports (backdrop-filter: blur(12px)) {
      .glass-popover {
        background: var(--glass-strong);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
      }
    }
    .glass-popover.show { display: flex; }

    .more-menu-popover {
      top: 40px;
      right: 0;
      width: 248px;
    }

    .menu-item {
      border: none;
      background: transparent;
      width: 100%;
      text-align: left;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      cursor: pointer;
      font-family: inherit;
      display: flex;
      flex-direction: column;
      gap: 2px;
      color: var(--ink-primary);
      transition: background 0.14s ease;
    }
    .menu-item:hover:not(:disabled) {
      background: rgba(44, 42, 41, 0.05);
    }
    .menu-item:disabled { opacity: 0.42; cursor: not-allowed; }
    .menu-item.danger .menu-item-title { color: var(--crimson); }
    .menu-item-title {
      font-size: 13px;
      font-weight: 500;
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .menu-item-desc {
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.4;
    }
    .menu-sep {
      height: 1px;
      background: var(--hairline);
      margin: 4px 6px;
    }

    /* ── 通用按钮 ─────────────────────────────────────────── */
    button.btn-subtle {
      border: 1px solid var(--linen-border);
      background: transparent;
      color: var(--ink-secondary);
      padding: 5px 11px;
      border-radius: 999px;
      cursor: pointer;
      font-size: 12px;
      font-family: inherit;
      transition: background 0.15s ease, color 0.15s ease;
      white-space: nowrap;
    }
    button.btn-subtle:hover:not(:disabled) {
      background: rgba(44, 42, 41, 0.05);
      color: var(--ink-primary);
    }
    button.btn-subtle.danger { color: var(--crimson); border-color: rgba(176, 74, 62, 0.25); }
    button.btn-subtle.danger:hover:not(:disabled) { background: var(--crimson-soft); }

    button.btn-primary {
      background: var(--sage);
      color: #FDFCFA;
      border: none;
      border-radius: 999px;
      padding: 7px 16px;
      font-size: 13px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      transition: opacity 0.15s ease;
      white-space: nowrap;
    }
    button.btn-primary:hover:not(:disabled) { opacity: 0.9; }
    button.btn-primary:disabled { opacity: 0.45; cursor: not-allowed; }

    /* ── 主体：居中舒展信纸区 ──────────────────────────────── */
    .workspace-shell {
      flex: 1;
      min-height: 0;
      display: flex;
      position: relative;
      overflow: hidden;
    }

    .chat-pane {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      position: relative;
      background: var(--paper-bg);
    }

    main#chatList {
      flex: 1;
      overflow-y: auto;
      padding: 28px 24px 128px;
      display: flex;
      flex-direction: column;
      gap: 20px;
    }

    /* 上翻阅读旧消息时的新消息提示浮标 */
    .new-msg-jump-btn {
      position: absolute;
      left: 50%;
      bottom: 84px;
      transform: translateX(-50%);
      display: none;
      align-items: center;
      gap: 5px;
      padding: 6px 14px;
      border-radius: 999px;
      border: 1px solid var(--sage-border);
      background: var(--card-bg);
      color: var(--sage);
      font-size: 12.5px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      box-shadow: var(--shadow-float);
      z-index: 28;
      transition: opacity 0.15s ease, transform 0.15s ease;
    }
    @supports (backdrop-filter: blur(12px)) {
      .new-msg-jump-btn {
        background: var(--glass-strong);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
      }
    }
    .new-msg-jump-btn.show { display: inline-flex; }
    .new-msg-jump-btn:hover { transform: translateX(-50%) translateY(-1px); }

    .msg-row {
      display: flex;
      flex-direction: column;
      max-width: var(--content-width);
      width: 100%;
      margin: 0 auto;
    }
    .msg-row.user { align-items: flex-end; }
    .msg-row.assistant { align-items: flex-start; }
    .msg-row.system-note { align-items: center; }

    /* 极淡常驻消息时间戳（暖白信纸风不抢戏，悬停查看完整 YYYY-MM-DD HH:MM:SS） */
    .msg-time {
      margin-top: 3px;
      padding: 0 4px;
      font-size: 11px;
      line-height: 1.25;
      color: var(--ink-muted);
      opacity: 0.54;
      font-variant-numeric: tabular-nums;
      user-select: none;
      transition: opacity 0.15s ease;
    }
    .msg-row:hover .msg-time {
      opacity: 0.86;
    }

    /* 跨自然日极简细日期分隔线 */
    .msg-date-divider {
      display: flex;
      align-items: center;
      gap: 12px;
      max-width: var(--content-width);
      width: 100%;
      margin: 4px auto;
      color: var(--ink-muted);
      opacity: 0.62;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.02em;
      user-select: none;
    }
    .msg-date-divider::before,
    .msg-date-divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--hairline);
    }

    /* 正文排版：14.25px + 1.62 行高 + 明确段间距 */
    .msg {
      font-size: 14.25px;
      line-height: 1.62;
      word-break: break-word;
      color: var(--ink-primary);
    }

    .msg p {
      margin: 0;
    }
    .msg p + p {
      margin-top: 0.72em;
    }

    /* 助手消息：轻暖白无描边气泡（大圆角、零描边、零厚阴影） */
    .msg.assistant {
      max-width: min(82%, 600px);
      padding: 11px 16px;
      background: var(--assistant-bubble-bg);
      border: none;
      box-shadow: none;
      border-radius: 18px;
      border-bottom-left-radius: 5px;
      line-height: 1.6;
    }
    .msg.assistant p + p {
      margin-top: 0.52em;
    }

    /* 用户消息：柔和极淡鼠尾草绿气泡 */
    .msg.user {
      max-width: min(76%, 560px);
      padding: 10px 15px;
      border-radius: 18px;
      border-bottom-right-radius: 5px;
      background: var(--sage-soft);
      border: 1px solid var(--sage-border);
      color: var(--ink-primary);
    }

    .msg.system-note {
      background: transparent;
      border: none;
      color: var(--ink-muted);
      font-size: 12px;
      padding: 2px 10px;
      text-align: center;
    }

    .msg.sticker-bubble {
      background: transparent;
      border: none;
      padding: 2px 0;
      max-width: 180px;
    }

    .msg-sticker-img {
      display: block;
      max-width: 132px;
      max-height: 132px;
      border-radius: 10px;
      object-fit: contain;
    }

    .msg-image-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
    }

    .msg-image-thumb {
      display: block;
      max-width: 210px;
      max-height: 190px;
      border-radius: 10px;
      object-fit: contain;
      background: var(--card-bg);
    }

    .msg-generated-img {
      display: block;
      max-width: 280px;
      max-height: 320px;
      margin-top: 6px;
      border-radius: 12px;
      border: 1px solid var(--linen-border);
      object-fit: contain;
      background: var(--card-bg);
      cursor: zoom-in;
      transition: transform 0.16s ease, box-shadow 0.16s ease;
    }
    .msg-generated-img:first-child {
      margin-top: 0;
    }
    .msg-generated-img:hover {
      box-shadow: var(--shadow-float);
    }

    .img-lightbox-overlay {
      position: fixed;
      inset: 0;
      z-index: 95;
      background: rgba(30, 28, 26, 0.72);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
      cursor: zoom-out;
    }
    .img-lightbox-overlay.show {
      display: flex;
    }
    .img-lightbox-overlay img {
      max-width: 92vw;
      max-height: 90vh;
      border-radius: 12px;
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35);
      background: var(--card-bg);
      cursor: default;
    }

    .ig-toggle-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12.5px;
      color: var(--ink-primary);
    }
    .ig-toggle-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
      color: var(--ink-primary);
      cursor: pointer;
      user-select: none;
    }
    .ig-toggle-label input[type="checkbox"] {
      accent-color: var(--sage);
      width: 14px;
      height: 14px;
      cursor: pointer;
    }
    .ig-ledger-details {
      margin-top: 6px;
      padding: 7px 10px;
      border: 1px solid var(--linen-border);
      border-radius: 10px;
      background: var(--card-bg, #fff);
    }
    .ig-ledger-details summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11.5px;
      color: var(--ink-muted);
      user-select: none;
      border: none;
      outline: none;
      border-radius: 6px;
      padding: 2px 3px;
      -webkit-appearance: none;
      appearance: none;
    }
    .ig-ledger-details summary::before {
      content: "▸";
      font-size: 10px;
      line-height: 1;
      transition: transform 0.16s ease;
    }
    .ig-ledger-details[open] summary::before {
      transform: rotate(90deg);
    }
    .ig-ledger-details summary::-webkit-details-marker { display: none; }
    .ig-ledger-details summary:hover { color: var(--ink-secondary); }
    .ig-ledger-details summary:focus { outline: none; }
    .ig-ledger-details summary:focus-visible {
      outline: 2px solid rgba(114, 134, 108, 0.35);
      outline-offset: 2px;
    }
    .ig-field-label {
      font-size: 11.5px;
      color: var(--ink-muted);
      margin-bottom: 2px;
      display: block;
    }

    .msg-file-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 6px;
    }

    .msg-file-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(253, 252, 250, 0.72);
      font-size: 12px;
      color: var(--ink-secondary);
    }

    /* 历史附件占位美化（替代裸露方括号） */
    .attachment-hint-row {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12.5px;
      color: var(--ink-muted);
      padding: 2px 0;
      line-height: 1.5;
    }
    .attachment-hint-row + p,
    p + .attachment-hint-row,
    .attachment-hint-row + .attachment-hint-row {
      margin-top: 0.45em;
    }
    .attachment-hint-row svg {
      flex-shrink: 0;
      opacity: 0.75;
    }

    /* ── 语音波形播放器 ───────────────────────────────────── */
    .voice-bubble {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 216px;
      padding: 8px 12px;
      border-radius: 14px;
      background: rgba(253, 252, 250, 0.72);
    }
    .msg.user .voice-bubble {
      padding: 0;
      background: transparent;
    }

    .voice-row {
      display: flex;
      align-items: center;
      gap: 9px;
    }

    .voice-play-btn {
      width: 28px;
      height: 28px;
      border-radius: 50%;
      border: none;
      background: var(--sage);
      color: #FDFCFA;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 11px;
      flex-shrink: 0;
      padding: 0;
    }
    .voice-play-btn:hover { opacity: 0.9; }

    .voice-wave {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      height: 20px;
      flex: 1;
      min-width: 96px;
    }

    .voice-wave span {
      display: block;
      width: 2.5px;
      border-radius: 2px;
      background: var(--sage);
      opacity: 0.45;
      transition: opacity 0.2s ease, transform 0.2s ease;
    }
    .voice-wave.playing span {
      opacity: 0.92;
      animation: waveBounce 0.9s infinite ease-in-out;
    }
    .voice-wave.playing span:nth-child(odd) { animation-delay: 0.15s; }
    .voice-wave.playing span:nth-child(3n) { animation-delay: 0.3s; }

    @keyframes waveBounce {
      0%, 100% { transform: scaleY(0.7); }
      50% { transform: scaleY(1.25); }
    }

    .voice-duration-badge {
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
      color: var(--ink-muted);
      white-space: nowrap;
    }

    .voice-caption {
      font-size: 13.5px;
      color: var(--ink-secondary);
      line-height: 1.55;
    }

    .voice-tone-badge {
      display: inline-block;
      font-size: 11px;
      color: var(--ink-muted);
      margin-top: 1px;
    }

    .file-card {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      margin-top: 8px;
      padding: 8px 12px;
      border-radius: var(--radius-sm);
      background: var(--surface-tint);
      color: var(--ink-primary);
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.15s ease;
    }
    .file-card:hover { background: var(--sage-soft); }
    .file-card-meta { font-size: 11px; color: var(--ink-muted); }

    /* ── 低调的「本轮回执」折叠条（无硬边框，置于助手气泡下方外侧） ── */
    .turn-receipt {
      margin-top: 6px;
      padding-left: 4px;
      max-width: min(82%, 600px);
      font-size: 11.5px;
      color: var(--ink-muted);
      border: none;
      background: transparent;
    }

    .turn-receipt summary {
      list-style: none;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 2px;
      border: none;
      outline: none;
      background: transparent;
      box-shadow: none;
      color: var(--ink-muted);
      user-select: none;
      opacity: 0.84;
      transition: opacity 0.15s ease, color 0.15s ease;
      -webkit-appearance: none;
      appearance: none;
    }
    .turn-receipt summary::before {
      content: "▸";
      font-size: 10px;
      line-height: 1;
      transition: transform 0.16s ease;
    }
    .turn-receipt[open] summary::before {
      transform: rotate(90deg);
    }
    .turn-receipt summary::-webkit-details-marker { display: none; }
    .turn-receipt summary:hover { opacity: 1; color: var(--ink-secondary); }
    .turn-receipt summary:focus,
    .turn-receipt summary:focus-visible { outline: none; border: none; }
    .turn-receipt[open] summary { opacity: 1; color: var(--ink-secondary); }

    .receipt-body {
      margin-top: 6px;
      padding: 10px 0 4px;
      border-top: 1px solid var(--hairline);
      background: transparent;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 8px 16px;
      color: var(--ink-secondary);
      line-height: 1.5;
    }
    .receipt-kv-label {
      font-size: 11px;
      color: var(--ink-muted);
      display: block;
    }
    .receipt-kv-val {
      font-size: 12px;
      color: var(--ink-primary);
      font-variant-numeric: tabular-nums;
    }

    /* ── 底部悬浮一体输入条（C 局部轻磨砂） ───────────────── */
    .composer-float-wrap {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      padding: 10px 20px 18px;
      background: linear-gradient(to top, var(--paper-bg) 56%, rgba(252, 251, 248, 0));
      pointer-events: none;
      z-index: 25;
    }

    .dock-inner {
      max-width: var(--content-width);
      margin: 0 auto;
      pointer-events: auto;
      position: relative;
    }

    .recording-bar {
      margin-bottom: 10px;
      padding: 8px 14px;
      border-radius: 999px;
      background: var(--crimson-soft);
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      font-size: 12.5px;
    }
    .recording-bar.show { display: flex; }

    .rec-status {
      display: flex;
      align-items: center;
      gap: 8px;
      color: var(--crimson);
      font-weight: 500;
    }
    .rec-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--crimson);
      animation: recPulse 1s infinite ease-in-out;
    }
    @keyframes recPulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.35; transform: scale(0.82); }
    }
    .rec-actions { display: flex; align-items: center; gap: 8px; }

    /* 表情包浮层 */
    .sticker-panel {
      margin-bottom: 10px;
      padding: 12px 14px;
      border: 1px solid var(--glass-border);
      border-radius: var(--radius-md);
      background: var(--card-bg);
      box-shadow: var(--shadow-pop);
      display: none;
    }
    @supports (backdrop-filter: blur(12px)) {
      .sticker-panel {
        background: var(--glass-strong);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
      }
    }
    .sticker-panel.show { display: block; }

    .sticker-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
      font-size: 12.5px;
      font-weight: 500;
      color: var(--ink-secondary);
    }

    .sticker-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(74px, 1fr));
      gap: 6px;
      max-height: 192px;
      overflow-y: auto;
      margin-bottom: 10px;
    }

    .sticker-empty {
      grid-column: 1 / -1;
      text-align: center;
      color: var(--ink-muted);
      font-size: 12px;
      padding: 16px 8px;
    }

    .sticker-item {
      border: none;
      border-radius: var(--radius-sm);
      background: rgba(44, 42, 41, 0.03);
      padding: 6px;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
      transition: background 0.14s ease;
    }
    .sticker-item:hover { background: var(--sage-soft); }
    .sticker-item img { width: 50px; height: 50px; object-fit: contain; display: block; }
    .sticker-item-name {
      font-size: 11px;
      color: var(--ink-secondary);
      max-width: 100%;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .sticker-upload-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      border-top: 1px solid var(--hairline);
      padding-top: 10px;
      font-size: 12px;
    }
    .sticker-upload-row input[type="text"] {
      border: 1px solid var(--linen-border);
      border-radius: var(--radius-sm);
      padding: 5px 9px;
      font-size: 12px;
      outline: none;
      background: var(--paper-bg);
      color: var(--ink-primary);
      min-width: 108px;
      flex: 1;
    }
    .sticker-upload-row input[type="text"]:focus { border-color: var(--sage); }

    /* 多附件暂存条 */
    .attachment-preview {
      margin-bottom: 10px;
      padding: 10px 14px;
      border: 1px solid var(--glass-border);
      border-radius: var(--radius-md);
      background: var(--card-bg);
      box-shadow: var(--shadow-float);
      display: none;
      flex-direction: column;
      gap: 8px;
    }
    @supports (backdrop-filter: blur(12px)) {
      .attachment-preview {
        background: var(--glass-bg);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
      }
    }
    .attachment-preview.show { display: flex; }

    .attachment-preview-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--ink-muted);
    }

    .attachment-tray {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .staged-chip {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 5px 8px;
      border-radius: var(--radius-sm);
      background: var(--surface-tint);
      max-width: 220px;
    }
    .staged-chip img {
      width: 34px;
      height: 34px;
      border-radius: 6px;
      object-fit: cover;
      flex-shrink: 0;
    }
    .staged-ext-badge {
      width: 34px;
      height: 34px;
      border-radius: 6px;
      background: var(--sage-soft);
      color: var(--sage);
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      font-weight: 600;
      text-transform: uppercase;
      flex-shrink: 0;
    }
    .staged-chip-info { min-width: 0; flex: 1; }
    .staged-chip-name {
      font-size: 12px;
      color: var(--ink-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .staged-chip-meta { font-size: 11px; color: var(--ink-muted); }
    .staged-remove-btn {
      border: none;
      background: transparent;
      color: var(--ink-muted);
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 2px 4px;
    }
    .staged-remove-btn:hover { color: var(--crimson); }

    .attachment-sticker-toggle {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--ink-primary);
      cursor: pointer;
      user-select: none;
    }

    /* ＋ 收纳菜单 */
    .plus-menu-popover {
      bottom: 58px;
      left: 6px;
      width: 156px;
    }

    /* 悬浮一体胶囊输入条 */
    .composer-pill {
      display: flex;
      align-items: flex-end;
      gap: 6px;
      padding: 6px 8px 6px 8px;
      border-radius: 26px;
      background: var(--card-bg);
      border: 1px solid var(--glass-border);
      box-shadow: var(--shadow-float);
      transition: border-color 0.18s ease, box-shadow 0.18s ease;
    }
    @supports (backdrop-filter: blur(14px)) {
      .composer-pill {
        background: var(--glass-bg);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
      }
    }
    .composer-pill:focus-within {
      border-color: rgba(92, 122, 103, 0.45);
      box-shadow: 0 10px 32px rgba(44, 42, 41, 0.08), 0 0 0 3px rgba(92, 122, 103, 0.09);
    }

    button.pill-icon-btn {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      border: none;
      background: transparent;
      color: var(--ink-secondary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: background 0.15s ease, color 0.15s ease;
      padding: 0;
    }
    button.pill-icon-btn:hover:not(:disabled) {
      background: rgba(44, 42, 41, 0.06);
      color: var(--ink-primary);
    }
    button.pill-icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    button.pill-icon-btn.recording {
      background: var(--crimson-soft);
      color: var(--crimson);
      animation: recPulse 1s infinite ease-in-out;
    }

    textarea#inputBox {
      flex: 1;
      resize: none;
      border: none;
      background: transparent;
      padding: 7px 6px;
      font: inherit;
      font-size: 14.25px;
      line-height: 1.5;
      min-height: 36px;
      max-height: 108px;
      outline: none;
      color: var(--ink-primary);
      overflow-y: auto;
    }
    textarea#inputBox::placeholder {
      color: var(--placeholder-ink);
      opacity: 1;
    }

    button#sendBtn {
      width: 36px;
      height: 36px;
      border-radius: 50%;
      border: none;
      background: var(--sage);
      color: #FDFCFA;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      padding: 0;
      transition: opacity 0.15s ease, transform 0.12s ease;
    }
    button#sendBtn:hover:not(:disabled) { opacity: 0.9; }
    button#sendBtn:active:not(:disabled) { transform: scale(0.95); }
    button#sendBtn:disabled { opacity: 0.42; cursor: not-allowed; }

    body.drag-over::after {
      content: "松开即可将图片、文档或电子书加入本条消息";
      position: fixed;
      inset: 16px;
      border: 1.5px dashed var(--sage);
      border-radius: var(--radius-lg);
      background: rgba(252, 251, 248, 0.94);
      color: var(--sage);
      font-size: 15px;
      font-weight: 500;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: none;
      z-index: 999;
    }

    /* ── 右侧默认收起的轻量抽屉（Linear 式无框分隔线清单） ──── */
    .console-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(44, 42, 41, 0.14);
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
      z-index: 44;
    }
    .console-backdrop.show {
      opacity: 1;
      pointer-events: auto;
    }

    .wake-priority-tag {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 6px;
      font-size: 11px;
      line-height: 1.4;
      font-weight: 500;
      color: var(--ink-secondary);
      background: var(--surface-tint);
      border: 1px solid var(--linen-border);
      border-radius: 999px;
      vertical-align: middle;
    }

    aside.console-pane {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(var(--drawer-width), 92vw);
      background: var(--paper-bg);
      border-left: 1px solid var(--linen-border);
      box-shadow: -6px 0 24px rgba(30, 29, 27, 0.06);
      overflow-y: auto;
      padding: 0 16px 20px;
      display: flex;
      flex-direction: column;
      gap: 0;
      z-index: 45;
      transform: translateX(0);
      transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
    }
    @supports (backdrop-filter: blur(16px)) {
      aside.console-pane {
        background: rgba(252, 251, 248, 0.96);
        backdrop-filter: blur(16px);
        -webkit-backdrop-filter: blur(16px);
      }
    }
    aside.console-pane.collapsed {
      transform: translateX(104%);
      pointer-events: none;
      box-shadow: none;
    }

    /* 抽屉顶部吸顶区（标题栏 + 柔和暖亚麻底二段切换条） */
    .drawer-sticky-header {
      position: sticky;
      top: 0;
      z-index: 6;
      background: var(--paper-bg);
      padding: 13px 0 10px;
      margin: 0 -16px 10px;
      padding-left: 16px;
      padding-right: 16px;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .drawer-top-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .drawer-top-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--ink-primary);
      letter-spacing: 0.01em;
    }
    .drawer-top-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .drawer-segmented {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 3px;
      padding: 3px;
      border-radius: 10px;
      background: var(--surface-tint);
      border: 1px solid var(--linen-border);
    }
    .drawer-seg-btn {
      border: none;
      background: transparent;
      color: var(--ink-muted);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      height: 28px;
      border-radius: 7px;
      cursor: pointer;
      transition: background 0.16s ease, color 0.16s ease;
    }
    .drawer-seg-btn:hover:not(.active) {
      color: var(--ink-primary);
    }
    .drawer-seg-btn.active {
      background: var(--card-bg);
      color: var(--sage);
      font-weight: 600;
      box-shadow: 0 1px 2px rgba(30, 29, 27, 0.06);
    }

    .drawer-tab-panel {
      display: none;
      flex-direction: column;
      gap: 10px;
    }
    .drawer-tab-panel.active {
      display: flex;
    }

    .drawer-card {
      background: var(--card-bg);
      border: 1px solid var(--linen-border);
      border-radius: 12px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .drawer-card-divider {
      height: 1px;
      background: var(--hairline);
      margin: 2px 0;
    }
    .drawer-section {
      padding: 10px 0;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .drawer-section:last-child { border-bottom: none; }

    .presence-inline-stats {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px 8px;
      font-size: 11.5px;
      color: var(--ink-secondary);
      line-height: 1.45;
      padding-top: 2px;
    }
    .presence-inline-stats .stat-sep {
      color: var(--linen-border);
    }
    .presence-inline-stats .stat-val {
      color: var(--ink-primary);
      font-weight: 500;
      font-variant-numeric: tabular-nums;
    }
    .presence-lorebook-inline {
      display: inline-flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 4px;
      color: var(--ink-muted);
    }
    .presence-lorebook-inline .lorebook-mount-item {
      display: inline;
      font-size: 11.5px;
    }

    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .section-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--ink-muted);
      letter-spacing: 0.03em;
      display: flex;
      align-items: center;
      gap: 7px;
    }
    .section-note {
      font-size: 11.5px;
      color: var(--ink-muted);
    }

    .breath-lamp {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #C4BEB4;
      flex-shrink: 0;
    }
    .breath-lamp.running {
      background: var(--sage);
      animation: gentleBreath 2.6s infinite ease-in-out;
    }
    .breath-lamp.quiet_cooldown { background: #9E9384; }
    .breath-lamp.error { background: var(--crimson); }

    .kv-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
    }
    .kv-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 12px;
    }
    .kv-label { color: var(--ink-muted); flex-shrink: 0; }
    .kv-val {
      color: var(--ink-primary);
      text-align: right;
      font-variant-numeric: tabular-nums;
      word-break: break-word;
    }
    .kv-val.sage { color: var(--sage); font-weight: 500; }
    .kv-val.warn { color: var(--terracotta); font-weight: 500; }
    .kv-val.err { color: var(--crimson); font-weight: 500; }

    .wake-reason-line {
      font-size: 12px;
      color: #7D7366;
      line-height: 1.45;
      padding-top: 2px;
    }
    .wake-reason-line.alert {
      color: var(--terracotta);
    }

    .wake-watchdog-alert {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      margin-top: 6px;
      padding: 7px 10px;
      border-radius: 8px;
      background: rgba(200, 109, 81, 0.11);
      border: 1px solid rgba(200, 109, 81, 0.34);
      color: var(--terracotta);
      font-size: 12px;
      line-height: 1.45;
    }
    .wake-watchdog-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--terracotta);
      flex: 0 0 auto;
      margin-top: 5px;
    }

    .lorebook-mount-val {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 3px;
      max-width: 72%;
      text-align: right;
      font-size: 12px;
      line-height: 1.4;
      color: var(--ink-muted);
    }
    .lorebook-mount-item {
      color: var(--ink);
      font-weight: 500;
    }
    .lorebook-mount-reason {
      color: var(--sage);
      font-weight: 400;
    }

    .section-title-wrap {
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .info-icon-btn {
      width: 16px;
      height: 16px;
      border-radius: 50%;
      border: 1px solid rgba(44, 42, 41, 0.16);
      background: transparent;
      color: var(--ink-muted);
      font-size: 10.5px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
    }
    .info-icon-btn:hover {
      background: rgba(44, 42, 41, 0.06);
      color: var(--ink-primary);
      border-color: rgba(44, 42, 41, 0.28);
    }
    .presence-readonly-tip {
      display: none;
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.45;
    }
    .presence-readonly-tip.show {
      display: block;
    }

    .thin-bar-track {
      width: 100%;
      height: 4px;
      border-radius: 999px;
      background: rgba(44, 42, 41, 0.07);
      overflow: hidden;
    }
    .thin-bar-fill {
      height: 100%;
      border-radius: 999px;
      background: var(--sage);
      transition: width 0.25s ease;
    }

    .presence-text {
      font-size: 13.5px;
      line-height: 1.55;
      color: var(--ink-primary);
    }
    .presence-meta {
      font-size: 11.5px;
      color: var(--ink-muted);
    }

    /* 5 盏灯紧凑自适应多列（3+2）圆点徽章 */
    .channel-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
    }
    .channel-cell {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      padding: 5px 7px;
      cursor: pointer;
      border-radius: 8px;
      background: var(--surface-tint);
      border: 1px solid transparent;
      transition: background 0.14s ease, border-color 0.14s ease;
      min-width: 0;
    }
    .channel-cell:hover {
      background: #ECE8DF;
      border-color: var(--linen-border);
    }
    .channel-cell.state-degraded {
      background: var(--terracotta-soft);
      border-color: rgba(200, 109, 81, 0.28);
    }
    .channel-cell.state-offline {
      background: var(--crimson-soft);
      border-color: rgba(176, 74, 62, 0.28);
    }
    .channel-cell-left {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.5px;
      color: var(--ink-primary);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .channel-cell-state {
      font-size: 10.5px;
      color: var(--ink-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .channel-cell-state.online { color: var(--sage); }
    .channel-cell-state.degraded { color: var(--terracotta); font-weight: 500; }
    .channel-cell-state.offline { color: var(--crimson); font-weight: 500; }

    .channel-detail-note {
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.45;
      display: none;
      padding-top: 2px;
    }
    .channel-detail-note.show { display: block; }

    /* 「能力」页等高轻卡片摘要行 + 抽屉内二级子页 */
    .tool-row-list,
    .cap-list {
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .tool-row,
    .cap-card {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      width: 100%;
      min-height: 54px;
      padding: 10px 12px;
      border: 1px solid var(--linen-border);
      border-radius: 11px;
      background: var(--card-bg);
      color: var(--ink-primary);
      font-family: inherit;
      font-size: 13px;
      text-align: left;
      text-decoration: none;
      cursor: pointer;
      transition: background 0.14s ease, border-color 0.14s ease;
    }
    .tool-row:hover:not(.disabled),
    .cap-card:hover:not(.disabled) {
      background: var(--surface-tint);
      border-color: var(--sage-border);
    }
    .tool-row.disabled,
    .cap-card.disabled {
      color: var(--ink-muted);
      cursor: default;
      pointer-events: none;
      opacity: 0.72;
    }
    .tool-row-left {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }
    .tool-row-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--ink-primary);
      line-height: 1.3;
    }
    .tool-row-sub {
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.35;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 100%;
    }
    .tool-row-chevron { color: var(--ink-muted); font-size: 16px; flex-shrink: 0; }

    .drawer-subpage {
      display: none;
      flex-direction: column;
      gap: 10px;
    }
    .drawer-subpage.active {
      display: flex;
    }
    .drawer-subpage-bar {
      position: sticky;
      top: 84px;
      z-index: 4;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 10px;
      background: var(--surface-tint);
      border: 1px solid var(--linen-border);
    }
    .drawer-back-btn {
      border: none;
      background: transparent;
      color: var(--sage);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      padding: 2px 4px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .drawer-back-btn:hover { opacity: 0.82; }
    .wsio-group-title {
      font-size: 11.5px;
      font-weight: 600;
      color: var(--ink-muted);
      margin-bottom: 4px;
    }
    .wsio-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .wsio-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 6px 8px;
      border-radius: 8px;
      background: var(--surface-tint);
      font-size: 11.5px;
      color: var(--ink-primary);
    }
    .wsio-item-main {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      flex: 1;
    }
    .wsio-item-name {
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .wsio-item-meta {
      font-size: 10.5px;
      color: var(--ink-muted);
      font-variant-numeric: tabular-nums;
    }

    /* 管线诊断 */
    .diag-empty-hint {
      font-size: 12px;
      color: var(--ink-muted);
      line-height: 1.55;
    }
    .diag-data-wrap {
      display: none;
      flex-direction: column;
      gap: 9px;
    }
    .diag-data-wrap.show { display: flex; }

    .diag-stacked-bar {
      display: flex;
      height: 5px;
      border-radius: 999px;
      overflow: hidden;
      background: rgba(44, 42, 41, 0.07);
      gap: 1px;
    }
    .diag-seg-persona { background: #5C7A67; }
    .diag-seg-memory { background: #6D97A1; }
    .diag-seg-ext { background: #A39A8B; }
    .diag-seg-history { background: #CFC8BC; }

    .diag-legend {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px 10px;
      font-size: 11.5px;
      color: var(--ink-secondary);
      font-variant-numeric: tabular-nums;
    }
    .legend-dot {
      display: inline-block;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      margin-right: 5px;
    }

    /* ── 书库抽屉 ─────────────────────────────────────────── */
    .drawer-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(44, 42, 41, 0.22);
      display: none;
      align-items: center;
      justify-content: flex-end;
      z-index: 70;
    }
    .drawer-backdrop.show { display: flex; }

    .drawer-panel {
      width: min(400px, 94vw);
      height: 100%;
      background: var(--card-bg);
      border-left: 1px solid var(--glass-border);
      display: flex;
      flex-direction: column;
      padding: 20px;
      gap: 14px;
    }
    @supports (backdrop-filter: blur(16px)) {
      .drawer-panel {
        background: var(--glass-strong);
        backdrop-filter: blur(18px);
        -webkit-backdrop-filter: blur(18px);
      }
    }

    .drawer-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--hairline);
      padding-bottom: 12px;
    }
    .drawer-title {
      font-family: var(--font-serif);
      font-size: 16px;
      font-weight: 600;
    }

    .book-list {
      flex: 1;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .book-item {
      padding: 12px 4px;
      border-bottom: 1px solid var(--hairline);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .book-item-title { font-size: 13.5px; font-weight: 600; color: var(--ink-primary); }
    .book-item-meta {
      font-size: 12px;
      color: var(--ink-muted);
      display: flex;
      justify-content: space-between;
      gap: 8px;
    }

    .book-upload-box {
      border-top: 1px solid var(--hairline);
      padding-top: 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      font-size: 12px;
      color: var(--ink-muted);
    }

    /* ── 信纸风鉴权登录门禁 / 令牌管理弹窗 ─────────────────── */
    .auth-overlay {
      position: fixed;
      inset: 0;
      background: rgba(252, 251, 248, 0.78);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
      z-index: 80;
    }
    @supports (backdrop-filter: blur(10px)) {
      .auth-overlay {
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
      }
    }
    .auth-overlay.show { display: flex; }

    .auth-modal-card {
      width: min(410px, 100%);
      background: var(--card-bg);
      border: 1px solid var(--glass-border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-pop);
      padding: 26px 26px 24px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .auth-modal-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .auth-modal-title {
      font-family: var(--font-serif);
      font-size: 18px;
      font-weight: 600;
      color: var(--ink-primary);
      display: flex;
      align-items: center;
      gap: 9px;
    }
    .auth-modal-sub {
      font-size: 13px;
      color: var(--ink-secondary);
      line-height: 1.6;
      margin: 0;
    }
    .auth-current-info {
      font-size: 12px;
      color: var(--sage);
      background: var(--sage-soft);
      padding: 8px 11px;
      border-radius: var(--radius-sm);
      display: none;
    }
    .auth-current-info.show { display: block; }
    .auth-input {
      width: 100%;
      padding: 10px 13px;
      border: 1px solid var(--linen-border);
      border-radius: 10px;
      background: var(--paper-bg);
      color: var(--ink-primary);
      font-family: var(--font-mono);
      font-size: 12.5px;
      outline: none;
    }
    .auth-input:focus {
      border-color: var(--sage);
      background: var(--card-bg);
    }
    .auth-error {
      font-size: 12px;
      color: var(--crimson);
      display: none;
    }
    .auth-error.show { display: block; }
    .auth-modal-actions {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-top: 2px;
    }
    .auth-modal-tip {
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.5;
    }

    /* ── 四层递进防误触清空弹窗 + 删后坦白卡（v0.2.3） ──────── */
    .clear-overlay {
      position: fixed;
      inset: 0;
      background: rgba(252, 251, 248, 0.80);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 18px;
      z-index: 85;
      transition: background 0.22s ease;
    }
    @supports (backdrop-filter: blur(10px)) {
      .clear-overlay {
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
      }
    }
    .clear-overlay.show { display: flex; }
    .clear-overlay.clear-stage-2 { background: rgba(74, 52, 22, 0.34); }
    .clear-overlay.clear-stage-3 { background: rgba(24, 16, 16, 0.72); }
    .clear-overlay.clear-stage-4 { background: rgba(8, 7, 7, 0.86); }

    .clear-modal-card {
      width: min(440px, 100%);
      max-width: 100%;
      background: var(--card-bg);
      border: 1px solid var(--glass-border);
      border-radius: var(--radius-lg);
      box-shadow: var(--shadow-pop);
      padding: 24px 24px 22px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      position: relative;
      overflow: hidden;
      transition: background 0.2s ease, border-color 0.2s ease, color 0.2s ease, box-shadow 0.2s ease;
    }

    .clear-stage-badge {
      display: inline-flex;
      align-items: center;
      align-self: flex-start;
      gap: 6px;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      background: var(--surface-tint);
      color: var(--ink-secondary);
    }

    .clear-stage-title {
      font-family: var(--font-serif);
      font-size: 18px;
      font-weight: 600;
      line-height: 1.4;
      color: var(--ink-primary);
      margin: 0;
    }

    .clear-stage-desc {
      font-size: 13.5px;
      line-height: 1.65;
      color: var(--ink-secondary);
      margin: 0;
    }

    /* 第 1 层：温润亮暖白 + 退路留念区 */
    .clear-modal-card.clear-stage-1 {
      background: var(--card-bg);
      border-color: var(--linen-border);
    }

    /* 第 2 层：暖琥珀警告升级 */
    .clear-modal-card.clear-stage-2 {
      background: #FEF7E8;
      border: 1.5px solid #D99B4E;
      box-shadow: 0 14px 38px rgba(138, 86, 20, 0.16);
    }
    .clear-modal-card.clear-stage-2 .clear-stage-badge {
      background: rgba(217, 155, 78, 0.20);
      color: #8A4F10;
    }
    .clear-modal-card.clear-stage-2 .clear-stage-title {
      color: #5C3308;
    }
    .clear-modal-card.clear-stage-2 .clear-stage-desc {
      color: #6E4315;
    }

    /* 第 3 层：深炭灰暗红警报 + 轻微扫描线与抖动（受 prefers-reduced-motion 约束） */
    .clear-modal-card.clear-stage-3 {
      background: #1E1B1B;
      border: 1.5px solid #B83D35;
      color: #F4ECEA;
      box-shadow: 0 18px 46px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(184, 61, 53, 0.32);
      animation: clearStageShake 0.36s ease-in-out 1;
    }
    .clear-modal-card.clear-stage-3::before {
      content: "";
      position: absolute;
      inset: 0;
      background: repeating-linear-gradient(
        0deg,
        rgba(255, 255, 255, 0.025) 0px,
        rgba(255, 255, 255, 0.025) 1px,
        transparent 1px,
        transparent 4px
      );
      pointer-events: none;
    }
    .clear-modal-card.clear-stage-3 .clear-stage-badge {
      background: rgba(184, 61, 53, 0.24);
      color: #F4A59E;
    }
    .clear-modal-card.clear-stage-3 .clear-stage-title {
      color: #FFF4F2;
    }
    .clear-modal-card.clear-stage-3 .clear-stage-desc {
      color: #D8C7C4;
    }

    @keyframes clearStageShake {
      0%, 100% { transform: translateX(0); }
      20% { transform: translateX(-4px); }
      45% { transform: translateX(4px); }
      70% { transform: translateX(-2px); }
      88% { transform: translateX(2px); }
    }

    /* 第 4 层：深黑极简终局闸门（沉稳压迫感，无刺眼频闪） */
    .clear-modal-card.clear-stage-4 {
      background: #100F0F;
      border: 1px solid rgba(208, 76, 68, 0.55);
      color: #F2EEEC;
      box-shadow: 0 22px 60px rgba(0, 0, 0, 0.65);
    }
    .clear-modal-card.clear-stage-4 .clear-stage-badge {
      background: rgba(208, 76, 68, 0.18);
      color: #E88F88;
    }
    .clear-modal-card.clear-stage-4 .clear-stage-title {
      color: #FFFFFF;
    }
    .clear-modal-card.clear-stage-4 .clear-stage-desc {
      color: #CFC8C6;
    }

    .clear-backup-escape {
      padding: 12px 13px;
      border-radius: var(--radius-md);
      background: var(--paper-bg);
      border: 1px solid var(--linen-border);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .clear-backup-escape-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .clear-backup-escape-hint {
      font-size: 12px;
      color: var(--ink-muted);
      line-height: 1.5;
    }
    .clear-backup-escape-msg {
      font-size: 12.5px;
      color: var(--sage);
      font-weight: 500;
      display: none;
    }
    .clear-backup-escape-msg.show { display: block; }

    /* 四层按钮安全区错位网格（限制在弹窗内，窄屏不溢出） */
    .clear-action-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      grid-template-rows: auto auto;
      gap: 10px 12px;
      width: 100%;
      margin-top: 4px;
      position: relative;
      z-index: 1;
    }

    .clear-pos-1 { grid-column: 2; grid-row: 2; justify-self: end; }
    .clear-pos-2 { grid-column: 1; grid-row: 1; justify-self: start; }
    .clear-pos-3 { grid-column: 2; grid-row: 1; justify-self: end; }
    .clear-pos-4 { grid-column: 1; grid-row: 2; justify-self: start; }

    .clear-cancel-pos-1 { grid-column: 1; grid-row: 2; justify-self: start; }
    .clear-cancel-pos-2 { grid-column: 2; grid-row: 2; justify-self: end; }
    .clear-cancel-pos-3 { grid-column: 1; grid-row: 2; justify-self: start; }
    .clear-cancel-pos-4 { grid-column: 2; grid-row: 2; justify-self: end; }

    button.clear-safe-btn {
      border: 1px solid var(--linen-border);
      background: var(--card-bg);
      color: var(--ink-primary);
      padding: 8px 15px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      max-width: 100%;
      white-space: nowrap;
      transition: background 0.15s ease, border-color 0.15s ease;
    }
    button.clear-safe-btn:hover:not(:disabled) {
      background: var(--surface-tint);
    }
    .clear-modal-card.clear-stage-3 button.clear-safe-btn,
    .clear-modal-card.clear-stage-4 button.clear-safe-btn {
      background: #F6F4F0;
      color: #1E1D1B;
      border-color: #E2DDD5;
    }
    .clear-modal-card.clear-stage-3 button.clear-safe-btn:hover:not(:disabled),
    .clear-modal-card.clear-stage-4 button.clear-safe-btn:hover:not(:disabled) {
      background: #FFFFFF;
    }

    button.clear-danger-btn {
      border: 1px solid rgba(176, 74, 62, 0.35);
      background: transparent;
      color: var(--crimson);
      padding: 8px 15px;
      border-radius: 999px;
      font-size: 13px;
      font-weight: 500;
      font-family: inherit;
      cursor: pointer;
      max-width: 100%;
      white-space: nowrap;
      transition: background 0.15s ease, opacity 0.15s ease, color 0.15s ease;
    }
    button.clear-danger-btn:hover:not(:disabled) {
      background: var(--crimson-soft);
    }
    .clear-modal-card.clear-stage-2 button.clear-danger-btn {
      background: #C46B24;
      border-color: #C46B24;
      color: #FFFFFF;
    }
    .clear-modal-card.clear-stage-3 button.clear-danger-btn {
      background: #A9342C;
      border-color: #C94A41;
      color: #FFF5F4;
    }
    .clear-modal-card.clear-stage-4 button.clear-danger-btn {
      background: #C2372F;
      border-color: #D8534B;
      color: #FFFFFF;
      min-width: 96px;
    }
    button.clear-danger-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .clear-kbd-hint {
      font-size: 11.5px;
      color: var(--ink-muted);
      line-height: 1.45;
      position: relative;
      z-index: 1;
    }
    .clear-modal-card.clear-stage-3 .clear-kbd-hint,
    .clear-modal-card.clear-stage-4 .clear-kbd-hint {
      color: #9E9593;
    }

    /* 删后当场坦白卡（恢复暖白信纸风） */
    .backup-card-meta {
      padding: 12px 14px;
      border-radius: var(--radius-md);
      background: var(--paper-bg);
      border: 1px solid var(--linen-border);
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 12.5px;
    }
    .backup-card-meta-row {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px;
    }
    .backup-card-meta-label {
      color: var(--ink-muted);
      flex-shrink: 0;
    }
    .backup-card-meta-val {
      color: var(--ink-primary);
      text-align: right;
      word-break: break-all;
      font-variant-numeric: tabular-nums;
    }
    .backup-card-promise {
      padding: 10px 12px;
      border-radius: var(--radius-sm);
      background: var(--sage-soft);
      color: #365240;
      font-size: 12.5px;
      line-height: 1.55;
      font-weight: 500;
    }
    .backup-card-receipt {
      font-size: 12.5px;
      color: var(--sage);
      display: none;
      line-height: 1.5;
    }
    .backup-card-receipt.show { display: block; }
    .backup-card-receipt.err { color: var(--crimson); }
    .backup-card-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 2px;
    }

    @media (prefers-reduced-motion: reduce) {
      .clear-modal-card.clear-stage-3,
      .clear-modal-card.clear-stage-3::before,
      .clear-overlay,
      .clear-modal-card {
        animation: none !important;
        transition: none !important;
      }
      .dot.ok,
      .breath-lamp.running,
      .rec-dot,
      .voice-wave.playing span {
        animation: none !important;
      }
    }

    @media (max-width: 720px) {
      header.topbar { padding: 0 14px; }
      main#chatList { padding: 18px 14px 120px; }
      .composer-float-wrap { padding: 8px 12px 14px; }
      .msg.user { max-width: 86%; }
      .msg.assistant { max-width: 88%; }
      .turn-receipt { max-width: 88%; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span id="dot" class="dot"></span>
      <span class="brand-name">${displayName}</span>
      <span id="topStatusText" class="brand-status">等待连接</span>
    </div>
    <div class="topbar-actions">
      <button id="moreMenuBtn" class="top-btn icon-only" type="button" aria-label="更多操作" title="更多操作">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/>
        </svg>
      </button>
      <button id="toggleConsoleBtn" class="top-btn icon-only" type="button" aria-label="状态与诊断" title="状态与诊断 (Ctrl/Cmd + .)">
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="16" rx="2.5"/>
          <line x1="15" y1="4" x2="15" y2="20"/>
        </svg>
        <span id="drawerAlertDot" class="alert-badge-dot" title="有通道处于异常或降级状态"></span>
      </button>

      <div id="moreMenuPopover" class="glass-popover more-menu-popover">
        <button id="newTailSessionBtn" class="menu-item" type="button">
          <span class="menu-item-title">切新会话（接上最近 8 轮）</span>
          <span class="menu-item-desc">封存当前并新开，保留最近 8 轮上下文继续聊</span>
        </button>
        <button id="newBlankSessionBtn" class="menu-item" type="button">
          <span class="menu-item-title">全新空白开始</span>
          <span class="menu-item-desc">封存当前会话，不带前文从零开始</span>
        </button>
        <button id="tokenBtn" class="menu-item" type="button">
          <span class="menu-item-title">管理设备 / 令牌</span>
          <span class="menu-item-desc">查看当前登录身份、切换令牌或退出此设备</span>
        </button>
        <div class="menu-sep"></div>
        <button id="clearSessionBtn" class="menu-item danger" type="button">
          <span class="menu-item-title">清空记录</span>
          <span class="menu-item-desc">仅删除当前会话内的历史消息，保留会话 ID</span>
        </button>
      </div>
    </div>
  </header>

  <div class="workspace-shell">
    <section class="chat-pane">
      <main id="chatList"></main>
      <button id="newMsgJumpBtn" class="new-msg-jump-btn" type="button">有新消息 ↓</button>

      <div class="composer-float-wrap">
        <div class="dock-inner">
          <div id="recordingBar" class="recording-bar">
            <div class="rec-status">
              <span class="rec-dot"></span>
              <span id="recordingText">正在录音 00:00</span>
            </div>
            <div class="rec-actions">
              <button id="cancelRecordBtn" class="btn-subtle danger" type="button">取消</button>
              <button id="stopRecordBtn" class="btn-primary" style="padding:4px 12px;font-size:12px;" type="button">停止并发送</button>
            </div>
          </div>

          <div id="stickerPanel" class="sticker-panel">
            <div class="sticker-panel-header">
              <span>表情包库（点击直接发送）</span>
              <button id="closeStickerPanelBtn" class="btn-subtle" type="button">收起</button>
            </div>
            <div id="stickerGrid" class="sticker-grid">
              <div class="sticker-empty">连接后加载表情包库...</div>
            </div>
            <div class="sticker-upload-row">
              <input id="stickerUploadFile" type="file" accept="image/png,image/jpeg,image/webp,image/gif" style="display:none;" />
              <button id="chooseStickerFileBtn" class="btn-subtle" type="button">选择图片/GIF</button>
              <input id="stickerNameInput" type="text" placeholder="表情名字（如：摸摸头）" />
              <input id="stickerMeaningInput" type="text" placeholder="情绪含义（可选）" />
              <button id="uploadStickerBtn" class="btn-primary" style="padding:5px 12px;font-size:12px;" type="button">收藏</button>
            </div>
          </div>

          <div id="attachmentPreview" class="attachment-preview">
            <div class="attachment-preview-top">
              <span id="attachmentSummary">已暂存 0 个附件</span>
              <div style="display:flex;align-items:center;gap:10px;">
                <label id="sendAsStickerWrap" class="attachment-sticker-toggle" style="display:none;">
                  <input id="sendAsStickerCheckbox" type="checkbox" />
                  <span>作为表情包发送</span>
                </label>
                <button id="cancelAttachmentBtn" class="btn-subtle danger" type="button">清空</button>
              </div>
            </div>
            <div id="attachmentTray" class="attachment-tray"></div>
          </div>

          <div id="plusMenuPopover" class="glass-popover plus-menu-popover">
            <button id="imageBtn" class="menu-item" type="button">
              <span class="menu-item-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>
                <span>图片 / GIF</span>
              </span>
            </button>
            <button id="fileBtn" class="menu-item" type="button">
              <span class="menu-item-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
                <span>文档 / 电子书</span>
              </span>
            </button>
            <button id="stickerBtn" class="menu-item" type="button">
              <span class="menu-item-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>
                <span>表情包</span>
              </span>
            </button>
            <button id="composerBooksBtn" class="menu-item" type="button">
              <span class="menu-item-title">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                <span>书架</span>
              </span>
            </button>
          </div>

          <input id="imageInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple style="display:none;" />
          <input id="fileInput" type="file" accept=".txt,.md,.pdf,.epub,.json,.csv,.zip,.tar.gz,.tgz" multiple style="display:none;" />

          <div class="composer-pill">
            <button id="plusMenuBtn" class="pill-icon-btn" type="button" aria-label="添加图片、文件、表情或书" title="图片 / 文件 / 表情包 / 书">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            </button>
            <textarea id="inputBox" rows="1" placeholder="发消息…"></textarea>
            <button id="micBtn" class="pill-icon-btn" type="button" aria-label="语音输入" title="点击开始录音，再次点击停止并发送">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="17" x2="12" y2="21"/></svg>
            </button>
            <button id="sendBtn" type="button" aria-label="发送消息" title="发送（Enter）">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="6 11 12 5 18 11"/></svg>
            </button>
          </div>
        </div>
      </div>
    </section>

    <div id="consoleBackdrop" class="console-backdrop"></div>

    <!-- 右侧轻量抽屉（默认收起；顶部吸顶二段切换「状态 | 能力」 + 抽屉内二级子页） -->
    <aside id="consolePane" class="console-pane collapsed" aria-label="状态与能力抽屉">
      <div class="drawer-sticky-header">
        <div class="drawer-top-bar">
          <span class="drawer-top-title">状态与能力</span>
          <div class="drawer-top-actions">
            <button id="refreshTelemetryBtn" class="top-btn" style="height:26px;font-size:12px;" type="button">刷新</button>
            <button id="closeConsoleBtn" class="top-btn icon-only" style="width:26px;height:26px;" type="button" aria-label="收起抽屉">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </div>
        </div>
        <div class="drawer-segmented" role="tablist" aria-label="抽屉视图切换">
          <button id="drawerTabBtnStatus" class="drawer-seg-btn active" type="button" role="tab" aria-selected="true" data-drawer-tab="status">状态</button>
          <button id="drawerTabBtnCapabilities" class="drawer-seg-btn" type="button" role="tab" aria-selected="false" data-drawer-tab="capabilities">能力</button>
        </div>
      </div>

      <!-- ═══ Tab 1：状态页（一屏看全，左聊右看同屏排障） ═══ -->
      <div id="drawerTabStatus" class="drawer-tab-panel active" role="tabpanel">
        <!-- 1. 醒来与此刻合并卡 -->
        <div class="drawer-card">
          <div class="section-head">
            <span class="section-title"><span id="wakeLamp" class="breath-lamp"></span>醒来与此刻</span>
            <span id="wakeStateTag" class="section-note">等待连接</span>
          </div>
          <div class="kv-list">
            <div class="kv-row">
              <span class="kv-label">下次唤醒</span>
              <span id="wakeNextVal" class="kv-val sage">等待同步</span>
            </div>
            <div class="kv-row">
              <span class="kv-label">上次唤醒</span>
              <span id="wakeLastAtVal" class="kv-val">尚无记录</span>
            </div>
            <div id="wakeLastActionRow" class="kv-row">
              <span class="kv-label">上次结果</span>
              <span id="wakeLastActionVal" class="kv-val">尚无记录</span>
            </div>
            <div id="wakeToolCallsRow" class="kv-row" style="display:none;">
              <span class="kv-label">后台行动</span>
              <span id="wakeToolCallsVal" class="kv-val">无</span>
            </div>
            <div class="kv-row">
              <span class="kv-label">自排队列</span>
              <span id="wakeQueueVal" class="kv-val">0/1 条</span>
            </div>
            <div class="kv-row">
              <span class="kv-label">今日主动</span>
              <span id="wakeQuotaVal" class="kv-val">0 / 10</span>
            </div>
            <div class="thin-bar-track">
              <div id="wakeQuotaBar" class="thin-bar-fill" style="width:0%;"></div>
            </div>
            <div id="wakeInterceptRow" class="wake-reason-line" style="display:none;">
              <span id="wakeInterceptVal"></span>
            </div>
            <div id="wakeWatchdogAlert" class="wake-watchdog-alert" style="display:none;" role="alert">
              <span class="wake-watchdog-dot"></span>
              <span id="wakeWatchdogAlertText"></span>
            </div>
          </div>

          <div class="drawer-card-divider"></div>

          <div class="section-head">
            <span class="section-title-wrap">
              <span class="section-title">此刻</span>
              <button type="button" id="presenceReadOnlyBtn" class="info-icon-btn" title="此处状态仅作只读展示" aria-label="此处状态仅作只读展示">?</button>
            </span>
            <span id="presenceMetaVal" class="presence-meta">自动同步</span>
          </div>
          <div id="presenceReadOnlyTip" class="presence-readonly-tip">此处状态仅作只读展示</div>
          <div id="presenceActivityVal" class="presence-text" style="font-size:13px;">暂未记录此刻状态</div>
          <div class="presence-inline-stats">
            <span>惦记 <span id="lingeringCountVal" class="stat-val">0 条</span></span>
            <span class="stat-sep">·</span>
            <span>待续 <span id="openLoopsCountVal" class="stat-val">0 条</span></span>
            <span class="stat-sep">·</span>
            <span class="presence-lorebook-inline">场景暗语 <span id="lorebookMountVal">当前未挂载</span></span>
          </div>
        </div>

        <!-- 2. 连接状态紧凑网格（5 盏灯 3+2 圆点徽章） -->
        <div class="drawer-card">
          <div class="section-head">
            <span class="section-title">连接状态</span>
            <span class="section-note">悬停或点击看备注</span>
          </div>
          <div id="channelLightsGrid" class="channel-grid">
            <div class="channel-cell" title="飞书长连接">
              <span class="channel-cell-left"><span class="dot"></span>飞书</span>
              <span class="channel-cell-state">等待</span>
            </div>
            <div class="channel-cell" title="记忆库（xiangchu-mem）">
              <span class="channel-cell-left"><span class="dot"></span>记忆</span>
              <span class="channel-cell-state">等待</span>
            </div>
            <div class="channel-cell" title="语音识别（SenseVoice）">
              <span class="channel-cell-left"><span class="dot"></span>听觉</span>
              <span class="channel-cell-state">等待</span>
            </div>
            <div class="channel-cell" title="语音合成（Fish Audio）">
              <span class="channel-cell-left"><span class="dot"></span>嗓音</span>
              <span class="channel-cell-state">等待</span>
            </div>
            <div class="channel-cell" title="CDP 浏览器">
              <span class="channel-cell-left"><span class="dot"></span>浏览器</span>
              <span class="channel-cell-state">等待</span>
            </div>
          </div>
          <div id="channelDetailNote" class="channel-detail-note"></div>
        </div>

        <!-- 3. 管线诊断紧凑区 -->
        <div class="drawer-card">
          <div class="section-head">
            <span class="section-title">管线诊断</span>
            <span id="diagCountTag" class="section-note"></span>
          </div>
          <div id="diagEmptyState" class="diag-empty-hint" style="font-size:11.5px;">发出新消息后，这里会显示本轮回执。</div>
          <div id="diagDataWrap" class="diag-data-wrap">
            <div class="diag-stacked-bar" id="diagStackedBar" title="人设 / 记忆 / 注入 / 历史字数分布">
              <div class="diag-seg-persona" style="width:25%"></div>
              <div class="diag-seg-memory" style="width:0%"></div>
              <div class="diag-seg-ext" style="width:0%"></div>
              <div class="diag-seg-history" style="width:0%"></div>
            </div>
            <div class="diag-legend" id="diagLegend"></div>
            <div class="kv-list">
              <div class="kv-row">
                <span class="kv-label">表情包回执</span>
                <span id="diagStickerVal" class="kv-val"></span>
              </div>
              <div class="kv-row">
                <span class="kv-label">出站清洗</span>
                <span id="diagCleanVal" class="kv-val"></span>
              </div>
              <div class="kv-row">
                <span class="kv-label">入站语音</span>
                <span id="diagAudioVal" class="kv-val"></span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ═══ Tab 2：能力页（统一轻卡片清单 + 抽屉内二级子页，预留扩展结构） ═══ -->
      <div id="drawerTabCapabilities" class="drawer-tab-panel" role="tabpanel">
        <!-- 主列表视图 -->
        <div id="capMainListView" class="cap-list">
          <button id="openBooksDrawerBtn" class="tool-row cap-card" type="button">
            <span class="tool-row-left">
              <span id="booksToolTitle" class="tool-row-title">书架管理（0 本）</span>
              <span id="booksToolSub" class="tool-row-sub">查看书签与拆章进度</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </button>

          <a id="openBrowserBtn" class="tool-row cap-card disabled" href="#" target="_blank" rel="noopener noreferrer" title="未配置独立浏览器（noVNC）入口地址">
            <span class="tool-row-left">
              <span class="tool-row-title">独立浏览器</span>
              <span id="browserToolSub" class="tool-row-sub">未配置</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </a>

          <button id="openVerbalHabitsSubBtn" class="cap-card" type="button" data-open-subpage="verbalHabits">
            <span class="tool-row-left">
              <span class="tool-row-title">口癖退热</span>
              <span id="verbalHabitsSummarySub" class="tool-row-sub">生效 0 / 2 条</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </button>

          <button id="openImageGenSubBtn" class="cap-card" type="button" data-open-subpage="imageGen">
            <span class="tool-row-left">
              <span class="tool-row-title">生图模型</span>
              <span id="imageGenSummarySub" class="tool-row-sub">未启用</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </button>

          <button id="openTtsSubBtn" class="cap-card" type="button" data-open-subpage="tts">
            <span class="tool-row-left">
              <span class="tool-row-title">语音与音色</span>
              <span id="ttsSummarySub" class="tool-row-sub">未启用</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </button>

          <button id="openWorkspaceIoSubBtn" class="cap-card" type="button" data-open-subpage="workspaceIo">
            <span class="tool-row-left">
              <span class="tool-row-title">文件与打包</span>
              <span id="workspaceIoSummarySub" class="tool-row-sub">暂无暂存</span>
            </span>
            <span class="tool-row-chevron">›</span>
          </button>
          <!-- 后续扩展槽位：远程算力/节点等能力将按同等轻卡片 + 抽屉内二级子页结构接入 -->
        </div>

        <!-- 二级子页 A：口癖退热 -->
        <div id="subpageVerbalHabits" class="drawer-subpage" data-subpage="verbalHabits">
          <div class="drawer-subpage-bar">
            <button class="drawer-back-btn" type="button" data-back-cap-list>← 返回 · 口癖退热</button>
            <span id="verbalHabitsCapNote" class="section-note">手动维护 · 最多注入 2 条</span>
          </div>
          <div class="drawer-card" id="verbalHabitsSection">
            <div id="verbalHabitsList" class="kv-list" style="gap:6px;">
              <div class="diag-empty-hint">暂无口癖退热词条</div>
            </div>
            <div style="display:flex;flex-direction:column;gap:6px;margin-top:4px;">
              <input id="verbalHabitInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" maxlength="80" placeholder="想少说的词（如：按下不表）" />
              <input id="verbalHabitReplInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" maxlength="80" placeholder="可选平替说法（如：算了先不说）" />
              <div style="display:flex;align-items:center;gap:8px;">
                <select id="verbalHabitTtlSelect" class="auth-input" style="font-family:inherit;padding:6px 8px;font-size:12px;width:auto;">
                  <option value="7">7 天淡出</option>
                  <option value="10" selected>10 天淡出</option>
                  <option value="14">14 天淡出</option>
                </select>
                <button id="addVerbalHabitBtn" class="btn-subtle" type="button" style="flex:1;">添加退热词</button>
              </div>
              <div id="verbalHabitFormMsg" style="font-size:11.5px;color:var(--ink-muted);min-height:14px;"></div>
            </div>
          </div>
        </div>

        <!-- 二级子页 B：生图模型（只写不回显 API Key） -->
        <div id="subpageImageGen" class="drawer-subpage" data-subpage="imageGen">
          <div class="drawer-subpage-bar">
            <button class="drawer-back-btn" type="button" data-back-cap-list>← 返回 · 生图模型</button>
            <span id="imageGenStatusTag" class="section-note">未启用</span>
          </div>
          <div class="drawer-card" id="imageGenSection">
            <div style="display:flex;flex-direction:column;gap:7px;">
              <div class="ig-toggle-row">
                <label class="ig-toggle-label">
                  <input id="imageGenEnabledInput" type="checkbox" />
                  <span>启用按需生图</span>
                </label>
                <span style="font-size:11px;color:var(--ink-muted);">仅聊天让画图时调用</span>
              </div>
              <div>
                <label class="ig-field-label" for="imageGenBaseUrlInput">Base URL</label>
                <input id="imageGenBaseUrlInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" placeholder="填根地址或 /v1（误粘完整路径会自动归一化）" autocomplete="off" />
              </div>
              <div>
                <label class="ig-field-label" for="imageGenModelInput">模型名</label>
                <input id="imageGenModelInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" placeholder="gpt-image-2" autocomplete="off" />
              </div>
              <div>
                <label class="ig-field-label" for="imageGenSizeSelect">尺寸（可选）</label>
                <select id="imageGenSizeSelect" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;">
                  <option value="">默认不传</option>
                  <option value="auto">auto</option>
                  <option value="1024x1024">1024x1024</option>
                  <option value="1536x1024">1536x1024</option>
                  <option value="1024x1536">1024x1536</option>
                  <option value="2048x2048">2048x2048</option>
                  <option value="2048x1152">2048x1152</option>
                  <option value="1152x2048">1152x2048</option>
                  <option value="3840x2160">3840x2160</option>
                  <option value="2160x3840">2160x3840</option>
                  <option value="__custom__">自定义 WxH…</option>
                </select>
                <input id="imageGenSizeInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;margin-top:5px;display:none;" type="text" placeholder="自定义尺寸，如 1280x720" autocomplete="off" />
              </div>
              <div style="display:flex;gap:7px;">
                <div style="flex:1;">
                  <label class="ig-field-label" for="imageGenQualitySelect">质量（可选）</label>
                  <select id="imageGenQualitySelect" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;">
                    <option value="">默认不传</option>
                    <option value="auto">auto</option>
                    <option value="low">low</option>
                    <option value="medium">medium</option>
                    <option value="high">high</option>
                  </select>
                </div>
                <div style="flex:1;">
                  <label class="ig-field-label" for="imageGenOutputFormatSelect">输出格式（可选）</label>
                  <select id="imageGenOutputFormatSelect" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;">
                    <option value="">默认不传</option>
                    <option value="png">png</option>
                    <option value="jpeg">jpeg</option>
                    <option value="webp">webp</option>
                  </select>
                </div>
              </div>
              <div id="imageGenCompressionWrap" style="display:none;">
                <label class="ig-field-label" for="imageGenCompressionInput">压缩率（0–100，仅 jpeg/webp 生效）</label>
                <input id="imageGenCompressionInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="number" min="0" max="100" step="1" placeholder="留空由接口默认（整数 0–100）" autocomplete="off" />
              </div>
              <div>
                <label class="ig-field-label" for="imageGenApiKeyInput">API Key（仅写入服务端，不回显）</label>
                <input id="imageGenApiKeyInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="password" placeholder="粘贴 API Key" autocomplete="new-password" />
              </div>
              <div class="ig-toggle-row" style="margin-top:2px;">
                <label class="ig-toggle-label" style="font-size:11.5px;color:var(--ink-muted);" title="默认仅探测 /models 不产生生图费用；勾选后测试将发起 1 次计费生图调用">
                  <input id="imageGenTestSampleInput" type="checkbox" />
                  <span>生成一张测试图（将产生 1 次计费生图调用）</span>
                </label>
                <button id="clearImageGenKeyBtn" class="btn-subtle" type="button" style="padding:3px 8px;font-size:11px;display:none;">清除 Key</button>
              </div>
              <div style="display:flex;align-items:center;gap:8px;margin-top:2px;">
                <button id="testImageGenBtn" class="btn-subtle" type="button" style="flex:1;">测试一下</button>
                <button id="saveImageGenBtn" class="btn-primary" type="button" style="flex:1;padding:6px 12px;font-size:12.5px;">保存</button>
              </div>
              <div id="imageGenFormMsg" style="font-size:11.5px;color:var(--ink-muted);min-height:14px;line-height:1.45;"></div>
              <details id="imageGenLedgerDetails" class="ig-ledger-details">
                <summary>最近生图留痕（最新 5 条）</summary>
                <div id="imageGenLedgerList" style="margin-top:6px;display:flex;flex-direction:column;gap:4px;font-size:11px;color:var(--ink-muted);line-height:1.45;">暂无生图记录</div>
              </details>
            </div>
          </div>
        </div>

        <!-- 二级子页 D：语音与音色（Fish Audio，只写不回显 API Key） -->
        <div id="subpageTts" class="drawer-subpage" data-subpage="tts">
          <div class="drawer-subpage-bar">
            <button class="drawer-back-btn" type="button" data-back-cap-list>← 返回 · 语音与音色</button>
            <span id="ttsStatusTag" class="section-note">未启用</span>
          </div>
          <div class="drawer-card" id="ttsSettingsSection">
            <div style="display:flex;flex-direction:column;gap:7px;">
              <div class="ig-toggle-row">
                <label class="ig-toggle-label">
                  <input id="ttsEnabledInput" type="checkbox" />
                  <span>启用出站语音合成</span>
                </label>
                <span style="font-size:11px;color:var(--ink-muted);">Fish Audio</span>
              </div>
              <div>
                <label class="ig-field-label" for="ttsReferenceIdInput">音色 ID（referenceId）</label>
                <input id="ttsReferenceIdInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" placeholder="填入 Fish Audio 音色 ID" autocomplete="off" />
              </div>
              <div>
                <label class="ig-field-label" for="ttsBaseSpeedInput">基准语速（0.50 – 2.00x）</label>
                <div style="display:flex;align-items:center;gap:8px;">
                  <input id="ttsBaseSpeedRange" type="range" min="0.5" max="2.0" step="0.01" value="0.95" style="flex:1;accent-color:var(--accent);" />
                  <input id="ttsBaseSpeedInput" class="auth-input" style="width:74px;font-family:inherit;padding:6px 8px;font-size:12.5px;text-align:center;" type="number" min="0.5" max="2.0" step="0.01" value="0.95" />
                </div>
              </div>
              <div class="ig-toggle-row">
                <label class="ig-toggle-label">
                  <input id="ttsDynamicSpeedInput" type="checkbox" checked />
                  <span>允许每条语音动态微调语速</span>
                </label>
              </div>
              <div style="display:flex;flex-direction:column;gap:2px;">
                <label class="ig-toggle-label">
                  <input id="ttsStyleOffsetInput" type="checkbox" />
                  <span>语气词自动微调（±0.03）</span>
                </label>
                <span style="font-size:11px;color:var(--ink-muted);padding-left:20px;">关闭时仅按手动倍速/档位调速，未标注按基准走</span>
              </div>
              <div style="display:flex;gap:7px;">
                <div style="flex:1;">
                  <label class="ig-field-label" for="ttsMinSpeedInput">安全最低语速</label>
                  <input id="ttsMinSpeedInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="number" min="0.5" max="2.0" step="0.01" value="0.80" />
                </div>
                <div style="flex:1;">
                  <label class="ig-field-label" for="ttsMaxSpeedInput">安全最高语速</label>
                  <input id="ttsMaxSpeedInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="number" min="0.5" max="2.0" step="0.01" value="1.25" />
                </div>
              </div>
              <div>
                <label class="ig-field-label" for="ttsModelInput">模型名</label>
                <input id="ttsModelInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="text" placeholder="s3-pro-free" autocomplete="off" />
              </div>
              <div>
                <label class="ig-field-label" for="ttsApiKeyInput">API Key（仅写入服务端，不回显）</label>
                <input id="ttsApiKeyInput" class="auth-input" style="font-family:inherit;padding:7px 10px;font-size:12.5px;" type="password" placeholder="粘贴 Fish Audio API Key" autocomplete="new-password" />
              </div>
              <div class="ig-toggle-row" style="margin-top:2px;">
                <span style="font-size:11px;color:var(--ink-muted);">试听将调用 1 次 TTS，不落盘不入库</span>
                <button id="clearTtsKeyBtn" class="btn-subtle" type="button" style="padding:3px 8px;font-size:11px;display:none;">清除 Key</button>
              </div>
              <div style="display:flex;align-items:center;gap:8px;margin-top:2px;">
                <button id="testTtsBtn" class="btn-subtle" type="button" style="flex:1;">试听一句</button>
                <button id="saveTtsBtn" class="btn-primary" type="button" style="flex:1;padding:6px 12px;font-size:12.5px;">保存</button>
              </div>
              <audio id="ttsPreviewAudio" controls style="display:none;width:100%;height:32px;margin-top:2px;"></audio>
              <div id="ttsFormMsg" style="font-size:11.5px;color:var(--ink-muted);min-height:14px;line-height:1.45;"></div>
            </div>
          </div>
        </div>

        <!-- 二级子页 C：文件与打包（只读清单 + 清理过期暂存，绝不暴露服务器绝对路径） -->
        <div id="subpageWorkspaceIo" class="drawer-subpage" data-subpage="workspaceIo">
          <div class="drawer-subpage-bar">
            <button class="drawer-back-btn" type="button" data-back-cap-list>← 返回 · 文件与打包</button>
            <button id="cleanupWorkspaceIoBtn" class="btn-subtle" type="button" style="padding:3px 9px;font-size:11px;">清理过期暂存</button>
          </div>
          <div id="workspaceIoMsg" style="font-size:11.5px;color:var(--ink-muted);min-height:14px;"></div>
          <div class="drawer-card">
            <div class="wsio-group-title">打包产物（可下载）</div>
            <div id="wsioPackedList" class="wsio-list"><div class="diag-empty-hint">暂无打包产物</div></div>
          </div>
          <div class="drawer-card">
            <div class="wsio-group-title">已解压目录</div>
            <div id="wsioUnpackedList" class="wsio-list"><div class="diag-empty-hint">暂无解压目录</div></div>
          </div>
          <div class="drawer-card">
            <div class="wsio-group-title">近期进站压缩包</div>
            <div id="wsioInboundList" class="wsio-list"><div class="diag-empty-hint">暂无进站压缩包</div></div>
          </div>
        </div>
      </div>
    </aside>
  </div>

  <!-- 普通生成图片点击放大灯箱 -->
  <div id="imgLightboxOverlay" class="img-lightbox-overlay" role="dialog" aria-modal="true" aria-label="查看大图">
    <img id="imgLightboxTarget" alt="查看大图" />
  </div>

  <!-- 书架管理抽屉 -->
  <div id="booksDrawerBackdrop" class="drawer-backdrop">
    <div class="drawer-panel">
      <div class="drawer-head">
        <span class="drawer-title">书架管理</span>
        <button id="closeBooksDrawerBtn" class="btn-subtle" type="button">关闭</button>
      </div>
      <div id="booksList" class="book-list">
        <div class="sticker-empty">加载书架中...</div>
      </div>
      <div class="book-upload-box">
        <span>支持 <code>.epub</code> / <code>.txt</code>，按 SHA-256 自动去重并一次性拆章缓存。</span>
        <div style="display:flex;gap:8px;align-items:center;">
          <input id="bookUploadInput" type="file" accept=".epub,.txt" style="display:none;" />
          <button id="chooseBookBtn" class="btn-primary" type="button">上传电子书</button>
          <span id="bookUploadStatus" style="font-size:12px;color:var(--ink-muted);"></span>
        </div>
      </div>
    </div>
  </div>

  <!-- 清空记录四层递进防误触弹窗（v0.2.3） -->
  <div id="clearHistoryOverlay" class="clear-overlay clear-stage-1" role="dialog" aria-modal="true" aria-labelledby="clearStageTitle">
    <div id="clearHistoryCard" class="clear-modal-card clear-stage-1">
      <span id="clearStageBadge" class="clear-stage-badge">第 1 / 4 步 · 温和提醒</span>
      <h2 id="clearStageTitle" class="clear-stage-title">要清空这段对话的聊天记录吗？</h2>
      <p id="clearStageDesc" class="clear-stage-desc">这一步会清掉当前这段对话里的聊天记录；长期记忆库和本子/日记不会动。</p>

      <div id="clearBackupEscapeBox" class="clear-backup-escape">
        <div class="clear-backup-escape-hint">担心之后想翻回来？可以先顺手存一份本地隔离快照，再决定要不要继续。</div>
        <div class="clear-backup-escape-row">
          <button id="clearPreBackupBtn" class="btn-subtle" type="button">先存一份再继续</button>
          <button id="clearPreBackupDownloadBtn" class="btn-subtle" type="button" style="display:none;">下载这份备份</button>
        </div>
        <div id="clearPreBackupMsg" class="clear-backup-escape-msg"></div>
      </div>

      <div id="clearActionGrid" class="clear-action-grid">
        <button id="clearCancelBtn" class="clear-safe-btn clear-cancel-pos-1" type="button">取消</button>
        <button id="clearAdvanceBtn" class="clear-danger-btn clear-pos-1" type="button">仍要清空 (1/4)</button>
      </div>
      <div class="clear-kbd-hint">按 Esc 可随时安全取消；为防误触，已禁用回车键（Enter）确认。</div>
    </div>
  </div>

  <!-- 删后当场坦白卡（即时告知隔离留念备份，v0.2.3） -->
  <div id="clearBackupCardOverlay" class="auth-overlay" role="dialog" aria-modal="true" aria-labelledby="clearBackupCardTitle">
    <div id="clearBackupCard" class="auth-modal-card">
      <div class="auth-modal-head">
        <div id="clearBackupCardTitle" class="auth-modal-title">
          <span>清空前，我顺手替你留了一份备份</span>
        </div>
      </div>
      <p class="auth-modal-sub">刚才删之前，我已把这段对话完整导成一份本地隔离快照。你可以现在下载留念、放着不管，或者连这份备份一起彻底删掉。</p>
      <div class="backup-card-meta">
        <div class="backup-card-meta-row">
          <span class="backup-card-meta-label">留存时间</span>
          <span id="clearedBackupTime" class="backup-card-meta-val">--</span>
        </div>
        <div class="backup-card-meta-row">
          <span class="backup-card-meta-label">消息条数</span>
          <span id="clearedBackupCount" class="backup-card-meta-val">0 条</span>
        </div>
        <div class="backup-card-meta-row">
          <span class="backup-card-meta-label">保存位置</span>
          <span id="clearedBackupPath" class="backup-card-meta-val">--</span>
        </div>
      </div>
      <div class="backup-card-promise">这份备份单独隔离放着，新开的聊天不会翻它、也不会引用它。</div>
      <div class="auth-modal-tip">如需手动取回，可点击下方「下载留念」，或稍后直接在服务器本机对应路径中找到该文件。</div>
      <div id="clearedBackupReceipt" class="backup-card-receipt"></div>
      <div class="backup-card-actions">
        <button id="purgeClearedBackupBtn" class="btn-subtle danger" type="button">连备份一起删掉</button>
        <div style="flex:1;"></div>
        <button id="keepClearedBackupBtn" class="btn-subtle" type="button">放着不管</button>
        <button id="downloadClearedBackupBtn" class="btn-primary" type="button">下载留念</button>
      </div>
    </div>
  </div>

  <!-- 切新会话轻量磨砂二次确认弹窗 -->
  <div id="sessionConfirmOverlay" class="auth-overlay">
    <div class="auth-modal-card">
      <div class="auth-modal-head">
        <div class="auth-modal-title">
          <span>要开新的？旧的还在那儿</span>
        </div>
      </div>
      <p id="sessionConfirmDesc" class="auth-modal-sub">将封存当前会话并开启新会话。旧记录仍留在本地，不删除。</p>
      <div class="auth-modal-actions">
        <button id="cancelSessionConfirmBtn" class="btn-subtle" type="button">取消</button>
        <div style="flex:1;"></div>
        <button id="confirmSessionActionBtn" class="btn-primary" type="button">切新会话（接上 8 轮）</button>
      </div>
    </div>
  </div>

  <!-- 信纸风登录门禁 / 令牌与设备管理弹窗 -->
  <div id="authOverlay" class="auth-overlay">
    <div class="auth-modal-card">
      <div class="auth-modal-head">
        <div class="auth-modal-title">
          <span class="dot ok"></span>
          <span>${displayName}</span>
        </div>
        <button id="closeAuthModalBtn" class="btn-subtle" type="button" style="display:none;">关闭</button>
      </div>
      <p class="auth-modal-sub">请输入主访问令牌（<code>WEBCHAT_TOKEN</code>）或独立设备长期令牌。验证通过后将在此浏览器安全记住登录状态（90 天）。</p>
      <div id="authCurrentInfo" class="auth-current-info"></div>
      <input id="tokenInput" class="auth-input" type="password" placeholder="粘贴主令牌或设备令牌（xc_dev_...）" autocomplete="off" />
      <div id="authErrorText" class="auth-error"></div>
      <div class="auth-modal-actions">
        <button id="logoutBtn" class="btn-subtle danger" type="button" style="display:none;">退出当前设备</button>
        <div style="flex:1;"></div>
        <button id="saveTokenBtn" class="btn-primary" type="button">验证并进入</button>
      </div>
      <div class="auth-modal-tip">提示：可在服务端执行 <code>node tools/webchat-devices.mjs --issue &lt;设备名&gt;</code> 为每台设备签发可独立吊销的长期令牌。</div>
    </div>
  </div>

  <script type="module">
    const TOKEN_KEY = "xiangchu_webchat_token";

    const chatList = document.getElementById("chatList");
    const newMsgJumpBtn = document.getElementById("newMsgJumpBtn");
    const inputBox = document.getElementById("inputBox");
    const sendBtn = document.getElementById("sendBtn");
    const dot = document.getElementById("dot");
    const topStatusText = document.getElementById("topStatusText");
    const drawerAlertDot = document.getElementById("drawerAlertDot");

    const moreMenuBtn = document.getElementById("moreMenuBtn");
    const moreMenuPopover = document.getElementById("moreMenuPopover");
    const newTailSessionBtn = document.getElementById("newTailSessionBtn");
    const newBlankSessionBtn = document.getElementById("newBlankSessionBtn");
    const clearSessionBtn = document.getElementById("clearSessionBtn");
    const tokenBtn = document.getElementById("tokenBtn");

    const sessionConfirmOverlay = document.getElementById("sessionConfirmOverlay");
    const sessionConfirmDesc = document.getElementById("sessionConfirmDesc");
    const cancelSessionConfirmBtn = document.getElementById("cancelSessionConfirmBtn");
    const confirmSessionActionBtn = document.getElementById("confirmSessionActionBtn");

    const clearHistoryOverlay = document.getElementById("clearHistoryOverlay");
    const clearHistoryCard = document.getElementById("clearHistoryCard");
    const clearStageBadge = document.getElementById("clearStageBadge");
    const clearStageTitle = document.getElementById("clearStageTitle");
    const clearStageDesc = document.getElementById("clearStageDesc");
    const clearBackupEscapeBox = document.getElementById("clearBackupEscapeBox");
    const clearPreBackupBtn = document.getElementById("clearPreBackupBtn");
    const clearPreBackupDownloadBtn = document.getElementById("clearPreBackupDownloadBtn");
    const clearPreBackupMsg = document.getElementById("clearPreBackupMsg");
    const clearCancelBtn = document.getElementById("clearCancelBtn");
    const clearAdvanceBtn = document.getElementById("clearAdvanceBtn");

    const clearBackupCardOverlay = document.getElementById("clearBackupCardOverlay");
    const clearedBackupTime = document.getElementById("clearedBackupTime");
    const clearedBackupCount = document.getElementById("clearedBackupCount");
    const clearedBackupPath = document.getElementById("clearedBackupPath");
    const clearedBackupReceipt = document.getElementById("clearedBackupReceipt");
    const downloadClearedBackupBtn = document.getElementById("downloadClearedBackupBtn");
    const keepClearedBackupBtn = document.getElementById("keepClearedBackupBtn");
    const purgeClearedBackupBtn = document.getElementById("purgeClearedBackupBtn");

    const toggleConsoleBtn = document.getElementById("toggleConsoleBtn");
    const closeConsoleBtn = document.getElementById("closeConsoleBtn");
    const consolePane = document.getElementById("consolePane");
    const consoleBackdrop = document.getElementById("consoleBackdrop");

    const authOverlay = document.getElementById("authOverlay");
    const closeAuthModalBtn = document.getElementById("closeAuthModalBtn");
    const authCurrentInfo = document.getElementById("authCurrentInfo");
    const tokenInput = document.getElementById("tokenInput");
    const authErrorText = document.getElementById("authErrorText");
    const saveTokenBtn = document.getElementById("saveTokenBtn");
    const logoutBtn = document.getElementById("logoutBtn");

    const plusMenuBtn = document.getElementById("plusMenuBtn");
    const plusMenuPopover = document.getElementById("plusMenuPopover");
    const imageBtn = document.getElementById("imageBtn");
    const imageInput = document.getElementById("imageInput");
    const fileBtn = document.getElementById("fileBtn");
    const fileInput = document.getElementById("fileInput");
    const stickerBtn = document.getElementById("stickerBtn");
    const composerBooksBtn = document.getElementById("composerBooksBtn");
    const micBtn = document.getElementById("micBtn");
    const recordingBar = document.getElementById("recordingBar");
    const recordingText = document.getElementById("recordingText");
    const cancelRecordBtn = document.getElementById("cancelRecordBtn");
    const stopRecordBtn = document.getElementById("stopRecordBtn");

    const stickerPanel = document.getElementById("stickerPanel");
    const closeStickerPanelBtn = document.getElementById("closeStickerPanelBtn");
    const stickerGrid = document.getElementById("stickerGrid");
    const chooseStickerFileBtn = document.getElementById("chooseStickerFileBtn");
    const stickerUploadFile = document.getElementById("stickerUploadFile");
    const stickerNameInput = document.getElementById("stickerNameInput");
    const stickerMeaningInput = document.getElementById("stickerMeaningInput");
    const uploadStickerBtn = document.getElementById("uploadStickerBtn");

    const attachmentPreview = document.getElementById("attachmentPreview");
    const attachmentSummary = document.getElementById("attachmentSummary");
    const attachmentTray = document.getElementById("attachmentTray");
    const sendAsStickerWrap = document.getElementById("sendAsStickerWrap");
    const sendAsStickerCheckbox = document.getElementById("sendAsStickerCheckbox");
    const cancelAttachmentBtn = document.getElementById("cancelAttachmentBtn");

    const wakeLamp = document.getElementById("wakeLamp");
    const wakeStateTag = document.getElementById("wakeStateTag");
    const wakeNextVal = document.getElementById("wakeNextVal");
    const wakeLastAtVal = document.getElementById("wakeLastAtVal");
    const wakeLastActionRow = document.getElementById("wakeLastActionRow");
    const wakeLastActionVal = document.getElementById("wakeLastActionVal");
    const wakeToolCallsRow = document.getElementById("wakeToolCallsRow");
    const wakeToolCallsVal = document.getElementById("wakeToolCallsVal");
    const wakeQueueVal = document.getElementById("wakeQueueVal");
    const wakeQuotaVal = document.getElementById("wakeQuotaVal");
    const wakeQuotaBar = document.getElementById("wakeQuotaBar");
    const wakeInterceptRow = document.getElementById("wakeInterceptRow");
    const wakeInterceptVal = document.getElementById("wakeInterceptVal");
    const wakeWatchdogAlert = document.getElementById("wakeWatchdogAlert");
    const wakeWatchdogAlertText = document.getElementById("wakeWatchdogAlertText");

    const presenceActivityVal = document.getElementById("presenceActivityVal");
    const presenceMetaVal = document.getElementById("presenceMetaVal");
    const lingeringCountVal = document.getElementById("lingeringCountVal");
    const openLoopsCountVal = document.getElementById("openLoopsCountVal");
    const lorebookMountVal = document.getElementById("lorebookMountVal");
    const channelLightsGrid = document.getElementById("channelLightsGrid");
    const channelDetailNote = document.getElementById("channelDetailNote");
    const refreshTelemetryBtn = document.getElementById("refreshTelemetryBtn");
    const openBooksDrawerBtn = document.getElementById("openBooksDrawerBtn");
    const booksToolTitle = document.getElementById("booksToolTitle");
    const booksToolSub = document.getElementById("booksToolSub");
    const openBrowserBtn = document.getElementById("openBrowserBtn");
    const browserToolSub = document.getElementById("browserToolSub");

    const diagCountTag = document.getElementById("diagCountTag");
    const diagEmptyState = document.getElementById("diagEmptyState");
    const diagDataWrap = document.getElementById("diagDataWrap");
    const diagStackedBar = document.getElementById("diagStackedBar");
    const diagLegend = document.getElementById("diagLegend");
    const diagStickerVal = document.getElementById("diagStickerVal");
    const diagCleanVal = document.getElementById("diagCleanVal");
    const diagAudioVal = document.getElementById("diagAudioVal");

    const booksDrawerBackdrop = document.getElementById("booksDrawerBackdrop");
    const closeBooksDrawerBtn = document.getElementById("closeBooksDrawerBtn");
    const booksList = document.getElementById("booksList");
    const chooseBookBtn = document.getElementById("chooseBookBtn");
    const bookUploadInput = document.getElementById("bookUploadInput");
    const bookUploadStatus = document.getElementById("bookUploadStatus");

    const verbalHabitsList = document.getElementById("verbalHabitsList");
    const verbalHabitsCapNote = document.getElementById("verbalHabitsCapNote");
    const verbalHabitInput = document.getElementById("verbalHabitInput");
    const verbalHabitReplInput = document.getElementById("verbalHabitReplInput");
    const verbalHabitTtlSelect = document.getElementById("verbalHabitTtlSelect");
    const addVerbalHabitBtn = document.getElementById("addVerbalHabitBtn");
    const verbalHabitFormMsg = document.getElementById("verbalHabitFormMsg");

    const imageGenStatusTag = document.getElementById("imageGenStatusTag");
    const imageGenEnabledInput = document.getElementById("imageGenEnabledInput");
    const imageGenBaseUrlInput = document.getElementById("imageGenBaseUrlInput");
    const imageGenModelInput = document.getElementById("imageGenModelInput");
    const imageGenSizeSelect = document.getElementById("imageGenSizeSelect");
    const imageGenSizeInput = document.getElementById("imageGenSizeInput");
    const imageGenQualitySelect = document.getElementById("imageGenQualitySelect");
    const imageGenOutputFormatSelect = document.getElementById("imageGenOutputFormatSelect");
    const imageGenCompressionWrap = document.getElementById("imageGenCompressionWrap");
    const imageGenCompressionInput = document.getElementById("imageGenCompressionInput");
    const imageGenApiKeyInput = document.getElementById("imageGenApiKeyInput");
    const imageGenTestSampleInput = document.getElementById("imageGenTestSampleInput");
    const clearImageGenKeyBtn = document.getElementById("clearImageGenKeyBtn");
    const testImageGenBtn = document.getElementById("testImageGenBtn");
    const saveImageGenBtn = document.getElementById("saveImageGenBtn");
    const ttsSummarySub = document.getElementById("ttsSummarySub");
    const ttsStatusTag = document.getElementById("ttsStatusTag");
    const ttsEnabledInput = document.getElementById("ttsEnabledInput");
    const ttsReferenceIdInput = document.getElementById("ttsReferenceIdInput");
    const ttsBaseSpeedRange = document.getElementById("ttsBaseSpeedRange");
    const ttsBaseSpeedInput = document.getElementById("ttsBaseSpeedInput");
    const ttsDynamicSpeedInput = document.getElementById("ttsDynamicSpeedInput");
    const ttsStyleOffsetInput = document.getElementById("ttsStyleOffsetInput");
    const ttsMinSpeedInput = document.getElementById("ttsMinSpeedInput");
    const ttsMaxSpeedInput = document.getElementById("ttsMaxSpeedInput");
    const ttsModelInput = document.getElementById("ttsModelInput");
    const ttsApiKeyInput = document.getElementById("ttsApiKeyInput");
    const clearTtsKeyBtn = document.getElementById("clearTtsKeyBtn");
    const testTtsBtn = document.getElementById("testTtsBtn");
    const saveTtsBtn = document.getElementById("saveTtsBtn");
    const ttsPreviewAudio = document.getElementById("ttsPreviewAudio");
    const ttsFormMsg = document.getElementById("ttsFormMsg");
    const imageGenFormMsg = document.getElementById("imageGenFormMsg");
    const imageGenLedgerDetails = document.getElementById("imageGenLedgerDetails");
    const imageGenLedgerList = document.getElementById("imageGenLedgerList");

    const imgLightboxOverlay = document.getElementById("imgLightboxOverlay");
    const imgLightboxTarget = document.getElementById("imgLightboxTarget");

    let token = localStorage.getItem(TOKEN_KEY) || "";
    let authenticated = false;
    let currentAuthInfo = null;
    let busy = false;
    let stagedFiles = [];
    let pendingStickerUploadFile = null;
    let mediaRecorder = null;
    let recordingChunks = [];
    let recordingStream = null;
    let recordingStartedAt = 0;
    let recordingTimer = null;
    let cancelRecordingRequested = false;
    let nextWakeTargetMs = 0;
    let nextWakeSourceLabel = "自动节奏";
    let countdownTimer = null;
    let telemetryPollTimer = null;
    let diagnosticsByEventId = new Map();
    let diagnosticsList = [];
    let eventSource = null;
    let sseReconnectTimer = null;
    let sseHasDisconnected = false;
    let fallbackPollTimer = null;
    let telemetryDebounceTimer = null;
    let currentSessionId = null;
    let lastRenderedMessageId = 0;
    let lastRenderedDateKey = "";
    let renderedMessageIds = new Set();
    let renderedEventRoles = new Set();
    let hasChannelAnomaly = false;
    let pendingNewSessionInheritTail = null;
    let clearStage = 0;
    let clearStage4UnlockTimer = null;
    let clearStage4SecondsLeft = 0;
    let preClearBackupMeta = null;
    let latestClearedBackupMeta = null;

    function createClientEventId() {
      if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return "wc_" + crypto.randomUUID();
      }
      return "wc_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
    }

    function isNearBottom(threshold = 80) {
      return chatList.scrollHeight - chatList.scrollTop - chatList.clientHeight <= threshold;
    }

    function showNewMsgJumpBtn() {
      newMsgJumpBtn.classList.add("show");
    }

    function hideNewMsgJumpBtn() {
      newMsgJumpBtn.classList.remove("show");
    }

    function scrollToBottomInstant() {
      chatList.scrollTop = chatList.scrollHeight;
      hideNewMsgJumpBtn();
    }

    newMsgJumpBtn.addEventListener("click", scrollToBottomInstant);
    chatList.addEventListener("scroll", () => {
      if (isNearBottom(80)) {
        hideNewMsgJumpBtn();
      }
    });

    function authHeaders(extra = {}) {
      const headers = { ...extra };
      if (token) headers.Authorization = "Bearer " + token;
      return headers;
    }

    function apiFetch(url, opts = {}) {
      return fetch(url, {
        credentials: "same-origin",
        ...opts,
        headers: authHeaders(opts.headers || {}),
      });
    }

    const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

    // 按北京时间（Asia/Shanghai, UTC+8）格式化消息时间：HH:MM 与完整 YYYY-MM-DD HH:MM:SS
    function formatBeijingMessageTime(ts) {
      const n = Number(ts);
      if (!Number.isFinite(n) || n <= 0) return null;
      const d = new Date(n + BEIJING_OFFSET_MS);
      if (Number.isNaN(d.getTime())) return null;
      const yyyy = String(d.getUTCFullYear());
      const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
      const dd = String(d.getUTCDate()).padStart(2, "0");
      const hh = String(d.getUTCHours()).padStart(2, "0");
      const mi = String(d.getUTCMinutes()).padStart(2, "0");
      const ss = String(d.getUTCSeconds()).padStart(2, "0");
      const dateKey = yyyy + "-" + mm + "-" + dd;
      return {
        dateKey,
        hhmm: hh + ":" + mi,
        full: dateKey + " " + hh + ":" + mi + ":" + ss,
        iso: dateKey + "T" + hh + ":" + mi + ":" + ss + "+08:00",
      };
    }

    function formatClock(ts) {
      if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      const now = new Date();
      const sameDay =
        d.getFullYear() === now.getFullYear() &&
        d.getMonth() === now.getMonth() &&
        d.getDate() === now.getDate();
      if (sameDay) return hh + ":" + mm;
      return (d.getMonth() + 1) + "/" + d.getDate() + " " + hh + ":" + mm;
    }

    function formatCountdown(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      if (s <= 0) return "即将唤醒";
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = s % 60;
      if (h > 0) return h + "时 " + String(m).padStart(2, "0") + "分";
      if (m > 0) return m + "分 " + String(r).padStart(2, "0") + "秒";
      return r + "秒";
    }

    function formatBubbleDuration(sec) {
      const n = Math.round(Number(sec) || 0);
      if (n <= 0) return "";
      const m = Math.floor(n / 60);
      const s = n % 60;
      return m + ":" + String(s).padStart(2, "0");
    }

    function formatBytes(n) {
      const num = Number(n) || 0;
      if (num < 1024) return num + " B";
      if (num < 1024 * 1024) return (num / 1024).toFixed(1) + " KB";
      return (num / (1024 * 1024)).toFixed(2) + " MB";
    }

    function translateWakeAction(action) {
      const map = {
        SPEAK: "主动开口",
        LEAVE_NOTE: "记下念头",
        SILENT: "静默观察",
        SKIP_QUIET_HOURS: "夜间静默",
        SKIP_SLEEP_LOCK: "晚安锁跳过",
        SKIP_CHAT_COLLISION: "聊天中跳过",
        SKIP_COOLDOWN: "冷却跳过",
        SKIP_UNREAD_LOCK: "未读防连发",
        SKIP_DAILY_CAP: "达今日上限",
        SKIP_DISABLED: "已关闭",
        BLOCKED_WORDING: "红线拦截",
        BLOCKED_EMPTY: "空正文拦截",
        DELIVERY_FAILED: "投递失败",
        NO_CALLBACK: "无投递回调",
        PARSE_ERROR: "解析失败",
        ERROR: "异常",
      };
      return map[action] || action || "尚无记录";
    }

    function translateWakeOutcome(outcome, fallbackAction) {
      const key = String(outcome || "").trim().toLowerCase();
      const map = {
        silent: "静默",
        note: "留白",
        spoken: "已开口",
        chat_collision_skip: "聊天中跳过",
        cooldown_skip: "冷却跳过",
        quiet_skip: "静默时段跳过",
        unread_skip: "未读锁跳过",
        yield_important: "让路重要排期",
        blocked_wording: "红线拦截",
        blocked_empty: "空正文拦截",
        delivery_failed: "投递失败",
        no_callback: "无投递回调",
        parse_error: "解析失败",
        error: "异常",
      };
      if (key && map[key]) return map[key];
      return translateWakeAction(fallbackAction);
    }

    function formatWakeReasonLine(wake) {
      const raw = String(wake?.interceptReason || "").trim();
      if (!raw || raw === "无") return "";
      return raw.replace(/(?:冷却跳过|冷却)$/, "").trim() || raw;
    }

    function formatWakeDeliveryIssue(wake, includeDisabled) {
      const delivery = wake?.lastWakeDelivery;
      if (delivery && typeof delivery === "object") {
        const reasonMap = {
          no_last_chat_id: "无 lastChatId",
          channel_not_ready: "通道未就绪",
          channel_disabled: "通道未启用",
          empty_or_silent: "内容为空",
          broadcast_skipped: "广播未送达",
        };
        const parts = [];
        const entries = [
          ["WebChat", delivery.webchat],
          ["飞书", delivery.feishu],
        ];
        for (const [label, item] of entries) {
          if (!item || item.status === "sent") continue;
          if (!includeDisabled && item.status === "skipped" && item.reason === "channel_disabled") {
            continue;
          }
          const stLabel = item.status === "failed" ? "失败" : "跳过";
          const rawReason = String(item.reason || "").trim();
          const rLabel = reasonMap[rawReason] || rawReason;
          parts.push(rLabel ? label + stLabel + "：" + rLabel : label + stLabel);
        }
        return parts.join("；");
      }
      const fallback = String(wake?.lastWakeDeliverySummary || "").trim();
      if (fallback && /跳过|失败/.test(fallback)) return fallback;
      return "";
    }

    function resolveWakeDisplayState(wake) {
      const rawReason = String(wake?.interceptReason || "").trim();
      const cleanReason = formatWakeReasonLine(wake);
      const lastAction = String(wake?.lastAction || "").trim();
      const lastOutcome = String(wake?.lastWakeOutcome || "").trim().toLowerCase();
      let actLabel = translateWakeOutcome(lastOutcome, lastAction);
      if (lastOutcome === "spoken" || lastAction === "SPEAK") {
        const partialIssue = formatWakeDeliveryIssue(wake, false);
        if (partialIssue) {
          actLabel = actLabel + "（" + partialIssue + "）";
        }
      } else if (lastOutcome === "delivery_failed" || lastAction === "DELIVERY_FAILED") {
        const failIssue = formatWakeDeliveryIssue(wake, true);
        if (failIssue) {
          actLabel = actLabel + "（" + failIssue + "）";
        }
      }
      const lastSource = String(wake?.lastWakeSource || "").trim().toLowerCase();
      const lastSourceLabel =
        lastSource === "self" ? "她自排" : lastSource === "auto" ? "自动节奏" : "";
      const actWithSource =
        actLabel && actLabel !== "尚无记录" && lastSourceLabel
          ? actLabel + " · " + lastSourceLabel
          : actLabel;
      const isCooldownSkip =
        wake?.schedulerState === "quiet_cooldown" &&
        /冷却/.test(rawReason) &&
        !/夜间静默|晚安睡眠锁|今日主动上限/.test(rawReason);

      if (isCooldownSkip) {
        const isRedundantAction =
          (!lastAction && !lastOutcome) ||
          lastAction === "SKIP_COOLDOWN" ||
          lastAction === "SKIP_UNREAD_LOCK" ||
          lastOutcome === "cooldown_skip" ||
          lastOutcome === "unread_skip";
        return {
          showStateTag: false,
          stateTagText: "",
          showLastActionRow: !isRedundantAction,
          lastActionText: actWithSource,
          reasonText: cleanReason ? "冷却中 · " + cleanReason : "冷却中",
        };
      }

      return {
        showStateTag: true,
        stateTagText: wake?.schedulerLabel || "未知",
        showLastActionRow: true,
        lastActionText: actWithSource,
        reasonText: cleanReason,
      };
    }

    function resolveWakeWatchdogAlert(wake) {
      const wdStatus = String(
        wake?.watchdogStatus || wake?.watchdog?.status || "healthy"
      ).trim().toLowerCase();
      if (wdStatus !== "stale" && wdStatus !== "error") {
        return { show: false, status: "healthy", text: "" };
      }
      const wdReason = String(
        wake?.watchdogReason || wake?.watchdog?.reason || ""
      ).trim();
      const prefix = wdStatus === "error" ? "自唤醒异常" : "自唤醒停滞";
      return {
        show: true,
        status: wdStatus,
        text: wdReason ? prefix + " · " + wdReason : prefix + " · 请检查后台日志",
      };
    }

    function resolveLorebookDisplay(lorebook) {
      const active = Array.isArray(lorebook?.active) ? lorebook.active : [];
      if (active.length === 0) {
        return { mounted: false, items: [], emptyText: "当前未挂载" };
      }
      const items = active.map((entry) => {
        const id = String(entry?.id || "").trim();
        const title = String(entry?.title || id || "未命名条目").trim();
        const label = id && title !== id ? title + "（" + id + "）" : title;
        const kw = String(entry?.matchedKeyword || "").trim();
        const reason = String(entry?.reason || (kw ? "命中「" + kw + "」" : "")).trim();
        return { id, title, label, matchedKeyword: kw, reason };
      });
      return { mounted: true, items, emptyText: "" };
    }

    /* ── 抽屉与浮层交互（桌面与移动端默认均收起；支持「状态|能力」二段切换与抽屉内二级子页） ── */
    const drawerTabBtnStatus = document.getElementById("drawerTabBtnStatus");
    const drawerTabBtnCapabilities = document.getElementById("drawerTabBtnCapabilities");
    const drawerTabStatus = document.getElementById("drawerTabStatus");
    const drawerTabCapabilities = document.getElementById("drawerTabCapabilities");
    const capMainListView = document.getElementById("capMainListView");
    const verbalHabitsSummarySub = document.getElementById("verbalHabitsSummarySub");
    const imageGenSummarySub = document.getElementById("imageGenSummarySub");
    const workspaceIoSummarySub = document.getElementById("workspaceIoSummarySub");
    const cleanupWorkspaceIoBtn = document.getElementById("cleanupWorkspaceIoBtn");
    const workspaceIoMsg = document.getElementById("workspaceIoMsg");
    const wsioPackedList = document.getElementById("wsioPackedList");
    const wsioUnpackedList = document.getElementById("wsioUnpackedList");
    const wsioInboundList = document.getElementById("wsioInboundList");

    let activeDrawerTab = "status";
    let activeCapSubpage = null;

    function openCapSubpage(subpageName) {
      activeCapSubpage = subpageName || null;
      if (capMainListView) {
        capMainListView.style.display = activeCapSubpage ? "none" : "flex";
      }
      const subpages = consolePane.querySelectorAll(".drawer-subpage");
      for (const sp of subpages) {
        sp.classList.toggle("active", Boolean(activeCapSubpage) && sp.dataset.subpage === activeCapSubpage);
      }
      if (activeCapSubpage === "workspaceIo") {
        loadWorkspaceIo();
      } else if (activeCapSubpage === "verbalHabits") {
        loadVerbalHabits();
      } else if (activeCapSubpage === "imageGen") {
        loadImageGenSettings();
      } else if (activeCapSubpage === "tts") {
        loadTtsSettings();
      }
    }

    function switchDrawerTab(tabName) {
      activeDrawerTab = tabName === "capabilities" ? "capabilities" : "status";
      if (drawerTabBtnStatus) {
        const isSt = activeDrawerTab === "status";
        drawerTabBtnStatus.classList.toggle("active", isSt);
        drawerTabBtnStatus.setAttribute("aria-selected", isSt ? "true" : "false");
      }
      if (drawerTabBtnCapabilities) {
        const isCap = activeDrawerTab === "capabilities";
        drawerTabBtnCapabilities.classList.toggle("active", isCap);
        drawerTabBtnCapabilities.setAttribute("aria-selected", isCap ? "true" : "false");
      }
      if (drawerTabStatus) drawerTabStatus.classList.toggle("active", activeDrawerTab === "status");
      if (drawerTabCapabilities) drawerTabCapabilities.classList.toggle("active", activeDrawerTab === "capabilities");
      if (activeDrawerTab === "status") {
        openCapSubpage(null);
      } else if (activeDrawerTab === "capabilities" && !activeCapSubpage) {
        loadWorkspaceIo();
      }
      consolePane.scrollTop = 0;
    }

    drawerTabBtnStatus?.addEventListener("click", () => switchDrawerTab("status"));
    drawerTabBtnCapabilities?.addEventListener("click", () => switchDrawerTab("capabilities"));
    for (const btn of consolePane.querySelectorAll("[data-open-subpage]")) {
      btn.addEventListener("click", () => {
        if (activeDrawerTab !== "capabilities") switchDrawerTab("capabilities");
        openCapSubpage(btn.getAttribute("data-open-subpage"));
      });
    }
    for (const backBtn of consolePane.querySelectorAll("[data-back-cap-list]")) {
      backBtn.addEventListener("click", () => openCapSubpage(null));
    }

    function setDrawerOpen(open) {
      consolePane.classList.toggle("collapsed", !open);
      consoleBackdrop.classList.toggle("show", open);
      toggleConsoleBtn.classList.toggle("active", open);
    }

    toggleConsoleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      closePopovers();
      setDrawerOpen(consolePane.classList.contains("collapsed"));
    });
    closeConsoleBtn.addEventListener("click", () => setDrawerOpen(false));
    consoleBackdrop.addEventListener("click", () => setDrawerOpen(false));

    function closePopovers() {
      moreMenuPopover.classList.remove("show");
      plusMenuPopover.classList.remove("show");
    }

    moreMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willShow = !moreMenuPopover.classList.contains("show");
      closePopovers();
      moreMenuPopover.classList.toggle("show", willShow);
    });

    plusMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const willShow = !plusMenuPopover.classList.contains("show");
      closePopovers();
      plusMenuPopover.classList.toggle("show", willShow);
    });

    document.addEventListener("click", (e) => {
      if (!moreMenuPopover.contains(e.target) && e.target !== moreMenuBtn) {
        moreMenuPopover.classList.remove("show");
      }
      if (!plusMenuPopover.contains(e.target) && e.target !== plusMenuBtn) {
        plusMenuPopover.classList.remove("show");
      }
    });

    document.addEventListener("keydown", (e) => {
      if (clearHistoryOverlay.classList.contains("show")) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeClearHistoryModal();
          return;
        }
        // 严禁按 Enter 键一路确认穿四层
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ".") {
        e.preventDefault();
        setDrawerOpen(consolePane.classList.contains("collapsed"));
      } else if (e.key === "Escape") {
        closePopovers();
        if (imgLightboxOverlay && imgLightboxOverlay.classList.contains("show")) {
          imgLightboxOverlay.classList.remove("show");
          if (imgLightboxTarget) imgLightboxTarget.src = "";
          return;
        }
        if (!consolePane.classList.contains("collapsed")) setDrawerOpen(false);
        if (booksDrawerBackdrop.classList.contains("show")) booksDrawerBackdrop.classList.remove("show");
        if (sessionConfirmOverlay.classList.contains("show")) closeSessionConfirmModal();
        if (clearBackupCardOverlay.classList.contains("show")) closeClearBackupCard();
        if (authenticated && authOverlay.classList.contains("show")) authOverlay.classList.remove("show");
      }
    });

    function setSessionActionDisabled(disabled) {
      newTailSessionBtn.disabled = disabled;
      newBlankSessionBtn.disabled = disabled;
      clearSessionBtn.disabled = disabled;
      imageBtn.disabled = disabled;
      fileBtn.disabled = disabled;
      stickerBtn.disabled = disabled;
      plusMenuBtn.disabled = disabled;
      micBtn.disabled = disabled && !mediaRecorder;
    }

    /* ── 鉴权弹窗与持久化 Cookie 登录/登出 ───────────────── */
    function openAuthModal(forceRequired) {
      authErrorText.classList.remove("show");
      authErrorText.textContent = "";
      tokenInput.value = "";
      closeAuthModalBtn.style.display = forceRequired ? "none" : "inline-flex";
      logoutBtn.style.display = authenticated ? "inline-flex" : "none";
      if (authenticated && currentAuthInfo) {
        authCurrentInfo.classList.add("show");
        authCurrentInfo.textContent =
          currentAuthInfo.authType === "device" && currentAuthInfo.device
            ? "当前登录：设备令牌 · " + currentAuthInfo.device.name + "（" + currentAuthInfo.device.id + "）"
            : "当前登录：主令牌（WEBCHAT_TOKEN）";
      } else {
        authCurrentInfo.classList.remove("show");
      }
      authOverlay.classList.add("show");
      setTimeout(() => tokenInput.focus(), 40);
    }

    async function submitLogin() {
      const candidate = tokenInput.value.trim();
      if (!candidate) {
        authErrorText.textContent = "请先输入主令牌或设备令牌。";
        authErrorText.classList.add("show");
        return;
      }
      saveTokenBtn.disabled = true;
      authErrorText.classList.remove("show");
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token: candidate }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          authErrorText.textContent = data.error || "令牌无效或已被吊销，请重新确认。";
          authErrorText.classList.add("show");
          return;
        }
        // 已写入 90 天 HttpOnly Cookie，清空明文 localStorage 避免多余暴露
        token = "";
        localStorage.removeItem(TOKEN_KEY);
        authenticated = true;
        currentAuthInfo = { authType: data.authType, device: data.device || null };
        authOverlay.classList.remove("show");
        await loadHistory();
      } catch {
        authErrorText.textContent = "无法连接服务，请稍后重试。";
        authErrorText.classList.add("show");
      } finally {
        saveTokenBtn.disabled = false;
      }
    }

    async function handleLogout() {
      try {
        await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
      } catch {
        // ignore
      }
      token = "";
      localStorage.removeItem(TOKEN_KEY);
      authenticated = false;
      currentAuthInfo = null;
      closeRealtimeStream();
      stopFallbackPolling();
      currentSessionId = null;
      lastRenderedMessageId = 0;
      renderedMessageIds.clear();
      renderedEventRoles.clear();
      chatList.innerHTML = "";
      dot.className = "dot";
      topStatusText.textContent = "未连接";
      setSessionActionDisabled(true);
      openAuthModal(true);
    }

    tokenBtn.addEventListener("click", () => {
      closePopovers();
      openAuthModal(!authenticated);
    });
    closeAuthModalBtn.addEventListener("click", () => authOverlay.classList.remove("show"));
    saveTokenBtn.addEventListener("click", submitLogin);
    logoutBtn.addEventListener("click", handleLogout);
    tokenInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitLogin();
      }
    });

    /* ── 文本排版与历史附件占位美化 ───────────────────────── */
    function buildHintSvg(kind) {
      if (kind === "image") {
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M21 15l-5-5L5 20"/></svg>';
      }
      if (kind === "sticker") {
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>';
      }
      if (kind === "voice") {
        return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="11" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
      }
      return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
    }

    function classifyAttachmentHintInner(inner) {
      const clean = String(inner || "").trim();
      if (!clean) return null;
      if (/^图片/.test(clean) || /张图片/.test(clean) || /发了.*图片/.test(clean)) {
        return { kind: "image", label: clean.replace(/^用户发了\\s*/, "已发送") };
      }
      if (/^表情包/.test(clean) || /^sticker[:：]/i.test(clean)) {
        return { kind: "sticker", label: clean.replace(/^sticker[:：]\\s*/i, "表情包 · ") };
      }
      if (/^用户发来了文件/.test(clean) || /^文件[:：]/.test(clean)) {
        return { kind: "file", label: clean.replace(/^用户发来了/, "") };
      }
      if (/^语音/.test(clean)) {
        return { kind: "voice", label: clean };
      }
      return null;
    }

    function extractLeadingAttachmentHints(line) {
      let rest = String(line || "");
      const hints = [];
      while (true) {
        const match = rest.match(/^\\s*\\[([^\\]]+)\\]\\s*/);
        if (!match) break;
        const hint = classifyAttachmentHintInner(match[1]);
        if (!hint) break;
        hints.push(hint);
        rest = rest.slice(match[0].length);
      }
      return { hints, restText: rest };
    }

    const GENERATED_IMG_MARKER_RE = /^\\[生成图片：(\\/api\\/attachments\\/generated\\/[A-Za-z0-9._%-]+)\\]$/;

    function extractPersistedGeneratedImages(rawText) {
      const lines = String(rawText || "").split(/\\r?\\n/);
      const imageUrls = [];
      const keptLines = [];
      for (const line of lines) {
        const m = line.trim().match(GENERATED_IMG_MARKER_RE);
        if (m && m[1]) {
          imageUrls.push(m[1]);
        } else {
          keptLines.push(line);
        }
      }
      return {
        cleanText: keptLines.join("\\n").trim(),
        imageUrls,
      };
    }

    function isActionSticker(action) {
      if (!action || typeof action !== "object") return false;
      if (action.isGeneratedImage === true || action.mediaKind === "image") return false;
      if (String(action.imageUrl || "").startsWith("/api/attachments/generated/")) return false;
      if (action.isSticker === true || action.stickerName) return true;
      return !action.text;
    }

    function renderFormattedText(container, rawText) {
      container.innerHTML = "";
      const text = String(rawText || "");
      if (!text) return;

      const blocks = text.split(/\\r?\\n\\s*\\r?\\n/);
      for (const block of blocks) {
        const lines = block.split(/\\r?\\n/);
        let pendingTextLines = [];

        const flushTextParagraph = () => {
          if (pendingTextLines.length === 0) return;
          const p = document.createElement("p");
          pendingTextLines.forEach((ln, idx) => {
            if (idx > 0) p.appendChild(document.createElement("br"));
            p.appendChild(document.createTextNode(ln));
          });
          container.appendChild(p);
          pendingTextLines = [];
        };

        for (const line of lines) {
          const { hints, restText } = extractLeadingAttachmentHints(line);
          if (hints.length > 0) {
            flushTextParagraph();
            for (const hint of hints) {
              const row = document.createElement("div");
              row.className = "attachment-hint-row";
              row.innerHTML = buildHintSvg(hint.kind);
              const span = document.createElement("span");
              span.textContent = hint.label;
              row.appendChild(span);
              container.appendChild(row);
            }
            if (restText.trim()) {
              pendingTextLines.push(restText);
            }
          } else {
            pendingTextLines.push(line);
          }
        }
        flushTextParagraph();
      }
    }

    /* ── 单轮管线回执折叠条 ────────────────────────────────── */
    function resolveOutboundCleaningDisplay(cln) {
      const c = cln && typeof cln === "object" ? cln : {};
      const rawLen = c.rawLength ?? 0;
      const cleanLen = c.cleanLength ?? 0;
      const hadThinking = Boolean(c.hadThinking);
      const hadToolCallMarkup = Boolean(c.hadToolCallMarkup);
      const ranToolLoop = Boolean(c.ranToolLoop);
      const hadStickerTag = Boolean(c.hadStickerTag);
      const hadVoiceTag = Boolean(c.hadVoiceTag);

      const tags = [];
      if (hadThinking) tags.push("思考已剥离");
      if (hadToolCallMarkup) tags.push("查阅标记已清洗");
      if (hadStickerTag) tags.push("表情标记");
      if (hadVoiceTag) tags.push("语音标记");

      const hasCleaning =
        hadThinking ||
        hadToolCallMarkup ||
        hadStickerTag ||
        hadVoiceTag ||
        rawLen !== cleanLen;

      if (hasCleaning) {
        const detailTag = tags.length > 0 ? tags.join("、") : "内容已清洗";
        return {
          summaryLabel: detailTag,
          detailText: rawLen + " → " + cleanLen + " 字（" + detailTag + "）",
          drawerText: rawLen + " → " + cleanLen + " 字（" + detailTag + "）",
        };
      }
      if (ranToolLoop) {
        return {
          summaryLabel: "原文直出（含查阅）",
          detailText: "原文直出（含查阅） · " + cleanLen + " 字",
          drawerText: "原文直出（含查阅） · " + cleanLen + " 字",
        };
      }
      return {
        summaryLabel: "原文直出",
        detailText: "原文直出 · " + cleanLen + " 字",
        drawerText: "原文直出 · " + cleanLen + " 字",
      };
    }

    function upsertDiagnosticsItem(diag) {
      if (!diag || typeof diag !== "object") return diagnosticsList;
      const evId = diag.eventId ? String(diag.eventId) : "";
      if (evId) {
        const prev = diagnosticsByEventId.get(evId);
        const merged = prev ? Object.assign({}, prev, diag) : diag;
        diagnosticsByEventId.set(evId, merged);
        const idx = diagnosticsList.findIndex((item) => item && item.eventId === evId);
        if (idx >= 0) {
          diagnosticsList[idx] = merged;
        } else {
          diagnosticsList.push(merged);
        }
      } else {
        diagnosticsList.push(diag);
      }
      if (diagnosticsList.length > 50) {
        const dropped = diagnosticsList.splice(0, diagnosticsList.length - 50);
        for (const item of dropped) {
          if (item && item.eventId && !diagnosticsList.some((x) => x && x.eventId === item.eventId)) {
            diagnosticsByEventId.delete(item.eventId);
          }
        }
      }
      return diagnosticsList;
    }

    function createReceiptDetails(diag) {
      if (!diag || typeof diag !== "object") return null;
      const details = document.createElement("details");
      details.className = "turn-receipt";
      const summary = document.createElement("summary");

      const stk = diag.sticker || {};
      const cln = diag.outboundCleaning || {};
      const aud = diag.inboundAudio || {};
      const cnt = diag.promptCharCounts || {};

      let stkLabel = "未发表情包";
      if (stk.requested) {
        stkLabel = stk.whitelistHit
          ? (stk.delivered === false ? "表情包未送达" : "表情包「" + stk.requested + "」")
          : "表情包未命中";
      }

      const cleanDisplay = resolveOutboundCleaningDisplay(cln);
      summary.textContent = "本轮回执 · " + stkLabel + " · " + cleanDisplay.summaryLabel;
      details.appendChild(summary);

      const body = document.createElement("div");
      body.className = "receipt-body";

      const addKv = (label, val) => {
        const box = document.createElement("div");
        const l = document.createElement("span");
        l.className = "receipt-kv-label";
        l.textContent = label;
        const v = document.createElement("span");
        v.className = "receipt-kv-val";
        v.textContent = val;
        box.appendChild(l);
        box.appendChild(v);
        body.appendChild(box);
      };

      addKv("表情包核验", stkLabel + (stk.reason ? "（" + stk.reason + "）" : ""));
      addKv("出站清洗", cleanDisplay.detailText);
      addKv(
        "语音声学参数",
        aud.acousticNote ||
          (Array.isArray(aud.acousticFeatures) && aud.acousticFeatures.length > 0
            ? aud.acousticFeatures.join("、")
            : "无入站语音")
      );
      addKv(
        "上下文分布（字）",
        "人设 " + (cnt.personaStaticChars || 0) +
        " · 记忆 " + (cnt.memoryChars || 0) +
        " · 注入 " + (cnt.externalInjectChars || 0) +
        " · 历史 " + (cnt.historyChars || 0)
      );

      details.appendChild(body);
      return details;
    }

    function insertDateDividerBefore(ts, beforeEl) {
      const info = formatBeijingMessageTime(ts);
      if (!info) return null;
      if (lastRenderedDateKey && info.dateKey !== lastRenderedDateKey) {
        const divider = document.createElement("div");
        divider.className = "msg-date-divider";
        divider.dataset.dateKey = info.dateKey;
        const label = document.createElement("span");
        label.textContent = info.dateKey;
        divider.appendChild(label);
        if (beforeEl && beforeEl.parentNode === chatList) {
          chatList.insertBefore(divider, beforeEl);
        } else {
          chatList.appendChild(divider);
        }
      }
      lastRenderedDateKey = info.dateKey;
      return info;
    }

    function setMessageTimestamp(row, ts) {
      if (!row) return;
      const info = formatBeijingMessageTime(ts);
      if (!info) return;
      if (!row.dataset.dateKey) {
        if (lastRenderedDateKey && info.dateKey !== lastRenderedDateKey) {
          insertDateDividerBefore(ts, row);
        } else {
          lastRenderedDateKey = info.dateKey;
        }
        row.dataset.dateKey = info.dateKey;
      }
      let timeEl = row.querySelector(".msg-time");
      if (!timeEl) {
        timeEl = document.createElement("time");
        timeEl.className = "msg-time";
        const receipt = row.querySelector(".turn-receipt");
        if (receipt) {
          row.insertBefore(timeEl, receipt);
        } else {
          row.appendChild(timeEl);
        }
      }
      timeEl.dateTime = info.iso;
      timeEl.title = info.full;
      timeEl.textContent = info.hhmm;
    }

    function appendMessage(role, text, opts = {}) {
      const shouldAutoScroll = opts.scroll !== false;
      const wasNearBottom = shouldAutoScroll ? (Boolean(opts.forceScroll) || isNearBottom(80)) : false;

      // 移除空会话提示行
      if (role !== "system-note") {
        const emptyNote = chatList.querySelector('[data-empty-placeholder="1"]');
        if (emptyNote) emptyNote.remove();
      }

      let timeInfo = null;
      if ((role === "user" || role === "assistant") && opts.createdAt) {
        timeInfo = insertDateDividerBefore(opts.createdAt, null);
      }

      const row = document.createElement("div");
      row.className = "msg-row " + role;
      if (timeInfo) {
        row.dataset.dateKey = timeInfo.dateKey;
      }
      if (opts.messageId) {
        row.dataset.messageId = String(opts.messageId);
        renderedMessageIds.add(Number(opts.messageId));
        if (Number(opts.messageId) > lastRenderedMessageId) {
          lastRenderedMessageId = Number(opts.messageId);
        }
      }
      if (opts.eventId) {
        row.dataset.eventId = String(opts.eventId);
        if (role === "user" || role === "assistant") {
          renderedEventRoles.add(String(opts.eventId) + ":" + role);
        }
      }
      if (opts.isEmptyPlaceholder) {
        row.dataset.emptyPlaceholder = "1";
      }

      const bubble = document.createElement("div");
      bubble.className = "msg " + role + (opts.stickerOnly ? " sticker-bubble" : "");
      let persistedGenImgUrls = [];
      if (text) {
        if (role === "system-note") {
          bubble.textContent = text;
        } else if (typeof extractPersistedGeneratedImages === "function") {
          const parsedGen = extractPersistedGeneratedImages(text);
          persistedGenImgUrls = parsedGen.imageUrls;
          if (parsedGen.cleanText) {
            renderFormattedText(bubble, parsedGen.cleanText);
          }
        } else {
          renderFormattedText(bubble, text);
        }
      }
      if (persistedGenImgUrls.length > 0 && typeof appendAuthImageToBubble === "function") {
        for (const genUrl of persistedGenImgUrls) {
          void appendAuthImageToBubble(bubble, genUrl, false);
        }
      }
      row.appendChild(bubble);

      if (timeInfo) {
        const timeEl = document.createElement("time");
        timeEl.className = "msg-time";
        timeEl.dateTime = timeInfo.iso;
        timeEl.title = timeInfo.full;
        timeEl.textContent = timeInfo.hhmm;
        row.appendChild(timeEl);
      }

      if (role === "assistant" && opts.diagnostics) {
        const receipt = createReceiptDetails(opts.diagnostics);
        if (receipt) row.appendChild(receipt);
      }

      chatList.appendChild(row);
      if (shouldAutoScroll) {
        if (wasNearBottom) {
          scrollToBottomInstant();
        } else if (role !== "system-note") {
          showNewMsgJumpBtn();
        }
      }
      return { row, bubble };
    }

    function attachReceiptToRow(row, diag) {
      if (!row || !diag) return;
      const wasNearBottom = isNearBottom(80);
      const existing = row.querySelector(".turn-receipt");
      if (existing) existing.remove();
      const receipt = createReceiptDetails(diag);
      if (receipt) row.appendChild(receipt);
      if (wasNearBottom) {
        scrollToBottomInstant();
      }
    }

    async function fetchAuthBlobUrl(apiPath) {
      const res = await apiFetch(apiPath);
      if (!res.ok) throw new Error("HTTP " + res.status);
      const blob = await res.blob();
      return URL.createObjectURL(blob);
    }

    async function renderVoiceBubble(bubble, audioUrl, captionText, extra = {}) {
      bubble.textContent = "";
      const wrap = document.createElement("div");
      wrap.className = "voice-bubble";

      const row = document.createElement("div");
      row.className = "voice-row";

      const playBtn = document.createElement("button");
      playBtn.type = "button";
      playBtn.className = "voice-play-btn";
      playBtn.textContent = "▶";
      row.appendChild(playBtn);

      const wave = document.createElement("div");
      wave.className = "voice-wave";
      const heights = [7, 13, 18, 11, 15, 19, 12, 17, 9, 14, 18, 10, 13, 8];
      for (const h of heights) {
        const bar = document.createElement("span");
        bar.style.height = h + "px";
        wave.appendChild(bar);
      }
      row.appendChild(wave);

      const durBadge = document.createElement("span");
      durBadge.className = "voice-duration-badge";
      const initDur = formatBubbleDuration(extra.durationSec);
      durBadge.textContent = initDur || "语音";
      row.appendChild(durBadge);

      const audioEl = document.createElement("audio");
      audioEl.preload = "metadata";
      audioEl.style.display = "none";

      let objectUrl = "";
      playBtn.addEventListener("click", async () => {
        try {
          if (!objectUrl && audioUrl) {
            playBtn.textContent = "…";
            objectUrl = await fetchAuthBlobUrl(audioUrl);
            audioEl.src = objectUrl;
          }
          if (audioEl.paused) {
            await audioEl.play();
          } else {
            audioEl.pause();
          }
        } catch {
          playBtn.textContent = "!";
        }
      });

      audioEl.addEventListener("loadedmetadata", () => {
        if (!initDur && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
          durBadge.textContent = formatBubbleDuration(audioEl.duration);
        }
      });
      audioEl.addEventListener("play", () => {
        playBtn.textContent = "❚❚";
        wave.classList.add("playing");
      });
      audioEl.addEventListener("pause", () => {
        playBtn.textContent = "▶";
        wave.classList.remove("playing");
      });
      audioEl.addEventListener("ended", () => {
        playBtn.textContent = "▶";
        wave.classList.remove("playing");
      });

      wrap.appendChild(row);
      wrap.appendChild(audioEl);

      if (captionText) {
        const cap = document.createElement("div");
        cap.className = "voice-caption";
        cap.textContent = captionText;
        wrap.appendChild(cap);
      }
      if (extra.acousticNote) {
        const tone = document.createElement("span");
        tone.className = "voice-tone-badge";
        tone.textContent = extra.acousticNote;
        wrap.appendChild(tone);
      }
      bubble.appendChild(wrap);
    }

    if (imgLightboxOverlay) {
      imgLightboxOverlay.addEventListener("click", (e) => {
        if (e.target === imgLightboxOverlay) {
          imgLightboxOverlay.classList.remove("show");
          if (imgLightboxTarget) imgLightboxTarget.src = "";
        }
      });
    }

    async function appendAuthImageToBubble(bubble, apiUrl, isSticker) {
      try {
        const wasNearBottom = isNearBottom(80);
        const objUrl = await fetchAuthBlobUrl(apiUrl);
        const img = document.createElement("img");
        img.src = objUrl;
        img.className = isSticker ? "msg-sticker-img" : "msg-generated-img";
        img.alt = isSticker ? "表情包" : "生成的图片";
        if (!isSticker) {
          img.title = "点击查看大图";
          img.addEventListener("click", () => {
            if (imgLightboxOverlay && imgLightboxTarget) {
              imgLightboxTarget.src = objUrl;
              imgLightboxOverlay.classList.add("show");
            }
          });
        }
        bubble.appendChild(img);
        if (wasNearBottom) scrollToBottomInstant();
      } catch {
        // ignore image load failure
      }
    }

    function appendOutputFileCard(bubble, fileInfo) {
      const card = document.createElement("a");
      card.className = "file-card";
      card.href = "#";
      card.innerHTML =
        buildHintSvg("file") +
        '<div><div>' + String(fileInfo.fileName || "结果文件").replace(/</g, "&lt;") + '</div>' +
        '<div class="file-card-meta">点击下载' + (fileInfo.size ? " · " + formatBytes(fileInfo.size) : "") + '</div></div>';
      card.addEventListener("click", async (e) => {
        e.preventDefault();
        try {
          const blobUrl = await fetchAuthBlobUrl(fileInfo.fileUrl);
          const a = document.createElement("a");
          a.href = blobUrl;
          a.download = fileInfo.fileName || "download";
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
        } catch {
          appendMessage("system-note", "文件下载失败，请检查登录状态。");
        }
      });
      bubble.appendChild(card);
    }

    /* ── 顶栏简短人话状态 & 抽屉遥测渲染 ───────────────────── */
    function updateTopStatusFromTelemetry(data) {
      const wake = data?.wake || {};
      const ch = data?.channels || {};
      const allLights = [ch.feishu, ch.memory, ch.stt, ch.tts, ch.cdp].filter(Boolean);
      const wdAlert = resolveWakeWatchdogAlert(wake);
      hasChannelAnomaly =
        allLights.some((it) => it.status === "offline" || it.status === "degraded") ||
        wdAlert.show;

      drawerAlertDot.classList.toggle("show", hasChannelAnomaly);
      if (hasChannelAnomaly) {
        dot.className = "dot warn";
      } else if (authenticated) {
        dot.className = "dot ok";
      }

      const nextClock = formatClock(wake.nextWakeAt);
      let phrase = "在线";
      if (!wake.enabled) {
        phrase = "在线 · 随时可聊";
      } else if (wdAlert.show) {
        phrase = wdAlert.status === "error" ? "自唤醒异常 · 请查看状态" : "自唤醒停滞 · 请查看状态";
      } else if (wake.schedulerState === "error") {
        phrase = "自唤醒超时 · 请查看状态";
      } else if (wake.schedulerState === "quiet_cooldown") {
        phrase = nextClock ? "冷却中 · 下次 " + nextClock : "静默冷却中";
      } else {
        phrase = nextClock ? "运行中 · 下次 " + nextClock : "在线 · 随时可聊";
      }

      if (hasChannelAnomaly) {
        phrase += " · 有通道异常";
      }
      topStatusText.textContent = phrase;
      topStatusText.classList.toggle("warn", hasChannelAnomaly || wake.schedulerState === "error");
    }

    function renderTelemetry(data) {
      if (!data || !data.ok) return;
      updateTopStatusFromTelemetry(data);

      // 1. 醒来节奏
      const wake = data.wake || {};
      const wakeDisplay = resolveWakeDisplayState(wake);
      wakeLamp.className = "breath-lamp " + (wake.schedulerState || "disabled");
      wakeStateTag.style.display = wakeDisplay.showStateTag ? "" : "none";
      wakeStateTag.textContent = wakeDisplay.stateTagText;
      nextWakeTargetMs = wake.nextWakeAt || 0;
      nextWakeSourceLabel = wake.nextWakeSource === "self" ? "她自排" : "自动节奏";
      const nextClock = formatClock(wake.nextWakeAt);
      if (wake.enabled && nextWakeTargetMs > Date.now()) {
        wakeNextVal.textContent =
          (nextClock ? nextClock + " · " : "") +
          formatCountdown((nextWakeTargetMs - Date.now()) / 1000) +
          " · " +
          nextWakeSourceLabel;
      } else if (wake.enabled) {
        wakeNextVal.textContent =
          (nextClock || "等待调度") + " · " + nextWakeSourceLabel;
      } else {
        wakeNextVal.textContent = "已关闭";
      }

      const lastWakeClock = formatClock(wake.lastWakeAt);
      if (wakeLastAtVal) {
        wakeLastAtVal.textContent = lastWakeClock || "尚无记录";
      }

      wakeLastActionRow.style.display = wakeDisplay.showLastActionRow ? "" : "none";
      wakeLastActionVal.textContent = wakeDisplay.lastActionText;

      if (wakeToolCallsRow && wakeToolCallsVal) {
        const latestEventTools =
          Array.isArray(wake.recentEvents) && wake.recentEvents.length > 0
            ? wake.recentEvents[wake.recentEvents.length - 1]?.toolCalls
            : [];
        const toolList =
          Array.isArray(wake.lastWakeToolCalls) && wake.lastWakeToolCalls.length > 0
            ? wake.lastWakeToolCalls
            : Array.isArray(latestEventTools)
              ? latestEventTools
              : [];
        if (toolList.length > 0) {
          wakeToolCallsRow.style.display = "";
          wakeToolCallsVal.textContent = toolList.join(" · ");
        } else {
          wakeToolCallsRow.style.display = "none";
          wakeToolCallsVal.textContent = "无";
        }
      }

      if (wakeQueueVal) {
        const qCount = wake.queuedWakeCount ? 1 : 0;
        const selfClock = wake.customWake?.scheduledAt ? formatClock(wake.customWake.scheduledAt) : "";
        const isImportant = qCount > 0 && wake.customWake?.priority === "important";
        wakeQueueVal.textContent = "";
        wakeQueueVal.appendChild(
          document.createTextNode(
            qCount > 0
              ? "1/1 条" + (selfClock ? " · " + selfClock : "")
              : "0/1 条"
          )
        );
        if (isImportant) {
          const badge = document.createElement("span");
          badge.className = "wake-priority-tag";
          badge.textContent = "重要";
          wakeQueueVal.appendChild(badge);
        }
        wakeQueueVal.title = wake.customWake?.note ? "便签：" + wake.customWake.note : "";
      }

      const cap = Math.max(1, Number(wake.proactiveCapToday || 10));
      const cnt = Math.max(0, Number(wake.proactiveCountToday || 0));
      wakeQuotaVal.textContent = cnt + " / " + cap;
      wakeQuotaBar.style.width = Math.min(100, Math.round((cnt / cap) * 100)) + "%";

      if (wakeDisplay.reasonText) {
        wakeInterceptRow.style.display = "block";
        wakeInterceptVal.textContent = wakeDisplay.reasonText;
        wakeInterceptRow.classList.toggle("alert", wake.schedulerState === "error");
      } else {
        wakeInterceptRow.style.display = "none";
        wakeInterceptVal.textContent = "";
        wakeInterceptRow.classList.remove("alert");
      }

      if (wakeWatchdogAlert && wakeWatchdogAlertText) {
        const wdAlert = resolveWakeWatchdogAlert(wake);
        if (wdAlert.show) {
          wakeWatchdogAlert.style.display = "flex";
          wakeWatchdogAlertText.textContent = wdAlert.text;
        } else {
          wakeWatchdogAlert.style.display = "none";
          wakeWatchdogAlertText.textContent = "";
        }
      }

      // 2. 此刻（只读）
      const comp = data.companion || {};
      const pres = comp.presence || {};
      presenceActivityVal.textContent = pres.activity || "暂未记录此刻状态";
      const presParts = [];
      if (pres.detail) presParts.push(pres.detail);
      if (pres.updatedAt) presParts.push("更新于 " + formatClock(pres.updatedAt));
      presenceMetaVal.textContent = presParts.length > 0 ? presParts.join(" · ") : "自动同步";
      lingeringCountVal.textContent = (comp.activeLingeringNotesCount || 0) + " 条";
      openLoopsCountVal.textContent = (comp.activeOpenLoopsCount || 0) + " 条";

      if (lorebookMountVal) {
        const loreDisplay = resolveLorebookDisplay(data.lorebook);
        lorebookMountVal.innerHTML = "";
        if (!loreDisplay.mounted) {
          lorebookMountVal.textContent = loreDisplay.emptyText;
        } else {
          for (const item of loreDisplay.items) {
            const line = document.createElement("div");
            line.className = "lorebook-mount-item";
            line.title = item.id + (item.matchedKeyword ? " · 关键词：" + item.matchedKeyword : "");
            line.appendChild(document.createTextNode(item.label));
            if (item.reason) {
              const reasonSpan = document.createElement("span");
              reasonSpan.className = "lorebook-mount-reason";
              reasonSpan.textContent = " · " + item.reason;
              line.appendChild(reasonSpan);
            }
            lorebookMountVal.appendChild(line);
          }
        }
      }

      // 3. 连接状态（紧凑圆点网格，含第 5 盏 CDP 浏览器灯）
      const ch = data.channels || {};
      const gridSpecs = [
        { short: "飞书", item: ch.feishu, tech: "飞书长连接" },
        { short: "记忆", item: ch.memory, tech: "xiangchu-mem" },
        { short: "听觉", item: ch.stt, tech: "SenseVoice" },
        { short: "嗓音", item: ch.tts, tech: "Fish Audio" },
        { short: "浏览器", item: ch.cdp, tech: "CDP 浏览器" },
      ];
      channelLightsGrid.innerHTML = "";
      for (const spec of gridSpecs) {
        const item = spec.item || { status: "disabled", statusLabel: "未启用", reason: "" };
        const cell = document.createElement("div");
        cell.className = "channel-cell" + (item.status ? " state-" + item.status : "");
        const extraParts = [];
        if (item.browserVersion) extraParts.push(item.browserVersion);
        if (typeof item.tabCount === "number" && item.status === "online") {
          extraParts.push(item.tabCount + " 个标签页");
        }
        if (item.lastConnectedAt) {
          extraParts.push("最近连通 " + formatClock(item.lastConnectedAt));
        }
        const detailText = extraParts.length > 0 ? extraParts.join(" · ") : (item.reason || "");
        const tip = spec.tech + "：" + (item.statusLabel || "") + (detailText ? " · " + detailText : "");
        cell.title = tip;

        const dotClass =
          item.status === "online"
            ? "dot ok"
            : item.status === "degraded"
              ? "dot warn"
              : item.status === "offline"
                ? "dot err"
                : "dot";

        const left = document.createElement("span");
        left.className = "channel-cell-left";
        const d = document.createElement("span");
        d.className = dotClass;
        const nm = document.createElement("span");
        nm.textContent = spec.short;
        left.appendChild(d);
        left.appendChild(nm);

        const st = document.createElement("span");
        st.className = "channel-cell-state " + (item.status || "");
        st.textContent = item.statusLabel || "未启用";

        cell.appendChild(left);
        cell.appendChild(st);
        cell.addEventListener("click", () => {
          channelDetailNote.textContent = tip;
          channelDetailNote.classList.add("show");
        });
        channelLightsGrid.appendChild(cell);
      }

      // 4. 工具（整行舒展条目）
      const booksInfo = data.tools?.books || { count: 0, currentBook: null };
      booksToolTitle.textContent = "书架管理（" + (booksInfo.count || 0) + " 本）";
      if (booksInfo.currentBook) {
        const cb = booksInfo.currentBook;
        booksToolSub.textContent =
          "在读《" + cb.title + "》第 " + (cb.chapterIndex + 1) + "/" + cb.chapterCount + " 章（" + cb.progressPercent + "%）";
      } else {
        booksToolSub.textContent = "查看书签与拆章进度";
      }

      if (workspaceIoSummarySub && data.tools?.workspaceIo) {
        const wc = data.tools.workspaceIo;
        workspaceIoSummarySub.textContent =
          wc.total > 0
            ? "进站 " + (wc.inbound || 0) + " · 解压 " + (wc.unpacked || 0) + " · 打包 " + (wc.packed || 0)
            : "暂无暂存";
      }

      const browserInfo = data.tools?.browser || { configured: false, url: null };
      const cdpInfo = ch.cdp || null;
      if (browserInfo.configured && browserInfo.url) {
        openBrowserBtn.classList.remove("disabled");
        openBrowserBtn.href = browserInfo.url;
        openBrowserBtn.title = "在新窗口打开独立浏览器（noVNC）";
        if (cdpInfo && cdpInfo.status === "online") {
          const cdpParts = ["已连上"];
          if (typeof cdpInfo.tabCount === "number") {
            cdpParts.push(cdpInfo.tabCount + " 个标签");
          }
          if (cdpInfo.lastConnectedAt) {
            cdpParts.push("上次 " + formatClock(cdpInfo.lastConnectedAt));
          }
          browserToolSub.textContent = cdpParts.join(" · ");
        } else {
          browserToolSub.textContent = "未连接";
        }
      } else {
        openBrowserBtn.classList.add("disabled");
        openBrowserBtn.href = "#";
        openBrowserBtn.title = "未配置独立浏览器（noVNC）入口地址";
        browserToolSub.textContent = "未配置";
      }
    }

    const presenceReadOnlyBtn = document.getElementById("presenceReadOnlyBtn");
    const presenceReadOnlyTip = document.getElementById("presenceReadOnlyTip");
    if (presenceReadOnlyBtn && presenceReadOnlyTip) {
      presenceReadOnlyBtn.addEventListener("click", () => {
        presenceReadOnlyTip.classList.toggle("show");
      });
    }

    function renderLatestDiagnostics(items) {
      const list = Array.isArray(items) ? items : [];
      const latest = list.length > 0 ? list[list.length - 1] : null;
      if (!latest) {
        diagCountTag.textContent = "";
        diagEmptyState.style.display = "block";
        diagDataWrap.classList.remove("show");
        return;
      }

      const shortEvId = latest.eventId ? String(latest.eventId).slice(-6) : "";
      diagCountTag.textContent =
        list.length + " 轮" + (shortEvId ? " · #" + shortEvId : "");
      diagEmptyState.style.display = "none";
      diagDataWrap.classList.add("show");

      const cnt = latest.promptCharCounts || {};
      const p = cnt.personaStaticChars || 0;
      const m = cnt.memoryChars || 0;
      const e = cnt.externalInjectChars || 0;
      const h = cnt.historyChars || 0;
      const total = Math.max(1, p + m + e + h);

      diagStackedBar.innerHTML =
        '<div class="diag-seg-persona" style="width:' + ((p / total) * 100).toFixed(1) + '%"></div>' +
        '<div class="diag-seg-memory" style="width:' + ((m / total) * 100).toFixed(1) + '%"></div>' +
        '<div class="diag-seg-ext" style="width:' + ((e / total) * 100).toFixed(1) + '%"></div>' +
        '<div class="diag-seg-history" style="width:' + ((h / total) * 100).toFixed(1) + '%"></div>';

      diagLegend.innerHTML =
        '<span><span class="legend-dot" style="background:#5C7A67"></span>人设 ' + p + ' 字</span>' +
        '<span><span class="legend-dot" style="background:#6D97A1"></span>记忆 ' + m + ' 字</span>' +
        '<span><span class="legend-dot" style="background:#A39A8B"></span>注入 ' + e + ' 字</span>' +
        '<span><span class="legend-dot" style="background:#CFC8BC"></span>历史 ' + h + ' 字</span>';

      const stk = latest.sticker || {};
      diagStickerVal.textContent = stk.requested
        ? (stk.whitelistHit ? "命中「" + stk.requested + "」" : "未命中「" + stk.requested + "」")
        : "未使用";

      const cln = latest.outboundCleaning || {};
      diagCleanVal.textContent = resolveOutboundCleaningDisplay(cln).drawerText;

      const aud = latest.inboundAudio || {};
      diagAudioVal.textContent =
        aud.acousticNote ||
        (Array.isArray(aud.acousticFeatures) && aud.acousticFeatures.length > 0
          ? aud.acousticFeatures.join("、")
          : "文字输入");
    }

    async function loadTelemetry() {
      if (!authenticated) return;
      try {
        const res = await apiFetch("/api/telemetry");
        if (!res.ok) return;
        const data = await res.json();
        renderTelemetry(data);
      } catch {
        // ignore
      }
    }

    async function loadDiagnostics() {
      if (!authenticated) return;
      try {
        const res = await apiFetch("/api/diagnostics?limit=50");
        if (!res.ok) return;
        const data = await res.json();
        diagnosticsList = Array.isArray(data.items) ? data.items : [];
        diagnosticsByEventId = new Map();
        for (const item of diagnosticsList) {
          if (item && item.eventId) diagnosticsByEventId.set(item.eventId, item);
        }
        renderLatestDiagnostics(diagnosticsList);
      } catch {
        // ignore
      }
    }

    function startCountdownTicker() {
      if (countdownTimer) clearInterval(countdownTimer);
      countdownTimer = setInterval(() => {
        if (nextWakeTargetMs > Date.now()) {
          const clk = formatClock(nextWakeTargetMs);
          wakeNextVal.textContent =
            (clk ? clk + " · " : "") +
            formatCountdown((nextWakeTargetMs - Date.now()) / 1000) +
            " · " +
            nextWakeSourceLabel;
        }
      }, 1000);
    }

    function startTelemetryPolling() {
      if (telemetryPollTimer) clearInterval(telemetryPollTimer);
      telemetryPollTimer = setInterval(() => {
        if (authenticated) loadTelemetry();
      }, 15000);
    }

    /* ── 书架抽屉 ─────────────────────────────────────────── */
    async function loadBooksList() {
      if (!authenticated) return;
      booksList.innerHTML = '<div class="sticker-empty">加载中...</div>';
      try {
        const res = await apiFetch("/api/books");
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();
        const books = Array.isArray(data.books) ? data.books : [];
        if (books.length === 0) {
          booksList.innerHTML = '<div class="sticker-empty">书架还是空的，可在下方上传 .epub 或 .txt 电子书。</div>';
          return;
        }
        booksList.innerHTML = "";
        for (const b of books) {
          const item = document.createElement("div");
          item.className = "book-item";
          const chCount = Math.max(1, Number(b.chapter_count || 1));
          const chIdx = Math.max(0, Number(b.bookmark?.chapter_index || 0));
          const paraIdx = Math.max(0, Number(b.bookmark?.paragraph_index || 0));
          const pct = Math.min(100, Math.round(((chIdx + 1) / chCount) * 100));

          const t = document.createElement("div");
          t.className = "book-item-title";
          t.textContent = b.title || "未命名书籍";

          const meta = document.createElement("div");
          meta.className = "book-item-meta";
          meta.innerHTML =
            "<span>" + String(b.format || "").toUpperCase() + " · 共 " + chCount + " 章</span>" +
            "<span>第 " + (chIdx + 1) + " 章第 " + (paraIdx + 1) + " 段（" + pct + "%）</span>";

          const bar = document.createElement("div");
          bar.className = "thin-bar-track";
          bar.innerHTML = '<div class="thin-bar-fill" style="width:' + pct + '%;"></div>';

          item.appendChild(t);
          item.appendChild(meta);
          item.appendChild(bar);
          booksList.appendChild(item);
        }
      } catch (err) {
        booksList.innerHTML = '<div class="sticker-empty">加载书架失败：' + (err?.message || "未知错误") + '</div>';
      }
    }

    function openBooksDrawer() {
      closePopovers();
      setDrawerOpen(false);
      booksDrawerBackdrop.classList.add("show");
      loadBooksList();
    }

    openBooksDrawerBtn.addEventListener("click", openBooksDrawer);
    composerBooksBtn.addEventListener("click", openBooksDrawer);
    closeBooksDrawerBtn.addEventListener("click", () => booksDrawerBackdrop.classList.remove("show"));
    booksDrawerBackdrop.addEventListener("click", (e) => {
      if (e.target === booksDrawerBackdrop) booksDrawerBackdrop.classList.remove("show");
    });

    chooseBookBtn.addEventListener("click", () => bookUploadInput.click());
    bookUploadInput.addEventListener("change", async () => {
      const f = bookUploadInput.files?.[0];
      bookUploadInput.value = "";
      if (!f || !authenticated) return;
      bookUploadStatus.textContent = "正在拆章入库...";
      try {
        const fd = new FormData();
        fd.append("file", f, f.name);
        const res = await apiFetch("/api/books", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "上传失败");
        bookUploadStatus.textContent = data.deduplicated
          ? "已存在相同书籍（自动去重）"
          : "已入架：" + (data.book?.title || f.name);
        await loadBooksList();
        await loadTelemetry();
      } catch (err) {
        bookUploadStatus.textContent = "失败：" + (err?.message || "未知错误");
      }
    });

    /* ── 多附件原子混发暂存管理 ────────────────────────────── */
    function renderStagedAttachments() {
      if (stagedFiles.length === 0) {
        attachmentPreview.classList.remove("show");
        attachmentTray.innerHTML = "";
        sendAsStickerWrap.style.display = "none";
        sendAsStickerCheckbox.checked = false;
        return;
      }
      attachmentPreview.classList.add("show");
      attachmentSummary.textContent = "已暂存 " + stagedFiles.length + " 个附件（将与文字一同发送）";

      const hasImages = stagedFiles.some((f) => f.kind === "image");
      sendAsStickerWrap.style.display = hasImages ? "inline-flex" : "none";

      attachmentTray.innerHTML = "";
      for (const item of stagedFiles) {
        const chip = document.createElement("div");
        chip.className = "staged-chip";
        if (item.kind === "image" && item.previewUrl) {
          const img = document.createElement("img");
          img.src = item.previewUrl;
          img.alt = item.file.name;
          chip.appendChild(img);
        } else {
          const badge = document.createElement("div");
          badge.className = "staged-ext-badge";
          const dotIdx = item.file.name.lastIndexOf(".");
          badge.textContent = dotIdx >= 0 ? item.file.name.slice(dotIdx + 1, dotIdx + 5) : "FILE";
          chip.appendChild(badge);
        }
        const info = document.createElement("div");
        info.className = "staged-chip-info";
        const nm = document.createElement("div");
        nm.className = "staged-chip-name";
        nm.textContent = item.file.name;
        const mt = document.createElement("div");
        mt.className = "staged-chip-meta";
        mt.textContent = formatBytes(item.file.size);
        info.appendChild(nm);
        info.appendChild(mt);
        chip.appendChild(info);

        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "staged-remove-btn";
        rm.textContent = "×";
        rm.title = "移除此附件";
        rm.addEventListener("click", () => {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          stagedFiles = stagedFiles.filter((x) => x.id !== item.id);
          renderStagedAttachments();
        });
        chip.appendChild(rm);
        attachmentTray.appendChild(chip);
      }
    }

    function clearStagedAttachments() {
      for (const item of stagedFiles) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      stagedFiles = [];
      renderStagedAttachments();
    }

    function addFilesToStage(fileList) {
      const files = Array.from(fileList || []);
      for (const f of files) {
        if (stagedFiles.length >= 10) {
          appendMessage("system-note", "单条消息最多同时携带 10 个附件。");
          break;
        }
        const lowerName = (f.name || "").toLowerCase();
        const isImg =
          (f.type && f.type.startsWith("image/")) ||
          /\.(png|jpe?g|webp|gif)$/i.test(lowerName);
        const isGif = f.type === "image/gif" || lowerName.endsWith(".gif");
        stagedFiles.push({
          id: Math.random().toString(36).slice(2),
          file: f,
          kind: isImg ? "image" : "file",
          previewUrl: isImg ? URL.createObjectURL(f) : undefined,
          isGif,
        });
        if (isGif) sendAsStickerCheckbox.checked = true;
      }
      renderStagedAttachments();
    }

    imageBtn.addEventListener("click", () => {
      closePopovers();
      imageInput.click();
    });
    imageInput.addEventListener("change", () => {
      addFilesToStage(imageInput.files);
      imageInput.value = "";
    });

    fileBtn.addEventListener("click", () => {
      closePopovers();
      fileInput.click();
    });
    fileInput.addEventListener("change", () => {
      addFilesToStage(fileInput.files);
      fileInput.value = "";
    });

    cancelAttachmentBtn.addEventListener("click", clearStagedAttachments);

    window.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const pasted = [];
      for (const it of items) {
        if (it.kind === "file") {
          const f = it.getAsFile();
          if (f) pasted.push(f);
        }
      }
      if (pasted.length > 0) addFilesToStage(pasted);
    });

    let dragCounter = 0;
    window.addEventListener("dragenter", (e) => {
      e.preventDefault();
      dragCounter += 1;
      document.body.classList.add("drag-over");
    });
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("dragleave", () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) document.body.classList.remove("drag-over");
    });
    window.addEventListener("drop", (e) => {
      e.preventDefault();
      dragCounter = 0;
      document.body.classList.remove("drag-over");
      if (e.dataTransfer?.files?.length) addFilesToStage(e.dataTransfer.files);
    });

    /* ── 快捷表情包面板 ───────────────────────────────────── */
    async function loadStickers() {
      if (!authenticated) return;
      try {
        const res = await apiFetch("/api/stickers");
        if (!res.ok) return;
        const data = await res.json();
        const list = Array.isArray(data.stickers) ? data.stickers : [];
        if (list.length === 0) {
          stickerGrid.innerHTML = '<div class="sticker-empty">还没有表情包，可在下方上传收藏。</div>';
          return;
        }
        stickerGrid.innerHTML = "";
        for (const stk of list) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "sticker-item";
          btn.title = stk.meaning ? stk.name + "：" + stk.meaning : stk.name;
          const img = document.createElement("img");
          img.alt = stk.name;
          fetchAuthBlobUrl("/api/stickers/" + encodeURIComponent(stk.id))
            .then((u) => { img.src = u; })
            .catch(() => {});
          const label = document.createElement("span");
          label.className = "sticker-item-name";
          label.textContent = stk.name;
          btn.appendChild(img);
          btn.appendChild(label);
          btn.addEventListener("click", () => {
            stickerPanel.classList.remove("show");
            sendLibrarySticker(stk);
          });
          stickerGrid.appendChild(btn);
        }
      } catch {
        // ignore
      }
    }

    stickerBtn.addEventListener("click", () => {
      closePopovers();
      const show = !stickerPanel.classList.contains("show");
      stickerPanel.classList.toggle("show", show);
      if (show) loadStickers();
    });
    closeStickerPanelBtn.addEventListener("click", () => stickerPanel.classList.remove("show"));
    chooseStickerFileBtn.addEventListener("click", () => stickerUploadFile.click());
    stickerUploadFile.addEventListener("change", () => {
      pendingStickerUploadFile = stickerUploadFile.files?.[0] || null;
      if (pendingStickerUploadFile && !stickerNameInput.value.trim()) {
        stickerNameInput.value = pendingStickerUploadFile.name.replace(/\.[^.]+$/, "");
      }
    });

    uploadStickerBtn.addEventListener("click", async () => {
      if (!pendingStickerUploadFile || !authenticated) {
        appendMessage("system-note", "请先选择要收藏的表情包图片或 GIF。");
        return;
      }
      try {
        const fd = new FormData();
        fd.append("file", pendingStickerUploadFile, pendingStickerUploadFile.name);
        if (stickerNameInput.value.trim()) fd.append("name", stickerNameInput.value.trim());
        if (stickerMeaningInput.value.trim()) fd.append("meaning", stickerMeaningInput.value.trim());
        const res = await apiFetch("/api/stickers", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "上传失败");
        pendingStickerUploadFile = null;
        stickerUploadFile.value = "";
        stickerNameInput.value = "";
        stickerMeaningInput.value = "";
        await loadStickers();
      } catch (err) {
        appendMessage("system-note", "收藏表情包失败：" + (err?.message || "未知错误"));
      }
    });

    /* ── 流式 SSE 消费与消息发送 ───────────────────────────── */
    async function consumeChatSse(res, assistantSlot) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let streamedText = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\\r?\\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          let ev;
          try {
            ev = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          if (ev.type === "transcript" && assistantSlot.onTranscript) {
            assistantSlot.onTranscript(ev);
          } else if (ev.type === "typing") {
            if (!assistantSlot.bubble.textContent) {
              assistantSlot.bubble.textContent = "…";
            }
          } else if (ev.type === "chunk") {
            const near = isNearBottom(80);
            streamedText += ev.text || "";
            renderFormattedText(assistantSlot.bubble, streamedText);
            if (near) scrollToBottomInstant();
          } else if (ev.type === "done") {
            const action = ev.action || null;
            if (ev.status === "silent" || !action || action.type === "silent") {
              assistantSlot.row.remove();
            } else if (action.type === "system") {
              assistantSlot.row.remove();
              if (action.text) {
                appendMessage("system-note", action.text, { forceScroll: true });
              }
            } else if (action.type === "voice" && action.audioUrl) {
              await renderVoiceBubble(assistantSlot.bubble, action.audioUrl, action.text || "");
            } else {
              const finalText = action.text || streamedText || "";
              if (finalText) {
                renderFormattedText(assistantSlot.bubble, finalText);
              } else {
                assistantSlot.bubble.innerHTML = "";
              }
              if (action.imageUrl || (Array.isArray(action.generatedImages) && action.generatedImages.length > 0)) {
                const isSticker = isActionSticker(action);
                if (isSticker && !finalText) assistantSlot.bubble.classList.add("sticker-bubble");
                if (Array.isArray(action.generatedImages) && action.generatedImages.length > 0 && !isSticker) {
                  for (const gImg of action.generatedImages) {
                    if (gImg && gImg.imageUrl) {
                      await appendAuthImageToBubble(assistantSlot.bubble, gImg.imageUrl, false);
                    }
                  }
                } else if (action.imageUrl) {
                  await appendAuthImageToBubble(assistantSlot.bubble, action.imageUrl, isSticker);
                }
              }
              if (Array.isArray(action.outputFiles)) {
                for (const ofile of action.outputFiles) {
                  appendOutputFileCard(assistantSlot.bubble, ofile);
                }
              } else if (action.fileUrl) {
                appendOutputFileCard(assistantSlot.bubble, {
                  fileName: action.fileName,
                  fileUrl: action.fileUrl,
                });
              }
            }
            if (action && action.type !== "system" && action.type !== "silent" && ev.status !== "silent") {
              setMessageTimestamp(assistantSlot.row, ev.created_at || Date.now());
            }
            if (ev.diagnostics && action && action.type !== "system" && action.type !== "silent") {
              upsertDiagnosticsItem(ev.diagnostics);
              renderLatestDiagnostics(diagnosticsList);
              attachReceiptToRow(assistantSlot.row, ev.diagnostics);
            }
            loadTelemetry();
          } else if (ev.type === "error") {
            assistantSlot.row.remove();
            appendMessage("system-note", "系统提示：" + (ev.error || "对话服务暂时不可用，请稍后重试。"), {
              forceScroll: true,
            });
          }
        }
      }
    }

    async function sendLibrarySticker(stk) {
      if (busy || !authenticated) return;
      busy = true;
      sendBtn.disabled = true;
      setSessionActionDisabled(true);

      const clientEventId = createClientEventId();
      const userSlot = appendMessage("user", "", {
        stickerOnly: true,
        eventId: clientEventId,
        createdAt: Date.now(),
        forceScroll: true,
      });
      await appendAuthImageToBubble(
        userSlot.bubble,
        "/api/stickers/" + encodeURIComponent(stk.id),
        true
      );
      const assistantSlot = appendMessage("assistant", "…", {
        eventId: clientEventId,
        forceScroll: true,
      });

      try {
        const res = await apiFetch("/api/chat?stream=1", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            eventId: clientEventId,
            text: "",
            attachments: [
              {
                kind: "sticker",
                type: "sticker",
                stickerId: stk.id,
                stickerName: stk.name,
                meaning: stk.meaning,
              },
            ],
          }),
        });
        if (!res.ok) throw new Error("HTTP " + res.status);
        await consumeChatSse(res, assistantSlot);
      } catch (err) {
        assistantSlot.row.remove();
        appendMessage("system-note", "发送失败：" + (err?.message || "未知错误"), { forceScroll: true });
      } finally {
        busy = false;
        sendBtn.disabled = false;
        setSessionActionDisabled(false);
      }
    }

    function autoResizeTextarea() {
      inputBox.style.height = "36px";
      inputBox.style.height = Math.min(108, inputBox.scrollHeight) + "px";
    }

    async function sendMessage() {
      const text = inputBox.value.trim();
      const hasFiles = stagedFiles.length > 0;
      if ((!text && !hasFiles) || busy) return;
      if (!authenticated) {
        openAuthModal(true);
        return;
      }

      busy = true;
      sendBtn.disabled = true;
      setSessionActionDisabled(true);
      inputBox.value = "";
      autoResizeTextarea();

      const clientEventId = createClientEventId();
      const snapshotFiles = [...stagedFiles];
      const asSticker = Boolean(sendAsStickerCheckbox.checked);
      const isStickerOnly =
        !text && snapshotFiles.length === 1 && snapshotFiles[0].kind === "image" && asSticker;
      const userSlot = appendMessage("user", "", {
        stickerOnly: isStickerOnly,
        eventId: clientEventId,
        createdAt: Date.now(),
        forceScroll: true,
      });

      if (snapshotFiles.length > 0) {
        const imgFiles = snapshotFiles.filter((f) => f.kind === "image");
        const docFiles = snapshotFiles.filter((f) => f.kind === "file");
        if (imgFiles.length > 0) {
          const grid = document.createElement("div");
          grid.className = "msg-image-grid";
          for (const item of imgFiles) {
            const img = document.createElement("img");
            img.src = item.previewUrl || URL.createObjectURL(item.file);
            img.className = isStickerOnly ? "msg-sticker-img" : "msg-image-thumb";
            img.alt = item.file.name;
            grid.appendChild(img);
          }
          userSlot.bubble.appendChild(grid);
        }
        if (docFiles.length > 0) {
          const chips = document.createElement("div");
          chips.className = "msg-file-chips";
          for (const item of docFiles) {
            const c = document.createElement("span");
            c.className = "msg-file-chip";
            c.innerHTML = buildHintSvg("file");
            const nm = document.createElement("span");
            nm.textContent = item.file.name;
            c.appendChild(nm);
            chips.appendChild(c);
          }
          userSlot.bubble.appendChild(chips);
        }
      }
      if (text) {
        const textWrap = document.createElement("div");
        renderFormattedText(textWrap, text);
        userSlot.bubble.appendChild(textWrap);
      }

      stagedFiles = [];
      renderStagedAttachments();

      const assistantSlot = appendMessage("assistant", "…", {
        eventId: clientEventId,
        forceScroll: true,
      });

      try {
        let res;
        if (snapshotFiles.length > 0) {
          const fd = new FormData();
          fd.append("eventId", clientEventId);
          fd.append("text", text);
          const metaList = snapshotFiles.map((item) => ({
            asSticker: item.kind === "image" && asSticker,
          }));
          fd.append("fileMeta", JSON.stringify(metaList));
          for (const item of snapshotFiles) {
            fd.append("file", item.file, item.file.name);
          }
          res = await apiFetch("/api/chat?stream=1", { method: "POST", body: fd });
        } else {
          res = await apiFetch("/api/chat?stream=1", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ eventId: clientEventId, text }),
          });
        }

        if (res.status === 401) {
          assistantSlot.bubble.textContent = "登录状态已失效，请重新验证令牌。";
          authenticated = false;
          openAuthModal(true);
          return;
        }
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || "HTTP " + res.status);
        }
        await consumeChatSse(res, assistantSlot);
      } catch (err) {
        assistantSlot.row.remove();
        appendMessage("system-note", "发送失败：" + (err?.message || "未知错误"), { forceScroll: true });
      } finally {
        busy = false;
        sendBtn.disabled = false;
        setSessionActionDisabled(false);
        inputBox.focus();
      }
    }

    sendBtn.addEventListener("click", sendMessage);
    inputBox.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    inputBox.addEventListener("input", autoResizeTextarea);

    /* ── 语音录制（MediaRecorder + X-Audio-Duration-Ms） ──── */
    function stopRecordingUi() {
      if (recordingTimer) {
        clearInterval(recordingTimer);
        recordingTimer = null;
      }
      recordingBar.classList.remove("show");
      micBtn.classList.remove("recording");
    }

    async function startRecording() {
      if (!authenticated) {
        openAuthModal(true);
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        appendMessage("system-note", "当前浏览器不支持录音功能。");
        return;
      }
      try {
        recordingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        recordingChunks = [];
        cancelRecordingRequested = false;
        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? "audio/webm;codecs=opus"
          : MediaRecorder.isTypeSupported("audio/webm")
            ? "audio/webm"
            : "";
        mediaRecorder = mimeType
          ? new MediaRecorder(recordingStream, { mimeType })
          : new MediaRecorder(recordingStream);

        mediaRecorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) recordingChunks.push(ev.data);
        };
        mediaRecorder.onstop = async () => {
          const durationMs = Math.max(0, Date.now() - recordingStartedAt);
          const streamToStop = recordingStream;
          recordingStream = null;
          mediaRecorder = null;
          stopRecordingUi();
          if (streamToStop) streamToStop.getTracks().forEach((t) => t.stop());
          if (cancelRecordingRequested || recordingChunks.length === 0) return;

          const blob = new Blob(recordingChunks, { type: mimeType || "audio/webm" });
          await uploadRecordedAudio(blob, durationMs);
        };

        recordingStartedAt = Date.now();
        recordingBar.classList.add("show");
        micBtn.classList.add("recording");
        recordingText.textContent = "正在录音 00:00";
        recordingTimer = setInterval(() => {
          const elapsed = Math.floor((Date.now() - recordingStartedAt) / 1000);
          const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
          const ss = String(elapsed % 60).padStart(2, "0");
          recordingText.textContent = "正在录音 " + mm + ":" + ss;
        }, 500);

        mediaRecorder.start();
      } catch (err) {
        stopRecordingUi();
        appendMessage("system-note", "无法开启麦克风：" + (err?.message || "权限被拒绝"));
      }
    }

    async function uploadRecordedAudio(blob, durationMs) {
      busy = true;
      sendBtn.disabled = true;
      setSessionActionDisabled(true);

      const userSlot = appendMessage("user", "语音识别中…", {
        createdAt: Date.now(),
        forceScroll: true,
      });
      const assistantSlot = appendMessage("assistant", "…", { forceScroll: true });
      assistantSlot.onTranscript = (ev) => {
        const durSec = ev.durationSec || Math.max(1, Math.round(durationMs / 1000));
        userSlot.bubble.textContent = "";
        const wrap = document.createElement("div");
        wrap.className = "voice-bubble";
        const row = document.createElement("div");
        row.className = "voice-row";
        const badge = document.createElement("span");
        badge.className = "voice-duration-badge";
        badge.textContent = formatBubbleDuration(durSec) || "语音";
        const cap = document.createElement("div");
        cap.className = "voice-caption";
        cap.textContent = ev.text || "(空语音)";
        row.appendChild(badge);
        wrap.appendChild(row);
        wrap.appendChild(cap);
        if (ev.acousticNote) {
          const tone = document.createElement("span");
          tone.className = "voice-tone-badge";
          tone.textContent = ev.acousticNote;
          wrap.appendChild(tone);
        }
        userSlot.bubble.appendChild(wrap);
      };

      try {
        const res = await apiFetch("/api/audio/in?stream=1", {
          method: "POST",
          headers: {
            "Content-Type": blob.type || "audio/webm",
            "X-File-Name": encodeURIComponent("voice.webm"),
            "X-Audio-Duration-Ms": String(durationMs),
          },
          body: blob,
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || "HTTP " + res.status);
        }
        await consumeChatSse(res, assistantSlot);
      } catch (err) {
        assistantSlot.row.remove();
        appendMessage("system-note", "语音发送失败：" + (err?.message || "未知错误"), { forceScroll: true });
      } finally {
        busy = false;
        sendBtn.disabled = false;
        setSessionActionDisabled(false);
      }
    }

    micBtn.addEventListener("click", () => {
      if (mediaRecorder && mediaRecorder.state === "recording") {
        mediaRecorder.stop();
      } else {
        startRecording();
      }
    });
    stopRecordBtn.addEventListener("click", () => {
      if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
    });
    cancelRecordBtn.addEventListener("click", () => {
      cancelRecordingRequested = true;
      if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
      stopRecordingUi();
    });

    /* ── 会话操作与实时事件流 ──────────────────────────────── */
    function openSessionConfirmModal(inheritTail) {
      closePopovers();
      if (busy || !authenticated) return;
      pendingNewSessionInheritTail = Boolean(inheritTail);
      sessionConfirmDesc.textContent = inheritTail
        ? "将封存当前会话并开启新会话，接上最近 8 轮上下文继续聊。旧记录仍留在本地，不删除。"
        : "将封存当前会话并全新空白开始，不带之前的对话上下文。旧记录仍留在本地，不删除。";
      confirmSessionActionBtn.textContent = inheritTail ? "切新会话（接上 8 轮）" : "全新空白开始";
      sessionConfirmOverlay.classList.add("show");
    }

    function closeSessionConfirmModal() {
      pendingNewSessionInheritTail = null;
      sessionConfirmOverlay.classList.remove("show");
    }

    cancelSessionConfirmBtn.addEventListener("click", closeSessionConfirmModal);
    sessionConfirmOverlay.addEventListener("click", (e) => {
      if (e.target === sessionConfirmOverlay) closeSessionConfirmModal();
    });
    confirmSessionActionBtn.addEventListener("click", () => {
      const inheritTail = pendingNewSessionInheritTail;
      closeSessionConfirmModal();
      if (inheritTail !== null) {
        startNewSession(inheritTail);
      }
    });

    async function startNewSession(inheritTail) {
      closePopovers();
      if (busy || !authenticated) return;
      busy = true;
      setSessionActionDisabled(true);
      try {
        const res = await apiFetch("/api/session/new", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ inheritTail }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "操作失败");
        chatList.innerHTML = "";
        renderedMessageIds.clear();
        renderedEventRoles.clear();
        lastRenderedMessageId = 0;
        lastRenderedDateKey = "";
        currentSessionId = data.session?.session_id || null;
        for (const m of data.messages || []) {
          appendMessage(m.role, m.content, {
            messageId: m.id,
            eventId: m.event_id || undefined,
            createdAt: m.created_at,
            diagnostics: m.role === "assistant" && m.event_id ? diagnosticsByEventId.get(m.event_id) : null,
            scroll: false,
          });
        }
        appendMessage(
          "system-note",
          inheritTail
            ? "已续聊新开（保留最近 " + (data.inheritedCount || 0) + " 条尾窗）"
            : "已开启空白新会话",
          { forceScroll: true }
        );
      } catch (err) {
        appendMessage("system-note", "切换会话失败：" + (err?.message || "未知错误"));
      } finally {
        busy = false;
        setSessionActionDisabled(false);
      }
    }

    /* ── 清空记录四层递进弹窗 + 删后当场坦白卡 ──────────────── */
    function clearStage4Cooldown() {
      if (clearStage4UnlockTimer) {
        clearInterval(clearStage4UnlockTimer);
        clearStage4UnlockTimer = null;
      }
      clearStage4SecondsLeft = 0;
    }

    async function downloadBackupByMeta(backupMeta) {
      if (!backupMeta || !backupMeta.id) return;
      const url = "/api/history/backups/" + encodeURIComponent(backupMeta.id) + "/download";
      const blobUrl = await fetchAuthBlobUrl(url);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = backupMeta.fileName || (backupMeta.id + ".json");
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    }

    function renderClearStage(stage) {
      clearStage4Cooldown();
      clearStage = stage;

      clearHistoryOverlay.className = "clear-overlay show clear-stage-" + stage;
      clearHistoryCard.className = "clear-modal-card clear-stage-" + stage;
      clearCancelBtn.className = "clear-safe-btn clear-cancel-pos-" + stage;
      clearAdvanceBtn.className = "clear-danger-btn clear-pos-" + stage;
      clearAdvanceBtn.disabled = false;

      clearBackupEscapeBox.style.display = stage === 1 ? "flex" : "none";

      if (stage === 1) {
        clearStageBadge.textContent = "第 1 / 4 步 · 温和提醒";
        clearStageTitle.textContent = "要清空这段对话的聊天记录吗？";
        clearStageDesc.textContent =
          "这一步会清掉当前这段对话里的聊天记录；长期记忆库和本子/日记不会动。";
        clearCancelBtn.textContent = "取消";
        clearAdvanceBtn.textContent = "仍要清空 (1/4)";
      } else if (stage === 2) {
        clearStageBadge.textContent = "第 2 / 4 步 · 警告升级";
        clearStageTitle.textContent = "再确认一次，真的要清吗？";
        clearStageDesc.textContent =
          "再往下点，咱俩这些天聊的句子就会从当前对话里消失。";
        clearCancelBtn.textContent = "先不删了";
        clearAdvanceBtn.textContent = "继续清空 (2/4)";
      } else if (stage === 3) {
        clearStageBadge.textContent = "第 3 / 4 步 · 警报确认";
        clearStageTitle.textContent = "确认不是手滑？";
        clearStageDesc.textContent =
          "确认不是手滑？这是最后一次反悔的机会，一旦删掉当前窗口就会立刻变空。";
        clearCancelBtn.textContent = "算了，返回";
        clearAdvanceBtn.textContent = "确定继续 (3/4)";
      } else {
        clearStageBadge.textContent = "第 4 / 4 步 · 终局闸门";
        clearStageTitle.textContent = "最后一道确认";
        clearStageDesc.textContent =
          "按下「删掉」后，当前对话里的聊天记录会被立刻清空。";
        clearCancelBtn.textContent = "算了，不删了";
        clearStage4SecondsLeft = 2;
        clearAdvanceBtn.disabled = true;
        clearAdvanceBtn.textContent = "删掉 (" + clearStage4SecondsLeft + "s)";
        clearStage4UnlockTimer = setInterval(() => {
          clearStage4SecondsLeft -= 1;
          if (clearStage4SecondsLeft <= 0) {
            clearStage4Cooldown();
            if (clearStage === 4 && clearHistoryOverlay.classList.contains("show")) {
              clearAdvanceBtn.disabled = false;
              clearAdvanceBtn.textContent = "删掉";
            }
          } else if (clearStage === 4 && clearHistoryOverlay.classList.contains("show")) {
            clearAdvanceBtn.textContent = "删掉 (" + clearStage4SecondsLeft + "s)";
          }
        }, 1000);
      }

      // 任一层打开时默认焦点一律放在安全取消按钮上
      requestAnimationFrame(() => {
        if (clearHistoryOverlay.classList.contains("show")) {
          clearCancelBtn.focus();
        }
      });
    }

    function openClearHistoryModal() {
      closePopovers();
      if (busy || !authenticated) return;
      preClearBackupMeta = null;
      clearPreBackupBtn.disabled = false;
      clearPreBackupBtn.textContent = "先存一份再继续";
      clearPreBackupDownloadBtn.style.display = "none";
      clearPreBackupMsg.textContent = "";
      clearPreBackupMsg.classList.remove("show");
      renderClearStage(1);
    }

    function closeClearHistoryModal() {
      clearStage4Cooldown();
      clearStage = 0;
      clearHistoryOverlay.classList.remove("show");
    }

    function openClearBackupCard(backup) {
      if (!backup || !backup.id) return;
      latestClearedBackupMeta = backup;
      const ts = backup.createdAtMs || Date.parse(backup.createdAt || "");
      clearedBackupTime.textContent =
        ts && Number.isFinite(ts)
          ? new Date(ts).toLocaleString("zh-CN", { hour12: false })
          : (backup.createdAt || "--");
      clearedBackupCount.textContent = (backup.messageCount ?? 0) + " 条";
      clearedBackupPath.textContent = backup.relativePath || backup.fileName || "--";
      clearedBackupReceipt.textContent = "";
      clearedBackupReceipt.className = "backup-card-receipt";
      downloadClearedBackupBtn.disabled = false;
      purgeClearedBackupBtn.disabled = false;
      purgeClearedBackupBtn.textContent = "连备份一起删掉";
      clearBackupCardOverlay.classList.add("show");
      requestAnimationFrame(() => keepClearedBackupBtn.focus());
    }

    function closeClearBackupCard() {
      clearBackupCardOverlay.classList.remove("show");
    }

    clearHistoryOverlay.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    clearHistoryOverlay.addEventListener("click", (e) => {
      if (e.target === clearHistoryOverlay) closeClearHistoryModal();
    });
    clearCancelBtn.addEventListener("click", closeClearHistoryModal);

    clearPreBackupBtn.addEventListener("click", async () => {
      if (!authenticated) return;
      clearPreBackupBtn.disabled = true;
      clearPreBackupBtn.textContent = "正在备份…";
      clearPreBackupMsg.classList.remove("show");
      try {
        const res = await apiFetch("/api/history/backups", { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "备份失败");
        preClearBackupMeta = data.backup || {
          id: data.backupId,
          createdAt: data.createdAt,
          createdAtMs: data.createdAtMs,
          messageCount: data.messageCount,
          fileName: data.fileName,
          relativePath: data.relativePath,
        };
        clearPreBackupBtn.textContent = "已存好一份";
        clearPreBackupMsg.textContent = "存好了，后悔了来找我";
        clearPreBackupMsg.classList.add("show");
        clearPreBackupDownloadBtn.style.display = "inline-flex";
      } catch (err) {
        clearPreBackupBtn.disabled = false;
        clearPreBackupBtn.textContent = "先存一份再继续";
        clearPreBackupMsg.textContent = "备份失败：" + (err?.message || "未知错误");
        clearPreBackupMsg.classList.add("show");
      }
    });

    clearPreBackupDownloadBtn.addEventListener("click", async () => {
      if (!preClearBackupMeta) return;
      try {
        await downloadBackupByMeta(preClearBackupMeta);
      } catch {
        clearPreBackupMsg.textContent = "下载备份失败，请检查登录状态。";
        clearPreBackupMsg.classList.add("show");
      }
    });

    clearAdvanceBtn.addEventListener("click", () => {
      if (clearAdvanceBtn.disabled) return;
      if (clearStage >= 1 && clearStage < 4) {
        renderClearStage(clearStage + 1);
      } else if (clearStage === 4) {
        executeClearCurrentSession();
      }
    });

    downloadClearedBackupBtn.addEventListener("click", async () => {
      if (!latestClearedBackupMeta) return;
      try {
        await downloadBackupByMeta(latestClearedBackupMeta);
        clearedBackupReceipt.textContent = "已开始下载留念备份文件。";
        clearedBackupReceipt.className = "backup-card-receipt show";
      } catch {
        clearedBackupReceipt.textContent = "下载失败，请检查登录状态或备份是否已被删除。";
        clearedBackupReceipt.className = "backup-card-receipt show err";
      }
    });

    keepClearedBackupBtn.addEventListener("click", closeClearBackupCard);
    clearBackupCardOverlay.addEventListener("click", (e) => {
      if (e.target === clearBackupCardOverlay) closeClearBackupCard();
    });

    purgeClearedBackupBtn.addEventListener("click", async () => {
      if (!latestClearedBackupMeta || !latestClearedBackupMeta.id) return;
      purgeClearedBackupBtn.disabled = true;
      purgeClearedBackupBtn.textContent = "正在清除…";
      try {
        const res = await apiFetch(
          "/api/history/backups/" + encodeURIComponent(latestClearedBackupMeta.id),
          { method: "DELETE" }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.deleted) {
          throw new Error(data.error || "删除备份失败");
        }
        downloadClearedBackupBtn.disabled = true;
        purgeClearedBackupBtn.textContent = "备份已彻底清除";
        clearedBackupReceipt.textContent = "这份隔离备份已彻底物理删除，本地不留痕迹。";
        clearedBackupReceipt.className = "backup-card-receipt show";
        latestClearedBackupMeta = null;
      } catch (err) {
        purgeClearedBackupBtn.disabled = false;
        purgeClearedBackupBtn.textContent = "连备份一起删掉";
        clearedBackupReceipt.textContent = "删除备份失败：" + (err?.message || "未知错误");
        clearedBackupReceipt.className = "backup-card-receipt show err";
      }
    });

    async function executeClearCurrentSession() {
      closeClearHistoryModal();
      if (busy || !authenticated) return;
      busy = true;
      setSessionActionDisabled(true);
      try {
        const res = await apiFetch("/api/session/clear", { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "清空失败");
        chatList.innerHTML = "";
        renderedMessageIds.clear();
        renderedEventRoles.clear();
        lastRenderedMessageId = 0;
        lastRenderedDateKey = "";
        currentSessionId = data.session?.session_id || currentSessionId;
        appendMessage("system-note", "已清空当前会话记录（" + (data.deletedCount || 0) + " 条）", {
          forceScroll: true,
        });
        if (data.backup && data.backup.id) {
          openClearBackupCard(data.backup);
        }
      } catch (err) {
        appendMessage("system-note", "清空记录失败：" + (err?.message || "未知错误"));
      } finally {
        busy = false;
        setSessionActionDisabled(false);
      }
    }

    newTailSessionBtn.addEventListener("click", () => openSessionConfirmModal(true));
    newBlankSessionBtn.addEventListener("click", () => openSessionConfirmModal(false));
    clearSessionBtn.addEventListener("click", openClearHistoryModal);
    refreshTelemetryBtn.addEventListener("click", () => {
      loadTelemetry();
      loadDiagnostics();
    });

    function scheduleTelemetryRefresh() {
      if (telemetryDebounceTimer) clearTimeout(telemetryDebounceTimer);
      telemetryDebounceTimer = setTimeout(() => {
        telemetryDebounceTimer = null;
        loadTelemetry();
      }, 350);
    }

    function appendRealtimeMessageIfNew(msg, diag) {
      if (!msg || typeof msg !== "object") return false;
      const msgId = Number(msg.id || 0);
      const evId = typeof msg.event_id === "string" && msg.event_id.trim() ? msg.event_id.trim() : "";
      const role = msg.role === "user" || msg.role === "assistant" ? msg.role : "assistant";

      if (msgId > 0 && renderedMessageIds.has(msgId)) {
        return false;
      }
      if (evId && renderedEventRoles.has(evId + ":" + role)) {
        if (msgId > 0) {
          renderedMessageIds.add(msgId);
          if (msgId > lastRenderedMessageId) lastRenderedMessageId = msgId;
        }
        if (role === "assistant" && diag) {
          const existingRow = chatList.querySelector('.msg-row.assistant[data-event-id="' + evId + '"]');
          if (existingRow) attachReceiptToRow(existingRow, diag);
        }
        return false;
      }

      const resolvedDiag =
        diag || (role === "assistant" && evId ? diagnosticsByEventId.get(evId) ?? null : null);
      appendMessage(role, msg.content || "", {
        messageId: msgId || undefined,
        eventId: evId || undefined,
        createdAt: msg.created_at,
        diagnostics: resolvedDiag,
      });
      return true;
    }

    async function syncIncrementalHistory() {
      if (!authenticated || busy) return;
      try {
        const params = new URLSearchParams();
        if (lastRenderedMessageId > 0) params.set("afterId", String(lastRenderedMessageId));
        if (currentSessionId) params.set("sessionId", currentSessionId);
        const res = await apiFetch("/api/history?" + params.toString());
        if (!res.ok) return;
        const data = await res.json();
        const srvSessionId = data.session?.session_id || null;
        if (currentSessionId && srvSessionId && srvSessionId !== currentSessionId) {
          await loadHistory({ isInitial: false });
          return;
        }
        if (srvSessionId) currentSessionId = srvSessionId;
        const msgs = Array.isArray(data.messages) ? data.messages : [];
        let added = 0;
        for (const m of msgs) {
          const diag =
            m.role === "assistant" && m.event_id
              ? diagnosticsByEventId.get(m.event_id) ?? null
              : null;
          if (appendRealtimeMessageIfNew(m, diag)) {
            added += 1;
          }
        }
        if (added > 0) {
          scheduleTelemetryRefresh();
          loadDiagnostics();
        }
      } catch {
        // ignore transient sync error
      }
    }

    function startFallbackPolling() {
      if (fallbackPollTimer) return;
      fallbackPollTimer = setInterval(() => {
        if (authenticated && document.visibilityState === "visible") {
          syncIncrementalHistory();
          loadTelemetry();
        }
      }, 9000);
    }

    function stopFallbackPolling() {
      if (fallbackPollTimer) {
        clearInterval(fallbackPollTimer);
        fallbackPollTimer = null;
      }
    }

    function closeRealtimeStream() {
      if (sseReconnectTimer) {
        clearTimeout(sseReconnectTimer);
        sseReconnectTimer = null;
      }
      if (eventSource) {
        try { eventSource.close(); } catch {}
        eventSource = null;
      }
    }

    function connectRealtimeStream() {
      if (!authenticated) return;
      if (typeof EventSource === "undefined") {
        startFallbackPolling();
        return;
      }
      closeRealtimeStream();
      const es = new EventSource("/api/events");
      eventSource = es;

      es.onmessage = async (event) => {
        let ev;
        try {
          ev = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!ev || typeof ev !== "object") return;

        if (ev.type === "connected") {
          stopFallbackPolling();
          const needCatchUp =
            sseHasDisconnected ||
            (ev.sessionId && currentSessionId && ev.sessionId !== currentSessionId) ||
            (Number(ev.latestMessageId || 0) > lastRenderedMessageId);
          sseHasDisconnected = false;
          if (needCatchUp) {
            await syncIncrementalHistory();
            loadTelemetry();
            loadDiagnostics();
          }
        } else if (ev.type === "message" && ev.message) {
          if (ev.diagnostics && ev.diagnostics.eventId) {
            upsertDiagnosticsItem(ev.diagnostics);
            renderLatestDiagnostics(diagnosticsList);
          }
          appendRealtimeMessageIfNew(ev.message, ev.diagnostics || null);
          scheduleTelemetryRefresh();
        } else if (ev.type === "diagnostics" && ev.diagnostics) {
          const d = ev.diagnostics;
          upsertDiagnosticsItem(d);
          renderLatestDiagnostics(diagnosticsList);
          if (d.eventId) {
            const row = chatList.querySelector('.msg-row.assistant[data-event-id="' + d.eventId + '"]');
            if (row) attachReceiptToRow(row, d);
          }
        } else if (ev.type === "session_rollover" || ev.type === "session_clear") {
          if (!busy) {
            await loadHistory({ isInitial: false });
          }
        } else if (ev.type === "telemetry_updated") {
          scheduleTelemetryRefresh();
        } else if (ev.type === "proactive" && ev.action) {
          if (ev.action.type === "voice" && ev.action.audioUrl) {
            const slot = appendMessage("assistant", "", {
              createdAt: ev.created_at || Date.now(),
            });
            await renderVoiceBubble(slot.bubble, ev.action.audioUrl, ev.action.text || "");
          }
          scheduleTelemetryRefresh();
        }
      };

      es.onerror = () => {
        sseHasDisconnected = true;
        startFallbackPolling();
        if (es.readyState === EventSource.CLOSED && authenticated) {
          closeRealtimeStream();
          sseReconnectTimer = setTimeout(() => {
            sseReconnectTimer = null;
            connectRealtimeStream();
          }, 3000);
        }
      };
    }

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && authenticated) {
        syncIncrementalHistory();
        loadTelemetry();
        loadDiagnostics();
      }
    });

    async function loadHistory(opts = {}) {
      const isInitial = opts.isInitial !== false;
      try {
        // 若旧版 localStorage 留有 token，先静默换取 HttpOnly Cookie 再清理 localStorage
        if (token) {
          const migrateRes = await fetch("/api/auth/login", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          });
          if (migrateRes.ok) {
            token = "";
            localStorage.removeItem(TOKEN_KEY);
          }
        }

        const meRes = await apiFetch("/api/auth/me");
        if (meRes.status === 401) {
          authenticated = false;
          currentAuthInfo = null;
          dot.className = "dot";
          topStatusText.textContent = "未连接";
          setSessionActionDisabled(true);
          openAuthModal(true);
          return;
        }
        currentAuthInfo = await meRes.json().catch(() => null);
        authenticated = true;

        const [histRes] = await Promise.all([
          apiFetch("/api/history"),
          loadDiagnostics(),
        ]);
        if (histRes.status === 401) {
          authenticated = false;
          openAuthModal(true);
          return;
        }
        const data = await histRes.json();
        dot.className = "dot ok";
        authOverlay.classList.remove("show");
        setSessionActionDisabled(false);

        // 首屏加载直达底部：临时隐藏避免从顶部掠屏闪动，无 smooth 动画一次性定位到底部
        chatList.style.visibility = "hidden";
        chatList.innerHTML = "";
        renderedMessageIds.clear();
        renderedEventRoles.clear();
        lastRenderedMessageId = 0;
        lastRenderedDateKey = "";
        currentSessionId = data.session?.session_id || null;

        const msgs = Array.isArray(data.messages) ? data.messages : [];
        if (msgs.length === 0) {
          appendMessage("system-note", "纸面清爽，随时可以聊聊。", {
            scroll: false,
            isEmptyPlaceholder: true,
          });
        } else {
          for (const m of msgs) {
            const diag =
              m.role === "assistant" && m.event_id
                ? diagnosticsByEventId.get(m.event_id) ?? null
                : null;
            appendMessage(m.role, m.content, {
              messageId: m.id,
              eventId: m.event_id || undefined,
              createdAt: m.created_at,
              diagnostics: diag,
              scroll: false,
            });
          }
        }

        scrollToBottomInstant();
        requestAnimationFrame(() => {
          scrollToBottomInstant();
          chatList.style.visibility = "visible";
        });

        await loadTelemetry();
        loadVerbalHabits();
        loadImageGenSettings();
        loadTtsSettings();
        loadWorkspaceIo();
        startCountdownTicker();
        startTelemetryPolling();
        if (isInitial || !eventSource || eventSource.readyState === EventSource.CLOSED) {
          connectRealtimeStream();
        }
      } catch {
        chatList.style.visibility = "visible";
        dot.className = "dot err";
        topStatusText.textContent = "连接失败";
      }
    }

    async function loadVerbalHabits() {
      if (!authenticated || !verbalHabitsList) return;
      try {
        const res = await apiFetch("/api/verbal-habits");
        if (!res.ok) return;
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        const maxHabits = Number(data.maxVerbalHabits || 2);
        if (verbalHabitsCapNote && data.maxVerbalHabits) {
          verbalHabitsCapNote.textContent = "手动维护 · 最多注入 " + maxHabits + " 条";
        }
        if (verbalHabitsSummarySub) {
          verbalHabitsSummarySub.textContent = "生效 " + items.length + " / " + maxHabits + " 条";
        }
        verbalHabitsList.innerHTML = "";
        if (items.length === 0) {
          const empty = document.createElement("div");
          empty.className = "diag-empty-hint";
          empty.textContent = "暂无口癖退热词条";
          verbalHabitsList.appendChild(empty);
          return;
        }
        for (const item of items) {
          const row = document.createElement("div");
          row.className = "kv-row";
          row.style.alignItems = "center";
          const label = document.createElement("span");
          label.className = "kv-val";
          label.style.textAlign = "left";
          label.style.flex = "1";
          const tag = item.kind === "cooldown" ? "退热" : "约定";
          label.textContent = "[" + tag + "] " + item.content + (item.replacement ? " → " + item.replacement : "");
          const delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "btn-subtle";
          delBtn.style.padding = "2px 8px";
          delBtn.style.fontSize = "11px";
          delBtn.textContent = "移除";
          delBtn.addEventListener("click", async () => {
            try {
              const delRes = await apiFetch("/api/verbal-habits/" + encodeURIComponent(item.id), {
                method: "DELETE",
              });
              if (delRes.ok) {
                loadVerbalHabits();
              }
            } catch {
              // ignore
            }
          });
          row.appendChild(label);
          row.appendChild(delBtn);
          verbalHabitsList.appendChild(row);
        }
      } catch {
        // ignore
      }
    }

    if (addVerbalHabitBtn) {
      addVerbalHabitBtn.addEventListener("click", async () => {
        const content = (verbalHabitInput?.value || "").trim();
        const replacement = (verbalHabitReplInput?.value || "").trim();
        const ttlDays = Number(verbalHabitTtlSelect?.value || 10);
        if (!content) {
          if (verbalHabitFormMsg) verbalHabitFormMsg.textContent = "请先输入想少说的词。";
          return;
        }
        addVerbalHabitBtn.disabled = true;
        if (verbalHabitFormMsg) verbalHabitFormMsg.textContent = "";
        try {
          const res = await apiFetch("/api/verbal-habits", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content, replacement, ttlDays }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (verbalHabitFormMsg) verbalHabitFormMsg.textContent = data.error || "添加失败";
          } else {
            if (verbalHabitInput) verbalHabitInput.value = "";
            if (verbalHabitReplInput) verbalHabitReplInput.value = "";
            if (verbalHabitFormMsg) verbalHabitFormMsg.textContent = "已添加，将在 " + ttlDays + " 天后自然淡出。";
            await loadVerbalHabits();
          }
        } catch {
          if (verbalHabitFormMsg) verbalHabitFormMsg.textContent = "网络异常，请稍后再试。";
        } finally {
          addVerbalHabitBtn.disabled = false;
        }
      });
    }

    /* ── 生图模型设置卡片（只写不回显 API Key） ──────────────── */
    const IG_PRESET_SIZES = new Set([
      "",
      "auto",
      "1024x1024",
      "1536x1024",
      "1024x1536",
      "2048x2048",
      "2048x1152",
      "1152x2048",
      "3840x2160",
      "2160x3840",
    ]);

    function syncImageGenConditionalFields() {
      if (imageGenSizeSelect && imageGenSizeInput) {
        imageGenSizeInput.style.display =
          imageGenSizeSelect.value === "__custom__" ? "block" : "none";
      }
      if (imageGenOutputFormatSelect && imageGenCompressionWrap) {
        const fmt = (imageGenOutputFormatSelect.value || "").toLowerCase();
        const showComp = fmt === "jpeg" || fmt === "webp";
        imageGenCompressionWrap.style.display = showComp ? "block" : "none";
        if (!showComp && imageGenCompressionInput) {
          imageGenCompressionInput.value = "";
        }
      }
    }

    function readImageGenSizeValue() {
      if (imageGenSizeSelect) {
        if (imageGenSizeSelect.value === "__custom__") {
          return (imageGenSizeInput?.value || "").trim();
        }
        return (imageGenSizeSelect.value || "").trim();
      }
      return (imageGenSizeInput?.value || "").trim();
    }

    function readImageGenFormFields() {
      const outputFormat = (imageGenOutputFormatSelect?.value || "").trim().toLowerCase();
      const rawComp = (imageGenCompressionInput?.value || "").trim();
      const payload = {
        enabled: Boolean(imageGenEnabledInput?.checked),
        baseUrl: (imageGenBaseUrlInput?.value || "").trim(),
        model: (imageGenModelInput?.value || "").trim(),
        size: readImageGenSizeValue(),
        quality: (imageGenQualitySelect?.value || "").trim().toLowerCase(),
        outputFormat,
      };
      if ((outputFormat === "jpeg" || outputFormat === "webp") && rawComp !== "") {
        payload.outputCompression = Number(rawComp);
      } else {
        payload.outputCompression = null;
      }
      return payload;
    }

    if (imageGenSizeSelect) {
      imageGenSizeSelect.addEventListener("change", syncImageGenConditionalFields);
    }
    if (imageGenOutputFormatSelect) {
      imageGenOutputFormatSelect.addEventListener("change", syncImageGenConditionalFields);
    }

    function applyImageGenSettingsUi(data) {
      if (!data || typeof data !== "object") return;
      if (imageGenEnabledInput) imageGenEnabledInput.checked = Boolean(data.enabled);
      if (imageGenBaseUrlInput) imageGenBaseUrlInput.value = data.baseUrl || "";
      if (imageGenModelInput) imageGenModelInput.value = data.model || "";
      const savedSize = typeof data.size === "string" ? data.size.trim() : "";
      if (imageGenSizeSelect) {
        if (IG_PRESET_SIZES.has(savedSize)) {
          imageGenSizeSelect.value = savedSize;
          if (imageGenSizeInput) imageGenSizeInput.value = "";
        } else {
          imageGenSizeSelect.value = "__custom__";
          if (imageGenSizeInput) imageGenSizeInput.value = savedSize;
        }
      } else if (imageGenSizeInput) {
        imageGenSizeInput.value = savedSize;
      }
      if (imageGenQualitySelect) {
        imageGenQualitySelect.value = typeof data.quality === "string" ? data.quality.trim().toLowerCase() : "";
      }
      if (imageGenOutputFormatSelect) {
        imageGenOutputFormatSelect.value = typeof data.outputFormat === "string" ? data.outputFormat.trim().toLowerCase() : "";
      }
      if (imageGenCompressionInput) {
        imageGenCompressionInput.value =
          typeof data.outputCompression === "number" && Number.isFinite(data.outputCompression)
            ? String(data.outputCompression)
            : "";
      }
      syncImageGenConditionalFields();
      if (imageGenApiKeyInput) {
        imageGenApiKeyInput.value = "";
        imageGenApiKeyInput.placeholder = data.hasApiKey
          ? "已保存 " + (data.apiKeyMasked || "****") + "，留空保持不变"
          : "粘贴 API Key（仅写入服务端 .env）";
      }
      if (clearImageGenKeyBtn) {
        clearImageGenKeyBtn.style.display = data.hasApiKey ? "inline-flex" : "none";
      }
      if (imageGenStatusTag) {
        imageGenStatusTag.textContent = data.enabled ? "已启用" : "未启用";
      }
      if (imageGenSummarySub) {
        imageGenSummarySub.textContent = data.enabled
          ? "已启用" + (data.model ? " · " + data.model : "")
          : "未启用";
      }
    }

    function formatShortBytes(n) {
      const b = Number(n || 0);
      if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + " MB";
      if (b >= 1024) return Math.round(b / 1024) + " KB";
      return b + " B";
    }

    function renderWorkspaceIoData(data) {
      if (!data) return;
      const counts = data.counts || {
        inbound: Array.isArray(data.inbound) ? data.inbound.length : 0,
        unpacked: Array.isArray(data.unpacked) ? data.unpacked.length : 0,
        packed: Array.isArray(data.packed) ? data.packed.length : 0,
      };
      const total = (counts.inbound || 0) + (counts.unpacked || 0) + (counts.packed || 0);
      if (workspaceIoSummarySub) {
        workspaceIoSummarySub.textContent =
          total > 0
            ? "进站 " + (counts.inbound || 0) + " · 解压 " + (counts.unpacked || 0) + " · 打包 " + (counts.packed || 0)
            : "暂无暂存";
      }

      if (wsioPackedList) {
        const packed = Array.isArray(data.packed) ? data.packed : [];
        wsioPackedList.innerHTML = "";
        if (packed.length === 0) {
          wsioPackedList.innerHTML = '<div class="diag-empty-hint">暂无打包产物</div>';
        } else {
          for (const item of packed) {
            const row = document.createElement("div");
            row.className = "wsio-item";
            const main = document.createElement("div");
            main.className = "wsio-item-main";
            const nm = document.createElement("div");
            nm.className = "wsio-item-name";
            nm.textContent = item.fileName || item.archiveId || "archive";
            const meta = document.createElement("div");
            meta.className = "wsio-item-meta";
            meta.textContent =
              (item.format || "zip") +
              " · " +
              formatShortBytes(item.sizeBytes) +
              (item.fileCount ? " · " + item.fileCount + " 个文件" : "");
            main.appendChild(nm);
            main.appendChild(meta);
            row.appendChild(main);
            if (item.fileUrl) {
              const dlBtn = document.createElement("button");
              dlBtn.type = "button";
              dlBtn.className = "btn-subtle";
              dlBtn.style.padding = "2px 8px";
              dlBtn.style.fontSize = "11px";
              dlBtn.textContent = "下载";
              dlBtn.addEventListener("click", async () => {
                try {
                  const r = await apiFetch(item.fileUrl);
                  if (!r.ok) return;
                  const blob = await r.blob();
                  const blobUrl = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = blobUrl;
                  a.download = item.fileName || "archive.zip";
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
                } catch {
                  // ignore
                }
              });
              row.appendChild(dlBtn);
            }
            wsioPackedList.appendChild(row);
          }
        }
      }

      if (wsioUnpackedList) {
        const unpacked = Array.isArray(data.unpacked) ? data.unpacked : [];
        wsioUnpackedList.innerHTML = "";
        if (unpacked.length === 0) {
          wsioUnpackedList.innerHTML = '<div class="diag-empty-hint">暂无解压目录</div>';
        } else {
          for (const item of unpacked) {
            const row = document.createElement("div");
            row.className = "wsio-item";
            const main = document.createElement("div");
            main.className = "wsio-item-main";
            const nm = document.createElement("div");
            nm.className = "wsio-item-name";
            nm.textContent = item.archiveName || item.taskId || "unpacked";
            const meta = document.createElement("div");
            meta.className = "wsio-item-meta";
            meta.textContent =
              (item.taskId || "") +
              " · " +
              (item.fileCount || 0) +
              " 个文件 · " +
              formatShortBytes(item.totalBytes);
            main.appendChild(nm);
            main.appendChild(meta);
            row.appendChild(main);
            wsioUnpackedList.appendChild(row);
          }
        }
      }

      if (wsioInboundList) {
        const inbound = Array.isArray(data.inbound) ? data.inbound : [];
        wsioInboundList.innerHTML = "";
        if (inbound.length === 0) {
          wsioInboundList.innerHTML = '<div class="diag-empty-hint">暂无进站压缩包</div>';
        } else {
          for (const item of inbound) {
            const row = document.createElement("div");
            row.className = "wsio-item";
            const main = document.createElement("div");
            main.className = "wsio-item-main";
            const nm = document.createElement("div");
            nm.className = "wsio-item-name";
            nm.textContent = item.fileName || item.archiveId || "archive";
            const meta = document.createElement("div");
            meta.className = "wsio-item-meta";
            meta.textContent =
              (item.format || "zip") +
              " · " +
              formatShortBytes(item.sizeBytes) +
              (item.source ? " · " + item.source : "");
            main.appendChild(nm);
            main.appendChild(meta);
            row.appendChild(main);
            wsioInboundList.appendChild(row);
          }
        }
      }
    }

    async function loadWorkspaceIo() {
      if (!authenticated) return;
      try {
        const res = await apiFetch("/api/workspace-io");
        if (!res.ok) return;
        const data = await res.json();
        renderWorkspaceIoData(data);
      } catch {
        // ignore
      }
    }

    if (cleanupWorkspaceIoBtn) {
      cleanupWorkspaceIoBtn.addEventListener("click", async () => {
        cleanupWorkspaceIoBtn.disabled = true;
        if (workspaceIoMsg) workspaceIoMsg.textContent = "清理中…";
        try {
          const res = await apiFetch("/api/workspace-io/cleanup", { method: "POST" });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.ok) {
            renderWorkspaceIoData(data);
            const removed = Number(data.cleaned?.totalRemoved || 0);
            if (workspaceIoMsg) {
              workspaceIoMsg.textContent =
                removed > 0 ? "已清理 " + removed + " 项过期暂存。" : "当前没有已过期的暂存项。";
            }
          } else if (workspaceIoMsg) {
            workspaceIoMsg.textContent = data.error || "清理失败";
          }
        } catch {
          if (workspaceIoMsg) workspaceIoMsg.textContent = "清理请求失败";
        } finally {
          cleanupWorkspaceIoBtn.disabled = false;
        }
      });
    }

    async function loadImageGenLedger() {
      if (!authenticated || !imageGenLedgerList) return;
      try {
        const res = await apiFetch("/api/settings/image-gen/ledger?limit=5");
        if (!res.ok) return;
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        if (items.length === 0) {
          imageGenLedgerList.textContent = "暂无生图记录";
          return;
        }
        imageGenLedgerList.textContent = "";
        for (const item of items) {
          const row = document.createElement("div");
          row.style.padding = "4px 6px";
          row.style.borderRadius = "6px";
          row.style.background = "var(--surface-soft, rgba(0,0,0,0.03))";
          const modeLabel = item.mode === "edit" ? "改图" : item.mode === "test_sample" ? "测试" : "生图";
          const stLabel = item.status === "ok" ? "成功" : "失败";
          const tStr = item.ts ? new Date(item.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
          const outObj = item.outbound && typeof item.outbound === "object" ? item.outbound : {};
          const outParts = [];
          if (outObj.webchat?.status) outParts.push("网页:" + outObj.webchat.status);
          if (outObj.feishu?.status) outParts.push("飞书:" + outObj.feishu.status);
          const outSummary = outParts.length > 0 ? " · " + outParts.join("/") : "";
          const tail = item.status === "ok"
            ? (item.outputFile || "")
            : (item.errorReason || "");
          row.textContent = [tStr, "[" + modeLabel + "]", stLabel, item.model || "", tail].filter(Boolean).join(" ") + outSummary;
          imageGenLedgerList.appendChild(row);
        }
      } catch {
        // ignore
      }
    }

    if (imageGenLedgerDetails) {
      imageGenLedgerDetails.addEventListener("toggle", () => {
        if (imageGenLedgerDetails.open) {
          loadImageGenLedger();
        }
      });
    }

    async function loadImageGenSettings() {
      if (!authenticated || !imageGenEnabledInput) return;
      try {
        const res = await apiFetch("/api/settings/image-gen");
        if (!res.ok) return;
        const data = await res.json();
        applyImageGenSettingsUi(data);
        if (imageGenLedgerDetails?.open) {
          loadImageGenLedger();
        }
      } catch {
        // ignore
      }
    }

    if (saveImageGenBtn) {
      saveImageGenBtn.addEventListener("click", async () => {
        saveImageGenBtn.disabled = true;
        if (imageGenFormMsg) imageGenFormMsg.textContent = "保存中…";
        try {
          const payload = readImageGenFormFields();
          const rawKey = imageGenApiKeyInput?.value || "";
          if (rawKey.trim()) {
            payload.apiKey = rawKey.trim();
          }
          const res = await apiFetch("/api/settings/image-gen", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (imageGenFormMsg) imageGenFormMsg.textContent = data.error || "保存失败";
          } else {
            applyImageGenSettingsUi(data);
            if (imageGenFormMsg) imageGenFormMsg.textContent = "已保存并即时生效。";
          }
        } catch {
          if (imageGenFormMsg) imageGenFormMsg.textContent = "网络异常，保存失败。";
        } finally {
          saveImageGenBtn.disabled = false;
        }
      });
    }

    if (clearImageGenKeyBtn) {
      clearImageGenKeyBtn.addEventListener("click", async () => {
        clearImageGenKeyBtn.disabled = true;
        if (imageGenFormMsg) imageGenFormMsg.textContent = "正在清除 Key…";
        try {
          const payload = {
            ...readImageGenFormFields(),
            clearApiKey: true,
          };
          const res = await apiFetch("/api/settings/image-gen", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (imageGenFormMsg) imageGenFormMsg.textContent = data.error || "清除失败";
          } else {
            applyImageGenSettingsUi(data);
            if (imageGenFormMsg) imageGenFormMsg.textContent = "已清除已保存的 API Key。";
          }
        } catch {
          if (imageGenFormMsg) imageGenFormMsg.textContent = "网络异常，清除失败。";
        } finally {
          clearImageGenKeyBtn.disabled = false;
        }
      });
    }

    if (testImageGenBtn) {
      testImageGenBtn.addEventListener("click", async () => {
        testImageGenBtn.disabled = true;
        const generateSample = Boolean(imageGenTestSampleInput?.checked);
        if (imageGenFormMsg) {
          imageGenFormMsg.textContent = generateSample
            ? "正在发起 1 次计费生图实测，请稍候…"
            : "正在探测接口连通性…";
        }
        try {
          const fields = readImageGenFormFields();
          const payload = {
            baseUrl: fields.baseUrl,
            model: fields.model,
            size: fields.size,
            quality: fields.quality,
            outputFormat: fields.outputFormat,
            outputCompression: fields.outputCompression,
            generateSample,
          };
          const rawKey = imageGenApiKeyInput?.value || "";
          if (rawKey.trim()) {
            payload.apiKey = rawKey.trim();
          }
          const res = await apiFetch("/api/settings/image-gen/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (imageGenFormMsg) imageGenFormMsg.textContent = data.error || "测试失败";
          } else {
            if (imageGenFormMsg) imageGenFormMsg.textContent = (data.ok ? "✓ " : "✗ ") + (data.message || "");
            if (generateSample) {
              loadImageGenLedger();
            }
          }
        } catch {
          if (imageGenFormMsg) imageGenFormMsg.textContent = "网络异常，测试失败。";
        } finally {
          testImageGenBtn.disabled = false;
        }
      });
    }

    function applyTtsSettingsUi(data) {
      if (!data || typeof data !== "object") return;
      const enabled = Boolean(data.enabled);
      const baseSpeed = Number(data.baseSpeed || 0.95);
      const minSpeed = Number(data.minSpeed || 0.8);
      const maxSpeed = Number(data.maxSpeed || 1.25);
      const dyn = data.dynamicSpeedEnabled !== false;
      const styleOffset = data.styleOffsetEnabled === true;
      const refId = String(data.referenceId || "");
      const model = String(data.model || "s3-pro-free");

      if (ttsEnabledInput) ttsEnabledInput.checked = enabled;
      if (ttsReferenceIdInput) ttsReferenceIdInput.value = refId;
      if (ttsBaseSpeedRange) ttsBaseSpeedRange.value = baseSpeed.toFixed(2);
      if (ttsBaseSpeedInput) ttsBaseSpeedInput.value = baseSpeed.toFixed(2);
      if (ttsDynamicSpeedInput) ttsDynamicSpeedInput.checked = dyn;
      if (ttsStyleOffsetInput) ttsStyleOffsetInput.checked = styleOffset;
      if (ttsMinSpeedInput) ttsMinSpeedInput.value = minSpeed.toFixed(2);
      if (ttsMaxSpeedInput) ttsMaxSpeedInput.value = maxSpeed.toFixed(2);
      if (ttsModelInput) ttsModelInput.value = model;
      if (ttsApiKeyInput) {
        ttsApiKeyInput.value = "";
        ttsApiKeyInput.placeholder = data.hasApiKey
          ? "已保存 " + (data.apiKeyMasked || "****") + "，留空保持不变"
          : "粘贴 Fish Audio API Key";
      }
      if (clearTtsKeyBtn) {
        clearTtsKeyBtn.style.display = data.hasApiKey ? "inline-flex" : "none";
      }
      const shortRef = refId.length > 6 ? "…" + refId.slice(-5) : refId;
      const summaryText = enabled
        ? "基准 " + baseSpeed.toFixed(2) + "x · " + (dyn ? "动态开" : "动态关") + (shortRef ? " · " + shortRef : "")
        : "未启用";
      if (ttsSummarySub) ttsSummarySub.textContent = summaryText;
      if (ttsStatusTag) ttsStatusTag.textContent = enabled ? "已启用" : "未启用";
    }

    function readTtsFormFields() {
      return {
        enabled: Boolean(ttsEnabledInput?.checked),
        referenceId: (ttsReferenceIdInput?.value || "").trim(),
        baseSpeed: Number(ttsBaseSpeedInput?.value || 0.95),
        dynamicSpeedEnabled: Boolean(ttsDynamicSpeedInput?.checked),
        styleOffsetEnabled: Boolean(ttsStyleOffsetInput?.checked),
        minSpeed: Number(ttsMinSpeedInput?.value || 0.8),
        maxSpeed: Number(ttsMaxSpeedInput?.value || 1.25),
        model: (ttsModelInput?.value || "").trim(),
      };
    }

    async function loadTtsSettings() {
      if (!authenticated || !ttsEnabledInput) return;
      try {
        const res = await apiFetch("/api/settings/tts");
        if (!res.ok) return;
        const data = await res.json();
        applyTtsSettingsUi(data);
      } catch {
        // ignore
      }
    }

    if (ttsBaseSpeedRange && ttsBaseSpeedInput) {
      ttsBaseSpeedRange.addEventListener("input", () => {
        ttsBaseSpeedInput.value = Number(ttsBaseSpeedRange.value).toFixed(2);
      });
      ttsBaseSpeedInput.addEventListener("input", () => {
        const v = Number(ttsBaseSpeedInput.value);
        if (Number.isFinite(v) && v >= 0.5 && v <= 2.0) {
          ttsBaseSpeedRange.value = v.toFixed(2);
        }
      });
    }

    if (saveTtsBtn) {
      saveTtsBtn.addEventListener("click", async () => {
        saveTtsBtn.disabled = true;
        if (ttsFormMsg) ttsFormMsg.textContent = "保存中…";
        try {
          const payload = readTtsFormFields();
          const rawKey = ttsApiKeyInput?.value || "";
          if (rawKey.trim()) {
            payload.apiKey = rawKey.trim();
          }
          const res = await apiFetch("/api/settings/tts", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (ttsFormMsg) ttsFormMsg.textContent = data.error || "保存失败";
          } else {
            applyTtsSettingsUi(data);
            if (ttsFormMsg) ttsFormMsg.textContent = "已保存并即时生效。";
          }
        } catch {
          if (ttsFormMsg) ttsFormMsg.textContent = "网络异常，保存失败。";
        } finally {
          saveTtsBtn.disabled = false;
        }
      });
    }

    if (clearTtsKeyBtn) {
      clearTtsKeyBtn.addEventListener("click", async () => {
        clearTtsKeyBtn.disabled = true;
        if (ttsFormMsg) ttsFormMsg.textContent = "正在清除 Key…";
        try {
          const payload = {
            ...readTtsFormFields(),
            clearApiKey: true,
          };
          const res = await apiFetch("/api/settings/tts", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (ttsFormMsg) ttsFormMsg.textContent = data.error || "清除失败";
          } else {
            applyTtsSettingsUi(data);
            if (ttsFormMsg) ttsFormMsg.textContent = "已清除已保存的 API Key。";
          }
        } catch {
          if (ttsFormMsg) ttsFormMsg.textContent = "网络异常，清除失败。";
        } finally {
          clearTtsKeyBtn.disabled = false;
        }
      });
    }

    if (testTtsBtn) {
      testTtsBtn.addEventListener("click", async () => {
        testTtsBtn.disabled = true;
        if (ttsFormMsg) ttsFormMsg.textContent = "正在调用 1 次 Fish Audio 合成试听…";
        try {
          const payload = readTtsFormFields();
          const rawKey = ttsApiKeyInput?.value || "";
          if (rawKey.trim()) {
            payload.apiKey = rawKey.trim();
          }
          const res = await apiFetch("/api/settings/tts/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            if (ttsFormMsg) ttsFormMsg.textContent = data.error || "试听失败";
          } else {
            if (ttsFormMsg) ttsFormMsg.textContent = "✓ " + (data.message || "试听合成成功");
            if (ttsPreviewAudio && data.audioDataUrl) {
              ttsPreviewAudio.src = data.audioDataUrl;
              ttsPreviewAudio.style.display = "block";
              ttsPreviewAudio.play().catch(() => {});
            }
          }
        } catch {
          if (ttsFormMsg) ttsFormMsg.textContent = "网络异常，试听失败。";
        } finally {
          testTtsBtn.disabled = false;
        }
      });
    }

    // 保留 /api/attachments/file 兼容提示引用（单文件独立上传接口契约一致）
    void "/api/attachments/file";

    loadHistory();
  </script>
</body>
</html>`;
}

/**
 * 统一气泡底行回执与右侧抽屉的出站清洗口径（与前端内联逻辑严格一致）
 * @param {{
 *   rawLength?: number,
 *   cleanLength?: number,
 *   hadThinking?: boolean,
 *   hadToolCallMarkup?: boolean,
 *   ranToolLoop?: boolean,
 *   hadStickerTag?: boolean,
 *   hadVoiceTag?: boolean
 * } | null | undefined} cln
 * @returns {{ summaryLabel: string, detailText: string, drawerText: string }}
 */
export function resolveOutboundCleaningDisplay(cln) {
  const c = cln && typeof cln === "object" ? cln : {};
  const rawLen = c.rawLength ?? 0;
  const cleanLen = c.cleanLength ?? 0;
  const hadThinking = Boolean(c.hadThinking);
  const hadToolCallMarkup = Boolean(c.hadToolCallMarkup);
  const ranToolLoop = Boolean(c.ranToolLoop);
  const hadStickerTag = Boolean(c.hadStickerTag);
  const hadVoiceTag = Boolean(c.hadVoiceTag);

  /** @type {string[]} */
  const tags = [];
  if (hadThinking) tags.push("思考已剥离");
  if (hadToolCallMarkup) tags.push("查阅标记已清洗");
  if (hadStickerTag) tags.push("表情标记");
  if (hadVoiceTag) tags.push("语音标记");

  const hasCleaning =
    hadThinking ||
    hadToolCallMarkup ||
    hadStickerTag ||
    hadVoiceTag ||
    rawLen !== cleanLen;

  if (hasCleaning) {
    const detailTag = tags.length > 0 ? tags.join("、") : "内容已清洗";
    return {
      summaryLabel: detailTag,
      detailText: `${rawLen} → ${cleanLen} 字（${detailTag}）`,
      drawerText: `${rawLen} → ${cleanLen} 字（${detailTag}）`,
    };
  }
  if (ranToolLoop) {
    return {
      summaryLabel: "原文直出（含查阅）",
      detailText: `原文直出（含查阅） · ${cleanLen} 字`,
      drawerText: `原文直出（含查阅） · ${cleanLen} 字`,
    };
  }
  return {
    summaryLabel: "原文直出",
    detailText: `原文直出 · ${cleanLen} 字`,
    drawerText: `原文直出 · ${cleanLen} 字`,
  };
}

/**
 * 纯函数版 diagnostics 按 eventId 去重合并（与 WebUI 内联逻辑一致，供单测验证）
 * @param {Array<Record<string, any>>} list
 * @param {Record<string, any> | null | undefined} diag
 * @param {number} [maxLen]
 * @returns {Array<Record<string, any>>}
 */
export function mergeDiagnosticsList(list, diag, maxLen = 50) {
  const next = Array.isArray(list) ? list.slice() : [];
  if (!diag || typeof diag !== "object") return next;
  const evId = diag.eventId ? String(diag.eventId) : "";
  if (evId) {
    const idx = next.findIndex((item) => item && item.eventId === evId);
    if (idx >= 0) {
      next[idx] = { ...next[idx], ...diag };
    } else {
      next.push({ ...diag });
    }
  } else {
    next.push({ ...diag });
  }
  const cap = Math.max(1, Math.trunc(Number(maxLen) || 50));
  return next.length > cap ? next.slice(next.length - cap) : next;
}

/**
 * 纯函数版前端图片气泡类型判定（与 WebUI 内联逻辑一致，供单测验证）：
 * 普通生成图片（isGeneratedImage=true / mediaKind="image" / /api/attachments/generated/*）绝不误判为表情包。
 * @param {import('../types.mjs').OutboundAction | null | undefined} action
 * @returns {boolean}
 */
export function isActionSticker(action) {
  if (!action || typeof action !== "object") return false;
  if (action.isGeneratedImage === true || action.mediaKind === "image") return false;
  if (String(action.imageUrl || "").startsWith("/api/attachments/generated/")) return false;
  if (action.isSticker === true || action.stickerName) return true;
  return !action.text;
}
