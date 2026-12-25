// @ts-check

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sanitizeLogText } from "../core/log-sanitizer.mjs";

export const DEFAULT_NCM_API_BASE = "http://127.0.0.1:4000";
export const DEFAULT_NCM_TIMEOUT_MS = 15_000;
export const MAX_NCM_ADD_SONGS = 10;
export const DEFAULT_NCM_PLAYLIST_PAGE_SIZE = 100;
export const MAX_NCM_PLAYLIST_PAGES = 50;
export const DEFAULT_NCM_RECOMMENDED_REL_PATH = "./data/ncm-recommended.json";

/**
 * 清洗 NCM_COOKIE：
 * - 去除首尾空白；
 * - 去除成对首尾单/双引号；
 * - 去除结尾多余分号（实测带结尾分号会导致 /login/status 返回 account: null）。
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeNcmCookie(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  while (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[\s;]+$/g, "").trim();
  return s;
}

/**
 * 解析可选的 envFile（如 ./config/ncm.env）中的 KEY=VALUE 键值
 * 仅解析常见 NCM_* 变量，绝不修改 process.env。
 *
 * @param {string} envFilePath
 * @returns {Record<string, string>}
 */
export function parseNcmEnvFile(envFilePath) {
  /** @type {Record<string, string>} */
  const out = {};
  const cleanPath = String(envFilePath || "").trim();
  if (!cleanPath || !fs.existsSync(cleanPath)) {
    return out;
  }
  try {
    const raw = fs.readFileSync(cleanPath, "utf8");
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
      const eqIdx = normalized.indexOf("=");
      if (eqIdx <= 0) continue;
      const key = normalized.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = normalized.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      out[key] = val;
    }
  } catch {
    // 忽略读取失败，由调用方按缺凭据优雅报错
  }
  return out;
}

/**
 * 从日志或报错文本中彻底抹除 Cookie 明文与敏感片段（如 MUSIC_U / __csrf）
 * @param {unknown} text
 * @param {string} [cookie]
 * @returns {string}
 */
