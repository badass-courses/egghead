import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";
import mysql from "mysql2/promise";
import { z } from "zod";
import { createMysqlGrantStore, grantDatabaseOptions, type GrantConnection } from "./mysql-store";
import { handleGrantRequest } from "./handler";
import { catchUpGrantEvents } from "./catch-up";
import { mapInOrder } from "./in-order";
import type { GrantReceipt } from "./store";
import type { ShadowStripeReader } from "../shadow/stripe-reader";

export function planetScaleSmokeConfiguration(env: Record<string, string | undefined>) {
  const raw = env["GRANT_PS_SMOKE_DATABASE_URL"],
    username = env["GRANT_PS_SMOKE_USERNAME"],
    database = env["GRANT_PS_SMOKE_DATABASE_NAME"],
    branch = env["GRANT_PS_SMOKE_BRANCH"];
  if (
    env["GRANT_PS_SMOKE_APPROVED"] !== "1" ||
    !raw ||
    !username ||
    !database ||
    !branch ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(branch) ||
    ["main", "master", "production", "prod"].includes(branch)
  )
    throw new Error(
      "Explicit non-production dev branch approval and independent credential pins required",
    );
  const url = new URL(raw);
  if (
    !url.hostname.endsWith(".connect.psdb.cloud") ||
    url.protocol !== "mysql:" ||
    (url.port && url.port !== "3306")
  )
    throw new Error("PlanetScale TLS host required; localhost and alternate ports refused");
  return {
    raw,
    username,
    database,
    branch,
    options: grantDatabaseOptions(raw, username, database),
  };
}
function unresolved(): void {
  throw new Error("Deferred not initialized");
}
function check(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}
function deferred() {
  let resolve: () => void = unresolved;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
const numericalRows = z.array(z.object({ n: z.coerce.number() }));

/** Explicit operator entry point. State: validated -> empty existing schema ->
 * own map -> own entitlement -> cases -> own-row cleanup -> done. No schema DDL,
 * actual customer identity, Stripe calls or production writer activation.
 */
export async function runPlanetScaleSmoke(
  env: Record<string, string | undefined>,
  report: (line: string) => void = console.info,
  testConnect?: () => Promise<GrantConnection>,
) {
  const config = planetScaleSmokeConfiguration(env);
  const prefix = `gwps_${randomUUID().replaceAll("-", "")}`;
  const sourceId = `${Date.now()}${randomBytes(4).readUInt32BE().toString().padStart(10, "0")}`;
  const grantId = `grant_${prefix}`,
    subscriptionId = `sub_${prefix}`;
  const now = Math.floor(Date.now() / 1000),
    end = now + 3600;
  const eventIds = new Set<string>();
  const eventId = (label: string) => {
    const id = `evt_${prefix}_${label}`;
    eventIds.add(id);
    return id;
  };
  const connection = async (): Promise<GrantConnection> => {
    const db = testConnect ? await testConnect() : await mysql.createConnection(config.options);
    await db.execute("SET time_zone = '+00:00'", []);
    return db;
  };
  const sql = await connection();
  let owned: "none" | "map" | "rows" = "none";
  const failed: string[] = [];
  const scalar = async (statement: string, values: (string | number | null)[] = []) => {
    const rows = z
      .tuple([numericalRows, z.unknown()])
      .parse(await sql.execute(statement, values))[0];
    const n = rows[0]?.n;
    if (n === undefined) throw new Error("Scalar read missing");
    return n;
  };
  const expiry = () =>
    scalar(
      "SELECT UNIX_TIMESTAMP(expiresAt) + 0 AS n FROM egghead_Entitlement WHERE id = ? AND BINARY sourceType = ? AND BINARY sourceId = ?",
      [grantId, "rails_account_subscription", sourceId],
    );
  const reset = async () => {
    await sql.execute(
      "UPDATE egghead_Entitlement SET expiresAt = FROM_UNIXTIME(?) WHERE id = ? AND BINARY sourceType = ? AND BINARY sourceId = ?",
      [now, grantId, "rails_account_subscription", sourceId],
    );
  };
  const receipt = (id: string): GrantReceipt => ({
    eventId: id,
    observedAt: now * 1000,
    projectionReason: "rails-owner",
    terminalZeroSeatSubscriptions: [],
    outcomes: [],
    skippedSubscriptions: 0,
    ownershipSkips: 0,
    tenantMetadataConflicts: 0,
    unresolvedDeletedCustomers: 0,
  });
  const store = (observe?: (statement: string) => void) =>
    createMysqlGrantStore(
      config.raw,
      config.username,
      config.database,
      async (): Promise<GrantConnection> => {
        const db = await connection();
        return {
          execute: (statement, values) => {
            observe?.(statement);
            return db.execute(statement, values);
          },
          beginTransaction: () => db.beginTransaction(),
          commit: () => db.commit(),
          rollback: () => db.rollback(),
          end: () => db.end(),
        };
      },
    );
  const stripe: ShadowStripeReader = {
    retrieve: async (resource, id) =>
      resource === "subscriptions"
        ? {
            id: subscriptionId,
            customer: `cus_${prefix}`,
            status: "active",
            current_period_start: now - 100,
            current_period_end: end,
            latest_invoice: `in_${prefix}`,
            pause_collection: null,
            cancel_at_period_end: false,
            items: {
              data: [
                {
                  quantity: 1,
                  price: { id: "price_smoke_synthetic", product: "prod_smoke_synthetic" },
                },
              ],
            },
          }
        : resource === "invoices"
          ? {
              id,
              subscription: subscriptionId,
              status: "paid",
              paid: true,
              lines: {
                data: [
                  {
                    type: "subscription",
                    subscription: subscriptionId,
                    period: { start: now - 100, end },
                  },
                ],
              },
            }
          : { id, metadata: {} },
    subscriptions: async () => [],
    events: async function* () {
      yield {
        id: eventId("catchup"),
        created: now,
        type: "customer.subscription.updated",
        data: { object: { id: subscriptionId } },
      };
    },
  };
  const catalogue = { products: ["prod_smoke_synthetic"], prices: ["price_smoke_synthetic"] };
  const caseRun = async (name: string, work: () => Promise<void>) => {
    const started = Date.now();
    try {
      await work();
      report(`PASS ${name} (${Date.now() - started} ms)`);
    } catch {
      failed.push(name);
      report(`FAIL ${name} (${Date.now() - started} ms)`);
    }
  };
  try {
    // A branch label cannot attest the credential's branch. Independently pinned
    // dev custody is required; this additional empty-schema guard refuses any
    // pre-existing data before the first insert, especially accidental main.
    await mapInOrder(
      [
        "egghead_Entitlement",
        "GrantSubscriptionMap",
        "GrantEventClaim",
        "GrantEventReceipt",
        "GrantEventParked",
        "GrantEventResolution",
      ],
      async (table) => {
        const rows = z
          .tuple([numericalRows, z.unknown()])
          .parse(await sql.execute(`SELECT 1 AS n FROM ${table} LIMIT 1`, []))[0];
        if (rows.length)
          throw new Error("Smoke requires empty existing dev tables; refusing pre-existing data");
      },
    );
    report("PASS existing empty schema and explicit dev guard");
    report(`RUN ${prefix}; synthetic source ${sourceId}; exact-key cleanup only`);
    // Register intent before sending: an acknowledged failure can still have
    // committed. Cleanup predicates bind our independent random key AND source.
    owned = "map";
    await sql.execute(
      "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES (?, ?)",
      [subscriptionId, sourceId],
    );
    owned = "rows";
    await sql.execute(
      "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,expiresAt,metadata) VALUES (?,?,?,?,FROM_UNIXTIME(?),?)",
      [
        grantId,
        "rails_account_subscription",
        sourceId,
        "egghead_all_access_subscription",
        now,
        JSON.stringify({ smokeRun: prefix }),
      ],
    );

    await caseRun("claim, actual FOR UPDATE hint, UTC update and receipt", async () => {
      const id = eventId("atomic");
      const statements: string[] = [];
      const result = await store((statement) => statements.push(statement)).process(
        id,
        async (tx) => {
          check((await tx.mappings(subscriptionId))[0] === sourceId, "map mismatch");
          const row = (await tx.lockGrants([sourceId])).get(sourceId)?.[0];
          if (!row) throw new Error("Synthetic row missing");
          await tx.update(row, end);
          return receipt(id);
        },
      );
      check(result.status === "complete" && (await expiry()) === end, "UTC date mismatch");
      check(
        statements.some((s) => s.includes("FOR UPDATE") && s.includes("QUERY_TIMEOUT_MS=2000")),
        "missing Vitess lock hint",
      );
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [
          id,
        ])) === 1,
        "receipt missing",
      );
    });
    await caseRun("concurrent duplicate claims write once", async () => {
      await reset();
      const id = eventId("duplicate"),
        entered = deferred(),
        release = deferred(),
        secondClaim = deferred();
      const first = store().process(id, async (tx) => {
        const row = (await tx.lockGrants([sourceId])).get(sourceId)?.[0];
        if (!row) throw new Error("Missing row");
        entered.resolve();
        await release.promise;
        await tx.update(row, end);
        return receipt(id);
      });
      await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("First claim completed before its barrier");
        }),
      ]);
      const second = store((s) => {
        if (s.includes("INTO GrantEventClaim")) secondClaim.resolve();
      }).process(id, async () => {
        throw new Error("Duplicate work ran");
      });
      let barrierError: unknown;
      try {
        await Promise.race([
          secondClaim.promise,
          second.then(() => {
            throw new Error("Second claim completed before its barrier");
          }),
        ]);
      } catch (error) {
        barrierError = error;
      } finally {
        release.resolve();
      }
      const results = await Promise.allSettled([first, second]);
      if (barrierError) throw new Error("Second claim barrier failed");
      check(
        results[0]?.status === "fulfilled" &&
          results[0].value.status === "complete" &&
          results[1]?.status === "fulfilled" &&
          results[1].value.status === "duplicate",
        "duplicate did not dedupe",
      );
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [
          id,
        ])) === 1,
        "duplicate receipt",
      );
    });
    await caseRun("shared row serializes and sees previous commit", async () => {
      await reset();
      const firstId = eventId("shared_a"),
        secondId = eventId("shared_b"),
        entered = deferred(),
        release = deferred(),
        attempting = deferred();
      const first = store().process(firstId, async (tx) => {
        const row = (await tx.lockGrants([sourceId])).get(sourceId)?.[0];
        if (!row) throw new Error("Missing row");
        entered.resolve();
        await release.promise;
        await tx.update(row, end);
        return receipt(firstId);
      });
      await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error("First row transaction completed before its barrier");
        }),
      ]);
      const second = store((s) => {
        if (s.includes("FOR UPDATE")) attempting.resolve();
      }).process(secondId, async (tx) => {
        const row = (await tx.lockGrants([sourceId])).get(sourceId)?.[0];
        if (!row) throw new Error("Missing row");
        check(row.expiresAt === end, "stale row after lock");
        await tx.update(row, end + 60);
        return receipt(secondId);
      });
      let barrierError: unknown;
      try {
        await Promise.race([
          attempting.promise,
          second.then(() => {
            throw new Error("Second row transaction completed before its barrier");
          }),
        ]);
      } catch (error) {
        barrierError = error;
      } finally {
        release.resolve();
      }
      const results = await Promise.allSettled([first, second]);
      check(
        !barrierError && results.every((result) => result.status === "fulfilled"),
        "shared-row transaction failed",
      );
      check((await expiry()) === end + 60, "shared update mismatch");
    });
    await caseRun("rollback after update removes claim and receipt; retry works", async () => {
      await reset();
      const id = eventId("rollback");
      let rejected = false;
      try {
        await store().process(id, async (tx) => {
          const row = (await tx.lockGrants([sourceId])).get(sourceId)?.[0];
          if (!row) throw new Error("Missing row");
          await tx.update(row, end);
          throw new Error("Synthetic failure after update");
        });
      } catch {
        rejected = true;
      }
      check(rejected && (await expiry()) === now, "rollback failed");
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim WHERE stripeEventId = ?", [
          id,
        ])) === 0,
        "partial claim",
      );
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [
          id,
        ])) === 0,
        "partial receipt",
      );
      check(
        (await store().process(id, async () => receipt(id))).status === "complete",
        "retry failed",
      );
    });
    await caseRun("Vitess lock timeout returns HTTP 503 without partial claim", async () => {
      const locker = await connection();
      const id = eventId("lock_timeout");
      await locker.beginTransaction();
      await locker.execute("SELECT id FROM egghead_Entitlement WHERE id = ? FOR UPDATE", [grantId]);
      const began = Date.now();
      try {
        const body = JSON.stringify({
          id,
          created: now,
          type: "customer.subscription.updated",
          data: { object: { id: subscriptionId } },
        });
        const signature = createHmac("sha256", "synthetic_smoke")
          .update(`${now}.${body}`)
          .digest("hex");
        const response = await handleGrantRequest(
          new Request("https://synthetic.invalid", {
            method: "POST",
            body,
            headers: { "stripe-signature": `t=${now},v1=${signature}` },
          }),
          "synthetic_smoke",
          () => ({
            store: store(),
            stripe,
            catalogue,
            erasureSupportKey: "synthetic_smoke_support",
            log: () => {},
          }),
          now * 1000,
          true,
        );
        check(response.status === 503, "lock wait did not return 503");
        check(Date.now() - began < 10000, "Vitess hint did not bound lock wait");
      } finally {
        await locker.rollback();
        await locker.end();
      }
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim WHERE stripeEventId = ?", [
          id,
        ])) === 0,
        "lock failure left claim",
      );
      check(
        (await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [
          id,
        ])) === 0,
        "lock failure left receipt",
      );
    });
    await caseRun("catch-up real dispatcher/store and duplicate rerun", async () => {
      await reset();
      const input = {
        mode: "apply" as const,
        approved: true as const,
        configure: () => ({
          store: store(),
          stripe,
          catalogue,
          erasureSupportKey: "synthetic_smoke_support",
          log: () => {},
        }),
        stripe,
        from: now - 1,
        to: now + 1,
        now: now * 1000,
      };
      check((await catchUpGrantEvents(input)).complete === 1, "catch-up did not apply");
      check((await catchUpGrantEvents(input)).duplicate === 1, "catch-up duplicate failed");
      check((await expiry()) === end, "catch-up date mismatch");
    });
  } finally {
    if (owned !== "none") {
      try {
        await mapInOrder([...eventIds], async (id) => {
          await sql.execute("DELETE FROM GrantEventResolution WHERE stripeEventId = ?", [id]);
          await sql.execute("DELETE FROM GrantEventParked WHERE stripeEventId = ?", [id]);
          await sql.execute("DELETE FROM GrantEventReceipt WHERE stripeEventId = ?", [id]);
          await sql.execute("DELETE FROM GrantEventClaim WHERE stripeEventId = ?", [id]);
        });
        if (owned === "rows")
          await sql.execute(
            "DELETE FROM egghead_Entitlement WHERE id = ? AND BINARY sourceType = ? AND BINARY sourceId = ?",
            [grantId, "rails_account_subscription", sourceId],
          );
        await sql.execute(
          "DELETE FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? AND BINARY sourceId = ?",
          [subscriptionId, sourceId],
        );
        check(
          (await scalar(
            "SELECT COUNT(*) AS n FROM GrantSubscriptionMap WHERE stripeSubscriptionId = ? AND BINARY sourceId = ?",
            [subscriptionId, sourceId],
          )) === 0,
          "map cleanup readback failed",
        );
        check(
          (await scalar(
            "SELECT COUNT(*) AS n FROM egghead_Entitlement WHERE id = ? AND BINARY sourceId = ?",
            [grantId, sourceId],
          )) === 0,
          "entitlement cleanup readback failed",
        );
        await mapInOrder([...eventIds], async (id) => {
          check(
            (await scalar("SELECT COUNT(*) AS n FROM GrantEventClaim WHERE stripeEventId = ?", [
              id,
            ])) === 0,
            "claim cleanup readback failed",
          );
          check(
            (await scalar("SELECT COUNT(*) AS n FROM GrantEventReceipt WHERE stripeEventId = ?", [
              id,
            ])) === 0,
            "receipt cleanup readback failed",
          );
        });
        report(`PASS cleanup own synthetic run ${prefix}`);
      } catch {
        failed.push("cleanup");
        report(`FAIL cleanup own synthetic run ${prefix}`);
      }
    }
    await sql.end();
  }
  if (failed.length) throw new Error("PlanetScale smoke cases failed; inspect per-case output");
  report("PASS all PlanetScale smoke cases; no live customer data or schema changes");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runPlanetScaleSmoke(process.env).catch(() => {
    console.error(
      "FAIL PlanetScale smoke: guard, provider or database operation failed; values redacted",
    );
    process.exitCode = 1;
  });
}
