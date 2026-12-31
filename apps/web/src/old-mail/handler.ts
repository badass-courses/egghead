import { timingSafeEqual } from "node:crypto";
import { mailPagesEnabled } from "../marketing/page-enabled";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import type { forwardMiss } from "../coursebuilder/customer-io";
import { expiresAt } from "./identity";
import { submission } from "./forms";
import { deliveryId, deliveryMonth, destination } from "./links";
import { headers, page } from "./pages";
import type { oldMailStops } from "./stops";

const pixel = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const empty = (status: number) => new Response(null, { status, headers });
const home = "https://egghead.io/";
const addressForm = "https://egghead.io/unsubscribe";
const redirect = (location: string, status = 302) =>
  new Response(null, {
    status,
    headers: { ...headers, "referrer-policy": "no-referrer", location },
  });
function browserOrigin() {
  const rehearsal = process.env["EGGHEAD_OLD_MAIL_REHEARSAL_ORIGIN"];
  if (getEggheadRuntime() === "local" && rehearsal && /^https:\/\/[a-z0-9.-]+$/.test(rehearsal))
    return rehearsal;
  return "https://email.egghead.io";
}
type Services = ReturnType<typeof oldMailStops> & {
  targets: ReadonlySet<string>;
  forward: typeof forwardMiss;
};

const enabled = () => process.env["EGGHEAD_OLD_MAIL_LINKS"] === "true" && !isReadOnlyBeta();
function authorized(request: Request) {
  if (!enabled()) return false;
  const expected = process.env["EGGHEAD_OLD_MAIL_ORIGIN_KEY"];
  if (!expected || expected.length < 32) return false;
  const actual = Buffer.from(request.headers.get("x-egghead-mail-key") ?? "");
  const key = Buffer.from(expected);
  return actual.length === key.length && timingSafeEqual(actual, key);
}

async function submit(request: Request, segment: string, service: Services) {
  const input = await submission(request).catch(() => null);
  if (!input) return empty(400);
  if (input.kind === "one-click") {
    const id = deliveryId(segment);
    try {
      if ((await service.delivery(id, true)) === false) {
        console.info("old_mail_unmatched count=1 month=" + deliveryMonth(id));
        if (
          id &&
          Date.now() < expiresAt &&
          process.env["EGGHEAD_OLD_MAIL_FORWARD_MISSES"] === "true" &&
          !(await service.forward(segment, input))
        ) {
          console.error("old_mail_failed count=1 alert=old-mail-forward");
          return empty(503);
        }
      }
      return empty(200);
    } catch {
      console.error("old_mail_failed count=1 alert=old-mail-stop");
      return empty(503);
    }
  }
  if (request.headers.get("origin") !== browserOrigin()) return page("missing", 403);
  try {
    if (input.kind !== "button") return empty(400);
    if (!(await service.delivery(deliveryId(segment), true))) return redirect(addressForm, 303);
    return page("saved");
  } catch {
    console.error("old_mail_failed count=1 alert=old-mail-stop");
    return page("retry-button", 503);
  }
}

// The edge replaces all viewer-supplied x-egghead-mail-* headers and sends
// one fixed request path. Tokens and addresses must never enter route logs.
export async function oldMail(request: Request, service: Services) {
  if (!authorized(request)) return empty(404);
  const path = request.headers.get("x-egghead-mail-path") ?? "";
  if (path.length > 7800) return empty(400);
  const head = request.method === "HEAD";
  const get = request.method === "GET" || head;
  if (get && /^\/e\/o\/[\w=-]+$/.test(path)) {
    return new Response(head ? null : pixel, {
      headers: { ...headers, "content-type": "image/gif" },
    });
  }
  if (get && path.startsWith("/e/c/")) {
    const token = /^\/e\/c\/([\w-]+)\/[a-f0-9]{64}$/i.exec(path)?.[1];
    const location = token ? destination(token, service.targets) : home;
    // Never send a scanner to the retired handler if the site pages are off.
    if (location?.startsWith(home + "unsubscribed?") && !mailPagesEnabled())
      return redirect(addressForm);
    return redirect(location ?? addressForm);
  }
  const segment = /^\/unsubscribe\/([^/?#]+)$/.exec(path)?.[1];
  if (!segment) return empty(404);
  // Only the separate, firewall-limited route accepts a typed address.
  if (segment === "address") return empty(404);
  if (request.method === "POST") return submit(request, segment, service);
  if (!get) return empty(405);
  if (head) return empty(200);
  try {
    const known = await service.delivery(deliveryId(segment), false);
    return known ? page("button") : redirect(addressForm);
  } catch {
    console.error("old_mail_failed count=1 alert=old-mail-read");
    // An unavailable shortcut must not prevent a voluntary address stop.
    return redirect(addressForm);
  }
}

export function addressFormPage() {
  return enabled() ? page("address") : empty(404);
}

// The browser connects directly to the site's existing per-IP firewall.
// No origin secret here. Never accept addresses via the CloudFront route.
export async function addressPage(request: Request, service: Pick<Services, "address">) {
  if (!enabled()) return empty(404);
  if (request.method !== "POST") return empty(405);
  if (request.headers.get("origin") !== "https://egghead.io") return page("missing", 403);
  const input = await submission(request).catch(() => null);
  if (input?.kind !== "address") return page("missing", 400);
  try {
    if (!(await service.address(input.email))) return page("retry-address", 429);
    return page("saved");
  } catch {
    console.error("old_mail_failed count=1 alert=old-mail-address");
    return page("retry-address", 503);
  }
}
