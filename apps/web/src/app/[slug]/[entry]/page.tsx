import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../../content/static-params";
import { notFound } from "next/navigation";

import {
  getCourseBySlug,
  getCourseLesson,
  getCourseLessonStaticParams,
} from "../../../content/course";
import { CourseLessonProgressExperience } from "../../../content/course-progress-experience";
import { getLessonById, type LessonForPage } from "../../../content/lesson";
import {
  CourseLessonPageStatic,
  LessonFactsExperience,
  LessonPlayerExperience,
} from "../../../content/lesson-page";
import {
  getPodcastEpisode,
  getPodcastEpisodeStaticParams,
  getPodcastShowBySlug,
} from "../../../content/podcast";
import { PodcastEpisodePageStatic } from "../../../content/podcast-page";
import { pageRobots } from "../../../content/publication";
import { SHARE_PICTURE } from "../../../content/share-picture";
import { slugParamOrNotFound } from "../../../routing/slug-param";

// Curriculum links intentionally prefetch the full page, including watched state.
export const instant = false;

type CollectionEntryPageProps = {
  params: Promise<{
    slug: string;
    entry: string;
  }>;
};

async function routeParams(params: CollectionEntryPageProps["params"]) {
  const resolved = await params;

  return {
    collection: slugParamOrNotFound(resolved.slug),
    entry: slugParamOrNotFound(resolved.entry),
  };
}

function lessonInRouteContext(input: {
  course: NonNullable<Awaited<ReturnType<typeof getCourseBySlug>>>;
  lesson: LessonForPage;
  canonicalPath: string;
}): LessonForPage {
  return {
    ...input.lesson,
    courseLinked: true,
    parentCourseId: input.course.id,
    parentCourseSlug: input.course.slug,
    parentCourseTitle: input.course.title,
    parentCourseLegacyRailsPlaylistId: input.course.legacyRailsPlaylistId,
    canonicalPath: input.canonicalPath,
  };
}

export async function generateStaticParams() {
  const [courseLessons, podcastEpisodes] = await Promise.all([
    getCourseLessonStaticParams(),
    getPodcastEpisodeStaticParams(),
  ]);
  return withStaticParamFallback(
    [...courseLessons, ...podcastEpisodes].map((param) => ({
      entry: param.entry,
      slug: param.collection,
    })),
    { slug: EMPTY_STATIC_PARAM, entry: EMPTY_STATIC_PARAM },
  );
}

export async function generateMetadata({ params }: CollectionEntryPageProps): Promise<Metadata> {
  const { collection, entry } = await routeParams(params);
  const course = await getCourseBySlug(collection);
  const courseLesson = course ? getCourseLesson(course, entry) : null;

  if (course && courseLesson) {
    const lesson = await getLessonById(courseLesson.id);
    // A lesson in two courses has a page in each. Both name the one in its home course.
    const original = `https://egghead.io${lesson?.canonicalPath ?? courseLesson.canonicalPath}`;

    return {
      title: `${lesson?.title ?? courseLesson.title} | ${course.title} | egghead`,
      description: lesson?.description ?? courseLesson.description,
      alternates: {
        canonical: original,
      },
      robots: pageRobots(lesson),
      openGraph: {
        title: lesson?.title ?? courseLesson.title,
        description: lesson?.description ?? courseLesson.description,
        url: original,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  const podcastShow = await getPodcastShowBySlug(collection);
  const podcastEpisode = podcastShow ? getPodcastEpisode(podcastShow, entry) : null;

  if (podcastShow && podcastEpisode) {
    return {
      title: `${podcastEpisode.title} | ${podcastShow.title} | egghead`,
      description: podcastEpisode.description,
      alternates: {
        canonical: `https://egghead.io${podcastEpisode.canonicalPath}`,
      },
      robots: pageRobots(podcastEpisode),
      openGraph: {
        title: podcastEpisode.title,
        description: podcastEpisode.description,
        url: `https://egghead.io${podcastEpisode.canonicalPath}`,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  return {
    title: "Content not found | egghead",
  };
}

export default async function CollectionEntryPage({ params }: CollectionEntryPageProps) {
  const { collection, entry } = await routeParams(params);
  const course = await getCourseBySlug(collection);
  const courseLesson = course ? getCourseLesson(course, entry) : null;

  if (course && courseLesson) {
    const lesson = await getLessonById(courseLesson.id);

    if (!lesson) notFound();

    const contextualLesson = lessonInRouteContext({
      canonicalPath: courseLesson.canonicalPath,
      course,
      lesson,
    });

    return (
      <CourseLessonPageStatic
        course={course}
        factsComponent={<LessonFactsExperience lesson={contextualLesson} />}
        player={<LessonPlayerExperience lesson={contextualLesson} />}
        progressComponent={
          <CourseLessonProgressExperience course={course} lesson={contextualLesson} />
        }
        lesson={contextualLesson}
      />
    );
  }

  const podcastShow = await getPodcastShowBySlug(collection);
  const podcastEpisode = podcastShow ? getPodcastEpisode(podcastShow, entry) : null;

  if (podcastShow && podcastEpisode) {
    return <PodcastEpisodePageStatic episode={podcastEpisode} show={podcastShow} />;
  }

  return notFound();
}
