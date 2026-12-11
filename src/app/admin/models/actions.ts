"use server";

import { db } from "@/lib/db";
import { aiModels, aiProviders, aiSettings } from "@/lib/schema";
import { assertAdmin } from "@/lib/assert-admin";
import {
  aiModelSchema,
  aiSettingSchema,
  type AiModelInput,
  type AiModelRow,
  type AiProviderInput,
  type AiProviderRow,
  type AiSettingInput,
  type AiSettingRow,
} from "@/lib/ai-schema";
import {
  buildGatewayHeaders,
  checkGatewayHealth,
  fetchGatewayWithTimeout,
  getFallbackGatewayModels,
  getGatewayEnvConfig,
  getGatewayModels,
  getRouterStatus,
  resolveCloudflareCredentials,
  resolveErAiRestCredentials,
  resolveGatewayUrls,
  sanitizeEnvSecret,
  syncGatewayRouter,
} from "@/lib/ai-gateway";
import { asc, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";

export interface AiDashboardData {
  providers: AiProviderRow[];
  models: AiModelRow[];
  settings: Record<string, AiSettingRow>;
}

export interface RemoteModelItem {
  modelId: string;
  name: string;
  family?: string;
  description?: string;
  isThinkingSupported?: boolean;
  reasoningEffort?: "low" | "medium" | "high";
}

export interface GatewayDiagnostics {
  baseUrl: string;
  defaultModel: string;
  hasApiKey: boolean;
  health: Awaited<ReturnType<typeof checkGatewayHealth>>;
  routerStatus: Awaited<ReturnType<typeof getRouterStatus>>;
  liveModelsSource: "live" | "cache" | "fallback";
  liveModelsCount: number;
  liveModelsError?: string;
}

const FALLBACK_CLOUDFLARE_MODELS: RemoteModelItem[] = [
  {
    modelId: "@cf/zai-org/glm-4.7-flash",
    name: "GLM-4.7 Flash",
    family: "zai-org",
    description: "Model multibahasa dan coding berkecepatan tinggi.",
    isThinkingSupported: false,
    reasoningEffort: "medium",
  },
  {
    modelId: "@cf/qwen/qwen3-30b-a3b-fp8",
    name: "Qwen3 30B (A3B FP8)",
    family: "qwen",
    description:
      "MoE 30B, hanya 3B aktif/token. Mendukung reasoning dan function calling.",
    isThinkingSupported: true,
    reasoningEffort: "medium",
  },
  {
    modelId: "@cf/openai/gpt-oss-20b",
    name: "GPT-OSS 20B",
    family: "openai",
    description: "Model open-weights OpenAI untuk penalaran umum dan agen.",
    isThinkingSupported: false,
    reasoningEffort: "medium",
  },
  {
    modelId: "@cf/google/gemma-4-26b-a4b-it",
    name: "Gemma 4 26B IT",
    family: "google",
    description: "Model instruksi multimodal efisien dari Google.",
    isThinkingSupported: false,
    reasoningEffort: "medium",
  },
];

export async function getAiDashboardData(): Promise<AiDashboardData> {
  await assertAdmin();

  // Pastikan data awal provider terisi jika tabel masih kosong
  const existingProviders = await db.select().from(aiProviders);
  if (existingProviders.length === 0) {
    await seedDefaultProviders();
  }

  const providers = (await db
    .select()
    .from(aiProviders)
    .orderBy(asc(aiProviders.name))) as AiProviderRow[];

  const models = (await db
    .select()
    .from(aiModels)
    .orderBy(asc(aiModels.providerId), asc(aiModels.name))) as AiModelRow[];

  const settingsRows = (await db
    .select()
    .from(aiSettings)) as AiSettingRow[];

  const settings: Record<string, AiSettingRow> = {};
  for (const row of settingsRows) {
    settings[row.task] = row;
  }

  return { providers, models, settings };
}

async function seedDefaultProviders() {
  const envCfg = getGatewayEnvConfig();
  const cfCreds = resolveCloudflareCredentials();

  await db
    .insert(aiProviders)
    .values([
      {
        id: "cloudflare",
        name: "Cloudflare AI Gateway",
        baseUrl: cfCreds.endpointUrl.replace(/\/chat\/completions$/, ""),
        apiKey: null,
        description:
          "Cloudflare AI Gateway dengan model GLM-4.7 Flash, Qwen 30B, GPT-OSS 20B, dan Gemma 26B.",
        enabled: true,
      },
      {
        id: "er-ai-rest",
        name: "AI Gateway Pribadi (er-ai-rest)",
        baseUrl: envCfg.baseUrl,
        apiKey: null,
        description:
          "Gateway AI pribadi (er-ai-rest) dengan endpoint OpenAI-compatible, auto-fallback gratis (free-combo), serta model router/cloud.",
        enabled: true,
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(aiSettings)
    .values([
      {
        task: "chat",
        providerId: "er-ai-rest",
        modelId: envCfg.defaultModel,
        enableThinking: false,
        reasoningEffort: "medium",
        temperature: "0.7",
        maxTokens: 1024,
      },
      {
        task: "blog",
        providerId: "er-ai-rest",
        modelId: envCfg.defaultModel,
        enableThinking: false,
        reasoningEffort: "medium",
        temperature: "0.95",
        maxTokens: 8192,
      },
    ])
    .onConflictDoNothing();
}

async function upsertAiModel(providerId: string, item: RemoteModelItem) {
  await db
    .insert(aiModels)
    .values({
      providerId,
      modelId: item.modelId,
      name: item.name,
      family: item.family || null,
      description: item.description || null,
      isThinkingSupported: Boolean(item.isThinkingSupported),
      reasoningEffort: item.reasoningEffort || "medium",
      enabled: true,
    })
    .onConflictDoUpdate({
      target: [aiModels.providerId, aiModels.modelId],
      set: {
        name: item.name,
        family: item.family || null,
        description: item.description || null,
        isThinkingSupported: Boolean(item.isThinkingSupported),
        updatedAt: new Date(),
      },
    });
}

async function fetchModelsForProvider(
  provider: typeof aiProviders.$inferSelect,
  forceRefresh = false,
): Promise<RemoteModelItem[]> {
  const remoteModels: RemoteModelItem[] = [];
  const pushUnique = (item: RemoteModelItem) => {
    if (!remoteModels.some((m) => m.modelId === item.modelId)) {
      remoteModels.push(item);
    }
  };

  if (provider.id === "cloudflare") {
    const cf = resolveCloudflareCredentials({
      providerBaseUrl: provider.baseUrl,
      providerApiKey: provider.apiKey,
    });

    try {
      const res = await fetchGatewayWithTimeout(
        cf.modelsUrl,
        {
          method: "GET",
          headers: buildGatewayHeaders(cf.apiKey),
        },
        8_000,
      );
      if (res.ok) {
        const json = (await res.json()) as {
          data?: Array<{ id: string; name?: string; description?: string }>;
        };
        for (const m of json.data || []) {
          const parts = m.id.split("/");
          const shortName = m.name || parts[parts.length - 1] || m.id;
          const family = parts.length > 2 ? parts[1] : "cloudflare";
          pushUnique({
            modelId: m.id,
            name: shortName,
            family,
            description:
              m.description || `Model ${shortName} dari Cloudflare AI Gateway`,
            isThinkingSupported:
              m.id.includes("qwen") || m.id.includes("thinking"),
            reasoningEffort: "medium",
          });
        }
      }
    } catch (e) {
      console.warn("[Cloudflare models fetch error]:", (e as Error).message);
    }

    for (const fb of FALLBACK_CLOUDFLARE_MODELS) {
      pushUnique(fb);
    }
    return remoteModels;
  }

  if (provider.id === "er-ai-rest") {
    const er = resolveErAiRestCredentials({
      providerBaseUrl: provider.baseUrl,
      providerApiKey: provider.apiKey,
    });

    const liveResult = await getGatewayModels({
      baseUrl: er.urls.apiBase,
      apiKey: er.apiKey,
      forceRefresh,
    });

    for (const m of liveResult.models) {
      pushUnique({
        modelId: m.id,
        name: m.name,
        family: m.family,
        description: m.description,
        isThinkingSupported: m.isThinkingSupported,
        reasoningEffort: m.id.includes("high")
          ? "high"
          : m.id.includes("low")
            ? "low"
            : "medium",
      });
    }

    // Jika LLAMA_API_KEY terpisah diset, cek model lokal llama.cpp juga
    const llamaApiKey = sanitizeEnvSecret(process.env.LLAMA_API_KEY);
    if (llamaApiKey && llamaApiKey !== er.apiKey && !er.urls.isRouterOnly) {
      try {
        const llamaRes = await fetchGatewayWithTimeout(
          `${er.urls.origin}/llama/v1/models`,
          {
            method: "GET",
            headers: buildGatewayHeaders(llamaApiKey),
          },
          5_000,
        );
        if (llamaRes.ok) {
          const llamaData = (await llamaRes.json()) as {
            data?: Array<{ id: string; name?: string; description?: string }>;
          };
          for (const m of llamaData.data || []) {
            pushUnique({
              modelId: m.id,
              name: m.name || m.id,
              family: "llama.cpp",
              description: m.description || `Model GGUF Lokal: ${m.name || m.id}`,
              isThinkingSupported: false,
              reasoningEffort: "medium",
            });
          }
        }
      } catch {
        // Optional local llama.cpp endpoint
      }
    }

    // Selalu sertakan fallback free-combo & vps-home-hermes-combo
    for (const fb of getFallbackGatewayModels()) {
      pushUnique({
        modelId: fb.id,
        name: fb.name,
        family: fb.family,
        description: fb.description,
        isThinkingSupported: fb.isThinkingSupported,
        reasoningEffort: "medium",
      });
    }

    return remoteModels;
  }

  // Generic OpenAI-compatible provider
  const urls = resolveGatewayUrls(provider.baseUrl);
  try {
    const res = await fetchGatewayWithTimeout(
      urls.modelsUrl,
      {
        method: "GET",
        headers: buildGatewayHeaders(provider.apiKey || undefined),
      },
      8_000,
    );
    if (res.ok) {
      const json = (await res.json()) as {
        data?: Array<{ id: string; name?: string; description?: string }>;
      };
      for (const m of json.data || []) {
        pushUnique({
          modelId: m.id,
          name: m.name || m.id,
          description: m.description,
          isThinkingSupported: false,
          reasoningEffort: "medium",
        });
      }
    }
  } catch (e) {
    console.warn("[Generic provider models fetch error]:", (e as Error).message);
  }

  return remoteModels;
}

/**
 * Sinkronkan seluruh model dari endpoint live provider (/models).
 */
export async function syncProviderModelsAction(
  providerId: string,
): Promise<{ success: boolean; count?: number; error?: string }> {
  try {
    await assertAdmin();

    const [provider] = await db
      .select()
      .from(aiProviders)
      .where(eq(aiProviders.id, providerId))
      .limit(1);

    if (!provider) {
      return { success: false, error: "Provider tidak ditemukan." };
    }

    const items = await fetchModelsForProvider(provider, true);
    for (const item of items) {
      await upsertAiModel(provider.id, item);
    }

    revalidatePath("/admin/models");
    return { success: true, count: items.length };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal menyinkronkan model.",
    };
  }
}

/**
 * Mengambil daftar model langsung dari API Gateway provider (live check),
 * untuk ditampilkan saat menambah model baru di admin panel.
 */
export async function getProviderRemoteModelsAction(
  providerId: string,
): Promise<{ success: boolean; data?: RemoteModelItem[]; error?: string }> {
  try {
    await assertAdmin();

    const [provider] = await db
      .select()
      .from(aiProviders)
      .where(eq(aiProviders.id, providerId))
      .limit(1);

    if (!provider) {
      return { success: false, error: "Provider tidak ditemukan." };
    }

    const remoteModels = await fetchModelsForProvider(provider, false);
    return { success: true, data: remoteModels };
  } catch (err) {
    return {
      success: false,
      error:
        (err as Error).message ||
        "Gagal mengambil daftar model dari provider.",
    };
  }
}

/** Memeriksa status kesehatan gateway `er-ai-rest` (/health & /router/status). */
export async function getGatewayDiagnosticsAction(): Promise<{
  success: boolean;
  data?: GatewayDiagnostics;
  error?: string;
}> {
  try {
    await assertAdmin();
    const envCfg = getGatewayEnvConfig();
    const erCreds = resolveErAiRestCredentials({});

    const [health, routerStatus, modelsRes] = await Promise.all([
      checkGatewayHealth(erCreds.urls.apiBase),
      getRouterStatus(erCreds.urls.apiBase, erCreds.apiKey),
      getGatewayModels({ baseUrl: erCreds.urls.apiBase, apiKey: erCreds.apiKey }),
    ]);

    return {
      success: true,
      data: {
        baseUrl: erCreds.urls.apiBase,
        defaultModel: envCfg.defaultModel,
        hasApiKey: Boolean(erCreds.apiKey),
        health,
        routerStatus,
        liveModelsSource: modelsRes.source,
        liveModelsCount: modelsRes.models.length,
        liveModelsError: modelsRes.error,
      },
    };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal memeriksa status gateway.",
    };
  }
}

/** Memicu `POST /router/sync` pada gateway `er-ai-rest` lalu menyinkronkan katalog DB. */
export async function syncGatewayRouterAction(): Promise<{
  success: boolean;
  count?: number;
  error?: string;
}> {
  try {
    await assertAdmin();
    const erCreds = resolveErAiRestCredentials({});
    const syncRes = await syncGatewayRouter(erCreds.urls.apiBase, erCreds.apiKey);

    if (!syncRes.ok) {
      return {
        success: false,
        error: syncRes.error || "Gagal menyinkronkan router gateway.",
      };
    }

    const [erProvider] = await db
      .select()
      .from(aiProviders)
      .where(eq(aiProviders.id, "er-ai-rest"))
      .limit(1);

    let count = 0;
    if (erProvider) {
      const dbSync = await syncProviderModelsAction("er-ai-rest");
      count = dbSync.count ?? 0;
    }

    revalidatePath("/admin/models");
    return { success: true, count };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal menyinkronkan router gateway.",
    };
  }
}

/**
 * Buat model baru secara manual (Create Model).
 */
export async function createModelAction(
  data: AiModelInput,
): Promise<{ success: boolean; error?: string }> {
  try {
    await assertAdmin();

    const parsed = aiModelSchema.safeParse(data);
    if (!parsed.success) {
      return {
        success: false,
        error: parsed.error.issues[0]?.message || "Data model tidak valid.",
      };
    }

    await db.insert(aiModels).values({
      providerId: parsed.data.providerId,
      modelId: parsed.data.modelId,
      name: parsed.data.name,
      family: parsed.data.family || null,
      description: parsed.data.description || null,
      isThinkingSupported: parsed.data.isThinkingSupported,
      reasoningEffort: parsed.data.reasoningEffort,
      enabled: parsed.data.enabled,
    });

    revalidatePath("/admin/models");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal membuat model baru.",
    };
  }
}

