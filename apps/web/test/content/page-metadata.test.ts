// What every page tells search engines: its title, its one address, or to stay out.
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Metadata } from "next";
import { describe, expect, it, vi } from "vitest";

import { finishedTags, cardTags } from "./finished-tags";
import { GET as getPicture } from "../../src/app/api/share/[[...path]]/route";

const published = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("../../src/content/share-card", () => ({ drawCard: async () => new ArrayBuffer(1) }));
vi.mock("../../src/content/read-page-head", () => ({ readPageHead: async () => null }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  connection: async () => undefined,
}));
vi.mock("../../src/workshops/catalog", () => ({
  getPublishedWorkshop: published,
  getWorkshopOffer: vi.fn(),
  listUpcomingWorkshops: vi.fn(),
}));
vi.mock("next/font/google", () => ({ Nunito: () => ({}), Caveat: () => ({}) }));
vi.mock("../../src/server/self-service-sign-in", () => ({ signInEmailAction: vi.fn() }));
vi.mock("../../src/server/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

const app = fileURLToPath(new URL("../../src/app/", import.meta.url));

/** Anyone can find these. One address each, whatever is added to it. */
const PUBLIC = [
  "/",
  "/blog",
  "/campaigns",
  "/case-studies",
  "/code-of-conduct",
  "/contact",
  "/courses",
  "/faq",
  "/lessons",
  "/podcasts",
  "/pricing",
  "/privacy",
  "/success-stories",
  "/talks",
  "/workshops",
];

/** These take their title and address from what they show. */
const FROM_CONTENT = [
  "/[slug]",
  "/[slug]/[entry]",
  "/campaigns/[slug]",
  "/case-studies/[slug]",
  "/courses/[course]",
  "/lessons/[slug]",
  "/lessons/[slug]/embed",
  "/podcasts/[slug]",
  "/profile/share/[token]",
  "/q/[[...all]]",
  "/success-stories/[slug]",
  "/talks/[slug]",
  "/workshops/[id]",
];

/** These only redirect. */
const REDIRECTS = ["/blog/[slug]"];

/** Nothing is here. */
const EMPTY = ["/profile/[publicId]"];

/** Someone's own pages, steps of a sign-in or a purchase, and local tools. */
const PRIVATE = [
  "/account-ownership-transfer",
  "/check-your-email",
  "/checkout/support",
  "/confirm/forever",
  "/gifts/claim",
  "/invoices",
  "/local/membership",
  "/local/workshops",
  "/local/workshops/[id]",
  "/login",
  "/logout",
  "/pricing/check-email",
  "/pricing/forever",
  "/profile",
  "/profile/progress",
  "/signin/link",
  "/signup/checkout",
  "/signup/thanks",
  "/team",
  "/team/invite/[token]",
  "/team/invite/[token]/join",
  "/thanks/subscription",
  "/workshop/claude-code/invoice/[chargeId]",
  "/workshop/cursor/invoice/[chargeId]",
  "/workshop/invoice/[chargeId]",
  "/workshops/[id]/thanks",
];

type Page = { metadata?: Metadata; generateMetadata?: unknown };
const load = (route: string): Promise<Page> => import(path.join(app, route, "page.tsx"));

it("every page is in one of the lists", () => {
  const pages = readdirSync(app, { recursive: true, encoding: "utf8" })
    .filter((file) => path.basename(file) === "page.tsx")
    .map((file) => path.join("/", path.dirname(file)));
  expect([...PUBLIC, ...FROM_CONTENT, ...REDIRECTS, ...EMPTY, ...PRIVATE].toSorted()).toEqual(
    pages.toSorted(),
  );
});

// Every page without its own would get them, the private ones too.
it("the layout around all pages says nothing about search or sharing and names no address", async () => {
  const { metadata } = await import("../../src/app/layout");
  expect(metadata).not.toHaveProperty("robots");
  expect(metadata).not.toHaveProperty("alternates");
  expect(metadata).not.toHaveProperty("openGraph");
  expect(metadata).not.toHaveProperty("twitter");
});

describe("a public page has a title, a description and an address of its own", async () => {
  const { metadata: general } = await import("../../src/app/layout");
  const pages = await Promise.all(
    PUBLIC.map(async (route) => ({ route, metadata: (await load(route)).metadata })),
  );
  it.each(pages)("$route", ({ route, metadata }) => {
    expect(metadata?.title).toMatch(/egghead/);
    expect(metadata?.title).not.toBe(general.title);
    expect(metadata?.description).toEqual(expect.any(String));
    expect(metadata?.description).not.toBe(general.description);
    expect(metadata?.alternates?.canonical).toBe(`https://egghead.io${route}`);
    expect(metadata?.robots).toBeUndefined();
    expect(metadata?.openGraph?.url).toBe(`https://egghead.io${route}`);
    expect(metadata?.openGraph?.siteName).toBe("egghead.io");
    expect(metadata?.twitter?.site).toBe("@eggheadio");
    expect(general.metadataBase?.toString()).toBe("https://egghead.io/");
  });
  it.each(pages)("serves the picture advertised by $route", async ({ route, metadata }) => {
    const tags = await finishedTags(general, metadata ?? {});
    const image = tags["og:image"];
    expect(image).toBe("https://egghead.io/api/share" + (route === "/" ? "" : route));
    expect(tags["twitter:image"]).toBe(image);
    const request = new Request(image ?? "");
    const parts = new URL(request.url).pathname.split("/").slice(3);
    const response = await getPicture(request, { params: Promise.resolve({ path: parts }) });
    expect(response.status).toBe(200);
  });
  it.each(["title", "description"] as const)("no two have the same %s", (name) => {
    expect(new Set(pages.map(({ metadata }) => metadata?.[name])).size).toBe(PUBLIC.length);
  });
});

// Always the canonical address: a shared plan or coupon would look like everyone's price.
it.each([
  ["/pricing", "Membership pricing"],
  ["/workshops", "Workshops"],
])("a shared %s shows egghead's picture and its own words", async (route, title) => {
  const page = await load(route);
  expect(page.generateMetadata).toBeUndefined();
  const { metadata: layout } = await import("../../src/app/layout");
  const description = page.metadata?.description;
  const address = `https://egghead.io${route}`;
  expect(await finishedTags(layout, page.metadata ?? {})).toEqual({
    title: `${title} | egghead`,
    description,
    canonical: address,
    "og:title": title,
    "og:description": description,
    "og:url": address,
    "og:type": "website",
    "twitter:title": title,
    "twitter:description": description,
    ...cardTags(route, title),
  });
});

it.each(FROM_CONTENT)("%s takes its title from what it shows", async (route) => {
  expect((await load(route)).generateMetadata).toEqual(expect.any(Function));
});

// Nothing here is made from the address: it can hold someone's one-time code.
it.each(PRIVATE)("%s stays out of search and names no address", async (route) => {
  const { metadata, generateMetadata } = await load(route);
  expect(generateMetadata).toBeUndefined();
  expect(metadata?.title).toMatch(/. \| egghead$/);
  expect(metadata?.robots).toEqual({ index: false, follow: false });
  expect(metadata).not.toHaveProperty("alternates");
  expect(metadata).not.toHaveProperty("openGraph");
  expect(metadata).not.toHaveProperty("twitter");
});

const workshopMetadata = async (id: string): Promise<Metadata> => {
  const { generateMetadata } = await import("../../src/app/workshops/[id]/page");
  return generateMetadata({ params: Promise.resolve({ id }) });
};

describe("a workshop", () => {
  it("has its own title, description and address", async () => {
    published.mockResolvedValue({
      id: "workshop~a b",
      fields: { title: "A workshop", description: "What it's about." },
    });
    const metadata = await workshopMetadata("workshop~a b");
    expect(metadata.robots).toBeUndefined();
    expect(metadata).toMatchObject({
      openGraph: {
        siteName: "egghead.io",
        title: "A workshop",
        url: "https://egghead.io/workshops/workshop~a%20b",
        images: [{ url: "https://egghead.io/api/share/workshops/workshop~a%20b" }],
      },
      twitter: { site: "@eggheadio" },
      title: "A workshop | egghead",
      description: "What it's about.",
      alternates: { canonical: "https://egghead.io/workshops/workshop~a%20b" },
    });
  });

  it("names no address when there is none", async () => {
    published.mockResolvedValue(null);
    expect(await workshopMetadata("nope")).toEqual({ title: "Workshop not found | egghead" });
  });
});
