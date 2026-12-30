// MySQL 8.4. Runs in `pnpm listing:mysql-test`, on the same disposable database with the
// live schema. The table comes from its migration and is dropped again.
//
// The script that fills the list, and the site's own reader on what it wrote.
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysql, { type RowDataPacket } from "mysql2/promise";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { readRows, run } from "../../../../scripts/old-addresses";
import type * as ImportDb from "../../src/progress/import-db";
import { oldAddressTarget } from "../../src/content/old-address";

vi.mock("next/cache", () => ({ cacheLife: vi.fn(), cacheTag: vi.fn() }));
const opened = vi.hoisted(() => ({ look: vi.fn() }));
vi.mock("../../src/progress/import-db", async (original) => {
  const real = await original<typeof ImportDb>();
  return {
    ...real,
    openUtcConnection: async (...args: Parameters<typeof real.openUtcConnection>) => {
      const connection = await real.openUtcConnection(...args);
      opened.look(connection);
      return connection;
    },
  };
});

const testUrl = process.env["LISTING_MYSQL_TEST_URL"];
const migration = new URL("../../src/content/migrations/0001-old-address.sql", import.meta.url);
let db: mysql.Connection;
let database: string;
let folder: string;

const text = (rows: Record<string, string>) =>
  Object.entries(rows)
    .map((row) => row.join("\t") + "\n")
    .join("");
function file(name: string, rows: Record<string, string>) {
  const path = join(folder, name);
  writeFileSync(path, text(rows));
  return path;
}
async function table() {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT source, target FROM egghead_OldAddress ORDER BY source",
  );
  return Object.fromEntries(rows.map((row) => [row["source"], row["target"]]));
}
const planOf = async (...files: string[]) => (await run(files)).planSha256;
const apply = (plan: string, ...files: string[]) =>
  run([...files, "--apply", "--expect-plan", plan, "--confirm-database", database]);
/** Dry run, then the same with everything it asks for. */
async function load(...files: string[]) {
  const { planSha256, remove } = await run(files);
  return apply(planSha256, ...files, "--expect-remove", String(remove));
}

const names = { "/courses/old-course": "/new-course", "/lessons/old-lesson": "/new-lesson~abc12" };
const links = { "/s/abc12": "/new-course/new-lesson", "/s/zz123": "/q/react" };

describe("a file with one wrong line", () => {
  const good = "/lessons/a\t/new-a\n";
  it.each([
    ["Not two columns: file 1, line 2", [good + "/lessons/b\n"]],
    ["Not two columns: file 1, line 2", [good + "/lessons/b\t/new-b\tcut\n"]],
    ["Not two columns: file 1, line 2", [good + "\n"]],
    ["Not an old address: file 1, line 2", [good + "/lessons/\t/new-b\n"]],
    ["Not an old address: file 1, line 1", ["/lessons/A\t/new-a\n"]],
    ["Not a path on this site: file 1, line 2", [good + "/lessons/b\t//example.test\n"]],
    ["Not a path on this site: file 1, line 2", [good + "/lessons/b\thttps://egghead.io/b\n"]],
    ["Not a path on this site: file 1, line 1", ["/lessons/a\t/new-a\r\n"]],
    ["Not a path on this site: file 1, line 2", [good + "/lessons/b\t/s/abc12\n"]],
    ["The same old address twice: file 1, line 1 and file 2, line 1", [good, good]],
    ["Leads to another old address: file 2, line 1", [good, "/s/abc12\t/lessons/a\n"]],
    ["Leads to another old address: file 1, line 1", ["/lessons/a\t/lessons/a\n"]],
    ["Leads to another old address: file 1, line 1", ["/courses/a\t/talks/a\n/lessons/a\t/b\n"]],
    [
      "Leads to another old address: file 1, line 1",
      ["/lessons/a\t/talks/b\n/lessons/b\t/talks/a\n"],
    ],
    ["File 1 ends in the middle of a line", [good + "/lessons/b\t/new"]],
  ])("is refused as a whole: %s", (message, files) => {
    expect(() => readRows(files)).toThrow(new Error(message));
  });
});

it("a lesson that became a talk of the same name is a good line", () => {
  const rows = { "/lessons/a": "/talks/a", "/lessons/older-a": "/talks/b" };
  expect(Object.fromEntries(readRows([text(rows)]))).toEqual(rows);
});

