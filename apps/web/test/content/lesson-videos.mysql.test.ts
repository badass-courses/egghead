import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysql from "mysql2/promise";
import { isValidElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runImport } from "../../../../scripts/rails-lesson-videos-import";
import RootContentPage from "../../src/app/[slug]/page";
import LessonEmbedPage from "../../src/app/lessons/[slug]/embed/page";
import { getLessonById, type LessonForPage } from "../../src/content/lesson";
import { LessonAccessExperience, LessonPlayerExperience } from "../../src/content/lesson-page";

// Supply request context only. Both routes, access decisions, lesson SQL and
// gated playback SQL run against the imported live-schema fixtures.
const viewer = vi.hoisted(() => ({ member: false }));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../src/coursebuilder/current-user", () => ({
  getCurrentUser: async () => (viewer.member ? { id: "member" } : null),
  getCurrentUserFromRequest: async () => ({
    user: viewer.member ? { id: "member" } : null,
    contentAccess: { granted: viewer.member },
  }),
}));
vi.mock("../../src/progress/anonymous-lesson-progress", () => ({
  ANONYMOUS_LESSON_LIMIT: 3,
  anonymousLessonAccess: async () => ({ canWatch: true }),
}));
vi.mock("../../src/content/lesson-progress-read", () => ({
  getLessonProgressSnapshot: async () => ({}),
}));

const fixtures = Array.from({ length: 8 }, (_, i) => {
  const host = i < 4 ? "mux" : "old";
  const playback = "SyntheticVideo".repeat(3) + i;
  const slug = `synthetic-route-${i}`;
  const hls =
    host === "mux"
      ? `https://stream.mux.com/${playback}.m3u8`
      : `https://d2c5owlt6rorc3.cloudfront.net/synthetic/${slug}.m3u8`;
  return {
    source: { railsId: 920000000 + i, slug, pro: i % 4 >= 2, host, hls, duration: 60 },
    playback,
    count: i % 2 ? 3 : 1,
  };
});

// Follow the route's access slot through the real server components down to
// the props Next would hand to the client player, without starting a browser.
async function routeOutput(page: typeof LessonEmbedPage | typeof RootContentPage, slug: string) {
  const tree = await page({ params: Promise.resolve({ slug }) });
  if (!isValidElement<{ accessComponent: unknown; lesson: LessonForPage }>(tree))
    throw new Error("Expected a lesson page");
  const access = tree.props.accessComponent;
  if (!isValidElement<{ lesson: LessonForPage }>(access) || access.type !== LessonAccessExperience)
    throw new Error("Missing lesson access slot");
  const provider = await LessonAccessExperience(access.props);
  const [player] = provider.props.children;
  if (!isValidElement<{ lesson: LessonForPage }>(player) || player.type !== LessonPlayerExperience)
    throw new Error("Missing lesson player");
  const rendered = await LessonPlayerExperience(player.props);
  return {
    shell: JSON.stringify(tree.props.lesson),
    player: JSON.stringify(rendered, (_key, value: unknown) =>
      isValidElement(value) ? value.props : value,
    ),
  };
}

const testUrl = process.env["VIDEO_MYSQL_TEST_URL"];
describe.skipIf(!testUrl)("imported lesson playback", () => {
  beforeAll(async () => {
    const url = new URL(testUrl ?? "");
    if (
      url.protocol !== "mysql:" ||
      url.hostname !== "127.0.0.1" ||
      url.search ||
      url.pathname !== "/lesson_videos_test"
    )
      throw new Error("Require disposable loopback lesson_videos_test");
    vi.stubEnv("DATABASE_URL", url.href);
    vi.stubEnv("EGGHEAD_FREE_MODE", "0");
    const db = await mysql.createConnection(url.href);
    const dir = await mkdtemp(join(tmpdir(), "video-routes-"));
    try {
      await db.query(
        "INSERT INTO egghead_User (id,name,email) VALUES ('route-owner','Owner','route@example.invalid')",
      );
      await db.query("INSERT INTO egghead_ContentResource (id,type,createdById,fields) VALUES ?", [
        fixtures.flatMap(({ source, count }) =>
          Array.from({ length: count }, (_, i) => [
            source.slug + i,
            i === 1 ? "post" : "lesson",
            "route-owner",
            JSON.stringify({
              slug: source.slug,
              postType: "lesson",
              state: "published",
              isProContent: source.pro,
              ...(i === 0
                ? { legacyRailsLessonId: source.railsId }
                : i === 1
                  ? { eggheadLessonId: source.railsId }
                  : {}),
            }),
          ]),
        ),
      ]);
      const path = join(dir, "source.json");
      await writeFile(path, JSON.stringify(fixtures.map((row) => row.source)));
      const args = ["--source", path, "--created-by", "route-owner"];
      const dry = await runImport(args);
      const result = await runImport([
        ...args,
        "--apply",
        "--expect-plan",
        dry.planSha256,
        "--confirm-database",
        "lesson_videos_test",
      ]);
      expect(result.failed).toBe(false);
    } finally {
      await db.end();
      await rm(dir, { recursive: true });
    }
  });

  for (const { source, count, playback } of fixtures) {
    for (const member of [false, true]) {
      it(`${source.host} / ${source.pro ? "paid" : "free"} / ${count} parent rows on page and embed / member=${member}`, async () => {
        const rows = await Promise.all(
          Array.from({ length: count }, (_, i) => getLessonById(source.slug + i)),
        );
        for (const row of rows) {
          expect(row?.hasVideo).toBe(true);
          expect(row?.videoResourceId).toBe(`rails-lesson-video-${source.railsId}`);
        }
        const marker = source.host === "mux" ? playback : source.hls;
        viewer.member = member;
        const outputs = await Promise.all(
          [RootContentPage, LessonEmbedPage].map((page) => routeOutput(page, source.slug)),
        );
        for (const output of outputs) {
          expect(output.shell.includes(marker)).toBe(false);
          expect(output.player.includes(marker)).toBe(member || !source.pro);
          expect(output.player.includes('"playbackId"')).toBe(
            source.host === "mux" && (member || !source.pro),
          );
          expect(output.player.includes('"videoState":"gated"')).toBe(source.pro && !member);
        }
      });
    }
  }
});
