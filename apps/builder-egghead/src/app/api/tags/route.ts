import { NextResponse } from "next/server";
import { getUserAbilityForRequest } from "@/server/ability-for-request";
import { getTopics } from "@/lib/tags-query";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store",
};

export async function OPTIONS() {
  return NextResponse.json({}, { headers: corsHeaders });
}

export async function GET(request: Request) {
  if (request.headers.has("Authorization")) {
    const { user } = await getUserAbilityForRequest(request);
    if (!user)
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401, headers: corsHeaders },
      );
  }
  return NextResponse.json(await getTopics(), { headers: corsHeaders });
}