describe.skipIf(!testUrl)("with a database", () => {
  beforeAll(async () => {
    database = new URL(testUrl ?? "").pathname.slice(1);
    db = await mysql.createConnection(testUrl ?? "");
  });
  afterAll(async () => {
    await db.end();
  });
  beforeEach(async () => {
    vi.stubEnv("DATABASE_URL", testUrl ?? "");
    vi.stubEnv("EGGHEAD_RUNTIME", "local");
    await db.query("DROP TABLE IF EXISTS egghead_OldAddress");
    await db.query(readFileSync(migration, "utf8"));
    folder = mkdtempSync(join(tmpdir(), "old-addresses-"));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await db.query("DROP TABLE IF EXISTS egghead_OldAddress");
    await rm(folder, { recursive: true });
  });

  describe("the script", () => {
    it("only looks without --apply", async () => {
      const report = await run([file("names.tsv", names), file("links.tsv", links)]);
      expect(report).toMatchObject({
        mode: "dry-run",
        database,
        inTable: 0,
        inFiles: 4,
        add: 4,
        change: 0,
        remove: 0,
        toHomeOrSearch: 1,
      });
      expect(await table()).toEqual({});
      expect(readdirSync(folder).toSorted()).toEqual(["links.tsv", "names.tsv"]);
    });

    it("makes the table hold what the files say, and the saved file undoes it", async () => {
      const first = [file("names.tsv", names), file("links.tsv", links)];
      const before = await load(...first);
      expect(await table()).toEqual({ ...names, ...links });

      const next = file("next.tsv", {
        "/courses/old-course": "/newer-course",
        "/lessons/other": "/",
        "/s/abc12": "/new-course/new-lesson",
      });
      expect(await run([next])).toMatchObject({ inTable: 4, add: 1, change: 1, remove: 2 });
      const done = await load(next);
      expect(await table()).toEqual({
        "/courses/old-course": "/newer-course",
        "/lessons/other": "/",
        "/s/abc12": "/new-course/new-lesson",
      });

      if (!("saved" in done) || !("saved" in before)) throw new Error("no saved file");
      expect(statSync(done.saved).mode & 0o777).toBe(0o600);
      await load(done.saved);
      expect(await table()).toEqual({ ...names, ...links });
      await load(before.saved);
      expect(await table()).toEqual({});

      // Once more after the undo: the same plan, and the file it saved is still there.
      await apply(before.planSha256, ...first);
      expect(await table()).toEqual({ ...names, ...links });
    });

    it("does nothing the second time", async () => {
      const source = file("names.tsv", names);
      await apply(await planOf(source), source);
      expect(await run([source])).toMatchObject({ add: 0, change: 0, remove: 0 });
    });

    it("writes and removes more rows than fit in one statement", async () => {
      const many = Object.fromEntries(
        Array.from({ length: 1201 }, (_, n) => [`/s/a${1000 + n}`, `/lesson-${n}`]),
      );
      const source = file("many.tsv", many);
      await apply(await planOf(source), source);
      expect(await table()).toEqual(many);
      const none = file("none.tsv", {});
      expect(await run([none])).toMatchObject({ remove: 1201 });
      await load(none);
      expect(await table()).toEqual({});
    });

    it("refuses a plan when a row or the file changed since", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      await db.query("INSERT INTO egghead_OldAddress VALUES ('/s/other', '/other')");
      await expect(apply(plan, source)).rejects.toThrow("changed since that plan");
      await db.query("DELETE FROM egghead_OldAddress");
      writeFileSync(source, text({ ...names, "/s/newer": "/new" }));
      await expect(apply(plan, source)).rejects.toThrow("changed since that plan");
      expect(await table()).toEqual({});
    });

    it("never overwrites another file with what the table held", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      file(`names.tsv.before-${plan.slice(0, 12)}.tsv`, links);
      await expect(apply(plan, source)).rejects.toThrow("holds something else");
      expect(await table()).toEqual({});
    });

    it("writes nothing when it can't save what the table held", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      chmodSync(folder, 0o500);
      try {
        await expect(apply(plan, source)).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        chmodSync(folder, 0o700);
      }
      expect(await table()).toEqual({});
    });

    it("needs the plan, the name of the database and an approval", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      await expect(run([source, "--apply"])).rejects.toThrow("set of three");
      await expect(run([source, "--expect-plan", plan])).rejects.toThrow("set of three");
      await expect(
        run([source, "--apply", "--expect-plan", plan, "--confirm-database", "another"]),
      ).rejects.toThrow("the database you confirmed");
      vi.stubEnv("EGGHEAD_RUNTIME", "production");
      vi.stubEnv("DATABASE_URL", "mysql://name:secret@aws.connect.psdb.cloud/egghead");
      await expect(apply(plan, source)).rejects.toThrow("Writing isn't approved");
      expect(await table()).toEqual({});
    });

    it("wants the number of rows that go away", async () => {
      const both = [file("names.tsv", names), file("links.tsv", links)];
      await load(...both);
      const forgot = file("names.tsv", names);
      const plan = await planOf(forgot);
      await expect(apply(plan, forgot)).rejects.toThrow("This removes 2 rows. Is a file missing?");
      await expect(apply(plan, forgot, "--expect-remove", "3")).rejects.toThrow("removes 2 rows");
      expect(await table()).toEqual({ ...names, ...links });
      await apply(plan, forgot, "--expect-remove", "2");
      expect(await table()).toEqual(names);
    });

    it("says before it writes when the undo wouldn't load", async () => {
      const source = file("names.tsv", names);
      expect(await run([source])).toMatchObject({
        undo: "what the table holds now can be loaded again",
      });
      await db.query(
        "INSERT INTO egghead_OldAddress VALUES ('/lessons/a', '/b'), ('/lessons/by-hand', '/Not A Path')",
      );
      expect(await run([source])).toMatchObject({
        mode: "dry-run",
        undo: "NO: what the table holds now can't be loaded again. In the saved file: Not a path on this site: file 1, line 2",
      });
    });

    it("has another plan for another server or user", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      const other = new URL(testUrl ?? "");
      other.hostname = other.hostname === "127.0.0.1" ? "localhost" : "127.0.0.1";
      vi.stubEnv("DATABASE_URL", other.href);
      await expect(apply(plan, source)).rejects.toThrow("changed since that plan");
      expect(await table()).toEqual({});
    });

    it("names the saved file when it stops in the middle", async () => {
      await load(file("names.tsv", names));
      const next = file("next.tsv", { ...names, ...links, "/s/last1": "/x" });
      const plan = await planOf(next);
      await db.query("ALTER TABLE egghead_OldAddress ADD CHECK (target <> '/x')");
      const stopped = await apply(plan, next).catch((error: unknown) => error);
      const saved = `${next}.before-${plan.slice(0, 12)}.tsv`;
      expect(String(stopped)).toContain(
        `Failed (ER_CHECK_CONSTRAINT_VIOLATED). Part of it may be written. What the table held before is in ${saved}`,
      );
      expect(readFileSync(saved, "utf8")).toBe(text(names));
    });

    it("names the saved file when the connection breaks", async () => {
      const source = file("names.tsv", names);
      const plan = await planOf(source);
      opened.look.mockImplementationOnce((connection: mysql.Connection) => {
        const query = connection.query.bind(connection);
        vi.spyOn(connection, "query").mockImplementation((...args: Parameters<typeof query>) => {
          if (JSON.stringify(args).includes("INSERT INTO")) connection.destroy();
          return query(...args);
        });
        vi.spyOn(connection, "end").mockRejectedValue(new Error("closed already"));
      });
      await expect(apply(plan, source)).rejects.toThrow(
        `What the table held before is in ${source}.before-`,
      );
    });
  });

  describe("the site", () => {
    it("reads what the script wrote", async () => {
      const source = file("both.tsv", { ...names, ...links });
      await apply(await planOf(source), source);
      expect(await oldAddressTarget("/lessons/old-lesson")).toBe("/new-lesson~abc12");
      expect(await oldAddressTarget("/s/abc12")).toBe("/new-course/new-lesson");
      expect(await oldAddressTarget("/s/abc1")).toBeNull();
    });

    it("has no answer, and no error, without the table", async () => {
      const warn = vi.spyOn(console, "warn").mockReturnValue();
      await db.query("DROP TABLE egghead_OldAddress");
      expect(await oldAddressTarget("/lessons/old-lesson")).toBeNull();
      expect(warn).toHaveBeenCalledWith("[egghead-content] warning=old-address-unread");
    });
  });
});
