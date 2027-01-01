import { checkDeliveryLinks, openedContacts } from "./erasure-cb-delivery-links";
import { contactHash, linkTable } from "../apps/web/src/old-mail/identity";
import { markerSql, markerMatches } from "../apps/web/src/marketing/marker";
import { isImportedOrganization, organizationLinks } from "./erasure-cb-organization";
import { suppressionHmac, normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { performance } from "node:perf_hooks";
import {
  isOwnedTable,
  marketingListFits,
  retainedWriterPolicies,
  policyTables,
  moneyTables,
  userColumns,
  sha,
  type Cell,
  type Column,
  type Change,
  type Match,
  type RailsFacts,
  type Row,
  type Snapshot,
} from "./erasure-cb-model";
import {
  identifier,
  queryRows,
  deadlineTimeout,
  primaryKeyBatches,
  PRIMARY_KEY_BATCH_SIZE,
  isReadBudgetError,
  type Db,
} from "./erasure-cb-store";
import { sequence } from "./erasure-cb-sequence";
import { refuse } from "./erasure-cb-evidence";
import { extractEmails } from "./erasure-cb-email";
import {
  readAccess,
  invalidateReadAccess,
  afterKey,
  pageSql,
  READ_PAGE_SIZE,
  nextScanPageSize,
} from "./erasure-cb-page";
import { errorCode } from "./erasure-cb-evidence";
import {
  LEGACY_INDEX_TABLE,
  legacyIndexSubject,
  type LegacyIndexAccess,
} from "./erasure-cb-legacy-index";
import type { Neighbour } from "./erasure-cb-shared-address";
import {
  NATIVE_SIGNUP_INTENT_TABLE,
  SIGNUP_LINK_TOKEN_NAMESPACE,
  identityTokenIdentifiers,
} from "../apps/web/src/signup/native-signup-identifiers";

export type Hit = {
  hmac: string;
  table: string;
  key: Row;
  column: string;
  kind: "email" | "reference" | "user-reference";
  /** It names an account this run already deleted, not a newer one at the address. */
  erasedAccount?: true;
  /** The account the row belongs to, if it says. */
  owner?: string;
  /** When the row was made. Missing if its table doesn't say. */
  createdAt?: Cell;
};
export type Discovery = {
  matches: Map<string, Match>;
  tombstones: Row[];
  hits: Hit[];
  blockers: string[];
  userBlockers: Map<string, string[]>;
  scannedRows: number;
  deliveryLinksCheckedInSql?: number;
  /** What each scan of a whole table cost. */
  scans: { table: string; rows: number; pages: number; ms: number }[];
};
function charactersIn(rows: readonly Row[]) {
  let total = 0;
  for (const row of rows)
    for (const value of Object.values(row)) if (typeof value === "string") total += value.length;
  return total;
}
const binaryType = (c: Column) => /blob|binary/.test(c.dataType);
const textType = (c: Column) => /char|text|json|enum/.test(c.dataType) || binaryType(c);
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
  decodeBinary?: boolean;
  pageSize?: number;
  /** Let the pages grow. Only without a filter, a lock or a size of its own. */
  grow?: boolean;
  page: (rows: Row[]) => Promise<void | false>;
}) {
  const scan =
    input.grow === true &&
    input.filter === undefined &&
    input.pageSize === undefined &&
    !input.lock;
  let pageSize = input.pageSize ?? READ_PAGE_SIZE;
  const declaredKeys = primary(input.columns, input.table);
  if (!declaredKeys.length) refuse("TABLE_PRIMARY_KEY_MISSING");
  let access = await readAccess(
    input.db,
    input.table,
    declaredKeys,
    input.filter,
    input.deadlineAt,
  );
  if (
    input.decodeBinary &&
    access.order.some((key) =>
      input.columns.some(
        (column) =>
          column.table === input.table &&
          column.column === key &&
          binaryType(column) &&
          !column.primary,
      ),
    )
  )
    access = {
      index: "PRIMARY",
      primary: access.primary,
      order: access.primary,
      windowed: input.filter !== undefined,
    };
  const keys = access.primary;
  const pageColumns = keys.map((key) => {
    const foundColumn = input.columns.find(
      (column) => column.table === input.table && column.column === key && column.primary,
    );
    if (!foundColumn) refuse("PRIMARY_INDEX_LAYOUT_DRIFT");
    return foundColumn;
  });
  const selected = [...new Set([...keys, ...access.order, ...input.select])];
  const next = async (cursor: Cell[] | null): Promise<void> => {
    const boundary = afterKey(access.order, cursor);
    const size = pageSize;
    const where = [boundary.where];
    const values = [...boundary.values];
    let window: Row[] | undefined;
    if (access.windowed) {
      // Find at most one physical PK window before applying a sparse/unindexed filter.
      window = await queryRows(
        input.db,
        pageSql({
          table: input.table,
          select: keys.map(identifier),
          order: keys,
          index: "PRIMARY",
          where: boundary.where,
          pageSize: size,
        }),
        boundary.values,
        deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
        `walk.${input.table}.window`,
      );
      if (!window.length) return;
      const batches = primaryKeyBatches(pageColumns, input.table, window);
      where.length = 0;
      values.length = 0;
      where.push("(" + batches.map((batch) => batch.where).join(" OR ") + ")");
      values.push(...batches.flatMap((batch) => batch.values));
    }
    if (input.filter) {
      where.push(input.filter);
      values.push(...(input.values ?? []));
    }
    const asked = performance.now();
    const rows = await queryRows(
      input.db,
      pageSql({
        table: input.table,
        select: selected.map((name) =>
          input.decodeBinary &&
          input.columns.some(
            (c) => c.table === input.table && c.column === name && binaryType(c) && !c.primary,
          )
            ? `CONVERT(${identifier(name)} USING utf8mb4) AS ${identifier(name)}`
            : identifier(name),
        ),
        order: access.order,
        index: access.index,
        where: where.join(" AND "),
        pageSize: size,
        ...(input.lock ? { lock: true } : {}),
        ...(scan ? { scan: true } : {}),
      }),
      values,
      deadlineTimeout(input.deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
      `walk.${input.table}.${access.windowed ? "window_filter" : "index_page"}`,
    );
    if (scan)
      pageSize = nextScanPageSize({
        size,
        ms: performance.now() - asked,
        characters: charactersIn(rows),
      });
    if ((await input.page(rows)) === false) return;
    const progress = window ?? rows;
    if (progress.length === size) {
      const last = progress.at(-1);
      if (!last) refuse("PAGE_CURSOR_MISSING");
      return next(access.order.map((k) => last[k] ?? null));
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
const mappedEmail = (table: string, column: string) =>
  (table === "egghead_User" && column === "email") ||
  (table === NATIVE_SIGNUP_INTENT_TABLE && column === "email") ||
  (table === "egghead_Account" && ["email", "providerAccountId", "fields"].includes(column));
/** A row of these two can hold a whole lesson's text, so their pages never grow. */
const scanPages = (table: string) => {
  if (table === "egghead_ContentResource") return { pageSize: 25 };
  return { grow: table !== "egghead_ContentResourceVersion" };
};
export async function discover(
  db: Db,
  columns: Column[],
  key: string,
  options: {
    fullPayloads?: boolean;
    references?: Map<string, Set<string>>;
    expectedCandidateSha?: string;
    /** Hashes the evidence has to cover besides everyone found here. */
    alsoInCandidates?: readonly string[];
    requiredHashes?: string[];
    /** People already deleted, with the ids of their deleted memberships. */
    requiredSubjects?: { id: string; hmac: string; memberships: string[] }[];
    onReadTimeout?: (error: unknown) => Promise<void>;
  } = {},
): Promise<Discovery> {
  columns = columns.filter((column) => isOwnedTable(column.table));
  const result: Discovery = {
    matches: new Map(),
    tombstones: [],
    hits: [],
    blockers: [],
    userBlockers: new Map(),
    scannedRows: 0,
    scans: [],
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
    subjects = new Map<string, string>(),
    seenHits = new Set<string>();
  const reference = (value: Cell | undefined, hmac: string) => {
    if (typeof value !== "string") return;
    const owners = references.get(value) ?? new Set<string>();
    owners.add(hmac);
    references.set(value, owners);
  };
  // A row can name only the membership, never the person, as a membership's role does.
  const erasedIds = (options.requiredSubjects ?? []).flatMap(({ id, hmac, memberships }) =>
    [id, ...memberships].map((value) => ({ value, hmac })),
  );
  const erasedAccounts = new Set(erasedIds.map(({ value }) => value));
  const dated = new Set(
    columns.filter((column) => column.column === "createdAt").map((column) => column.table),
  );
  const hit = (
    hmac: string,
    table: string,
    row: Row,
    column: string,
    kind: Hit["kind"],
    value?: string,
  ) => {
    const erased =
      value !== undefined && erasedAccounts.has(value) ? { erasedAccount: true as const } : {};
    const keyRow = Object.fromEntries(
      primary(columns, table).map((name) => [name, row[name] ?? null]),
    );
    const identity = sha({ hmac, table, keyRow, column, kind, ...erased });
    if (!seenHits.has(identity)) {
      seenHits.add(identity);
      const owner = table === "egghead_User" ? row["id"] : row["userId"];
      result.hits.push({
        hmac,
        table,
        key: keyRow,
        column,
        kind,
        ...erased,
        ...(typeof owner === "string" ? { owner } : {}),
        ...(dated.has(table) ? { createdAt: row["createdAt"] ?? null } : {}),
      });
    }
  };
  const scan = async (table: string, census: boolean) => {
    if (table === linkTable) {
      const count = await checkDeliveryLinks(db);
      if (count !== null) {
        result.deliveryLinksCheckedInSql = count;
        return;
      }
    }
    const select = columns.filter((c) => c.table === table && textType(c)).map((c) => c.column);
    if (!select.length) return;
    if (!primary(columns, table).length) {
      refuse("UNSCANNABLE_TABLE:" + table);
    }
    const cost = { table, rows: 0, pages: 0, ms: 0 };
    const began = performance.now();
    result.scans.push(cost);
    await walk({
      db,
      table,
      columns,
      select: dated.has(table) ? [...select, "createdAt"] : select,
      decodeBinary: true,
      ...scanPages(table),
      page: async (rows) => {
        result.scannedRows += rows.length;
        cost.rows += rows.length;
        cost.pages++;
        await sequence(rows, async (row) => {
          await sequence(select, async (column) => {
            const values = strings(row[column] ?? null);
            for (const value of values)
              for (const hmac of references.get(value) ?? [])
                hit(
                  hmac,
                  table,
                  row,
                  column,
                  subjects.get(value) === hmac ? "user-reference" : "reference",
                  value,
                );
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
        cost.ms = Math.round(performance.now() - began);
      },
    });
  };
  // Establish the complete identity census before examining arbitrary payload references.
  await sequence(["egghead_User", "egghead_Account"], (table) => scan(table, true));
  const matchedHashes = new Set([...result.matches.values()].map((m) => m.hmac));
  const candidateSha = sha(
    JSON.stringify({
      version: 2,
      hmacs: [...new Set([...matchedHashes, ...(options.alsoInCandidates ?? [])])].toSorted(),
    }) + "\n",
  );
  if (options.expectedCandidateSha && candidateSha !== options.expectedCandidateSha)
    refuse("RAILS_CANDIDATE_SET_MISMATCH");
  if (options.fullPayloads === false) return result;
  for (const [id, match] of result.matches) {
    subjects.set(id, match.hmac);
    reference(id, match.hmac);
  }
  for (const { value, hmac } of erasedIds)
    if (hashes.has(hmac)) {
      subjects.set(value, hmac);
      reference(value, hmac);
    }
  for (const [id, owners] of options.references ?? [])
    for (const hmac of owners) if (matchedHashes.has(hmac)) reference(id, hmac);
  try {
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
      const match =
        typeof row["userId"] === "string" ? result.matches.get(row["userId"]) : undefined;
      return new Set(match ? [match.hmac] : []);
    });
    const ownedReferences = () => [...references.keys()];
    await relation("egghead_MerchantCharge", "userId", [...result.matches.keys()], (row) =>
      typeof row["userId"] === "string"
        ? (references.get(row["userId"]) ?? new Set<string>())
        : new Set<string>(),
    );
    await relation("egghead_MerchantSubscription", "merchantCustomerId", ownedReferences(), (row) =>
      typeof row["merchantCustomerId"] === "string"
        ? (references.get(row["merchantCustomerId"]) ?? new Set<string>())
        : new Set<string>(),
    );
    // This ledger defines the erased identities: broad payload discovery must not
    // treat its own suppression hashes as copied identity data. Read tombstones above.
    await sequence(
      [...new Set(columns.map((c) => c.table))]
        .filter((t) => t !== "egghead_ErasureSuppression")
        .toSorted(),
      (table) => scan(table, false),
    );
  } catch (error) {
    if (!isReadBudgetError(error) || !options.onReadTimeout) throw error;
    // Incomplete broad discovery cannot prove any candidate unaffected. Hold every
    // established identity rather than treating an unread page as absence.
    const reason = "DISCOVERY_READ_BUDGET_EXCEEDED:" + errorCode(error);
    result.blockers.push(reason);
    for (const id of result.matches.keys())
      result.userBlockers.set(id, [...(result.userBlockers.get(id) ?? []), reason]);
    await options.onReadTimeout(error);
  }
  return result;
}
export async function schemaSql(db: Db, columns: Column[]) {
  invalidateReadAccess(db);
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
/** Equal for equal rows, whatever order their columns were selected in. */
export const rowDigest = (row: Row) => sha(orderedCells(row));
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
  await sequence(primaryKeyBatches(columns, table, rows), async (batch) => {
    const locked = await queryRows(
      db,
      `SELECT * FROM ${identifier(table)} WHERE ${batch.where} ORDER BY ${keys.map(identifier).join(",")} FOR UPDATE`,
      batch.values,
      deadlineTimeout(deadlineAt, "TRANSACTION_READ_BUDGET_EXCEEDED"),
    );
    const keyOf = (row: Row) => JSON.stringify(keys.map((key) => row[key]));
    const byKey = new Map(locked.map((row) => [keyOf(row), row]));
    if (locked.length !== batch.rows.length || byKey.size !== locked.length)
      refuse("LOCKED_PRIMARY_KEY_DRIFT");
    for (const row of batch.rows) {
      const actual = byKey.get(keyOf(row));
      if (!actual || rowDigest(actual) !== rowDigest(row)) refuse("LOCKED_PRIMARY_KEY_DRIFT");
      result.push(actual);
    }
  });
  return result;
}
export async function targeted(input: {
  marketingKey: string | undefined;
  db: Db;
  columns: Column[];
  id: string;
  match: Match;
  discovery: Discovery;
  lock?: boolean;
  deadlineAt?: number;
  onLocks?: (cost: { rows: number; roundTrips: number }) => void;
  /** The index custody decision, this subject's Rails facts and who else is at their address. */
  legacyIndex?: {
    access: LegacyIndexAccess;
    rail: RailsFacts | undefined;
    neighbours: readonly Neighbour[];
  };
}): Promise<Snapshot> {
  const { db, columns: allColumns, id, match, discovery, lock } = input;
  const columns = allColumns.filter((column) => isOwnedTable(column.table));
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
    const keys = primary(columns, table),
      present = new Map(
        (data[table] ?? []).map((row) => [JSON.stringify(keys.map((key) => row[key])), row]),
      );
    const fresh = rows.filter((row) => {
      const previous = present.get(JSON.stringify(keys.map((key) => row[key])));
      if (previous && sha(previous) !== sha(row)) refuse("TARGET_CLOSURE_DRIFT");
      return !previous;
    });
    input.onLocks?.({
      rows: fresh.length,
      roundTrips: Math.ceil(fresh.length / PRIMARY_KEY_BATCH_SIZE),
    });
    if (!lock) {
      append(table, fresh);
      return;
    }
    // Non-primary relations stay unlocked; each complete PK is locked/rechecked only once.
    append(table, await lockPrimaryRows(db, columns, table, fresh, readDeadline));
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
  const marketing = "egghead_MarketingOptOut";
  const { marketingKey } = input;
  if (!marketingListFits(columns, Boolean(marketingKey))) refuse("MARKETING_LIST_UNAVAILABLE");
  if (marketingKey) {
    if (
      lock &&
      !markerMatches(
        await queryRows(
          db,
          markerSql + " FOR SHARE",
          [],
          deadlineTimeout(readDeadline, "TRANSACTION_READ_BUDGET_EXCEEDED"),
        ),
        marketingKey,
      )
    )
      refuse("MARKETING_LIST_UNAVAILABLE");
    const email = data["egghead_User"]?.[0]?.["email"];
    const addresses = [...match.rawEmails, ...(typeof email === "string" ? [email] : [])];
    const hashes = await Promise.all(
      addresses.map((address) => suppressionHmac(address, marketingKey)),
    );
    const linksPresent = columns.some((c) => c.table === linkTable);
    const contacts: string[] = [];
    if (linksPresent) {
      // Lock shortcuts before refusals. A shared address can lead to an
      // operator link for another member. Only the operator link proves it.
      await read("egghead_MemberEmailChange", "userId", [id]);
      const former = (data["egghead_MemberEmailChange"] ?? []).map((r) => r["oldHmac"] ?? null);
      await read(linkTable, "blockHash", [match.hmac, ...former]);
      const legacy = data["egghead_User"]?.[0]?.["legacyContactId"];
      if (typeof legacy === "string" && legacy) contacts.push(legacy.toLowerCase());
      const byAddress = data[linkTable] ?? [];
      contacts.push(...openedContacts(byAddress));
      // Keep the shortcut of a different member who once shared this address.
      await read("egghead_User", "legacyContactId", contacts);
      await read(linkTable, "contactHash", [
        ...byAddress.map((r) => r["contactHash"] ?? null),
        ...contacts.map((c) => contactHash(marketingKey, c)),
      ]);
    }
    await read(marketing, "identifier", [id, ...hashes, ...contacts]);
    const found = data[marketing] ?? [];
    const savedChoices = "egghead_MarketingSavedChoice";
    // Expand just the newly discovered rows. Every read uses the same
    // primary-key checks and locks as the initial lookup.
    const expand = async (offset: number, round: number): Promise<void> => {
      if (offset === found.length) return;
      if (round === 16) refuse("MARKETING_PROFILE_READ_LIMIT");
      const end = found.length;
      const next = found.slice(offset, end).filter((row) => row["kind"] !== "key");
      await read(
        marketing,
        "id",
        next.map((row) => row["originalId"] ?? null),
      );
      await read(
        marketing,
        "originalId",
        next.map((row) => row["id"] ?? null),
      );
      await read(
        marketing,
        "eventKey",
        next.map((row) => row["eventKey"] ?? null),
      );
      const profiles = next.filter((row) => row["kind"] === "contact" || row["kind"] === "cio");
      await read(
        marketing,
        "identifier",
        profiles.map((row) => row["identifier"] ?? null),
      );
      // The choices saved for these refusals and profiles, and everything the list has
      // about each: another refusal can say that a profile is somebody else's.
      await read(
        savedChoices,
        "refusalId",
        next.map((row) => row["id"] ?? null),
      );
      await read(
        savedChoices,
        "cioId",
        next.filter((row) => row["kind"] === "cio").map((row) => row["identifier"] ?? null),
      );
      const choices = data[savedChoices] ?? [];
      await read(
        marketing,
        "id",
        choices.map((row) => row["refusalId"] ?? null),
      );
      await read(
        marketing,
        "identifier",
        choices.map((row) => row["cioId"] ?? null),
      );
      return expand(end, round + 1);
    };
    await expand(0, 0);
    if (linksPresent)
      await read(
        linkTable,
        "contactHash",
        found.flatMap((row) =>
          row["kind"] === "contact" && typeof row["identifier"] === "string"
            ? [contactHash(marketingKey, row["identifier"])]
            : [],
        ),
      );
  }
  // Direct user-owned customer rows precede grants. Financial edge expansion follows later;
  // this is not global mapping-first ordering. A writer taking the same rows in another
  // order can deadlock with this one: MySQL stops one side, and either is safe to rerun.
  await read("egghead_MerchantCustomer", "userId", [id]);
  await sequence(
    [...policyTables].filter((table) => table !== "egghead_User"),
    async (table) => {
      await sequence([...userColumns], (column) => read(table, column, [id]));
    },
  );
  if (input.legacyIndex && input.legacyIndex.access.kind !== "absent") {
    const subject = await legacyIndexSubject(input.legacyIndex.access, {
      user: (data["egghead_User"] ?? []).find((row) => row["id"] === id),
      rawEmails: match.rawEmails,
      rail: input.legacyIndex.rail,
      neighbours: input.legacyIndex.neighbours,
    });
    await read(LEGACY_INDEX_TABLE, "railsUserId", [...subject.railsUserIds]);
    await read(LEGACY_INDEX_TABLE, "emailHmac", [...subject.emailHmacs]);
  }
  // Native signup rows carry this subject's suppression HMAC, not a user id, until fulfilment.
  // Sign-in link rows (token = user id) arrive through discovery's user-reference hits.
  await read(NATIVE_SIGNUP_INTENT_TABLE, "identityHmac", [match.hmac]);
  // An intent linked by userId (read with the policy tables above) can carry
  // another HMAC; its checkout token is keyed by that HMAC (Sol r1 data-3), and
  // so is any send-window marker.
  const intentHmacs = (data[NATIVE_SIGNUP_INTENT_TABLE] ?? [])
    .filter((row) => row["identityHmac"] === match.hmac || row["userId"] === id)
    .map((row) => row["identityHmac"])
    .filter((value) => typeof value === "string");
  await read(
    "egghead_VerificationToken",
    "identifier",
    [match.hmac, ...intentHmacs].flatMap(identityTokenIdentifiers),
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
    // Clearing an organization from our import needs proof that nothing hangs on it.
    const shared = new Set(
      (data["egghead_OrganizationMembership"] ?? [])
        .filter((r) => r["userId"] !== id)
        .map((r) => r["organizationId"]),
    );
    const alone = (data["egghead_Organization"] ?? [])
      .filter((r) => isImportedOrganization(r) && !shared.has(r["id"]))
      .map((r) => r["id"] ?? null);
    await sequence(organizationLinks, (table) => read(table, "organizationId", alone));
  });
  const hitKeys = new Map<string, Map<string, Row>>();
  // Retained-only writer ledgers are scanned globally, not locked or included in mutation closures.
  for (const hit of discovery.hits.filter(
    (entry) => entry.hmac === match.hmac && !retainedWriterPolicies.has(entry.table),
  )) {
    const token = JSON.stringify(primary(columns, hit.table).map((key) => hit.key[key]));
    if (rowKeys.get(hit.table)?.has(token)) continue;
    const wanted = hitKeys.get(hit.table) ?? new Map<string, Row>();
    wanted.set(token, hit.key);
    hitKeys.set(hit.table, wanted);
  }
  await sequence([...hitKeys], async ([table, wanted]) => {
    await sequence(primaryKeyBatches(columns, table, [...wanted.values()]), async (batch) => {
      const found = await queryRows(
        db,
        `SELECT * FROM ${identifier(table)} WHERE ${batch.where}`,
        batch.values,
        deadlineTimeout(readDeadline, "TRANSACTION_READ_BUDGET_EXCEEDED"),
      );
      if (found.length !== batch.rows.length) refuse("TARGET_REFERENCE_DRIFT");
      await appendChecked(table, found);
    });
  });
  // Preserve empty required tables for the planner, not an unfiltered data snapshot.
  for (const table of policyTables) data[table] ??= [];
  deadlineTimeout(readDeadline, "TRANSACTION_READ_BUDGET_EXCEEDED");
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
    if (retainedWriterPolicies.has(hit.table)) {
      if (hit.kind === "email" || hit.kind === "user-reference") {
        const findings = result.get(hit.hmac) ?? [];
        findings.push(`RETAINED_WRITER_PERSONAL_DATA:${hit.table}.${hit.column}`);
        result.set(hit.hmac, findings);
      }
      continue;
    }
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
            (hit.table === "egghead_MarketingOptOut" && hit.column === "identifier") ||
            // A native sign-in link stores the CB user id it signs in as its token.
            (hit.table === "egghead_VerificationToken" &&
              hit.column === "token" &&
              typeof hit.key["identifier"] === "string" &&
              hit.key["identifier"].startsWith(SIGNUP_LINK_TOKEN_NAMESPACE)) ||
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
