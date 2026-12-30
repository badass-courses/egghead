import "server-only";

import { permanentRedirect, redirect } from "next/navigation";

import { formerNameDestination, type RenamedKind } from "../routing/former-names";
import { isStandIn } from "../routing/old-address";
import { getLessonBySlug } from "./lesson";
import { oldAddressTarget } from "./old-address";
import { legacyLessonEmbedPath } from "./routes";

// The names in the repo first, then the longer list in the database.
async function currentAddress(kind: RenamedKind, slug: string) {
  const known = formerNameDestination(kind, slug);
  if (known) return known;
  const path = await oldAddressTarget(`/${kind}s/${slug.toLowerCase()}`);
  return path ? { path, temporary: isStandIn(path) } : null;
}

/**
 * For a page that found nothing: leaves for the current page when this is a former
 * name. A talk's page asks for a lesson's name, so the answer can be the page itself.
 */
export async function redirectFormerName(
  kind: RenamedKind,
  slug: string,
  page = `/${kind}s/${slug}`,
) {
  const found = await currentAddress(kind, slug);
  if (!found || found.path === page.toLowerCase()) return;
  if (found.temporary) redirect(found.path);
  permanentRedirect(found.path);
}

/**
 * The same for the player in somebody else's page. It leaves only for a lesson that
 * is here: a course has no player, and a search is no use in a small frame.
 */
export async function redirectFormerEmbed(slug: string) {
  const found = await currentAddress("lesson", slug);
  if (!found || found.temporary || found.path.startsWith("/courses/")) return;
  const current = found.path.slice(found.path.lastIndexOf("/") + 1);
  if (await getLessonBySlug(current)) redirect(legacyLessonEmbedPath(current));
}
