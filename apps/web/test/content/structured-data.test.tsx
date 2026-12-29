import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { z } from "zod";
import { headExcerpt } from "../../src/content/head-excerpt";
import {
  StructuredData,
  courseHead,
  lessonHead,
  pageMetadata,
  podcastHead,
  publicHead,
  sitePage,
} from "../../src/content/page-head";
import { SHARE_PICTURE } from "../../src/content/share-picture";

it.each([
  [
    { description: "You need to define a `<template>` to be able to use it" },
    "You need to define a <template> to be able to use it",
  ],
  [
    { summary: "creating a new component `<InnerList />` which" },
    "creating a new component <InnerList /> which",
  ],
  [{ body: "(`<span>Hello</span><span>World</span>`)" }, "(<span>Hello</span><span>World</span>)"],
  [
    { body: "<p>Use <strong>two</strong> `<br />` tags and `a  * b`.</p>" },
    "Use two <br /> tags and a  * b.",
  ],
  [
    { body: "Render `</script>` safely with `__init__`." },
    "Render </script> safely with __init__.",
  ],
  [{ body: "Use `https://stream.mux.com/example.m3u8` here." }, ""],
  [
    { body: '<mux-player title="a > b" playback-id="private"></mux-player>\n\nA safe paragraph.' },
    "A safe paragraph.",
  ],
  [
    {
      summary: "Use `playbackId=private` for the video.",
      body: "Or `playback_id=private`.\n\nVisible copy.",
    },
    "Visible copy.",
  ],
  [
    { description: "## Intro\n\nA full sentence about TypeScript." },
    "A full sentence about TypeScript.",
  ],
  [
    {
      body: "# An opening heading that is long enough on its own\n\nHere is the first paragraph of this lesson.",
    },
    "Here is the first paragraph of this lesson.",
  ],
  [
    { summary: "*Go ^1.12*", body: "Use Go modules to compile WebAssembly." },
    "Use Go modules to compile WebAssembly.",
  ],
  [
    { body: "*Go ^1.12*\r\n\r\nUse Go modules to compile WebAssembly." },
    "Use Go modules to compile WebAssembly.",
  ],
  [{ body: "## Intro" }, "Intro"],
  [{ body: "## Intro\n\nA short sentence." }, "A short sentence."],
  [{ body: "A short sentence." }, "A short sentence."],
  [
    {
      summary: "Short",
      description: "A hidden description that isn't in the page.",
      body: "Shown",
    },
    "Short",
  ],
  [{ summary: "**One**", description: "Two", body: "Three" }, "One"],
  [
    { summary: " ", description: "<p>Use `__init__` &amp; **use_state**.</p>" },
    "Use __init__ & use_state.",
  ],
  [
    {
      description: "Content manifest rehearsal",
      body: "<Widget />\n\nRead [this](https://example.org) first.",
    },
    "Read this first.",
  ],
  [{ body: "[Only a link](https://example.org)\n\n> ## A _short_ intro." }, "A short intro."],
  [{ body: "<a href='https://example.org'>Link</a>" }, ""],
  [{ body: "<PodcastLinks />" }, ""],
  [{ body: "https://example.org/link" }, ""],
  [{ body: "legacy public archive route preserved" }, ""],
  [{ body: "```js\nsecret()\n```\n\nA lesson." }, "A lesson."],
  [{ body: "![image](https://image.mux.com/hidden)\n\nLearn C#." }, "Learn C#."],
  [{ transcript: "Never this", muxPlaybackId: "hidden" }, ""],
] as const)("only uses readable copy from %o", (fields, expected) =>
  expect(headExcerpt(fields)).toBe(expected),
);

it("keeps a complete code name at the excerpt boundary", () => {
  const lead = "Learn ".repeat(40);
  expect(headExcerpt({ body: lead + "a `ReadonlyArray<T>` type instead." })).toBe(
    lead + "a ReadonlyArray<T>…",
  );
});

