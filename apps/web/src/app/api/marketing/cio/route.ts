import { createHmac, timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { getEggheadDatabase } from "../../../../db/adapter";
import { inngest } from "../../../../inngest/client";
import { parseReport, reportAlert, reportsEnabled } from "../../../../marketing/report";
import { sealPreference } from "../../../../marketing/report-preferences";
import { saveReport } from "../../../../marketing/report-save";

const reply = (status: number) =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

const maxBytes = 256 * 1024;
class OversizedReport extends Error {}

async function verify(request: Request, signal: AbortSignal) {
  if (Number(request.headers.get("content-length")) > maxBytes) throw new OversizedReport();
  if (!request.body) return null;
  const raw = Buffer.alloc(maxBytes);
  let length = 0;
  await request.body.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        if (length + chunk.byteLength > maxBytes) throw new OversizedReport();
        raw.set(chunk, length);
        length += chunk.byteLength;
      },
    }),
    { signal },
  );
  const secret = process.env["CUSTOMERIO_WEBHOOK_SIGNING_KEY"];
  const timestamp = request.headers.get("x-cio-timestamp") ?? "";
  const signature = request.headers.get("x-cio-signature") ?? "";
  if (
    !secret ||
    secret.trim() !== secret ||
    !/^\d{1,12}$/.test(timestamp) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    new URL(request.url).search ||
    request.headers.has("authorization") ||
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return null;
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
  const outcome =
    report.kind === "preferences"
      ? "preferences"
      : await saveReport(getEggheadDatabase(), report, signal);
  if (outcome === "conflict" || outcome === "blocked") reportAlert(outcome, report);
  if (outcome === "preferences" || outcome === "recheck") {
    const result = await inngest.send({
      name: "egghead/marketing.preferences",
      id: report.key,
      data: {
        payload: sealPreference(report),
        reference: report.reference,
        delayed: outcome === "recheck",
      },
    });
    if (!result.ids.length) throw new Error("Preference check unavailable");
  }
  return reply(200);
}

export async function POST(request: Request) {
  if (!reportsEnabled()) return reply(404);
  // Leave room for the response inside the sender's four-second deadline.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3500);
  const pending = receive(request, controller.signal);
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(new Error("Timed out")), {
          once: true,
        }),
      ),
    ]);
  } catch (error) {
    if (error instanceof OversizedReport) return reply(413);
    if (controller.signal.aborted) after(pending.catch(() => undefined));
    console.error("marketing_report count=1 alert=marketing-report-retry");
    return reply(500);
  } finally {
    clearTimeout(timeout);
  }
}
