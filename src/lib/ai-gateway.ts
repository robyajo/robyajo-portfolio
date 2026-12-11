/**
 * Unified AI Gateway Client (`er-ai-rest` & OpenAI-compatible gateways).
 *
 * Mendukung:
 * - Endpoint OpenAI-compatible (`/v1/models`, `/v1/chat/completions`, `/router/v1/*`)
 * - Model auto-fallback gratis (`free-combo`, `vps-home-hermes-combo`, `openrouter/*`, `cf/*`, `nvidia/*`, `oc/*`, `gemini/*`)
 * - Streaming SSE maupun non-streaming JSON
 * - Opsional memori percakapan Hermes (`X-Hermes-Session-Id`, `X-Hermes-Memory`)
 * - Endpoint status & sinkronisasi (`/health`, `/router/status`, `/router/sync`, `/api/chat`)
 * - Penanganan error terstruktur (timeout, 401/403, 502/503, network error) tanpa hardcoded API key
 */

export interface GatewayEnvConfig {
  baseUrl: string;
  apiKey: string;
  defaultModel: string;
}

export interface GatewayUrls {
  origin: string;
  apiBase: string;
  chatCompletionsUrl: string;
  modelsUrl: string;
  routerModelsUrl: string;
  routerChatCompletionsUrl: string;
  healthUrl: string;
  routerStatusUrl: string;
  routerSyncUrl: string;
  nativeChatUrl: string;
  isRouterOnly: boolean;
}

export type GatewayErrorCode =
  | "timeout"
  | "unauthorized"
  | "forbidden"
  | "bad_gateway"
  | "service_unavailable"
  | "network_error"
  | "invalid_response"
  | "upstream_error";

export class AiGatewayError extends Error {
  status: number;
  code: GatewayErrorCode;
  detail?: string;
  endpointUrl?: string;

  constructor(options: {
    message: string;
    status: number;
    code: GatewayErrorCode;
    detail?: string;
    endpointUrl?: string;
  }) {
    super(options.message);
    this.name = "AiGatewayError";
    this.status = options.status;
    this.code = options.code;
    this.detail = options.detail;
    this.endpointUrl = options.endpointUrl;
  }
}

export interface GatewayModelItem {
  id: string;
  name: string;
  provider?: string;
  ownedBy?: string;
  family: string;
  description?: string;
  isThinkingSupported: boolean;
  supportsTools?: boolean;
  contextLength?: number;
}

export interface GatewayModelsResult {
  models: GatewayModelItem[];
  source: "live" | "cache" | "fallback";
  fetchedAt: string;
  endpointUrl: string;
  error?: string;
}

export interface GatewayChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  tool_call_id?: string;
}

export interface GatewayChatParams {
  endpointUrl?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  messages: GatewayChatMessage[];
  temperature?: number;
  maxTokens?: number;
  tools?: unknown[];
  toolChoice?: unknown;
  enableThinking?: boolean;
  reasoningEffort?: string;
  hermesSessionId?: string;
  useHermesMemory?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface GatewayStreamDelta {
  content?: string;
  reasoningContent?: string;
  finishReason?: string | null;
}

export interface GatewayCompletionResult {
  content: string;
  reasoningContent?: string;
  toolCalls?: unknown[];
  model: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  raw: unknown;
}

export interface GatewayHealthResult {
  ok: boolean;
  status: number;
  service?: string;
  data?: Record<string, unknown>;
  error?: string;
}

const DEFAULT_GATEWAY_BASE_URL = "https://er-ai-api.mooo.com/v1";
const DEFAULT_GATEWAY_MODEL = "free-combo";
const MODEL_CACHE_TTL_MS = 60_000;
const DEFAULT_CHAT_TIMEOUT_MS = 45_000;
const DEFAULT_MODELS_TIMEOUT_MS = 8_000;

interface CachedModelsEntry {
  models: GatewayModelItem[];
  fetchedAt: string;
  endpointUrl: string;
  expiresAt: number;
}

const modelsCache = new Map<string, CachedModelsEntry>();

/** Clears the in-memory dynamic model cache (used after router sync and in tests). */
export function clearGatewayModelsCache(): void {
  modelsCache.clear();
}

/** Filters empty strings and `<placeholder>` values so placeholder env entries do not act as credentials. */
export function sanitizeEnvSecret(value?: string | null): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return "";
  return trimmed;
}

