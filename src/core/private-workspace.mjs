// @ts-check

import fs from "node:fs";
import path from "node:path";
import { hasPathTraversal, sanitizeSafeFileName } from "./file-utils.mjs";

export const DEFAULT_PRIVATE_SUBDIRS = Object.freeze({
  notebook: "本子",
  scrapbook: "剪贴本",
  diary: "日记",
});

/** 严禁写入 presence.json 或 presence_state 的敷衍空话 */
const FORBIDDEN_PRESENCE_RE =
  /^(?:正?在)?(?:发呆|发会儿呆|发会呆|发呆中|放空|放空中|没事干|没啥事干|无聊|无聊中|挂机|挂机中|待机|待机中|空闲|空闲中|等待唤醒|什么都没做|啥也没干|啥都没干|不知道干嘛)(?:[呢呀啊啦哦吧。…!！~～\s]*)$/;

/**
 * 判断某条此刻活动是否属于严禁写入的敷衍空话（如「在发呆」）
 * @param {string} activity
 * @returns {boolean}
 */
export function isForbiddenPresenceText(activity) {
  const clean = String(activity || "").trim();
  if (!clean) return true;
  return FORBIDDEN_PRESENCE_RE.test(clean);
}

/**
 * 解析相对或绝对路径（空值返回空字符串）
 * @param {string | undefined} rawPath
 * @param {string} projectRoot
 * @returns {string}
 */
function resolveOptionalPath(rawPath, projectRoot) {
  const raw = String(rawPath || "").trim();
  if (!raw) return "";
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(projectRoot, raw);
}

/**
 * 解析私有三件套根目录（若配置为空则返回空字符串）
 * @param {import('../types.mjs').PrivateWorkspaceConfig | undefined} cfg
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolvePrivateWorkspaceDir(cfg, projectRoot = process.cwd()) {
  return resolveOptionalPath(cfg?.dir, projectRoot);
}

/**
 * 解析完整的多路径工作区映射（兼容旧 privateWorkspace.dir + subdirs 与拆分后的独立路径）
 * @param {import('../types.mjs').PrivateWorkspaceConfig | undefined} cfg
 * @param {string} [projectRoot]
 * @returns {{
 *   sharedWorkspaceReadOnly: boolean,
 *   rootDir: string,
 *   personaCorePath: string,
 *   diaryDir: string,
 *   legacyLingeringNotesPath: string,
 *   notebookPath: string,
 *   notebookDir: string,
 *   scrapbookPath: string,
 *   scrapbookDir: string,
 *   scrapbookAttachmentsDir: string,
 *   presencePath: string,
 *   booksDir: string,
 *   readingScriptsDir: string,
 *   readingMaterialsPath: string,
 *   photosDir: string
 * }}
 */
export function resolveWorkspacePaths(cfg, projectRoot = process.cwd()) {
  const rootDir = resolvePrivateWorkspaceDir(cfg, projectRoot);
  const sub = {
    notebook: String(cfg?.subdirs?.notebook || DEFAULT_PRIVATE_SUBDIRS.notebook).trim(),
    scrapbook: String(cfg?.subdirs?.scrapbook || DEFAULT_PRIVATE_SUBDIRS.scrapbook).trim(),
    diary: String(cfg?.subdirs?.diary || DEFAULT_PRIVATE_SUBDIRS.diary).trim(),
  };

  const personaCorePath = resolveOptionalPath(cfg?.personaCorePath, projectRoot);
  const diaryDir =
    resolveOptionalPath(cfg?.diaryDir, projectRoot) ||
    (rootDir ? path.join(rootDir, sub.diary) : "");
  const legacyLingeringNotesPath = resolveOptionalPath(
    cfg?.legacyLingeringNotesPath,
    projectRoot
  );
  const notebookPath = resolveOptionalPath(cfg?.notebookPath, projectRoot);
  const notebookDir = notebookPath
    ? path.dirname(notebookPath)
    : rootDir
      ? path.join(rootDir, sub.notebook)
      : "";
  const scrapbookPath = resolveOptionalPath(cfg?.scrapbookPath, projectRoot);
  const scrapbookDir = scrapbookPath
    ? path.dirname(scrapbookPath)
    : rootDir
      ? path.join(rootDir, sub.scrapbook)
      : "";
  const scrapbookAttachmentsDir = resolveOptionalPath(
    cfg?.scrapbookAttachmentsDir,
    projectRoot
  );
  const presencePath = resolveOptionalPath(cfg?.presencePath, projectRoot);
  const booksDir = resolveOptionalPath(cfg?.booksDir, projectRoot);
  const readingScriptsDir = resolveOptionalPath(cfg?.readingScriptsDir, projectRoot);
  const readingMaterialsPath = resolveOptionalPath(
    cfg?.readingMaterialsPath,
    projectRoot
  );
  const photosDir = resolveOptionalPath(cfg?.photosDir, projectRoot);

  return {
    sharedWorkspaceReadOnly: cfg?.sharedWorkspaceReadOnly !== false,
    rootDir,
    personaCorePath,
    diaryDir,
    legacyLingeringNotesPath,
    notebookPath,
    notebookDir,
    scrapbookPath,
    scrapbookDir,
    scrapbookAttachmentsDir,
    presencePath,
    booksDir,
    readingScriptsDir,
    readingMaterialsPath,
    photosDir,
  };
}

