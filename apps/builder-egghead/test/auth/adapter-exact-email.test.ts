import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@planetscale/database";
import { adapterEmailCases, adapterEmailRows } from "../../../web/test/auth/adapter-email-cases";
// The real adapter, Drizzle database and erasure wrapper run. Only the network
// driver, env validation and unrelated Stripe configuration are replaced.
vi.mock("@/env.mjs", () => ({ env: { DATABASE_URL: "mysql://synthetic.invalid/test" } }));
vi.mock("@/coursebuilder/stripe-provider", () => ({ stripeProvider: undefined }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_APP_NAME", "egghead");
  vi.stubEnv("EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY", "synthetic-erasure-key");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("installed adapter exact-email patch through builder's guarded adapter", () => {
  it.each(adapterEmailCases)("$name", async ({ input, emails, match }) => {
    const execute = vi.spyOn(Client.prototype, "execute").mockImplementation(async (sql) => ({
      rows: sql.includes("egghead_ErasureSuppression") ? [] : adapterEmailRows(emails),
      headers: [],
      types: {},
      fields: [],
      size: 0,
      statement: sql,
      insertId: "0",
      rowsAffected: 0,
      time: 0,
    }));
    const { courseBuilderAdapter } = await import("@/db");
    const user = await courseBuilderAdapter.getUserByEmail?.(input);
    expect(user?.id ?? null).toBe(match === null ? null : `synthetic-user-${match}`);
    const lookup = execute.mock.calls.find(([sql]) => sql.includes("from `egghead_User`"));
    expect(lookup?.[1]).toEqual([input.trim().normalize("NFC").toLowerCase()]);
  });
});
