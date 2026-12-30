import "server-only";

import { permanentRedirect, redirect } from "next/navigation";

import { formerNameDestination, type RenamedKind } from "../routing/former-names";
import { isStandIn } from "../routing/old-address";
import { getLessonBySlug } from "./lesson";
import { oldAddressTarget } from "./old-address";
import { renamedPost, type PostKind } from "./renamed-post";
import { legacyLessonEmbedPath } from "./routes";

// The names in the repo first, then the longer list in the database. Last the ending of
// the address, for a post whose title changed and whose old name nobody wrote down.
async function currentAddress(kind: RenamedKind, slug: string) {
  const known = formerNameDestination(kind, slug);
  if (known) return known;
  const path = await oldAddressTarget(`/${kind}s/${slug.toLowerCase()}`);
  if (path) return { path, temporary: isStandIn(path) };
  const post = await renamedPost(slug, kind);
  return post && { path: post.path, temporary: false };
}

// MySQL finds a page in capitals too, so addresses that differ only in those are one page.
const samePage = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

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
  if (!found || samePage(found.path, page)) return;
  if (found.temporary) redirect(found.path);
  permanentRedirect(found.path);
}

/**
 * For a page that found nothing at an address the lists don't have: leaves for the post
 * that had it before its title changed. Without a kind, a post of any kind will do.
 */
export async function redirectRenamedPost(slug: string, page: string, kind?: PostKind) {
  const post = await renamedPost(slug, kind);
  if (post && !samePage(post.path, page)) permanentRedirect(post.path);
}

/**
 * The same for the player in somebody else's page. It leaves only for a lesson that
 * is here: a course has no player, and a search is no use in a small frame.
 */
export async function redirectFormerEmbed(slug: string) {
  const found = await currentAddress("lesson", slug);
  if (!found || found.temporary || found.path.startsWith("/courses/")) return;
  const current = found.path.slice(found.path.lastIndexOf("/") + 1);
  const lesson = (await getLessonBySlug(current)) ?? (await renamedPost(current, "lesson"));
  if (lesson) redirect(legacyLessonEmbedPath(lesson.slug));
}
