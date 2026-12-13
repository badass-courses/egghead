// Synthetic fixtures only. Lockjaw owns live execution and separate suppression writes.
// Plan is offline without a target; a named target gets read-only cleanup preflight.
// Apply requires both the dedicated URL and its exact host/database.
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { mysqlConnectionOptionsFromUrl } from "../apps/web/src/db/local-docker";
import {
  ACCESS_ENTITLEMENT_ROWS_SQL,
  evaluateAccessEntitlementRows,
  type AccessEntitlementRow,
} from "../apps/web/src/access/evaluate";

export const TAGS = ["eh-paid", "eh-team", "eh-nonpayer", "eh-erased"] as const;
const runSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{7,47}$/);
const tables = [
  { name: "egghead_User", marker: "fields", keys: TAGS },
  { name: "egghead_Organization", marker: "fields", keys: ["org"] },
  { name: "egghead_OrganizationMembership", marker: "fields", keys: ["member"] },
  { name: "egghead_Entitlement", marker: "metadata", keys: ["paid-grant", "team-grant"] },
] as const;
const authTables = [
  { name: "egghead_Session", column: "userId" },
  { name: "egghead_Account", column: "userId" },
  { name: "egghead_VerificationToken", column: "identifier" },
] as const;
const rowsSchema = z.array(z.record(z.string(), z.unknown()));
type Table = (typeof tables)[number];
export type CanaryPlan = ReturnType<typeof canaryPlan>;

export function canaryPlan(runId: string, now = new Date()) {
  runSchema.parse(runId);
  const id = (key: string) => `qa-canary-${runId}-${key}`;
  const fields = { canaryRunId: runId, source: "qa_sign_in_canary" };
  return {
    runId,
    id,
    fields,
    now,
    expiresAt: new Date(now.getTime() + 7 * 86400_000),
    users: TAGS.map((tag) => ({
      id: id(tag),
      email: `sec-test+${tag}@qa.ratking.sh`,
      name: `QA canary ${tag} ${runId}`,
    })),
  };
}

export function canaryTarget(env: Readonly<Record<string, string | undefined>>) {
  const raw = env["EGGHEAD_CANARY_DATABASE_URL"];
  if (!raw) throw new Error("Set EGGHEAD_CANARY_DATABASE_URL explicitly; DATABASE_URL is ignored");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid EGGHEAD_CANARY_DATABASE_URL (value withheld)");
  }
  if (!url.hostname.trim()) throw new Error("Expected mysql URL with an explicit hostname");
  if (url.protocol !== "mysql:" || !/^[a-zA-Z0-9_-]+$/.test(url.pathname.slice(1)))
    throw new Error("Expected mysql URL with an explicit database");
  const target = `${url.host}/${url.pathname.slice(1)}`;
  if (env["EGGHEAD_CANARY_TARGET"] !== target)
    throw new Error("Set EGGHEAD_CANARY_TARGET to the exact host[:port]/database from the URL");
  return { raw, target };
}

// Keep the read boundary minimal so metadata edge cases can be tested without
// constructing a live database connection. Row contents are parsed below.
type QueryConnection = {
  query: (sql: string, values: unknown[]) => Promise<[unknown, unknown]>;
};

async function rows(connection: QueryConnection, sql: string, values: unknown[] = []) {
  const [result] = await connection.query(sql, values);
  return rowsSchema.parse(result);
}

// Include expected IDs even if their marker was removed: cleanup must refuse those rows.
async function ownedRows(connection: Connection, table: Table, plan: CanaryPlan, lock = false) {
  const ids = table.keys.map(plan.id);
  const placeholders = ids.map(() => "?").join(",");
  if (lock) {
    // Lock only the eight known primary keys, never a full-table JSON scan.
    await rows(
      connection,
      `SELECT id FROM ${table.name} WHERE id IN (${placeholders}) FOR UPDATE`,
      ids,
    );
  }
  return rows(
    connection,
    `SELECT * FROM ${table.name} WHERE JSON_UNQUOTE(JSON_EXTRACT(${table.marker}, '$.canaryRunId')) = ? OR id IN (${placeholders})`,
    [plan.runId, ...ids],
  );
}

