// @ts-check

import { hasUnresolvedEnvPlaceholder } from "../core/config-loader.mjs";
import { sanitizeLogText } from "../core/log-sanitizer.mjs";

/**
 * 判断 baseUrl 是否指向本机回环地址（Ollama / vLLM 等本地服务允许空 apiKey）
 * @param {string} baseUrl
 * @returns {boolean}
 */
export function isLoopbackBaseUrl(baseUrl) {
  const raw = String(baseUrl || "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * 判断 apiKey 是否为空或示例占位符（如 sk-your-...）
 * @param {string} apiKey
 * @returns {boolean}
 */
export function isPlaceholderApiKey(apiKey) {
  const clean = String(apiKey || "").trim();
  if (!clean) return true;
  if (hasUnresolvedEnvPlaceholder(clean)) return true;
  if (/^sk-your-/i.test(clean)) return true;
  if (/^(?:your[-_]?api[-_]?key|replace[-_]?me|placeholder|changeme|sk-xxx+)$/i.test(clean)) {
    return true;
  }
  return false;
}

/**
 * 规范化 OpenAI-compatible chat completions URL
 * @param {string} baseUrl
 * @returns {string}
 */
function buildChatCompletionsUrl(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

/**
 * 从响应 usage 对象中严格提取真实的 usage.prompt_tokens（绝不按字数估算）
 * @param {unknown} rawUsage
 * @returns {import('../types.mjs').LlmUsage | null}
 */
export function extractStrictUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const u = /** @type {Record<string, unknown>} */ (rawUsage);
  if (
    typeof u.prompt_tokens !== "number" ||
    !Number.isFinite(u.prompt_tokens) ||
    u.prompt_tokens < 0
  ) {
    return null;
  }
  /** @type {import('../types.mjs').LlmUsage} */
  const out = { prompt_tokens: Math.trunc(u.prompt_tokens) };
  if (typeof u.completion_tokens === "number" && Number.isFinite(u.completion_tokens)) {
    out.completion_tokens = Math.trunc(u.completion_tokens);
  }
  if (typeof u.total_tokens === "number" && Number.isFinite(u.total_tokens)) {
    out.total_tokens = Math.trunc(u.total_tokens);
  }
  return out;
}

/**
 * 规范化 OpenAI-compatible 响应中的 tool_calls 数组
 * @param {unknown} rawCalls
 * @returns {import('../types.mjs').LlmToolCall[] | undefined}
 */
function normalizeToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined;
  /** @type {import('../types.mjs').LlmToolCall[]} */
  const out = [];
  for (let i = 0; i < rawCalls.length; i += 1) {
    const tc = rawCalls[i];
    if (!tc || typeof tc !== "object") continue;
    const fn = tc.function;
    if (!fn || typeof fn.name !== "string" || !fn.name.trim()) continue;
    out.push({
      id: typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : `call_${i + 1}`,
      type: "function",
      function: {
        name: fn.name.trim(),
        arguments:
          typeof fn.arguments === "string"
            ? fn.arguments
            : JSON.stringify(fn.arguments ?? {}),
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 多路模型路由器（主聊模型 chat / 后台轻量提取模型 worker）
 */
export class LlmRouter {
  /**
   * @param {() => import('../types.mjs').RuntimeConfig} getRuntimeConfig
   * @param {{
   *   fetchImpl?: typeof fetch,
   *   mockResponder?: (role: 'chat'|'worker', messages: import('../types.mjs').PromptMessage[], opts?: Record<string, unknown>) => Promise<import('../types.mjs').LlmCompletionResult>
   * }} [opts]
   */
  constructor(getRuntimeConfig, opts = {}) {
    this.getRuntimeConfig = getRuntimeConfig;
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.mockResponder = opts.mockResponder;
  }

  /**
   * 解析指定角色使用的模型配置（worker 未单独配置时自动回退到 chat）
   * @param {'chat'|'worker'} role
   * @returns {import('../types.mjs').ModelProfile}
   */
  resolveProfile(role) {
    const runtime = this.getRuntimeConfig();
    const chat = runtime.models.chat;
    if (role === "worker") {
      const worker = runtime.models.worker;
      if (worker && worker.baseUrl && worker.model) {
        return {
          ...worker,
          apiKey: worker.apiKey || chat.apiKey,
        };
      }
      return {
        ...chat,
        temperature: worker?.temperature ?? 0.3,
      };
    }
    return chat;
  }

  /**
   * 检查指定角色的模型配置是否已就绪（用于零配置冷启动时优雅降级而非直接打上游 401/500）
   * - 存在 mockResponder 时恒返回 true；
   * - 必须配置非空且无未插值占位符的 baseUrl 与 model；
   * - 非本机回环地址（127.0.0.1 / localhost / ::1）时，apiKey 必须非空且非 sk-your-... 占位符。
   * @param {'chat'|'worker'} [role]
   * @returns {boolean}
   */
  isConfigured(role = "chat") {
    if (this.mockResponder) return true;
    let profile;
    try {
      profile = this.resolveProfile(role);
    } catch {
      return false;
    }
    if (!profile) return false;
    const baseUrl = String(profile.baseUrl ?? "").trim();
    const model = String(profile.model ?? "").trim();
    const apiKey = String(profile.apiKey ?? "").trim();
    if (!baseUrl || hasUnresolvedEnvPlaceholder(baseUrl)) return false;
    if (!model || hasUnresolvedEnvPlaceholder(model)) return false;
    if (!isLoopbackBaseUrl(baseUrl) && isPlaceholderApiKey(apiKey)) {
      return false;
    }
    return true;
  }

  /**
   * 校验模型配置中不含未插值的 ${VAR} 占位符且必填项完整
   * @param {import('../types.mjs').ModelProfile} profile
   * @param {string} role
   */
  _assertValidProfile(profile, role) {
    for (const field of /** @type {const} */ (["baseUrl", "apiKey", "model"])) {
      const val = String(profile[field] ?? "");
      if (hasUnresolvedEnvPlaceholder(val)) {
        throw new Error(
          `Model "${role}" field "${field}" contains unresolved env placeholder: ${val}`
        );
      }
    }
    if (!profile.baseUrl) {
      throw new Error(
        `Model "${role}" baseUrl is empty. Please set CHAT_API_BASE (or WORKER_API_BASE) in environment.`
      );
    }
    if (!profile.model) {
      throw new Error(
        `Model "${role}" model name is empty. Please set CHAT_MODEL (or WORKER_MODEL) in environment.`
      );
    }
  }

  /**
   * 非流式补全调用
   * @param {'chat'|'worker'} role
   * @param {import('../types.mjs').PromptMessage[]} messages
   * @param {{
   *   temperature?: number,
   *   maxTokens?: number,
   *   responseFormatJson?: boolean,
   *   timeoutMs?: number,
   *   tools?: import('../types.mjs').LlmToolDefinition[],
   *   toolChoice?: 'auto'|'none'|Record<string, unknown>
   * }} [opts]
   * @returns {Promise<import('../types.mjs').LlmCompletionResult>}
   */
  async complete(role, messages, opts = {}) {
    if (this.mockResponder) {
      return this.mockResponder(role, messages, opts);
    }

    const profile = this.resolveProfile(role);
    this._assertValidProfile(profile, role);

    const url = buildChatCompletionsUrl(profile.baseUrl);
    /** @type {Record<string, unknown>} */
    const body = {
      model: profile.model,
      messages,
      temperature: opts.temperature ?? profile.temperature ?? (role === "worker" ? 0.3 : 0.75),
      stream: false,
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.responseFormatJson) body.response_format = { type: "json_object" };
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }

    /** @type {Record<string, string>} */
    const headers = {
      "Content-Type": "application/json",
    };
    if (profile.apiKey) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const safeErr = sanitizeLogText(errText, 300);
        throw new Error(`LLM HTTP ${res.status} (${role}): ${safeErr}`);
      }

      const data = /** @type {any} */ (await res.json());
      const content = String(data?.choices?.[0]?.message?.content ?? "");
      const usage = extractStrictUsage(data?.usage);
      const toolCalls = normalizeToolCalls(data?.choices?.[0]?.message?.tool_calls);
      return {
        content,
        usage,
        model: data?.model || profile.model,
        ...(toolCalls ? { toolCalls } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 流式补全调用（带 stream_options.include_usage=true 以获取真实 usage.prompt_tokens）
   * @param {'chat'|'worker'} role
   * @param {import('../types.mjs').PromptMessage[]} messages
   * @param {{
   *   onRawChunk?: (delta: string) => void,
   *   temperature?: number,
   *   maxTokens?: number,
   *   timeoutMs?: number,
   *   tools?: import('../types.mjs').LlmToolDefinition[],
   *   toolChoice?: 'auto'|'none'|Record<string, unknown>
   * }} [opts]
   * @returns {Promise<import('../types.mjs').LlmCompletionResult>}
   */
  async streamComplete(role, messages, opts = {}) {
    if (this.mockResponder) {
      const res = await this.mockResponder(role, messages, opts);
      if (res.content && opts.onRawChunk) {
        opts.onRawChunk(res.content);
      }
      return res;
    }

    const profile = this.resolveProfile(role);
    this._assertValidProfile(profile, role);

    const url = buildChatCompletionsUrl(profile.baseUrl);
    /** @type {Record<string, unknown>} */
    const body = {
      model: profile.model,
      messages,
      temperature: opts.temperature ?? profile.temperature ?? 0.75,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      body.tools = opts.tools;
      body.tool_choice = opts.toolChoice ?? "auto";
    }

    /** @type {Record<string, string>} */
    const headers = {
      "Content-Type": "application/json",
    };
    if (profile.apiKey) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 90_000);
    try {
      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const safeErr = sanitizeLogText(errText, 300);
        throw new Error(`LLM stream HTTP ${res.status} (${role}): ${safeErr}`);
      }

      const contentType = res.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream") || !res.body) {
        const data = /** @type {any} */ (await res.json());
        const content = String(data?.choices?.[0]?.message?.content ?? "");
        const toolCalls = normalizeToolCalls(data?.choices?.[0]?.message?.tool_calls);
        if (content) opts.onRawChunk?.(content);
        return {
          content,
          usage: extractStrictUsage(data?.usage),
          model: data?.model || profile.model,
          ...(toolCalls ? { toolCalls } : {}),
        };
      }

      const decoder = new TextDecoder("utf-8");
      let sseBuffer = "";
      let fullContent = "";
      /** @type {import('../types.mjs').LlmUsage | null} */
      let finalUsage = null;
      let modelName = profile.model;
      /** @type {Map<number, { id: string, name: string, arguments: string }>} */
      const toolCallAcc = new Map();

      for await (const chunk of res.body) {
        sseBuffer += decoder.decode(chunk, { stream: true });
        const lines = sseBuffer.split(/\r?\n/);
        sseBuffer = lines.pop() ?? "";

        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const parsed = JSON.parse(payload);
            if (parsed.model) modelName = parsed.model;
            const deltaObj = parsed?.choices?.[0]?.delta;
            const delta = deltaObj?.content;
            if (typeof delta === "string" && delta.length > 0) {
              fullContent += delta;
              opts.onRawChunk?.(delta);
            }
            if (Array.isArray(deltaObj?.tool_calls)) {
              for (const tcDelta of deltaObj.tool_calls) {
                const idx = typeof tcDelta.index === "number" ? tcDelta.index : 0;
                const cur = toolCallAcc.get(idx) ?? {
                  id: `call_${idx + 1}`,
                  name: "",
                  arguments: "",
                };
                if (typeof tcDelta.id === "string" && tcDelta.id) {
                  cur.id = tcDelta.id;
                }
                if (typeof tcDelta.function?.name === "string") {
                  cur.name += tcDelta.function.name;
                }
                if (typeof tcDelta.function?.arguments === "string") {
                  cur.arguments += tcDelta.function.arguments;
                }
                toolCallAcc.set(idx, cur);
              }
            }
            const parsedUsage = extractStrictUsage(parsed?.usage);
            if (parsedUsage) {
              finalUsage = parsedUsage;
            }
          } catch {
            // 忽略非 JSON SSE 注释或心跳行
          }
        }
      }

      const assembledCalls =
        toolCallAcc.size > 0
          ? Array.from(toolCallAcc.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, v]) => ({
                id: v.id,
                type: /** @type {'function'} */ ("function"),
                function: { name: v.name.trim(), arguments: v.arguments },
              }))
              .filter((c) => Boolean(c.function.name))
          : [];

      return {
        content: fullContent,
        usage: finalUsage,
        model: modelName,
        ...(assembledCalls.length > 0 ? { toolCalls: assembledCalls } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
