import { NextResponse } from "next/server";
import { assertAdmin, isAdmin } from "@/lib/assert-admin";
import {
  getGatewayEnvConfig,
  getGatewayModels,
  syncGatewayRouter,
} from "@/lib/ai-gateway";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const sourceParam = searchParams.get("source");
    const source =
      sourceParam === "router" || sourceParam === "v1" ? sourceParam : "auto";
    const wantRefresh = searchParams.get("refresh") === "1";
    const admin = await isAdmin();

    const envCfg = getGatewayEnvConfig();
    const result = await getGatewayModels({
      source,
      forceRefresh: wantRefresh && admin,
    });

    return NextResponse.json({
      success: true,
      defaultModel: envCfg.defaultModel,
      source: result.source,
      fetchedAt: result.fetchedAt,
      count: result.models.length,
      models: result.models,
      ...(admin
        ? { endpointUrl: result.endpointUrl, warning: result.error }
        : {}),
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: (err as Error).message },
      { status: 500 },
    );
  }
}

export async function POST() {
  try {
    await assertAdmin();
  } catch {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 },
    );
  }

  try {
    const syncRes = await syncGatewayRouter();
    const modelsRes = await getGatewayModels({ forceRefresh: true });

    if (!syncRes.ok) {
      return NextResponse.json(
        {
          success: false,
          error: syncRes.error || "Gagal melakukan sinkronisasi router gateway.",
          status: syncRes.status,
          models: modelsRes.models,
          source: modelsRes.source,
        },
        { status: syncRes.status || 502 },
      );
    }

    return NextResponse.json({
      success: true,
      routerSync: syncRes.data,
      source: modelsRes.source,
      fetchedAt: modelsRes.fetchedAt,
      count: modelsRes.models.length,
      models: modelsRes.models,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: (err as Error).message },
      { status: 500 },
    );
  }
}
