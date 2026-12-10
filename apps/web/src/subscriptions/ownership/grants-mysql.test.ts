import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
beforeEach(() => {
  vi.stubEnv("EGGHEAD_RUNTIME", "production");
  vi.stubEnv("VERCEL_PROJECT_NAME", undefined);
  vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", undefined);
});
afterEach(() => vi.unstubAllEnvs());
import {
  createMysqlGrantStore,
  grantDatabaseOptions,
  assertSameGrantDatabase,
  type GrantConnection,
} from "../grants/mysql-store";
import { grantDependencies as productionGrantDependencies } from "../grants/configuration";
// These fixtures isolate other guards with the now-required synthetic HMAC key.
const grantDependencies = (env: Record<string, string | undefined>) =>
  productionGrantDependencies({ EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY: "synthetic_hmac", ...env });
import { handleGrantRequest } from "../grants/handler";
import { snapshotMysqlOptions } from "../grants/read-snapshot";
import {
  GRANT_SCHEMA_QUERY,
  GRANT_SCHEMA_COLUMNS,
  GRANT_SCHEMA_TABLES_QUERY,
  GRANT_SCHEMA_TABLES,
} from "../grants/schema";
import { createShadowStripeReader } from "../shadow/stripe-reader";
import { createHmac } from "node:crypto";
import * as pauseManifestModule from "../grants/pause-waivers";
const noPauseWaivers = {
  manifestSha256: "0".repeat(64),
  hasSubscription: () => false,
  allows: () => false,
};
import type { GrantReceipt } from "../grants/store";

const receipt: GrantReceipt = {
  eventId: "evt_synthetic",
  observedAt: 1_800_000_000_000,
  projectionReason: "rails-owner",
  terminalZeroSeatSubscriptions: [],
  outcomes: [],
  skippedSubscriptions: 0,
  ownershipSkips: 0,
  tenantMetadataConflicts: 0,
  unresolvedDeletedCustomers: 0,
};
function setup() {
  const calls: string[] = [];
  const execute = vi.fn(
    async (sql: string, _values: (string | number | null)[]): Promise<unknown> => {
      calls.push(sql);
      if (sql.startsWith("SELECT sourceId")) return [[{ sourceId: "7" }], []];
      if (sql.includes("FROM egghead_Entitlement"))
        return [
          [
            {
              id: "synthetic_grant",
              sourceId: "7",
              userId: "synthetic_user",
              organizationId: "synthetic_org",
              organizationMembershipId: "synthetic_member",
              expiresAt: new Date(1_800_000_100_000),
              deletedAt: null,
              metadata: { quantity: 1 },
              membershipId: null,
              membershipUserId: null,
              membershipOrganizationId: null,
              membershipFields: null,
            },
          ],
          [],
        ];
      if (sql.startsWith("SELECT r.stripeEventId"))
        return calls.includes("BEGIN") ? [[{ stripeEventId: receipt.eventId }], []] : [[], []];
      if (
        sql.includes("FROM egghead_OrganizationMembership") ||
        sql.includes("FROM egghead_MerchantCustomer")
      )
        return [[], []];
      return [{ affectedRows: 1 }, []];
    },
  );
  const db: GrantConnection = {
    execute: (sql, values) =>
      sql === GRANT_SCHEMA_QUERY
        ? Promise.resolve([GRANT_SCHEMA_COLUMNS, []])
        : sql === GRANT_SCHEMA_TABLES_QUERY
          ? Promise.resolve([GRANT_SCHEMA_TABLES, []])
          : execute(sql, values),
    beginTransaction: async () => {
      calls.push("BEGIN");
    },
    commit: async () => {
      calls.push("COMMIT");
    },
    rollback: async () => {
      calls.push("ROLLBACK");
    },
    end: async () => {
      calls.push("END");
    },
  };
  const store = createMysqlGrantStore(
    "mysql://writer:synthetic@localhost/grants_test",
    "writer",
    "grants_test",
    async () => db,
  );
  return { store, db, execute, calls };
}

