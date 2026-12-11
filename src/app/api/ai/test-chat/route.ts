import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { aiProviders } from "@/lib/schema";
import { eq } from "drizzle-orm";
import { assertAdmin } from "@/lib/assert-admin";
import { resolveProviderEndpoint } from "@/lib/ai-config";
import {
  AiGatewayError,
  createChatCompletion,
  streamChatCompletion,
} from "@/lib/ai-gateway";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    await assertAdmin();

    const body = await req.json();
    const {
      providerId,
      modelId,
      message = "Halo! Perkenalkan dirimu secara singkat dan sebutkan model apa yang sedang kamu jalankan.",
      temperature = 0.7,
      maxTokens = 1024,
      enableThinking = false,
      reasoningEffort = "medium",
      stream: wantStream = true,
      hermesSessionId,
      useHermesMemory,
    } = body;

    if (!providerId || !modelId) {
      return NextResponse.json(
        { error: "providerId dan modelId wajib diisi." },
        { status: 400 },
      );
    }

    const [provider] = await db
      .select()
      .from(aiProviders)
      .where(eq(aiProviders.id, providerId))
      .limit(1);

    if (!provider) {
      return NextResponse.json(
        { error: `Provider '${providerId}' tidak ditemukan.` },
        { status: 404 },
      );
    }

    const { endpointUrl, apiKey } = resolveProviderEndpoint(provider, modelId);
    const startTime = Date.now();

    const gatewayParams = {
      endpointUrl,
      apiKey,
      model: modelId,
      messages: [{ role: "user" as const, content: String(message) }],
      temperature: Number(temperature) || 0.7,
      maxTokens: Number(maxTokens) || 1024,
      enableThinking: Boolean(enableThinking),
      reasoningEffort: reasoningEffort || "medium",
      hermesSessionId:
        typeof hermesSessionId === "string" && hermesSessionId.trim()
          ? hermesSessionId.trim()
          : undefined,
      useHermesMemory:
        typeof useHermesMemory === "boolean" ? useHermesMemory : undefined,
      signal: req.signal,
    };

    if (wantStream === false) {
      const result = await createChatCompletion(gatewayParams);
      return NextResponse.json(
        {
          success: true,
          content: result.content,
          reasoningContent: result.reasoningContent,
          model: result.model,
          usage: result.usage,
          latencyMs: Date.now() - startTime,
        },
        {
          status: 200,
          headers: { "X-Response-Time-Ms": `${Date.now() - startTime}` },
        },
      );
    }

    const { response: upstreamRes, iterate } =
      await streamChatCompletion(gatewayParams);

    const encoder = new TextEncoder();
    const iterator = iterate();

    const stream = new ReadableStream({
      async start(controller) {
        try {
          for await (const delta of iterator) {
            const textDelta = delta.content || delta.reasoningContent;
            if (textDelta) {
              controller.enqueue(encoder.encode(textDelta));
            }
          }
        } catch (err) {
          if ((err as Error).name !== "AbortError") {
            controller.enqueue(
              encoder.encode(`\n[Stream terputus: ${(err as Error).message}]`),
            );
          }
        } finally {
          controller.close();
        }
      },
      async cancel() {
        await iterator.return?.(undefined).catch(() => {});
        await upstreamRes.body?.cancel().catch(() => {});
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Response-Time-Ms": `${Date.now() - startTime}`,
      },
    });
  } catch (err) {
    if (err instanceof AiGatewayError) {
      return NextResponse.json(
        {
          success: false,
          error: err.message,
          code: err.code,
          status: err.status,
          detail: err.detail || "",
          endpointUrl: err.endpointUrl,
        },
        { status: err.status || 502 },
      );
    }
    return NextResponse.json(
      { success: false, error: (err as Error).message },
      { status: 500 },
    );
  }
}