/** Reads `AI_GATEWAY_*` environment configuration without hardcoded credentials. */
export function getGatewayEnvConfig(): GatewayEnvConfig {
  const baseUrl =
    process.env.AI_GATEWAY_BASE_URL?.trim() ||
    process.env.LLM_BASE_URL?.trim() ||
    process.env.AGY_BASE_URL?.trim() ||
    DEFAULT_GATEWAY_BASE_URL;

  const isRouterOnly = baseUrl.replace(/\/+$/, "").toLowerCase().includes("/router");
  const apiKey =
    sanitizeEnvSecret(process.env.AI_GATEWAY_API_KEY) ||
    sanitizeEnvSecret(process.env.ROUTER_API_KEY) ||
    (isRouterOnly
      ? ""
      : sanitizeEnvSecret(process.env.LLM_API_KEY) ||
        sanitizeEnvSecret(process.env.AGY_API_KEY));

  const defaultModel =
    process.env.AI_DEFAULT_MODEL?.trim() ||
    process.env.BLOG_LLM_MODEL?.trim() ||
    DEFAULT_GATEWAY_MODEL;

  return { baseUrl, apiKey, defaultModel };
}

/** Normalizes any gateway base URL (`/v1`, `/router/v1`, bare origin, or full endpoint) into concrete endpoints. */
export function resolveGatewayUrls(rawBaseUrl?: string): GatewayUrls {
  const input = (rawBaseUrl?.trim() || getGatewayEnvConfig().baseUrl).replace(/\/+$/, "");

  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    parsed = new URL(DEFAULT_GATEWAY_BASE_URL);
  }

  const origin = parsed.origin;
  let path = parsed.pathname.replace(/\/+$/, "");

  if (path.endsWith("/chat/completions")) {
    path = path.slice(0, -"/chat/completions".length);
  } else if (path.endsWith("/models")) {
    path = path.slice(0, -"/models".length);
  }

  if (!path || path === "/") {
    path = "/v1";
  } else if (path === "/router") {
    path = "/router/v1";
  } else if (!path.endsWith("/v1")) {
    path = `${path}/v1`;
  }

  const apiBase = `${origin}${path}`;
  const isRouterOnly = path.includes("/router");

  return {
    origin,
    apiBase,
    chatCompletionsUrl: `${apiBase}/chat/completions`,
    modelsUrl: `${apiBase}/models`,
    routerModelsUrl: `${origin}/router/v1/models`,
    routerChatCompletionsUrl: `${origin}/router/v1/chat/completions`,
    healthUrl: `${origin}/health`,
    routerStatusUrl: `${origin}/router/status`,
    routerSyncUrl: `${origin}/router/sync`,
    nativeChatUrl: isRouterOnly ? `${origin}/router/api/chat` : `${origin}/api/chat`,
    isRouterOnly,
  };
}

