import { contentReturnPath } from "@egghead/core/content-return";

const origin = "http://egghead.local";

// Sign-in serves the whole app. Only checkout's optional returnTo is content-only.
export function safeCallbackPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    /[\\\p{Cc}]/u.test(value)
  )
    return "/";
  try {
    const url = new URL(value, origin);
    // Dot segments can normalize a local path into a protocol-relative one.
    if (
      url.origin !== origin ||
      url.pathname.startsWith("//") ||
      /^\/%(?:25)*2f/i.test(url.pathname) ||
      /%(?:25)*(?:5c|0[\da-f]|1[\da-f]|7f)/i.test(url.pathname)
    )
      return "/";
    if (url.pathname === "/pricing" || url.pathname === "/thanks/subscription") {
      const paths = url.searchParams.getAll("returnTo");
      if (paths.length > 1 || (paths.length === 1 && !contentReturnPath(paths[0]))) return "/";
    }
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}
