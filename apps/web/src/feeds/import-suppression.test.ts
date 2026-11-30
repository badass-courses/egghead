import { createHmac } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEggheadMysqlConnection } from "../db/local-docker";
import { assertFeedSourceHmacs, importBatch } from "./token-import-run";
import { parseLegacyFeedTokenExport } from "./token-import";
import {
  emptyProgressImportReceipt,
  importProgressBatch,
  UnmappedContentTally,
} from "../progress/import";
import type { CbContentCatalog } from "../progress/import-catalog";

const fixture = vi.hoisted(() => {
  const hashes: string[] = [];
  return {
    source: "rails-source@example.test",
    target: "cb-target@example.test",
    hashes,
    execute: vi.fn(),
    query: vi.fn(),
  };
});
vi.mock("../db/local-docker", () => ({
  createEggheadMysqlConnection: async () => ({
    execute: fixture.execute,
    query: fixture.query,
    beginTransaction: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
  }),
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
  fixture.execute.mockReset();
  fixture.query.mockReset();
  fixture.execute.mockImplementation(async (sql: string) => {
    if (sql.includes("egghead_ErasureSuppression"))
      return [fixture.hashes.map((hash) => ({ hmac: hash })), []];
    if (sql.includes("egghead_User"))
      return [[{ id: "cb-crossed", email: fixture.target, legacyRailsUserId: "1" }], []];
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
    expect(result.matched).toBe(0);
    expect(result.affectedRows).toBe(0);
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