/**
 * Perbarui model yang sudah ada (Update Model).
 */
export async function updateModelAction(
  id: number,
  data: Partial<AiModelInput>,
): Promise<{ success: boolean; error?: string }> {
  try {
    await assertAdmin();

    await db
      .update(aiModels)
      .set({
        name: data.name,
        modelId: data.modelId,
        providerId: data.providerId,
        family: data.family,
        description: data.description,
        isThinkingSupported: data.isThinkingSupported,
        reasoningEffort: data.reasoningEffort,
        enabled: data.enabled,
        updatedAt: new Date(),
      })
      .where(eq(aiModels.id, id));

    revalidatePath("/admin/models");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal memperbarui model.",
    };
  }
}

/**
 * Hapus model (Delete Model).
 */
export async function deleteModelAction(
  id: number,
): Promise<{ success: boolean; error?: string }> {
  try {
    await assertAdmin();

    await db.delete(aiModels).where(eq(aiModels.id, id));

    revalidatePath("/admin/models");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal menghapus model.",
    };
  }
}

/**
 * Simpan penugasan model untuk tugas Chatbot atau Blog Autopilot.
 */
export async function saveTaskAssignmentAction(
  data: AiSettingInput,
): Promise<{ success: boolean; error?: string }> {
  try {
    await assertAdmin();

    const parsed = aiSettingSchema.safeParse(data);
    if (!parsed.success) {
      return {
        success: false,
        error:
          parsed.error.issues[0]?.message ||
          "Data pengaturan tugas tidak valid.",
      };
    }

    await db
      .insert(aiSettings)
      .values({
        task: parsed.data.task,
        providerId: parsed.data.providerId,
        modelId: parsed.data.modelId,
        enableThinking: parsed.data.enableThinking,
        reasoningEffort: parsed.data.reasoningEffort,
        temperature: parsed.data.temperature,
        maxTokens: parsed.data.maxTokens,
        systemPrompt: parsed.data.systemPrompt || null,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [aiSettings.task],
        set: {
          providerId: parsed.data.providerId,
          modelId: parsed.data.modelId,
          enableThinking: parsed.data.enableThinking,
          reasoningEffort: parsed.data.reasoningEffort,
          temperature: parsed.data.temperature,
          maxTokens: parsed.data.maxTokens,
          systemPrompt: parsed.data.systemPrompt || null,
          updatedAt: new Date(),
        },
      });

    revalidatePath("/admin/models");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal menyimpan penugasan AI.",
    };
  }
}

/**
 * Perbarui konfigurasi provider.
 */
export async function updateProviderAction(
  id: string,
  data: Partial<AiProviderInput>,
): Promise<{ success: boolean; error?: string }> {
  try {
    await assertAdmin();

    await db
      .update(aiProviders)
      .set({
        name: data.name,
        baseUrl: data.baseUrl,
        apiKey: data.apiKey,
        description: data.description,
        enabled: data.enabled,
        updatedAt: new Date(),
      })
      .where(eq(aiProviders.id, id));

    revalidatePath("/admin/models");
    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: (err as Error).message || "Gagal memperbarui provider.",
    };
  }
}
