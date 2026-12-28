// A learning profile opens only through the link its owner shares.
import { createHash, createHmac } from "node:crypto";
import type { Metadata } from "next";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => ({
  connect: vi.fn(),
  image: vi.fn(),
  fetch: vi.fn(),
  user: "learner_1234567890",
  name: "Ada Synthetic",
  picture: null as string | null,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  notFound: () => {
    throw new Error("notFound");
  },
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));
vi.mock("next/og", () => ({ ImageResponse: io.image }));
vi.mock("../../src/db/local-docker", () => ({ createLocalMysqlConnection: io.connect }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => ({ id: io.user, role: "user" }),
}));
vi.mock("../../src/coursebuilder/auth-config", () => ({
  isEmailAuthConfigured: () => true,
  isGithubAuthConfigured: () => false,
  isGithubConnectAvailable: () => false,
}));
vi.mock("../../src/access/evaluate", async (original) => ({
  ...(await original<typeof import("../../src/access/evaluate")>()),
  readAccessEntitlementsForUser: async () => [],
}));
vi.mock("../../src/subscriptions/billing", () => ({ getMemberBilling: async () => null }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamMembershipForUser: async () => null,
  getOwnedTeamSubscription: async () => null,
}));
vi.mock("../../src/app/profile/actions", () => ({
  cancelMembership: vi.fn(),
  connectGithubAccount: vi.fn(),
  disconnectGithubAccount: vi.fn(),
  manageMembership: vi.fn(),
  signOutOfEgghead: vi.fn(),
  updateProfileName: vi.fn(),
}));

import OpenGraphImage from "../../src/app/profile/share/[token]/opengraph-image";
import SharedProfilePage, { generateMetadata } from "../../src/app/profile/share/[token]/page";
import * as profileById from "../../src/app/profile/[publicId]/page";
import ProfilePage from "../../src/app/profile/page";
import { openSharedProfile, sharedProfilePath } from "../../src/profile/share-link";

const KEY = "a1".repeat(32);
const MEMBER = io.user;
const OTHER = "learner_0987654321";
const NOBODY = "learner_5555555555";
const UNDERSCORES = "account_with_underscores_01";
const DASHES = "account-with-dashes-0001";
const PEOPLE = new Set([MEMBER, OTHER, UNDERSCORES, DASHES]);
const NAME = io.name;
const STORED = "https://res.cloudinary.com/demo/image/upload/avatar.png";

