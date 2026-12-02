import { createHash, createHmac } from "node:crypto";
import { normalizeSuppressionEmail, suppressionHmac } from "@egghead/core/erasure-suppression";
import { z } from "zod";

export const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type Cell = z.infer<typeof scalar>;
export type Row = Record<string, Cell>;
export type Snapshot = Record<string, Row[]>;
export type Column = { table: string; column: string; dataType: string; primary: boolean };
export type Change = { table: string; key: Row; before: Row; set: Row | null };
export type Candidate = {
  id: string;
  hmac: string;
  group: "returned" | "paid" | "delete";
  liveSubscriptions: number;
  blockers: string[];
  changes: Change[];
};
export type StripeEvidence = Map<string, { live: number; latest: number }>;
export const TOMBSTONE = "erased";

// Explicit reviewed table policies. Unknown identity-bearing tables stop apply.
export const deleteTables = [
  "Account",
  "Session",
  "Profile",
  "UserPrefs",
  "UserRole",
  "UserPermission",
  "CommunicationPreference",
  "ContentContribution",
  "LessonProgress",
  "ResourceProgress",
  "DeviceAccessToken",
  "DeviceVerification",
  "PersonalAccessToken",
  "LegacyFeedToken",
  "Entitlement",
  "QuestionResponse",
  "Comment",
  "VerificationToken",
  "PurchaseUserTransfer",
  "Invite",
] as const;
export const moneyTables = [
  "Purchase",
  "MerchantCustomer",
  "MerchantCharge",
  "MerchantSubscription",
  "Subscription",
  "MerchantEvents",
  "MerchantSession",
] as const;
export const sharedTables = [
  "Organization",
  "OrganizationMembership",
  "OrganizationMembershipRole",
  "ContentResource",
  "ContentResourceVersion",
] as const;
export const policyTables = new Set<string>(
  ["User", ...deleteTables, ...moneyTables, ...sharedTables].map((s) => `egghead_${s}`),
);
const userColumns = new Set([
  "userId",
  "sourceUserId",
  "targetUserId",
  "invitedById",
  "verifiedByUserId",
  "createdById",
  "personalOrganizationUserId",
]);
const identityColumn = (name: string) =>
  userColumns.has(name) || /email|subscriber|respondent|user_?id/i.test(name);