/** Resolves effective endpoint URL and API key for `er-ai-rest` from DB row + env vars. */
export function resolveErAiRestCredentials(options: {
  providerBaseUrl?: string;
  providerApiKey?: string | null;
  modelId?: string;
}): {
  endpointUrl: string;
  modelsUrl: string;
  urls: GatewayUrls;
  apiKey: string;
} {
  const envCfg = getGatewayEnvConfig();
  const dbBase = options.providerBaseUrl?.trim() || "";

  let effectiveBase = envCfg.baseUrl;
  if (dbBase) {
    // If DB still holds bare legacy origin while env configures `/v1` or `/router/v1`, honor env path.
    let dbPathname = "";
    try {
      dbPathname = new URL(dbBase).pathname.replace(/\/+$/, "");
    } catch {
      dbPathname = "";
    }
    if (!dbPathname && process.env.AI_GATEWAY_BASE_URL?.trim()) {
      effectiveBase = process.env.AI_GATEWAY_BASE_URL.trim();
    } else {
      effectiveBase = dbBase;
    }
  }

  const urls = resolveGatewayUrls(effectiveBase);
  const dbKey = sanitizeEnvSecret(options.providerApiKey);
  const primaryEnvKey =
    sanitizeEnvSecret(process.env.AI_GATEWAY_API_KEY) ||
    sanitizeEnvSecret(process.env.ROUTER_API_KEY);
  const agyEnvKey = sanitizeEnvSecret(process.env.AGY_API_KEY);
  const llmEnvKey = sanitizeEnvSecret(process.env.LLM_API_KEY);
  const llamaEnvKey = sanitizeEnvSecret(process.env.LLAMA_API_KEY);

  let apiKey = "";
  const isDbLegacyEnvKey =
    Boolean(dbKey) && (dbKey === agyEnvKey || dbKey === llmEnvKey);

  if (primaryEnvKey && (!dbKey || isDbLegacyEnvKey)) {
    apiKey = primaryEnvKey;
  } else if (dbKey) {
    apiKey = dbKey;
  } else {
    const modelLower = (options.modelId || "").toLowerCase();
    const isLocalLlamaModel =
      modelLower.includes("qwen3.5") ||
      modelLower.includes("ggml") ||
      modelLower.includes("llama");

    if (isLocalLlamaModel && llamaEnvKey) {
      apiKey = llamaEnvKey;
    } else {
      apiKey = envCfg.apiKey || llmEnvKey || agyEnvKey || llamaEnvKey || "";
    }
  }

  return {
    endpointUrl: urls.chatCompletionsUrl,
    modelsUrl: urls.modelsUrl,
    urls,
    apiKey,
  };
}

/** Resolves effective endpoint URL and API key for Cloudflare AI Gateway without hardcoded keys. */
export function resolveCloudflareCredentials(options?: {
  providerBaseUrl?: string;
  providerApiKey?: string | null;
}): {
  endpointUrl: string;
  modelsUrl: string;
  apiKey: string;
} {
  const rawBase =
    options?.providerBaseUrl?.trim() ||
    process.env.CF_GATEWAY_URL?.trim() ||
    process.env.LLM_API_URL?.trim() ||
    "https://er-ai-gateway.duckdns.org/v1";

  const urls = resolveGatewayUrls(rawBase);
  const apiKey =
    sanitizeEnvSecret(options?.providerApiKey) ||
    sanitizeEnvSecret(process.env.CF_GATEWAY_API_KEY) ||
    sanitizeEnvSecret(process.env.CHAT_LLM_API_KEY) ||
    "";

  return {
    endpointUrl: urls.chatCompletionsUrl,
    modelsUrl: urls.modelsUrl,
    apiKey,
  };
}

/** Builds headers for gateway calls including optional Bearer token and Hermes conversation memory. */
export function buildGatewayHeaders(
  apiKey?: string,
  extra?: { hermesSessionId?: string; useHermesMemory?: boolean },
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const cleanKey = sanitizeEnvSecret(apiKey);
  if (cleanKey) {
    headers["Authorization"] = `Bearer ${cleanKey}`;
  }
  if (extra?.hermesSessionId) {
    headers["X-Hermes-Session-Id"] = extra.hermesSessionId;
    headers["X-Hermes-Memory"] = String(extra.useHermesMemory ?? true);
  }
  return headers;
}

/** Maps an upstream HTTP error status and body to a clear `AiGatewayError`. */
export function mapGatewayHttpError(
  status: number,
  rawBody: string,
  endpointUrl?: string,
): AiGatewayError {
  let detail = rawBody.trim();
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === "string") {
      detail = parsed.error;
    } else if (parsed.error?.message) {
      detail = parsed.error.message;
    } else if (parsed.message) {
      detail = parsed.message;
    }
  } catch {
    // Keep raw text snippet
  }
  detail = detail.slice(0, 500);

  if (status === 401) {
    return new AiGatewayError({
      status: 401,
      code: "unauthorized",
      message: "Autentikasi AI Gateway ditolak (401): periksa AI_GATEWAY_API_KEY.",
      detail,
      endpointUrl,
    });
  }
  if (status === 403) {
    return new AiGatewayError({
      status: 403,
      code: "forbidden",
      message:
        "Akses AI Gateway ditolak (403): API key tidak memiliki izin untuk model atau rute ini.",
      detail,
      endpointUrl,
    });
  }
  if (status === 408 || status === 504) {
    return new AiGatewayError({
      status,
      code: "timeout",
      message: `Permintaan ke AI Gateway timeout (HTTP ${status}).`,
      detail,
      endpointUrl,
    });
  }
  if (status === 502) {
    return new AiGatewayError({
      status: 502,
      code: "bad_gateway",
      message:
        "AI Gateway mengembalikan 502 Bad Gateway: layanan upstream sementara bermasalah.",
      detail,
      endpointUrl,
    });
  }
  if (status === 503) {
    return new AiGatewayError({
      status: 503,
      code: "service_unavailable",
      message: "Gagal terhubung ke AI Gateway.",
      detail,
      endpointUrl,
    });
  }

  return new AiGatewayError({
    status: status || 502,
    code: "upstream_error",
    message: `Gagal menghubungi AI Gateway (HTTP ${status || 502}).`,
    detail,
    endpointUrl,
  });
}

