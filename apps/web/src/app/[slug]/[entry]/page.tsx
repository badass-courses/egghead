import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../../content/static-params";
import { notFound } from "next/navigation";

import {
  getCourseBySlug,
  getCourseLesson,
  getCourseLessonStaticParams,
} from "../../../content/course";
import { CourseLessonProgressExperience } from "../../../content/course-progress-experience";
import { redirectRenamedPost } from "../../../content/former-name-redirect";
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
import { pageMetadata } from "../../../content/page-head";
import { readCourseLesson, readPageHead } from "../../../content/read-page-head";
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
  const page = await readPageHead(collection, entry);
  return page ? pageMetadata(page) : { title: "Content not found | egghead" };
}

export default async function CollectionEntryPage({ params }: CollectionEntryPageProps) {
  const { collection, entry } = await routeParams(params);
  const course = await getCourseBySlug(collection);
  const courseLesson = course ? getCourseLesson(course, entry) : null;

  if (course && courseLesson) {
    const contextualLesson = await readCourseLesson(course, courseLesson);
    if (!contextualLesson) notFound();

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

  await redirectRenamedPost(entry, `/${collection}/${entry}`);

  return notFound();
}
