import { connection } from "next/server";
import { closeNow } from "../../../../db/close-connection";
import { createLocalMysqlConnection } from "../../../../db/local-docker";

/** For all of it. The connect alone may take 10 seconds, and a server that accepts
 * one can still stop talking at any point after that. */
const LIMIT_MS = 12_000;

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
  let tooLong: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    const error = Object.assign(new Error("No answer in time"), { code: "NO_ANSWER_IN_TIME" });
    tooLong = setTimeout(() => reject(error), LIMIT_MS);
  });
  let answered = false;
  const opening = createLocalMysqlConnection();
  const ask = async () => {
    const database = await opening;
    await database.query("SELECT 1");
    answered = true;
    await database.end().catch(() => undefined);
  };
  try {
    await Promise.race([ask(), limit]);
    return true;
  } catch (error) {
    // Not `end`: it would wait behind the question. A connection that opens late goes too.
    void opening.then(closeNow).catch(() => undefined);
    // Only the goodbye hangs.
    if (answered) return true;
    // The code only: a driver's message can carry the address or the user.
    const code = error instanceof Error && "code" in error ? error.code : null;
    console.error(
      JSON.stringify({ event: "health.db.failed", code: typeof code === "string" ? code : null }),
    );
    return false;
  } finally {
    clearTimeout(tooLong);
  }
}
