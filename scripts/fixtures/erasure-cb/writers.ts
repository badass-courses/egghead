// The production writers, pointed at the erasure fixture's database: real
// handlers and stores on their own connections, with real locks. Only Stripe,
// routing and the lock wait time are stand-ins.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import { z } from "zod";
import * as schema from "../../../apps/web/src/db/schema";
import { handleSubscriptionBillingEvent } from "../../../apps/web/src/inngest/subscription-billing";
import { membershipTopic } from "../../../apps/web/src/subscriptions/membership-events";
import { handleGrantRequest } from "../../../apps/web/src/subscriptions/grants/handler";
import {
  createMysqlGrantStore,
  type GrantConnection,
} from "../../../apps/web/src/subscriptions/grants/mysql-store";
import type { ShadowStripeReader } from "../../../apps/web/src/subscriptions/shadow/stripe-reader";
import { createSubscriptionStore, type Database } from "../../../apps/web/src/subscriptions/store";
import { normalizeStripeBillingSnapshot } from "../../../apps/web/src/subscriptions/stripe-billing";
import {
  BILLING_SIGNAL_EVENT,
  SUBSCRIPTION_DELETED_EVENT,
} from "../../../apps/web/src/subscriptions/webhook-contract";
import { membershipConnection } from "../../../apps/web/src/subscriptions/writer-connection";
import type { connect } from "../../erasure-cb-store";
import { sequence } from "../../erasure-cb-sequence";
import type { setup } from "./cli-fixture";
import { fixtureConnect } from "./connection";

// The subscription store checks these before it writes. Its pool below is the
// fixture's own database; nothing opens this URL.
process.env["EGGHEAD_RUNTIME"] = "local";
const APPROVED = {
  url: "mysql://root@127.0.0.1:1/erasure_writers_test",
  name: "erasure_writers_test",
};
process.env["DATABASE_URL"] = APPROVED.url;
process.env["STRIPE_SECRET_TOKEN"] = "sk_test_synthetic";

export type Fixture = Awaited<ReturnType<typeof setup>>;
export const NOW = Math.floor(Date.now() / 1000);
export const RENEWED = NOW + 30 * 86400;

export const count = async (f: Fixture, sql: string, values: string[] = []) => {
  const [rows] = await f.db.execute(sql, values);
  return z.array(z.object({ n: z.coerce.number() })).parse(rows)[0]?.n;
};

/** Resolves once some transaction waits for a row lock in this fixture's tables. */
export async function untilLockWait(f: Fixture, left = 400): Promise<void> {
  const waits = await count(
    f,
    "SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = ? AND LOCK_STATUS = 'WAITING'",
    [f.database],
  );
  if (waits) return;
  if (!left) assert.fail("no writer ever waited for a lock");
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  return untilLockWait(f, left - 1);
}

/** The pass's own connection, stopping just before the statements a test names. */
export function pausing(before: (sql: string) => Promise<void>): typeof connect {
  return async (raw, mode) => {
    const db = await fixtureConnect(raw, mode);
    return new Proxy(db, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property !== "query") return value.bind(target);
        return async (...args: unknown[]) => {
          const [first] = args;
          const parsed = z.object({ sql: z.string() }).safeParse(first);
          await before(parsed.success ? parsed.data.sql : String(first));
          return Reflect.apply(value, target, args);
        };
      },
    });
  };
}

/** Unowned scratch rows. InnoDB stops the transaction that changed fewer rows. */
export const BALLAST = `INSERT INTO WriterBallast (n) VALUES ${Array.from({ length: 200 }, () => "(0)").join(",")}`;
export const ballastTable = (f: Fixture) =>
  f.db.query("CREATE TABLE WriterBallast (id INT AUTO_INCREMENT PRIMARY KEY, n INT) ENGINE=InnoDB");

export type WriterOptions = {
  /** Make the writer the heavier side, so MySQL stops the pass instead. */
  heavy?: boolean;
  lockWaitSeconds?: number;
};

