import { connection } from "next/server";
import { createLocalMysqlConnection } from "../../../../db/local-docker";

/** Whether the database answers, and nothing else: anyone can ask. */
export async function GET() {
  await connection();
  const ok = await databaseAnswers();
  return Response.json(
    { ok },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}

async function databaseAnswers() {
  let database: Awaited<ReturnType<typeof createLocalMysqlConnection>> | null = null;
  try {
    database = await createLocalMysqlConnection();
    await database.query("SELECT 1");
    return true;
  } catch (error) {
    // The code only: a driver's message can carry the address or the user.
    const code = error instanceof Error && "code" in error ? error.code : null;
    console.error(
      JSON.stringify({ event: "health.db.failed", code: typeof code === "string" ? code : null }),
    );
    return false;
  } finally {
    await database?.end().catch(() => undefined);
  }
}
