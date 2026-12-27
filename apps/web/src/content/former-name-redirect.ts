import { permanentRedirect, redirect } from "next/navigation";

import { formerNameDestination, type RenamedKind } from "../routing/former-names";

/** For a page that found nothing: leaves for the current page when this is a former name. */
export function redirectFormerName(kind: RenamedKind, slug: string) {
  const found = formerNameDestination(kind, slug);
  if (found?.temporary) redirect(found.path);
  if (found) permanentRedirect(found.path);
}