/**
 * 收集所有受保护的私有子目录与私密文件（日记/本子/剪贴本及附件/此刻，绝不进主聊、绝不外发至任何外部连接平台/通道）
 * 精细排除私密子目录，不再把整个 workspace 根目录一刀切封死，以便放开其余普通子目录。
 * @param {import('../types.mjs').PrivateWorkspaceConfig | undefined} cfg
 * @param {string} [projectRoot]
 * @returns {string[]}
 */
export function collectProtectedPrivatePaths(cfg, projectRoot = process.cwd()) {
  const p = resolveWorkspacePaths(cfg, projectRoot);
  const sub = {
    notebook: String(cfg?.subdirs?.notebook || DEFAULT_PRIVATE_SUBDIRS.notebook).trim(),
    scrapbook: String(cfg?.subdirs?.scrapbook || DEFAULT_PRIVATE_SUBDIRS.scrapbook).trim(),
    diary: String(cfg?.subdirs?.diary || DEFAULT_PRIVATE_SUBDIRS.diary).trim(),
  };
  const workspaceRoot = resolveWorkspaceRootDir(cfg, projectRoot);
  return Array.from(
    new Set(
      [
        p.diaryDir,
        p.notebookDir,
        p.notebookPath,
        p.scrapbookDir,
        p.scrapbookPath,
        p.scrapbookAttachmentsDir,
        p.presencePath,
        workspaceRoot ? path.join(workspaceRoot, sub.notebook) : "",
        workspaceRoot ? path.join(workspaceRoot, sub.scrapbook) : "",
        workspaceRoot ? path.join(workspaceRoot, sub.diary) : "",
        workspaceRoot ? path.join(workspaceRoot, "本子.md") : "",
        workspaceRoot ? path.join(workspaceRoot, "剪贴本.md") : "",
        workspaceRoot ? path.join(workspaceRoot, "persona-core.md") : "",
        workspaceRoot ? path.join(workspaceRoot, "diary") : "",
        workspaceRoot ? path.join(workspaceRoot, "notebook") : "",
        workspaceRoot ? path.join(workspaceRoot, "scrapbook") : "",
        workspaceRoot ? path.join(workspaceRoot, "scrapbook-attachments") : "",
        workspaceRoot ? path.join(workspaceRoot, "剪贴本附件") : "",
        workspaceRoot ? path.join(workspaceRoot, "presence") : "",
        workspaceRoot ? path.join(workspaceRoot, "此刻") : "",
        workspaceRoot ? path.join(workspaceRoot, "presence.json") : "",
      ].filter(Boolean)
    )
  );
}

/**
 * 推导 workspace 工作区根目录（优先 privateWorkspace.dir，其次从子路径反推）
 * @param {import('../types.mjs').PrivateWorkspaceConfig | undefined} cfg
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveWorkspaceRootDir(cfg, projectRoot = process.cwd()) {
  const p = resolveWorkspacePaths(cfg, projectRoot);
  if (p.rootDir) return p.rootDir;
  if (p.presencePath) return path.dirname(p.presencePath);
  if (p.booksDir) return path.dirname(p.booksDir);
  if (p.readingScriptsDir) return path.dirname(p.readingScriptsDir);
  if (p.readingMaterialsPath) return path.dirname(p.readingMaterialsPath);
  if (p.photosDir) return path.dirname(p.photosDir);
  if (p.notebookDir) return path.dirname(p.notebookDir);
  return "";
}

/**
 * 收集 workspace 下除私密子目录（本子/剪贴本/日记/此刻）外允许只读的白名单目录列表
 * @param {import('../types.mjs').PrivateWorkspaceConfig | undefined} cfg
 * @param {string} [projectRoot]
 * @returns {string[]}
 */
