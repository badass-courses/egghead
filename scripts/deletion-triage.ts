import { z } from "zod";

const flags = [
  "paymentCoversAfterRequest",
  "openDispute",
  "teamOwner",
  "teamManager",
  "teamSeat",
  "ownsCourse",
  "ownsWorkshop",
  "ownsLifetimeMembership",
  "ownsGift",
  "instructor",
  "publishedAuthor",
  "pendingAddressChange",
  "previouslyDeleted",
  "previouslyBlocked",
  "previouslyRestored",
  "signedInAfterRequest",
  "purchasedAfterRequest",
  "contactedSupportAfterRequest",
  "usedSiteAfterRequest",
] as const;

const reviewPlans = ["active", "trialing", "past_due", "unpaid", "paused", "incomplete"] as const;
const plan = z.enum([...reviewPlans, "canceled", "incomplete_expired"]);
const plans = z.array(plan);
const requestIdSchema = z
  .string()
  .max(128)
  .regex(/^req_[A-Za-z0-9_-]+$/);
const accountId = z
  .string()
  .max(128)
  .regex(/^acct_[A-Za-z0-9_-]+$/);
const timestamp = z.union([z.iso.datetime({ precision: 0 }), z.iso.datetime({ precision: 3 })]);
const count = z.int().nonnegative();
const hour = 3_600_000;

type Reason =
  | (typeof flags)[number]
  | `plan_${(typeof reviewPlans)[number]}`
  | "addressUnproven"
  | "noAccount"
  | "multipleAccounts"
  | "purchaseWithinHour"
  | "multipleFailedCards"
  | "duplicateRequest"
  | "duplicateAccount"
  | "unreadableBatchIdentity"
  | "unknownFactField"
  | "staleFacts"
  | "invalidFacts";

/**
 * Use the oldest observation for factsCollectedAt. Empty lists and "none"
 * mean verified absence. null means a fact could not be read and always gives read.
 *
 * usedSiteAfterRequest counts a lesson view, saved progress or a new sign-in
 * later than the request on either site. Use null if a source could not be read,
 * including a missing Rails sign-in row. false means all sources were read and
 * nothing later was found.
 */
export type DeletionFacts = Record<(typeof flags)[number], boolean | null> & {
  requestId: string | null;
  accountIds: string[] | null;
  ownAddressProven: boolean | null;
  planStatuses: z.infer<typeof plan>[] | null;
  millisecondsFromLastPurchaseToRequest: number | "none" | null;
  failedCardsBeforeRequest: number | null;
  factsCollectedAt: string | null;
};

function isRecord(input: unknown): input is Record<string, unknown> {
  if (Array.isArray(input)) return false;
  return typeof input === "object" && input !== null;
}

function inspectDeletion(input: unknown, evaluatedAt: number) {
  const row = isRecord(input) ? input : {};
  const unrecognized = new Set(Reflect.ownKeys(row));
  function fact(key: keyof DeletionFacts): unknown {
    unrecognized.delete(key);
    return Object.hasOwn(row, key) ? row[key] : undefined;
  }
  const reasons: Reason[] = [];
  const id = requestIdSchema.safeParse(fact("requestId")).data;
  let invalid = id === undefined;

  // Evaluate independent evidence even when another fact is unreadable.
  const proven = fact("ownAddressProven");
  if (proven !== true) reasons.push("addressUnproven");
  if (typeof proven !== "boolean") invalid = true;
  const accounts = fact("accountIds");
  const knownAccounts = new Set<string>();
  if (Array.isArray(accounts)) {
    if (accounts.length === 0) reasons.push("noAccount");
    for (const value of accounts) {
      const account = accountId.safeParse(value).data;
      if (account) knownAccounts.add(account);
    }
    if (knownAccounts.size > 1) reasons.push("multipleAccounts");
  }
  const accountIds =
    Array.isArray(accounts) && knownAccounts.size === accounts.length ? [...knownAccounts] : null;
  if (accountIds === null) invalid = true;

  const statuses = fact("planStatuses");
  if (Array.isArray(statuses)) {
    for (const status of reviewPlans) {
      if (statuses.includes(status)) reasons.push(`plan_${status}`);
    }
    if (plans.safeParse(statuses).error) invalid = true;
  } else {
    invalid = true;
  }

  for (const flag of flags) {
    const value = fact(flag);
    if (value === true) reasons.push(flag);
    if (typeof value !== "boolean") invalid = true;
  }

  const elapsed = fact("millisecondsFromLastPurchaseToRequest");
  if (elapsed !== "none") {
    const duration = count.safeParse(elapsed).data;
    if (duration === undefined) invalid = true;
    else if (duration <= hour) reasons.push("purchaseWithinHour");
  }
  const failed = count.safeParse(fact("failedCardsBeforeRequest")).data;
  if (failed === undefined) invalid = true;
  else if (failed >= 2) reasons.push("multipleFailedCards");

  const collected = timestamp.safeParse(fact("factsCollectedAt")).data;
  const age = collected === undefined ? NaN : evaluatedAt - Date.parse(collected);
  if (Number.isSafeInteger(evaluatedAt) && Number.isFinite(age) && age >= 0) {
    if (age > 24 * hour) reasons.push("staleFacts");
  } else {
    invalid = true;
  }
  if (invalid) reasons.push("invalidFacts");
  if (unrecognized.size > 0) reasons.push("unknownFactField");

  return {
    requestId: id ?? null,
    accountIds,
    factsCollectedAt: collected ?? null,
    knownAccounts,
    reasons,
  };
}

function decision({
  requestId,
  accountIds,
  factsCollectedAt,
  reasons,
}: ReturnType<typeof inspectDeletion>) {
  const classification: "plain" | "read" = reasons.length === 0 ? "plain" : "read";
  return { requestId, accountIds, factsCollectedAt, classification, reasons };
}

export function classifyDeletion(input: unknown, evaluatedAt: number) {
  return decision(inspectDeletion(input, evaluatedAt));
}

export function triageDeletions(rows: readonly unknown[], evaluatedAt: number) {
  const inspected = rows.map((row) => inspectDeletion(row, evaluatedAt));
  const requestCounts = new Map<string, number>();
  const accountCounts = new Map<string, number>();
  // Count each valid account once per row, even if another ID in that row is unreadable.
  for (const { requestId, knownAccounts } of inspected) {
    if (requestId) requestCounts.set(requestId, (requestCounts.get(requestId) ?? 0) + 1);
    for (const account of knownAccounts) {
      accountCounts.set(account, (accountCounts.get(account) ?? 0) + 1);
    }
  }
  // An unreadable ID could hide a match with any other request in this file.
  const unreadableIdentity = inspected.some(
    (row) => row.requestId === null || row.accountIds === null,
  );
  const requests = inspected.map((row) => {
    if (row.requestId && (requestCounts.get(row.requestId) ?? 0) > 1) {
      row.reasons.push("duplicateRequest");
    }
    if ([...row.knownAccounts].some((account) => (accountCounts.get(account) ?? 0) > 1)) {
      row.reasons.push("duplicateAccount");
    }
    if (unreadableIdentity) row.reasons.push("unreadableBatchIdentity");
    return decision(row);
  });
  const byReason: Partial<Record<Reason, number>> = {};
  let plain = 0;
  for (const request of requests) {
    if (request.classification === "plain") plain++;
    for (const reason of request.reasons) {
      byReason[reason] = (byReason[reason] ?? 0) + 1;
    }
  }
  const total = requests.length;
  return {
    generatedAt: new Date(evaluatedAt).toJSON(),
    requests,
    summary: { total, plain, read: total - plain, byReason },
  };
}
