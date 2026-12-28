import "server-only";

import { permanentRedirect, redirect } from "next/navigation";

import { formerNameDestination, type RenamedKind } from "../routing/former-names";
import { getLessonBySlug } from "./lesson";
import { legacyLessonEmbedPath } from "./routes";

/** For a page that found nothing: leaves for the current page when this is a former name. */
export function redirectFormerName(kind: RenamedKind, slug: string) {
  const found = formerNameDestination(kind, slug);
  if (found?.temporary) redirect(found.path);
  if (found) permanentRedirect(found.path);
}

/**
 * The same for the player in somebody else's page. It leaves only for a lesson that
 * is here: a course has no player, and a search is no use in a small frame.
 */
export async function redirectFormerEmbed(slug: string) {
  const found = formerNameDestination("lesson", slug);
  if (!found || found.temporary) return;
  const current = found.path.slice(found.path.lastIndexOf("/") + 1);
  if (await getLessonBySlug(current)) redirect(legacyLessonEmbedPath(current));
}
