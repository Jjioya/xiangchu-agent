// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  hasPathTraversal,
  sanitizeSafeFileName,
  readZipEntries,
} from "./file-utils.mjs";
import {
  DEFAULT_APP_TIMEZONE,
  getDatePartsInTimeZone,
} from "./clock.mjs";

export const DEFAULT_MAX_BOOK_BYTES = 50 * 1024 * 1024;
export const ALLOWED_BOOK_EXTENSIONS = new Set([".epub", ".txt"]);

const TXT_CHAPTER_HEADING_RE =
  /^\s*(?:第[零一二三四五六七八九十百千万两\d]{1,9}[章节回卷集部篇]|Chapter\s+\d+|CHAPTER\s+\d+|序章|序言|楔子|引子|前言|尾声|番外|后记)(?:[\s:：·—\-.、].{0,60})?$/i;

/**
 * 去除书名/章节名外层常见书名号、中英文弯直引号以及末尾括号作者后缀
 * @param {string} text
 * @returns {string}
 */
function stripBookTitleWrappers(text) {
  let cur = String(text || "").trim();
  const wrapperPairs = [
    ["《", "》"],
    ["「", "」"],
    ["『", "』"],
    ["【", "】"],
    ["“", "”"],
    ["‘", "’"],
    ['"', '"'],
    ["'", "'"],
  ];
  for (let i = 0; i < 6; i += 1) {
    const before = cur;
    for (const [open, close] of wrapperPairs) {
      if (cur.startsWith(open) && cur.endsWith(close) && cur.length > open.length + close.length) {
        cur = cur.slice(open.length, cur.length - close.length).trim();
      }
    }
    cur = cur.replace(/(?:\s*[（(][^()（）]{1,40}[）)])+\s*$/u, "").trim();
    if (cur === before) break;
  }
  return cur;
}

/**
 * 规范化书名/章节名用于等值比较（包含中文弯引号“”‘’、书名号与常见括号作者后缀）
 * @param {string} text
 * @returns {string}
 */
