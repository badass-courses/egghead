import { suppressionHmac, normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { performance } from "node:perf_hooks";
import {
  identityColumn,
  policyTables,
  moneyTables,
  userColumns,
  sha,
  type Cell,
  type Column,
  type Change,
  type Match,
  type Row,
  type Snapshot,
} from "./erasure-cb-model";
import { identifier, queryRows, deadlineTimeout, type Db } from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { refuse } from "./erasure-cb-evidence";

export type Hit = {
  hmac: string;
  table: string;
  key: Row;
  column: string;
  kind: "email" | "reference";
};
export type Discovery = {
  matches: Map<string, Match>;
  tombstones: Row[];
  hits: Hit[];
  blockers: string[];
  userBlockers: Map<string, string[]>;
  scannedRows: number;
};
const textType = (c: Column) => /char|text|json|enum/.test(c.dataType);
const primary = (columns: Column[], table: string) =>
  columns.filter((c) => c.table === table && c.primary).map((c) => c.column);
export async function walk(input: {
  db: Db;
  table: string;
  columns: Column[];
  select: string[];
  filter?: string;
  values?: Cell[];
  lock?: boolean;
  deadlineAt?: number;
  page: (rows: Row[]) => Promise<void>;
}) {
  const keys = primary(input.columns, input.table);
  if (!keys.length) refuse("TABLE_PRIMARY_KEY_MISSING");
  const selected = [...new Set([...keys, ...input.select])];
  const next = async (cursor: Cell[] | null): Promise<void> => {
    const where = [input.filter ?? "1=1"];
    const values = [...(input.values ?? [])];
    if (cursor) {
      where.push(`(${keys.map(identifier).join(",")}) > (${keys.map(() => "?").join(",")})`);
      values.push(...cursor);
    }
    const rows = await queryRows(
      input.db,
      `SELECT ${selected.map(identifier).join(",")} FROM ${identifier(input.table)} WHERE ${where.join(" AND ")} ORDER BY ${keys.map(identifier).join(",")} LIMIT 250${input.lock ? " FOR UPDATE" : ""}`,
      values,
      deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
    await input.page(rows);
    if (rows.length === 250) {
      const last = rows.at(-1);
      if (!last) refuse("PAGE_CURSOR_MISSING");
      return next(keys.map((k) => last[k] ?? null));
    }
  };
  await next(null);
}
const collect = (v: unknown): string[] =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(collect)
      : v && typeof v === "object"
        ? Object.entries(v).flatMap(([name, value]) => [name].concat(collect(value)))
        : [];
function strings(value: Cell): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return [value].concat(collect(parsed));
  } catch {
    return [value];
  }
}
export function extractEmails(value: string): string[] {
  const decoded = value.replace(/%40/gi, "@").replace(/&#(?:0*64|x0*40);|&commat;/gi, "@");
  const edge = /^[\s[\]{}()<>“”‘’"'*|`.,!?;:]+|[\s[\]{}()<>“”‘’"'*|`.,!?;:]+$/gu;
  return [
    ...new Set(
      [decoded, ...(decoded.match(/[^\s<>"'(),;:/?=&]+@[^\s<>"'(),;:/?=&]+/g) ?? [])]
        .map((email) => email.replace(edge, ""))
        .filter((email) => email.includes("@")),
    ),
  ];
}
const mappedEmail = (table: string, column: string) =>
  (table === "egghead_User" && column === "email") ||
  (table === "egghead_Account" && ["email", "providerAccountId", "fields"].includes(column));
export async function discover(
  db: Db,
  columns: Column[],
  key: string,
  options: {
    fullPayloads?: boolean;
    references?: Map<string, Set<string>>;
    expectedCandidateSha?: string;
    requiredHashes?: string[];
  } = {},
): Promise<Discovery> {
  columns = columns.filter((column) => column.table.startsWith("egghead_"));
  const result: Discovery = {
    matches: new Map(),
    tombstones: [],
    hits: [],
    blockers: [],
    userBlockers: new Map(),
    scannedRows: 0,
  };
  await walk({
    db,
    table: "egghead_ErasureSuppression",
    columns,
    select: ["hmac", "createdAt", "liftedAt"],
    filter: "liftedAt IS NULL",
    page: async (rows) => {
      result.tombstones.push(...rows);
    },
  });
  const hashes = new Set([
    ...result.tombstones.map((r) => z.string().parse(r["hmac"])),
    ...(options.requiredHashes ?? []),
  ]);
  const cache = new Map<string, string>(),
    references = new Map<string, Set<string>>(),
    seenHits = new Set<string>();
  const reference = (value: Cell | undefined, hmac: string) => {
    if (typeof value !== "string") return;
    const owners = references.get(value) ?? new Set<string>();
    owners.add(hmac);
    references.set(value, owners);
  };
  const hit = (
    hmac: string,
    table: string,
    row: Row,
    column: string,
    kind: "email" | "reference",
  ) => {
    const keyRow = Object.fromEntries(
      primary(columns, table).map((name) => [name, row[name] ?? null]),
    );
    const identity = sha({ hmac, table, keyRow, column, kind });
    if (!seenHits.has(identity)) {
      seenHits.add(identity);
      result.hits.push({ hmac, table, key: keyRow, column, kind });
    }
  };
  const scan = async (table: string, census: boolean) => {
    const select = columns.filter((c) => c.table === table && textType(c)).map((c) => c.column);
    if (!select.length) return;
    if (!primary(columns, table).length) {
      refuse("UNSCANNABLE_TABLE:" + table);
    }
    await walk({
      db,
      table,
      columns,
      select,
      page: async (rows) => {
        result.scannedRows += rows.length;
        await sequence(rows, async (row) => {
          await sequence(select, async (column) => {
            const values = strings(row[column] ?? null);
            for (const value of values)
              for (const hmac of references.get(value) ?? [])
                hit(hmac, table, row, column, "reference");
            const emails = values.flatMap(extractEmails);
            await sequence([...new Set(emails.filter((s) => s.includes("@")))], async (email) => {
              const normalized = normalizeSuppressionEmail(email);
              const hmac = cache.get(normalized) ?? (await suppressionHmac(normalized, key));
              if (cache.size > 10000) cache.clear();
              cache.set(normalized, hmac);
              if (!hashes.has(hmac)) return;
              hit(hmac, table, row, column, "email");
              if (!census || !mappedEmail(table, column)) return;
              const id = table === "egghead_User" ? row["id"] : row["userId"];
              if (typeof id !== "string") {
                result.blockers.push("ACCOUNT_EMAIL_WITHOUT_USER");
                return;
              }
              const existing = result.matches.get(id);
              if (existing && existing.hmac !== hmac)
                result.userBlockers.set(id, ["MULTIPLE_SUPPRESSED_IDENTITIES_FOR_USER"]);
              result.matches.set(id, {
                hmac,
                rawEmails: [...new Set([...(existing?.rawEmails ?? []), email])],
              });
            });
          });
        });
      },
    });
  };
  // Establish the complete identity census before examining arbitrary payload references.
  await sequence(["egghead_User", "egghead_Account"], (table) => scan(table, true));
  const matchedHashes = new Set([...result.matches.values()].map((m) => m.hmac));
  const candidateSha = sha(
    JSON.stringify({ version: 2, hmacs: [...matchedHashes].toSorted() }) + "\n",
  );
  if (options.expectedCandidateSha && candidateSha !== options.expectedCandidateSha)
    refuse("RAILS_CANDIDATE_SET_MISMATCH");
  if (options.fullPayloads === false) return result;
  for (const [id, match] of result.matches) reference(id, match.hmac);
  for (const [id, owners] of options.references ?? [])
    for (const hmac of owners) if (matchedHashes.has(hmac)) reference(id, hmac);
  // Bootstrap retained provider/local financial references with bounded, candidate-key reads.
  const relation = async (
    table: string,
    column: string,
    values: string[],
    owners: (row: Row) => Set<string>,
  ) => {
    if (!columns.some((c) => c.table === table && c.column === column)) return;
    const chunks = Array.from({ length: Math.ceil(values.length / 100) }, (_, i) =>
      values.slice(i * 100, (i + 1) * 100),
    );
    await sequence(chunks, async (chunk) =>
      walk({
        db,
        table,
        columns,
        select: columns.filter((c) => c.table === table && textType(c)).map((c) => c.column),
        filter: identifier(column) + " IN (" + chunk.map(() => "?").join(",") + ")",
        values: chunk,
        page: async (rows) => {
          for (const row of rows)
            for (const hmac of owners(row)) {
              reference(row["id"], hmac);
              reference(row["identifier"], hmac);
            }
        },
      }),
    );
  };
  await relation("egghead_MerchantCustomer", "userId", [...result.matches.keys()], (row) => {
    const match = typeof row["userId"] === "string" ? result.matches.get(row["userId"]) : undefined;
    return new Set(match ? [match.hmac] : []);
  });
  const ownedReferences = () => [...references.keys()];
  await relation(
    "egghead_MerchantCharge",
    "userId",
    [...result.matches.keys()],
    (row) => references.get(String(row["userId"])) ?? new Set<string>(),
  );
  await relation(
    "egghead_MerchantSubscription",
    "merchantCustomerId",
    ownedReferences(),
    (row) => references.get(String(row["merchantCustomerId"])) ?? new Set<string>(),
  );
  await sequence(
    [...new Set(columns.map((c) => c.table))]
      .filter((t) => t !== "egghead_ErasureSuppression")
      .toSorted(),
    (table) => scan(table, false),
  );
  return result;
}
export async function schemaSql(db: Db, columns: Column[]) {
  const parts: string[] = [];
  await sequence([...new Set(columns.map((c) => c.table))].toSorted(), async (table) => {
    const row = (await queryRows(db, `SHOW CREATE TABLE ${identifier(table)}`))[0];
    const ddl = row?.["Create Table"];
    if (typeof ddl !== "string") refuse("SCHEMA_CAPTURE_FAILED");
    parts.push(ddl.replace(/ AUTO_INCREMENT=\d+/g, "") + ";");
  });
  return parts.join("\n\n") + "\n";
}
const orderedCells = (value: Row) =>
  Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b));
export async function lockPrimaryRows(
  db: Db,
  columns: Column[],
  table: string,
  rows: Row[],
  deadlineAt?: number,
): Promise<Row[]> {
  const keys = primary(columns, table);
  if (!keys.length) refuse(`TABLE_PRIMARY_KEY_MISSING:${table}`);
  const result: Row[] = [];
  await sequence(rows, async (row) => {
    const locked = await queryRows(
      db,
      `SELECT * FROM ${identifier(table)} WHERE ${keys.map((column) => `${identifier(column)} <=> ?`).join(" AND ")} LIMIT 1 FOR UPDATE`,
      keys.map((column) => row[column] ?? null),
      deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
    const actual = locked[0];
    if (locked.length !== 1 || !actual || sha(orderedCells(actual)) !== sha(orderedCells(row)))
      refuse("LOCKED_PRIMARY_KEY_DRIFT");
    result.push(...locked);
  });
  return result;
}
export async function targeted(input: {
  db: Db;
  columns: Column[];
  id: string;
  match: Match;
  discovery: Discovery;
  lock?: boolean;
  deadlineAt?: number;
}): Promise<Snapshot> {
  const { db, columns: allColumns, id, match, discovery, lock } = input;
  const columns = allColumns.filter((column) => column.table.startsWith("egghead_"));
  const readDeadline = input.deadlineAt ?? performance.now() + 10000;
  const data: Snapshot = {};
  const seen = new Set<string>();
  const rowKeys = new Map<string, Set<string>>();
  const append = (table: string, rows: Row[]) => {
    const target = data[table] ?? [],
      keys = primary(columns, table),
      present = rowKeys.get(table) ?? new Set<string>();
    for (const row of rows) {
      const rowKey = JSON.stringify(keys.map((name) => row[name]));
      if (!present.has(rowKey)) {
        present.add(rowKey);
        target.push(row);
      }
    }
    rowKeys.set(table, present);
    data[table] = target;
  };
  const appendChecked = async (table: string, rows: Row[]) => {
    if (!lock) {
      append(table, rows);
      return;
    }
    // Relation predicates may be unindexed. Never lock their scans: lock exact primary keys only.
    append(table, await lockPrimaryRows(db, columns, table, rows, readDeadline));
  };
  const read = async (table: string, column: string, raw: Cell[]) => {
    const values = [...new Set(raw.filter((v) => v !== null))];
    if (!values.length || !columns.some((c) => c.table === table && c.column === column)) return;
    const token = sha({ table, column, values });
    if (seen.has(token)) return;
    seen.add(token);
    const chunks = Array.from({ length: Math.ceil(values.length / 100) }, (_, index) =>
      values.slice(index * 100, (index + 1) * 100),
    );
    await sequence(chunks, async (chunk) =>
      walk({
        db,
        table,
        columns,
        select: columns.filter((c) => c.table === table).map((c) => c.column),
        filter: `${identifier(column)} IN (${chunk.map(() => "?").join(",")})`,
        values: chunk,
        deadlineAt: readDeadline,
        page: (rows) => appendChecked(table, rows),
      }),
    );
  };
  data["egghead_User"] = [];
  await read("egghead_ErasureSuppression", "hmac", [match.hmac]);
  await read("egghead_User", "id", [id]);
  // Match the grant writer: financial ownership locks precede grant locks.
  await read("egghead_MerchantCustomer", "userId", [id]);
  await sequence(
    [...policyTables].filter((table) => table !== "egghead_User"),
    async (table) => {
      await sequence([...userColumns], (column) => read(table, column, [id]));
    },
  );
  const get = (table: string, column = "id") =>
    (data[`egghead_${table}`] ?? []).map((r) => r[column] ?? null);
  // Four edges: user -> customer -> charge -> purchase -> transfer/session.
  await sequence([0, 1, 2, 3], async () => {
    const memberships = (data["egghead_OrganizationMembership"] ?? [])
      .filter((r) => r["userId"] === id)
      .map((r) => r["id"] ?? null);
    await sequence([...policyTables], async (table) => {
      await read(table, "organizationMembershipId", memberships);
      await read(table, "createdByOrganizationMembershipId", memberships);
    });
    await read("egghead_MerchantCharge", "merchantCustomerId", get("MerchantCustomer"));
    await read("egghead_MerchantSubscription", "merchantCustomerId", get("MerchantCustomer"));
    await read("egghead_Purchase", "merchantChargeId", get("MerchantCharge"));
    await read("egghead_Subscription", "merchantSubscriptionId", get("MerchantSubscription"));
    await read("egghead_MerchantSession", "id", get("Purchase", "merchantSessionId"));
    await read("egghead_PurchaseUserTransfer", "purchaseId", get("Purchase"));
    const organizations = [...policyTables].flatMap((table) =>
      (data[table] ?? []).map((r) => r["organizationId"] ?? null),
    );
    await read("egghead_Organization", "id", organizations);
    await read("egghead_OrganizationMembership", "organizationId", get("Organization"));
  });
  await sequence(
    discovery.hits.filter((hit) => hit.hmac === match.hmac),
    async (hit) => {
      const token = sha({ table: hit.table, key: hit.key });
      if (seen.has(token)) return;
      seen.add(token);
      await walk({
        db,
        table: hit.table,
        columns,
        select: columns.filter((c) => c.table === hit.table).map((c) => c.column),
        filter: Object.keys(hit.key)
          .map((name) => `${identifier(name)} <=> ?`)
          .join(" AND "),
        values: Object.values(hit.key),
        deadlineAt: readDeadline,
        page: (rows) => appendChecked(hit.table, rows),
      });
    },
  );
  // Preserve empty required tables for the planner, not an unfiltered data snapshot.
  for (const table of policyTables) data[table] ??= [];
  return data;
}
export function heldOwnSnapshot(
  snapshot: Snapshot,
  id: string,
  committed: Change[] = [],
): Snapshot {
  const memberIds = new Set(
    (snapshot["egghead_OrganizationMembership"] ?? [])
      .filter((row) => row["userId"] === id)
      .map((row) => row["id"]),
  );
  const customerIds = new Set(
    (snapshot["egghead_MerchantCustomer"] ?? [])
      .filter((row) => row["userId"] === id)
      .map((row) => row["id"]),
  );
  return Object.fromEntries(
    Object.entries(snapshot).map(([table, rows]) => [
      table,
      rows
        .filter(
          (row) =>
            table === "egghead_ErasureSuppression" ||
            (table === "egghead_User" && row["id"] === id) ||
            row["userId"] === id ||
            row["personalOrganizationUserId"] === id ||
            memberIds.has(row["organizationMembershipId"]) ||
            customerIds.has(row["merchantCustomerId"]),
        )
        .flatMap((row) => {
          const change = committed.find(
            (entry) =>
              entry.table === table &&
              Object.entries(entry.key).every(([column, value]) => row[column] === value),
          );
          return change ? (change.set === null ? [] : [{ ...row, ...change.set }]) : [row];
        })
        .toSorted((a, b) => sha(a).localeCompare(sha(b))),
    ]),
  );
}
export function findingsFor(discovery: Discovery) {
  const result = new Map<string, string[]>();
  for (const hit of discovery.hits) {
    if (
      !policyTables.has(hit.table) ||
      (hit.kind === "email"
        ? !mappedEmail(hit.table, hit.column) &&
          !["identifier", "inviteEmail", "acceptedEmail", "fields", "payload", "metadata"].includes(
            hit.column,
          )
        : !(
            userColumns.has(hit.column) ||
            ["fields", "payload", "metadata"].includes(hit.column) ||
            (hit.table === "egghead_User" && hit.column === "id") ||
            (moneyTables.some((name) => `egghead_${name}` === hit.table) &&
              [
                "id",
                "identifier",
                "merchantCustomerId",
                "merchantChargeId",
                "merchantSubscriptionId",
                "merchantSessionId",
              ].includes(hit.column)) ||
            hit.column === "purchaseId" ||
            mappedEmail(hit.table, hit.column)
          ))
    ) {
      const findings = result.get(hit.hmac) ?? [];
      findings.push(`UNMAPPED_PAYLOAD_COLUMN:${hit.table}.${hit.column}`);
      result.set(hit.hmac, findings);
    }
  }
  return result;
}
export function schemaIdentityFindings(columns: Column[]) {
  const known = new Set([
    ...userColumns,
    "email",
    "inviteEmail",
    "acceptedEmail",
    "merchantCustomerId",
    "emailListSubscriberId",
    "respondentKey",
    "legacyRailsUserId",
    "legacyContactId",
    "createdByOrganizationMembershipId",
  ]);
  return columns
    .filter(
      (c) =>
        identityColumn(c.column) &&
        c.table !== "egghead_ErasureSuppression" &&
        (!policyTables.has(c.table) || !known.has(c.column)),
    )
    .map((c) => `UNMAPPED_IDENTITY_COLUMN:${c.table}.${c.column}`);
}