export function sha(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}
export function keyed(value: unknown, key: string): string {
  return createHmac("sha256", key).update(JSON.stringify(value)).digest("hex");
}
export function date(value: Cell | undefined): number | null {
  if (typeof value !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(value)) return null;
  const parsed = Date.parse(
    /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value.replace(" ", "T")}Z`,
  );
  return Number.isFinite(parsed) ? parsed : null;
}
function rows(snapshot: Snapshot, table: string): Row[] {
  return snapshot[`egghead_${table}`] ?? [];
}
function ids(source: Row[]): Set<Cell> {
  return new Set(source.map((row) => row["id"] ?? null));
}
function collectStrings(v: unknown): string[] {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.flatMap(collectStrings);
  if (v !== null && typeof v === "object") return Object.values(v).flatMap(collectStrings);
  return [];
}
function strings(value: Cell | undefined): string[] {
  if (typeof value !== "string") return [];
  try {
    const decoded: unknown = JSON.parse(value);
    return collectStrings(decoded);
  } catch {
    return [value];
  }
}
export async function buildPlan(input: {
  snapshot: Snapshot;
  columns: Column[];
  key: string;
  asOf: number;
  stripe: StripeEvidence;
}): Promise<{ candidates: Candidate[]; blockers: string[] }> {
  const { snapshot, columns, key, asOf, stripe } = input;
  const blockers: string[] = [];
  for (const table of ["egghead_User", "egghead_ErasureSuppression"]) {
    if (!snapshot[table]) throw new Error("required erasure source table missing");
  }
  for (const column of columns) {
    if (
      identityColumn(column.column) &&
      !policyTables.has(column.table) &&
      column.table !== "egghead_ErasureSuppression"
    ) {
      blockers.push(`unmapped identity column: ${column.table}.${column.column}`);
    }
  }
  const tombstones = new Map<string, number>();
  for (const row of rows(snapshot, "ErasureSuppression")) {
    if (row["liftedAt"] !== null) continue;
    const hmac = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(row["hmac"]);
    const created = date(row["createdAt"]);
    if (created === null) throw new Error("invalid tombstone date");
    tombstones.set(hmac, created);
  }
  const emails = new Set(
    Object.values(snapshot).flatMap((source) =>
      source.flatMap((row) =>
        Object.values(row)
          .flatMap(strings)
          .filter((s) => s.includes("@"))
          .map(normalizeSuppressionEmail),
      ),
    ),
  );
  for (const user of rows(snapshot, "User"))
    emails.add(normalizeSuppressionEmail(z.string().parse(user["email"])));
  const digestCache = new Map(
    await Promise.all(
      [...emails]
        .filter(Boolean)
        .map(async (email) => [email, await suppressionHmac(email, key)] as const),
    ),
  );
  const digest = (email: string) => digestCache.get(normalizeSuppressionEmail(email)) ?? "";
  const candidates: Candidate[] = [];
  for (const user of rows(snapshot, "User")) {
    const email = z.string().parse(user["email"]);
    const hmac = digest(email);
    const erasedAt = tombstones.get(hmac);
    if (erasedAt === undefined) continue;
    const id = z.string().parse(user["id"]);
    const candidate: Candidate = {
      id,
      hmac,
      group: "delete",
      liveSubscriptions: 0,
      blockers: [],
      changes: [],
    };
    const memberships = rows(snapshot, "OrganizationMembership").filter((r) => r["userId"] === id);
    const membershipIds = ids(memberships);
    const organizations = rows(snapshot, "Organization").filter(
      (r) => r["personalOrganizationUserId"] === id,
    );
    const organizationIds = ids(organizations);
    const customers = rows(snapshot, "MerchantCustomer").filter((r) => r["userId"] === id);
    const customerIds = ids(customers);
    const charges = rows(snapshot, "MerchantCharge").filter(
      (r) => r["userId"] === id || customerIds.has(r["merchantCustomerId"] ?? null),
    );
    const chargeIds = ids(charges);
    const merchantSubscriptions = rows(snapshot, "MerchantSubscription").filter((r) =>
      customerIds.has(r["merchantCustomerId"] ?? null),
    );
    const subscriptionIds = ids(merchantSubscriptions);
    const purchases = rows(snapshot, "Purchase").filter(
      (r) =>
        r["userId"] === id ||
        membershipIds.has(r["organizationMembershipId"] ?? null) ||
        chargeIds.has(r["merchantChargeId"] ?? null),
    );
    const purchaseIds = ids(purchases);
    const subscriptions = rows(snapshot, "Subscription").filter((r) =>
      subscriptionIds.has(r["merchantSubscriptionId"] ?? null),
    );
    const merchantSessionIds = new Set(purchases.map((r) => r["merchantSessionId"] ?? null));
    const providerIds = new Set(
      [...customers, ...charges, ...merchantSubscriptions].flatMap((r) =>
        typeof r["identifier"] === "string" ? [r["identifier"]] : [],
      ),
    );
    const owns = (r: Row) =>
      Object.entries(r).some(
        ([column, value]) =>
          (userColumns.has(column) && value === id) ||
          ((column === "organizationMembershipId" ||
            column === "createdByOrganizationMembershipId") &&
            membershipIds.has(value)),
      );
    const selected = new Map<string, Row[]>();
    for (const table of policyTables) selected.set(table, (snapshot[table] ?? []).filter(owns));
    selected.set("egghead_User", [user]);
    selected.set("egghead_MerchantCustomer", customers);
    selected.set("egghead_MerchantCharge", charges);
    selected.set("egghead_MerchantSubscription", merchantSubscriptions);
    selected.set("egghead_Subscription", subscriptions);
    selected.set("egghead_Purchase", purchases);
    selected.set(
      "egghead_MerchantSession",
      rows(snapshot, "MerchantSession").filter((r) => merchantSessionIds.has(r["id"] ?? null)),
    );
    selected.set("egghead_Organization", organizations);
    selected.set(
      "egghead_OrganizationMembership",
      rows(snapshot, "OrganizationMembership").filter(owns),
    );
    selected.set(
      "egghead_OrganizationMembershipRole",
      rows(snapshot, "OrganizationMembershipRole").filter((r) =>
        membershipIds.has(r["organizationMembershipId"] ?? null),
      ),
    );
    selected.set(
      "egghead_PurchaseUserTransfer",
      rows(snapshot, "PurchaseUserTransfer").filter(
        (r) => owns(r) || purchaseIds.has(r["purchaseId"] ?? null),
      ),
    );
    const sessions = rows(snapshot, "Session").filter(owns);
    // Session has no createdAt. An extant session is unprovable historical activity: preserve.
    let returned = sessions.length > 0;
    const userCreated = date(user["createdAt"]);
    if (userCreated === null) candidate.blockers.push("missing user creation date");
    if (userCreated !== null && userCreated > erasedAt) returned = true;
    for (const table of [
      "LessonProgress",
      "ResourceProgress",
      "PersonalAccessToken",
      "DeviceAccessToken",
      "DeviceVerification",
      "Account",
    ]) {
      for (const row of selected.get(`egghead_${table}`) ?? []) {
        for (const name of ["createdAt", "updatedAt", "completedAt", "verifiedAt", "lastUsedAt"]) {
          const timestamp = date(row[name]);
          if (timestamp !== null && timestamp > erasedAt) returned = true;
        }
        if (table === "Account")
          candidate.blockers.push("OAuth account has no historical sign-in evidence");
      }
    }
    // Identity-bearing JSON may include last sign-in dates or imported timestamps.
    for (const [name, value] of Object.entries(user)) {
      if (/sign.?in|login/i.test(name) && value !== null) {
        const timestamp = date(value);
        if (timestamp === null) candidate.blockers.push("uninterpreted sign-in evidence");
        else if (timestamp > erasedAt) returned = true;
      }
    }
    for (const value of strings(user["fields"])) {
      const timestamp = date(value);
      if (timestamp !== null && timestamp > erasedAt) returned = true;
    }
    for (const row of [...purchases, ...subscriptions, ...merchantSubscriptions, ...charges]) {
      const created = date(row["createdAt"]);
      if (created === null) candidate.blockers.push("missing financial event date");
      else if (created > erasedAt) returned = true;
    }
    const stripeState = stripe.get(hmac);
    if (!stripeState) candidate.blockers.push("Stripe evidence missing");
    candidate.liveSubscriptions = stripeState?.live ?? 0;
    if ((stripeState?.latest ?? 0) > erasedAt) returned = true;
    const recent = purchases.some(
      (r) => r["status"] !== "Refunded" && (date(r["createdAt"]) ?? asOf) >= asOf - 365 * 86400000,
    );
    candidate.group = returned
      ? "returned"
      : candidate.liveSubscriptions > 0 || recent
        ? "paid"
        : "delete";
    // Scan email columns using the same HMAC, never SQL collation/equality. JSON strings are
    // matched exactly to known IDs/emails, not substrings or LIKE. Unmapped matches stop apply.
    for (const [table, source] of Object.entries(snapshot)) {
      if (table === "egghead_ErasureSuppression") continue;
      const jsonColumns = new Set(
        columns.filter((c) => c.table === table && c.dataType === "json").map((c) => c.column),
      );
      for (const row of source) {
        let hit = false;
        for (const [name, value] of Object.entries(row)) {
          if (
            typeof value === "string" &&
            (/email|^identifier$/i.test(name) || jsonColumns.has(name))
          ) {
            for (const str of strings(value)) {
              if (str === id || providerIds.has(str) || (str.includes("@") && digest(str) === hmac))
                hit = true;
            }
          }
        }
        if (!hit) continue;
        if (!policyTables.has(table)) {
          candidate.blockers.push(`unmapped identity payload: ${table}`);
          continue;
        }
        const list = selected.get(table) ?? [];
        if (!list.includes(row)) list.push(row);
        selected.set(table, list);
      }
    }
    for (const [table, source] of selected) {
      for (const row of source) {
        const primary = columns.filter((c) => c.table === table && c.primary).map((c) => c.column);
        const keyRow: Row = {};
        for (const column of primary) keyRow[column] = row[column] ?? null;
        if (!primary.length || Object.values(keyRow).includes(null)) {
          candidate.blockers.push(`missing primary key: ${table}`);
          continue;
        }
        let set: Row | null = null;
        if (table === "egghead_ContentContribution")
          candidate.blockers.push("seller/authorship contribution requires individual review");
        if (table === "egghead_User" && row["id"] !== id)
          candidate.blockers.push("another user identity copy requires review");
        if (moneyTables.some((s) => table === `egghead_${s}`)) {
          set = {};
          for (const column of Object.keys(row)) {
            if (column === "label") set[column] = TOMBSTONE;
            if (column === "userId") set[column] = table === "egghead_Purchase" ? null : TOMBSTONE;
            if (
              column === "organizationMembershipId" ||
              column === "organizationId" ||
              column === "ip_address" ||
              /email/i.test(column)
            )
              set[column] = null;
            if (["fields", "payload"].includes(column)) {
              set[column] = "{}";
              if (typeof row[column] === "string") {
                const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(row[column]));
                const identityKeys = new Set([
                  "email",
                  "name",
                  "firstName",
                  "lastName",
                  "userId",
                  "ownerId",
                  "legacyRailsUserId",
                  "legacyContactId",
                  "stripeCustomerId",
                  "ip_address",
                ]);
                if (!parsed.success || Object.keys(parsed.data).some((k) => !identityKeys.has(k)))
                  candidate.blockers.push(`unreviewed financial metadata: ${table}`);
              }
            }
          }
          if (table === "egghead_MerchantEvents")
            candidate.blockers.push(
              "provider event financial payload needs reviewed field-level scrubbing",
            );
          if (table === "egghead_MerchantCustomer")
            set["identifier"] = `erased:${keyed({ table, keyRow }, key).slice(0, 40)}`;
          if (table === "egghead_MerchantSession")
            set["identifier"] = `erased:${keyed({ table, keyRow }, key).slice(0, 40)}`;
          // Never detach another buyer's shared purchase/charge/customer.
          if (
            typeof row["userId"] === "string" &&
            row["userId"] !== id &&
            row["userId"] !== TOMBSTONE
          )
            candidate.blockers.push(`shared money ownership: ${table}`);
        } else if (
          table === "egghead_ContentResource" ||
          table === "egghead_ContentResourceVersion"
        ) {
          set = { createdById: TOMBSTONE };
          if ("createdByOrganizationMembershipId" in row)
            set["createdByOrganizationMembershipId"] = null;
          if (row["createdById"] !== id)
            candidate.blockers.push(`shared content ownership: ${table}`);
          // Authored fields may carry PII; retaining authorship is a separate reviewed case.
          candidate.blockers.push("authored content requires individual review");
        } else if (table === "egghead_Organization") {
          set = { personalOrganizationUserId: null, name: TOMBSTONE, fields: "{}", image: null };
          if (row["personalOrganizationUserId"] !== id)
            candidate.blockers.push("shared organization identity copy");
          if (
            rows(snapshot, "OrganizationMembership").some(
              (r) => organizationIds.has(r["organizationId"] ?? null) && r["userId"] !== id,
            )
          )
            candidate.blockers.push("shared personal organization");
        } else if (table === "egghead_OrganizationMembership" && row["userId"] !== id) {
          set = { invitedById: TOMBSTONE };
          if (row["invitedById"] !== id) candidate.blockers.push("shared membership identity copy");
        } else if (table === "egghead_Invite" && row["userId"] !== null && row["userId"] !== id) {
          candidate.blockers.push("shared invite requires review");
        }
        candidate.changes.push({ table, key: keyRow, before: row, set });
      }
    }
    candidate.changes = candidate.changes.toSorted(
      (a, b) => a.table.localeCompare(b.table) || sha(a.key).localeCompare(sha(b.key)),
    );
    candidates.push(candidate);
  }
  // A row reachable from two candidates is never safe to mutate twice independently.
  const seen = new Set<string>();
  const protectedRows = new Set(
    candidates
      .filter((c) => c.group !== "delete")
      .flatMap((c) => c.changes.map((change) => sha({ table: change.table, key: change.key }))),
  );
  for (const candidate of candidates.filter((c) => c.group === "delete")) {
    for (const change of candidate.changes) {
      const keyRow = sha({ table: change.table, key: change.key });
      if (seen.has(keyRow) || protectedRows.has(keyRow)) blockers.push("overlapping target rows");
      seen.add(keyRow);
    }
  }
  return {
    candidates: candidates.toSorted((a, b) => a.hmac.localeCompare(b.hmac)),
    blockers: [...new Set(blockers)].toSorted(),
  };
}

export function publicReceipt(input: {
  plan: Awaited<ReturnType<typeof buildPlan>>;
  key: string;
  source: string;
  schema: string;
  asOf: number;
  expected: number;
}) {
  const { plan, key } = input;
  const groups = { returned: 0, paid: 0, delete: 0 };
  const tables: Record<string, { delete: number; anonymize: number }> = {};
  for (const candidate of plan.candidates) {
    groups[candidate.group]++;
    if (candidate.group !== "delete") continue;
    for (const change of candidate.changes) {
      const counts = tables[change.table] ?? { delete: 0, anonymize: 0 };
      counts[change.set === null ? "delete" : "anonymize"]++;
      tables[change.table] = counts;
    }
  }
  return {
    version: 1,
    mode: "dry-run",
    asOf: new Date(input.asOf).toISOString(),
    source: input.source,
    schema: input.schema,
    expected: input.expected,
    matched: plan.candidates.length,
    groups,
    liveSubscriptions: plan.candidates.reduce((sum, c) => sum + c.liveSubscriptions, 0),
    blockers: plan.blockers,
    tables,
    targets: plan.candidates.map((c) => ({
      prefix: c.hmac.slice(0, 16),
      group: c.group,
      blockers: [...new Set(c.blockers)].toSorted(),
      tables: Object.fromEntries(
        c.group === "delete"
          ? [...new Set(c.changes.map((change) => change.table))].toSorted().map((table) => [
              table,
              {
                delete: c.changes.filter((change) => change.table === table && change.set === null)
                  .length,
                anonymize: c.changes.filter(
                  (change) => change.table === table && change.set !== null,
                ).length,
              },
            ])
          : [],
      ),
      commitment: keyed(c, key),
    })),
    commitment: keyed(plan, key),
  };
}
