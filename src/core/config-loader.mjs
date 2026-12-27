// @ts-check

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ENV_PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const PURE_ENV_PLACEHOLDER_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const DEFAULT_WAKE_TIMEZONE = "Asia/Shanghai";

/**
 * 轻量 .env 文件加载器（不覆盖进程已存在的环境变量）
 * @param {string} envFilePath
 * @param {NodeJS.ProcessEnv} [targetEnv]
 * @returns {Record<string, string>}
 */
export function loadDotEnv(envFilePath, targetEnv = process.env) {
  /** @type {Record<string, string>} */
  const loaded = {};
  if (!fs.existsSync(envFilePath)) {
    return loaded;
  }
  const raw = fs.readFileSync(envFilePath, "utf8");
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (targetEnv[key] === undefined) {
      targetEnv[key] = val;
      loaded[key] = val;
    }
  }
  return loaded;
}

/**
 * 检查字符串是否残留未展开的 ${VAR} 占位符
 * @param {string} value
 * @returns {boolean}
 */
export function hasUnresolvedEnvPlaceholder(value) {
  ENV_PLACEHOLDER_RE.lastIndex = 0;
  return ENV_PLACEHOLDER_RE.test(value);
}

/**
 * 递归遍历配置对象，展开所有字符串中的 ${VAR_NAME} 环境变量插值
 * 严禁将未解析的 ${VAR_NAME} 字面量透传给下游 HTTP 请求
 *
 * @template T
 * @param {T} input
 * @param {Record<string, string | undefined>} [env]
 * @param {{ strict?: boolean, requiredPaths?: string[] }} [options]
 * @returns {{ value: T, missingVars: Array<{ path: string, varName: string }> }}
 */
export function interpolateEnvVars(input, env = process.env, options = {}) {
  const strict = Boolean(options.strict);
  const requiredSet = new Set(options.requiredPaths || []);
  /** @type {Array<{ path: string, varName: string }>} */
  const missingVars = [];

  /**
   * @param {unknown} node
   * @param {string} currentPath
   * @returns {unknown}
   */
  function visit(node, currentPath) {
    if (typeof node === "string") {
      return node.replace(ENV_PLACEHOLDER_RE, (_match, varName, defaultValue) => {
        const resolved = env[varName];
        if (resolved !== undefined && resolved !== "") {
          return resolved;
        }
        if (defaultValue !== undefined) {
          return defaultValue;
        }
        if (resolved === "") {
          return "";
        }
        missingVars.push({ path: currentPath || "$", varName });
        return "";
      });
    }
    if (Array.isArray(node)) {
      return node.map((item, idx) => visit(item, `${currentPath}[${idx}]`));
    }
    if (node !== null && typeof node === "object") {
      /** @type {Record<string, unknown>} */
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        const nextPath = currentPath ? `${currentPath}.${k}` : k;
        out[k] = visit(v, nextPath);
      }
      return out;
    }
    return node;
  }

  const value = /** @type {T} */ (visit(input, ""));

  if (missingVars.length > 0) {
    const blocking = strict
      ? missingVars
      : missingVars.filter((item) => requiredSet.has(item.path));
    if (blocking.length > 0) {
      const detail = blocking
        .map((m) => `${m.varName} (at ${m.path})`)
        .join(", ");
      throw new Error(`Missing required environment variables in runtime config: ${detail}`);
    }
  }

  return { value, missingVars };
}

/**
 * 解析相对于工程根目录的路径（保留绝对路径）
 * @param {string} rootDir
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveConfigPath(rootDir, targetPath) {
  if (path.isAbsolute(targetPath)) {
    return targetPath;
  }
  return path.resolve(rootDir, targetPath);
}

/**
 * 加载静态配置 config/agent.config.mjs
 * @param {string} configPath
 * @returns {Promise<import('../src/types.mjs').StaticConfig>}
 */
export async function loadStaticConfig(configPath) {
  const url = pathToFileURL(path.resolve(configPath)).href;
  const mod = await import(url);
  return mod.default;
}