/** Runs `fetch` with a hard timeout while preserving external `AbortSignal` cancellation semantics. */
export async function fetchGatewayWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = DEFAULT_CHAT_TIMEOUT_MS,
): Promise<Response> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, timeoutMs);

  const combinedSignal = init.signal
    ? AbortSignal.any([init.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    return await fetch(url, {
      ...init,
      signal: combinedSignal,
    });
  } catch (err) {
    if (init.signal?.aborted) {
      throw err;
    }
    if (timedOut || (err as Error)?.name === "TimeoutError") {
      throw new AiGatewayError({
        status: 504,
        code: "timeout",
        message: `Koneksi ke AI Gateway timeout setelah ${Math.round(timeoutMs / 1000)} detik.`,
        detail: (err as Error)?.message,
        endpointUrl: url,
      });
    }
    throw new AiGatewayError({
      status: 502,
      code: "network_error",
      message: "Gagal terhubung ke AI Gateway (kesalahan jaringan atau DNS).",
      detail: (err as Error)?.message,
      endpointUrl: url,
    });
  } finally {
    clearTimeout(timer);
  }
}

function inferModelFamily(modelId: string, provider?: string, ownedBy?: string): string {
  const lower = modelId.toLowerCase();
  if (lower === "free-combo" || lower.includes("combo")) return "combo";
  if (lower.startsWith("openrouter/")) return "openrouter";
  if (lower.startsWith("cf/") || lower.startsWith("@cf/")) return "cloudflare";
  if (lower.startsWith("nvidia/")) return "nvidia";
  if (lower.startsWith("oc/")) return "oc";
  if (lower.startsWith("gemini")) return "gemini";
  if (lower.startsWith("claude")) return "claude";
  if (lower.startsWith("gpt-oss")) return "gpt-oss";
  if (provider === "llamacpp" || ownedBy === "llama.cpp") return "llama.cpp";
  return provider || ownedBy || "gateway";
}

function inferThinkingSupport(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return (
    lower.includes("thinking") ||
    lower.includes("high") ||
    lower.includes("medium") ||
    lower.includes("qwen3") ||
    lower.includes("deepseek-r1") ||
    lower.includes("reasoning")
  );
}

export function getFallbackGatewayModels(defaultModel?: string): GatewayModelItem[] {
  const primaryId = defaultModel?.trim() || getGatewayEnvConfig().defaultModel || DEFAULT_GATEWAY_MODEL;
  const items: GatewayModelItem[] = [
    {
      id: primaryId,
      name:
        primaryId === "free-combo"
          ? "Free Combo (Auto-Fallback)"
          : primaryId,
      provider: "router",
      ownedBy: "er-ai-rest",
      family: inferModelFamily(primaryId),
      description:
        "Combo router gratis otomatis dengan auto-fallback antar provider aktif.",
      isThinkingSupported: false,
      supportsTools: true,
    },
  ];

  if (primaryId !== "free-combo") {
    items.push({
      id: "free-combo",
      name: "Free Combo (Auto-Fallback)",
      provider: "router",
      ownedBy: "er-ai-rest",
      family: "combo",
      description:
        "Combo router gratis otomatis dengan auto-fallback antar provider aktif.",
      isThinkingSupported: false,
      supportsTools: true,
    });
  }

  if (primaryId !== "vps-home-hermes-combo") {
    items.push({
      id: "vps-home-hermes-combo",
      name: "VPS Home Hermes Combo",
      provider: "router",
      ownedBy: "er-ai-rest",
      family: "combo",
      description: "Combo router gratis dengan dukungan agen & memori percakapan.",
      isThinkingSupported: false,
      supportsTools: true,
    });
  }

  return items;
}

