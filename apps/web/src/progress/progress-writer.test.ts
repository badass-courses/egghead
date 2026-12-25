import { createHash } from "node:crypto";
import type { PoolOptions, RowDataPacket } from "mysql2";
import mysql from "mysql2/promise";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { WEB_PROJECT } from "../subscriptions/production";

/** The pool the code asks for is recorded; `open` decides what it gets. */
const driver = vi.hoisted(() => ({
  asked: new Array<PoolOptions>(),
  open: (_options: PoolOptions): unknown => undefined,
}));
vi.mock("mysql2/promise", async (importOriginal) => {
  const real = await importOriginal<typeof import("mysql2/promise")>();
  const createPool = (options: PoolOptions) => {
    driver.asked.push(options);
    return driver.open(options);
  };
  return { ...real, default: { ...real, createPool } };
});

const HOST = "synthetic.connect.psdb.cloud";
const login = (user: string, database = "egghead", host = HOST) =>
  `mysql://${user}:synthetic-password@${host}/${database}?sslaccept=strict`;
const LIVE = {
  EGGHEAD_RUNTIME: "production",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_ID: WEB_PROJECT,
  DATABASE_URL: login("reader"),
  AUTH_DATABASE_URL: login("auth"),
  PROGRESS_WRITER_DATABASE_URL: login("progress"),
};

/** A fresh copy of the code: the pool is kept for the life of the module. */
async function load(env: Record<string, string | undefined> = {}) {
  for (const [name, value] of Object.entries({ ...LIVE, ...env })) vi.stubEnv(name, value);
  vi.resetModules();
  return {
    ...(await import("./progress-writer")),
    ...(await import("./resource-progress")),
    ...(await import("./course-progress")),
  };
}

beforeEach(() => {
  driver.asked.length = 0;
  driver.open = () => {
    throw new Error("no database in this test");
  };
});
afterEach(() => vi.unstubAllEnvs());

describe("the statements", () => {
  it("are these six, on the progress table only", async () => {
    const { PROGRESS_READS, PROGRESS_WRITES } = await load();
    const all = { ...PROGRESS_READS, ...PROGRESS_WRITES };
    expect(Object.keys(all)).toEqual([
      "row",
      "countCompleted",
      "complete",
      "completeIfNew",
      "uncomplete",
      "review",
    ]);
    for (const sql of Object.values(all)) {
      expect(sql.match(/egghead_\w+/g)).toEqual(["egghead_ResourceProgress"]);
      expect(sql).not.toMatch(/\b(?:DELETE|DROP|ALTER|TRUNCATE|REPLACE|JOIN|UNION)\b|;/i);
    }
    // A changed statement needs a reviewer's eye, so it fails here first.
    const text = Object.values(all).map((sql) => sql.replaceAll(/\s+/g, " ").trim());
    expect(createHash("sha256").update(text.join("\n")).digest("hex")).toBe(
      "14d469f51961e6b593cd6c791dabba8fcd5399a67a54f9c121cd28535eb122d4",
    );
  });
});

describe("the login", () => {
  const save = { userId: "u", resourceId: "lesson", source: "lesson_progress_control" as const };

  it("opens the live primary with its own name", async () => {
    const { completeResourceForUser } = await load();
    await expect(completeResourceForUser(save)).rejects.toThrow("no database in this test");
    expect(driver.asked).toEqual([
      {
        host: HOST,
        port: 3306,
        user: "progress",
        password: "synthetic-password",
        database: "@primary",
        ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
        timezone: "Z",
        connectionLimit: 4,
        connectTimeout: 5_000,
        queueLimit: 50,
        multipleStatements: false,
      },
    ]);
  });

  it.each([
    ["no login", { PROGRESS_WRITER_DATABASE_URL: undefined }],
    ["not a URL", { PROGRESS_WRITER_DATABASE_URL: "synthetic-password" }],
    ["no password", { PROGRESS_WRITER_DATABASE_URL: `mysql://progress@${HOST}/egghead` }],
    ["another database", { PROGRESS_WRITER_DATABASE_URL: login("progress", "other") }],
    [
      "another host",
      { PROGRESS_WRITER_DATABASE_URL: login("progress", "egghead", "other.connect.psdb.cloud") },
    ],
    ["a local host", { PROGRESS_WRITER_DATABASE_URL: login("progress", "egghead", "127.0.0.1") }],
    ["the reader's login", { PROGRESS_WRITER_DATABASE_URL: login("reader") }],
    ["the sign-in login", { PROGRESS_WRITER_DATABASE_URL: login("auth") }],
    ["the membership login", { SUBSCRIPTION_WRITER_DATABASE_URL: login("progress") }],
    ["the grant login", { GRANT_WRITER_DATABASE_URL: login("progress") }],
    ["the renewal login", { RENEWAL_DATABASE_URL: login("progress") }],
    ["a preview", { VERCEL_ENV: "preview" }],
    ["another project", { VERCEL_PROJECT_ID: "prj_other" }],
    ["read-only mode", { EGGHEAD_DB_READ_ONLY: "session" }],
    ["beta", { EGGHEAD_RUNTIME: "beta", EGGHEAD_BETA_DB_APPROVED: "true" }],
  ])("is refused, and nothing else is tried: %s", async (_why, env) => {
    const code = await load(env);
    const course = { userId: "u", courseId: "course" };
    const refused = "Progress writer configuration is unavailable";
    await expect(code.completeResourceForUser(save)).rejects.toThrow(new Error(refused));
    await expect(code.uncompleteResourceForUser(save)).rejects.toThrow(new Error(refused));
    await expect(
      code.syncCourseProgressForUser({ ...course, lessonIds: ["lesson"] }),
    ).rejects.toThrow(new Error(refused));
    await expect(
      code.saveCourseReviewForUser({ ...course, rating: 7, comment: "" }),
    ).rejects.toThrow(new Error(refused));
    expect(driver.asked).toEqual([]);
  });
});

