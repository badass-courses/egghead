import { connection } from "next/server";
import { grantWriterReadiness } from "../../../../subscriptions/grants/readiness";
import { grantDependencies } from "../../../../subscriptions/grants/configuration";

export async function GET() {
  await connection();
  const readiness = grantWriterReadiness();
  if (!readiness.enabled) return Response.json({ ...readiness, parkedUnresolved: null });
  if (!readiness.ready)
    return Response.json({ ...readiness, parkedUnresolved: null }, { status: 503 });
  try {
    const parkedUnresolved = await grantDependencies().store.unresolvedParkedCount();
    return Response.json({ ...readiness, parkedUnresolved });
  } catch {
    return Response.json(
      { enabled: true, ready: false, reason: "grant_store_unavailable", parkedUnresolved: null },
      { status: 503 },
    );
  }
}