function normalizeBookTitleForCompare(text) {
  return stripBookTitleWrappers(text)
    .replace(/[《》「」『』【】“”‘’"'\s]+/gu, "")
    .trim()
    .toLowerCase();
}

/**
 * 去重章节标题中的重复书名：
 * 1. 若章节名与书名等价（忽略外层书名号/中英文弯直引号与常见末尾括号作者后缀），返回空串；
 * 2. 若章节名以书名开头并紧接闭引号/书名号或常见分隔符，剥离重复书名前缀，保留真正章节名。
 *
 * @param {string} bookTitle
 * @param {string} chapterTitle
 * @returns {string}
 */
export function dedupeBookChapterTitle(bookTitle, chapterTitle) {
  const rawChapter = String(chapterTitle || "").trim();
  if (!rawChapter) return "";
  const rawBook = String(bookTitle || "").trim();
  if (!rawBook) return rawChapter;

  const normBook = normalizeBookTitleForCompare(rawBook);
  const normChapter = normalizeBookTitleForCompare(rawChapter);
  if (normBook && normChapter === normBook) {
    return "";
  }

  const strippedBook = stripBookTitleWrappers(rawBook);
  const candidates = Array.from(
    new Set([rawBook, strippedBook].map((s) => s.trim()).filter(Boolean))
  ).sort((a, b) => b.length - a.length);

  let working = rawChapter;
  const openRe = /^[《「『【“‘"'\s]+/u;
  const hadLeadingWrapper = /^[《「『【“‘"']/u.test(working);
  working = working.replace(openRe, "");

  for (const cand of candidates) {
    if (working.length < cand.length) continue;
    if (working.slice(0, cand.length).toLowerCase() !== cand.toLowerCase()) continue;

    let rest = working.slice(cand.length);
    const closeMatch = rest.match(/^[》」』】”’"']+/u);
    if (closeMatch) {
      rest = rest.slice(closeMatch[0].length);
    }
    // 兼容书名后紧跟括号作者后缀，如「《三体》（刘慈欣） - 第一章」
    rest = rest.replace(/^(?:\s*[（(][^()（）]{1,40}[）)])+/u, "");

    if (!rest.trim()) {
      return "";
    }
    const sepMatch = rest.match(/^[\s:：·•・—\-–－_|/、，,]+/u);
    if (sepMatch) {
      const cleaned = rest.slice(sepMatch[0].length).trim();
      return cleaned && normalizeBookTitleForCompare(cleaned) !== normBook ? cleaned : "";
    }
    if (closeMatch || hadLeadingWrapper) {
      const cleaned = rest.trim();
      return cleaned && normalizeBookTitleForCompare(cleaned) !== normBook ? cleaned : "";
    }
  }

  return rawChapter;
}

/**
 * 计算 Buffer 的 SHA-256 哈希（用于电子书严格内容去重）
 * @param {Buffer} buf
 * @returns {string}
 */
export function computeBufferSha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * 校验电子书上传（优先 .epub，兼容 .txt，严防路径穿越与非法容器魔数）
 * @param {Buffer} buf
 * @param {string} rawFileName
 * @param {number} [maxBytes]
 * @returns {{
 *   ok: true,
 *   format: 'epub'|'txt',
 *   ext: string,
 *   fileName: string,
 *   titleFallback: string,
 *   size: number
 * } | {
 *   ok: false,
 *   statusCode: 400 | 413,
 *   error: string
 * }}
 */
export function validateBookUpload(
  buf,
  rawFileName,
  maxBytes = DEFAULT_MAX_BOOK_BYTES
) {
  const nameStr = String(rawFileName || "").trim();
  if (hasPathTraversal(nameStr)) {
    return {
      ok: false,
      statusCode: 400,
      error: "非法电子书文件名或检测到路径穿越字符",
    };
  }

  const ext = path.extname(nameStr).toLowerCase();
  if (!ext || !ALLOWED_BOOK_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      statusCode: 400,
      error: `不支持的电子书格式 "${ext || "(无)"}"（优先支持 .epub，兼容 .txt）`,
    };
  }

  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: "电子书文件内容为空",
    };
  }

  if (buf.length > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      statusCode: 413,
      error: `电子书文件超过大小上限（最大允许 ${limitMb}MB）`,
    };
  }

  if (ext === ".epub") {
    const isZip =
      buf.length >= 4 &&
      buf[0] === 0x50 &&
      buf[1] === 0x4b &&
      (buf[2] === 0x03 || buf[2] === 0x05) &&
      (buf[3] === 0x04 || buf[3] === 0x06);
    if (!isZip) {
      return {
        ok: false,
        statusCode: 400,
        error: "EPUB 文件头校验失败（非有效 ZIP/EPUB 容器）",
      };
    }
  }

  const safeName = sanitizeSafeFileName(nameStr, `book${ext}`);
  const titleFallback = safeName.slice(0, safeName.length - ext.length).trim() || "未命名书籍";

  return {
    ok: true,
    format: /** @type {'epub'|'txt'} */ (ext === ".epub" ? "epub" : "txt"),
    ext,
    fileName: safeName,
    titleFallback,
    size: buf.length,
  };
}

/**
 * 解码 HTML 实体并剥离标签
 * @param {string} raw
 * @returns {string}
 */
function decodeHtmlEntities(raw) {
  return String(raw || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

/**
 * 从单章 XHTML/HTML 中提取干净标题与自然段数组
 * @param {string} html
 * @returns {{ heading: string, paragraphs: string[] }}
 */
function parseXhtmlChapter(html) {
  const cleaned = String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");

  let heading = "";
  const headingMatch =
    cleaned.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i) ||
    cleaned.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (headingMatch) {
    heading = decodeHtmlEntities(headingMatch[1].replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
  }

  const bodyMatch = cleaned.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  const bodyHtml = bodyMatch ? bodyMatch[1] : cleaned;

  const textWithBreaks = decodeHtmlEntities(
    bodyHtml
      .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  );

  const paragraphs = textWithBreaks
    .split(/\r?\n+/)
    .map((line) => line.replace(/[ \t\u3000]+/g, " ").trim())
    .filter((line) => line.length > 0);

  // 若首段与章节标题完全相同且后面还有正文段落，避免朗读重复标题
  if (heading && paragraphs.length > 1 && paragraphs[0] === heading) {
    paragraphs.shift();
  }

  return { heading, paragraphs };
}

/**
 * 一次性拆解 EPUB 脊柱/目录为结构化章节与段落数组（供写入 SQLite 缓存）
 * @param {Buffer} epubBuf
 * @param {string} fallbackTitle
 * @returns {{ title: string, author: string, chapters: Array<{ title: string, paragraphs: string[] }> }}
 */
export function splitEpubChapters(epubBuf, fallbackTitle = "未命名书籍") {
  const entries = readZipEntries(epubBuf, {
    maxEntries: 500,
    maxTotalDecompressedBytes: 32 * 1024 * 1024,
  });

  let bookTitle = fallbackTitle;
  let bookAuthor = "";
  /** @type {string[]} */
  let orderedHtmlPaths = [];
  /** @type {Map<string, string>} */
  const tocTitles = new Map();

  const opfEntry = Array.from(entries.keys()).find((k) =>
    k.toLowerCase().endsWith(".opf")
  );
  if (opfEntry) {
    const opfXml = entries.get(opfEntry)?.toString("utf8") || "";
    const opfDir = path.posix.dirname(opfEntry);

    const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i);
    if (titleMatch) {
      const extractedTitle = decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ""))
        .replace(/\s+/g, " ")
        .trim();
      if (extractedTitle) bookTitle = extractedTitle;
    }

    const authorMatch = opfXml.match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i);
    if (authorMatch) {
      bookAuthor = decodeHtmlEntities(authorMatch[1].replace(/<[^>]+>/g, ""))
        .replace(/\s+/g, " ")
        .trim();
    }

    /** @type {Map<string, string>} */
    const idToHref = new Map();
    const itemRe = /<item\b([^>]+)>/gi;
    let m;
    while ((m = itemRe.exec(opfXml)) !== null) {
      const attrs = m[1];
      const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
      const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      if (idMatch && hrefMatch) {
        const rawHref = hrefMatch[1].split("#")[0];
        const decodedHref = (() => {
          try {
            return decodeURIComponent(rawHref);
          } catch {
            return rawHref;
          }
        })();
        const resolved =
          opfDir && opfDir !== "."
            ? path.posix.normalize(path.posix.join(opfDir, decodedHref))
            : path.posix.normalize(decodedHref);
        idToHref.set(idMatch[1], resolved);
      }
    }

    // 尝试解析 NCX 目录获取更准确的章节标题
    const ncxEntry = Array.from(entries.keys()).find((k) =>
      k.toLowerCase().endsWith(".ncx")
    );
    if (ncxEntry) {
      const ncxXml = entries.get(ncxEntry)?.toString("utf8") || "";
      const ncxDir = path.posix.dirname(ncxEntry);
      const navPointRe =
        /<navPoint\b[^>]*>[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content\b[^>]*src\s*=\s*["']([^"']+)["']/gi;
      let nm;
      while ((nm = navPointRe.exec(ncxXml)) !== null) {
        const label = decodeHtmlEntities(nm[1].replace(/<[^>]+>/g, ""))
          .replace(/\s+/g, " ")
          .trim();
        const srcBase = nm[2].split("#")[0];
        const resolvedSrc =
          ncxDir && ncxDir !== "."
            ? path.posix.normalize(path.posix.join(ncxDir, srcBase))
            : path.posix.normalize(srcBase);
        if (label && !tocTitles.has(resolvedSrc)) {
          tocTitles.set(resolvedSrc, label);
        }
      }
    }

    const itemrefRe = /<itemref\b[^>]*\bidref\s*=\s*["']([^"']+)["'][^>]*>/gi;
    while ((m = itemrefRe.exec(opfXml)) !== null) {
      const href = idToHref.get(m[1]);
      if (href && entries.has(href)) {
        orderedHtmlPaths.push(href);
      }
    }
  }

  if (orderedHtmlPaths.length === 0) {
    orderedHtmlPaths = Array.from(entries.keys())
      .filter((k) => /\.(?:xhtml|html|htm)$/i.test(k))
      .sort();
  }

  /** @type {Array<{ title: string, paragraphs: string[] }>} */
  const chapters = [];
  for (const htmlPath of orderedHtmlPaths) {
    const buf = entries.get(htmlPath);
    if (!buf) continue;
    const { heading, paragraphs } = parseXhtmlChapter(buf.toString("utf8"));
    if (paragraphs.length === 0) continue;
    const title =
      tocTitles.get(htmlPath) || heading || `第 ${chapters.length + 1} 章`;
    chapters.push({ title, paragraphs });
  }

  return { title: bookTitle, author: bookAuthor, chapters };
}

/**
 * 一次性按章节正则拆解 TXT 电子书为结构化章节与段落数组
 * @param {string} rawText
 * @param {string} fallbackTitle
 * @returns {{ title: string, author: string, chapters: Array<{ title: string, paragraphs: string[] }> }}
 */
export function splitTxtChapters(rawText, fallbackTitle = "未命名书籍") {
  const cleanText = String(rawText || "").replace(/^\uFEFF/, "");
  const lines = cleanText.split(/\r?\n/);

  /** @type {Array<{ title: string, paragraphs: string[] }>} */
  const chapters = [];
  /** @type {{ title: string, paragraphs: string[] } | null} */
  let current = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/[ \t\u3000]+/g, " ").trim();
    if (!line) continue;

    if (TXT_CHAPTER_HEADING_RE.test(line)) {
      if (current && current.paragraphs.length > 0) {
        chapters.push(current);
      }
      current = { title: line, paragraphs: [] };
      continue;
    }

    if (!current) {
      current = { title: fallbackTitle || "正文", paragraphs: [] };
    }
    current.paragraphs.push(line);
  }

  if (current && current.paragraphs.length > 0) {
    chapters.push(current);
  }

  return {
    title: fallbackTitle || "未命名书籍",
    author: "",
    chapters,
  };
}

