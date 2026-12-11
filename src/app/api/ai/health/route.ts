import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/assert-admin";
import {
  checkGatewayHealth,
  getGatewayEnvConfig,
  getRouterStatus,
} from "@/lib/ai-gateway";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const admin = await isAdmin();
    const envCfg = getGatewayEnvConfig();
    const health = await checkGatewayHealth(envCfg.baseUrl);
    const routerStatus = admin
      ? await getRouterStatus(envCfg.baseUrl, envCfg.apiKey)
      : undefined;

    return NextResponse.json(
      {
        ok: health.ok,
        status: health.status,
        service: health.service ?? "er-ai-rest",
        defaultModel: envCfg.defaultModel,
        health: health.data ?? null,
        ...(admin ? { routerStatus } : {}),
        ...(health.error ? { error: health.error } : {}),
      },
      { status: health.ok ? 200 : health.status || 502 },
    );
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: (err as Error).message },
      { status: 500 },
    );
  }
}