/**
 * 判断值是否为普通键值对象（排除 null 与数组）
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * 校验 runtime.json 解析并展开环境变量后的完整结构与字段类型
 * 用于启动加载与热重载防呆：非法或损坏配置直接拒绝应用
 *
 * @param {unknown} config
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
export function validateRuntimeConfig(config) {
  /** @type {string[]} */
  const errors = [];

  if (!isPlainObject(config)) {
    return { ok: false, errors: ["Root runtime config must be a JSON object"] };
  }

  /**
   * @param {Record<string, unknown>} obj
   * @param {string} key
   * @param {string} fieldPath
   * @param {{ min?: number, max?: number, integer?: boolean, optional?: boolean }} [opts]
   */
  const checkNumber = (obj, key, fieldPath, opts = {}) => {
    const val = obj[key];
    if (val === undefined) {
      if (!opts.optional) errors.push(`${fieldPath} is required and must be a number`);
      return;
    }
    if (typeof val !== "number" || !Number.isFinite(val)) {
      errors.push(`${fieldPath} must be a finite number`);
      return;
    }
    if (opts.integer && !Number.isInteger(val)) {
      errors.push(`${fieldPath} must be an integer`);
    }
    if (opts.min !== undefined && val < opts.min) {
      errors.push(`${fieldPath} must be >= ${opts.min}`);
    }
    if (opts.max !== undefined && val > opts.max) {
      errors.push(`${fieldPath} must be <= ${opts.max}`);
    }
  };

  /**
   * @param {Record<string, unknown>} obj
   * @param {string} key
   * @param {string} fieldPath
   * @param {{ optional?: boolean, nonEmpty?: boolean }} [opts]
   */
  const checkString = (obj, key, fieldPath, opts = {}) => {
    const val = obj[key];
    if (val === undefined) {
      if (!opts.optional) errors.push(`${fieldPath} is required and must be a string`);
      return;
    }
    if (typeof val !== "string") {
      errors.push(`${fieldPath} must be a string`);
      return;
    }
    if (opts.nonEmpty && !val.trim()) {
      errors.push(`${fieldPath} must be a non-empty string`);
    }
  };

  /**
   * @param {Record<string, unknown>} obj
   * @param {string} key
   * @param {string} fieldPath
   * @param {{ optional?: boolean }} [opts]
   */
  const checkBoolean = (obj, key, fieldPath, opts = {}) => {
    const val = obj[key];
    if (val === undefined) {
      if (!opts.optional) errors.push(`${fieldPath} is required and must be a boolean`);
      return;
    }
    if (typeof val !== "boolean") {
      errors.push(`${fieldPath} must be a boolean`);
    }
  };

  // 1. models
  if (!isPlainObject(config.models)) {
    errors.push("models must be an object");
  } else {
    const models = config.models;
    if (!isPlainObject(models.chat)) {
      errors.push("models.chat must be an object");
    } else {
      const chat = models.chat;
      checkString(chat, "provider", "models.chat.provider", { nonEmpty: true });
      checkString(chat, "baseUrl", "models.chat.baseUrl");
      checkString(chat, "apiKey", "models.chat.apiKey");
      checkString(chat, "model", "models.chat.model");
      checkNumber(chat, "temperature", "models.chat.temperature", {
        optional: true,
        min: 0,
        max: 2,
      });
      checkBoolean(chat, "stripHistoryThinking", "models.chat.stripHistoryThinking", {
        optional: true,
      });
    }
    if (models.worker !== undefined) {
      if (!isPlainObject(models.worker)) {
        errors.push("models.worker must be an object");
      } else {
        const worker = models.worker;
        checkString(worker, "provider", "models.worker.provider", { optional: true });
        checkString(worker, "baseUrl", "models.worker.baseUrl", { optional: true });
        checkString(worker, "apiKey", "models.worker.apiKey", { optional: true });
        checkString(worker, "model", "models.worker.model", { optional: true });
        checkNumber(worker, "temperature", "models.worker.temperature", {
          optional: true,
          min: 0,
          max: 2,
        });
      }
    }
    if (models.imageGen !== undefined) {
      if (!isPlainObject(models.imageGen)) {
        errors.push("models.imageGen must be an object");
      } else {
        const ig = models.imageGen;
        checkBoolean(ig, "enabled", "models.imageGen.enabled", { optional: true });
        checkString(ig, "provider", "models.imageGen.provider", { optional: true });
        checkString(ig, "baseUrl", "models.imageGen.baseUrl", { optional: true });
        checkString(ig, "apiKey", "models.imageGen.apiKey", { optional: true });
        checkString(ig, "model", "models.imageGen.model", { optional: true });
        checkString(ig, "size", "models.imageGen.size", { optional: true });
        if (ig.quality !== undefined) {
          if (
            typeof ig.quality !== "string" ||
            !["", "auto", "low", "medium", "high"].includes(ig.quality.trim().toLowerCase())
          ) {
            errors.push('models.imageGen.quality must be one of "", "auto", "low", "medium", "high"');
          }
        }
        if (ig.outputFormat !== undefined) {
          if (
            typeof ig.outputFormat !== "string" ||
            !["", "png", "jpeg", "webp"].includes(ig.outputFormat.trim().toLowerCase())
          ) {
            errors.push('models.imageGen.outputFormat must be one of "", "png", "jpeg", "webp"');
          }
        }
        if (ig.outputCompression !== undefined && ig.outputCompression !== null) {
          checkNumber(ig, "outputCompression", "models.imageGen.outputCompression", {
            optional: true,
            min: 0,
            max: 100,
            integer: true,
          });
        }
        checkNumber(ig, "timeoutMs", "models.imageGen.timeoutMs", {
          optional: true,
          min: 1000,
          max: 300000,
        });
        checkString(ig, "outputDir", "models.imageGen.outputDir", { optional: true });
      }
    }
  }

  // 2. rollover
  if (!isPlainObject(config.rollover)) {
    errors.push("rollover must be an object");
  } else {
    const r = config.rollover;
    checkNumber(r, "softPromptTokens", "rollover.softPromptTokens", { min: 1 });
    checkNumber(r, "idleMinutesAfterSoft", "rollover.idleMinutesAfterSoft", { min: 0 });
    checkNumber(r, "hardTurnCap", "rollover.hardTurnCap", { min: 1, integer: true });
    checkNumber(r, "longGapHours", "rollover.longGapHours", { min: 0.01 });
    checkNumber(r, "tailTurnsKeep", "rollover.tailTurnsKeep", { min: 0, integer: true });
  }

  // 3. depthInjection
  if (!isPlainObject(config.depthInjection)) {
    errors.push("depthInjection must be an object");
  } else {
    const d = config.depthInjection;
    checkNumber(d, "positionFromEnd", "depthInjection.positionFromEnd", {
      min: 1,
      integer: true,
    });
    if (d.role !== "system") {
      errors.push('depthInjection.role must be "system"');
    }
    checkNumber(d, "maxMemories", "depthInjection.maxMemories", { min: 0, integer: true });
    checkNumber(d, "maxMemoryChars", "depthInjection.maxMemoryChars", {
      optional: true,
      min: 200,
      max: 20000,
      integer: true,
    });
    checkNumber(d, "maxOpenLoops", "depthInjection.maxOpenLoops", { min: 0, integer: true });
    checkNumber(d, "openLoopTtlDays", "depthInjection.openLoopTtlDays", { min: 1 });
    checkNumber(d, "maxVerbalHabits", "depthInjection.maxVerbalHabits", {
      min: 0,
      integer: true,
    });
    checkNumber(d, "verbalHabitTtlDays", "depthInjection.verbalHabitTtlDays", { min: 1 });
    checkNumber(d, "maxLingeringNotes", "depthInjection.maxLingeringNotes", {
      optional: true,
      min: 0,
      integer: true,
    });
    checkNumber(d, "lingeringNoteTtlDays", "depthInjection.lingeringNoteTtlDays", {
      optional: true,
      min: 1,
    });
  }

  // 4. audio
  if (!isPlainObject(config.audio)) {
    errors.push("audio must be an object");
  } else {
    const a = config.audio;
    checkBoolean(a, "inboundSttEnabled", "audio.inboundSttEnabled");
    checkString(a, "unsupportedFallbackText", "audio.unsupportedFallbackText");
    checkBoolean(a, "outboundTtsEnabled", "audio.outboundTtsEnabled");
    checkNumber(a, "audioTtlDays", "audio.audioTtlDays", { optional: true, min: 1 });
    if (a.sttHotwords !== undefined) {
      if (
        !Array.isArray(a.sttHotwords) ||
        a.sttHotwords.some((item) => typeof item !== "string")
      ) {
        errors.push("audio.sttHotwords must be an array of strings");
      }
    }
    if (a.sttHomophoneMap !== undefined) {
      if (
        !isPlainObject(a.sttHomophoneMap) ||
        Object.values(a.sttHomophoneMap).some((v) => typeof v !== "string")
      ) {
        errors.push("audio.sttHomophoneMap must be an object with string values");
      }
    }
    if (a.senseVoice !== undefined) {
      if (!isPlainObject(a.senseVoice)) {
        errors.push("audio.senseVoice must be an object");
      } else {
        checkString(a.senseVoice, "url", "audio.senseVoice.url", { optional: true });
        checkString(a.senseVoice, "lang", "audio.senseVoice.lang", { optional: true });
        checkNumber(a.senseVoice, "timeoutMs", "audio.senseVoice.timeoutMs", {
          optional: true,
          min: 100,
        });
        checkNumber(a.senseVoice, "maxAudioBytes", "audio.senseVoice.maxAudioBytes", {
          optional: true,
          min: 1024,
        });
      }
    }
    if (a.fishTts !== undefined) {
      if (!isPlainObject(a.fishTts)) {
        errors.push("audio.fishTts must be an object");
      } else {
        checkString(a.fishTts, "baseUrl", "audio.fishTts.baseUrl", { optional: true });
        checkString(a.fishTts, "apiKey", "audio.fishTts.apiKey", { optional: true });
        checkString(a.fishTts, "model", "audio.fishTts.model", { optional: true });
        checkString(a.fishTts, "referenceId", "audio.fishTts.referenceId", { optional: true });
        checkBoolean(a.fishTts, "dynamicSpeedEnabled", "audio.fishTts.dynamicSpeedEnabled", {
          optional: true,
        });
        checkBoolean(a.fishTts, "styleOffsetEnabled", "audio.fishTts.styleOffsetEnabled", {
          optional: true,
        });
        let parsedBaseSpeed = null;
        if (a.fishTts.speed !== undefined) {
          const isPlaceholder =
            typeof a.fishTts.speed === "string" &&
            hasUnresolvedEnvPlaceholder(a.fishTts.speed);
          if (!isPlaceholder) {
            const num =
              typeof a.fishTts.speed === "number"
                ? a.fishTts.speed
                : typeof a.fishTts.speed === "string" && a.fishTts.speed.trim() !== ""
                  ? Number(a.fishTts.speed.trim())
                  : NaN;
            if (!Number.isFinite(num) || num < 0.5 || num > 2.0) {
              errors.push("audio.fishTts.speed must be a finite number between 0.5 and 2.0");
            } else {
              parsedBaseSpeed = num;
            }
          }
        }
        checkNumber(a.fishTts, "minSpeed", "audio.fishTts.minSpeed", {
          optional: true,
          min: 0.5,
          max: 2.0,
        });
        checkNumber(a.fishTts, "maxSpeed", "audio.fishTts.maxSpeed", {
          optional: true,
          min: 0.5,
          max: 2.0,
        });
        if (
          typeof a.fishTts.minSpeed === "number" &&
          typeof a.fishTts.maxSpeed === "number" &&
          a.fishTts.minSpeed > a.fishTts.maxSpeed
        ) {
          errors.push("audio.fishTts.minSpeed must be <= audio.fishTts.maxSpeed");
        }
        if (
          parsedBaseSpeed !== null &&
          typeof a.fishTts.minSpeed === "number" &&
          a.fishTts.minSpeed > parsedBaseSpeed
        ) {
          errors.push("audio.fishTts.minSpeed must be <= audio.fishTts.speed");
        }
        if (
          parsedBaseSpeed !== null &&
          typeof a.fishTts.maxSpeed === "number" &&
          parsedBaseSpeed > a.fishTts.maxSpeed
        ) {
          errors.push("audio.fishTts.speed must be <= audio.fishTts.maxSpeed");
        }
        checkNumber(a.fishTts, "timeoutMs", "audio.fishTts.timeoutMs", {
          optional: true,
          min: 100,
        });
      }
    }
  }

  // 5. Optional sections
  if (config.memory !== undefined) {
    if (!isPlainObject(config.memory)) {
      errors.push("memory must be an object");
    } else {
      const m = config.memory;
      if (
        m.backend !== undefined &&
        !hasUnresolvedEnvPlaceholder(String(m.backend)) &&
        m.backend !== "embedded" &&
        m.backend !== "socket" &&
        m.backend !== "disabled"
      ) {
        errors.push('memory.backend must be "embedded", "socket", or "disabled"');
      }
      checkString(m, "dbPath", "memory.dbPath", { optional: true });
      if (
        m.protocol !== undefined &&
        !hasUnresolvedEnvPlaceholder(String(m.protocol)) &&
        m.protocol !== "ndjson" &&
        m.protocol !== "http"
      ) {
        errors.push('memory.protocol must be "ndjson" or "http"');
      }
      checkString(m, "socketPath", "memory.socketPath", { optional: true });
      checkString(m, "tokenFile", "memory.tokenFile", { optional: true });
      checkString(m, "clientId", "memory.clientId", { optional: true });
      checkString(m, "recallPath", "memory.recallPath", { optional: true });
      checkNumber(m, "timeoutMs", "memory.timeoutMs", { optional: true, min: 100 });
      checkNumber(m, "budgetTokens", "memory.budgetTokens", {
        optional: true,
        min: 100,
        integer: true,
      });
      checkNumber(m, "limit", "memory.limit", {
        optional: true,
        min: 1,
        max: 20,
        integer: true,
      });
      checkNumber(m, "minRecallScore", "memory.minRecallScore", {
        optional: true,
        min: 0,
        max: 1,
      });
      checkNumber(m, "maxRecallKeywords", "memory.maxRecallKeywords", {
        optional: true,
        min: 1,
        max: 5,
        integer: true,
      });
    }
  }

  if (config.session !== undefined) {
    if (!isPlainObject(config.session)) {
      errors.push("session must be an object");
    } else {
      checkBoolean(config.session, "unifiedConversation", "session.unifiedConversation", {
        optional: true,
      });
      checkString(config.session, "primaryChannel", "session.primaryChannel", {
        optional: true,
        nonEmpty: true,
      });
    }
  }

  if (config.wakeLoop !== undefined) {
    if (!isPlainObject(config.wakeLoop)) {
      errors.push("wakeLoop must be an object");
    } else {
      const w = config.wakeLoop;
      checkBoolean(w, "enabled", "wakeLoop.enabled", { optional: true });
      checkString(w, "primaryChannel", "wakeLoop.primaryChannel", {
        optional: true,
        nonEmpty: true,
      });
      if (w.modelProfile !== undefined) {
        if (w.modelProfile !== "chat" && w.modelProfile !== "worker") {
          errors.push('wakeLoop.modelProfile must be "chat" or "worker"');
        }
      }
      checkNumber(w, "recentChatTurns", "wakeLoop.recentChatTurns", {
        optional: true,
        min: 4,
        max: 20,
        integer: true,
      });
      checkNumber(w, "maxToolRounds", "wakeLoop.maxToolRounds", {
        optional: true,
        min: 0,
        max: 8,
        integer: true,
      });
      checkNumber(w, "minIntervalMinutes", "wakeLoop.minIntervalMinutes", {
        optional: true,
        min: 1,
      });
      checkNumber(w, "maxIntervalMinutes", "wakeLoop.maxIntervalMinutes", {
        optional: true,
        min: 1,
      });
      checkNumber(w, "activeChatSkipMinutes", "wakeLoop.activeChatSkipMinutes", {
        optional: true,
        min: 0,
        max: 120,
      });
      checkNumber(w, "collisionRescheduleMinMinutes", "wakeLoop.collisionRescheduleMinMinutes", {
        optional: true,
        min: 1,
        max: 240,
      });
      checkNumber(w, "collisionRescheduleMaxMinutes", "wakeLoop.collisionRescheduleMaxMinutes", {
        optional: true,
        min: 1,
        max: 240,
      });
      // 向后兼容旧 runtime.json 中的冷却残留字段（不再干扰排期，但校验放行不报错）
      checkNumber(w, "cooldownMinutes", "wakeLoop.cooldownMinutes", {
        optional: true,
        min: 0,
        max: 120,
      });
      checkNumber(w, "cooldownMinMinutes", "wakeLoop.cooldownMinMinutes", {
        optional: true,
        min: 0,
        max: 120,
      });
      checkNumber(w, "cooldownMaxMinutes", "wakeLoop.cooldownMaxMinutes", {
        optional: true,
        min: 0,
        max: 120,
      });
      checkNumber(w, "temperature", "wakeLoop.temperature", {
        optional: true,
        min: 0,
        max: 1.5,
      });
      checkBoolean(
        w,
        "quietHoursRespectSelfSchedule",
        "wakeLoop.quietHoursRespectSelfSchedule",
        { optional: true }
      );
      checkNumber(w, "importantYieldWindowMinutes", "wakeLoop.importantYieldWindowMinutes", {
        optional: true,
        min: 0,
        max: 120,
      });
      checkBoolean(
        w,
        "importantBypassLimits",
        "wakeLoop.importantBypassLimits",
        { optional: true }
      );
      checkNumber(w, "importantCollisionTimeoutMs", "wakeLoop.importantCollisionTimeoutMs", {
        optional: true,
        min: 1000,
        max: 300000,
      });
      checkNumber(w, "maxProactivePerDay", "wakeLoop.maxProactivePerDay", {
        optional: true,
        min: 0,
        integer: true,
      });
      checkNumber(w, "dailyProactiveCap", "wakeLoop.dailyProactiveCap", {
        optional: true,
        min: 0,
        integer: true,
      });
      checkNumber(w, "quietStartHour", "wakeLoop.quietStartHour", {
        optional: true,
        min: 0,
        max: 23,
        integer: true,
      });
      checkNumber(w, "quietEndHour", "wakeLoop.quietEndHour", {
        optional: true,
        min: 0,
        max: 23,
        integer: true,
      });
      checkNumber(w, "quietWakeMinute", "wakeLoop.quietWakeMinute", {
        optional: true,
        min: 0,
        max: 59,
        integer: true,
      });
      if (w.timezone !== undefined) {
        if (typeof w.timezone !== "string" || !w.timezone.trim()) {
          errors.push("wakeLoop.timezone must be a non-empty IANA timezone string");
        } else if (!hasUnresolvedEnvPlaceholder(w.timezone)) {
          const tz = w.timezone.trim();
          const isUtcPlus8Alias = tz === "UTC+8" || tz === "+08:00";
          if (!isUtcPlus8Alias) {
            try {
              new Intl.DateTimeFormat("en-US", { timeZone: tz });
            } catch {
              errors.push(`wakeLoop.timezone must be a valid IANA timezone (got "${tz}")`);
            }
          }
        }
      }
    }
  }

  if (config.books !== undefined) {
    if (!isPlainObject(config.books)) {
      errors.push("books must be an object");
    } else {
      checkString(config.books, "uploadDir", "books.uploadDir", { optional: true });
      checkString(config.books, "externalDir", "books.externalDir", { optional: true });
      checkNumber(config.books, "maxBookBytes", "books.maxBookBytes", {
        optional: true,
        min: 1024,
      });
    }
  }

  if (config.privateWorkspace !== undefined) {
    if (!isPlainObject(config.privateWorkspace)) {
      errors.push("privateWorkspace must be an object");
    } else {
      const pw = config.privateWorkspace;
      checkBoolean(pw, "sharedWorkspaceReadOnly", "privateWorkspace.sharedWorkspaceReadOnly", {
        optional: true,
      });
      checkString(pw, "dir", "privateWorkspace.dir", { optional: true });
      checkString(pw, "personaCorePath", "privateWorkspace.personaCorePath", { optional: true });
      checkString(pw, "diaryDir", "privateWorkspace.diaryDir", { optional: true });
      checkString(pw, "legacyLingeringNotesPath", "privateWorkspace.legacyLingeringNotesPath", {
        optional: true,
      });
      checkString(pw, "notebookPath", "privateWorkspace.notebookPath", { optional: true });
      checkString(pw, "scrapbookPath", "privateWorkspace.scrapbookPath", { optional: true });
      checkString(pw, "scrapbookAttachmentsDir", "privateWorkspace.scrapbookAttachmentsDir", {
        optional: true,
      });
      checkString(pw, "presencePath", "privateWorkspace.presencePath", { optional: true });
      checkString(pw, "booksDir", "privateWorkspace.booksDir", { optional: true });
      checkString(pw, "readingScriptsDir", "privateWorkspace.readingScriptsDir", {
        optional: true,
      });
      checkString(pw, "readingMaterialsPath", "privateWorkspace.readingMaterialsPath", {
        optional: true,
      });
      checkString(pw, "photosDir", "privateWorkspace.photosDir", { optional: true });
      if (pw.subdirs !== undefined && !isPlainObject(pw.subdirs)) {
        errors.push("privateWorkspace.subdirs must be an object");
      }
    }
  }

  if (config.butler !== undefined) {
    if (!isPlainObject(config.butler)) {
      errors.push("butler must be an object");
    } else {
      const b = config.butler;
      checkBoolean(b, "enabled", "butler.enabled", { optional: true });
      checkNumber(b, "maxSummaryChars", "butler.maxSummaryChars", { optional: true, min: 10 });
      checkNumber(b, "visionMaxSummaryChars", "butler.visionMaxSummaryChars", {
        optional: true,
        min: 100,
        max: 4000,
        integer: true,
      });
      checkNumber(b, "longDocMaxSummaryChars", "butler.longDocMaxSummaryChars", {
        optional: true,
        min: 100,
      });
      checkNumber(b, "maxSteps", "butler.maxSteps", { optional: true, min: 1, integer: true });
      checkNumber(b, "timeoutMs", "butler.timeoutMs", { optional: true, min: 100 });
      checkNumber(b, "visionTimeoutMs", "butler.visionTimeoutMs", { optional: true, min: 1000 });
      checkNumber(b, "longDocTimeoutMs", "butler.longDocTimeoutMs", { optional: true, min: 1000 });
      checkNumber(b, "chunkSizeChars", "butler.chunkSizeChars", { optional: true, min: 500 });
      checkNumber(b, "maxChunks", "butler.maxChunks", { optional: true, min: 1, integer: true });
      checkNumber(b, "chunkTimeoutMs", "butler.chunkTimeoutMs", { optional: true, min: 1000 });
      checkNumber(b, "reduceTimeoutMs", "butler.reduceTimeoutMs", { optional: true, min: 1000 });
      checkNumber(b, "maxFileBytes", "butler.maxFileBytes", { optional: true, min: 1024 });
      checkNumber(b, "archiveMaxScanBytes", "butler.archiveMaxScanBytes", {
        optional: true,
        min: 1024,
        max: 512 * 1024 * 1024,
        integer: true,
      });
      checkString(b, "inboxDir", "butler.inboxDir", { optional: true });
      if (b.allowedReadDirs !== undefined && !Array.isArray(b.allowedReadDirs)) {
        errors.push("butler.allowedReadDirs must be an array");
      }
      if (b.mcpServers !== undefined && !Array.isArray(b.mcpServers)) {
        errors.push("butler.mcpServers must be an array");
      }
    }
  }

  if (config.images !== undefined) {
    if (!isPlainObject(config.images)) {
      errors.push("images must be an object");
    } else {
      checkString(config.images, "whitelistDir", "images.whitelistDir", { optional: true });
    }
  }

  if (config.stickers !== undefined) {
    if (!isPlainObject(config.stickers)) {
      errors.push("stickers must be an object");
    } else {
      checkString(config.stickers, "dir", "stickers.dir", { optional: true });
      checkNumber(config.stickers, "maxBytes", "stickers.maxBytes", {
        optional: true,
        min: 1024,
      });
    }
  }

  if (config.browser !== undefined) {
    if (!isPlainObject(config.browser)) {
      errors.push("browser must be an object");
    } else {
      const br = config.browser;
      checkBoolean(br, "enabled", "browser.enabled", { optional: true });
      checkString(br, "cdpUrl", "browser.cdpUrl", { optional: true });
      checkBoolean(br, "allowPrivateHosts", "browser.allowPrivateHosts", { optional: true });
      checkBoolean(br, "allowInteract", "browser.allowInteract", { optional: true });
      checkNumber(br, "minInteractIntervalMs", "browser.minInteractIntervalMs", {
        optional: true,
        min: 0,
        max: 60000,
      });
      checkNumber(br, "maxScrollRepeats", "browser.maxScrollRepeats", {
        optional: true,
        min: 1,
        max: 20,
        integer: true,
      });
      checkNumber(br, "maxPageChars", "browser.maxPageChars", { optional: true, min: 500 });
      checkNumber(br, "actionTimeoutMs", "browser.actionTimeoutMs", { optional: true, min: 1000 });
      if (br.authNoticeDomains !== undefined) {
        if (
          !Array.isArray(br.authNoticeDomains) ||
          br.authNoticeDomains.some((item) => typeof item !== "string")
        ) {
          errors.push("browser.authNoticeDomains must be an array of strings");
        }
      }
      checkString(br, "noVncUrl", "browser.noVncUrl", { optional: true });
    }
  }

  if (config.ncm !== undefined) {
    if (!isPlainObject(config.ncm)) {
      errors.push("ncm must be an object");
    } else {
      const ncm = config.ncm;
      checkBoolean(ncm, "enabled", "ncm.enabled", { optional: true });
      checkString(ncm, "apiBase", "ncm.apiBase", { optional: true });
      if (
        ncm.targetPlaylistId !== undefined &&
        typeof ncm.targetPlaylistId !== "string" &&
        typeof ncm.targetPlaylistId !== "number"
      ) {
        errors.push("ncm.targetPlaylistId must be a string or number");
      }
      checkString(ncm, "cookie", "ncm.cookie", { optional: true });
      checkString(ncm, "envFile", "ncm.envFile", { optional: true });
      checkString(ncm, "recommendedStorePath", "ncm.recommendedStorePath", { optional: true });
      checkNumber(ncm, "timeoutMs", "ncm.timeoutMs", { optional: true, min: 500, max: 60000 });
    }
  }

  if (config.webchat !== undefined) {
    if (!isPlainObject(config.webchat)) {
      errors.push("webchat must be an object");
    } else {
      checkString(config.webchat, "browserUrl", "webchat.browserUrl", { optional: true });
    }
  }

  if (config.feishu !== undefined) {
    if (!isPlainObject(config.feishu)) {
      errors.push("feishu must be an object");
    } else {
      checkString(config.feishu, "defaultChatId", "feishu.defaultChatId", { optional: true });
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true };
}

