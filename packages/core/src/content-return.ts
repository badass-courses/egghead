function validSlug(part: string | undefined) {
  return part !== undefined && /^[A-Za-z0-9][A-Za-z0-9_~-]*$/.test(part);
}

const reserved = new Set([
  "/lessons/new",
  "/lessons/upload",
  "/lessons/feed",
  "/lessons/pro_feed",
  "/playlists/new",
]);

// Use the stable lesson route, which resolves the current canonical course
// and lesson slugs. Never accept arbitrary root-level app routes or queries.
export function contentReturnPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 512 || reserved.has(value)) return null;
  const [, family, slug, entry, ...rest] = value.split("/");
  if (!value.startsWith("/") || rest.length || !validSlug(slug)) return null;
  if (family === "courses") return entry === undefined || validSlug(entry) ? value : null;
  return (family === "lessons" || family === "playlists") && entry === undefined ? value : null;
}

export function returnQuery(value: unknown): string {
  const path = contentReturnPath(value);
  return path ? "&returnTo=" + encodeURIComponent(path) : "";
}
