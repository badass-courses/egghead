import { createHmac, timingSafeEqual } from "node:crypto";
import { getEggheadDatabase } from "../../../../db/adapter";
import { inngest } from "../../../../inngest/client";
import { parseReport, reportAlert, reportsEnabled } from "../../../../marketing/report";
import { sealPreference } from "../../../../marketing/report-preferences";
import { saveReport } from "../../../../marketing/report-save";

const reply = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

async function verify(request: Request, signal: AbortSignal) {
  const secret = process.env["CUSTOMERIO_WEBHOOK_SIGNING_KEY"];
  const timestamp = request.headers.get("x-cio-timestamp") ?? "";
  const signature = request.headers.get("x-cio-signature") ?? "";
  if (
    !secret ||
    secret.trim() !== secret ||
    !/^\d{1,12}$/.test(timestamp) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !request.body ||
    new URL(request.url).search ||
    request.headers.has("authorization") ||
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return null;
  const raw = Buffer.alloc(256 * 1024);
  let length = 0;
  await request.body.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        raw.set(chunk, length);
        length += chunk.byteLength;
      },
    }),
    { signal },
  );
  const body = raw.subarray(0, length);
  const digest = createHmac("sha256", secret)
    .update("v0:" + timestamp + ":")
    .update(body)
    .digest();
  return timingSafeEqual(digest, Buffer.from(signature, "hex")) ? body : null;
}

async function receive(request: Request, signal: AbortSignal) {
  const body = await verify(request, signal);
  if (!body) {
    const deadline = new Date(Date.now() + 7 * 86400000).toISOString();
    console.error("marketing_report count=1 alert=marketing-report-signature deadline=" + deadline);
    return reply(401);
  }
  const report = parseReport(body);
  if (report.kind === "other" || !(report.contact || report.profile || report.addresses.length)) {
    reportAlert(report.kind === "other" ? "unknown" : "identity", report);
    return reply(200);
  }
  signal.throwIfAborted();
  if (report.kind === "preferences") {
    const result = await inngest.send({
      name: "egghead/marketing.preferences",
      id: report.key,
      data: { payload: sealPreference(report) },
    });
    if (!result.ids.length) throw new Error("Preference check unavailable");
  } else {
    const outcome = await saveReport(getEggheadDatabase(), report, signal);
    if (outcome === "conflict") reportAlert("conflict", report);
  }
  return reply(200);
}

export async function POST(request: Request) {
  if (!reportsEnabled()) return reply(404);
  // Leave room for the response inside the sender's four-second deadline.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  try {
    return await Promise.race([
      receive(request, controller.signal),
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(new Error("Timed out")), {
          once: true,
        }),
      ),
    ]);
  } catch {
    console.error("marketing_report count=1 alert=marketing-report-retry");
    return reply(500);
  } finally {
    clearTimeout(timeout);
  }
}
