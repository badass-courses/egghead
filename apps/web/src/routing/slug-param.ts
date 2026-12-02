import { notFound } from "next/navigation";
import { EMPTY_STATIC_PARAM } from "../content/static-params";

// A route param as the visitor typed it, or null for malformed
// percent-encoding (for example /blog/%E0%A4%A).
export function decodeSlugParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

// Malformed percent-encoding in a content URL is a 404, not a thrown URIError
// and a 500.
export function slugParamOrNotFound(raw: string): string {
  const decoded = decodeSlugParam(raw);
  // The build-only fallback is reserved, even if a content row uses that slug.
  if (decoded === null || decoded === EMPTY_STATIC_PARAM) notFound();
  return decoded;
}