/** The production grant handler and store, on its own connection. */
export function grantWriter(f: Fixture, options: WriterOptions = {}) {
  const conflicts: unknown[] = [];
  const connection = async (): Promise<GrantConnection> => {
    const db = await mysql.createConnection({ uri: f.raw, timezone: "Z", dateStrings: false });
    if (options.lockWaitSeconds)
      await db.query(`SET SESSION innodb_lock_wait_timeout = ${options.lockWaitSeconds}`);
    return {
      execute: async (sql, values) => {
        try {
          return await db.execute(sql, values);
        } catch (error) {
          conflicts.push(z.object({ errno: z.number() }).parse(error).errno);
          throw error;
        }
      },
      beginTransaction: async () => {
        await db.beginTransaction();
        if (options.heavy) await db.query(BALLAST);
      },
      commit: () => db.commit(),
      rollback: () => db.rollback(),
      end: () => db.end(),
    };
  };
  const stripe: ShadowStripeReader = {
    retrieve: async (resource) =>
      resource === "customers"
        ? { id: "cus_rails", metadata: {} }
        : {
            id: "sub_rails",
            customer: "cus_rails",
            status: "canceled",
            ended_at: NOW - 60,
            current_period_end: NOW - 60,
            cancel_at_period_end: false,
            items: { data: [{ quantity: 1, price: { id: "price_1", product: "prod_1" } }] },
          },
    subscriptions: async () => [],
    events: async function* () {},
  };
  /** One Stripe delivery. A failed one is delivered again with the same id. */
  const deliver = async () => {
    const body = JSON.stringify({
      id: "evt_grant",
      created: NOW,
      type: "customer.subscription.updated",
      data: { object: { id: "sub_rails" } },
    });
    const signature = createHmac("sha256", "synthetic").update(`${NOW}.${body}`).digest("hex");
    return handleGrantRequest(
      new Request("https://synthetic.invalid", {
        method: "POST",
        body,
        headers: { "stripe-signature": `t=${NOW},v1=${signature}` },
      }),
      "synthetic",
      () => ({
        store: createMysqlGrantStore(APPROVED.url, "root", APPROVED.name, connection),
        stripe,
        catalogue: { products: ["prod_1"], prices: ["price_1"] },
        erasureSupportKey: "synthetic_key",
        log: () => {},
      }),
      NOW * 1000,
      true,
    );
  };
  return { deliver, conflicts };
}

/** The production billing function and subscription store, on its own pool. */
export async function withSubscriptionWriter(
  f: Fixture,
  options: WriterOptions,
  run: (writer: {
    deliver: (event: "canceled" | "renewed", subscription: string, customer: string) => unknown;
    attempts: () => number;
    /** Somebody accepts an invitation to a team that Stripe says is ours. */
    accept: (subscriptionId: string, inviteKey: string | null, userId: string) => Promise<string>;
  }) => Promise<void>,
) {
  const url = new URL(f.raw);
  const pool = mysql.createPool({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: f.database,
    timezone: "Z",
    connectionLimit: 2,
  });
  pool.pool.on("connection", (connection) => {
    connection.query("SET time_zone = '+00:00'");
    if (options.lockWaitSeconds)
      connection.query(`SET SESSION innodb_lock_wait_timeout = ${options.lockWaitSeconds}`);
  });
  let attempts = 0;
  // The heavy side writes scratch rows the production allowlist rightly refuses.
  const writer: Database = drizzle(options.heavy ? pool : membershipConnection(pool), {
    mode: "planetscale",
    schema,
  });
  const database = new Proxy(writer, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (property !== "transaction" || typeof value !== "function")
        return typeof value === "function" ? value.bind(target) : value;
      const transaction: Database["transaction"] = (work, config) =>
        target.transaction(async (tx) => {
          attempts++;
          if (options.heavy) await tx.execute(BALLAST);
          return work(tx);
        }, config);
      return transaction;
    },
  });
  const store = createSubscriptionStore(database);
  try {
    await run({
      attempts: () => attempts,
      accept: async (subscriptionId, inviteKey, userId) => {
        const ours = createSubscriptionStore(database, Date.now, async () => true);
        const resolveUser = async () => userId;
        return (await ours.claimInvitedSeat({ subscriptionId, inviteKey, resolveUser })).status;
      },
      deliver: (event, subscription, customer) =>
        handleSubscriptionBillingEvent(
          {
            name: membershipTopic(
              event === "canceled" ? SUBSCRIPTION_DELETED_EVENT : BILLING_SIGNAL_EVENT,
            ),
            data: {
              stripeEvent: {
                id: `evt_${subscription}`,
                created: NOW,
                data: { object: { id: subscription, customer } },
              },
              routing: {
                stamp: {
                  eventId: `evt_${subscription}`,
                  owner: "cb",
                  basis: "customer_timeline",
                  markerGeneration: 1,
                  decidedAt: NOW,
                },
                eventCreated: NOW,
                stripeCustomerId: customer,
              },
              ...(event === "renewed"
                ? { signal: { type: "invoice.paid", objectId: "in_synthetic" } }
                : {}),
            },
          },
          async (_name, work) => {
            const value: unknown = JSON.parse(JSON.stringify(await work()));
            return value;
          },
          {
            writesAllowed: () => true,
            routeEvent: () => Promise.reject(new Error("routing was carried")),
            loadSnapshot: async (id, seen) =>
              normalizeStripeBillingSnapshot(
                {
                  id,
                  status: event === "canceled" ? "canceled" : "active",
                  customer,
                  items: { data: [{ current_period_end: RENEWED, quantity: 5 }] },
                },
                { ...seen, createdAt: NOW, observedAt: NOW * 1000 },
              ),
            reconcile: (snapshot, ownership) => store.reconcile(snapshot, ownership),
            ownsCustomerNow: async () => true,
            cancelDisputedSubscription: () => Promise.reject(new Error("no dispute")),
            planDisputeCancel: () => Promise.reject(new Error("no dispute")),
          },
        ),
    });
  } finally {
    await pool.end();
  }
}