/**
 * 生成内置零配置安全默认运行配置（当 runtime.json 与 runtime.json.example 均缺失时兜底）
 * @returns {import('../src/types.mjs').RuntimeConfig}
 */
export function createDefaultRuntimeConfig() {
  return /** @type {import('../src/types.mjs').RuntimeConfig} */ ({
    models: {
      chat: {
        provider: "openai-compatible",
        baseUrl: "${CHAT_API_BASE}",
        apiKey: "${CHAT_API_KEY}",
        model: "${CHAT_MODEL}",
        temperature: 0.75,
        stripHistoryThinking: true,
      },
      worker: {
        provider: "openai-compatible",
        baseUrl: "${WORKER_API_BASE}",
        apiKey: "${WORKER_API_KEY}",
        model: "${WORKER_MODEL}",
        temperature: 0.3,
      },
      imageGen: {
        enabled: false,
        provider: "openai-compatible",
        baseUrl: "",
        apiKey: "${IMAGE_GEN_API_KEY:-}",
        model: "",
        size: "auto",
        quality: "auto",
        outputFormat: "png",
        timeoutMs: 90000,
        outputDir: "./data/generated-images",
        inboundRefTtlHours: 24,
        inboundRefMaxCount: 20,
        referenceDirs: [],
        visualSelfReview: true,
      },
    },
    memory: {
      backend: "${XIANGCHU_MEM_BACKEND:-embedded}",
      dbPath: "${XIANGCHU_MEM_DB_PATH:-./data/memory.sqlite}",
      protocol: "${XIANGCHU_MEM_PROTOCOL:-ndjson}",
      socketPath: "${XIANGCHU_MEM_SOCKET:-}",
      tokenFile: "${XIANGCHU_MEM_TOKEN_FILE:-}",
      clientId: "${XIANGCHU_MEM_CLIENT_ID:-xiangchu-agent}",
      timeoutMs: 2500,
      budgetTokens: 2800,
      limit: 2,
      minRecallScore: 0.45,
    },
    session: {
      unifiedConversation: true,
    },
    rollover: {
      softPromptTokens: 70000,
      idleMinutesAfterSoft: 20,
      hardTurnCap: 100,
      longGapHours: 6,
      tailTurnsKeep: 8,
    },
    depthInjection: {
      positionFromEnd: 2,
      role: "system",
      maxMemories: 2,
      maxMemoryChars: 4000,
      maxOpenLoops: 3,
      openLoopTtlDays: 5,
      maxVerbalHabits: 2,
      verbalHabitTtlDays: 14,
      maxLingeringNotes: 2,
      lingeringNoteTtlDays: 7,
    },
    audio: {
      inboundSttEnabled: false,
      unsupportedFallbackText: "语音识别服务暂不可用，请先发送文字消息。",
      outboundTtsEnabled: false,
      audioTtlDays: 7,
      sttHotwords: [],
      sttHomophoneMap: {},
      senseVoice: {
        url: "${SENSEVOICE_URL:-http://127.0.0.1:8000/api/v1/asr}",
        lang: "${SENSEVOICE_LANG:-auto}",
        timeoutMs: 15000,
        maxAudioBytes: 10485760,
      },
      fishTts: {
        baseUrl: "https://api.fish.audio",
        apiKey: "${FISH_API_KEY}",
        model: "${FISH_MODEL:-s3-pro-free}",
        referenceId: "${FISH_REFERENCE_ID:-}",
        speed: "${FISH_SPEED:-0.95}",
        dynamicSpeedEnabled: true,
        styleOffsetEnabled: false,
        minSpeed: 0.8,
        maxSpeed: 1.25,
        format: "opus",
        timeoutMs: 15000,
        fallbackStyleTag: "[softly]",
        styleMap: {
          温柔: "[warmly]",
          轻声: "[softly]",
          笑: "[chuckling]",
          耳语: "[whispering]",
          叹气: "[sighing]",
          害羞: "[shy]",
        },
      },
    },
    wakeLoop: {
      enabled: false,
      modelProfile: "chat",
      temperature: 0.7,
      recentChatTurns: 10,
      maxToolRounds: 5,
      minIntervalMinutes: 15,
      maxIntervalMinutes: 240,
      activeChatSkipMinutes: 10,
      collisionRescheduleMinMinutes: 45,
      collisionRescheduleMaxMinutes: 75,
      quietHoursRespectSelfSchedule: true,
      importantYieldWindowMinutes: 15,
      importantBypassLimits: true,
      importantCollisionTimeoutMs: 45000,
      maxProactivePerDay: 10,
      dailyProactiveCap: 10,
      quietStartHour: 0,
      quietEndHour: 8,
      quietWakeMinute: 0,
      timezone: "Asia/Shanghai",
      lateNightHintStartHour: 22,
      lateNightHintStartMinute: 30,
      watchdogGraceMinutes: 10,
      fragmentTtlDays: 3,
      maxInjectedFragments: 2,
    },
    books: {
      uploadDir: "./data/books",
      externalDir: "${BOOKS_EXTERNAL_DIR:-}",
      maxBookBytes: 52428800,
    },
    privateWorkspace: {
      sharedWorkspaceReadOnly: true,
      dir: "${PRIVATE_WORKSPACE_DIR:-./workspace/private}",
      subdirs: { notebook: "本子", scrapbook: "剪贴本", diary: "日记" },
      personaCorePath: "./config/persona-core.md",
      diaryDir: "./workspace/diary",
      legacyLingeringNotesPath: "./workspace/lingering-notes.json",
      notebookPath: "./workspace/notebook/notebook.md",
      scrapbookPath: "./workspace/scrapbook/scrapbook.md",
      scrapbookAttachmentsDir: "./workspace/scrapbook/attachments",
      presencePath: "./workspace/presence.json",
      booksDir: "./workspace/books",
      readingScriptsDir: "./workspace/reading-scripts",
      readingMaterialsPath: "./workspace/reading-materials.md",
      photosDir: "./workspace/photos",
    },
    butler: {
      enabled: false,
      maxSummaryChars: 400,
      visionMaxSummaryChars: 2400,
      longDocMaxSummaryChars: 6000,
      maxSteps: 8,
      timeoutMs: 20000,
      visionTimeoutMs: 45000,
      longDocTimeoutMs: 50000,
      chunkSizeChars: 6400,
      maxChunks: 10,
      chunkTimeoutMs: 30000,
      reduceTimeoutMs: 35000,
      maxFileBytes: 15728640,
      archiveMaxScanBytes: 33554432,
      allowedReadDirs: [],
      inboxDir: "./data/inbox",
      outputDir: "./data/butler-out",
      outputTtlDays: 7,
      mcpServers: [],
    },
    images: { whitelistDir: "config/stickers" },
    stickers: { dir: "config/stickers", maxBytes: 2097152 },
    browser: {
      enabled: false,
      cdpUrl: "${BROWSER_CDP_URL:-http://127.0.0.1:9222}",
      allowPrivateHosts: false,
      allowInteract: false,
      minInteractIntervalMs: 800,
      maxScrollRepeats: 3,
      maxPageChars: 6000,
      actionTimeoutMs: 15000,
      authNoticeDomains: [],
      noVncUrl: "${BROWSER_NOVNC_URL:-}",
    },
    ncm: {
      enabled: false,
      apiBase: "${NCM_API_BASE:-http://127.0.0.1:4000}",
      targetPlaylistId: "${NCM_TARGET_PLAYLIST_ID:-}",
      envFile: "${NCM_ENV_FILE:-}",
      recommendedStorePath: "./data/ncm-recommended.json",
      timeoutMs: 15000,
    },
  });
}

