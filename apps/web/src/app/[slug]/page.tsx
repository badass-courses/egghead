import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../content/static-params";
import { notFound, permanentRedirect } from "next/navigation";

import { getCourseBySlug, getCourseStaticParams } from "../../content/course";
import { CoursePageStatic } from "../../content/course-page";
import { CourseProgressCurriculumExperience } from "../../content/course-progress-experience";
import { getLessonBySlug, getStandaloneLessonStaticParams } from "../../content/lesson";
import { LessonAccessExperience, StandaloneLessonPageStatic } from "../../content/lesson-page";
import { getPodcastShowBySlug, getPodcastShowStaticParams } from "../../content/podcast";
import { PodcastShowPageStatic } from "../../content/podcast-page";
import {
  getPublicContentBySlug,
  getPublicContentStaticParams,
  type PublicContentFamily,
} from "../../content/public-resource";
import { renderPublicContentRoute } from "../../content/public-route";
import { pageRobots } from "../../content/publication";
import { SHARE_PICTURE } from "../../content/share-picture";
import { STANDALONE_PUBLIC_CONTENT_FAMILIES } from "../../content/routes";
import { slugParamOrNotFound } from "../../routing/slug-param";

// Curriculum links intentionally prefetch the full page, including watched state.
export const instant = false;

type RootContentPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

function uniqueStaticParams(params: Array<{ slug: string }>) {
  const seen = new Set<string>();
  const result: Array<{ slug: string }> = [];

  for (const param of params) {
    if (seen.has(param.slug)) continue;
    seen.add(param.slug);
    result.push(param);
  }

  return result;
}

async function slugFromParams(params: RootContentPageProps["params"]) {
  const resolved = await params;
  return slugParamOrNotFound(resolved.slug);
}

export async function generateStaticParams() {
  const [courses, podcastShows, standaloneLessons, publicResources] = await Promise.all([
    getCourseStaticParams(),
    getPodcastShowStaticParams(),
    getStandaloneLessonStaticParams(),
    getPublicContentStaticParams([...STANDALONE_PUBLIC_CONTENT_FAMILIES]),
  ]);

  return withStaticParamFallback(
    uniqueStaticParams([...courses, ...podcastShows, ...standaloneLessons, ...publicResources]),
    { slug: EMPTY_STATIC_PARAM },
  );
}

export async function generateMetadata({ params }: RootContentPageProps): Promise<Metadata> {
  const slug = await slugFromParams(params);
  const course = await getCourseBySlug(slug);

  if (course) {
    return {
      title: `${course.title} | egghead`,
      description: course.description,
      alternates: {
        canonical: `https://egghead.io${course.canonicalPath}`,
      },
      robots: pageRobots(course),
      openGraph: {
        title: course.title,
        description: course.description,
        url: `https://egghead.io${course.canonicalPath}`,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  const podcastShow = await getPodcastShowBySlug(slug);

  if (podcastShow) {
    return {
      title: `${podcastShow.title} | egghead`,
      description: podcastShow.description,
      alternates: {
        canonical: `https://egghead.io${podcastShow.canonicalPath}`,
      },
      robots: pageRobots(podcastShow),
      openGraph: {
        title: podcastShow.title,
        description: podcastShow.description,
        url: `https://egghead.io${podcastShow.canonicalPath}`,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  const publicResource = await getPublicContentBySlug(slug, [
    ...STANDALONE_PUBLIC_CONTENT_FAMILIES,
  ] satisfies PublicContentFamily[]);

  if (publicResource) {
    return {
      title: `${publicResource.title} | egghead`,
      description: publicResource.description,
      alternates: {
        canonical: `https://egghead.io${publicResource.canonicalPath}`,
      },
      robots: pageRobots(publicResource),
      openGraph: {
        title: publicResource.title,
        description: publicResource.description,
        url: `https://egghead.io${publicResource.canonicalPath}`,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  const lesson = await getLessonBySlug(slug);

  if (lesson) {
    return {
      title: `${lesson.title} | egghead`,
      description: lesson.description,
      alternates: {
        canonical: `https://egghead.io${lesson.canonicalPath}`,
      },
      robots: pageRobots(lesson),
      openGraph: {
        title: lesson.title,
        description: lesson.description,
        url: `https://egghead.io${lesson.canonicalPath}`,
        type: "article",
        images: [SHARE_PICTURE],
      },
    };
  }

  return {
    title: "Content not found | egghead",
  };
}

export default async function RootContentPage({ params }: RootContentPageProps) {
  const slug = await slugFromParams(params);
  const course = await getCourseBySlug(slug);

  if (course) {
    return (
      <CoursePageStatic
        course={course}
        curriculumComponent={<CourseProgressCurriculumExperience course={course} />}
      />
    );
  }

  const podcastShow = await getPodcastShowBySlug(slug);

  if (podcastShow) return <PodcastShowPageStatic show={podcastShow} />;

  const publicResource = await getPublicContentBySlug(slug, [
    ...STANDALONE_PUBLIC_CONTENT_FAMILIES,
  ] satisfies PublicContentFamily[]);

  if (publicResource) {
    if (publicResource.canonicalPath !== `/${slug}`) {
      permanentRedirect(publicResource.canonicalPath);
    }

    return renderPublicContentRoute({
      eyebrow: publicResource.family,
      families: [publicResource.family],
      slug,
    });
  }

  const lesson = await getLessonBySlug(slug);

  if (lesson?.courseLinked) {
    permanentRedirect(lesson.canonicalPath);
  }

  if (lesson) {
    return (
      <StandaloneLessonPageStatic
        accessComponent={<LessonAccessExperience lesson={lesson} showProgressStatus />}
        lesson={lesson}
      />
    );
  }

  return notFound();
}
