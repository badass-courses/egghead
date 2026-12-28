import { Client } from "pg";
import { afterAll, beforeAll, expect, describe, it, vi } from "vitest";

/**
 * The statements that write a lesson and a course to Rails, on a real Postgres:
 * a save in which nobody chose the access has to leave it as it is there.
 */

// Opt in with RAILS_ACCESS_TEST_PG_URL pointing at a local *_test database.
const pgUrl = process.env["RAILS_ACCESS_TEST_PG_URL"];
if (pgUrl) {
  const url = new URL(pgUrl);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/\w+_test$/.test(url.pathname))
    throw new Error("RAILS_ACCESS_TEST_PG_URL must point to a local *_test database");
}

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: vi.fn() }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: vi.fn() } }));
vi.mock("@/lib/posts/read", () => ({ getPost: vi.fn() }));
vi.mock("@/lib/egghead/auth", () => ({ getEggheadUserProfile: vi.fn() }));
vi.mock("@/db/eggheadPostgres", () => ({ eggheadPgQuery: mocks.query }));

const { createEggheadLesson, updateEggheadLesson } = await import("@/lib/egghead/lesson");
const { createEggheadCourse, updateEggheadPlaylist } = await import("@/lib/egghead/course");

const saved = {
  title: "New title",
  slug: "new-title~abc",
  guid: "abc",
  state: "published",
  visibilityState: "indexed",
};

describe.skipIf(!pgUrl)("who may watch, in Rails", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client(pgUrl);
    await client.connect();
    mocks.query.mockImplementation((sql: string, values: unknown[]) => client.query(sql, values));
    // The columns these statements use, as in Rails' own schema.
    await client.query(`
      CREATE SCHEMA builder_access;
      SET search_path TO builder_access;
      CREATE TABLE lessons (
        id serial PRIMARY KEY, title varchar, slug varchar, guid varchar, summary text,
        state varchar, visibility_state varchar DEFAULT 'hidden', duration integer,
        current_video_hls_url varchar, instructor_id integer, resource_type varchar,
        created_at timestamp,
        published boolean DEFAULT false, published_at timestamp, updated_at timestamp,
        is_pro_content boolean DEFAULT false, free_forever boolean DEFAULT false
      );
      CREATE TABLE playlists (
        id serial PRIMARY KEY, title varchar NOT NULL, slug varchar, guid varchar,
        shared_id varchar, summary text, owner_id integer NOT NULL,
        state varchar DEFAULT 'new', visibility_state varchar DEFAULT 'hidden', access_state text,
        published_at timestamp, created_at timestamp, updated_at timestamp
      )`);
  });

  afterAll(async () => {
    await client?.query("DROP SCHEMA IF EXISTS builder_access CASCADE");
    await client?.end();
  });

  const row = async (table: "lessons" | "playlists", columns: string, id: number) =>
    (await client.query(`SELECT title, ${columns} FROM ${table} WHERE id = $1`, [id])).rows[0];

  it.each([
    [true, false],
    [false, true],
    [false, false],
    [null, null],
  ])("a lesson with is_pro_content %s and free_forever %s", async (is_pro_content, free_forever) => {
    const made = await client.query(
      "INSERT INTO lessons (state, is_pro_content, free_forever) VALUES ('published', $1, $2) RETURNING id",
      [is_pro_content, free_forever],
    );
    const eggheadLessonId: number = made.rows[0].id;
    const save = async (access?: boolean) => {
      await updateEggheadLesson({ ...saved, eggheadLessonId, duration: 1, published: true, access });
      return row("lessons", "is_pro_content, free_forever", eggheadLessonId);
    };
    expect(await save()).toEqual({ title: "New title", is_pro_content, free_forever });
    expect(await save(true)).toMatchObject({ is_pro_content: true, free_forever: false });
    expect(await save(false)).toMatchObject({ is_pro_content: false, free_forever: true });
    expect(await save()).toMatchObject({ is_pro_content: false, free_forever: true });
  });

  it("a new lesson is paid", async () => {
    const id = await createEggheadLesson({
      title: "A lesson",
      slug: "a-lesson~abc",
      guid: "abc",
      instructorId: 5,
    });
    expect(await row("lessons", "is_pro_content, free_forever", id)).toEqual({
      title: "A lesson",
      is_pro_content: true,
      free_forever: false,
    });
  });

  it("a course: paid when it's made, then what was chosen", async () => {
    const { id: eggheadPlaylistId } = await createEggheadCourse({
      title: "A course",
      guid: "abc",
      ownerId: 7,
    });
    const access = () => row("playlists", "access_state", eggheadPlaylistId);
    expect(await access()).toEqual({ title: "A course", access_state: "pro" });
    await updateEggheadPlaylist({ ...saved, eggheadPlaylistId });
    expect(await access()).toEqual({ title: "New title", access_state: "pro" });
    await updateEggheadPlaylist({ ...saved, eggheadPlaylistId, accessState: "free" });
    expect(await access()).toEqual({ title: "New title", access_state: "free" });
    await updateEggheadPlaylist({ ...saved, eggheadPlaylistId });
    expect(await access()).toEqual({ title: "New title", access_state: "free" });
  });
});