/** A Rails subscription grant. Its customer has no mapping row here. */
export async function seedRailsGrant(f: Fixture) {
  await f.db.query(
    "INSERT INTO GrantSubscriptionMap (stripeSubscriptionId, sourceId) VALUES ('sub_rails', '7')",
  );
  await f.db.query(
    "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,expiresAt,metadata) VALUES ('grant','rails_account_subscription','7','egghead_all_access_subscription','target','2030-01-01 00:00:00','{}')",
  );
}
/** Rows the pass deletes before it reaches the grant, so it is the heavier side. */
export async function seedPreferences(f: Fixture) {
  const values = Array.from({ length: 200 }, (_, n) => `('pref-${n}','target','c','t')`).join(",");
  await f.db.query(
    `INSERT INTO egghead_CommunicationPreference (id,userId,channelId,preferenceTypeId) VALUES ${values}`,
  );
}

export type Seat = { membership: string; user: string; invitedBy: string };
export async function seedSubscription(
  f: Fixture,
  input: { name: string; owner: string; kind: "individual" | "team"; seats: Seat[] },
) {
  const { name, owner, kind, seats } = input;
  const old = "2020-02-01 00:00:00";
  await f.db.execute(
    "INSERT INTO egghead_Organization (id,name,personalOrganizationUserId,createdAt) VALUES (?,?,?,?)",
    [`org_${name}`, `org ${name}`, kind === "individual" ? owner : null, old],
  );
  await sequence(seats, async (seat) => {
    await f.db.execute(
      "INSERT INTO egghead_OrganizationMembership (id,organizationId,invitedById,userId,createdAt) VALUES (?,?,?,?,?)",
      [seat.membership, `org_${name}`, seat.invitedBy, seat.user, old],
    );
    await f.db.execute(
      "INSERT INTO egghead_Entitlement (id,sourceType,sourceId,entitlementType,userId,organizationId,organizationMembershipId,expiresAt,metadata) VALUES (?,'stripe_subscription',?,'egghead_all_access_subscription',?,?,?,'2030-01-01 00:00:00','{}')",
      [`ent_${seat.membership}`, `local_${name}`, seat.user, `org_${name}`, seat.membership],
    );
  });
  await f.db.execute(
    "INSERT INTO egghead_MerchantCustomer (id,userId,merchantAccountId,identifier,createdAt,status) VALUES (?,?,'account',?,?,1)",
    [`mc_${name}`, owner, `cus_${name}`, old],
  );
  await f.db.execute(
    "INSERT INTO egghead_MerchantSubscription (id,merchantAccountId,identifier,merchantCustomerId,merchantProductId,createdAt) VALUES (?,'account',?,?,'product',?)",
    [`ms_${name}`, `sub_${name}`, `mc_${name}`, old],
  );
  const state = {
    ownerId: owner,
    kind,
    seats: kind === "team" ? 5 : 1,
    status: "active",
    currentPeriodEnd: NOW + 86400,
    assignments: seats.map((seat) => ({ userId: seat.user, assignedAt: 1000 })),
    revision: null,
    reduction: null,
  };
  await f.db.execute(
    "INSERT INTO egghead_Subscription (id,organizationId,productId,merchantSubscriptionId,status,fields,createdAt) VALUES (?,?,'product',?,'active',?,?)",
    [
      `local_${name}`,
      `org_${name}`,
      `ms_${name}`,
      JSON.stringify({
        ownerId: owner,
        seats: state.seats,
        membershipKind: kind,
        membershipState: state,
      }),
      old,
    ],
  );
}
/** The person being erased had a plan. Stripe has ended it; our row hasn't heard. */
export const seedEndedPlan = (f: Fixture) =>
  seedSubscription(f, {
    name: "saved",
    owner: "target",
    kind: "individual",
    seats: [{ membership: "own", user: "target", invitedBy: "target" }],
  });

export const journalOf = (f: Fixture) => readFile(path.join(f.dir, "apply.jsonl"), "utf8");
export const usersNamed = (f: Fixture, id: string) =>
  count(f, "SELECT COUNT(*) AS n FROM egghead_User WHERE id = ?", [id]);
export const localStatus = async (f: Fixture, name: string) => {
  const [rows] = await f.db.execute("SELECT status FROM egghead_Subscription WHERE id = ?", [
    `local_${name}`,
  ]);
  return z.array(z.object({ status: z.string() })).parse(rows)[0]?.status;
};
