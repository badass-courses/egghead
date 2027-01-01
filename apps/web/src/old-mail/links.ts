import { createHash } from "node:crypto";
import { contactId } from "./identity";
import { z } from "zod";

export const targetKey = (href: string) => createHash("sha256").update(href).digest("base64url");
const playlist = "build-and-deploy-react-native-apps-with-expo-eas-85ab521e";
const home = "https://egghead.io/";
const topics = new Set([
  "onboarding",
  "course_completions",
  "5day_cursor_workshop",
  "online_presence",
  "portfolio_foundations",
]);
const tracking = new Set(["cio_id", "utm_campaign", "utm_content", "utm_medium", "utm_source"]);
const click = z.object({
  email_id: z.string().min(1),
  href: z.string().min(1),
  internal: z.string(),
  link_id: z.number().int(),
});

// Only remove tracking added by the mailer. Preserve literal escaping, query
// order, fragments and all site-specific fields (including "id").
function withoutTracking(href: string) {
  const hash = href.indexOf("#");
  const base = hash < 0 ? href : href.slice(0, hash);
  const at = base.indexOf("?");
  if (at < 0) return href;
  const kept = base
    .slice(at + 1)
    .split("&")
    .filter((field) => {
      const name = field.split("=", 1)[0] ?? "";
      return !tracking.has(name);
    });
  return base.slice(0, at) + (kept.length ? "?" + kept.join("&") : "") + href.slice(base.length);
}

// Null shows the address form. The signature belongs to the retired service.
// Its presence distinguishes the path shape but establishes no authority.
export function destination(token: string, allowed: ReadonlySet<string>): string | null {
  token = token.replaceAll(/%3d/gi, "=");
  if (!token || token.length > 7500 || !/^[\w-]+={0,2}$/.test(token)) return home;
  try {
    const bytes = Buffer.from(token, "base64url");
    const unpadded = bytes.toString("base64url");
    if (unpadded !== token && unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "=") !== token)
      return home;
    const { href } = click.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    if (!/^https?:\/\//i.test(href) || /[\s\\]/.test(href)) return home;
    const url = new URL(href);
    if (url.username || url.password || url.port) return home;
    const local = new URL(withoutTracking(href));
    if (url.hostname !== "egghead.io" && url.hostname !== "www.egghead.io") {
      if (url.hostname === "email.egghead.io" || !allowed.has(targetKey(local.href))) return home;
      if (local.href === "https://app.egghead.io/playlists/" + playlist) return home + playlist;
      // Never append anything to the reviewed public URL.
      return local.href;
    }
    const path = decodeURIComponent(url.pathname);
    if (/^\/unsubscribed\/?$/i.test(path)) {
      const ids = url.searchParams.getAll("cio_id");
      const id = ids[0] ?? "";
      if (ids.length !== 1 || !contactId.test(id)) return null;
      // An ordinary GET on the existing page can submit with JS. Always ask.
      const query = new URLSearchParams({ cio_id: id, ask: "1" });
      const topic = url.searchParams.getAll("from").find((x) => topics.has(x.toLowerCase()));
      if (topic) query.set("from", topic.toLowerCase());
      return home + "unsubscribed?" + query;
    }
    if (path.startsWith("//") || path.includes("\\")) return home;
    if (/^\/unsubscribed/i.test(path)) return null;
    return home + local.pathname.slice(1) + local.search + local.hash;
  } catch {
    return home;
  }
}

// '=' was sometimes escaped by the reader. Keep the complete delivery ID,
// including its original padding. There is no lookup by prefix or timestamp.
export function deliveryId(segment: string) {
  const id = segment.replaceAll(/%3d/gi, "=");
  if (![32, 36, 40].includes(id.length) || !/^[\w-]+={0,2}$/.test(id)) return null;
  const canonical = Buffer.from(id, "base64url")
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_");
  return canonical === id ? id : null;
}

export function deliveryTime(id: string | null) {
  if (!id) return null;
  const bytes = Buffer.from(id, "base64url");
  if (bytes.length < 16) return null;
  const time = bytes.readUIntBE(bytes.length - 16, 6);
  if (time < Date.UTC(2021, 0) || time > Date.now() + 86400000) return null;
  return new Date(time);
}

export function deliveryMonth(id: string | null) {
  return deliveryTime(id)?.toISOString().slice(0, 7) ?? "unknown";
}
