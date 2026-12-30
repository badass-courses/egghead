import names from "./former-names.json";
import { contentGapDestination } from "./legacy-redirects";

// Names that lessons, courses and podcasts had before they were renamed. The old
// site kept those addresses working. Pages ask this only after they found nothing,
// so a name in use today always wins, and other requests never read the list.
const formerNames = {
  course: new Map<string, string>(Object.entries(names.course)),
  lesson: new Map<string, string>(Object.entries(names.lesson)),
  podcast: new Map<string, string>(Object.entries(names.podcast)),
};

export type RenamedKind = keyof typeof formerNames;

/**
 * Where a former name leads now. A lesson that isn't on this site yet is listed by
 * its current name. It goes where the content gaps send that, for the time being,
 * and to the lesson once its gap is closed. Look at the list then: the lesson's own
 * address saves a redirect, and the test over every entry asks for it.
 */
export function formerNameDestination(kind: RenamedKind, slug: string) {
  const path = formerNames[kind].get(slug.toLowerCase());
  if (!path) return null;
  const gap = contentGapDestination(path);
  return gap ? { path: gap, temporary: true } : { path, temporary: false };
}