function assertOwned(table: Table, row: Record<string, unknown>, plan: CanaryPlan) {
  const raw = row[table.marker];
  const marker: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
  const parsed = z.object({ canaryRunId: z.literal(plan.runId) }).safeParse(marker);
  if (!parsed.success || !table.keys.some((key) => row["id"] === plan.id(key)))
    throw new Error(`Refusing foreign or unmarked row in ${table.name}`);
}

// A single transaction connection must execute parent/child writes in dependency order.
async function serial<T>(items: readonly T[], work: (item: T) => Promise<unknown>) {
  await items.reduce(async (previous, item) => {
    await previous;
    await work(item);
  }, Promise.resolve());
}

function authValues(table: (typeof authTables)[number], plan: CanaryPlan) {
  return plan.users.map((user) => (table.column === "identifier" ? user.email : user.id));
}

// Token identifiers are email addresses, not user IDs. These addresses are reused
// between runs: never claim a newer run's tokens while cleaning an older run.
async function assertAuthOwners(connection: Connection, plan: CanaryPlan, lock = false) {
  const users = await rows(
    connection,
    `SELECT * FROM egghead_User WHERE email IN (${plan.users.map(() => "?").join(",")}) OR id IN (${plan.users.map(() => "?").join(",")})${lock ? " FOR UPDATE" : ""}`,
    [...plan.users.map((user) => user.email), ...plan.users.map((user) => user.id)],
  );
  for (const user of users) {
    assertOwned(tables[0], user, plan);
    if (
      !plan.users.some((expected) => user["id"] === expected.id && user["email"] === expected.email)
    )
      throw new Error("Refusing changed fixture auth identity");
  }
}

async function authCounts(connection: Connection, plan: CanaryPlan) {
  const counts: Record<string, number> = {};
  await serial(authTables, async (table) => {
    const values = authValues(table, plan);
    const found = await rows(
      connection,
      `SELECT COUNT(*) AS n FROM ${table.name} WHERE ${table.column} IN (${values.map(() => "?").join(",")})`,
      values,
    );
    counts[table.name] = z.object({ n: z.number().int().nonnegative() }).parse(found[0]).n;
  });
  return counts;
}

export async function readback(connection: Connection, plan: CanaryPlan, present: boolean) {
  const counts: Record<string, number> = {};
  await serial(tables, async (table) => {
    const found = await ownedRows(connection, table, plan);
    for (const row of found) assertOwned(table, row, plan);
    counts[table.name] = found.length;
    if (found.length !== (present ? table.keys.length : 0))
      throw new Error(`FAIL readback ${table.name}: count=${found.length}`);
  });
  await assertAuthOwners(connection, plan);
  const auth = await authCounts(connection, plan);
  for (const [table, count] of Object.entries(auth)) {
    counts[table] = count;
    if (!present && count !== 0) throw new Error(`FAIL readback ${table}: count=${count}`);
  }
  if (present) {
    const users = await ownedRows(connection, tables[0], plan);
    await serial(plan.users, async (user) => {
      const stored = users.find((row) => row["id"] === user.id);
      if (stored?.["email"] !== user.email || stored["name"] !== user.name)
        throw new Error("FAIL fixture user readback");
      const [grants] = await connection.execute<AccessEntitlementRow[]>(
        ACCESS_ENTITLEMENT_ROWS_SQL,
        [user.id, user.id, user.id],
      );
      const expected = user.id === plan.id("eh-paid") || user.id === plan.id("eh-team");
      if (evaluateAccessEntitlementRows(grants, {}).granted !== expected)
        throw new Error("FAIL evaluate.ts fixture access");
    });
    const memberships = await ownedRows(connection, tables[2], plan);
    const membership = memberships[0];
    if (
      membership?.["organizationId"] !== plan.id("org") ||
      membership["userId"] !== plan.id("eh-team") ||
      membership["role"] !== "member"
    )
      throw new Error("FAIL organization membership readback");
    const grants = await ownedRows(connection, tables[3], plan);
    for (const grant of grants) {
      const expiry = z.date().parse(grant["expiresAt"]);
      if (expiry.getTime() <= Date.now()) throw new Error("FAIL expired canary grant");
      const raw = grant["metadata"];
      const metadata: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
      const parsed = z.object({ renewedAt: z.iso.datetime() }).parse(metadata);
      const age = Date.now() - Date.parse(parsed.renewedAt);
      if (age < -60_000 || age > 86400_000) throw new Error("FAIL grant renewal age");
    }
  }
  return counts;
}

