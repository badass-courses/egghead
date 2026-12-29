import { getCourseBySlug, getCourseLesson, type CourseForPage, type CourseLesson } from "./course";
import { getLessonById, getLessonBySlug } from "./lesson";
import { getPodcastEpisode, getPodcastShowBySlug } from "./podcast";
import { getPublicContentBySlug } from "./public-resource";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES } from "./routes";
import { courseHead, lessonHead, podcastHead, publicHead } from "./page-head";

/** The page, its metadata and its picture all show the course the visitor is in. */
export async function readCourseLesson(course: CourseForPage, linked: CourseLesson) {
  const lesson = await getLessonById(linked.id);
  if (!lesson) return null;
  return {
    ...lesson,
    courseLinked: true,
    parentCourseId: course.id,
    parentCourseSlug: course.slug,
    parentCourseTitle: course.title,
    parentCourseLegacyRailsPlaylistId: course.legacyRailsPlaylistId,
    canonicalPath: linked.canonicalPath,
  };
}

/** Reuse the page readers' caches so a save also refreshes the picture. */
export async function readPageHead(slug: string, entry?: string) {
  const course = await getCourseBySlug(slug);
  if (entry !== undefined) {
    const linked = course ? getCourseLesson(course, entry) : null;
    if (course && linked) {
      const lesson = await readCourseLesson(course, linked);
      return lesson ? lessonHead(lesson, course) : null;
    }
    const show = await getPodcastShowBySlug(slug);
    const episode = show ? getPodcastEpisode(show, entry) : null;
    return show && episode ? podcastHead(episode, show) : null;
  }
  if (course) return courseHead(course);
  const show = await getPodcastShowBySlug(slug);
  if (show) return podcastHead(show);
  const resource = await getPublicContentBySlug(slug, [...STANDALONE_PUBLIC_CONTENT_FAMILIES]);
  if (resource) return publicHead(resource);
  const lesson = await getLessonBySlug(slug);
  return lesson ? lessonHead(lesson) : null;
}
