import { createHmac } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mysqlSuppressionLookup } from "../access/erasure-suppression";
import { createEggheadMysqlConnection } from "../db/local-docker";
import { assertFeedSourceHmacs, importBatch, runLegacyFeedTokenImport } from "./token-import-run";
import { parseLegacyFeedTokenExport } from "./token-import";
import {
  emptyProgressImportReceipt,
  importProgressBatch,
  UnmappedContentTally,
} from "../progress/import";
import type { CbContentCatalog } from "../progress/import-catalog";

const fixture = vi.hoisted(() => {
  const hashes: string[] = [];
  const lifts: Record<string, unknown>[] = [];
  /** What the write transaction finds, when it isn't what the plan read. */
  const liftsAtWrite: Record<string, unknown>[] | null = null;
  const users: Record<string, unknown>[] = [];
  return {
    source: "rails-source@example.test",
    target: "cb-target@example.test",
    hashes,
    lifts,
    liftsAtWrite: liftsAtWrite as Record<string, unknown>[] | null,
    users,
    execute: vi.fn(),
    query: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
    open: vi.fn(),
  };
});
vi.mock("../db/local-docker", () => ({
  assertDatabaseUrlForRuntime: () => ({
    runtime: "local",
    localDockerOnly: true,
    database: "synthetic_fixture",
  }),
  createEggheadMysqlConnection: async () => {
    fixture.open();
    return {
      execute: fixture.execute,
      query: fixture.query,
      beginTransaction: vi.fn(),
      commit: fixture.commit,
      rollback: fixture.rollback,
    };
  },
}));
const key = "synthetic-crossed-identity-key";
const hmac = (email: string) => createHmac("sha256", key).update(email).digest("hex");
const catalog: CbContentCatalog = {
  lessonByRailsId: new Map(),
  lessonBySlug: new Map(),
  courseByRailsPlaylistId: new Map(),
  courseBySlug: new Map(),
  stats: {
    lessonRows: 0,
    lessonRowsWithRailsId: 0,
    duplicateLessonRowsForRailsId: 0,
    courseRows: 0,
    courseRowsWithRailsPlaylistId: 0,
  },
};
beforeEach(() => {
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", key);
  fixture.hashes = [];
  fixture.lifts = [];
  fixture.liftsAtWrite = null;
  fixture.users = [{ id: "cb-crossed", email: fixture.target, legacyRailsUserId: "1" }];
  fixture.open.mockReset();
  fixture.commit.mockReset();
  fixture.rollback.mockReset().mockResolvedValue(undefined);
  fixture.execute.mockReset();
  fixture.query.mockReset();
  fixture.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("FOR SHARE")) return [fixture.liftsAtWrite ?? fixture.lifts, []];
    if (sql.includes("railsReturnedUserId")) return [fixture.lifts, []];
    if (sql.includes("egghead_ErasureSuppression"))
      return [fixture.hashes.map((hash) => ({ hmac: hash })), []];
    if (sql.includes("egghead_User")) return [fixture.users, []];
    throw new Error("Unexpected read or write");
  });
  fixture.query.mockImplementation(() => {
    throw new Error("No progress or token write should occur");
  });
});
afterEach(() => vi.unstubAllEnvs());
for (const side of ["source", "target"] as const) {
  it(`feed batch blocks crossed-address ${side} before token writes`, async () => {
    fixture.hashes = [hmac(fixture[side])];
    const connection = await createEggheadMysqlConnection();
    const result = await importBatch(
      connection,
      [
        {
          railsUserId: "1",
          tokenSha256: "a".repeat(64),
          emailSha256: null,
          emailHmac: hmac(fixture.source),
        },
      ],
      { apply: true, importId: "fixture" },
    );
    expect(result).toMatchObject({ matched: 0, held: 1, affectedRows: 0 });
    // Nobody lifted them, so losing the token is right.
    expect(result.liftedButHeldRailsIds).toEqual([]);
    expect(fixture.query).not.toHaveBeenCalled();
  });
  it(`progress batch blocks crossed-address ${side} before progress writes`, async () => {
    fixture.hashes = [hmac(fixture[side])];
    const db = await createEggheadMysqlConnection();
    const now = new Date("2026-01-01T00:00:00Z");
    const receipt = emptyProgressImportReceipt({
      mode: "apply",
      runId: "fixture",
      source: "fixture",
      afterRailsUserId: 0,
      catalog,
      startedAt: now,
    });
    await importProgressBatch({
      db,
      users: [
        {
          railsUserId: 1,
          email: fixture.source,
          lastActiveAt: now,
          lessons: [{ railsLessonId: 1, slug: "lesson", completedAt: now }],
          series: [],
        },
      ],
      catalog,
      receipt,
      unmapped: new UnmappedContentTally(),
      apply: true,
      now,
    });
    expect(receipt.users.suppressedByErasure).toBe(1);
    expect(receipt.rows.toInsert + receipt.rows.toUpdate).toBe(0);
    expect(fixture.query).not.toHaveBeenCalled();
  });
}
/** As the driver returns a MySQL DECIMAL. */
const ms = (iso: string) => String(Date.parse(iso));
describe("addresses lifted for one Rails account", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const lift = (email: string, row: Record<string, unknown> = {}) => ({
    hmac: hmac(email),
    liftedAt: ms("2026-12-02T00:00:00Z"),
    railsReturnedAt: ms("2026-12-01T00:00:00Z"),
    railsReturnedUserId: "1",
    reErasedAt: null,
    ...row,
  });
  const feedBatch = async (railsIds = ["1"], apply = false) => {
    vi.spyOn(Date, "now").mockReturnValue(now.getTime());
    const rows = railsIds.map((railsUserId) => ({
      railsUserId,
      tokenSha256: "a".repeat(64),
      emailSha256: null,
      emailHmac: hmac(fixture.source),
    }));
    const connection = await createEggheadMysqlConnection();
    return importBatch(connection, rows, { apply, importId: "fixture" });
  };
  const feed = async () => (await feedBatch()).matched;
  const progress = async (railsIds = [1]) => {
    const receipt = emptyProgressImportReceipt({
      mode: "dry_run",
      runId: "fixture",
      source: "fixture",
      afterRailsUserId: 0,
      catalog,
      startedAt: now,
    });
    await importProgressBatch({
      db: await createEggheadMysqlConnection(),
      users: railsIds.map((railsUserId) => ({
        railsUserId,
        email: fixture.source,
        lastActiveAt: now,
        lessons: [],
        series: [],
      })),
      catalog,
      receipt,
      unmapped: new UnmappedContentTally(),
      apply: false,
      now,
    });
    return receipt.users.matchedByLegacyRailsUserId;
  };
  beforeEach(() => {
    fixture.hashes = [hmac(fixture.source), hmac(fixture.target)];
    fixture.lifts = [lift(fixture.source), lift(fixture.target)];
  });
  afterEach(() => vi.restoreAllMocks());
  it("both imports take the member whose Rails account the lift names", async () => {
    expect(await feed()).toBe(1);
    expect(await progress()).toBe(1);
  });
  it.each([
    ["first", ["9", "1"]],
    ["last", ["1", "9"]],
  ])("the deleted account at the same address stays out, listed %s", async (_order, railsIds) => {
    // Even if a member here still carries the deleted account's id.
    fixture.users.push({ id: "cb-deleted", email: fixture.target, legacyRailsUserId: "9" });
    expect(await feedBatch(railsIds)).toMatchObject({
      matchedRailsIds: ["1"],
      held: 1,
      liftedButHeldRailsIds: [],
    });
    expect(await progress(railsIds.map(Number))).toBe(1);
  });
  it.each(["source", "target"] as const)(
    "feed names a member whose lift covers only the %s address",
    async (side) => {
      fixture.lifts = [lift(fixture[side])];
      expect(await feedBatch()).toMatchObject({
        matched: 0,
        held: 1,
        liftedButHeldRailsIds: ["1"],
      });
    },
  );
  it.each<[string, Record<string, unknown>, string[]]>([
    ["is counted", {}, ["1"]],
    ["isn't counted once erased again", { reErasedAt: ms("2026-12-03T00:00:00Z") }, []],
    ["isn't counted before the lift begins", { liftedAt: ms("2026-12-11T00:00:00Z") }, []],
  ])("a held member who lifted the address by signing in %s", async (_case, row, counted) => {
    const signIn = { railsReturnedAt: null, railsReturnedUserId: null, ...row };
    fixture.lifts = [lift(fixture.source, signIn), lift(fixture.target, signIn)];
    expect(await feedBatch()).toMatchObject({
      matched: 0,
      held: 1,
      liftedButHeldRailsIds: counted,
    });
    expect(await progress()).toBe(0);
  });
  it.each(["source", "target"] as const)(
    "a held member who signed in with only the %s address is counted",
    async (side) => {
      fixture.lifts = [lift(fixture[side], { railsReturnedAt: null, railsReturnedUserId: null })];
      expect(await feedBatch()).toMatchObject({
        matched: 0,
        held: 1,
        liftedButHeldRailsIds: ["1"],
      });
    },
  );
  it("feed writes in one transaction, after reading the lifts again", async () => {
    fixture.query.mockResolvedValue([{ affectedRows: 1 }]);
    expect(await feedBatch(["1"], true)).toMatchObject({ matched: 1, affectedRows: 1 });
    expect(fixture.commit).toHaveBeenCalledOnce();
    expect(fixture.rollback).not.toHaveBeenCalled();
  });
  it.each<[string, () => Record<string, unknown>[]]>([
    ["was cleared", () => [lift(fixture.source)]],
    [
      "was followed by an erasure",
      () => [
        lift(fixture.source),
        lift(fixture.target, { reErasedAt: ms("2026-12-09T00:00:00Z") }),
      ],
    ],
  ])("feed writes nothing when a lift %s after it was read", async (_case, atWrite) => {
    fixture.liftsAtWrite = atWrite();
    await expect(feedBatch(["1"], true)).rejects.toThrow("A lift ended during this import");
    expect(fixture.query).not.toHaveBeenCalled();
    expect(fixture.rollback).toHaveBeenCalledOnce();
    expect(fixture.commit).not.toHaveBeenCalled();
  });
  it.each<[string, () => void]>([
    ["only the source address is lifted", () => void fixture.lifts.pop()],
    ["only the target address is lifted", () => void fixture.lifts.shift()],
    [
      "the lift names another account",
      () => (fixture.lifts[1] = lift(fixture.target, { railsReturnedUserId: "2" })),
    ],
    [
      "the lift has no return time",
      () => (fixture.lifts[1] = lift(fixture.target, { railsReturnedAt: null })),
    ],
    [
      "the address was erased again since",
      () => (fixture.lifts[0] = lift(fixture.source, { reErasedAt: ms("2026-12-03T00:00:00Z") })),
    ],
    [
      "the lift is in the future",
      () => (fixture.lifts[0] = lift(fixture.source, { liftedAt: ms("2026-12-11T00:00:00Z") })),
    ],
    ["the key is missing", () => vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "")],
  ])("both hold them when %s", async (_case, change) => {
    change();
    expect(await feed()).toBe(0);
    expect(await progress()).toBe(0);
  });
  it("a source address alone is held too when the key is missing", async () => {
    const { contains } = mysqlSuppressionLookup(await createEggheadMysqlConnection(), () =>
      now.getTime(),
    ).forAccount("1");
    expect(await contains(hmac(fixture.source))).toBe(false);
    vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "");
    expect(await contains(hmac(fixture.source))).toBe(true);
  });
  it("both stop when a lift can't be read", async () => {
    fixture.lifts = [lift(fixture.source, { liftedAt: "soon" })];
    await expect(feed()).rejects.toThrow();
    await expect(progress()).rejects.toThrow();
  });
  it("nobody listed means no lift is read", async () => {
    fixture.hashes = [];
    fixture.lifts = [lift(fixture.source, { liftedAt: "soon" })];
    expect(await feed()).toBe(1);
    expect(await progress()).toBe(1);
  });
});
it.each([null, "", " \t\r\n", "\0\v\f"])(
  "progress holds a normalized-empty source %j before a legacy-id match",
  async (email) => {
    const db = await createEggheadMysqlConnection();
    const now = new Date("2026-01-01T00:00:00Z");
    const receipt = emptyProgressImportReceipt({
      mode: "apply",
      runId: "fixture",
      source: "fixture",
      afterRailsUserId: 0,
      catalog,
      startedAt: now,
    });
    await importProgressBatch({
      db,
      users: [
        {
          railsUserId: 1,
          email,
          lastActiveAt: now,
          lessons: [{ railsLessonId: 1, slug: "lesson", completedAt: now }],
          series: [],
        },
      ],
      catalog,
      receipt,
      unmapped: new UnmappedContentTally(),
      apply: true,
      now,
    });
    expect(receipt.users.suppressedByErasure).toBe(1);
    expect(receipt.rows.inserted + receipt.rows.updated).toBe(0);
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(fixture.query).not.toHaveBeenCalled();
  },
);
it.each([null, "", " \t\r\n", "\0\v\f"])(
  "feed holds a normalized-empty target %j before writes",
  async (email) => {
    fixture.execute.mockImplementation(async (sql: string) => {
      if (sql.includes("egghead_ErasureSuppression")) return [[], []];
      if (sql.includes("egghead_User"))
        return [[{ id: "cb-crossed", email, legacyRailsUserId: "1" }], []];
      throw new Error("Unexpected read or write");
    });
    const connection = await createEggheadMysqlConnection();
    const result = await importBatch(
      connection,
      [
        {
          railsUserId: "1",
          tokenSha256: "a".repeat(64),
          emailSha256: null,
          emailHmac: hmac(fixture.source),
        },
      ],
      { apply: true, importId: "fixture" },
    );
    expect(result.matched).toBe(0);
    expect(fixture.query).not.toHaveBeenCalled();
  },
);
it.each(["", "not-a-hmac"])(
  "invalid-token rows still require source HMAC proof %j",
  (emailHmac) => {
    const parsed = parseLegacyFeedTokenExport(
      `rails_user_id,token_sha256,email_sha256,email_hmac\n1,${"a".repeat(64)},,${"b".repeat(64)}\n2,not-a-token-hash,,${emailHmac}\n`,
    );
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.rejected).toEqual([{ line: 3, reason: "not_sha256_hex" }]);
    expect(() => assertFeedSourceHmacs(parsed)).toThrow("fresh Rails export");
  },
);
it.each([false, true])(
  "missing HMAC on a rejected row refuses before any target connection, apply=%s",
  async (apply) => {
    const dir = mkdtempSync(join(tmpdir(), "feed-proof-contract-"));
    try {
      const file = join(dir, "synthetic.csv");
      writeFileSync(
        file,
        `rails_user_id,token_sha256,email_sha256,email_hmac\n1,${"a".repeat(64)},,${"b".repeat(64)}\n2,not-a-token-hash,,\n`,
      );
      await expect(
        runLegacyFeedTokenImport({ file, apply, allowMassRevoke: true }),
      ).rejects.toThrow("fresh Rails export");
      expect(fixture.open).not.toHaveBeenCalled();
      expect(fixture.execute).not.toHaveBeenCalled();
      expect(fixture.query).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true });
    }
  },
);
it.each(["rails_user_id,token_sha256", "rails_user_id,token_sha256,email_sha256"])(
  "refuses legacy header shape %s even without rows",
  (header) => {
    expect(() => assertFeedSourceHmacs(parseLegacyFeedTokenExport(header + "\n"))).toThrow(
      "fresh Rails export",
    );
  },
);
it.each(["rails_user_id,token_sha256", "rails_user_id,token_sha256,email_sha256"])(
  "refuses legacy header shape %s with valid hash rows",
  (header) => {
    expect(() =>
      assertFeedSourceHmacs(parseLegacyFeedTokenExport(`${header}\n1,${"a".repeat(64)}\n`)),
    ).toThrow("fresh Rails export");
    expect(() =>
      assertFeedSourceHmacs(
        parseLegacyFeedTokenExport(
          `${header}\n1,${"a".repeat(64)},${"b".repeat(64)},${"c".repeat(64)}\n`,
        ),
      ),
    ).toThrow("fresh Rails export");
  },
);
it("accepts the source-HMAC header but does not reinterpret missing headers", () => {
  expect(() =>
    assertFeedSourceHmacs(
      parseLegacyFeedTokenExport("rails_user_id,token_sha256,email_sha256,email_hmac\n"),
    ),
  ).not.toThrow();
  expect(() =>
    assertFeedSourceHmacs(parseLegacyFeedTokenExport(`1,${"a".repeat(64)},,${"b".repeat(64)}\n`)),
  ).toThrow("fresh Rails export");
});
it("legacy or malformed source HMAC proof requires a fresh export", () => {
  for (const suffix of ["", ",,not-a-hmac"]) {
    expect(() =>
      assertFeedSourceHmacs(
        parseLegacyFeedTokenExport(
          `${suffix ? "rails_user_id,token_sha256,email_sha256,email_hmac\n" : ""}1,${"a".repeat(64)}${suffix}`,
        ),
      ),
    ).toThrow("fresh Rails export");
  }
});
