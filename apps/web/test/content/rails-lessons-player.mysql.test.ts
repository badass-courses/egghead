import { rm } from "node:fs/promises";
import mysql, { type RowDataPacket } from "mysql2/promise";
import * as React from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixture, fixtureUrl, prepare } from "../../../../scripts/rails-lessons-fixture";
import { getLessonBySlug } from "../../src/content/lesson";
import { LessonPlayerExperience } from "../../src/content/lesson-page";
import { getLessonVideoTranscript } from "../../src/content/lesson-transcript";

// Supply only the framework request context and session identity. The page,
// current-user lookup, entitlement SQL, access decision and playback read run intact.
const viewer = vi.hoisted(() => ({ id: "" }));
vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => new Map(),
}));
vi.mock("../../src/server/auth", () => ({
  auth: async () => (viewer.id ? { user: { id: viewer.id } } : null),
}));

const paid = fixture(100);
const free = fixture(101, "free");
const testUrl = process.env["LESSONS_IMPORT_MYSQL_URL"];
describe.skipIf(!testUrl)("imported retired lessons in the page and embed player", () => {
  let batch: Awaited<ReturnType<typeof prepare>>;
  beforeAll(async () => {
    const url = fixtureUrl();
    vi.stubGlobal("React", React);
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    vi.stubEnv("EGGHEAD_FREE_MODE", "0");
    const db = await mysql.createConnection(url);
    try {
      await db.query(
        "INSERT INTO egghead_User (id,email) VALUES ('player-creator','player@example.invalid')",
      );
      await db.query(`INSERT INTO egghead_Entitlement (id, entitlementType, userId, sourceType, sourceId)
        VALUES ('example-grant', 'egghead_all_access_subscription', 'sample-member', 'subscription', 'sample-source')`);
    } finally {
      await db.end();
    }
    batch = await prepare([paid, free], "player-creator");
    const result = await batch.run("--apply");
    expect(result.actions.map((item) => item.action)).toEqual(["inserted", "inserted"]);
  });
  afterAll(async () => {
    if (batch) {
      const result = await batch.run("--undo");
      expect(result.actions.map((item) => item.action)).toEqual(["removed", "removed"]);
      await rm(batch.dir, { recursive: true });
      const db = await mysql.createConnection(fixtureUrl());
      try {
        await db.query("DELETE FROM egghead_Entitlement WHERE id='example-grant'");
        await db.query("DELETE FROM egghead_User WHERE id='player-creator'");
      } finally {
        await db.end();
      }
    }
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  async function player(row: typeof paid, userId: string) {
    viewer.id = userId;
    const lesson = await getLessonBySlug(row.slug);
    if (!lesson) throw new Error("Missing imported lesson");
    expect(lesson.state).toBe("retired");
    expect(lesson.isProContent).toBe(row.isPro);
    expect(lesson.freeForever).toBe(!row.isPro);
    const db = await mysql.createConnection(fixtureUrl());
    try {
      const [rows] = await db.execute<RowDataPacket[]>(
        "SELECT fields->>'$.visibility' AS visibility FROM egghead_ContentResource WHERE id = ?",
        [lesson.id],
      );
      expect(rows[0]?.["visibility"]).toBe(row.isPro ? "pro" : "public");
    } finally {
      await db.end();
    }
    expect(lesson.hasVideo).toBe(true);
    expect(lesson.hasTranscript).toBe(true);
    expect(await getLessonVideoTranscript(lesson.id)).toBe(row.transcript);
    expect(JSON.stringify(lesson)).not.toContain(row.video.muxPlaybackId);
    const result = await LessonPlayerExperience({ lesson });
    // React component definitions can be circular. Only props reach the viewer.
    return JSON.stringify(result, (_key, value: unknown) =>
      React.isValidElement(value) ? value.props : value,
    );
  }

  it.each(["", "sample-unpaid"])("withholds unsigned playback without a grant (%s)", async (id) => {
    const result = await player(paid, id);
    expect(result).toContain('"videoState":"gated"');
    expect(result).not.toContain(paid.video.muxPlaybackId);
    expect(result).not.toContain("mux.com");
  });

  it("gives a paid member the Pro video", async () => {
    expect(await player(paid, "sample-member")).toContain(
      `"playbackId":"${paid.video.muxPlaybackId}"`,
    );
  });

  it("gives a signed-out viewer the free video", async () => {
    expect(await player(free, "")).toContain(`"playbackId":"${free.video.muxPlaybackId}"`);
  });
});
