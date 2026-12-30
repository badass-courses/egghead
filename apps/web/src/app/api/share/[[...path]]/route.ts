import { decodeSlugParam } from "../../../../routing/slug-param";
import { EMPTY_STATIC_PARAM } from "../../../../content/static-params";
import { getPublishedWorkshop } from "../../../../workshops/catalog";
import { CONTENT_INDEX_CONFIG } from "../../../../content/content-index";
import { readPageHead } from "../../../../content/read-page-head";
import { drawCard } from "../../../../content/share-card";
import { SHARE_PICTURE } from "../../../../content/share-picture";
import { faqTitle } from "../../../../static-pages/faq-content";
import { codeOfConductTitle } from "../../../../static-pages/code-of-conduct-content";

const pages = new Map([
  ["/", "Learn web development from expert developers"],
  ["/pricing", "Membership pricing"],
  ["/workshops", "Workshops"],
  ["/contact", "Contact support"],
  ["/faq", faqTitle],
  ["/code-of-conduct", codeOfConductTitle],
  ["/privacy", "Terms & Privacy"],
  ["/q", "Search egghead"],
  ...Object.values(CONTENT_INDEX_CONFIG).map(
    ({ canonicalPath, title }) => [canonicalPath, title] as const,
  ),
]);

async function card(slug: string, entry?: string) {
  const path = entry ? `/${slug}/${entry}` : `/${slug}`;
  const title = pages.get(path);
  if (title) return drawCard(title, "egghead.io");
  if (slug === "workshops" && entry) {
    const workshop = await getPublishedWorkshop(entry);
    return workshop ? drawCard(workshop.fields.title, "workshop") : null;
  }
  // Resolve the same page as the visitor. Neither a title nor a video comes from the request.
  const page = await readPageHead(slug, entry);
  if (!page || page.hidePicture || page.canonicalPath !== path) return null;
  return drawCard(page.title, page.kind, page.parent?.title);
}

const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
export async function GET(_request: Request, { params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params;
  const parts = path.map(decodeSlugParam);
  if (
    parts.length > 2 ||
    parts.some(
      (part) => !part || part === EMPTY_STATIC_PARAM || part.length > 255 || /[\\/?#]/.test(part),
    )
  )
    return missing();
  try {
    const bytes = await card(parts[0] ?? "", parts[1] ?? undefined);
    if (!bytes) return missing();
    return new Response(bytes, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=300, s-maxage=3600",
      },
    });
  } catch {
    return new Response(null, {
      status: 302,
      headers: { Location: SHARE_PICTURE.url, "Cache-Control": "no-store" },
    });
  }
}
