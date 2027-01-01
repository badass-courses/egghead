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

/** Each finished at the same moment, just now if nobody says. */
const finished = (ids: readonly string[], finishedAt = new Date()) =>
  ids.map((resourceId) => ({ resourceId, finishedAt }));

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
  it("are these seven, on the progress table only", async () => {
    const { PROGRESS_READS, PROGRESS_WRITES } = await load();
    const all = { ...PROGRESS_READS, ...PROGRESS_WRITES };
    expect(Object.keys(all)).toEqual([
      "row",
      "countCompleted",
      "complete",
      "completeAt",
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
      "7c68deb7c4f3a343f7ba9c7f812c48e579e0a5770decf2f74c7cff59bec2a81f",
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
        // The login's limit, see `createPool`.
        stream: expect.any(Function),
      },
    ]);
  });

  it.each([
    ["the progress login in the marketing list's", login("progress")],
    ["a name that can't be decoded in the marketing list's", login("abc%zz")],
    ["no address in the marketing list's", "typo"],
  ])("isn't stopped by %s", async (_what, url) => {
    const { completeResourceForUser } = await load({ MARKETING_LIST_DATABASE_URL: url });
    await expect(completeResourceForUser(save)).rejects.toThrow("no database in this test");
    expect(driver.asked.map(({ user }) => user)).toEqual(["progress"]);
  });

  it("isn't stopped by a typo in another login", async () => {
    const { completeResourceForUser } = await load({ GRANT_WRITER_DATABASE_URL: login("abc%zz") });
    await expect(completeResourceForUser(save)).rejects.toThrow("no database in this test");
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
    ["the grant map login", { GRANT_MAP_PROVISION_DATABASE_URL: login("progress") }],
    ["the grant smoke login", { GRANT_PS_SMOKE_DATABASE_URL: login("progress") }],
    ["the renewal login", { RENEWAL_DATABASE_URL: login("progress") }],
    ["the renewal reader", { RENEWAL_READER_DATABASE_URL: login("progress") }],
    ["the Stripe shadow login", { STRIPE_SHADOW_DATABASE_URL: login("progress") }],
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

const deadlock = Object.assign(new Error("Deadlock found"), { errno: 1213 });
describe("a failed save", () => {
  const save = { userId: "u", resourceId: "lesson", source: "test" };
  const lessons = { userId: "u", resources: finished(["b", "a", "c"]), source: "test" };

  /** A pool whose steps answer as told, by step and by how often it was sent. */
  function database(answer: (step: string, nth: number) => unknown) {
    const calls: string[] = [];
    const step = async (name: string) => {
      calls.push(name);
      return answer(name, calls.filter((call) => call === name).length);
    };
    driver.open = () => ({
      pool: { on: () => {} },
      getConnection: async () => ({
        beginTransaction: () => step("begin"),
        execute: (_sql: string, values: string[]) => step(`write ${values[1]}`),
        commit: () => step("commit"),
        rollback: () => step("rollback"),
        destroy: () => calls.push("destroy"),
        release: () => calls.push("release"),
      }),
    });
    return calls;
  }

  it.each([true, false])(
    "rolls back and keeps the first error (rollback works: %s)",
    async (ok) => {
      const calls = database((step) => {
        if (step === "write lesson") throw new Error("write failed");
        if (step === "rollback" && !ok) throw new Error("rollback failed");
      });
      const { completeResourceForUser } = await load();
      await expect(completeResourceForUser(save)).rejects.toThrow("write failed");
      const end = ["rollback", ...(ok ? [] : ["destroy"]), "release"];
      expect(calls).toEqual(["begin", "write lesson", ...end]);
    },
  );

  it("sends nothing after the first lesson that fails", async () => {
    const calls = database((step) => {
      if (step === "write a") throw new Error("write failed");
    });
    const { completeNewResourcesForUser } = await load();
    await expect(completeNewResourcesForUser(lessons)).rejects.toThrow("write failed");
    expect(calls).toEqual(["begin", "write a", "rollback", "release"]);
  });

  it("never commits when the code misses a failure", async () => {
    const calls = database((step) => {
      if (step === "write a") throw new Error("write failed");
    });
    const { progressTransaction } = await load();
    await expect(
      progressTransaction(({ write }) => write("complete", ["u", "a", "{}"]).catch(() => 0)),
    ).rejects.toThrow("write failed");
    expect(calls).toEqual(["begin", "write a", "rollback", "release"]);
  });

  it("sends no write still waiting when the code throws", async () => {
    const calls = database(() => [{ affectedRows: 1 }]);
    const { progressTransaction } = await load();
    let waiting: Promise<unknown>[] = [];
    await expect(
      progressTransaction(async ({ write }) => {
        waiting = ["a", "b"].map((lesson) => write("complete", ["u", lesson, "{}"]));
        throw new Error("changed its mind");
      }),
    ).rejects.toThrow("changed its mind");
    await expect(waiting[1]).rejects.toThrow("The progress transaction has ended");
    expect(calls).toEqual(["begin", "write a", "rollback", "release"]);
  });

  it("sends no write made after the commit", async () => {
    const calls = database(() => [{ affectedRows: 1 }]);
    const { progressTransaction } = await load();
    const write = await progressTransaction(async (transaction) => transaction.write);
    await expect(write("complete", ["u", "late", "{}"])).rejects.toThrow(
      "The progress transaction has ended",
    );
    expect(calls).toEqual(["begin", "commit", "release"]);
  });

  it.each([1, 2])("runs again once after a deadlock (deadlocks: %s)", async (deadlocks) => {
    const calls = database((step, nth) => {
      if (step === "write a" && nth <= deadlocks) throw deadlock;
      return [{ affectedRows: 1 }];
    });
    const { completeNewResourcesForUser } = await load();
    const saved = completeNewResourcesForUser(lessons);
    const ended = ["begin", "write a", "rollback", "release"];
    if (deadlocks === 1) {
      await saved;
      const all = ["begin", "write a", "write b", "write c", "commit", "release"];
      expect(calls).toEqual([...ended, ...all]);
    } else {
      await expect(saved).rejects.toThrow("Deadlock found");
      expect(calls).toEqual([...ended, ...ended]);
    }
  });

  it.each(["begin", "write lesson", "commit", "rollback"])(
    "drops the connection when the database never answers: %s",
    async (stuck) => {
      const calls = database((step) => {
        if (step === stuck) return new Promise(() => {});
        if (step === "write lesson" && stuck === "rollback") throw new Error("write failed");
        return [[{ affectedRows: 1 }]];
      });
      const { completeResourceForUser } = await load();
      vi.useFakeTimers();
      try {
        const saved = expect(completeResourceForUser(save)).rejects.toThrow(
          stuck === "rollback" ? "write failed" : "The progress database took too long",
        );
        await vi.advanceTimersByTimeAsync(4_999);
        expect(calls).not.toContain("destroy");
        await vi.advanceTimersByTimeAsync(1);
        await saved;
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(calls).toContain("destroy");
      expect(calls.at(-1)).toBe("release");
    },
  );
});

/** Real MySQL, as `import.test.ts` uses it, in a database of its own. */
const testDatabaseUrl = process.env["PROGRESS_IMPORT_TEST_DATABASE_URL"];
describe.skipIf(!testDatabaseUrl)("on real MySQL, with a login limited to these columns", () => {
  const DATABASE = "progress_writer_test";
  let admin: mysql.Connection;
  let limited: mysql.Pool;
  /** The options the code asks for, but on this server and as the limited login. */
  let here: (options?: PoolOptions) => mysql.Pool;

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
    const local = { ...server, user: "progress_writer", password: "synthetic", database: DATABASE };
    here = ({ ssl: _ssl, ...options } = {}) =>
      real.createPool({ ...options, ...local, timezone: options.timezone ?? "local" });
    limited = here({ timezone: "Z" });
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

    const done = await code.syncCourseProgressForUser(course);
    expect(done).toMatchObject({ completed: true, reviewSubmitted: false });
    expect(await code.saveCourseReviewForUser(review)).toMatchObject({ status: "saved" });
    expect(await code.syncCourseProgressForUser(course)).toEqual({
      ...done,
      reviewSubmitted: true,
    });

    // Lessons saved unasked finish a course the same way, and keep its review.
    await code.completeCourseIfFinished(course);
    expect(await code.syncCourseProgressForUser(course)).toEqual({
      ...done,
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
    const resources = finished(["a", "x".repeat(192)]);
    await expect(
      code.completeNewResourcesForUser({ userId: "me", resources, source: "claim" }),
    ).rejects.toThrow("Data too long");
    expect(await stored()).toEqual([]);
  });

  it("finishes a course once every lesson is watched, and never takes that away", async () => {
    const code = await load();
    const course = { userId: "me", courseId: "course", lessonIds: ["a", "b"] };
    const watch = (resourceId: string) =>
      code.completeNewResourcesForUser({
        userId: "me",
        resources: finished([resourceId]),
        source: "claim",
      });
    await watch("a");
    await code.completeCourseIfFinished(course);
    await code.completeCourseIfFinished({ ...course, lessonIds: [] });
    expect((await stored()).map((row) => row["resourceId"])).toEqual(["a"]);

    await watch("b");
    await code.completeCourseIfFinished(course);
    const done = await stored();
    expect(done[2]).toMatchObject({ resourceId: "course", completedAt: expect.any(Date) });

    // The course has gained a lesson they haven't watched.
    await code.completeCourseIfFinished({ ...course, lessonIds: ["a", "b", "new"] });
    expect(await stored()).toEqual(done);

    // Old enough, and with a source of its own, that any change to the row would show.
    await admin.query(
      `UPDATE egghead_ResourceProgress SET updatedAt = '2020-01-01', completedAt = '2020-01-01',
        fields = JSON_OBJECT('source', 'kept') WHERE resourceId = 'course'`,
    );
    const wholeRows = async () => {
      const [rows] = await admin.query<RowDataPacket[]>(
        "SELECT * FROM egghead_ResourceProgress ORDER BY resourceId",
      );
      return rows;
    };
    const before = await wholeRows();
    await code.completeCourseIfFinished(course);
    await code.completeCourseIfFinished(course);
    expect(await wholeRows()).toEqual(before);

    // One that was finished and then wasn't can be finished again.
    await admin.query(
      "UPDATE egghead_ResourceProgress SET completedAt = NULL WHERE resourceId = 'course'",
    );
    await code.completeCourseIfFinished(course);
    expect((await stored())[2]).toMatchObject({ completedAt: expect.any(Date) });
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

    const resources = finished(["watched", "undone", "z-new"]);
    const claim = { userId: "me", resources, source: "claim" };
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

  it("keeps when each lesson was finished, and dates the course by the last one", async () => {
    const code = await load();
    const day = 86_400_000;
    const now = Date.now();
    const [older, newer] = [new Date(now - 3 * day + 7), new Date(now - 2 * day + 123)];
    const course = { userId: "me", courseId: "course", lessonIds: ["a", "b"] };
    const resources = [
      ...finished(["b"], older),
      ...finished(["a"], newer),
      ...finished(["ahead"], new Date(now + day)),
    ];
    await code.completeNewResourcesForUser({ userId: "me", resources, source: "claim" });
    // The course was finished once and then wasn't, and has a review.
    await admin.query(
      `INSERT INTO egghead_ResourceProgress (userId, resourceId, fields, updatedAt)
        VALUES ('me', 'course', '{"review":{"rating":6}}', '2020-01-01')`,
    );
    await code.completeCourseIfFinished(course);

    const [rows] = await admin.query<RowDataPacket[]>(
      "SELECT resourceId, completedAt, updatedAt, fields FROM egghead_ResourceProgress ORDER BY resourceId",
    );
    const at = Object.fromEntries(rows.map((row) => [row["resourceId"], row["completedAt"]]));
    expect(at).toMatchObject({ a: newer, b: older, course: newer });
    // A time the database hasn't reached is the time of saving.
    expect(at["ahead"]).toEqual(rows.find((row) => row["resourceId"] === "ahead")?.["updatedAt"]);
    for (const row of rows) expect(row["updatedAt"].getTime()).toBeGreaterThanOrEqual(now - 1_000);
    expect(rows[3]?.["fields"]).toMatchObject({
      source: "all_lessons_completed",
      review: { rating: 6 },
    });

    // The member's own click still counts from now.
    await admin.query("DELETE FROM egghead_ResourceProgress WHERE resourceId = 'course'");
    const clicked = await code.syncCourseProgressForUser(course);
    expect(Date.parse(clicked.completedAt ?? "")).toBeGreaterThanOrEqual(now - 1_000);
  });

  it("runs again when MySQL ends one of two saves that wait on each other", async () => {
    const code = await load();
    const deadlocks = async () => {
      const [rows] = await admin.query<RowDataPacket[]>(
        "SELECT count FROM information_schema.INNODB_METRICS WHERE name = 'lock_deadlocks'",
      );
      return Number(rows[0]?.["count"]);
    };
    const before = await deadlocks();
    const other = await limited.getConnection();
    try {
      // MySQL ends the lighter transaction, so the other one has more rows.
      await other.beginTransaction();
      const insert = `INSERT INTO egghead_ResourceProgress (userId, resourceId) VALUES (?, ?)`;
      const rows = Array.from({ length: 20 }, (_, index) => ["other", `row-${index}`]);
      await Promise.all([...rows, ["me", "b"]].map((row) => other.execute(insert, row)));

      const lessons = { userId: "me", resources: finished(["a", "b", "c"]), source: "both" };
      const tries = vi.spyOn(limited, "getConnection");
      const saved = code.completeNewResourcesForUser(lessons);
      await vi.waitFor(async () => {
        const [waits] = await admin.query<RowDataPacket[]>(
          `SELECT 1 FROM performance_schema.data_lock_waits
            JOIN performance_schema.data_locks ON ENGINE_LOCK_ID = REQUESTING_ENGINE_LOCK_ID
            WHERE OBJECT_SCHEMA = '${DATABASE}'`,
        );
        expect(waits).not.toEqual([]);
      });
      await other.execute(insert, ["me", "a"]);
      await other.rollback();
      await saved;
      expect(tries).toHaveBeenCalledTimes(2);
      tries.mockRestore();
    } finally {
      other.destroy();
    }
    expect((await stored()).map((row) => row["resourceId"])).toEqual(["a", "b", "c"]);
    // Another suite on this server could add one of its own.
    expect(await deadlocks()).toBeGreaterThan(before);
  });

  it("gives up on a save that is stuck, keeps none of it and stays usable", async () => {
    const code = await load();
    const other = await limited.getConnection();
    const lessons = { userId: "me", resources: finished(["a", "b"]), source: "both" };
    try {
      await other.beginTransaction();
      await other.execute(
        "INSERT INTO egghead_ResourceProgress (userId, resourceId) VALUES ('me', 'b')",
      );
      await expect(code.completeNewResourcesForUser(lessons)).rejects.toThrow("took too long");
      await other.rollback();
    } finally {
      other.destroy();
    }
    // The server notices the dropped connection, and "a" goes with it. This
    // read waits until nobody holds a lock on this member's rows.
    const [kept] = await admin.query<RowDataPacket[]>(
      "SELECT resourceId FROM egghead_ResourceProgress WHERE userId = 'me' FOR UPDATE",
    );
    expect(kept).toEqual([]);
    await code.completeNewResourcesForUser(lessons);
    expect(await stored()).toHaveLength(2);
  }, 20_000);

  it("reports a failure when the answer to a commit is lost, and a second save is safe", async () => {
    const code = await load();
    let lose = true;
    driver.open = () => ({
      pool: { on: () => {} },
      getConnection: async () => {
        const connection = await limited.getConnection();
        const commit = connection.commit.bind(connection);
        connection.commit = async () => {
          await commit();
          if (!lose) return;
          lose = false;
          connection.destroy();
          throw new Error("Connection lost");
        };
        return connection;
      },
    });
    const save = { userId: "me", resourceId: "a", source: "test" };
    await expect(code.completeResourceForUser(save)).rejects.toThrow("Connection lost");
    const [first] = await stored();
    expect(first?.["completedAt"]).toBeInstanceOf(Date);
    await code.completeResourceForUser(save);
    expect(await stored()).toEqual([first]);
  });

  it("saves the moment, in a process on Indian time", async () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    expect(new Date().getTimezoneOffset()).toBe(-330);
    const { completeResourceForUser } = await load();
    const pools: mysql.Pool[] = [];
    driver.open = (options) => {
      const pool = here(options);
      pools.push(pool);
      return pool;
    };
    try {
      const before = Date.now() - 1_000;
      const save = { userId: "me", resourceId: "a", source: "test" };
      const { state } = await completeResourceForUser(save);
      const at = new Date(state.completedAt ?? 0).getTime();
      expect(at).toBeGreaterThan(before);
      expect(at).toBeLessThan(Date.now() + 1_000);
      const zone = await pools[0]?.query<RowDataPacket[]>("SELECT @@session.time_zone AS zone");
      expect(zone?.[0]).toEqual([{ zone: "+00:00" }]);
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
    }
  });
});
