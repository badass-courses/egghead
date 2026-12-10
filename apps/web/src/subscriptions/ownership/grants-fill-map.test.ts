import { afterEach, beforeEach, expect, it, vi } from "vitest";
import mysql from "mysql2/promise";
import * as snapshots from "../grants/read-snapshot";
import { fillGrantMap } from "../grants/fill-map";

const env = {
  GRANT_REPLAY_CB_READER_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
  GRANT_REPLAY_RAILS_READER_URL: "postgres://reader:synthetic@localhost/fixture",
  GRANT_REPLAY_RAILS_CA: "synthetic-ca",
  GRANT_MAP_PROVISION_DATABASE_URL: "mysql://provision:synthetic@aws.connect.psdb.cloud/egghead",
  GRANT_MAP_PROVISION_USERNAME: "provision",
  GRANT_MAP_PROVISION_DATABASE_NAME: "egghead",
};
beforeEach(() => {
  vi.spyOn(snapshots, "readImportedGrants").mockResolvedValue([
    {
      id: "synthetic",
      sourceId: "1",
      beneficiary: "synthetic",
      expiresAt: null,
      deleted: false,
      organizationGrant: false,
      teamBilling: false,
    },
  ]);
  vi.spyOn(snapshots, "readRailsGrantMapping").mockReturnValue([
    { sourceId: "1", stripeSubscriptionId: "sub_synthetic", status: "active", periodEnd: null },
  ]);
  vi.spyOn(mysql, "createConnection").mockRejectedValue(new Error("Writer must not open"));
});
afterEach(() => vi.restoreAllMocks());
it.each([undefined, "0", "true"])("apply approval must be exactly 1, not %s", async (approval) => {
  await expect(fillGrantMap({ ...env, GRANT_MAP_APPLY_APPROVED: approval }, true)).rejects.toThrow(
    "not approved",
  );
  expect(mysql.createConnection).not.toHaveBeenCalled();
});
it("approval value 1 reaches the writer only after the same-database guards", async () => {
  await expect(fillGrantMap({ ...env, GRANT_MAP_APPLY_APPROVED: "1" }, true)).rejects.toThrow(
    "Writer must not open",
  );
  expect(mysql.createConnection).toHaveBeenCalledOnce();
});
it("duplicate identities refuse even with apply approval, without opening a writer", async () => {
  vi.mocked(snapshots.readRailsGrantMapping).mockReturnValue([
    { sourceId: "1", stripeSubscriptionId: "sub_synthetic", status: "active", periodEnd: null },
    { sourceId: "1", stripeSubscriptionId: "sub_other", status: "active", periodEnd: null },
  ]);
  await expect(fillGrantMap({ ...env, GRANT_MAP_APPLY_APPROVED: "1" }, true)).rejects.toThrow(
    "duplicate identities",
  );
  expect(mysql.createConnection).not.toHaveBeenCalled();
});
it("dry-run stays read-only and reports planned mappings", async () => {
  expect(await fillGrantMap(env, false)).toEqual({
    mode: "dry-run",
    rows: 1,
    sources: 1,
    mapped: 1,
    unmapped: 0,
    duplicates: 0,
    inserted: 0,
  });
  expect(mysql.createConnection).not.toHaveBeenCalled();
});
it("approved apply still refuses a writer for a different database", async () => {
  await expect(
    fillGrantMap(
      {
        ...env,
        GRANT_MAP_APPLY_APPROVED: "1",
        GRANT_MAP_PROVISION_DATABASE_URL:
          "mysql://provision:synthetic@aws.connect.psdb.cloud/other",
      },
      true,
    ),
  ).rejects.toThrow();
  expect(mysql.createConnection).not.toHaveBeenCalled();
});
