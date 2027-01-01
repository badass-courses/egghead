import { timingSafeEqual } from "node:crypto";
import { mailPagesEnabled } from "../marketing/page-enabled";
import { reportsEnabled } from "../marketing/report";
import { getEggheadRuntime, isReadOnlyBeta } from "../runtime";
import { canForwardStop, type forwardStop } from "../coursebuilder/customer-io";
import { submission, type OneClick } from "./forms";
import { deliveryId, deliveryMonth, destination } from "./links";
import { headers, page } from "./pages";
import type { DeliveryResult, oldMailStops } from "./stops";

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
  forward: typeof forwardStop;
};

const enabled = () => process.env["EGGHEAD_OLD_MAIL_LINKS"] === "true" && !isReadOnlyBeta();
function authorized(request: Request) {
  if (!enabled()) return false;
  const expected = process.env["EGGHEAD_OLD_MAIL_ORIGIN_KEY"];
  if (!expected || expected.length < 32) return false;
  const actual = Buffer.from(request.headers.get("x-egghead-mail-key") ?? "");
  const matches = (value: string) => {
    const key = Buffer.from(value);
    return actual.length === key.length && timingSafeEqual(actual, key);
  };
  const previous = process.env["EGGHEAD_OLD_MAIL_PREVIOUS_ORIGIN_KEY"];
  const current = matches(expected);
  const rotating = previous && previous.length >= 32 && matches(previous);
  return current || !!rotating;
}

const buttonStop: OneClick = {
  kind: "one-click",
  type: "application/x-www-form-urlencoded",
  body: new TextEncoder().encode("List-Unsubscribe=One-Click"),
};

// Forward after commit. A retry can help after a failed send, but cannot
// identify an unknown delivery when forwarding is off.
async function forward(
  service: Services,
  segment: string,
  input: OneClick,
  result: Exclude<DeliveryResult, "blocked">,
): Promise<200 | 404 | 503> {
  if (!canForwardStop(segment)) {
    if (process.env["EGGHEAD_OLD_MAIL_FORWARD"] === "true" && !reportsEnabled())
      console.error("old_mail_failed count=1 alert=old-mail-reports");
    if (result === "matched") return 200;
    if (result === "unknown") return 404;
    console.error("old_mail_failed count=1 alert=old-mail-moved");
    return 503;
  }
  try {
    if (await service.forward(segment, input)) return 200;
  } catch {
    // Provider errors can include the URL.
  }
  if (result === "matched") console.error("old_mail_failed count=1 alert=old-mail-saved-forward");
  else console.error("old_mail_failed count=1 alert=old-mail-forward");
  return result === "matched" ? 200 : 503;
}

async function readForm(request: Request) {
  try {
    return await submission(request);
  } catch {
    console.error("old_mail_failed count=1 alert=old-mail-read-body");
    return undefined;
  }
}

async function submit(request: Request, segment: string, service: Services) {
  const input = await readForm(request);
  if (input === undefined)
    return request.headers.get("origin") === browserOrigin()
      ? page("retry-button", 503)
      : empty(503);
  if (!input) return empty(400);
  if (input.kind === "one-click") {
    const id = deliveryId(segment);
    try {
      const result = await service.delivery(id, true);
      if (result === "blocked") return empty(200);
      if (result === "unknown")
        console.info("old_mail_unmatched count=1 month=" + deliveryMonth(id));
      return empty(await forward(service, segment, input, result));
    } catch {
      console.error("old_mail_failed count=1 alert=old-mail-stop");
      return empty(503);
    }
  }
  if (request.headers.get("origin") !== browserOrigin()) return page("missing", 403);
  try {
    if (input.kind !== "button") return empty(400);
    const result = await service.delivery(deliveryId(segment), true);
    if (result !== "matched") return redirect(addressForm, 303);
    await forward(service, segment, buttonStop, result);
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
    const token = /^\/e\/c\/([\w-]+(?:(?:=|%3d){1,2})?)\/[a-f0-9]{64}$/i.exec(path)?.[1];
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
    const result = await service.delivery(deliveryId(segment), false);
    return result === "matched" ? page("button") : redirect(addressForm);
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
  const input = await readForm(request);
  if (input === undefined) return page("retry-address", 503);
  if (input?.kind !== "address") return page("missing", 400);
  try {
    await service.address(input.email);
    return page("saved");
  } catch {
    console.error("old_mail_failed count=1 alert=old-mail-address");
    return page("retry-address", 503);
  }
}
