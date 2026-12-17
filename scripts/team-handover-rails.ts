// Team seats S5 runner: its Rails reads (s5-runner-scoping.svx §1, ruling 3).
//
// A fresh read-only query in the same run, at the preview and again at the L1
// re-check, never the export. One row per Rails `account_subscriptions` row for
// the customer's Stripe subscriptions:
//   - `status`, for `railsEnabled` (`trialing`, `active`, `past_due`);
//   - holders: users with the scoped `account_member` role on the account (the
//     same rule as the access export and adoption's `railsHolders`);
//   - owner holders: those holders who also hold `account_owner`, for
//     canary 0's owner-only rule.
// Run through psql like the replay's Rails read: connection fields through
// libpq's environment, never argv; TLS verify-full; a read-only transaction and
// session. Only validated Stripe subscription ids are interpolated.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";

const STRIPE_SUBSCRIPTION = /^sub_[A-Za-z0-9]+$/;
const RAILS_ENABLED = new Set(["trialing", "active", "past_due"]);

export type RailsSubscriptionFacts = {
  readonly sourceId: string;
  readonly stripeSubscriptionId: string;
  readonly railsEnabled: boolean;
  readonly holders: number;
  /** Holders who also hold `account_owner` on the account. */
  readonly ownerHolders: number;
};

const rowSchema = z
  .object({
    sourceId: z.string().regex(/^[1-9]\d*$/),
    stripeSubscriptionId: z.string().regex(STRIPE_SUBSCRIPTION),
    status: z.string().min(1).max(40),
    holders: z.number().int().nonnegative(),
    ownerHolders: z.number().int().nonnegative(),
  })
  .strict();

/** Users holding a scoped role on the row's account. */
const roleUsers = (name: string) =>
  `SELECT ur.user_id FROM users_roles ur JOIN roles r ON r.id = ur.role_id AND r.resource_type = 'Account' AND r.name = '${name}' WHERE r.resource_id = s.account_id`;

/** The query for these Stripe subscriptions; throws on any id that isn't one. */
export function railsFactsSql(stripeSubscriptionIds: readonly string[]): string {
  if (
    stripeSubscriptionIds.length === 0 ||
    stripeSubscriptionIds.length > 20 ||
    stripeSubscriptionIds.some((id) => !STRIPE_SUBSCRIPTION.test(id))
  )
    throw new Error("Rails facts need 1 to 20 Stripe subscription ids");
  const ids = stripeSubscriptionIds.map((id) => `'${id}'`).join(",");
  return [
    "BEGIN READ ONLY;",
    "SELECT json_build_object(",
    "'sourceId', s.id::text,",
    "'stripeSubscriptionId', s.stripe_subscription_id,",
    "'status', s.status,",
    `'holders', (SELECT COUNT(DISTINCT m.user_id) FROM (${roleUsers("account_member")}) m),`,
    `'ownerHolders', (SELECT COUNT(DISTINCT m.user_id) FROM (${roleUsers("account_member")}) m WHERE m.user_id IN (${roleUsers("account_owner")}))`,
    `) FROM account_subscriptions s WHERE s.stripe_subscription_id IN (${ids}) ORDER BY s.id;`,
    "COMMIT;",
  ].join("\n");
}

export type Psql = (sql: string, env: Record<string, string>) => Promise<string>;

const run = promisify(execFile);
const psql: Psql = async (sql, env) => {
  const child = run("psql", ["-X", "-A", "-t", "-q", "--no-password", "--set", "ON_ERROR_STOP=1"], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    timeout: 30_000,
  });
  child.child.stdin?.end(sql);
  return (await child).stdout;
};

/**
 * Read the Rails rows for a customer's Stripe subscriptions. A Stripe
 * subscription with several Rails rows throws: that is a collision for the
 * desk, never a pick. One with none is simply absent from the map.
 */
export async function readRailsFacts(input: {
  readonly url: string;
  readonly certificate: string;
  readonly stripeSubscriptionIds: readonly string[];
  readonly exec?: Psql;
}): Promise<ReadonlyMap<string, RailsSubscriptionFacts>> {
  const url = new URL(input.url);
  if (!["postgres:", "postgresql:"].includes(url.protocol))
    throw new Error("The Rails reader needs Postgres");
  const output = await (input.exec ?? psql)(railsFactsSql(input.stripeSubscriptionIds), {
    PGHOST: url.hostname,
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.slice(1)),
    PGSSLMODE: "verify-full",
    PGSSLROOTCERT: input.certificate,
    PGCONNECT_TIMEOUT: "10",
    PGOPTIONS: "-c default_transaction_read_only=on",
  });
  const facts = new Map<string, RailsSubscriptionFacts>();
  for (const line of output.split("\n").filter((text) => text.trim().length > 0)) {
    const row = rowSchema.parse(JSON.parse(line));
    if (!input.stripeSubscriptionIds.includes(row.stripeSubscriptionId))
      throw new Error("The Rails read returned another subscription");
    if (facts.has(row.stripeSubscriptionId))
      throw new Error("Several Rails rows share a Stripe subscription");
    facts.set(row.stripeSubscriptionId, {
      sourceId: row.sourceId,
      stripeSubscriptionId: row.stripeSubscriptionId,
      railsEnabled: RAILS_ENABLED.has(row.status),
      holders: row.holders,
      ownerHolders: row.ownerHolders,
    });
  }
  return facts;
}