export function redactNcmSecrets(text, cookie = "") {
  let s = String(text ?? "");
  if (!s) return "";
  const cleanCookie = sanitizeNcmCookie(cookie);
  if (cleanCookie) {
    s = s.split(cleanCookie).join("[REDACTED_NCM_COOKIE]");
    for (const part of cleanCookie.split(";")) {
      const trimmed = part.trim();
      if (trimmed.length >= 8) {
        s = s.split(trimmed).join("[REDACTED_NCM_COOKIE]");
      }
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx > 0) {
        const val = trimmed.slice(eqIdx + 1).trim();
        if (val.length >= 8) {
          s = s.split(val).join("[REDACTED_NCM_COOKIE]");
        }
      }
    }
  }
  s = s.replace(/\b(MUSIC_U|MUSIC_A|__csrf|NMTID)\s*=\s*[^;\s,"'&]+/gi, "$1=[REDACTED]");
  return s;
}

/**
 * 规范化正整数歌曲 / 歌单 ID 字符串
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeNumericId(raw) {
  const s = String(raw ?? "").trim();
  if (!/^\d+$/.test(s)) return "";
  if (s === "0") return "";
  return s;
}

/**
 * 从 NetEaseCloudMusicApi 歌曲对象提取精简元数据
 * @param {any} rawSong
 * @returns {{ id: string, name: string, artists: string[], album: string } | null}
 */
function normalizeNcmSongItem(rawSong) {
  if (!rawSong || typeof rawSong !== "object") return null;
  const id = normalizeNumericId(rawSong.id);
  if (!id) return null;
  const name = sanitizeLogText(rawSong.name || "", 120);
  const rawArtists = Array.isArray(rawSong.ar)
    ? rawSong.ar
    : Array.isArray(rawSong.artists)
      ? rawSong.artists
      : [];
  const artists = rawArtists
    .map((/** @type {any} */ a) =>
      typeof a === "string" ? sanitizeLogText(a, 60) : sanitizeLogText(a?.name || "", 60)
    )
    .filter(Boolean);
  const album = sanitizeLogText(
    rawSong.al?.name || rawSong.album?.name || (typeof rawSong.album === "string" ? rawSong.album : ""),
    120
  );
  return { id, name, artists, album };
}

/**
 * 网易云无头歌单受限客户端（零外部 npm 依赖，纯 ESM）：
 * - 仅开放 3 个受限动作：getPlaylistTracks / searchSongs / addSongs；
 * - 代码层硬锁死只允许操作 NCM_TARGET_PLAYLIST_ID，且只增不删（绝不暴露 op: 'del' 或建/删歌单）；
 * - 统一拼 timestamp 绕过 2 分钟缓存，POST + JSON body 传 cookie，15s 超时；
 * - 独立去重历史文件 shared/data/ncm-recommended.json 防止用户听完删歌后重推，不改动 agent.sqlite。
 */
export class NcmPlaylistClient {
  /**
   * @param {{
   *   getNcmConfig?: () => import('../types.mjs').NcmConfig | undefined,
   *   apiBase?: string,
   *   targetPlaylistId?: string | number,
   *   cookie?: string,
   *   envFile?: string,
   *   recommendedStorePath?: string,
   *   timeoutMs?: number,
   *   projectRoot?: string,
   *   env?: Record<string, string | undefined>,
   *   fetchImpl?: typeof fetch,
   *   nowFn?: () => number,
   *   logger?: Pick<Console, 'info'|'warn'|'error'>
   * }} [opts]
   */
  constructor(opts = {}) {
    this.getNcmConfig = opts.getNcmConfig ?? (() => undefined);
    this._staticApiBase = opts.apiBase;
    this._staticTargetPlaylistId = opts.targetPlaylistId;
    this._staticCookie = opts.cookie;
    this._staticEnvFile = opts.envFile;
    this._staticRecommendedStorePath = opts.recommendedStorePath;
    this._staticTimeoutMs = opts.timeoutMs;
    this.projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : process.cwd();
    this.env = opts.env ?? process.env;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.logger = opts.logger ?? console;
  }

  /**
   * 判断 NCM 歌单能力是否启用
   * @returns {boolean}
   */
  isEnabled() {
    const cfg = this.getNcmConfig();
    if (cfg && typeof cfg.enabled === "boolean") {
      return cfg.enabled;
    }
    return Boolean(this._staticTargetPlaylistId || this._staticCookie || this._staticEnvFile);
  }

  /**
   * 解析当前生效的 NCM 配置（支持 runtime.json 热重载、process.env 与可选 envFile）
   * @returns {{
   *   apiBase: string,
   *   targetPlaylistId: string,
   *   cookie: string,
   *   timeoutMs: number,
   *   recommendedStorePath: string
   * }}
   */
  resolveEffectiveConfig() {
    const cfg = this.getNcmConfig() ?? {};
    const envFilePath = String(
      this._staticEnvFile ?? cfg.envFile ?? this.env.NCM_ENV_FILE ?? ""
    ).trim();
    const fileEnv = envFilePath ? parseNcmEnvFile(envFilePath) : {};

    const rawApiBase = String(
      this._staticApiBase ??
        cfg.apiBase ??
        this.env.NCM_API_BASE ??
        fileEnv.NCM_API_BASE ??
        DEFAULT_NCM_API_BASE
    )
      .trim()
      .replace(/\/+$/g, "");
    const apiBase = rawApiBase || DEFAULT_NCM_API_BASE;

    const targetPlaylistId = normalizeNumericId(
      this._staticTargetPlaylistId ??
        cfg.targetPlaylistId ??
        this.env.NCM_TARGET_PLAYLIST_ID ??
        fileEnv.NCM_TARGET_PLAYLIST_ID ??
        ""
    );

    const cookie = sanitizeNcmCookie(
      this._staticCookie ??
        cfg.cookie ??
        this.env.NCM_COOKIE ??
        fileEnv.NCM_COOKIE ??
        ""
    );

    const rawTimeout = Number(this._staticTimeoutMs ?? cfg.timeoutMs ?? DEFAULT_NCM_TIMEOUT_MS);
    const timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 500
        ? Math.min(60_000, Math.trunc(rawTimeout))
        : DEFAULT_NCM_TIMEOUT_MS;

    const rawStorePath = String(
      this._staticRecommendedStorePath ??
        cfg.recommendedStorePath ??
        DEFAULT_NCM_RECOMMENDED_REL_PATH
    ).trim();
    const recommendedStorePath = path.isAbsolute(rawStorePath)
      ? rawStorePath
      : path.resolve(this.projectRoot, rawStorePath || DEFAULT_NCM_RECOMMENDED_REL_PATH);

    return {
      apiBase,
      targetPlaylistId,
      cookie,
      timeoutMs,
      recommendedStorePath,
    };
  }

  /**
   * 读取独立去重历史文件 shared/data/ncm-recommended.json
   * @param {string} storePath
   * @returns {{ version: number, records: Array<{ song_id: string, name: string, artists?: string[], added_at: string }> }}
   */
  _loadRecommendedHistory(storePath) {
    if (!storePath || !fs.existsSync(storePath)) {
      return { version: 1, records: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf8"));
      const rawRecords = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.records)
          ? parsed.records
          : [];
      /** @type {Array<{ song_id: string, name: string, artists?: string[], added_at: string }>} */
      const records = [];
      for (const item of rawRecords) {
        if (!item || typeof item !== "object") continue;
        const songId = normalizeNumericId(item.song_id ?? item.songId ?? item.id);
        if (!songId) continue;
        records.push({
          song_id: songId,
          name: sanitizeLogText(item.name || "", 120),
          ...(Array.isArray(item.artists) && item.artists.length > 0
            ? { artists: item.artists.map((/** @type {any} */ a) => sanitizeLogText(a, 60)).filter(Boolean) }
            : {}),
          added_at: String(item.added_at || item.addedAt || ""),
        });
      }
      return { version: 1, records };
    } catch {
      return { version: 1, records: [] };
    }
  }

  /**
   * 原子写回独立去重历史文件 shared/data/ncm-recommended.json
   * @param {string} storePath
   * @param {Array<{ song_id: string, name: string, artists?: string[], added_at: string }>} records
   */
  _saveRecommendedHistory(storePath, records) {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = `${storePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const payload =
      JSON.stringify(
        {
          version: 1,
          updated_at: new Date(this.nowFn()).toISOString(),
          records,
        },
        null,
        2
      ) + "\n";
    fs.writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, storePath);
  }

  /**
   * 向本地无头网易云 API 发送 POST JSON 请求（自动拼 timestamp 绕缓存、15s 超时、严禁泄露 Cookie）
   * @param {string} endpoint
   * @param {Record<string, unknown>} bodyParams
   * @returns {Promise<{ ok: true, data: any } | { ok: false, error: string }>}
   */
  async _postApi(endpoint, bodyParams = {}) {
    const eff = this.resolveEffectiveConfig();
    const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
    const urlObj = new URL(`${eff.apiBase}${cleanEndpoint}`);
    urlObj.searchParams.set("timestamp", String(this.nowFn()));

    /** @type {Record<string, unknown>} */
    const payload = { ...bodyParams };
    if (eff.cookie) {
      payload.cookie = eff.cookie;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), eff.timeoutMs);
    timer.unref?.();

    try {
      const res = await this.fetchImpl(urlObj.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const rawText = await res.text().catch(() => "");
      let data = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = null;
        }
      }

      if (!res.ok) {
        const safeSnippet = redactNcmSecrets(rawText.slice(0, 160), eff.cookie);
        const errMsg = `NCM API ${cleanEndpoint} HTTP ${res.status}${safeSnippet ? `: ${safeSnippet}` : ""}`;
        this.logger.warn(`[ncm] ${errMsg}`);
        return { ok: false, error: errMsg };
      }

      if (!data || typeof data !== "object") {
        const errMsg = `NCM API ${cleanEndpoint} returned invalid JSON`;
        this.logger.warn(`[ncm] ${errMsg}`);
        return { ok: false, error: errMsg };
      }

      return { ok: true, data };
    } catch (err) {
      const isAbort =
        (err instanceof Error && err.name === "AbortError") ||
        /abort/i.test(err instanceof Error ? err.message : String(err));
      const rawErr = err instanceof Error ? err.message : String(err);
      const safeErr = redactNcmSecrets(rawErr, eff.cookie);
      const errMsg = isAbort
        ? `NCM API ${cleanEndpoint} timed out (${eff.timeoutMs}ms)`
        : `NCM API ${cleanEndpoint} request failed: ${safeErr}`;
      this.logger.warn(`[ncm] ${errMsg}`);
      return { ok: false, error: errMsg };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 动作 1：读取锁定歌单当前全部曲目（自动分页，严禁跨歌单读取）
   * @param {{ pid?: string | number, playlistId?: string | number }} [args]
   * @returns {Promise<{
   *   ok: true,
   *   playlistId: string,
   *   total: number,
   *   songs: Array<{ id: string, name: string, artists: string[], album: string }>
   * } | { ok: false, error: string }>}
   */
  async getPlaylistTracks(args = {}) {
    const eff = this.resolveEffectiveConfig();
    if (!eff.targetPlaylistId) {
      return { ok: false, error: "未配置目标歌单 ID（NCM_TARGET_PLAYLIST_ID）" };
    }
    const requestedPid = args?.pid ?? args?.playlistId;
    if (requestedPid !== undefined && requestedPid !== null && String(requestedPid).trim() !== "") {
      const cleanReqPid = normalizeNumericId(requestedPid);
      if (!cleanReqPid || cleanReqPid !== eff.targetPlaylistId) {
        return {
          ok: false,
          error: `拒绝访问非锁定歌单（仅允许读取目标歌单 ${eff.targetPlaylistId}）`,
        };
      }
    }

    /** @type {Array<{ id: string, name: string, artists: string[], album: string }>} */
    const allSongs = [];
    /** @type {Set<string>} */
    const seenIds = new Set();

    for (let page = 0; page < MAX_NCM_PLAYLIST_PAGES; page += 1) {
      const offset = page * DEFAULT_NCM_PLAYLIST_PAGE_SIZE;
      const res = await this._postApi("/playlist/track/all", {
        id: eff.targetPlaylistId,
        limit: DEFAULT_NCM_PLAYLIST_PAGE_SIZE,
        offset,
      });
      if (!res.ok) {
        return res;
      }
      const code = Number(res.data?.code ?? 200);
      if (code !== 200) {
        const msg = redactNcmSecrets(res.data?.message || res.data?.msg || `code=${code}`, eff.cookie);
        return { ok: false, error: `读取歌单失败（${msg}）` };
      }
      const batch = Array.isArray(res.data?.songs) ? res.data.songs : [];
      for (const rawSong of batch) {
        const normalized = normalizeNcmSongItem(rawSong);
        if (!normalized || seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
        allSongs.push(normalized);
      }
      if (batch.length < DEFAULT_NCM_PLAYLIST_PAGE_SIZE) {
        break;
      }
    }

    return {
      ok: true,
      playlistId: eff.targetPlaylistId,
      total: allSongs.length,
      songs: allSongs,
    };
  }

  /**
   * 动作 2：按关键词搜歌（/cloudsearch, type=1），返回精简 id / name / artists / album
   * @param {{ keywords?: string, query?: string, limit?: number, offset?: number }} args
   * @returns {Promise<{
   *   ok: true,
   *   keywords: string,
   *   songCount: number,
   *   songs: Array<{ id: string, name: string, artists: string[], album: string }>
   * } | { ok: false, error: string }>}
   */
  async searchSongs(args = {}) {
    const keywords = String(args?.keywords ?? args?.query ?? "").trim();
    if (!keywords) {
      return { ok: false, error: "请提供搜歌关键词（keywords）" };
    }
    const rawLimit = Number(args?.limit ?? 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(30, Math.trunc(rawLimit)))
      : 10;
    const rawOffset = Number(args?.offset ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;

    const eff = this.resolveEffectiveConfig();
    const res = await this._postApi("/cloudsearch", {
      keywords,
      type: 1,
      limit,
      offset,
    });
    if (!res.ok) {
      return res;
    }
    const code = Number(res.data?.code ?? 200);
    if (code !== 200) {
      const msg = redactNcmSecrets(res.data?.message || res.data?.msg || `code=${code}`, eff.cookie);
      return { ok: false, error: `搜歌失败（${msg}）` };
    }
    const rawSongs = Array.isArray(res.data?.result?.songs) ? res.data.result.songs : [];
    const songs = rawSongs
      .map((/** @type {any} */ s) => normalizeNcmSongItem(s))
      .filter(
        /** @type {(s: ReturnType<typeof normalizeNcmSongItem>) => s is { id: string, name: string, artists: string[], album: string }} */ (
          (s) => Boolean(s)
        )
      );
    const songCount = Number(res.data?.result?.songCount ?? songs.length) || songs.length;
    return {
      ok: true,
      keywords,
      songCount,
      songs,
    };
  }

  /**
   * 动作 3：向锁定歌单只增不删地追加歌曲：
   * - 代码层硬锁死只允许写入 NCM_TARGET_PLAYLIST_ID（传入其他 pid 直接拒绝）；
   * - op 硬编码为 "add"，严禁任何删除操作；
   * - 单次最多追加 10 首；
   * - 双重去重：当前歌单曲目 + 独立历史文件 shared/data/ncm-recommended.json；
   * - 兼容外层 HTTP 200 内层 body.code === 502（歌单内歌曲重复）；
   * - 追加成功后将新 song_id + 歌名 + 时间戳落盘至 ncm-recommended.json。
   *
   * @param {{
   *   pid?: string | number,
   *   playlistId?: string | number,
   *   songIds?: Array<string | number>,
   *   tracks?: Array<string | number> | string,
   *   songs?: Array<{ id: string | number, name?: string, artists?: string[] }>
   * }} args
   */
  async addSongs(args = {}) {
    const eff = this.resolveEffectiveConfig();
    if (!eff.targetPlaylistId) {
      return { ok: false, error: "未配置目标歌单 ID（NCM_TARGET_PLAYLIST_ID）" };
    }
    if (!eff.cookie) {
      return { ok: false, error: "未配置网易云登录凭据（NCM_COOKIE）" };
    }

    // 代码层硬锁死：传入非目标 pid 直接拒绝
    const requestedPid = args?.pid ?? args?.playlistId;
    if (requestedPid !== undefined && requestedPid !== null && String(requestedPid).trim() !== "") {
      const cleanReqPid = normalizeNumericId(requestedPid);
      if (!cleanReqPid || cleanReqPid !== eff.targetPlaylistId) {
        return {
          ok: false,
          error: `拒绝写入非锁定歌单（仅允许向目标歌单 ${eff.targetPlaylistId} 追加歌曲）`,
        };
      }
    }

    /** @type {Array<{ id: string, name: string, artists: string[] }>} */
    const candidateSongs = [];
    /** @type {Set<string>} */
    const seenInputIds = new Set();

    const pushCandidate = (/** @type {unknown} */ rawId, /** @type {string} */ name = "", /** @type {string[]} */ artists = []) => {
      const id = normalizeNumericId(rawId);
      if (!id || seenInputIds.has(id)) return;
      seenInputIds.add(id);
      candidateSongs.push({
        id,
        name: sanitizeLogText(name, 120),
        artists: Array.isArray(artists)
          ? artists.map((a) => sanitizeLogText(a, 60)).filter(Boolean)
          : [],
      });
    };

    if (Array.isArray(args?.songs)) {
      for (const s of args.songs) {
        if (s && typeof s === "object") {
          pushCandidate(s.id, String(s.name || ""), Array.isArray(s.artists) ? s.artists : []);
        } else {
          pushCandidate(s);
        }
      }
    }
    if (Array.isArray(args?.songIds)) {
      for (const id of args.songIds) {
        pushCandidate(id);
      }
    }
    if (Array.isArray(args?.tracks)) {
      for (const id of args.tracks) {
        pushCandidate(id);
      }
    } else if (typeof args?.tracks === "string" && args.tracks.trim()) {
      for (const part of args.tracks.split(/[\s,，]+/)) {
        pushCandidate(part);
      }
    }

    if (candidateSongs.length === 0) {
      return { ok: false, error: "请提供至少 1 个有效的数字歌曲 ID（songs 或 songIds）" };
    }
    if (candidateSongs.length > MAX_NCM_ADD_SONGS) {
      return {
        ok: false,
        error: `单次最多追加 ${MAX_NCM_ADD_SONGS} 首歌曲（本次传入 ${candidateSongs.length} 首）`,
      };
    }

    // 1. 读取当前歌单曲目进行去重
    const playlistRes = await this.getPlaylistTracks();
    if (!playlistRes.ok) {
      return { ok: false, error: `追加前校验当前歌单失败：${playlistRes.error}` };
    }
    const playlistIdSet = new Set(playlistRes.songs.map((s) => s.id));

    // 2. 读取独立去重历史文件 ncm-recommended.json（防止用户听完删歌后下次重推）
    const history = this._loadRecommendedHistory(eff.recommendedStorePath);
    const recommendedIdSet = new Set(history.records.map((r) => r.song_id));

    /** @type {Array<{ id: string, name: string, artists: string[] }>} */
    const toAdd = [];
    /** @type {Array<{ id: string, name: string, reason: 'already_in_playlist' | 'already_recommended' }>} */
    const skipped = [];

    for (const song of candidateSongs) {
      if (playlistIdSet.has(song.id)) {
        skipped.push({ id: song.id, name: song.name, reason: "already_in_playlist" });
        continue;
      }
      if (recommendedIdSet.has(song.id)) {
        skipped.push({ id: song.id, name: song.name, reason: "already_recommended" });
        continue;
      }
      toAdd.push(song);
    }

    if (toAdd.length === 0) {
      return {
        ok: true,
        playlistId: eff.targetPlaylistId,
        added: [],
        skipped,
        duplicateFromApi: false,
        message: "所有待追加歌曲均已在歌单中或此前推荐过，已跳过重复追加。",
      };
    }

    // 3. 调用 /playlist/tracks（op 硬编码为 "add"，pid 硬编码为 targetPlaylistId）
    const addRes = await this._postApi("/playlist/tracks", {
      op: "add",
      pid: eff.targetPlaylistId,
      tracks: toAdd.map((s) => s.id).join(","),
    });
    if (!addRes.ok) {
      return addRes;
    }

    const outerCode = Number(addRes.data?.status ?? addRes.data?.code ?? 200);
    const innerCode =
      addRes.data?.body && typeof addRes.data.body === "object" && addRes.data.body.code !== undefined
        ? Number(addRes.data.body.code)
        : Number(addRes.data?.code ?? outerCode);

    // 兼容外层 200 内层 body.code === 502（歌单内歌曲重复提示）
    if (innerCode === 502) {
      const dupSkipped = [
        ...skipped,
        ...toAdd.map((s) => ({
          id: s.id,
          name: s.name,
          reason: /** @type {'already_in_playlist'} */ ("already_in_playlist"),
        })),
      ];
      return {
        ok: true,
        playlistId: eff.targetPlaylistId,
        added: [],
        skipped: dupSkipped,
        duplicateFromApi: true,
        message: "网易云提示歌单内歌曲已存在（code=502），已按重复跳过。",
      };
    }

    if (outerCode !== 200 || innerCode !== 200) {
      const rawMsg =
        addRes.data?.body?.message ||
        addRes.data?.message ||
        addRes.data?.msg ||
        `outer=${outerCode}, inner=${innerCode}`;
      const safeMsg = redactNcmSecrets(rawMsg, eff.cookie);
      return { ok: false, error: `追加歌曲到歌单失败（${safeMsg}）` };
    }

    // 4. 追加成功后落盘至独立去重历史文件 ncm-recommended.json
    const nowIso = new Date(this.nowFn()).toISOString();
    const nextRecords = [...history.records];
    for (const song of toAdd) {
      nextRecords.push({
        song_id: song.id,
        name: song.name,
        ...(song.artists.length > 0 ? { artists: song.artists } : {}),
        added_at: nowIso,
      });
    }
    this._saveRecommendedHistory(eff.recommendedStorePath, nextRecords);

    return {
      ok: true,
      playlistId: eff.targetPlaylistId,
      added: toAdd,
      skipped,
      duplicateFromApi: false,
      message: `已成功追加 ${toAdd.length} 首歌曲到专属歌单${skipped.length > 0 ? `（跳过重复 ${skipped.length} 首）` : ""}。`,
    };
  }
}