describe("grant SQL transaction and credential boundary", () => {
  it("keeps claim, locked existing rows, bounded expiry UPDATE and receipt in one transaction", async () => {
    const { store, calls, execute } = setup();
    await expect(
      store.process(receipt.eventId, async (tx) => {
        expect(await tx.mappings("sub_synthetic")).toEqual(["7"]);
        const rows = await tx.lockGrants(["7"]);
        const grant = rows.get("7")?.[0];
        if (!grant) throw new Error("Synthetic grant missing");
        await tx.update(grant, 1_800_001_000);
        return receipt;
      }),
    ).resolves.toEqual({ status: "complete", receipt });
    expect(calls[0]).toBe("SET time_zone = '+00:00'");
    expect(calls[1]).toBe("BEGIN");
    expect(
      calls.some((sql) => sql.includes("QUERY_TIMEOUT_MS=2000") && sql.includes("FOR UPDATE")),
    ).toBe(true);
    expect(calls.at(-2)).toBe("COMMIT");
    expect(calls.at(-1)).toBe("END");
    const update = execute.mock.calls.find(([sql]) => sql.startsWith("UPDATE egghead_Entitlement"));
    expect(update?.[0]?.split(" WHERE ")[0]).toBe(
      "UPDATE egghead_Entitlement SET expiresAt = FROM_UNIXTIME(?), updatedAt = UTC_TIMESTAMP(3)",
    );
    expect(update?.[0]).toContain("deletedAt IS NULL");
    expect(update?.[0]).toContain("BINARY sourceType = ? AND BINARY sourceId = ?");
    expect(update?.[1]).toEqual([
      1_800_001_000,
      "synthetic_grant",
      "rails_account_subscription",
      "7",
      "egghead_all_access_subscription",
    ]);
    expect(calls.some((sql) => /^(INSERT INTO|DELETE FROM) egghead_Entitlement/.test(sql))).toBe(
      false,
    );
    expect(calls.some((sql) => /^(UPDATE|DELETE FROM) GrantSubscriptionMap/.test(sql))).toBe(false);
  });
  it("duplicate claim only succeeds if a committed receipt exists", async () => {
    const { store, execute, calls } = setup();
    execute.mockImplementation(async (sql) => {
      calls.push(sql);
      if (sql.includes("INTO GrantEventClaim"))
        throw Object.assign(new Error("Synthetic duplicate"), { code: "ER_DUP_ENTRY" });
      return [[{ stripeEventId: receipt.eventId }], []];
    });
    const work = vi.fn(async () => receipt);
    await expect(store.process(receipt.eventId, work)).resolves.toEqual({ status: "duplicate" });
    expect(work).not.toHaveBeenCalled();
    expect(calls).toContain("ROLLBACK");
    expect(calls).not.toContain("COMMIT");
  });
  it("a concurrent claim after an empty probe reads the committed receipt distinctly", async () => {
    const fixture = setup(),
      original = fixture.execute.getMockImplementation();
    fixture.execute.mockImplementation(async (sql, values) => {
      if (sql.includes("INTO GrantEventClaim")) {
        fixture.calls.push(sql);
        throw Object.assign(new Error("Concurrent claim"), { code: "ER_DUP_ENTRY" });
      }
      return original?.(sql, values);
    });
    const work = vi.fn(async () => receipt),
      prepare = vi.fn(async () => {});
    expect(await fixture.store.process(receipt.eventId, work, prepare)).toEqual({
      status: "duplicate",
    });
    expect(prepare).toHaveBeenCalledOnce();
    expect(work).not.toHaveBeenCalled();
    expect(fixture.calls.filter((sql) => sql.startsWith("SELECT r.stripeEventId"))).toHaveLength(2);
    expect(fixture.calls).toContain("ROLLBACK");
    expect(fixture.calls).not.toContain("COMMIT");
    expect(fixture.calls.at(-1)).toBe("END");
  });
  it("prepare failure closes the connection without BEGIN, claim, rollback or work", async () => {
    const fixture = setup(),
      work = vi.fn(async () => receipt);
    await expect(
      fixture.store.process(receipt.eventId, work, async () => {
        throw new Error("Preparation failed");
      }),
    ).rejects.toThrow("Grant writer store unavailable");
    expect(work).not.toHaveBeenCalled();
    expect(fixture.calls).not.toContain("BEGIN");
    expect(fixture.calls).not.toContain("ROLLBACK");
    expect(fixture.calls).not.toContain("COMMIT");
    expect(fixture.calls.some((sql) => sql.includes("INTO GrantEventClaim"))).toBe(false);
    expect(fixture.calls.filter((sql) => sql === "END")).toHaveLength(1);
  });
  it("failure after expiry UPDATE rolls back and never commits receipt/claim", async () => {
    const { store, execute, calls } = setup();
    const original = execute.getMockImplementation();
    execute.mockImplementation(async (sql, values) => {
      if (sql.startsWith("INSERT INTO GrantEventReceipt"))
        throw new Error("synthetic sensitive transport error");
      return original?.(sql, values);
    });
    await expect(
      store.process(receipt.eventId, async (tx) => {
        const grant = (await tx.lockGrants(["7"])).get("7")?.[0];
        if (!grant) throw new Error("No synthetic grant");
        await tx.update(grant, 1_800_001_000);
        return receipt;
      }),
    ).rejects.toThrow("Grant writer store unavailable");
    expect(calls).toContain("ROLLBACK");
    expect(calls).not.toContain("COMMIT");
    expect(calls.at(-1)).toBe("END");
  });
  it("cannot UPDATE a row not returned by the locked query, even with a valid date", async () => {
    const { store, calls } = setup();
    await expect(
      store.process(receipt.eventId, async (tx) => {
        await tx.update(
          {
            id: "arbitrary",
            sourceId: "7",
            beneficiary: "arbitrary",
            expiresAt: 1,
            deleted: false,
            organizationGrant: false,
            teamBilling: false,
          },
          1_800_001_000,
        );
        return receipt;
      }),
    ).rejects.toThrow("Grant writer store unavailable");
    expect(calls.some((sql) => sql.startsWith("UPDATE egghead_Entitlement"))).toBe(false);
  });
  it("refuses a nondecimal source before querying grants", async () => {
    const { store, calls } = setup();
    await expect(
      store.process(receipt.eventId, async (tx) => {
        await tx.lockGrants(["7 OR 1=1"]);
        return receipt;
      }),
    ).rejects.toThrow();
    expect(calls.some((sql) => sql.includes("FROM egghead_Entitlement"))).toBe(false);
  });
  it.each([0, 2])(
    "a %s-row UPDATE rolls back rather than completing the event",
    async (affectedRows) => {
      const { store, execute, calls } = setup();
      const original = execute.getMockImplementation();
      execute.mockImplementation((sql, values) =>
        sql.startsWith("UPDATE egghead_Entitlement")
          ? Promise.resolve([{ affectedRows }, []])
          : Promise.resolve(original?.(sql, values)),
      );
      await expect(
        store.process(receipt.eventId, async (tx) => {
          const row = (await tx.lockGrants(["7"])).get("7")?.[0];
          if (!row) throw new Error("No synthetic row");
          await tx.update(row, 1_800_001_000);
          return receipt;
        }),
      ).rejects.toThrow();
      expect(calls).toContain("ROLLBACK");
      expect(calls).not.toContain("COMMIT");
    },
  );
  it("refuses an unbounded expiry even for a locked row", async () => {
    const { store, calls } = setup();
    await expect(
      store.process(receipt.eventId, async (tx) => {
        const row = (await tx.lockGrants(["7"])).get("7")?.[0];
        if (!row) throw new Error("No synthetic row");
        await tx.update(row, Infinity);
        return receipt;
      }),
    ).rejects.toThrow();
    expect(calls.some((sql) => sql.startsWith("UPDATE egghead_Entitlement"))).toBe(false);
  });
  it("runtime GET has short and overall deadlines, with no retry on 429", async () => {
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    const request = vi.fn<typeof fetch>(
      async () => new Response(null, { status: 429, headers: { "retry-after": "60" } }),
    );
    vi.stubGlobal("fetch", request);
    const manifest = vi
      .spyOn(pauseManifestModule, "requireApprovedPauseWaivers")
      .mockReturnValue(noPauseWaivers);
    try {
      const deps = grantDependencies({
        VERCEL_ENV: "production",
        EGGHEAD_GRANT_WRITER_ENABLED: "1",
        GRANT_WRITER_DB_APPROVED: "1",
        GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
        GRANT_WRITER_USERNAME: "writer",
        GRANT_WRITER_DATABASE_NAME: "egghead",
        STRIPE_SHADOW_READ_KEY: "synthetic",
      });
      await expect(deps.stripe.retrieve("subscriptions", "sub_synthetic")).rejects.toThrow(
        "read failed",
      );
      expect(timeout).toHaveBeenCalledWith(12_000);
      expect(timeout).toHaveBeenCalledWith(3_000);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      timeout.mockRestore();
      manifest.mockRestore();
    }
  });
  it("alarms on nonzero unknown payer evidence without logging identities", () => {
    const manifest = vi
      .spyOn(pauseManifestModule, "requireApprovedPauseWaivers")
      .mockReturnValue(noPauseWaivers);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const deps = grantDependencies({
        VERCEL_ENV: "production",
        EGGHEAD_GRANT_WRITER_ENABLED: "1",
        GRANT_WRITER_DB_APPROVED: "1",
        GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
        GRANT_WRITER_USERNAME: "writer",
        GRANT_WRITER_DATABASE_NAME: "egghead",
        STRIPE_SHADOW_READ_KEY: "synthetic",
      });
      deps.log({ name: "subscription.grants.complete", counts: { payer_evidence_unknown: 2 } });
      expect(warning).toHaveBeenCalledWith(
        JSON.stringify({ name: "subscription.grants.payer_evidence_unknown", count: 2 }),
      );
      deps.log({ name: "subscription.grants.complete", counts: { payer_evidence_unknown: 0 } });
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      manifest.mockRestore();
      warning.mockRestore();
      info.mockRestore();
    }
  });
  it("transaction budget exhaustion rolls back before receipt commit", async () => {
    const { store, calls } = setup();
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      await expect(
        store.process(receipt.eventId, async () => {
          vi.setSystemTime(16_000);
          return receipt;
        }),
      ).rejects.toThrow();
      expect(calls).toContain("ROLLBACK");
      expect(calls).not.toContain("COMMIT");
      expect(calls.some((sql) => sql.includes("INTO GrantEventReceipt"))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("preview refuses despite every other configuration variable being set", () => {
    const manifest = vi
      .spyOn(pauseManifestModule, "requireApprovedPauseWaivers")
      .mockReturnValue(noPauseWaivers);
    try {
      expect(() =>
        grantDependencies({
          VERCEL_ENV: "preview",
          EGGHEAD_GRANT_WRITER_ENABLED: "1",
          GRANT_WRITER_DB_APPROVED: "1",
          GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
          GRANT_WRITER_USERNAME: "writer",
          GRANT_WRITER_DATABASE_NAME: "egghead",
          STRIPE_SHADOW_READ_KEY: "synthetic",
          GRANT_WRITER_PAUSE_WAIVERS: "synthetic_approved_manifest",
        }),
      ).toThrow("not provisioned");
      expect(manifest).not.toHaveBeenCalled();
    } finally {
      manifest.mockRestore();
    }
  });
  it("production refuses missing or tampered pause manifests before a writer is usable", () => {
    const env = {
      VERCEL_ENV: "production",
      EGGHEAD_GRANT_WRITER_ENABLED: "1",
      GRANT_WRITER_DB_APPROVED: "1",
      GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
      GRANT_WRITER_USERNAME: "writer",
      GRANT_WRITER_DATABASE_NAME: "egghead",
      STRIPE_SHADOW_READ_KEY: "synthetic",
    };
    expect(() => grantDependencies(env)).toThrow("manifest missing");
    expect(() => grantDependencies({ ...env, GRANT_WRITER_PAUSE_WAIVERS: "{}" })).toThrow();
  });
  it("429 on the fresh locked read rolls back claim/receipt and returns 503 without waiting", async () => {
    const fixture = setup();
    const now = 1_800_000_000;
    let subscriptionReads = 0;
    const stripe = createShadowStripeReader("synthetic", async (input) => {
      const path = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      ).pathname;
      if (path.includes("/subscriptions/")) {
        subscriptionReads++;
        if (subscriptionReads > 1) {
          expect(fixture.calls.some((sql) => sql.includes("FOR UPDATE"))).toBe(true);
          return new Response(null, { status: 429, headers: { "retry-after": "60" } });
        }
        return Response.json({
          id: "sub_synthetic",
          customer: "cus_synthetic",
          status: "active",
          metadata: {},
          current_period_end: now + 1000,
          items: {
            data: [{ quantity: 1, price: { id: "price_synthetic", product: "prod_synthetic" } }],
          },
        });
      }
      return Response.json({ id: path.split("/").at(-1), metadata: { site: "egghead.io" } });
    });
    const body = JSON.stringify({
      id: receipt.eventId,
      type: "customer.subscription.updated",
      created: now - 1,
      data: { object: { id: "sub_synthetic" } },
    });
    const signature = createHmac("sha256", "synthetic").update(`${now}.${body}`).digest("hex");
    const request = new Request("https://synthetic.invalid", {
      method: "POST",
      body,
      headers: { "stripe-signature": `t=${now},v1=${signature}` },
    });
    const response = await handleGrantRequest(
      request,
      "synthetic",
      () => ({
        stripe,
        store: fixture.store,
        erasureSupportKey: "synthetic_configured_key",
        catalogue: { products: ["prod_synthetic"], prices: ["price_synthetic"] },
        log: () => {},
      }),
      now * 1000,
      true,
    );
    expect(response.status).toBe(503);
    expect(subscriptionReads).toBe(2);
    expect(fixture.calls).toContain("ROLLBACK");
    expect(fixture.calls).not.toContain("COMMIT");
    expect(fixture.calls.some((sql) => sql.startsWith("INSERT INTO GrantEventReceipt"))).toBe(
      false,
    );
    expect(fixture.calls.some((sql) => sql.startsWith("UPDATE egghead_Entitlement"))).toBe(false);
  });
  it("remote writer TLS verifies the hostname, enforces TLS1.2 and keeps UTC", () => {
    expect(
      grantDatabaseOptions(
        "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead?sslaccept=strict&ssl=true",
        "writer",
        "egghead",
      ),
    ).toMatchObject({
      timezone: "Z",
      ssl: { rejectUnauthorized: true, verifyIdentity: true, minVersion: "TLSv1.2" },
      multipleStatements: false,
    });
    expect(() =>
      grantDatabaseOptions(
        "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
        "writer",
        "egghead",
      ),
    ).toThrow();
    expect(() =>
      grantDatabaseOptions("mysql://writer:synthetic@localhost/production", "writer", "production"),
    ).toThrow();
  });
  it("remote snapshot TLS verifies the hostname and cannot inherit insecure URI TLS options", () => {
    const options = snapshotMysqlOptions(
      "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead?sslaccept=accept_invalid_certs&ssl=false",
    );
    expect(options.ssl).toEqual({
      rejectUnauthorized: true,
      verifyIdentity: true,
      minVersion: "TLSv1.2",
    });
    expect(new URL(options.uri).searchParams.has("sslaccept")).toBe(false);
    expect(new URL(options.uri).searchParams.has("ssl")).toBe(false);
    expect(options).toMatchObject({ timezone: "Z", multipleStatements: false });
  });
  it("refuses beta production deployments even with the other production inputs", () => {
    vi.stubEnv("VERCEL_PROJECT_NAME", "beta-egghead");
    const manifest = vi
      .spyOn(pauseManifestModule, "requireApprovedPauseWaivers")
      .mockReturnValue(noPauseWaivers);
    try {
      expect(() =>
        grantDependencies({
          VERCEL_ENV: "production",
          EGGHEAD_GRANT_WRITER_ENABLED: "1",
          GRANT_WRITER_DB_APPROVED: "1",
          GRANT_WRITER_DATABASE_URL: "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
          GRANT_WRITER_USERNAME: "writer",
          GRANT_WRITER_DATABASE_NAME: "egghead",
          STRIPE_SHADOW_READ_KEY: "synthetic",
        }),
      ).toThrow();
      expect(manifest).not.toHaveBeenCalled();
    } finally {
      manifest.mockRestore();
    }
  });
  it("independently pins the database and rejects a mismatched map reader/writer", () => {
    expect(() =>
      grantDatabaseOptions(
        "mysql://writer:synthetic@aws.connect.psdb.cloud/other",
        "writer",
        "egghead",
      ),
    ).toThrow();
    expect(() =>
      assertSameGrantDatabase(
        "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
        "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
      ),
    ).not.toThrow();
    expect(() =>
      assertSameGrantDatabase(
        "mysql://reader:synthetic@aws.connect.psdb.cloud/beta",
        "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
      ),
    ).toThrow();
    expect(() =>
      assertSameGrantDatabase(
        "mysql://reader:synthetic@beta.connect.psdb.cloud/egghead",
        "mysql://writer:synthetic@aws.connect.psdb.cloud/egghead",
      ),
    ).toThrow();
  });
  it("configuration never falls back to content/admin/auth credentials and remains lazy/off", () => {
    expect(() =>
      grantDependencies({ DATABASE_URL: "synthetic", AUTH_DATABASE_URL: "synthetic" }),
    ).toThrow("disabled");
    expect(() =>
      grantDependencies({
        EGGHEAD_GRANT_WRITER_ENABLED: "1",
        DATABASE_URL: "synthetic",
        AUTH_DATABASE_URL: "synthetic",
      }),
    ).toThrow("not provisioned");
  });
});
