import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ connection: vi.fn() }));
vi.mock("./cached", () => ({
  proFeedXml: vi.fn(async () => "<rss>pro</rss>"),
  courseFeedXml: vi.fn(async () => "<rss>course</rss>"),
  playlistFeedXml: vi.fn(async () => "<rss>playlist</rss>"),
  instructorFeedXml: vi.fn(async () => "<rss>instructor</rss>"),
}));
vi.mock("./token-store", () => ({
  mysqlFeedTokenStore: { findByTokenSha256: vi.fn() },
  mysqlFeedMembership: vi.fn(),
}));
vi.mock("./token", () => ({ authenticateFeedRequest: vi.fn() }));

import { connection } from "next/server";

import { GET as courseFeed } from "../app/courses/[course]/course_feed/route";
import { GET as instructorFeed } from "../app/instructors/[id]/feed/route";
import { GET as proFeed } from "../app/lessons/pro_feed/route";
import { GET as playlistFeed } from "../app/playlists/[id]/playlist_feed/route";
import { courseFeedXml, instructorFeedXml, playlistFeedXml, proFeedXml } from "./cached";
import { authenticateFeedRequest } from "./token";

const routes = [
  {
    path: "/lessons/pro_feed",
    get: (request: Request) => proFeed(request),
    render: proFeedXml,
    xml: "pro",
  },
  {
    path: "/courses/example/course_feed",
    get: (request: Request) =>
      courseFeed(request, { params: Promise.resolve({ course: "example" }) }),
    render: courseFeedXml,
    xml: "course",
  },
  {
    path: "/playlists/example/playlist_feed",
    get: (request: Request) =>
      playlistFeed(request, { params: Promise.resolve({ id: "example" }) }),
    render: playlistFeedXml,
    xml: "playlist",
  },
  {
    path: "/instructors/example/feed",
    get: (request: Request) =>
      instructorFeed(request, { params: Promise.resolve({ id: "example" }) }),
    render: instructorFeedXml,
    xml: "instructor",
  },
];
const requestFor = (host: string, path: string, method = "GET") =>
  new Request(`https://${host}${path}?tech=react&user_token=fake`, {
    method,
    headers: { host, "x-forwarded-host": "app.egghead.io" },
  });

describe("member feed host isolation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  for (const route of routes) {
    it(`${route.path} allows anonymous downloads in free mode without token or membership reads`, async () => {
      vi.stubEnv("EGGHEAD_FREE_MODE", "1");
      const response = await route.get(new Request(`https://egghead.io${route.path}`));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(`<rss>${route.xml}</rss>`);
      expect(authenticateFeedRequest).not.toHaveBeenCalled();
      // Preserve private caching even when old URLs still carry credentials.
      expect(response.headers.get("cache-control")).toBe("private, max-age=900");
    });

    it(`${route.path} retires only the legacy host before auth, connection or rendering`, async () => {
      await Promise.all(
        ["GET", "HEAD"].map(async (method) => {
          const response = await route.get(requestFor("app.egghead.io", route.path, method));
          expect(response.status).toBe(410);
          expect(response.body).toBeNull();
          expect(response.headers.get("cache-control")).toBe("no-store");
        }),
      );
      expect(connection).not.toHaveBeenCalled();
      expect(authenticateFeedRequest).not.toHaveBeenCalled();
      expect(route.render).not.toHaveBeenCalled();
    });

    for (const host of ["beta.egghead.io", "egghead.io", "unrelated.example"]) {
      it(`${route.path} keeps authenticated RSS and refusals on ${host} despite forwarded host`, async () => {
        vi.mocked(authenticateFeedRequest).mockResolvedValue({
          ok: false,
          status: 403,
          reason: "missing_credentials",
        });
        const refused = await route.get(requestFor(host, route.path));
        expect(refused.status).toBe(403);
        expect(route.render).not.toHaveBeenCalled();
        vi.mocked(authenticateFeedRequest).mockResolvedValue({ ok: true, userId: "test-user" });
        const response = await route.get(requestFor(host, route.path));
        expect(response.status).toBe(200);
        expect(await response.text()).toBe(`<rss>${route.xml}</rss>`);
        expect(response.headers.get("cache-control")).toBe("private, max-age=900");
        expect(connection).toHaveBeenCalledTimes(2);
        expect(authenticateFeedRequest).toHaveBeenCalledTimes(2);
        expect(route.render).toHaveBeenCalledOnce();
        expect(route.render).toHaveBeenCalledWith(route.xml === "pro" ? "react" : "example");
      });
    }
  }
});