async function assertNoForeignReferences(connection: Connection, plan: CanaryPlan) {
  const userIds = plan.users.map((user) => user.id);
  const placeholders = userIds.map(() => "?").join(",");
  await serial([tables[2], tables[3]], async (table) => {
    const foreign = await rows(
      connection,
      `SELECT * FROM ${table.name} WHERE organizationId = ? OR userId IN (${placeholders})${table.name === "egghead_OrganizationMembership" ? ` OR invitedById IN (${placeholders})` : " OR organizationMembershipId = ?"} FOR UPDATE`,
      [
        plan.id("org"),
        ...userIds,
        ...(table.name === "egghead_OrganizationMembership" ? userIds : [plan.id("member")]),
      ],
    );
    for (const row of foreign) assertOwned(table, row, plan);
  });
}

class CleanupSchemaRefusal extends Error {
  constructor() {
    super(
      "Existing foreign keys can modify unowned rows during cleanup (DELETE_RULE outside RESTRICT/NO ACTION). Refusing plan/create/cleanup; review dependencies before retrying.",
    );
  }
}

// Keep plan, create and cleanup on the same schema guard: never create fixtures
// when their cleanup would be forbidden. This is a read-only metadata query.
export async function assertCleanupSchema(connection: QueryConnection) {
  const parents = [...tables.map((table) => table.name), ...authTables.map((table) => table.name)];
  const unsafeReferences = await rows(
    connection,
    `SELECT TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IN (${parents.map(() => "?").join(",")}) AND COALESCE(DELETE_RULE, '') NOT IN ('RESTRICT','NO ACTION')`,
    parents,
  );
  if (unsafeReferences.length) throw new CleanupSchemaRefusal();
}

class TokenPurgeRefusal extends Error {
  constructor() {
    super(
      "Unattributed verification tokens at reused fixture addresses. Cleanup refused to protect other runs. Only when no other fixture window is open, rerun cleanup with --purge-fixture-tokens to explicitly authorize purging those identifiers.",
    );
  }
}

