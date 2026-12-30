import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../../content/static-params";
import { slugParamOrNotFound } from "../../../routing/slug-param";
import { notFound, permanentRedirect } from "next/navigation";

import { getCourseBySlug, getCourseStaticParams } from "../../../content/course";
import { redirectFormerName } from "../../../content/former-name-redirect";

type CoursePageProps = {
  params: Promise<{
    course: string;
  }>;
};

async function courseSlugFromParams(params: CoursePageProps["params"]) {
  const resolved = await params;
  return slugParamOrNotFound(resolved.course);
}

export async function generateStaticParams() {
  const params = await getCourseStaticParams();
  return withStaticParamFallback(
    params.map((param) => ({ course: param.slug })),
    { course: EMPTY_STATIC_PARAM },
  );
}

export async function generateMetadata({ params }: CoursePageProps): Promise<Metadata> {
  const slug = await courseSlugFromParams(params);
  const course = await getCourseBySlug(slug);

  if (!course) {
    return {
      title: "Course not found | egghead",
    };
  }

  return {
    title: `${course.title} | egghead`,
    description: course.description,
    alternates: {
      canonical: `https://egghead.io${course.canonicalPath}`,
    },
  };
}

export default async function CourseLegacyRedirectPage({ params }: CoursePageProps) {
  const slug = await courseSlugFromParams(params);
  const course = await getCourseBySlug(slug);

  if (course) permanentRedirect(course.canonicalPath);

  await redirectFormerName("course", slug);

  notFound();
}