/**
 * 加载并解析 runtime.json（带 ${VAR} 环境变量插值与结构/类型防呆校验）
 * 当 options.allowFallback=true 且 filePath 不存在时，自动回退读取 `${filePath}.example` 或内置安全默认值。
 * @param {string} filePath
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   strict?: boolean,
 *   requiredPaths?: string[],
 *   skipValidation?: boolean,
 *   allowFallback?: boolean,
 *   fallbackPath?: string,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} [options]
 * @returns {{ config: import('../src/types.mjs').RuntimeConfig, missingVars: Array<{ path: string, varName: string }>, sourcePath?: string, usedFallback?: boolean }}
 */
export function loadRuntimeConfig(filePath, options = {}) {
  let effectivePath = filePath;
  let usedFallback = false;
  /** @type {unknown} */
  let parsed;

  if (fs.existsSync(filePath)) {
    const rawText = fs.readFileSync(filePath, "utf8");
    parsed = JSON.parse(rawText);
  } else if (options.allowFallback) {
    const candidateFallback = options.fallbackPath || `${filePath}.example`;
    if (candidateFallback && fs.existsSync(candidateFallback)) {
      effectivePath = candidateFallback;
      usedFallback = true;
      const rawText = fs.readFileSync(candidateFallback, "utf8");
      parsed = JSON.parse(rawText);
      options.logger?.info?.(
        `[config] ${path.basename(filePath)} not found; falling back to ${path.basename(candidateFallback)}.`
      );
    } else {
      effectivePath = "(built-in defaults)";
      usedFallback = true;
      parsed = createDefaultRuntimeConfig();
      options.logger?.info?.(
        `[config] ${path.basename(filePath)} not found; using built-in safe defaults.`
      );
    }
  } else {
    const rawText = fs.readFileSync(filePath, "utf8");
    parsed = JSON.parse(rawText);
  }

  const env = options.env ?? process.env;

  // 若 wakeLoop.timezone 配置原文为 "${VAR_NAME}" 且对应环境变量未设置，
  // 直接平滑回落为 "Asia/Shanghai"，避免先展开成 "" 再误触发非空校验失败；
  // 显式传入字面空串 "" 仍保留原样以触发校验报错。
  if (isPlainObject(parsed) && isPlainObject(parsed.wakeLoop)) {
    const rawTz = parsed.wakeLoop.timezone;
    if (typeof rawTz === "string") {
      const match = rawTz.trim().match(PURE_ENV_PLACEHOLDER_RE);
      if (match && env[match[1]] === undefined) {
        parsed.wakeLoop.timezone = DEFAULT_WAKE_TIMEZONE;
      }
    }
  }

  const { value, missingVars } = interpolateEnvVars(
    parsed,
    env,
    {
      strict: options.strict,
      requiredPaths: options.requiredPaths,
    }
  );

  if (isPlainObject(value) && isPlainObject(value.wakeLoop)) {
    if (value.wakeLoop.timezone === undefined) {
      value.wakeLoop.timezone = DEFAULT_WAKE_TIMEZONE;
    } else if (typeof value.wakeLoop.timezone === "string" && value.wakeLoop.timezone.trim()) {
      value.wakeLoop.timezone = value.wakeLoop.timezone.trim();
    }
  }
  if (!options.skipValidation) {
    const check = validateRuntimeConfig(value);
    if (!check.ok) {
      throw new Error(
        `Invalid runtime.json configuration (${effectivePath}): ${check.errors.join("; ")}`
      );
    }
  }
  return {
    config: /** @type {import('../src/types.mjs').RuntimeConfig} */ (value),
    missingVars,
    sourcePath: effectivePath,
    usedFallback,
  };
}

