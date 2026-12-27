// Instructor addresses that changed, and the one each uses now. Same list as
// egghead-next. Add one only with the instructor's consent. The feeds use every
// entry, but a new current address also needs its three rules in
// legacy-redirects.ts.
const FORMER_INSTRUCTOR_SLUGS: ReadonlyMap<string, string> = new Map([
  // egghead-next sent this to "hiroko", which finds nobody by name here.
  ["hiro", "hiroko-nishimura"],
  ["hiro-nishimura", "hiroko-nishimura"],
  ["kentcdodds", "kent-c-dodds"],
  ["matias-francisco-hernandez-arellano", "matias-hernandez"],
]);

export function currentInstructorSlug(slug: string) {
  return FORMER_INSTRUCTOR_SLUGS.get(slug) ?? slug;
}

/** The former slugs of an instructor, as a redirect source pattern. */
export function formerInstructorSlugPattern(current: string) {
  return [...FORMER_INSTRUCTOR_SLUGS]
    .flatMap(([former, now]) => (now === current ? [former] : []))
    .join("|");
}
