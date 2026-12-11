import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiGatewayError,
  clearGatewayModelsCache,
  createChatCompletion,
  getGatewayEnvConfig,
  getGatewayModels,
  resolveGatewayUrls,
  sanitizeEnvSecret,
  streamChatCompletion,
} from "@/lib/ai-gateway";

describe("ai-gateway", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    clearGatewayModelsCache();
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    delete process.env.AI_GATEWAY_BASE_URL;
    delete process.env.AI_GATEWAY_API_KEY;
    delete process.env.AI_DEFAULT_MODEL;
    delete process.env.ROUTER_API_KEY;
    delete process.env.LLM_BASE_URL;
    delete process.env.LLM_API_KEY;
    delete process.env.AGY_API_KEY;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("ignores placeholder secrets and resolves default env config", () => {
    expect(sanitizeEnvSecret("<isi_API_KEY_atau_ROUTER_API_KEY_saya>")).toBe("");
    expect(sanitizeEnvSecret("  sk-valid-key  ")).toBe("sk-valid-key");

    const cfg = getGatewayEnvConfig();
    expect(cfg.baseUrl).toBe("https://er-ai-api.mooo.com/v1");
    expect(cfg.defaultModel).toBe("free-combo");
    expect(cfg.apiKey).toBe("");
  });

  it("normalizes /v1, /router/v1, bare origin, and /chat/completions URLs", () => {
    const v1 = resolveGatewayUrls("https://er-ai-api.mooo.com/v1");
    expect(v1.chatCompletionsUrl).toBe("https://er-ai-api.mooo.com/v1/chat/completions");
    expect(v1.modelsUrl).toBe("https://er-ai-api.mooo.com/v1/models");
    expect(v1.healthUrl).toBe("https://er-ai-api.mooo.com/health");
    expect(v1.routerStatusUrl).toBe("https://er-ai-api.mooo.com/router/status");
    expect(v1.routerSyncUrl).toBe("https://er-ai-api.mooo.com/router/sync");
    expect(v1.isRouterOnly).toBe(false);

    const router = resolveGatewayUrls("https://er-ai-api.mooo.com/router/v1");
    expect(router.chatCompletionsUrl).toBe("https://er-ai-api.mooo.com/router/v1/chat/completions");
    expect(router.modelsUrl).toBe("https://er-ai-api.mooo.com/router/v1/models");
    expect(router.nativeChatUrl).toBe("https://er-ai-api.mooo.com/router/api/chat");
    expect(router.isRouterOnly).toBe(true);

    const root = resolveGatewayUrls("https://er-ai-api.mooo.com");
    expect(root.chatCompletionsUrl).toBe("https://er-ai-api.mooo.com/v1/chat/completions");
  });

  it("fetches dynamic models with caching and falls back to free-combo on error", async () => {
    process.env.AI_GATEWAY_BASE_URL = "https://er-ai-api.mooo.com/router/v1";
    process.env.AI_GATEWAY_API_KEY = "test-router-key";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          data: [
            { id: "openrouter/llama-3.3-70b", name: "Llama 3.3 70B" },
            { id: "free-combo", name: "Free Combo" },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const live = await getGatewayModels();
    expect(live.source).toBe("live");
    expect(live.models[0]?.id).toBe("free-combo");
    expect(live.models).toHaveLength(2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Second call uses in-memory cache
    const cached = await getGatewayModels();
    expect(cached.source).toBe("cache");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Force refresh when gateway returns 502 falls back to free-combo
    fetchSpy.mockResolvedValueOnce(new Response("Bad Gateway", { status: 502 }));
    const fallback = await getGatewayModels({ forceRefresh: true });
    expect(fallback.source).toBe("fallback");
    expect(fallback.models[0]?.id).toBe("free-combo");
    expect(fallback.error).toContain("502");
  });

  it("supports non-streaming completion with tools and Hermes memory headers", async () => {
    process.env.AI_GATEWAY_BASE_URL = "https://er-ai-api.mooo.com/v1";
    process.env.AI_GATEWAY_API_KEY = "test-gw-key";

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          model: "free-combo",
          choices: [{ message: { role: "assistant", content: "Halo dari free-combo" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const res = await createChatCompletion({
      messages: [{ role: "user", content: "Halo" }],
      hermesSessionId: "sess-123",
      useHermesMemory: true,
      tools: [{ type: "function", function: { name: "ping" } }],
    });

    expect(res.content).toBe("Halo dari free-combo");
    expect(res.model).toBe("free-combo");

    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe("https://er-ai-api.mooo.com/v1/chat/completions");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer test-gw-key");
    expect(headers["X-Hermes-Session-Id"]).toBe("sess-123");
    expect(headers["X-Hermes-Memory"]).toBe("true");
    const sentBody = JSON.parse(String(init?.body));
    expect(sentBody.model).toBe("free-combo");
    expect(sentBody.stream).toBe(false);
    expect(sentBody.conversation_id).toBe("sess-123");
    expect(sentBody.use_hermes_memory).toBe(true);
    expect(sentBody.tools).toHaveLength(1);
  });

  it("maps 401, 403, 502, and timeout into clear AiGatewayError instances", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
        status: 401,
      }),
    );
    await expect(
      createChatCompletion({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({
      name: "AiGatewayError",
      status: 401,
      code: "unauthorized",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Forbidden" } }), {
        status: 403,
      }),
    );
    await expect(
      createChatCompletion({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({
      name: "AiGatewayError",
      status: 403,
      code: "forbidden",
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Bad Gateway", { status: 502 }),
    );
    await expect(
      createChatCompletion({ messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({
      name: "AiGatewayError",
      status: 502,
      code: "bad_gateway",
    });

    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    );

    try {
      await createChatCompletion({
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 15,
      });
      expect.unreachable("Should have thrown timeout error");
    } catch (err) {
      expect(err).toBeInstanceOf(AiGatewayError);
      expect((err as AiGatewayError).status).toBe(504);
      expect((err as AiGatewayError).code).toBe("timeout");
    }
  });

  it("parses chunked SSE streams cleanly across TCP splits", async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Bagian 1 "}}]}\n'));
        controller.enqueue(encoder.encode('\ndata: {"choices":[{"delta":{"content":"Bagian 2"}}]}\n\n'));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const { iterate } = await streamChatCompletion({
      messages: [{ role: "user", content: "Test stream" }],
    });

    let full = "";
    for await (const delta of iterate()) {
      full += delta.content ?? "";
    }
    expect(full).toBe("Bagian 1 Bagian 2");
  });
});