/**
 * 运行期配置热重载管理器（热重载前强制防呆校验，非法配置直接拒绝并保留旧配置）
 * @param {string} filePath
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   strict?: boolean,
 *   requiredPaths?: string[],
 *   allowFallback?: boolean,
 *   fallbackPath?: string,
 *   logger?: Pick<Console, 'info'|'warn'|'error'>
 * }} [options]
 */
export function createRuntimeConfigManager(filePath, options = {}) {
  const logger = options.logger ?? console;
  const loadOpts = { ...options, logger };
  const initialLoad = loadRuntimeConfig(filePath, loadOpts);
  let current = initialLoad.config;
  let activeSourcePath = initialLoad.sourcePath || filePath;
  /** @type {fs.FSWatcher | null} */
  let watcher = null;
  /** @type {NodeJS.Timeout | null} */
  let debounceTimer = null;
  /** @type {number} */
  let lastLoadedAt = Date.now();
  /** @type {number | null} */
  let lastReloadAt = null;
  /** @type {boolean} */
  let lastReloadOk = true;
  /** @type {string | null} */
  let lastReloadError = null;

  /** @type {boolean} */
  let closed = false;
  /** @type {((cfg: import('../src/types.mjs').RuntimeConfig) => void) | undefined} */
  let watchOnReload;
  /** @type {((err: unknown) => void) | undefined} */
  let watchOnError;

  const manager = {
    /**
     * @returns {import('../src/types.mjs').RuntimeConfig}
     */
    get() {
      return current;
    },

    /**
     * 获取当前配置加载与最近热重载状态（供 /api/health 与 /api/status 展示）
     */
    getStatus() {
      return {
        configPath: path.resolve(filePath),
        sourcePath: activeSourcePath,
        ok: lastReloadOk,
        loadedAt: lastLoadedAt,
        lastReloadAt,
        lastReloadError,
      };
    },

    /**
     * @returns {import('../src/types.mjs').RuntimeConfig}
     */
    reload() {
      try {
        const loaded = loadRuntimeConfig(filePath, loadOpts);
        current = loaded.config;
        activeSourcePath = loaded.sourcePath || filePath;
        lastReloadAt = Date.now();
        lastReloadOk = true;
        lastReloadError = null;
        return current;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lastReloadOk = false;
        lastReloadError = msg;
        logger.error(
          `[config] Rejected invalid runtime.json reload (keeping previous valid config): ${msg}`
        );
        throw err;
      }
    },

    /**
     * 挂载 fs.watch 热重载监听；兼容 Linux 原子替换触发的 rename 事件自动重挂，避免失去监听；
     * 若目标文件尚未创建且允许回退，则安静等待目录中出现该文件而不抛 ENOENT。
     * @param {(cfg: import('../src/types.mjs').RuntimeConfig) => void} [onReload]
     * @param {(err: unknown) => void} [onError]
     */
    watch(onReload, onError) {
      if (watcher || closed) return;
      watchOnReload = onReload;
      watchOnError = onError;

      const attachWatcher = () => {
        if (closed) return;
        if (watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
          watcher = null;
        }
        try {
          if (!fs.existsSync(filePath) && options.allowFallback) {
            const parentDir = path.dirname(filePath);
            const targetBase = path.basename(filePath);
            if (!fs.existsSync(parentDir)) return;
            watcher = fs.watch(parentDir, (_eventType, filename) => {
              if (closed) return;
              if (filename && String(filename) !== targetBase) return;
              if (!fs.existsSync(filePath)) return;
              if (debounceTimer) clearTimeout(debounceTimer);
              debounceTimer = setTimeout(() => {
                if (closed || !fs.existsSync(filePath)) return;
                attachWatcher();
                try {
                  const next = manager.reload();
                  watchOnReload?.(next);
                } catch (err) {
                  watchOnError?.(err);
                }
              }, 120);
            });
            watcher.on("error", () => {});
            return;
          }
          watcher = fs.watch(filePath, (eventType) => {
            if (closed) return;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(() => {
              if (closed) return;
              if (eventType === "rename") {
                attachWatcher();
              }
              try {
                const next = manager.reload();
                watchOnReload?.(next);
              } catch (err) {
                watchOnError?.(err);
              }
            }, 120);
          });
          watcher.on("error", () => {
            if (!closed) {
              setTimeout(attachWatcher, 300);
            }
          });
        } catch (err) {
          watchOnError?.(err);
        }
      };

      attachWatcher();
    },

    close() {
      closed = true;
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (watcher) {
        watcher.close();
        watcher = null;
      }
    },
  };

  return manager;
}