export async function applyCanary(
  connection: Connection,
  plan: CanaryPlan,
  action: "create" | "cleanup",
  options: { purgeFixtureTokens: boolean } = { purgeFixtureTokens: false },
) {
  await assertCleanupSchema(connection);
  await connection.beginTransaction();
  try {
    if (action === "create") {
      const existing = await rows(
        connection,
        `SELECT id FROM egghead_User WHERE email IN (${TAGS.map(() => "?").join(",")}) FOR UPDATE`,
        plan.users.map((user) => user.email),
      );
      if (existing.length) throw new Error("Refusing create: a fixture address already exists");
      await serial(tables, async (table) => {
        if ((await ownedRows(connection, table, plan, true)).length)
          throw new Error(`Refusing create: run or fixture ID already exists in ${table.name}`);
      });
      if (Object.values(await authCounts(connection, plan)).some((count) => count !== 0))
        throw new Error("Refusing create: auth rows already exist for fixture identities");
      const fields = JSON.stringify(plan.fields);
      await serial(plan.users, async (user) => {
        await connection.execute(
          "INSERT INTO egghead_User (id,email,name,role,fields) VALUES (?,?,?,'user',?)",
          [user.id, user.email, user.name, fields],
        );
      });
      await connection.execute("INSERT INTO egghead_Organization (id,name,fields) VALUES (?,?,?)", [
        plan.id("org"),
        `QA canary team ${plan.runId}`,
        fields,
      ]);
      await connection.execute(
        "INSERT INTO egghead_OrganizationMembership (id,organizationId,userId,invitedById,role,fields) VALUES (?,?,?,?,'member',?)",
        [
          plan.id("member"),
          plan.id("org"),
          plan.id("eh-team"),
          plan.id("eh-team"),
          JSON.stringify({
            ...plan.fields,
            hasAccountMemberRole: true,
            hasAccountOwnerRole: false,
          }),
        ],
      );
      await serial(["paid", "team"], async (kind) => {
        await connection.execute(
          "INSERT INTO egghead_Entitlement (id,entitlementType,userId,organizationId,organizationMembershipId,sourceType,sourceId,metadata,expiresAt,deletedAt) VALUES (?,'egghead_all_access_subscription',?,?,NULL,'qa_sign_in_canary',?,?,?,NULL)",
          [
            plan.id(`${kind}-grant`),
            kind === "paid" ? plan.id("eh-paid") : null,
            kind === "team" ? plan.id("org") : null,
            plan.runId,
            JSON.stringify({
              ...plan.fields,
              status: "active",
              renewedAt: plan.now.toISOString(),
              currentPeriodEnd: plan.expiresAt.toISOString(),
              ownerType: kind === "paid" ? "user" : "organization",
            }),
            plan.expiresAt,
          ],
        );
      });
    } else {
      // Validate the entire deletion set BEFORE deleting any row; rollback on any mismatch.
      await serial(tables, async (table) => {
        for (const row of await ownedRows(connection, table, plan, true))
          assertOwned(table, row, plan);
      });
      await assertNoForeignReferences(connection, plan);
      await assertAuthOwners(connection, plan, true);
      if (!options.purgeFixtureTokens) {
        const identifiers = plan.users.map((user) => user.email);
        const tokens = await rows(
          connection,
          `SELECT identifier FROM egghead_VerificationToken WHERE identifier IN (${identifiers.map(() => "?").join(",")}) FOR UPDATE`,
          identifiers,
        );
        if (tokens.length) throw new TokenPurgeRefusal();
      }
      // The default path NEVER deletes tokens, even if a concurrent insert occurs
      // after the check. Only the operator's explicit sole-window attestation
      // permits an email-keyed purge; it does not claim per-run provenance.
      await serial(
        authTables.filter((table) => options.purgeFixtureTokens || table.column === "userId"),
        async (table) => {
          const values = authValues(table, plan);
          await connection.execute(
            `DELETE FROM ${table.name} WHERE ${table.column} IN (${values.map(() => "?").join(",")})`,
            values,
          );
        },
      );
      await serial(tables.toReversed(), async (table) => {
        await serial(table.keys, async (key) => {
          await connection.execute(
            `DELETE FROM ${table.name} WHERE id = ? AND JSON_UNQUOTE(JSON_EXTRACT(${table.marker}, '$.canaryRunId')) = ?`,
            [plan.id(key), plan.runId],
          );
        });
      });
    }
    await readback(connection, plan, action === "create");
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
  // Fresh post-commit readback as well as the pre-commit invariant check.
  return readback(connection, plan, action === "create");
}

export const CANARY_HELP = `Usage: pnpm canary:fixtures [plan|create --apply|cleanup --apply] --run-id <id> [--purge-fixture-tokens]
Without a target, plan prints an offline inventory. With EGGHEAD_CANARY_DATABASE_URL
and exact EGGHEAD_CANARY_TARGET=host[:port]/database, plan checks cleanup schema
read-only before create. Create and cleanup both enforce that same schema guard.
Cleanup refuses unattributed verification tokens by default. --purge-fixture-tokens
attests that no other fixture window is open and authorizes deleting tokens at the
four exact fixture email identifiers. Plan prints its count and attestation.
The eh-erased CB fixture is a plain user with no grant. It is only erased for
sign-in once the custodian separately adds its ErasureSuppression row.
An empty eh-erased mailbox only counts as a pass if eh-paid received its link
in the same run. This script never writes suppression or checks mailboxes.`;

export async function main(
  args = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      apply: { type: "boolean", default: false },
      "run-id": { type: "string" },
      "purge-fixture-tokens": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(CANARY_HELP);
    return;
  }
  const action = z.enum(["plan", "create", "cleanup"]).parse(positionals[0] ?? "plan");
  if (positionals.length > 1 || (action === "plan" && values.apply))
    throw new Error("Usage: canary:fixtures [plan|create --apply|cleanup --apply] --run-id <id>");
  if (action !== "plan" && !values.apply) throw new Error("Writes require --apply");
  if (action === "create" && values["purge-fixture-tokens"])
    throw new Error("--purge-fixture-tokens is only valid for plan or cleanup");
  const tokenPurge = {
    enabled: values["purge-fixture-tokens"],
    attestation: values["purge-fixture-tokens"]
      ? "Operator attests no other fixture window is open"
      : "Not supplied; token cleanup will refuse while matching tokens exist",
    scope:
      "Only the four exact fixture email identifiers; may delete another synthetic run's pending links",
  };
  const plan = canaryPlan(runSchema.parse(values["run-id"]));
  const hasTarget =
    env["EGGHEAD_CANARY_DATABASE_URL"] !== undefined || env["EGGHEAD_CANARY_TARGET"] !== undefined;
  const target = action === "plan" && !hasTarget ? null : canaryTarget(env);
  console.log(
    `Target host/database: ${target?.target ?? "offline (no connection)"}; run=${plan.runId}`,
  );
  console.log(
    JSON.stringify(
      {
        action,
        verificationTokenPurge: tokenPurge,
        users: plan.users,
        rows: Object.fromEntries(tables.map((table) => [table.name, table.keys.map(plan.id)])),
        authRows: Object.fromEntries(
          authTables.map((table) => [
            table.name,
            {
              column: table.column,
              values: authValues(table, plan),
            },
          ]),
        ),
        grants: {
          type: "egghead_all_access_subscription",
          renewedAt: plan.now.toISOString(),
          expiresAt: plan.expiresAt.toISOString(),
        },
        suppression: "NOT WRITTEN",
        erasureHmacInput: "sec-test+eh-erased@qa.ratking.sh",
      },
      null,
      2,
    ),
  );
  if (!target) return;
  const connection = await mysql.createConnection(mysqlConnectionOptionsFromUrl(target.raw));
  try {
    if (action === "plan") {
      await assertCleanupSchema(connection);
      await assertAuthOwners(connection, plan);
      const counts = await authCounts(connection, plan);
      console.log(
        JSON.stringify({
          authRows: counts,
          verificationTokenPurge: { ...tokenPurge, count: counts["egghead_VerificationToken"] },
        }),
      );
      console.log("PASS plan cleanup-schema preflight (read-only)");
      return;
    }
    const counts = await applyCanary(connection, plan, action, {
      purgeFixtureTokens: tokenPurge.enabled,
    });
    console.log(JSON.stringify(counts));
    console.log(`PASS ${action} readback${action === "cleanup" ? ": zero rows for run id" : ""}`);
  } finally {
    await connection.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    if (error instanceof CleanupSchemaRefusal || error instanceof TokenPurgeRefusal) {
      console.error(`FAIL canary fixtures: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    // Driver errors can contain connection details or SQL values. Never print them here.
    console.error(
      "FAIL canary fixtures: operation refused or readback failed; no credentials printed. Check target, run id, existing fixture addresses, ownership markers and DB permissions.",
    );
    process.exitCode = 1;
  });
}