// The schema.org properties we publish, with their domains and ranges.
const text = z.string().min(1);
const url = z.url({ protocol: /^https$/ });
const common = { name: text, url, description: text };
const organization = z.strictObject({ "@type": z.literal("Organization"), name: text, url });
const authors = z.array(z.strictObject({ "@type": z.literal("Person"), name: text })).min(1);
const graph = z.strictObject({
  "@context": z.literal("https://schema.org"),
  "@graph": z.tuple([
    z.strictObject({ "@type": z.literal("WebSite"), name: text, url }),
    z.strictObject({
      "@type": z.literal("BreadcrumbList"),
      itemListElement: z
        .array(
          z.strictObject({
            "@type": z.literal("ListItem"),
            name: text,
            item: url,
            position: z.number().int().positive(),
          }),
        )
        .min(1),
    }),
    z.discriminatedUnion("@type", [
      z.strictObject({ "@type": z.literal("WebPage"), ...common }),
      z.strictObject({
        "@type": z.literal("Course"),
        ...common,
        provider: organization,
        author: authors.optional(),
        isAccessibleForFree: z.boolean().optional(),
      }),
      z.strictObject({
        "@type": z.literal("LearningResource"),
        ...common,
        author: authors.optional(),
        isAccessibleForFree: z.boolean(),
        timeRequired: z.iso.duration().optional(),
        isPartOf: z.strictObject({ "@type": z.literal("Course"), name: text, url }).optional(),
      }),
      z.strictObject({ "@type": z.literal("CreativeWork"), ...common, author: authors.optional() }),
      z.strictObject({
        "@type": z.literal("Article"),
        ...common,
        author: authors,
        datePublished: z.iso.datetime(),
        dateModified: z.iso.datetime(),
      }),
      z.strictObject({ "@type": z.literal("PodcastSeries"), ...common }),
      z.strictObject({
        "@type": z.literal("PodcastEpisode"),
        ...common,
        partOfSeries: z
          .strictObject({ "@type": z.literal("PodcastSeries"), name: text, url })
          .optional(),
      }),
    ]),
  ]),
});
const sample = {
  title: "A </script><script> title",
  canonicalPath: "/a",
  description: "",
  unlisted: false,
};
const show = { ...sample, title: "A show", canonicalPath: "/show" };
const people = [{ name: "A. Writer", image: "https://gravatar.com/hidden" }];
const article = publicHead({
  ...sample,
  family: "article",
  people,
  datePublished: "2024-02-02T00:00:00.000Z",
  dateModified: "2024-02-03T00:00:00.000Z",
});
const course = courseHead({
  ...sample,
  access: "pro",
  instructors: people,
  lessons: [{ freeForever: true }, { freeForever: false }],
});
const lesson = {
  ...sample,
  title: "A lesson",
  canonicalPath: "/a/lesson",
  instructors: people,
  courseLinked: true,
  isProContent: true,
  freeForever: false,
  duration: 90,
  state: "published",
};
const episode = { ...sample, title: "An episode", canonicalPath: "/show/a" };
it.each([
  course,
  lessonHead(lesson, course),
  publicHead({ ...sample, family: "talk", people }),
  article,
  podcastHead(show),
  podcastHead(episode, show),
  sitePage("FAQ", "Find answers.", "/faq"),
])("validates the $kind graph and breadcrumbs locally", (page) => {
  const html = renderToStaticMarkup(<StructuredData page={page} />);
  expect(html.match(/<script/g)).toHaveLength(1);
  expect(html).not.toMatch(/gravatar|hidden/);
  const {
    "@graph": [site, crumbs, resource],
  } = graph.parse(JSON.parse(html.slice(html.indexOf(">") + 1, -9)));
  expect(site.name).toBe("egghead.io");
  expect(resource.name).toBe(page.title);
  expect(crumbs.itemListElement.map(({ position }) => position)).toEqual(
    crumbs.itemListElement.map((_, i) => i + 1),
  );
  expect(crumbs.itemListElement.at(-1)?.item).toBe(resource.url);
  if (resource["@type"] === "Course") expect(resource).not.toHaveProperty("isAccessibleForFree");
  if (["course", "lesson", "talk", "article"].includes(page.kind))
    expect(resource).toHaveProperty("author", [{ "@type": "Person", name: "A. Writer" }]);
  if (page.kind === "lesson") expect(resource).toHaveProperty("isPartOf.name", course.title);
  if (page.kind === "podcast episode")
    expect(resource).toHaveProperty("partOfSeries.name", show.title);
});