interface RawGatewayModel {
  id: string;
  name?: string;
  description?: string;
  provider?: string;
  owned_by?: string;
  context_length?: number;
  supports_tools?: boolean;
  capabilities?: { tools?: boolean; reasoning?: boolean };
}

function normalizeGatewayModel(raw: RawGatewayModel): GatewayModelItem {
  const family = inferModelFamily(raw.id, raw.provider, raw.owned_by);
  return {
    id: raw.id,
    name: raw.name || raw.id,
    provider: raw.provider,
    ownedBy: raw.owned_by,
    family,
    description: raw.description,
    isThinkingSupported:
      Boolean(raw.capabilities?.reasoning) || inferThinkingSupport(raw.id),
    supportsTools:
      raw.supports_tools ??
      raw.capabilities?.tools ??
      (family === "combo" ||
        family === "openrouter" ||
        family === "nvidia" ||
        family === "oc" ||
        family === "gemini"),
    contextLength: raw.context_length,
  };
}

/**
 * Fetches dynamic model list from `GET /router/v1/models` (or `GET /v1/models`)
 * with lightweight 60-second in-memory caching and graceful fallback to `free-combo`.
 */
export async function getGatewayModels(options?: {
  baseUrl?: string;
  apiKey?: string;
  source?: "auto" | "router" | "v1";
  forceRefresh?: boolean;
  timeoutMs?: number;
}): Promise<GatewayModelsResult> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(options?.baseUrl || envCfg.baseUrl);
  const apiKey = sanitizeEnvSecret(options?.apiKey) || envCfg.apiKey;
  const sourceMode = options?.source ?? "auto";
  const primaryModelsUrl =
    sourceMode === "router" ? urls.routerModelsUrl : urls.modelsUrl;

  const cacheKey = `${primaryModelsUrl}:${sourceMode}:${apiKey ? "auth" : "anon"}`;
  const cached = modelsCache.get(cacheKey);
  if (!options?.forceRefresh && cached && cached.expiresAt > Date.now()) {
    return {
      models: cached.models,
      source: "cache",
      fetchedAt: cached.fetchedAt,
      endpointUrl: cached.endpointUrl,
    };
  }

  const candidateUrls: string[] = [primaryModelsUrl];
  if (
    sourceMode === "auto" &&
    !urls.isRouterOnly &&
    urls.routerModelsUrl !== primaryModelsUrl
  ) {
    candidateUrls.push(urls.routerModelsUrl);
  }

  const merged: GatewayModelItem[] = [];
  const seen = new Set<string>();
  let lastError: string | undefined;

  for (const targetUrl of candidateUrls) {
    try {
      const res = await fetchGatewayWithTimeout(
        targetUrl,
        {
          method: "GET",
          headers: buildGatewayHeaders(apiKey),
        },
        options?.timeoutMs ?? DEFAULT_MODELS_TIMEOUT_MS,
      );

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const mapped = mapGatewayHttpError(res.status, text, targetUrl);
        lastError = mapped.detail ? `${mapped.message} (${mapped.detail})` : mapped.message;
        continue;
      }

      const json = (await res.json()) as { data?: RawGatewayModel[] };
      for (const raw of json.data || []) {
        if (!raw?.id || seen.has(raw.id)) continue;
        seen.add(raw.id);
        merged.push(normalizeGatewayModel(raw));
      }
    } catch (err) {
      lastError = (err as Error).message;
    }
  }

  const fetchedAt = new Date().toISOString();

  if (merged.length > 0) {
    // Keep free-combo first when present for predictable selection.
    merged.sort((a, b) => {
      if (a.id === "free-combo") return -1;
      if (b.id === "free-combo") return 1;
      if (a.id === "vps-home-hermes-combo") return -1;
      if (b.id === "vps-home-hermes-combo") return 1;
      return 0;
    });

    modelsCache.set(cacheKey, {
      models: merged,
      fetchedAt,
      endpointUrl: primaryModelsUrl,
      expiresAt: Date.now() + MODEL_CACHE_TTL_MS,
    });

    return {
      models: merged,
      source: "live",
      fetchedAt,
      endpointUrl: primaryModelsUrl,
    };
  }

  return {
    models: getFallbackGatewayModels(envCfg.defaultModel),
    source: "fallback",
    fetchedAt,
    endpointUrl: primaryModelsUrl,
    error: lastError || "Daftar model live tidak tersedia; menggunakan fallback free-combo.",
  };
}