export function collectWorkspaceAllowedReadDirs(cfg, projectRoot = process.cwd()) {
  const p = resolveWorkspacePaths(cfg, projectRoot);
  const workspaceRoot = resolveWorkspaceRootDir(cfg, projectRoot);
  /** @type {string[]} */
  const candidates = [];
  if (workspaceRoot) {
    candidates.push(workspaceRoot);
  }
  if (p.booksDir) candidates.push(p.booksDir);
  if (p.readingScriptsDir) candidates.push(p.readingScriptsDir);
  if (p.photosDir) candidates.push(p.photosDir);
  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * 检查私有目录与 stickers 表情包目录是否严格物理隔离（互不包含且不相同）
 * @param {string | string[]} privateDirOrList
 * @param {string} stickersDir
 * @returns {{ isolated: boolean, reason?: string }}
 */
export function checkPrivateWorkspaceIsolation(privateDirOrList, stickersDir) {
  if (!privateDirOrList || !stickersDir) {
    return { isolated: true };
  }
  const list = Array.isArray(privateDirOrList) ? privateDirOrList : [privateDirOrList];
  const normStk = path.resolve(stickersDir);
  const cmpStk = process.platform === "win32" ? normStk.toLowerCase() : normStk;

  for (const priv of list) {
    if (!priv) continue;
    const normPriv = path.resolve(priv);
    const cmpPriv = process.platform === "win32" ? normPriv.toLowerCase() : normPriv;

    if (
      cmpPriv === cmpStk ||
      cmpPriv.startsWith(`${cmpStk}${path.sep}`) ||
      cmpStk.startsWith(`${cmpPriv}${path.sep}`)
    ) {
      return {
        isolated: false,
        reason: `私有三件套目录 (${normPriv}) 必须与表情包目录 (${normStk}) 物理隔离，严禁重叠`,
      };
    }
  }
  return { isolated: true };
}

/**
 * 判断某个目标文件路径是否位于私有三件套目录内（用于硬拦截严禁外发或上传至任何外部连接平台/通道）
 * 支持单个目录路径或受保护目录数组
 * @param {string} targetPath
 * @param {string | string[]} privateDirOrList
 * @returns {boolean}
 */
export function isPathInsidePrivateWorkspace(targetPath, privateDirOrList) {
  if (!targetPath || !privateDirOrList) return false;
  const dirs = Array.isArray(privateDirOrList) ? privateDirOrList : [privateDirOrList];
  const resolvedTarget = path.resolve(targetPath);
  const cmpTarget =
    process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;

  for (const privateDir of dirs) {
    if (!privateDir) continue;
    const resolvedPriv = path.resolve(privateDir);
    const cmpPriv =
      process.platform === "win32" ? resolvedPriv.toLowerCase() : resolvedPriv;

    if (cmpTarget === cmpPriv || cmpTarget.startsWith(`${cmpPriv}${path.sep}`)) {
      return true;
    }

    try {
      if (fs.existsSync(resolvedTarget) && fs.existsSync(resolvedPriv)) {
        const realTarget = fs.realpathSync(resolvedTarget);
        const realPriv = fs.realpathSync(resolvedPriv);
        const rT = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
        const rP = process.platform === "win32" ? realPriv.toLowerCase() : realPriv;
        if (rT === rP || rT.startsWith(`${rP}${path.sep}`)) {
          return true;
        }
      }
    } catch {
      // ignore realpath error
    }
  }
  return false;
}

/**
 * 私有三件套（本子 / 剪贴本 / 日记）及真实多路径工作区受控访问器：
 * - 仅限后台 Worker 与 butler 按权限访问；
 * - 严禁自动注入主聊上下文、严禁外发或上传至任何外部连接平台/通道；
 * - 剪贴本存图与 stickers 表情包物理隔离；
 * - 支持 sharedWorkspaceReadOnly（默认 true）：并行试跑期严禁写入本子、日记与 presence.json。
 */
export class PrivateWorkspace {
  /**
   * @param {{
   *   getConfig: () => import('../types.mjs').PrivateWorkspaceConfig | undefined,
   *   getStickersDir?: () => string,
   *   projectRoot?: string,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} opts
   */
  constructor(opts) {
    this.getConfig = opts.getConfig;
    this.getStickersDir = opts.getStickersDir;
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    this.logger = opts.logger ?? console;
  }

  /**
   * 是否处于并行试跑只读锁模式（默认 true，严禁写入本子、日记与 presence.json）
   * @returns {boolean}
   */
  isReadOnly() {
    return this.getConfig()?.sharedWorkspaceReadOnly !== false;
  }

  /**
   * 解析完整多路径工作区映射
   */
  getPaths() {
    return resolveWorkspacePaths(this.getConfig(), this.projectRoot);
  }

  /**
   * @returns {string}
   */
  getRootDir() {
    return resolvePrivateWorkspaceDir(this.getConfig(), this.projectRoot);
  }

  /**
   * 获取 workspace 工作区根目录（用于相对前缀路径映射与普通子目录只读白名单）
   * @returns {string}
   */
  getWorkspaceRootDir() {
    return resolveWorkspaceRootDir(this.getConfig(), this.projectRoot);
  }

  /**
   * 获取 workspace 下除私密子目录外的只读白名单目录列表
   * @returns {string[]}
   */
  getAllowedReadDirs() {
    return collectWorkspaceAllowedReadDirs(this.getConfig(), this.projectRoot);
  }

  /**
   * 获取所有需要防外泄/防外发至外部连接平台与通道保护的私有目录列表
   * @returns {string[]}
   */
  getProtectedDirs() {
    return collectProtectedPrivatePaths(this.getConfig(), this.projectRoot);
  }

  /**
   * @returns {{ notebook: string, scrapbook: string, diary: string }}
   */
  getSubdirNames() {
    const custom = this.getConfig()?.subdirs ?? {};
    return {
      notebook: String(custom.notebook || DEFAULT_PRIVATE_SUBDIRS.notebook).trim(),
      scrapbook: String(custom.scrapbook || DEFAULT_PRIVATE_SUBDIRS.scrapbook).trim(),
      diary: String(custom.diary || DEFAULT_PRIVATE_SUBDIRS.diary).trim(),
    };
  }

  /**
   * 确保私有三件套目录配置有效并校验与表情包目录物理隔离；
   * 当 sharedWorkspaceReadOnly === true 时严格不创建或修改宿主机目录。
   * @returns {{ ok: true, rootDir: string, readOnly: boolean, dirs: { notebook: string, scrapbook: string, diary: string } } | { ok: false, error: string }}
   */
  ensureStructure() {
    const paths = this.getPaths();
    const dirs = {
      notebook: paths.notebookDir,
      scrapbook: paths.scrapbookDir,
      diary: paths.diaryDir,
    };

    if (!paths.rootDir && !dirs.notebook && !dirs.scrapbook && !dirs.diary) {
      return { ok: false, error: "未配置 privateWorkspace 目录路径" };
    }

    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    const iso = checkPrivateWorkspaceIsolation(this.getProtectedDirs(), stickersDir);
    if (!iso.isolated) {
      return { ok: false, error: iso.reason || "私有目录与表情包目录未物理隔离" };
    }

    const readOnly = this.isReadOnly();
    if (!readOnly) {
      try {
        if (dirs.notebook) fs.mkdirSync(dirs.notebook, { recursive: true });
        if (dirs.scrapbook) fs.mkdirSync(dirs.scrapbook, { recursive: true });
        if (dirs.diary) fs.mkdirSync(dirs.diary, { recursive: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`[private-workspace] Failed to create workspace directories: ${msg}`);
        return { ok: false, error: `无法创建私有工作区目录（已安全降级）：${msg}` };
      }
    }

    return { ok: true, rootDir: paths.rootDir, readOnly, dirs };
  }

  /**
   * 解析私有空间内相对路径（支持分路径映射与旧 dir+subdirs 映射，严格防穿越与符号链接逃逸）
   * @param {string} relPath
   * @returns {{ ok: true, resolvedPath: string, relPath: string } | { ok: false, error: string }}
   */
  resolvePath(relPath) {
    const ensured = this.ensureStructure();
    if (!ensured.ok) return ensured;

    const cleanRel = String(relPath || "").replace(/\\/g, "/").trim();
    if (
      !cleanRel ||
      cleanRel.startsWith("/") ||
      cleanRel.includes("..") ||
      cleanRel.includes("\0")
    ) {
      return { ok: false, error: "非法私有目录路径（拒绝绝对路径或路径穿越）" };
    }

    const sub = this.getSubdirNames();
    const parts = cleanRel.split("/");
    const firstSeg = parts[0];
    const restRel = parts.slice(1).join("/");

    let baseDir = ensured.rootDir;
    let targetRel = cleanRel;

    if (firstSeg === sub.notebook || firstSeg === "notebook") {
      baseDir = ensured.dirs.notebook;
      targetRel = restRel;
    } else if (firstSeg === sub.scrapbook || firstSeg === "scrapbook") {
      baseDir = ensured.dirs.scrapbook;
      targetRel = restRel;
    } else if (firstSeg === sub.diary || firstSeg === "diary") {
      baseDir = ensured.dirs.diary;
      targetRel = restRel;
    }

    if (!baseDir || !targetRel) {
      return { ok: false, error: "路径越界：无法定位对应的私有工作区目录" };
    }

    const resolvedBase = path.resolve(baseDir);
    const candidate = path.resolve(resolvedBase, targetRel);
    const cmpBase =
      process.platform === "win32" ? resolvedBase.toLowerCase() : resolvedBase;
    const cmpCand =
      process.platform === "win32" ? candidate.toLowerCase() : candidate;
    if (!cmpCand.startsWith(`${cmpBase}${path.sep}`)) {
      return { ok: false, error: "路径越界：必须位于私有工作区目录内部" };
    }

    if (fs.existsSync(candidate) && fs.existsSync(resolvedBase)) {
      const realBase = fs.realpathSync(resolvedBase);
      const realCand = fs.realpathSync(candidate);
      const rBase = process.platform === "win32" ? realBase.toLowerCase() : realBase;
      const rCand = process.platform === "win32" ? realCand.toLowerCase() : realCand;
      if (!rCand.startsWith(`${rBase}${path.sep}`)) {
        return { ok: false, error: "符号链接逃逸：拒绝访问私有目录外部路径" };
      }
      return { ok: true, resolvedPath: realCand, relPath: cleanRel };
    }

    return { ok: true, resolvedPath: candidate, relPath: cleanRel };
  }

  /**
   * 列举私有三件套中的文件（支持按 notebook/scrapbook/diary 过滤）
   * @param {'notebook'|'scrapbook'|'diary'|'all'} [section]
   * @returns {{ ok: true, files: string[] } | { ok: false, error: string }}
   */
  listFiles(section = "all") {
    const ensured = this.ensureStructure();
    if (!ensured.ok) return ensured;

    const sub = this.getSubdirNames();
    /** @type {Array<[string, string]>} */
    const targets =
      section === "all"
        ? [
            [sub.notebook, ensured.dirs.notebook],
            [sub.scrapbook, ensured.dirs.scrapbook],
            [sub.diary, ensured.dirs.diary],
          ]
        : [[sub[section], ensured.dirs[section]]];

    /** @type {string[]} */
    const files = [];
    for (const [label, dirPath] of targets) {
      if (!dirPath || !fs.existsSync(dirPath)) continue;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.isFile()) {
          files.push(`${label}/${entry.name}`);
        }
      }
    }
    files.sort();
    return { ok: true, files };
  }

  /**
   * 列举私有三件套近期文件清单（仅返回相对路径与最近修改时间戳，绝不读取或返回全文正文）
   * @param {'notebook'|'scrapbook'|'diary'|'all'} [section]
   * @param {number} [limit]
   * @returns {{ ok: true, files: Array<{ relPath: string, mtimeMs: number }> } | { ok: false, error: string }}
   */
  listFilesWithMeta(section = "all", limit = 20) {
    const ensured = this.ensureStructure();
    if (!ensured.ok) return ensured;

    const sub = this.getSubdirNames();
    /** @type {Array<[string, string]>} */
    const targets =
      section === "all"
        ? [
            [sub.notebook, ensured.dirs.notebook],
            [sub.scrapbook, ensured.dirs.scrapbook],
            [sub.diary, ensured.dirs.diary],
          ]
        : [[sub[section], ensured.dirs[section]]];

    /** @type {Array<{ relPath: string, mtimeMs: number }>} */
    const files = [];
    for (const [label, dirPath] of targets) {
      if (!dirPath || !fs.existsSync(dirPath)) continue;
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith(".")) continue;
        try {
          const stat = fs.statSync(path.join(dirPath, entry.name));
          files.push({
            relPath: `${label}/${entry.name}`,
            mtimeMs: Math.trunc(stat.mtimeMs || 0),
          });
        } catch {
          // ignore unreadable entry
        }
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
    const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 20)));
    return { ok: true, files: files.slice(0, cap) };
  }

  /**
   * 只读读取 presence.json 的当前状态（文件不存在或损坏时安全返回 null）
   * @returns {{ activity: string, note: string, detail: string, source: string, updatedAt: number } | null}
   */
  readPresenceFile() {
    const paths = this.getPaths();
    if (!paths.presencePath || !fs.existsSync(paths.presencePath)) {
      return null;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(paths.presencePath, "utf8"));
      if (!raw || typeof raw !== "object") return null;
      const activity = String(raw.activity || "").trim();
      if (!activity) return null;
      const note = String(raw.note ?? raw.detail ?? "").trim();
      const updatedAt = Number(raw.updatedAt ?? raw.updated_at ?? 0) || 0;
      return {
        activity,
        note,
        detail: note,
        source: String(raw.source || "").trim(),
        updatedAt: Math.trunc(updatedAt),
      };
    } catch {
      return null;
    }
  }

  /**
   * 只读读取私有目录内的文本文件（仅限 .md / .txt / .json）
   * @param {string} relPath
   * @param {number} [maxChars]
   * @returns {{ ok: true, content: string, relPath: string } | { ok: false, error: string }}
   */
  readTextFile(relPath, maxChars = 6000) {
    const res = this.resolvePath(relPath);
    if (!res.ok) return res;
    if (!fs.existsSync(res.resolvedPath) || !fs.statSync(res.resolvedPath).isFile()) {
      return { ok: false, error: `私有文件不存在：${relPath}` };
    }
    const ext = path.extname(res.resolvedPath).toLowerCase();
    if (![".md", ".txt", ".json"].includes(ext)) {
      return { ok: false, error: `仅支持读取文本笔记（.md / .txt / .json），收到 ${ext}` };
    }
    const text = fs.readFileSync(res.resolvedPath, "utf8");
    return {
      ok: true,
      relPath: res.relPath,
      content: text.length > maxChars ? `${text.slice(0, maxChars)}\n...[已截断]` : text,
    };
  }

  /**
   * 向私有三件套指定子目录写入笔记文件（严禁在 sharedWorkspaceReadOnly=true 时写入）
   * @param {'notebook'|'diary'} section
   * @param {string} fileName
   * @param {string} content
   * @returns {{ ok: true, filePath: string, relPath: string } | { ok: false, blocked?: boolean, error: string }}
   */
  writeNoteFile(section, fileName, content) {
    if (this.isReadOnly()) {
      return {
        ok: false,
        blocked: true,
        error: "sharedWorkspaceReadOnly=true：并行试跑期严禁写入本子或日记",
      };
    }
    const ensured = this.ensureStructure();
    if (!ensured.ok) return ensured;
    if (section !== "notebook" && section !== "diary") {
      return { ok: false, error: "仅允许写入 notebook（本子）或 diary（日记）目录" };
    }
    if (!fileName || hasPathTraversal(fileName)) {
      return { ok: false, error: "非法文件名（拒绝路径穿越）" };
    }
    const ext = path.extname(fileName).toLowerCase();
    if (ext !== ".md" && ext !== ".txt") {
      return { ok: false, error: "私有笔记仅支持 .md 或 .txt 格式" };
    }
    const targetDir = ensured.dirs[section];
    if (!targetDir) {
      return { ok: false, error: `未配置 ${section} 写入目录` };
    }
    const safeName = sanitizeSafeFileName(fileName, "note.md");
    const subName = this.getSubdirNames()[section];
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (err) {
      return {
        ok: false,
        error: `无法创建写入目录：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const targetPath = path.join(targetDir, safeName);
    fs.writeFileSync(targetPath, String(content ?? ""), {
      encoding: "utf8",
      mode: 0o600,
    });
    return {
      ok: true,
      filePath: targetPath,
      relPath: `${subName}/${safeName}`,
    };
  }

  /**
   * 写入 presence.json（严禁在 sharedWorkspaceReadOnly=true 时写入，严禁写入「在发呆」等敷衍空话）
   * @param {{ activity: string, note?: string, detail?: string, source?: string, updatedAt?: number }} presence
   * @returns {{ ok: true, filePath: string, payload: { activity: string, note: string, detail: string, source: string, updated_at: number, updatedAt: number } } | { ok: false, blocked?: boolean, error: string }}
   */
  writePresenceFile(presence) {
    if (this.isReadOnly()) {
      return {
        ok: false,
        blocked: true,
        error: "sharedWorkspaceReadOnly=true：并行试跑期严禁写入 presence.json",
      };
    }
    const activity = String(presence?.activity || "").trim();
    if (isForbiddenPresenceText(activity)) {
      return {
        ok: false,
        blocked: true,
        error: `此刻状态 "${activity || "(空)"}" 属于敷衍空话，严禁写入 presence.json`,
      };
    }
    const paths = this.getPaths();
    if (!paths.presencePath) {
      return { ok: false, error: "未配置 privateWorkspace.presencePath" };
    }
    try {
      fs.mkdirSync(path.dirname(paths.presencePath), { recursive: true });
    } catch (err) {
      return {
        ok: false,
        error: `无法创建 presence 目录：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    const noteText = String(presence?.note ?? presence?.detail ?? "").trim();
    const updatedAt =
      typeof presence?.updatedAt === "number" && Number.isFinite(presence.updatedAt)
        ? presence.updatedAt
        : Date.now();
    const payload = {
      activity,
      note: noteText,
      detail: noteText,
      source: String(presence?.source || "wake_loop").trim(),
      updated_at: updatedAt,
      updatedAt,
    };
    fs.writeFileSync(paths.presencePath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    return { ok: true, filePath: paths.presencePath, payload };
  }

  /**
   * 受限白名单追加写入私人记录（仅限 本子.md / 剪贴本.md / 日记当月文件 YYYY-MM.md）：
   * - 严格受 sharedWorkspaceReadOnly 总开关门禁控制；
   * - 仅允许追加写入（append-only），严禁覆盖清空、严禁删除文件；
   * - 硬拒绝一切路径穿越以及对配置/代码/persona-core.md/stickers/agent.sqlite 的写入；
   * - 仅返回简短回执元数据，绝不返回历史正文。
   *
   * @param {string} rawTarget - 仅允许白名单目标：notebook / scrapbook / diary（及中文别名 本子 / 剪贴本 / 日记）
   * @param {string} content
   * @param {{ now?: number }} [opts]
   * @returns {{ ok: true, target: 'notebook'|'scrapbook'|'diary', filePath: string, fileName: string, appendedBytes: number } | { ok: false, blocked?: boolean, error: string }}
   */
  appendWhitelistEntry(rawTarget, content, opts = {}) {
    if (this.isReadOnly()) {
      return {
        ok: false,
        blocked: true,
        error: "sharedWorkspaceReadOnly=true：当前处于只读保护模式，禁止写入工作区文件",
      };
    }

    const targetRaw = String(rawTarget || "").trim();
    if (!targetRaw || hasPathTraversal(targetRaw) || /[\\/]/.test(targetRaw)) {
      return {
        ok: false,
        blocked: true,
        error: "非法写入目标（拒绝路径穿越或自定义路径，仅允许白名单：本子 / 剪贴本 / 日记）",
      };
    }

    const lower = targetRaw.toLowerCase();
    /** @type {'notebook'|'scrapbook'|'diary'|''} */
    let canonicalTarget = "";
    if (lower === "notebook" || targetRaw === "本子" || targetRaw === "本子.md") {
      canonicalTarget = "notebook";
    } else if (lower === "scrapbook" || targetRaw === "剪贴本" || targetRaw === "剪贴本.md") {
      canonicalTarget = "scrapbook";
    } else if (lower === "diary" || targetRaw === "日记") {
      canonicalTarget = "diary";
    }

    if (!canonicalTarget) {
      return {
        ok: false,
        blocked: true,
        error: `写入目标 "${targetRaw}" 不在白名单内（仅允许 notebook/本子、scrapbook/剪贴本、diary/日记；严禁写入配置、代码、人设、表情包或数据库）`,
      };
    }

    const cleanBody = String(content ?? "").replace(/\r\n/g, "\n").trim();
    if (!cleanBody) {
      return { ok: false, error: "追加写入的内容不能为空" };
    }
    if (cleanBody.length > 8000) {
      return { ok: false, error: "单次追加内容超过 8000 字上限，请精简后再写" };
    }

    const ensured = this.ensureStructure();
    if (!ensured.ok) return ensured;

    const paths = this.getPaths();
    const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
    const d = new Date(now);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");

    let targetPath = "";
    let expectedDir = "";
    if (canonicalTarget === "notebook") {
      expectedDir = paths.notebookDir;
      targetPath =
        paths.notebookPath || (paths.notebookDir ? path.join(paths.notebookDir, "本子.md") : "");
    } else if (canonicalTarget === "scrapbook") {
      expectedDir = paths.scrapbookDir;
      targetPath =
        paths.scrapbookPath ||
        (paths.scrapbookDir ? path.join(paths.scrapbookDir, "剪贴本.md") : "");
    } else if (canonicalTarget === "diary") {
      expectedDir = paths.diaryDir;
      targetPath = paths.diaryDir ? path.join(paths.diaryDir, `${yyyy}-${mm}.md`) : "";
    }

    if (!targetPath || !expectedDir) {
      return { ok: false, error: `未配置 ${canonicalTarget} 白名单写入路径` };
    }

    const resolvedTarget = path.resolve(targetPath);
    const resolvedDir = path.resolve(expectedDir);
    const cmpTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
    const cmpDir = process.platform === "win32" ? resolvedDir.toLowerCase() : resolvedDir;

    if (!cmpTarget.startsWith(`${cmpDir}${path.sep}`)) {
      return {
        ok: false,
        blocked: true,
        error: "写入目标越界：必须严格位于受控私有子目录内",
      };
    }

    // 纵深防线：绝不允许落入 persona-core.md、stickers 目录或敏感扩展名
    if (paths.personaCorePath) {
      const cmpPersona =
        process.platform === "win32"
          ? path.resolve(paths.personaCorePath).toLowerCase()
          : path.resolve(paths.personaCorePath);
      if (cmpTarget === cmpPersona) {
        return { ok: false, blocked: true, error: "严禁写入 persona-core.md" };
      }
    }
    const stickersDir = this.getStickersDir ? this.getStickersDir() : "";
    if (stickersDir && isPathInsidePrivateWorkspace(resolvedTarget, stickersDir)) {
      return { ok: false, blocked: true, error: "严禁写入表情包目录（stickers）" };
    }
    const ext = path.extname(resolvedTarget).toLowerCase();
    if (ext !== ".md") {
      return {
        ok: false,
        blocked: true,
        error: `白名单追加仅允许 .md 文件，拒绝写入 ${ext || "(无扩展名)"}`,
      };
    }

    try {
      fs.mkdirSync(resolvedDir, { recursive: true });
    } catch (err) {
      return {
        ok: false,
        error: `无法创建白名单写入目录：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    let prefix = "";
    if (fs.existsSync(resolvedTarget)) {
      const stat = fs.statSync(resolvedTarget);
      if (stat.size > 0) {
        const fd = fs.openSync(resolvedTarget, "r");
        try {
          const tailLen = Math.min(2, stat.size);
          const tailBuf = Buffer.alloc(tailLen);
          fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
          const tailStr = tailBuf.toString("utf8");
          if (tailStr.endsWith("\n\n")) {
            prefix = "";
          } else if (tailStr.endsWith("\n")) {
            prefix = "\n";
          } else {
            prefix = "\n\n";
          }
        } finally {
          fs.closeSync(fd);
        }
      }
    }

    const entryText = `${prefix}${cleanBody}\n`;
    fs.appendFileSync(resolvedTarget, entryText, { encoding: "utf8", mode: 0o600 });

    return {
      ok: true,
      target: canonicalTarget,
      filePath: resolvedTarget,
      fileName: path.basename(resolvedTarget),
      appendedBytes: Buffer.byteLength(entryText, "utf8"),
    };
  }
}