const unlistedCourse = { ...course, title: "Unlisted course", unlisted: true };
const unlistedShow = { ...show, title: "Unlisted show", unlistedForPicture: true };
it.each([
  { page: lessonHead(lesson, unlistedCourse), parent: unlistedCourse, type: "LearningResource" },
  { page: podcastHead(episode, unlistedShow), parent: unlistedShow, type: "PodcastEpisode" },
])(
  "keeps the listed $type but omits its unlisted parent from the head",
  ({ page, parent, type }) => {
    const metadata = pageMetadata(page);
    const html = renderToStaticMarkup(<StructuredData page={page} />);
    const {
      "@graph": [, crumbs, resource],
    } = graph.parse(JSON.parse(html.slice(html.indexOf(">") + 1, -9)));
    const address = "https://egghead.io" + page.canonicalPath;
    expect(metadata.title).toBe(page.title + " | egghead");
    expect(metadata.description).toBe(`A ${page.kind} on egghead.`);
    expect(metadata.openGraph?.images).toEqual([SHARE_PICTURE]);
    expect(metadata.alternates?.canonical).toBe(address);
    expect(metadata.robots).toBeFalsy();
    expect(resource["@type"]).toBe(type);
    expect(resource.url).toBe(address);
    expect(crumbs.itemListElement.map(({ item }) => item)).toEqual([
      "https://egghead.io/",
      address,
    ]);
    expect(resource).not.toHaveProperty("isPartOf");
    expect(resource).not.toHaveProperty("partOfSeries");
    const output = JSON.stringify([metadata, resource, crumbs]);
    expect(output).not.toContain(parent.title);
    // The child's canonical URL still starts with the parent's path.
    expect(output).not.toContain(JSON.stringify("https://egghead.io" + parent.canonicalPath));
  },
);

it("names the home course's page to search engines, and shows the course the visitor is in", () => {
  const open = { title: "This course", canonicalPath: "/this-course" };
  const inTwo = {
    title: "One lesson",
    description: "What it teaches.",
    canonicalPath: "/this-course/one-lesson",
    duration: null,
    instructors: [],
    state: "published",
    courseLinked: true,
    isProContent: true,
    freeForever: false,
  };
  const seen = (originalPath?: string) => {
    const page = lessonHead({ ...inTwo, originalPath }, open);
    const { alternates, openGraph } = pageMetadata(page);
    const html = renderToStaticMarkup(<StructuredData page={page} />);
    const { "@graph": nodes } = z
      .object({ "@graph": z.array(z.looseObject({ "@type": z.string() })) })
      .parse(JSON.parse(html.slice(html.indexOf("{"), html.lastIndexOf("}") + 1)));
    const crumbs = z
      .object({ itemListElement: z.array(z.object({ item: z.string() })) })
      .parse(nodes.find((node) => node["@type"] === "BreadcrumbList"));
    return {
      canonical: alternates?.canonical,
      shared: openGraph?.url,
      page: nodes.at(-1)?.["url"],
      crumbs: crumbs.itemListElement.map(({ item }) => item),
      picture: JSON.stringify(openGraph?.images),
      partOf: nodes.at(-1)?.["isPartOf"],
    };
  };
  const here = "https://egghead.io/this-course/one-lesson";
  const home = "https://egghead.io/home-course/one-lesson";
  const crumbs = ["https://egghead.io/", "https://egghead.io/this-course", here];
  const second = seen("/home-course/one-lesson");
  expect(second).toMatchObject({ canonical: home, shared: home, page: home, crumbs });
  expect(second.picture).toContain("https://egghead.io/api/share/home-course/one-lesson");
  // Which course the original is part of, only the original says.
  expect(second.partOf).toBeUndefined();
  for (const original of [seen(), seen("/this-course/one-lesson")]) {
    expect(original).toMatchObject({ canonical: here, shared: here, page: here, crumbs });
    expect(original.partOf).toMatchObject({ name: "This course", url: crumbs[1] });
  }
});