function buildOpenAiChatPayload(
  params: GatewayChatParams,
  stream: boolean,
  resolvedModel: string,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: resolvedModel,
    messages: params.messages,
    stream,
    temperature: params.temperature ?? 0.7,
    max_tokens: params.maxTokens ?? 1024,
  };

  if (Array.isArray(params.tools) && params.tools.length > 0) {
    payload.tools = params.tools;
  }
  if (params.toolChoice !== undefined) {
    payload.tool_choice = params.toolChoice;
  }
  if (params.enableThinking !== undefined) {
    payload.enable_thinking = params.enableThinking;
    payload.thinking = params.enableThinking;
    payload.chat_template_kwargs = { enable_thinking: params.enableThinking };
  }
  if (params.reasoningEffort) {
    payload.reasoning_effort = params.reasoningEffort;
  }
  if (params.hermesSessionId) {
    payload.conversation_id = params.hermesSessionId;
    payload.use_hermes_memory = params.useHermesMemory ?? true;
  }

  return payload;
}

/** Parses an OpenAI-compatible SSE stream (or single JSON response fallback) into incremental deltas. */
export async function* iterateOpenAISseStream(
  response: Response,
): AsyncGenerator<GatewayStreamDelta> {
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";

  // Handle non-streaming JSON response gracefully even if stream was requested.
  if (contentType.includes("application/json")) {
    const raw = await response.text();
    let parsed: {
      error?: { message?: string } | string;
      choices?: Array<{
        message?: { content?: string; reasoning_content?: string };
        finish_reason?: string | null;
      }>;
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AiGatewayError({
        status: 502,
        code: "invalid_response",
        message: "Respons JSON dari AI Gateway tidak valid.",
        detail: raw.slice(0, 300),
      });
    }
    if (parsed.error) {
      const msg =
        typeof parsed.error === "string"
          ? parsed.error
          : parsed.error.message || JSON.stringify(parsed.error);
      throw new AiGatewayError({
        status: 502,
        code: "upstream_error",
        message: `Error dari upstream AI Gateway: ${msg}`,
        detail: msg,
      });
    }
    const choice = parsed.choices?.[0];
    yield {
      content: choice?.message?.content || "",
      reasoningContent: choice?.message?.reasoning_content,
      finishReason: choice?.finish_reason ?? "stop",
    };
    return;
  }

  if (!response.body) {
    throw new AiGatewayError({
      status: 502,
      code: "invalid_response",
      message: "Body streaming dari AI Gateway kosong.",
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const parseSseLine = (line: string): GatewayStreamDelta | "done" | null => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("data:")) return null;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr) return null;
    if (payloadStr === "[DONE]") return "done";

    let data: {
      error?: { message?: string } | string;
      choices?: Array<{
        delta?: { content?: string; reasoning_content?: string };
        message?: { content?: string; reasoning_content?: string };
        finish_reason?: string | null;
      }>;
    };

    try {
      data = JSON.parse(payloadStr);
    } catch {
      return null;
    }

    if (data.error) {
      const msg =
        typeof data.error === "string"
          ? data.error
          : data.error.message || JSON.stringify(data.error);
      throw new AiGatewayError({
        status: 502,
        code: "upstream_error",
        message: `Error dari upstream AI Gateway: ${msg}`,
        detail: msg,
      });
    }

    const choice = data.choices?.[0];
    const content =
      choice?.delta?.content ?? choice?.message?.content ?? undefined;
    const reasoningContent =
      choice?.delta?.reasoning_content ??
      choice?.message?.reasoning_content ??
      undefined;

    if (
      content === undefined &&
      reasoningContent === undefined &&
      choice?.finish_reason === undefined
    ) {
      return null;
    }

    return {
      content,
      reasoningContent,
      finishReason: choice?.finish_reason,
    };
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const parsed = parseSseLine(line);
        if (parsed === "done") return;
        if (parsed) yield parsed;
      }
    }

    if (buffer.trim()) {
      const trailing = parseSseLine(buffer);
      if (trailing && trailing !== "done") {
        yield trailing;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Sends a non-streaming OpenAI-compatible chat completion request. */
export async function createChatCompletion(
  params: GatewayChatParams,
): Promise<GatewayCompletionResult> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(params.baseUrl || envCfg.baseUrl);
  const endpointUrl = params.endpointUrl || urls.chatCompletionsUrl;
  const apiKey =
    params.apiKey !== undefined
      ? sanitizeEnvSecret(params.apiKey)
      : envCfg.apiKey;
  const model = params.model?.trim() || envCfg.defaultModel;

  const response = await fetchGatewayWithTimeout(
    endpointUrl,
    {
      method: "POST",
      headers: buildGatewayHeaders(apiKey, {
        hermesSessionId: params.hermesSessionId,
        useHermesMemory: params.useHermesMemory,
      }),
      signal: params.signal,
      body: JSON.stringify(buildOpenAiChatPayload(params, false, model)),
    },
    params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw mapGatewayHttpError(response.status, errText, endpointUrl);
  }

  const rawText = await response.text();
  let json: {
    id?: string;
    model?: string;
    error?: { message?: string } | string;
    choices?: Array<{
      message?: {
        content?: string;
        reasoning_content?: string;
        tool_calls?: unknown[];
      };
    }>;
    usage?: GatewayCompletionResult["usage"];
  };

  try {
    json = JSON.parse(rawText);
  } catch {
    throw new AiGatewayError({
      status: 502,
      code: "invalid_response",
      message: "Respons non-streaming dari AI Gateway bukan JSON valid.",
      detail: rawText.slice(0, 300),
      endpointUrl,
    });
  }

  if (json.error) {
    const msg =
      typeof json.error === "string"
        ? json.error
        : json.error.message || JSON.stringify(json.error);
    throw new AiGatewayError({
      status: 502,
      code: "upstream_error",
      message: `Error dari AI Gateway: ${msg}`,
      detail: msg,
      endpointUrl,
    });
  }

  const msg = json.choices?.[0]?.message;
  return {
    content: msg?.content ?? "",
    reasoningContent: msg?.reasoning_content,
    toolCalls: msg?.tool_calls,
    model: json.model || model,
    usage: json.usage,
    raw: json,
  };
}

/** Sends a streaming SSE OpenAI-compatible chat completion request. */
export async function streamChatCompletion(params: GatewayChatParams): Promise<{
  response: Response;
  endpointUrl: string;
  model: string;
  iterate: () => AsyncGenerator<GatewayStreamDelta>;
}> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(params.baseUrl || envCfg.baseUrl);
  const endpointUrl = params.endpointUrl || urls.chatCompletionsUrl;
  const apiKey =
    params.apiKey !== undefined
      ? sanitizeEnvSecret(params.apiKey)
      : envCfg.apiKey;
  const model = params.model?.trim() || envCfg.defaultModel;

  const response = await fetchGatewayWithTimeout(
    endpointUrl,
    {
      method: "POST",
      headers: buildGatewayHeaders(apiKey, {
        hermesSessionId: params.hermesSessionId,
        useHermesMemory: params.useHermesMemory,
      }),
      signal: params.signal,
      body: JSON.stringify(buildOpenAiChatPayload(params, true, model)),
    },
    params.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
  );

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw mapGatewayHttpError(response.status, errText, endpointUrl);
  }

  return {
    response,
    endpointUrl,
    model,
    iterate: () => iterateOpenAISseStream(response),
  };
}