const person = (id: string) => ({
  id,
  name: id === MEMBER ? io.name : "Someone Else",
  email: EMAIL,
  image: io.picture,
  createdAt: new Date("2025-02-10T12:00:00Z"),
  githubDisconnected: 0,
});
beforeEach(() => {
  vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", KEY);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://egghead.example.test");
  io.connect.mockReset().mockImplementation(async () => ({
    execute: async (sql: string, values: unknown[]) => {
      const id = values[0];
      if (/FROM egghead_User user\s+WHERE user\.id = \?/.test(sql))
        return [PEOPLE.has(String(id)) ? [person(String(id))] : []];
      return [[]];
    },
    end: async () => undefined,
  }));
  io.image.mockReset();
  io.name = NAME;
  io.picture = STORED;
  io.fetch.mockReset().mockImplementation(async () => new Response(null));
  vi.stubGlobal("fetch", io.fetch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** The token in the link they share. */
function shared(id: string) {
  const path = sharedProfilePath(id);
  if (!path) throw new Error("no shared path");
  return path.slice("/profile/share/".length);
}
const params = (token: string) => ({ params: Promise.resolve({ token }) });

async function html(page: React.ReactNode) {
  const errors: string[] = [];
  const stream = await renderToReadableStream(page, {
    onError: (error) => void errors.push(error instanceof Error ? error.message : String(error)),
  });
  return { html: (await new Response(stream).text()).replaceAll("<!-- -->", ""), errors };
}
const sharedPage = (token: string) =>
  html(SharedProfilePage({ ...params(token), searchParams: Promise.resolve({}) }));

/** Everything the address answers: the page, its head and the preview image. */
async function answer(token: string) {
  const [page, head, image] = await Promise.all([
    sharedPage(token),
    generateMetadata(params(token)),
    OpenGraphImage(params(token)).then(
      () => "an image",
      (error: Error) => error.message,
    ),
  ]);
  return { ...page, head, image };
}
const NOT_FOUND: Metadata = {
  title: "Learner not found | egghead",
  robots: { index: false, follow: false },
};

it("opens the profile with the link its owner shares", async () => {
  const link = shared(MEMBER);
  const opened = await answer(link);
  expect(opened.errors).toEqual([]);
  expect(opened.html).toContain(NAME);
  expect(opened.image).toBe("an image");
  expect(JSON.stringify(io.image.mock.calls[0])).toContain(NAME);
  // Not for search engines. Next adds `og:image`, whose address has the token in it:
  // only who has opened the link gets that.
  expect(opened.head).toEqual({
    title: `${NAME}'s learning profile | egghead`,
    description: "0 egghead lessons and 0 courses completed.",
    robots: { index: false, follow: false },
    openGraph: {
      title: `${NAME}'s learning profile | egghead`,
      description: "0 egghead lessons and 0 courses completed.",
      type: "profile",
    },
  });
  // The id is on the page only as part of the link it was opened with.
  expect(opened.html.replaceAll(link, "")).not.toContain(MEMBER);
});

const cut = (id: string, length: number) => `${mark(id).slice(0, length)}.${id}`;
const flip = (hex: string) => (hex.startsWith("0") ? "1" : "0") + hex.slice(1);
const mark = (id: string) => shared(id).split(".")[0] ?? "";

it("answers the same for every address without a right mark, and reads no database", async () => {
  const wrong = [
    ["no mark", MEMBER],
    ["no mark, nobody", NOBODY],
    ["an empty mark", `.${MEMBER}`],
    ["a wrong mark", `${flip(mark(MEMBER))}.${MEMBER}`],
    ["a wrong mark, nobody", `${flip(mark(NOBODY))}.${NOBODY}`],
    ["the mark of another", `${mark(OTHER)}.${MEMBER}`],
    ["a mark cut short by one", cut(MEMBER, 31)],
    ["half a mark", cut(MEMBER, 16)],
    ["a mark with more in it", `${mark(MEMBER)}0.${MEMBER}`],
    ["the mark last", `${MEMBER}.${mark(MEMBER)}`],
    ["a mark twice", `${mark(MEMBER)}.${shared(MEMBER)}`],
    ["something after the id", `${shared(MEMBER)}.more`],
    ["a mark with a line break", `${shared(MEMBER)}\n`],
    ["a mark in capitals", `${mark(MEMBER).toUpperCase()}.${MEMBER}`],
    ["the id in capitals", `${mark(MEMBER)}.${MEMBER.toUpperCase()}`],
    ["not hex", `${"z".repeat(32)}.${MEMBER}`],
    ["made with the payment key itself", `${rawMark(KEY, MEMBER)}.${MEMBER}`],
    ["made with an empty key", `${rawMark("", MEMBER)}.${MEMBER}`],
  ] as const;
  const answers = await Promise.all(
    wrong.map(async ([what, token]) => ({ what, given: await answer(token) })),
  );
  const [first] = answers;
  expect(first?.given).toMatchObject({
    head: NOT_FOUND,
    image: "notFound",
    errors: ["notFound"],
  });
  for (const { what, given } of answers)
    expect({ what, given }).toEqual({ what, given: first?.given });
  expect(io.connect).not.toHaveBeenCalled();
  expect(io.image).not.toHaveBeenCalled();
});
function rawMark(key: string, id: string) {
  return createHmac("sha256", Buffer.from(key, "hex")).update(id).digest("hex").slice(0, 32);
}

it("has nothing at the address with only an id", () => {
  // No `generateMetadata` either, or anything else that could read by id.
  expect(Object.keys(profileById)).toEqual(["default"]);
  expect(profileById.default).toThrow("notFound");
  expect(io.connect).not.toHaveBeenCalled();
});

it("answers the same for a right mark of an account that is gone", async () => {
  const [gone, unmarked] = await Promise.all([answer(shared(NOBODY)), answer(NOBODY)]);
  expect(gone).toEqual(unmarked);
});

it.each([undefined, "", "a1", "A1".repeat(32), `${KEY}0`])(
  "with %j as the key opens nothing and shares nothing",
  async (key) => {
    const link = shared(MEMBER);
    vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", key);
    const [opened, own] = await Promise.all([answer(link), ownPage()]);
    expect(opened).toMatchObject({ head: NOT_FOUND, image: "notFound", errors: ["notFound"] });
    expect(sharedProfilePath(MEMBER)).toBeNull();
    expect(own.errors).toEqual([]);
    expect(own.html).toContain(NAME);
    expect(own.html).not.toMatch(/View public profile|Copy public link|Public learning profile/);
    expect(own.html).not.toContain(MEMBER);
  },
);
const ownPage = () => html(ProfilePage({ searchParams: Promise.resolve({}) }));

it("shows its owner a link that works", async () => {
  const own = await ownPage();
  expect(own.errors).toEqual([]);
  const href = /<a[^>]*href="\/profile\/share\/([^"]+)"[^>]*>View public profile</.exec(
    own.html,
  )?.[1];
  expect(href).toMatch(new RegExp(`^[a-f0-9]{32}\\.${MEMBER}$`));
  expect(own.html).toContain("Copy public link");
  expect((await sharedPage(href ?? "")).html).toContain(NAME);
});