/**
 * 将完整自然段合并为 1~3 条充实朗读段落（每条约 120~260 字，对应语音 30 秒到 1 分多钟）：
 * - 严禁把正常自然段切碎成两三句的碎句；
 * - 单次念书语音严格不超过 3 条；
 * - 仅当单个自然段超长（> 320 字）且尚有段落名额时，才按句末标点均衡拆分为充实大段。
 *
 * @param {string[]} paragraphs
 * @param {{ minChars?: number, targetMaxChars?: number, maxSegments?: number }} [opts]
 * @returns {string[]}
 */
export function mergeParagraphsIntoReadingSegments(paragraphs, opts = {}) {
  const minChars = Math.max(60, Number(opts.minChars) || 120);
  const targetMaxChars = Math.max(minChars + 40, Number(opts.targetMaxChars) || 260);
  const maxSegments = Math.min(3, Math.max(1, Number(opts.maxSegments) || 3));

  const cleaned = (Array.isArray(paragraphs) ? paragraphs : [])
    .map((p) => String(p || "").replace(/[ \t\u3000]+/g, " ").trim())
    .filter(Boolean);

  if (cleaned.length === 0) return [];

  // 若某个自然段本身超长（> targetMaxChars + 60），按完整句末标点均衡拆分为充实大段（绝不切碎）
  /** @type {string[]} */
  const normalizedUnits = [];
  for (const para of cleaned) {
    if (para.length <= targetMaxChars + 60) {
      normalizedUnits.push(para);
      continue;
    }
    const sentences = para
      .split(/(?<=[。！？!?…]+)/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (sentences.length <= 1) {
      normalizedUnits.push(para);
      continue;
    }
    let chunk = "";
    for (const s of sentences) {
      if (chunk && chunk.length >= minChars && chunk.length + s.length > targetMaxChars) {
        normalizedUnits.push(chunk.trim());
        chunk = s;
      } else {
        chunk = chunk ? `${chunk}${s}` : s;
      }
    }
    if (chunk.trim()) normalizedUnits.push(chunk.trim());
  }

  /** @type {string[]} */
  const segments = [];
  let current = "";

  for (const unit of normalizedUnits) {
    if (!current) {
      current = unit;
      continue;
    }
    const combinedLen = current.length + 1 + unit.length;
    if (current.length < minChars || combinedLen <= targetMaxChars) {
      current = `${current}\n${unit}`;
    } else if (segments.length < maxSegments - 1) {
      segments.push(current.trim());
      current = unit;
    } else {
      // 已达最后 1 个名额：并入当前段以严格保证不超过 maxSegments（3 条）
      current = `${current}\n${unit}`;
    }
  }
  if (current.trim()) {
    segments.push(current.trim());
  }

  // 若末段过短（< minChars）且前面已有段，优先并回前一段避免尾段碎句
  while (
    segments.length > 1 &&
    segments[segments.length - 1].length < minChars &&
    segments[segments.length - 2].length + segments[segments.length - 1].length <=
      targetMaxChars + 80
  ) {
    const tail = /** @type {string} */ (segments.pop());
    segments[segments.length - 1] = `${segments[segments.length - 1]}\n${tail}`;
  }

  return segments.slice(0, maxSegments);
}

/**
 * 兼容导出：将文本按完整自然段合并为 1~3 条充实朗读段落（严禁切分成两三句的碎句，单次不超过 3 条）
 * @param {string} text
 * @returns {string[]}
 */
export function splitPassageIntoShortSegments(text) {
  const paras = String(text || "")
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
  return mergeParagraphsIntoReadingSegments(paras);
}

/**
 * 原生书库管理器：
 * - 支持 WebChat 上传（.epub 优先，.txt 兼容）与只读挂载 books.externalDir（不复制原文件）；
 * - 入库前严格 SHA-256 哈希去重，绝不重复拆分；
 * - 首次入库一次拆章拆段缓存入 agent.sqlite，后续按 (chapter_index, paragraph_index) 索引秒开；
 * - 支撑「今晚念一段」：提取下一小段、切 2~3 条短句、附带推荐 [voice: 温柔/轻声] 提示并自动推进书签。
 */
export class BookLibrary {
  /**
   * @param {{
   *   store: import('./session-store.mjs').SessionStore,
   *   getBooksConfig: () => import('../types.mjs').BooksConfig | undefined,
   *   getTimeZone?: () => string | undefined,
   *   projectRoot?: string,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.store = opts.store;
    this.getBooksConfig = opts.getBooksConfig;
    this.getTimeZone = opts.getTimeZone;
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    this.logger = opts.logger ?? console;
  }

  /**
   * @returns {string}
   */
  getUploadDir() {
    const cfg = this.getBooksConfig();
    const raw = cfg?.uploadDir || "./data/books";
    return path.isAbsolute(raw) ? raw : path.resolve(this.projectRoot, raw);
  }

  /**
   * @returns {string}
   */
  getExternalDir() {
    const cfg = this.getBooksConfig();
    const raw = String(cfg?.externalDir || "").trim();
    if (!raw) return "";
    return path.isAbsolute(raw) ? raw : path.resolve(this.projectRoot, raw);
  }

  /**
   * @returns {number}
   */
  getMaxBookBytes() {
    const cfg = this.getBooksConfig();
    return Math.max(1024, Number(cfg?.maxBookBytes) || DEFAULT_MAX_BOOK_BYTES);
  }

  /**
   * 上传电子书入库（严格 SHA-256 去重 + 一次拆章拆段缓存）
   * @param {Buffer} buf
   * @param {string} rawFileName
   * @param {{ title?: string, now?: number }} [opts]
   * @returns {{
   *   ok: true,
   *   deduplicated: boolean,
   *   book: import('../types.mjs').BookRecord,
   *   bookmark: import('../types.mjs').BookBookmarkRecord
   * } | {
   *   ok: false,
   *   statusCode: 400 | 413,
   *   error: string
   * }}
   */
  ingestUpload(buf, rawFileName, opts = {}) {
    const check = validateBookUpload(buf, rawFileName, this.getMaxBookBytes());
    if (!check.ok) {
      return check;
    }

    const sha256 = computeBufferSha256(buf);
    const existing = this.store.getBookByHash(sha256);
    if (existing) {
      const bm = this.store.getBookBookmark(existing.id) ?? {
        book_id: existing.id,
        chapter_index: 0,
        paragraph_index: 0,
        updated_at: existing.created_at,
      };
      return {
        ok: true,
        deduplicated: true,
        book: existing,
        bookmark: bm,
      };
    }

    const fallbackTitle = String(opts.title || "").trim() || check.titleFallback;
    let parsed;
    try {
      parsed =
        check.format === "epub"
          ? splitEpubChapters(buf, fallbackTitle)
          : splitTxtChapters(buf.toString("utf8"), fallbackTitle);
    } catch (err) {
      return {
        ok: false,
        statusCode: 400,
        error: `电子书解析失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (parsed.chapters.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        error: "电子书中未提取到可读章节正文",
      };
    }

    const uploadDir = this.getUploadDir();
    fs.mkdirSync(uploadDir, { recursive: true });
    const storedFileName = `${sha256.slice(0, 16)}_${check.fileName}`;
    const storedPath = path.join(uploadDir, storedFileName);
    if (!fs.existsSync(storedPath)) {
      fs.writeFileSync(storedPath, buf, { mode: 0o600 });
    }

    const saved = this.store.saveBookWithChapters({
      sha256,
      title: String(opts.title || "").trim() || parsed.title || fallbackTitle,
      author: parsed.author,
      format: check.format,
      sourceType: "upload",
      filePath: storedPath,
      fileSize: check.size,
      chapters: parsed.chapters,
      now: opts.now ?? Date.now(),
    });

    return {
      ok: true,
      deduplicated: saved.deduplicated,
      book: saved.book,
      bookmark: saved.bookmark,
    };
  }

  /**
   * 扫描只读外部书库目录 books.externalDir（不复制原文件，.epub 优先，SHA-256 去重）
   * @param {number} [now]
   * @returns {{ scanned: number, added: number, skipped: number }}
   */
  scanExternalDir(now = Date.now()) {
    const extDir = this.getExternalDir();
    if (!extDir || !fs.existsSync(extDir)) {
      return { scanned: 0, added: 0, skipped: 0 };
    }

    let entries;
    try {
      entries = fs.readdirSync(extDir, { withFileTypes: true });
    } catch (err) {
      this.logger.warn(
        `[books] Failed to read externalDir "${extDir}": ${err instanceof Error ? err.message : String(err)}`
      );
      return { scanned: 0, added: 0, skipped: 0 };
    }

    // 严格只读补录过滤：自动忽略隐藏文件（如 .progress.json）与非书说明文件（如 怎么放.md / *.json），仅扫描 .epub / .txt 且 .epub 优先
    const files = entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .map((e) => ({
        name: e.name,
        ext: path.extname(e.name).toLowerCase(),
      }))
      .filter((f) => ALLOWED_BOOK_EXTENSIONS.has(f.ext))
      .sort((a, b) => {
        if (a.ext === b.ext) return a.name.localeCompare(b.name);
        return a.ext === ".epub" ? -1 : 1;
      });

    let scanned = 0;
    let added = 0;
    let skipped = 0;
    const maxBytes = this.getMaxBookBytes();

    for (const f of files) {
      const fullPath = path.join(extDir, f.name);
      let realPath;
      try {
        realPath = fs.realpathSync(fullPath);
        const stat = fs.statSync(realPath);
        if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
          skipped += 1;
          continue;
        }
      } catch {
        skipped += 1;
        continue;
      }

      scanned += 1;
      try {
        const buf = fs.readFileSync(realPath);
        const sha256 = computeBufferSha256(buf);
        if (this.store.getBookByHash(sha256)) {
          skipped += 1;
          continue;
        }

        const check = validateBookUpload(buf, f.name, maxBytes);
        if (!check.ok) {
          skipped += 1;
          continue;
        }

        const parsed =
          check.format === "epub"
            ? splitEpubChapters(buf, check.titleFallback)
            : splitTxtChapters(buf.toString("utf8"), check.titleFallback);
        if (parsed.chapters.length === 0) {
          skipped += 1;
          continue;
        }

        const res = this.store.saveBookWithChapters({
          sha256,
          title: parsed.title || check.titleFallback,
          author: parsed.author,
          format: check.format,
          sourceType: "external",
          filePath: realPath,
          fileSize: check.size,
          chapters: parsed.chapters,
          now,
        });
        if (res.deduplicated) skipped += 1;
        else added += 1;
      } catch (err) {
        skipped += 1;
        this.logger.warn(
          `[books] Skipped external book "${f.name}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    return { scanned, added, skipped };
  }

  /**
   * 列举书库内所有书籍及当前「章 + 段」书签
   * @param {{ scanExternal?: boolean }} [opts]
   */
  listBooks(opts = {}) {
    if (opts.scanExternal !== false && this.getExternalDir()) {
      this.scanExternalDir();
    }
    return this.store.listBooks();
  }

  /**
   * 查询单本书的章节目录（chapterIndex / title / 段数 / 字数）及当前书签位置
   * @param {string} [bookQuery]
   * @param {{ limit?: number, offset?: number, now?: number }} [opts]
   * @returns {{
   *   ok: true,
   *   book: import('../types.mjs').BookRecord,
   *   totalChapters: number,
   *   offset: number,
   *   returnedCount: number,
   *   truncated: boolean,
   *   chapters: Array<{ chapterIndex: number, title: string, paragraphCount: number, charCount: number }>,
   *   bookmark: import('../types.mjs').BookBookmarkRecord
   * } | {
   *   ok: false,
   *   error: string
   * }}
   */
  listBookChapters(bookQuery = "", opts = {}) {
    if (this.getExternalDir()) {
      this.scanExternalDir(opts.now);
    }

    const book = this.store.findBookByQuery(bookQuery);
    if (!book) {
      return {
        ok: false,
        error: bookQuery
          ? `书库里没有找到《${bookQuery}》，可以先调用 list_books 查看书架。`
          : "书库目前还是空的，可以先上传一本 .epub 或 .txt 电子书。",
      };
    }

    const allChapters = this.store.listBookChapters(book.id);
    const charCounts =
      typeof this.store.getBookChapterCharCounts === "function"
        ? this.store.getBookChapterCharCounts(book.id)
        : new Map();
    const bookmark = this.store.getBookBookmark(book.id) ?? {
      book_id: book.id,
      chapter_index: 0,
      paragraph_index: 0,
      updated_at: book.created_at,
    };

    const offset =
      typeof opts.offset === "number" && Number.isFinite(opts.offset) && opts.offset > 0
        ? Math.trunc(opts.offset)
        : 0;
    const limit =
      typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.min(200, Math.max(1, Math.trunc(opts.limit)))
        : 100;

    const sliced = allChapters.slice(offset, offset + limit).map((ch) => ({
      chapterIndex: ch.chapter_index,
      title: ch.title,
      paragraphCount: ch.paragraph_count,
      charCount: charCounts.get(ch.chapter_index) ?? 0,
    }));

    return {
      ok: true,
      book,
      totalChapters: allChapters.length,
      offset,
      returnedCount: sliced.length,
      truncated: offset + sliced.length < allChapters.length,
      chapters: sliced,
      bookmark,
    };
  }

  /**
   * 「今晚念一段」与后台读书工具：
   * 按精确 (chapter_index, paragraph_index) 书签从 SQLite 缓存秒开读取下一小段，
   * 支持可选按 chapterIndex / paragraphIndex / chapterTitle 跳章定位或 resetBookmark 重置回 (0, 0)，
   * 合并为 1~3 条充实段落、附带推荐 [voice: 温柔/轻声] 提示，并按需推进书签。
   *
   * @param {string} [bookQuery]
   * @param {{
   *   paragraphs?: number,
   *   advanceBookmark?: boolean,
   *   chapterIndex?: number,
   *   paragraphIndex?: number,
   *   chapterTitle?: string,
   *   resetBookmark?: boolean,
   *   now?: number,
   *   timeZone?: string
   * }} [opts]
   * @returns {{
   *   ok: boolean,
   *   finished?: boolean,
   *   error?: string,
   *   book?: import('../types.mjs').BookRecord,
   *   totalChapters?: number,
   *   chapterIndex?: number,
   *   chapterTitle?: string,
   *   startParagraphIndex?: number,
   *   jumped?: boolean,
   *   matchedChapterCount?: number,
   *   matchedChapterNote?: string,
   *   rawText?: string,
   *   segments?: string[],
   *   recommendedVoice?: string,
   *   bookmark?: import('../types.mjs').BookBookmarkRecord
   * }}
   */
  readNextPassage(bookQuery = "", opts = {}) {
    if (this.getExternalDir()) {
      this.scanExternalDir(opts.now);
    }

    const book = this.store.findBookByQuery(bookQuery);
    if (!book) {
      return {
        ok: false,
        error: bookQuery
          ? `书库里没有找到《${bookQuery}》，可以先上传 .epub 或 .txt 电子书。`
          : "书库目前还是空的，可以先上传一本 .epub 或 .txt 电子书。",
      };
    }

    const now = opts.now ?? Date.now();
    const currentBm = this.store.getBookBookmark(book.id) ?? {
      book_id: book.id,
      chapter_index: 0,
      paragraph_index: 0,
      updated_at: now,
    };

    const allChapters = this.store.listBookChapters(book.id);
    const totalChapters = allChapters.length || book.chapter_count || 0;

    const hasChapterIndex = opts.chapterIndex !== undefined && opts.chapterIndex !== null;
    const rawChapterTitle = typeof opts.chapterTitle === "string" ? opts.chapterTitle.trim() : "";
    const hasChapterTitle = rawChapterTitle.length > 0;
    const hasResetBookmark = opts.resetBookmark === true;
    const hasParagraphIndex = opts.paragraphIndex !== undefined && opts.paragraphIndex !== null;

    let startChapterIndex = currentBm.chapter_index;
    let startParagraphIndex = currentBm.paragraph_index;
    let jumped = false;
    let matchedChapterCount = 0;
    let matchedChapterNote = "";

    if (hasChapterIndex || hasChapterTitle) {
      /** @type {import('../types.mjs').BookChapterRecord | null} */
      let targetChapter = null;

      if (hasChapterIndex) {
        const rawIdx = opts.chapterIndex;
        const idxNum =
          typeof rawIdx === "boolean" || (typeof rawIdx === "string" && rawIdx.trim() === "")
            ? Number.NaN
            : Number(rawIdx);
        if (!Number.isInteger(idxNum) || idxNum < 0 || idxNum >= totalChapters) {
          return {
            ok: false,
            error: `章节索引 chapterIndex=${String(opts.chapterIndex)} 越界或无效：《${book.title}》共 ${totalChapters} 章（有效范围 0 ~ ${Math.max(0, totalChapters - 1)}），可先调用 list_book_chapters 查看目录。`,
          };
        }
        targetChapter =
          allChapters.find((c) => c.chapter_index === idxNum) ??
          this.store.getBookChapter(book.id, idxNum);
        if (!targetChapter) {
          return {
            ok: false,
            error: `未找到章节 chapterIndex=${idxNum}（《${book.title}》共 ${totalChapters} 章），可先调用 list_book_chapters 查看目录。`,
          };
        }
      } else if (hasChapterTitle) {
        const needle = rawChapterTitle.toLowerCase();
        const matches = allChapters.filter((c) => c.title.toLowerCase().includes(needle));
        if (matches.length === 0) {
          return {
            ok: false,
            error: `在《${book.title}》（共 ${totalChapters} 章）目录中未找到标题包含「${rawChapterTitle}」的章节，可先调用 list_book_chapters 查看完整目录。`,
          };
        }
        targetChapter = matches[0];
        matchedChapterCount = matches.length;
        if (matches.length > 1) {
          const previewOthers = matches
            .slice(1, 4)
            .map((m) => `chapterIndex=${m.chapter_index}「${m.title}」`)
            .join("、");
          matchedChapterNote = `标题「${rawChapterTitle}」共命中 ${matches.length} 章，已取首个 chapterIndex=${targetChapter.chapter_index}「${targetChapter.title}」（其余命中：${previewOthers}${matches.length > 4 ? " 等" : ""}）。`;
        }
      }

      if (!targetChapter) {
        return {
          ok: false,
          error: `未能定位目标章节（《${book.title}》共 ${totalChapters} 章）。`,
        };
      }

      let targetParaIdx = 0;
      if (hasParagraphIndex) {
        const rawPara = opts.paragraphIndex;
        const pNum =
          typeof rawPara === "boolean" || (typeof rawPara === "string" && rawPara.trim() === "")
            ? Number.NaN
            : Number(rawPara);
        if (!Number.isInteger(pNum) || pNum < 0 || pNum >= targetChapter.paragraph_count) {
          return {
            ok: false,
            error: `段落索引 paragraphIndex=${String(opts.paragraphIndex)} 越界或无效：《${book.title}》chapterIndex=${targetChapter.chapter_index}「${targetChapter.title}」共 ${targetChapter.paragraph_count} 段（有效范围 0 ~ ${Math.max(0, targetChapter.paragraph_count - 1)}）。`,
          };
        }
        targetParaIdx = pNum;
      }

      startChapterIndex = targetChapter.chapter_index;
      startParagraphIndex = targetParaIdx;
      jumped = true;
    } else if (hasResetBookmark) {
      startChapterIndex = 0;
      startParagraphIndex = 0;
      jumped = true;
    }

    const explicitParas =
      typeof opts.paragraphs === "number" && Number.isFinite(opts.paragraphs) && opts.paragraphs > 0
        ? Math.min(12, Math.max(1, Math.trunc(opts.paragraphs)))
        : null;
    const fetchLimit = explicitParas ? explicitParas + 1 : 13;
    // 多取 1 条以精确算出下一个未读 (chapter_index, paragraph_index)
    const fetched = this.store.getBookParagraphsFrom(
      book.id,
      startChapterIndex,
      startParagraphIndex,
      fetchLimit
    );

    if (fetched.length === 0) {
      const finChapter = this.store.getBookChapter(book.id, startChapterIndex);
      return {
        ok: true,
        finished: true,
        book,
        totalChapters,
        chapterIndex: startChapterIndex,
        chapterTitle: finChapter?.title || `第 ${startChapterIndex + 1} 章`,
        startParagraphIndex,
        jumped,
        rawText: "",
        segments: [],
        recommendedVoice: "[voice: 温柔]",
        bookmark: currentBm,
      };
    }

    // 优先保持同章内按完整自然段合并为 1~3 条充实段落（每条约 120~260 字，总计不超过 ~720 字，单次念书语音 <= 3 条）
    const firstChapterIdx = fetched[0].chapter_index;
    const maxPickCount = explicitParas ?? 12;
    const maxTotalChars = 720;
    /** @type {import('../types.mjs').BookParagraphRecord[]} */
    const picked = [fetched[0]];
    let accChars = fetched[0].content.length;
    for (let i = 1; i < Math.min(maxPickCount, fetched.length); i += 1) {
      const candidate = fetched[i];
      if (candidate.chapter_index !== firstChapterIdx) break;
      if (accChars >= 240 && accChars + candidate.content.length > maxTotalChars) break;
      picked.push(candidate);
      accChars += candidate.content.length;
    }

    const lastPicked = picked[picked.length - 1];
    const nextAfterPicked = fetched[picked.length] ?? null;

    let nextBookmark = currentBm;
    if (opts.advanceBookmark !== false) {
      if (nextAfterPicked) {
        nextBookmark = this.store.upsertBookBookmark(
          book.id,
          nextAfterPicked.chapter_index,
          nextAfterPicked.paragraph_index,
          now
        );
      } else {
        // 已经读到全书最后一段，把书签推进到末尾之后一位，下次读取返回 finished=true
        nextBookmark = this.store.upsertBookBookmark(
          book.id,
          lastPicked.chapter_index,
          lastPicked.paragraph_index + 1,
          now
        );
      }
    }

    const chapter = this.store.getBookChapter(book.id, firstChapterIdx);
    const paragraphTexts = picked.map((p) => p.content);
    const rawText = paragraphTexts.join("\n");
    const segments = mergeParagraphsIntoReadingSegments(paragraphTexts, {
      minChars: 120,
      targetMaxChars: 260,
      maxSegments: 3,
    });

    const tz =
      (typeof opts.timeZone === "string" && opts.timeZone.trim()) ||
      (typeof this.getTimeZone === "function" ? this.getTimeZone() : "") ||
      DEFAULT_APP_TIMEZONE;
    const parts = getDatePartsInTimeZone(now, tz);
    const hour = parts ? parts.hour : new Date(now).getHours();
    const recommendedVoice =
      hour >= 22 || hour < 6 ? "[voice: 轻声]" : "[voice: 温柔]";

    return {
      ok: true,
      finished: false,
      book,
      totalChapters,
      chapterIndex: firstChapterIdx,
      chapterTitle: chapter?.title || `第 ${firstChapterIdx + 1} 章`,
      startParagraphIndex: picked[0].paragraph_index,
      jumped,
      ...(matchedChapterCount > 0 ? { matchedChapterCount } : {}),
      ...(matchedChapterNote ? { matchedChapterNote } : {}),
      rawText,
      segments,
      recommendedVoice,
      bookmark: nextBookmark,
    };
  }

  /**
   * 原生只读窥视在读书签附近一小段原文（约 200~300 字）：
   * - 不推进书签、不扫外部目录、严禁调用大模型拆书；
   * - 供后台 auto 唤醒作为轻引子背景使用。
   *
   * @param {string} [bookQuery]
   * @param {{ maxChars?: number }} [opts]
   * @returns {{
   *   ok: boolean,
   *   bookId?: string,
   *   title?: string,
   *   chapterIndex?: number,
   *   chapterTitle?: string,
   *   paragraphIndex?: number,
   *   excerpt?: string
   * }}
   */
  peekBookmarkExcerpt(bookQuery = "", opts = {}) {
    const rawMax = Number(opts.maxChars);
    const maxChars = Number.isFinite(rawMax)
      ? Math.max(80, Math.min(300, Math.trunc(rawMax)))
      : 260;

    const book = this.store.findBookByQuery(bookQuery);
    if (!book) {
      return { ok: false };
    }

    const bm = this.store.getBookBookmark(book.id) ?? {
      book_id: book.id,
      chapter_index: 0,
      paragraph_index: 0,
      updated_at: 0,
    };
    const fetched = this.store.getBookParagraphsFrom(
      book.id,
      bm.chapter_index,
      bm.paragraph_index,
      4
    );
    if (fetched.length === 0) {
      return { ok: false };
    }

    const firstCh = fetched[0].chapter_index;
    const sameChapter = fetched.filter((p) => p.chapter_index === firstCh);
    const chapter = this.store.getBookChapter(book.id, firstCh);
    const joined = sameChapter
      .map((p) => String(p.content || "").trim())
      .filter(Boolean)
      .join("\n");
    if (!joined) {
      return { ok: false };
    }

    let excerpt = joined;
    if (excerpt.length > maxChars) {
      const sliced = excerpt.slice(0, maxChars - 1);
      const lastPunct = Math.max(
        sliced.lastIndexOf("。"),
        sliced.lastIndexOf("！"),
        sliced.lastIndexOf("？"),
        sliced.lastIndexOf("."),
        sliced.lastIndexOf("\n")
      );
      excerpt =
        lastPunct >= Math.floor(maxChars * 0.55)
          ? `${sliced.slice(0, lastPunct + 1).trim()}…`
          : `${sliced.trim()}…`;
    }

    const chapterTitle = dedupeBookChapterTitle(book.title, chapter?.title || "");

    return {
      ok: true,
      bookId: book.id,
      title: book.title,
      chapterIndex: firstCh,
      chapterTitle,
      paragraphIndex: sameChapter[0].paragraph_index,
      excerpt,
    };
  }
}
