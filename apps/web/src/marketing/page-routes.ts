import { watchSessionRead } from "../coursebuilder/session-read";
import { after } from "next/server";
import { getMarketingListDatabase } from "./list-database";
import { getEggheadRuntime } from "../runtime";
import { EGGHEAD_ORIGIN } from "../routing/rails-host";
import { confirm, offerConfirmation, unsubscribe } from "./page-choices";
import { mailPagesEnabled, mailRestartEnabled } from "./page-enabled";
import { mailPage, privateHeaders } from "./page-html";

const closed = () => new Response(null, { status: 404, headers: privateHeaders });
const topics = new Set([
  "onboarding",
  "course_completions",
  "5day_cursor_workshop",
  "online_presence",
  "portfolio_foundations",
]);

function contactFrom(params: URLSearchParams) {
  // The template calls the Rails contact cio_id. Never use a tracking cookie.
  const ids = params.getAll("cio_id");
  const id = ids[0] ?? "";
  if (ids.length === 1 && /^co_(?:[0-9a-z]{13}|[0-9a-f]{20})$/.test(id)) return id;
  if (ids.length) console.error(`marketing_link_invalid count=1 length=${id.length}`);
  return null;
}

async function member() {
  const { getCurrentUser } = await import("../coursebuilder/current-user");
  const session = await watchSessionRead(getCurrentUser);
  if (session.failed && !session.value) throw new Error("Session unavailable");
  return session.value?.id ?? null;
}

export function unsubscribePage(request: Request) {
  const query = new URL(request.url).searchParams;
  if (!mailPagesEnabled()) return closed();
  const contact = contactFrom(query);
  if (!contact) return mailPage({ view: "missing" });
  const ask = query.getAll("from").some((list) => topics.has(list.toLowerCase()));
  if (ask) return mailPage({ view: "topic", contact });
  return mailPage({ view: query.get("ask") === "1" ? "manual" : "auto", contact });
}

export async function confirmationPage(request: Request) {
  // Only the current account can authorize its choices. Ignore unsigned link ids.
  const url = new URL(request.url);
  if (!mailPagesEnabled() || url.pathname !== "/confirmed") return closed();
  if (!mailRestartEnabled()) return mailPage({ view: "closed" });
  try {
    const userId = await member();
    return mailPage(
      userId ? await offerConfirmation(getMarketingListDatabase(), userId) : { view: "support" },
    );
  } catch {
    console.error("marketing_confirmation_unavailable count=1");
    return mailPage({ view: "support" }, 500);
  }
}

async function fields(request: Request) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
    return null;
  if (!request.body) return null;
  const buffer = new Uint8Array(2048);
  let size = 0;
  await request.body.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        buffer.set(chunk, size);
        size += chunk.byteLength;
      },
    }),
    { signal: AbortSignal.timeout(5000) },
  );
  return new URLSearchParams(new TextDecoder().decode(buffer.subarray(0, size)));
}

export async function mailPost(request: Request, operation: "confirm" | "unsubscribe") {
  if (!mailPagesEnabled()) return closed();
  // Check before reading anything. A receipt from before the switch went off is refused too.
  if (operation === "confirm" && !mailRestartEnabled()) return mailPage({ view: "closed" }, 403);
  const refuse = (status: number) =>
    mailPage({ view: operation === "unsubscribe" ? "missing" : "support" }, status);
  const origin =
    getEggheadRuntime() === "local" ? process.env["NEXT_PUBLIC_APP_URL"] : EGGHEAD_ORIGIN;
  if (!origin || request.headers.get("origin") !== origin || new URL(request.url).origin !== origin)
    return refuse(403);
  const body = await fields(request).catch(() => null);
  if (!body) return refuse(400);
  const contact = operation === "unsubscribe" ? contactFrom(body) : null;
  const proofs = body.getAll("proof");
  const proof = proofs.length === 1 ? proofs[0] : null;
  if (operation === "unsubscribe" && !contact) return mailPage({ view: "missing" });
  if (!contact && (!proof || !/^[\w-]{1,700}\.[\w-]{1,64}$/.test(proof)))
    return mailPage({ view: "support" });
  try {
    const userId = await member();
    const db = getMarketingListDatabase();
    if (contact) {
      const saved = await unsubscribe(db, contact, userId, after);
      if (!mailRestartEnabled()) delete saved.proof;
      return mailPage(saved);
    }
    const done = await confirm(db, proof ?? "", userId);
    return mailPage({ view: done ? "confirmed" : "support" });
  } catch {
    console.error("marketing_page_failed count=1 alert=marketing-save");
    return mailPage({ view: "retry", action: contact ? { contact } : { proof: proof ?? "" } }, 500);
  }
}