it.each([UNDERSCORES, DASHES])("opens with an id like %s", async (id) => {
  expect(shared(id)).toMatch(/^[a-f0-9]{32}\./);
  expect((await sharedPage(shared(id))).html).toContain("Someone Else");
  expect((await sharedPage(id)).errors).toEqual(["notFound"]);
});

// What the member's Gravatar address is made from, and looks like.
const EMAIL = "ada@example.test";
const EMAIL_MD5 = createHash("md5").update(EMAIL).digest("hex");
const GRAVATAR = `https://www.gravatar.com/avatar/${EMAIL_MD5}?s=80`;
const FETCHED = `https://res.cloudinary.com/demo/image/fetch/${GRAVATAR}`;

it.each([null, FETCHED, GRAVATAR, GRAVATAR.replace("www.", ""), GRAVATAR.replace("https:", "")])(
  "never sends a Gravatar address to who opens the link, with %j stored",
  async (picture) => {
    io.picture = picture;
    const opened = await answer(shared(MEMBER));
    expect(opened.errors).toEqual([]);
    expect(JSON.stringify(opened)).not.toMatch(/gravatar/i);
    expect(JSON.stringify(opened)).not.toContain(EMAIL_MD5);
    // The initial instead.
    expect(opened.html).toMatch(/<div[^>]*>A<\/div>/);
    // The preview image is drawn here, so it can have the picture.
    expect(JSON.stringify(io.image.mock.calls[0])).toContain(`/avatar/${EMAIL_MD5}`);
    // Their own page keeps it too.
    expect((await ownPage()).html).toContain(EMAIL_MD5);
  },
);

it("shows a picture stored elsewhere", async () => {
  const opened = await answer(shared(MEMBER));
  expect(opened.html).toContain(encodeURIComponent(STORED));
  expect(JSON.stringify(io.image.mock.calls[0])).toContain(STORED);
  expect(io.fetch).not.toHaveBeenCalled();
});

it.each([EMAIL, " Ada@Example.test ", "Ada (ada@example.test)"])(
  "never shows %j as the name",
  async (name) => {
    io.name = name;
    const opened = await answer(shared(MEMBER));
    expect(opened.errors).toEqual([]);
    expect(opened.html).toContain("Egghead learner");
    expect(opened.head.title).toBe("Egghead learner's learning profile | egghead");
    const drawn = JSON.stringify(io.image.mock.calls[0]);
    expect(drawn).toContain("Egghead learner");
    for (const text of [JSON.stringify(opened), drawn]) expect(text).not.toMatch(/@example/i);
  },
);

it("gives each profile and each key a mark of its own", () => {
  // Fixed: a change here makes every link members have shared stop working.
  expect(shared(MEMBER)).toBe(FIXED);
  expect(mark(OTHER)).not.toBe(mark(MEMBER));
  expect(openSharedProfile(shared(MEMBER))).toBe(MEMBER);
  const before = shared(MEMBER);
  vi.stubEnv("SUBSCRIPTION_BUILDER_HMAC_KEY", "b2".repeat(32));
  expect(shared(MEMBER)).not.toBe(before);
  expect(openSharedProfile(before)).toBeNull();
});
// HKDF-SHA256 (no salt, "profile-share-v1"), then HMAC-SHA256 of the id, 16 bytes.
const FIXED = "a11991dc7636b81ab5edd0cc14e22cc9.learner_1234567890";