/** Calls the native `er-ai-rest` REST endpoint (`POST /api/chat` or `POST /router/api/chat`). */
export async function callNativeGatewayChat(options: {
  prompt: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  stream?: boolean;
  hermesSessionId?: string;
  useHermesMemory?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<Response> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(options.baseUrl || envCfg.baseUrl);
  const apiKey = sanitizeEnvSecret(options.apiKey) || envCfg.apiKey;
  const model = options.model?.trim() || envCfg.defaultModel;

  const body: Record<string, unknown> = {
    prompt: options.prompt,
    model,
    stream: Boolean(options.stream),
  };
  if (options.hermesSessionId) {
    body.conversation_id = options.hermesSessionId;
    body.use_hermes_memory = options.useHermesMemory ?? true;
  }

  const response = await fetchGatewayWithTimeout(
    urls.nativeChatUrl,
    {
      method: "POST",
      headers: buildGatewayHeaders(apiKey, {
        hermesSessionId: options.hermesSessionId,
        useHermesMemory: options.useHermesMemory,
      }),
      signal: options.signal,
      body: JSON.stringify(body),
    },
    options.timeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS,
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw mapGatewayHttpError(response.status, errText, urls.nativeChatUrl);
  }

  return response;
}

/** Checks public `GET /health` endpoint on `er-ai-rest`. */
export async function checkGatewayHealth(
  baseUrl?: string,
  timeoutMs = 6_000,
): Promise<GatewayHealthResult> {
  const urls = resolveGatewayUrls(baseUrl);
  try {
    const res = await fetchGatewayWithTimeout(
      urls.healthUrl,
      { method: "GET" },
      timeoutMs,
    );
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return {
      ok: res.ok && data.status === "ok",
      status: res.status,
      service: typeof data.service === "string" ? data.service : undefined,
      data,
    };
  } catch (err) {
    const status = err instanceof AiGatewayError ? err.status : 502;
    return {
      ok: false,
      status,
      error: (err as Error).message,
    };
  }
}

/** Fetches `GET /router/status` using configured Bearer token. */
export async function getRouterStatus(
  baseUrl?: string,
  apiKey?: string,
  timeoutMs = 8_000,
): Promise<{
  ok: boolean;
  status: number;
  data?: Record<string, unknown>;
  error?: string;
}> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(baseUrl || envCfg.baseUrl);
  const effectiveKey = sanitizeEnvSecret(apiKey) || envCfg.apiKey;

  try {
    const res = await fetchGatewayWithTimeout(
      urls.routerStatusUrl,
      {
        method: "GET",
        headers: buildGatewayHeaders(effectiveKey),
      },
      timeoutMs,
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const mapped = mapGatewayHttpError(res.status, errText, urls.routerStatusUrl);
      return {
        ok: false,
        status: mapped.status,
        error: mapped.detail ? `${mapped.message} (${mapped.detail})` : mapped.message,
      };
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: true, status: res.status, data };
  } catch (err) {
    const status = err instanceof AiGatewayError ? err.status : 502;
    return {
      ok: false,
      status,
      error: (err as Error).message,
    };
  }
}

/** Triggers `POST /router/sync` to refresh live free-model catalog and clears local model cache. */
export async function syncGatewayRouter(
  baseUrl?: string,
  apiKey?: string,
  timeoutMs = 15_000,
): Promise<{
  ok: boolean;
  status: number;
  data?: Record<string, unknown>;
  error?: string;
}> {
  const envCfg = getGatewayEnvConfig();
  const urls = resolveGatewayUrls(baseUrl || envCfg.baseUrl);
  const effectiveKey = sanitizeEnvSecret(apiKey) || envCfg.apiKey;

  try {
    const res = await fetchGatewayWithTimeout(
      urls.routerSyncUrl,
      {
        method: "POST",
        headers: buildGatewayHeaders(effectiveKey),
      },
      timeoutMs,
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const mapped = mapGatewayHttpError(res.status, errText, urls.routerSyncUrl);
      return {
        ok: false,
        status: mapped.status,
        error: mapped.detail ? `${mapped.message} (${mapped.detail})` : mapped.message,
      };
    }
    clearGatewayModelsCache();
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: true, status: res.status, data };
  } catch (err) {
    const status = err instanceof AiGatewayError ? err.status : 502;
    return {
      ok: false,
      status,
      error: (err as Error).message,
    };
  }
}
