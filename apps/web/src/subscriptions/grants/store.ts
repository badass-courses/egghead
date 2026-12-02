import type { ErasureSentinelSupportFault } from "@egghead/core/erasure-sentinel";
import type { GrantBoundary, GrantDecision } from "./policy";
import type { PaidEvidence } from "./projection";

export type GrantOutcome = {
  subscriptionId: string;
  grantId?: string;
  reason:
    | GrantDecision["reason"]
    | "map_missing"
    | "map_ambiguous"
    | "no_grant_found"
    | "grant_ambiguous"
    | "pause_void_extension"
    | "renewal_in_progress_extension"
    | "renewal_retries_exhausted";
  before?: number | null;
  after?: number | null;
  evidenceInvoiceId?: string;
  evidenceKind?:
    | "stripe_paid_invoice"
    | "renewal_in_progress"
    | "approved_pause_void"
    | "renewal_retries_exhausted";
  nextPaymentAttempt?: number | null;
  extensionLimit?: number;
  invoiceLinePeriodStart?: number;
  previousPeriodStart?: number;
  payerEvidence?: GrantBoundary["payerEvidence"];
  sourceSeats?: number;
  organizationGrant?: boolean;
  rosterSource?: "cb_live_grants";
  waiverManifestSha256?: string;
  evidenceReason?: Extract<PaidEvidence, { kind: "refused" }>["reason"];
  invoiceStatus?: Exclude<Extract<PaidEvidence, { kind: "refused" }>["invoiceStatus"], undefined>;
};
export type GrantReceipt = {
  eventId: string;
  observedAt: number;
  parked?: ErasureSentinelSupportFault;
  projectionReason: "rails-owner" | "not-egghead" | "not-rails-owner" | "not-subscription";
  terminalZeroSeatSubscriptions: string[];
  /** Optional only for compatibility with receipts committed before team support. */
  quantityChangedSubscriptions?: string[];
  outcomes: GrantOutcome[];
  skippedSubscriptions: number;
  ownershipSkips: number;
  tenantMetadataConflicts: number;
  unresolvedDeletedCustomers: number;
};
export interface GrantTransaction {
  /** Lock financial identity mappings before grants; an erased buyer must park even with no grants. */
  sentinelCustomers(customerIds: string[]): Promise<string[]>;
  /** Multiple rows are represented so a corrupt/in-memory map cannot pick a winner. */
  mappings(subscriptionId: string): Promise<string[]>;
  /** Lock all rows in source-id order BEFORE the final fresh Stripe read. */
  lockGrants(sourceIds: string[]): Promise<Map<string, GrantBoundary[]>>;
  update(grant: GrantBoundary, expiresAt: number): Promise<void>;
}
export interface GrantPreparation {
  sentinelCustomers(customerIds: string[]): Promise<string[]>;
  mappings(subscriptionId: string): Promise<string[]>;
  readGrants(sourceIds: string[]): Promise<Map<string, GrantBoundary[]>>;
}
export interface GrantStore {
  /** Claim INSERT, updates and receipt INSERT share ONE transaction. A committed
   * claim implies a committed receipt; crash/failure rolls all of them back.
   */
  process(
    eventId: string,
    work: (transaction: GrantTransaction) => Promise<GrantReceipt>,
    prepare?: (read: GrantPreparation) => Promise<void>,
  ): Promise<
    | { status: "duplicate"; parked?: ErasureSentinelSupportFault }
    | { status: "complete"; receipt: GrantReceipt }
  >;
}

/** Test/replay-only transaction copy. Never used as a production fallback. */
export class MemoryGrantStore implements GrantStore {
  readonly receipts = new Map<string, GrantReceipt>();
  readonly grants = new Map<string, GrantBoundary>();
  private tail: Promise<void> = Promise.resolve();
  constructor(
    readonly mapping: ReadonlyMap<string, readonly string[]>,
    grants: GrantBoundary[],
    readonly erasedCustomers: ReadonlySet<string> = new Set(),
  ) {
    for (const grant of grants) this.grants.set(grant.id, { ...grant });
  }
  process(
    eventId: string,
    work: (transaction: GrantTransaction) => Promise<GrantReceipt>,
    prepare?: (read: GrantPreparation) => Promise<void>,
  ) {
    const result = this.tail.then(async () => {
      const existing = this.receipts.get(eventId);
      if (existing)
        return {
          status: "duplicate" as const,
          ...(existing.parked ? { parked: existing.parked } : {}),
        };
      await prepare?.({
        sentinelCustomers: async (ids) => ids.filter((id) => this.erasedCustomers.has(id)),
        mappings: async (id) => [...(this.mapping.get(id) ?? [])],
        readGrants: async (sources) =>
          new Map(
            sources.map((source) => [
              source,
              [...this.grants.values()]
                .filter((row) => row.sourceId === source)
                .map((row) => Object.assign({}, row)),
            ]),
          ),
      });
      const copy = new Map([...this.grants].map(([id, grant]) => [id, { ...grant }]));
      const locked = new Map<string, GrantBoundary>();
      const receipt = await work({
        sentinelCustomers: async (ids) => ids.filter((id) => this.erasedCustomers.has(id)),
        mappings: async (id) => [...(this.mapping.get(id) ?? [])],
        lockGrants: async (sources) => {
          const grouped = new Map<string, GrantBoundary[]>();
          for (const source of [...new Set(sources)].toSorted()) {
            const rows = [...copy.values()].filter((row) => row.sourceId === source);
            grouped.set(source, rows);
            for (const row of rows) locked.set(row.id, row);
          }
          return grouped;
        },
        update: async (grant, expiresAt) => {
          const row = copy.get(grant.id);
          if (
            locked.get(grant.id) !== grant ||
            !row ||
            row.sourceId !== grant.sourceId ||
            row.deleted ||
            !Number.isFinite(expiresAt) ||
            expiresAt <= 0 ||
            expiresAt >= 2147483648
          )
            throw new Error("Grant update without matching locked row");
          row.expiresAt = expiresAt;
        },
      });
      if (receipt.eventId !== eventId) throw new Error("Grant receipt event mismatch");
      this.grants.clear();
      for (const [id, row] of copy) this.grants.set(id, row);
      this.receipts.set(eventId, receipt);
      return { status: "complete" as const, receipt };
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