describe("a failed save", () => {
  it.each([true, false])(
    "rolls back and keeps the first error (rollback works: %s)",
    async (ok) => {
      const calls: string[] = [];
      const step = (name: string) => async () => void calls.push(name);
      driver.open = () => ({
        pool: { on: () => {} },
        getConnection: async () => ({
          beginTransaction: step("begin"),
          execute: async () => {
            throw new Error("write failed");
          },
          commit: step("commit"),
          rollback: async () => {
            calls.push("rollback");
            if (!ok) throw new Error("rollback failed");
          },
          destroy: () => calls.push("destroy"),
          release: () => calls.push("release"),
        }),
      });
      const { completeResourceForUser } = await load();
      await expect(
        completeResourceForUser({ userId: "u", resourceId: "lesson", source: "test" }),
      ).rejects.toThrow("write failed");
      expect(calls).toEqual(["begin", "rollback", ...(ok ? [] : ["destroy"]), "release"]);
    },
  );
});

/** Real MySQL, as `import.test.ts` uses it, in a database of its own. */
const testDatabaseUrl = process.env["PROGRESS_IMPORT_TEST_DATABASE_URL"];
describe.skipIf(!testDatabaseUrl)("on real MySQL, with a login limited to these columns", () => {
  const DATABASE = "progress_writer_test";
  let admin: mysql.Connection;
  let limited: mysql.Pool;

  beforeAll(async () => {
    const url = new URL(testDatabaseUrl ?? "");
    if (!["127.0.0.1", "localhost"].includes(url.hostname))
      throw new Error("PROGRESS_IMPORT_TEST_DATABASE_URL must be local");
    const server = { host: url.hostname, port: Number(url.port || "3306"), timezone: "Z" };
    admin = await mysql.createConnection({
      ...server,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    });
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
    await admin.query(`USE ${DATABASE}`);
    await admin.query(`CREATE TABLE egghead_ResourceProgress (
      userId varchar(191) NOT NULL, resourceId varchar(191) NOT NULL,
      completedAt timestamp(3) NULL, fields json NULL,
      createdAt timestamp(3) NULL, updatedAt timestamp(3) NULL,
      PRIMARY KEY (userId, resourceId))`);
    await admin.query("DROP USER IF EXISTS 'progress_writer'@'%'");
    await admin.query("CREATE USER 'progress_writer'@'%' IDENTIFIED BY 'synthetic'");
    await admin.query(`GRANT SELECT (userId, resourceId, completedAt, fields),
      INSERT (userId, resourceId, completedAt, fields, createdAt, updatedAt),
      UPDATE (completedAt, fields, updatedAt)
      ON ${DATABASE}.egghead_ResourceProgress TO 'progress_writer'@'%'`);
    const real = await vi.importActual<typeof import("mysql2/promise")>("mysql2/promise");
    limited = real.createPool({
      ...server,
      user: "progress_writer",
      password: "synthetic",
      database: DATABASE,
    });
  });
  beforeEach(async () => {
    driver.open = () => limited;
    await admin.query("DELETE FROM egghead_ResourceProgress");
  });
  afterAll(async () => {
    await limited?.end();
    await admin?.query("DROP USER IF EXISTS 'progress_writer'@'%'");
    await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin?.end();
  });

  async function stored(userId = "me") {
    const [rows] = await admin.query<RowDataPacket[]>(
      "SELECT resourceId, completedAt, fields FROM egghead_ResourceProgress WHERE userId = ? ORDER BY resourceId",
      [userId],
    );
    return rows;
  }

  it("saves a lesson, its course and a review, and takes them back", async () => {
    const code = await load();
    const source = "lesson_progress_control" as const;
    const course = { userId: "me", courseId: "course", lessonIds: ["a", "b", "a", ""] };
    const review = { userId: "me", courseId: "course", rating: 6, comment: "Good 🥚" };

    expect(await code.saveCourseReviewForUser(review)).toMatchObject({
      status: "missing_progress",
    });
    const first = await code.completeResourceForUser({ userId: "me", resourceId: "a", source });
    expect(first.state).toMatchObject({ exists: true, completed: true, source });
    expect(await code.syncCourseProgressForUser(course)).toEqual({
      completed: false,
      completedAt: null,
      reviewSubmitted: false,
    });
    // Someone else's lesson never counts for this member.
    await code.completeResourceForUser({ userId: "other", resourceId: "b", source });
    expect(await code.syncCourseProgressForUser(course)).toMatchObject({ completed: false });

    await code.completeResourceForUser({ userId: "me", resourceId: "b", source });
    const again = await code.completeResourceForUser({ userId: "me", resourceId: "a", source });
    expect(again.state.completedAt).toBe(first.state.completedAt);

    const finished = await code.syncCourseProgressForUser(course);
    expect(finished).toMatchObject({ completed: true, reviewSubmitted: false });
    expect(await code.saveCourseReviewForUser(review)).toMatchObject({ status: "saved" });
    expect(await code.syncCourseProgressForUser(course)).toEqual({
      ...finished,
      reviewSubmitted: true,
    });

    const undone = await code.uncompleteResourceForUser({ userId: "me", resourceId: "a", source });
    expect(undone.state).toMatchObject({ exists: true, completed: false });
    expect(await code.syncCourseProgressForUser(course)).toEqual({
      completed: false,
      completedAt: null,
      reviewSubmitted: true,
    });
    expect(await code.saveCourseReviewForUser(review)).toMatchObject({
      status: "course_incomplete",
    });
    expect(await stored()).toEqual([
      { resourceId: "a", completedAt: null, fields: { source, localOnly: true } },
      {
        resourceId: "b",
        completedAt: expect.any(Date),
        fields: { source, localOnly: true },
      },
      {
        resourceId: "course",
        completedAt: null,
        fields: {
          source: "course_lessons_incomplete",
          localOnly: true,
          review: { rating: 6, comment: "Good 🥚", submittedAt: expect.any(String) },
        },
      },
    ]);
    expect(await stored("other")).toHaveLength(1);
  });

  it("keeps none of several lessons when one of them fails", async () => {
    const code = await load();
    const resourceIds = ["a", "x".repeat(192)];
    await expect(
      code.completeNewResourcesForUser({ userId: "me", resourceIds, source: "claim" }),
    ).rejects.toThrow("Data too long");
    expect(await stored()).toEqual([]);
  });

  it("adds lessons watched signed out, and leaves every row already there", async () => {
    const code = await load();
    const source = "lesson_progress_control" as const;
    await code.completeResourceForUser({ userId: "me", resourceId: "watched", source });
    await code.completeResourceForUser({ userId: "me", resourceId: "undone", source });
    await code.uncompleteResourceForUser({ userId: "me", resourceId: "undone", source });
    // Old enough that any change to these rows would show.
    await admin.query(
      `UPDATE egghead_ResourceProgress SET updatedAt = '2020-01-01',
        completedAt = IF(completedAt IS NULL, NULL, '2020-01-01')`,
    );
    const everything = async () => {
      const [rows] = await admin.query<RowDataPacket[]>(
        "SELECT * FROM egghead_ResourceProgress ORDER BY resourceId",
      );
      return rows;
    };
    const before = await everything();

    const claim = { userId: "me", resourceIds: ["watched", "undone", "z-new"], source: "claim" };
    await code.completeNewResourcesForUser(claim);
    const after = await everything();
    expect(after.slice(0, 2)).toEqual(before);
    expect(after.slice(2)).toMatchObject([
      { resourceId: "z-new", completedAt: expect.any(Date), fields: { source: "claim" } },
    ]);
    // Again changes nothing at all.
    await code.completeNewResourcesForUser(claim);
    expect(await everything()).toEqual(after);
  });

  it("saves the moment, whatever this process's time zone", async () => {
    const { completeResourceForUser } = await load();
    const before = Date.now() - 1_000;
    const { state } = await completeResourceForUser({
      userId: "me",
      resourceId: "a",
      source: "test",
    });
    const at = new Date(state.completedAt ?? 0).getTime();
    expect(at).toBeGreaterThan(before);
    expect(at).toBeLessThan(Date.now() + 1_000);
  });
});
