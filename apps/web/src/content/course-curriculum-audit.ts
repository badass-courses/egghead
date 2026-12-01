type AuditLesson = { id: string; slug: string; sectionId: string | null };
export type ApprovedCurriculumRemoval = { courseId: string; childId: string; slug: string };

/** Exceptions describe direct membership identities, never a blanket slug waiver. */
export function assessCourseCurriculumLosses(
  courseId: string,
  before: readonly AuditLesson[],
  after: readonly { slug: string }[],
  exceptions: readonly ApprovedCurriculumRemoval[],
) {
  const afterSlugs = new Set(after.map((lesson) => lesson.slug));
  const lostSlugs = new Set(
    before.map((lesson) => lesson.slug).filter((slug) => !afterSlugs.has(slug)),
  );
  const losses = before
    .filter((lesson) => lostSlugs.has(lesson.slug))
    .map((lesson) => ({
      courseId,
      parentId: lesson.sectionId ?? courseId,
      childId: lesson.id,
      slug: lesson.slug,
    }));
  const approved = (loss: (typeof losses)[number]) =>
    loss.parentId === courseId &&
    exceptions.some(
      (exception) =>
        exception.courseId === courseId &&
        exception.childId === loss.childId &&
        exception.slug === loss.slug,
    );
  return {
    lostUniqueSlugs: [...lostSlugs],
    approvedLostMemberships: losses.filter(approved),
    unexpectedLostMemberships: losses.filter((loss) => !approved(loss)),
  };
}
