import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { z } from "zod";
import { headExcerpt } from "../../src/content/head-excerpt";
import {
  StructuredData,
  courseHead,
  podcastHead,
  publicHead,
  sitePage,
} from "../../src/content/page-head";

it.each([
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

// The schema.org properties we publish, with their domains and ranges.
const text = z.string().min(1);
const url = z.url({ protocol: /^https$/ });
const common = { name: text, url, description: text };
const organization = z.strictObject({ "@type": z.literal("Organization"), name: text, url });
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
        isAccessibleForFree: z.boolean().optional(),
      }),
      z.strictObject({
        "@type": z.literal("Article"),
        ...common,
        author: z.array(z.strictObject({ "@type": z.literal("Person"), name: text })),
        datePublished: z.iso.datetime(),
        dateModified: z.iso.datetime(),
      }),
      z.strictObject({ "@type": z.literal("PodcastSeries"), ...common }),
      z.strictObject({
        "@type": z.literal("PodcastEpisode"),
        ...common,
        partOfSeries: z.strictObject({ "@type": z.literal("PodcastSeries"), name: text, url }),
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
const article = publicHead({
  ...sample,
  family: "article",
  people: [{ name: "A. Writer", image: "https://gravatar.com/hidden" }],
  datePublished: "2024-02-02T00:00:00.000Z",
  dateModified: "2024-02-03T00:00:00.000Z",
});
const course = courseHead({
  ...sample,
  access: "pro",
  instructors: [],
  lessons: [{ freeForever: true }, { freeForever: false }],
});
it.each([
  course,
  article,
  podcastHead(show),
  podcastHead({ ...sample, canonicalPath: "/show/a" }, show),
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
  if (resource["@type"] === "Article") expect(resource.author[0]?.name).toBe("A. Writer");
});
