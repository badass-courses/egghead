import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../../content/static-params";
import { slugParamOrNotFound } from "../../../routing/slug-param";
import { notFound, permanentRedirect } from "next/navigation";

import { getLessonBySlug, getLessonStaticParams } from "../../../content/lesson";
import { redirectFormerName } from "../../../content/former-name-redirect";
import { otherContentPath } from "../../../content/old-lesson-address";

type LessonPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

async function lessonSlugFromParams(params: LessonPageProps["params"]) {
  const resolved = await params;
  return slugParamOrNotFound(resolved.slug);
}

export async function generateStaticParams() {
  return withStaticParamFallback(await getLessonStaticParams(), { slug: EMPTY_STATIC_PARAM });
}

export async function generateMetadata({ params }: LessonPageProps): Promise<Metadata> {
  const slug = await lessonSlugFromParams(params);
  const lesson = await getLessonBySlug(slug);

  if (!lesson) {
    return {
      title: "Lesson not found | egghead",
    };
  }

  return {
    title: `${lesson.title} | egghead`,
    description: lesson.description,
    alternates: {
      canonical: `https://egghead.io${lesson.canonicalPath}`,
    },
  };
}

export default async function LessonLegacyRedirectPage({ params }: LessonPageProps) {
  const slug = await lessonSlugFromParams(params);
  const lesson = await getLessonBySlug(slug);

  if (lesson) permanentRedirect(lesson.canonicalPath);

  const path = await otherContentPath(slug);

  if (path) permanentRedirect(path);

  await redirectFormerName("lesson", slug);

  notFound();
}
