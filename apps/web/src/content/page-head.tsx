import type { Metadata } from "next";
import { freeModeLessonAccess, isEggheadFreeMode } from "../free-mode";
import { lessonRequiresAccess } from "./lesson-access";
import type { LessonForPage } from "./lesson";
import type { CourseForPage, CourseLesson } from "./course";
import type { PublicContentResource } from "./public-resource";
import { pageRobots } from "./publication";
import { SHARE_PICTURE, sharePicture } from "./share-picture";

const origin = "https://egghead.io";
const site = { name: "egghead.io", url: origin + "/" };
type Link = {
  title: string;
  canonicalPath: string;
  visibilityState?: string | null;
  unlisted?: boolean | undefined;
  unlistedForPicture?: boolean;
};
function hidePicture(page: Link) {
  return (
    page.unlisted ||
    page.unlistedForPicture ||
    page.visibilityState?.trim().toLowerCase() === "unlisted"
  );
}
/** The page search engines should name, when this one shows the same lesson in another course. */
type Original = { originalPath?: string | undefined };
type Copy = Link & Original & { description: string; headDescription?: string };
type Head = Link &
  Original & {
    kind: string;
    hidePicture?: boolean;
    description: string;
    parent?: Link | undefined;
    details?: Record<string, unknown>;
  };

export function sitePage(title: string, description: string, canonicalPath: string): Head {
  return { kind: "Page", title, description, canonicalPath };
}

function content(kind: string, source: Copy, collection?: Link): Head {
  const label = kind.replaceAll("-", " ");
  const article = /^[aeiou]/i.test(label) ? "An" : "A";
  const hideParent = Boolean(collection && hidePicture(collection));
  const parent = hideParent ? undefined : collection;
  return {
    kind,
    title: source.title,
    canonicalPath: source.canonicalPath,
    originalPath: source.originalPath,
    parent: parent ? { title: parent.title, canonicalPath: parent.canonicalPath } : undefined,
    hidePicture: hidePicture(source) || hideParent,
    unlisted: source.unlisted,
    description:
      (source.headDescription ?? source.description) ||
      `${article} ${label}${parent ? ` from ${parent.title}` : ""} on egghead.`,
  };
}

function authors(people: { name: string }[]) {
  return people.length ? { author: people.map(({ name }) => ({ "@type": "Person", name })) } : {};
}
function link(page: Link) {
  return { name: page.title, url: origin + page.canonicalPath };
}
const originalPath = (page: Head) => page.originalPath ?? page.canonicalPath;

export function courseHead(
  course: Copy &
    Pick<CourseForPage, "access" | "instructors"> & {
      lessons: Pick<CourseLesson, "freeForever">[];
    },
): Head {
  const free = isEggheadFreeMode() || course.access === "free";
  const consistent =
    course.lessons.length > 0 && course.lessons.every((lesson) => lesson.freeForever === free);
  return {
    ...content("course", course),
    details: {
      "@type": "Course",
      provider: { "@type": "Organization", ...site },
      ...authors(course.instructors),
      ...(consistent ? { isAccessibleForFree: free } : {}),
    },
  };
}

export function lessonHead(
  lesson: Copy &
    Pick<
      LessonForPage,
      "duration" | "instructors" | "state" | "courseLinked" | "isProContent" | "freeForever"
    >,
  course?: Link,
): Head {
  const seconds = lesson.duration;
  const page = content("lesson", lesson, course);
  // The original page says which course it is part of. Only that page may say so.
  const isOriginal = originalPath(page) === page.canonicalPath;
  return {
    ...page,
    details: {
      "@type": "LearningResource",
      isAccessibleForFree: freeModeLessonAccess(lesson.state) || !lessonRequiresAccess(lesson),
      ...(seconds && seconds > 0 && Number.isFinite(seconds)
        ? { timeRequired: `PT${Math.ceil(seconds)}S` }
        : {}),
      ...(page.parent && isOriginal
        ? { isPartOf: { "@type": "Course", ...link(page.parent) } }
        : {}),
      ...authors(lesson.instructors),
    },
  };
}

export function podcastHead(episodeOrShow: Copy, show?: Link): Head {
  const page = content(show ? "podcast episode" : "podcast", episodeOrShow, show);
  return {
    ...page,
    details: {
      "@type": show ? "PodcastEpisode" : "PodcastSeries",
      ...(page.parent ? { partOfSeries: { "@type": "PodcastSeries", ...link(page.parent) } } : {}),
    },
  };
}

export function publicHead(
  resource: Copy &
    Pick<PublicContentResource, "family" | "people" | "datePublished" | "dateModified">,
): Head {
  const { family, datePublished, dateModified } = resource;
  const page = content(family, resource);
  if (family === "article")
    return {
      ...page,
      details: { "@type": "Article", ...authors(resource.people), datePublished, dateModified },
    };
  if (family === "talk")
    return { ...page, details: { "@type": "CreativeWork", ...authors(resource.people) } };
  return page;
}

export function pageMetadata(page: Head): Metadata {
  const { title, description, parent } = page;
  const url = origin + originalPath(page);
  const preview = {
    title,
    description,
    images: [page.hidePicture ? SHARE_PICTURE : sharePicture(originalPath(page), title)],
  };
  return {
    title: [title, parent?.title, "egghead"].filter(Boolean).join(" | "),
    description,
    alternates: { canonical: url },
    ...(page.unlisted !== undefined ? { robots: pageRobots({ unlisted: page.unlisted }) } : {}),
    openGraph: {
      ...preview,
      url,
      type: page.kind === "Page" ? "website" : "article",
      siteName: site.name,
    },
    twitter: { ...preview, card: "summary_large_image", site: "@eggheadio" },
  };
}

/** Build the graph from selected public fields. Never serialize a page model. */
export function StructuredData({ page }: { page: Head }) {
  const crumbs = [
    site,
    ...(page.parent ? [link(page.parent)] : []),
    ...(page.canonicalPath === "/" ? [] : [link(page)]),
  ];
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      { "@type": "WebSite", ...site },
      {
        "@type": "BreadcrumbList",
        itemListElement: crumbs.map(({ name, url }, index) => ({
          "@type": "ListItem",
          position: index + 1,
          name,
          item: url,
        })),
      },
      {
        "@type": "WebPage",
        ...link(page),
        url: origin + originalPath(page),
        description: page.description,
        ...page.details,
      },
    ],
  };
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: JSON.stringify(graph).replaceAll("<", "\\u003c") }}
    />
  );
}
