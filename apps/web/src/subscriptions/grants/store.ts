import { readParkedFault, type GrantParkedFault } from "./parked-fault";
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
  confirmationRequestedAt?: number;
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
  parked?: GrantParkedFault;
  projectionReason: "rails-owner" | "not-egghead" | "not-rails-owner" | "not-subscription";
  terminalZeroSeatSubscriptions: string[];
  /** Optional only for compatibility with receipts committed before team support. */
  quantityChangedSubscriptions?: string[];
  outcomes: GrantOutcome[];
  skippedSubscriptions: number;
  ownershipSkips: number;
  tenantMetadataConflicts: number;
  unresolvedDeletedCustomers: number;
  /** The invoice was paid after the plan had ended. Changes no access. */
  paidAfterEnd?: true;
};
export interface GrantTransaction {
  /** Lock financial identity mappings before grants; an erased buyer must park even with no grants. */
  sentinelCustomers(customerIds: string[]): Promise<string[]>;
  /** Multiple rows are represented so a corrupt/in-memory map cannot pick a winner. */
  mappings(subscriptionId: string): Promise<string[]>;
  /** Lock all rows in source-id order BEFORE the final fresh Stripe read. */
  lockGrants(sourceIds: string[]): Promise<Map<string, GrantBoundary[]>>;
  /** The ids of the grants whose holder is the account's owner, from the latest committed
   * memberships instead of the snapshot. Locks them, so ask only when a yes changes something. */
  latestOwners(grants: GrantBoundary[]): Promise<Set<string>>;
  update(grant: GrantBoundary, expiresAt: number): Promise<void>;
}
export interface GrantPreparation {
  sentinelCustomers(customerIds: string[]): Promise<string[]>;
  mappings(subscriptionId: string): Promise<string[]>;
  readGrants(sourceIds: string[]): Promise<Map<string, GrantBoundary[]>>;
}
export type GrantResolutionEvaluation =
  | { kind?: undefined; source?: "event_get"; subjectRef?: never; expectedCustomerId?: never }
  | { kind: "config_recovery"; source: "catch_up"; subjectRef?: never; expectedCustomerId?: never }
  | {
      kind: "expired";
      source: "subscription_get" | "invoice_get";
      subjectRef: string;
      expectedCustomerId: string;
    };
/** The raw binding id is ephemeral and never persisted in receipt JSON. */
export type GrantResolutionOptions = { operator: string } & GrantResolutionEvaluation;
export type GrantResolutionReceipt = {
  outcome: "applied" | "noop" | "expired";
  evaluation: {
    source: "event_get" | "subscription_get" | "invoice_get" | "catch_up";
    effect: "applied" | "noop";
    projectionReason: GrantReceipt["projectionReason"];
    subjectRef?: string;
  };
  customerRef: string;
  observedAt: number;
  outcomes: { reason: GrantOutcome["reason"]; before: number | null; after: number | null }[];
};
export type GrantResolution = {
  operator: string;
  resolvedAt: number;
  receipt: GrantResolutionReceipt;
};

const resolutionBoundary = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** New audit storage never inherits identity/provider ids or future fields from
 * the working receipt. Its only identity reference is the original keyed ref. */
export function grantResolutionReceipt(
  receipt: GrantReceipt,
  parked: GrantParkedFault | undefined,
  resolution?: GrantResolutionOptions,
): GrantResolutionReceipt {
  const ref = parked?.customerRef;
  if (typeof ref !== "string" || !/^(?:[a-f0-9]{24}|unavailable)$/.test(ref))
    throw new Error("Resolution requires the original opaque customer reference");
  const effect = assertGrantResolution(receipt, "projection");
  const source = resolution?.source ?? "event_get";
  if (
    !["event_get", "subscription_get", "invoice_get", "catch_up"].includes(source) ||
    (source === "catch_up" && resolution?.kind !== "config_recovery") ||
    (resolution?.subjectRef !== undefined && !/^[a-f0-9]{24}$/.test(resolution.subjectRef)) ||
    (resolution?.kind === "expired" &&
      (source === "event_get" ||
        !resolution.subjectRef ||
        !/^cus_[a-zA-Z0-9_]{1,180}$/.test(resolution.expectedCustomerId)))
  )
    throw new Error("Invalid resolution evaluation provenance");
  if (!Number.isSafeInteger(receipt.observedAt) || receipt.observedAt < 0)
    throw new Error("Resolution requires a numeric observation time");
  return {
    outcome: resolution?.kind === "expired" ? "expired" : effect,
    evaluation: {
      source,
      effect,
      projectionReason: receipt.projectionReason,
      ...(resolution?.subjectRef ? { subjectRef: resolution.subjectRef } : {}),
    },
    customerRef: ref,
    observedAt: receipt.observedAt,
    outcomes: receipt.outcomes.map((outcome) => ({
      reason: outcome.reason,
      before: resolutionBoundary(outcome.before),
      after: resolutionBoundary(outcome.after),
    })),
  };
}
export type ParkedInspection = {
  eventId: string;
  observedAt: number;
  parked: GrantParkedFault;
  index: { reason: string; parkedAt: number } | null;
  resolution: { operator: string; resolvedAt: number } | null;
};
export class GrantMissingRefusal extends Error {
  readonly code = "grant_missing";
  constructor() {
    super("Grant reconciliation requires a proved existing target and access evidence");
  }
}
export function assertGrantResolution(receipt: GrantReceipt, operator: string): "applied" | "noop" {
  const projections = new Set([
    "rails-owner",
    "not-egghead",
    "not-rails-owner",
    "not-subscription",
  ]);
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(operator) ||
    receipt.parked ||
    !projections.has(receipt.projectionReason)
  )
    throw new Error("Grant reconciliation requires repaired ownership and proved access targets");
  const effects = {
    paid_extension: "applied",
    terminal_end: "applied",
    renewal_retries_exhausted_end: "applied",
    pause_void_extension: "applied",
    renewal_in_progress_extension: "applied",
    boundary_unchanged: "noop",
    status_ineligible: "noop",
    refund_active_unchanged: "noop",
    deleted_grant: "noop",
    renewal_retries_exhausted: "noop",
    renewal_not_collecting: "noop",
    team_member_outside_previous_period: "noop",
    zero_seat_policy_unknown: "noop",
    missing_boundary: "noop",
    paid_evidence_missing: "noop",
    team_period_lineage_missing: "noop",
    team_period_lineage_ambiguous: "noop",
    team_period_lineage_limit: "noop",
    map_missing: "noop",
    map_ambiguous: "noop",
    no_grant_found: "noop",
    grant_ambiguous: "noop",
  } satisfies Record<GrantOutcome["reason"], "applied" | "noop">;
  const applied = new Set(
    Object.entries(effects)
      .filter(([, effect]) => effect === "applied")
      .map(([reason]) => reason),
  );
  const noop = new Set(
    Object.entries(effects)
      .filter(([, effect]) => effect === "noop")
      .map(([reason]) => reason),
  );
  // Classification is exhaustive, but an unproved target is never authorization
  // to close a parked event merely because its attempted effect was a no-op.
  const unproved = new Set<GrantOutcome["reason"]>([
    "zero_seat_policy_unknown",
    "missing_boundary",
    "paid_evidence_missing",
    "team_period_lineage_missing",
    "team_period_lineage_ambiguous",
    "team_period_lineage_limit",
    "map_missing",
    "map_ambiguous",
    "no_grant_found",
    "grant_ambiguous",
  ]);
  if (receipt.tenantMetadataConflicts || receipt.unresolvedDeletedCustomers)
    throw new GrantMissingRefusal();
  if (
    receipt.outcomes.some(
      (row) => unproved.has(row.reason) || (!applied.has(row.reason) && !noop.has(row.reason)),
    )
  )
    throw new GrantMissingRefusal();
  if (receipt.projectionReason !== "rails-owner" && receipt.outcomes.length)
    throw new Error("Inconsistent no-op evaluation");
  return receipt.outcomes.some((row) => applied.has(row.reason)) ? "applied" : "noop";
}
export type GrantParkingHealth = { unresolved: number; configMissingKey: number };
export class GrantIdentityDrift extends Error {
  constructor(readonly customerId: string) {
    super("identity_drift");
    this.name = "GrantIdentityDrift";
  }
}
export interface GrantStore {
  configurationPending(from: number, to: number): Promise<string[]>;
  withEventConnection?<T>(run: (store: GrantStore) => Promise<T>): Promise<T>;
  parkingHealth(): Promise<GrantParkingHealth>;
  inspectParked(eventId: string): Promise<ParkedInspection | null>;
  unresolvedParkedCount(): Promise<number>;
  /** Claim INSERT, updates and receipt INSERT share ONE transaction. A committed
   * claim implies a committed receipt; crash/failure rolls all of them back.
   */
  process(
    eventId: string,
    work: (transaction: GrantTransaction) => Promise<GrantReceipt>,
    prepare?: (read: GrantPreparation) => Promise<void>,
    resolution?: GrantResolutionOptions,
  ): Promise<
    | { status: "duplicate"; parked?: GrantParkedFault }
    | { status: "complete"; receipt: GrantReceipt }
  >;
}

/** Test/replay-only transaction copy. Never used as a production fallback. */
export class MemoryGrantStore implements GrantStore {
  readonly receipts = new Map<string, GrantReceipt>();
  readonly grants = new Map<string, GrantBoundary>();
  readonly resolutions = new Map<string, GrantResolution>();
  readonly parkedEvents = new Map<
    string,
    { parkedAt: number; reason: GrantParkedFault["reason"] }
  >();
  async inspectParked(eventId: string): Promise<ParkedInspection | null> {
    const receipt = this.receipts.get(eventId),
      resolution = this.resolutions.get(eventId);
    const parked = readParkedFault(receipt?.parked, this.parkedEvents.has(eventId));
    if (receipt && parked?.reason === "receipt_shape_unknown" && !this.parkedEvents.has(eventId))
      this.parkedEvents.set(eventId, {
        reason: "receipt_shape_unknown",
        parkedAt: receipt.observedAt,
      });
    return receipt && parked
      ? {
          eventId,
          observedAt: receipt.observedAt,
          parked,
          index: this.parkedEvents.get(eventId) ?? null,
          resolution: resolution
            ? { operator: resolution.operator, resolvedAt: resolution.resolvedAt }
            : null,
        }
      : null;
  }
  async parkingHealth(): Promise<GrantParkingHealth> {
    const rows = [...this.parkedEvents].filter(([id]) => !this.resolutions.has(id));
    return {
      unresolved: rows.length,
      configMissingKey: rows.filter(([, row]) => row.reason === "config_missing_key").length,
    };
  }
  async configurationPending(from: number, to: number) {
    return [...this.parkedEvents]
      .filter(
        ([id, p]) =>
          p.reason === "config_missing_key" &&
          p.parkedAt >= from * 1000 &&
          p.parkedAt < to * 1000 &&
          !this.resolutions.has(id),
      )
      .map(([id]) => id)
      .toSorted();
  }
  async unresolvedParkedCount() {
    return (await this.parkingHealth()).unresolved;
  }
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
    resolution?: GrantResolutionOptions,
  ) {
    const result = this.tail.then(async () => {
      const existing = this.receipts.get(eventId);
      const originalParked = existing
        ? readParkedFault(existing.parked, this.parkedEvents.has(eventId))
        : undefined;
      if (
        existing &&
        originalParked?.reason === "receipt_shape_unknown" &&
        !this.parkedEvents.has(eventId)
      )
        this.parkedEvents.set(eventId, {
          reason: "receipt_shape_unknown",
          parkedAt: existing.observedAt,
        });
      if (resolution && (!originalParked || this.resolutions.has(eventId))) {
        if (this.resolutions.has(eventId)) return { status: "duplicate" as const };
        throw new Error("No parked event to reconcile");
      }
      if (existing && !resolution) {
        if (this.resolutions.has(eventId)) return { status: "duplicate" as const };
        return {
          status: "duplicate" as const,
          ...(originalParked ? { parked: originalParked } : {}),
        };
      }
      if (
        resolution?.kind === "config_recovery" &&
        this.parkedEvents.get(eventId)?.reason !== "config_missing_key"
      )
        throw new Error("Automatic recovery requires original configuration parking");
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
        latestOwners: async (grants) =>
          new Set(
            grants.filter((grant) => grant.payerEvidence === "owner").map((grant) => grant.id),
          ),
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
      if (resolution?.kind === "config_recovery" && receipt.parked)
        return { status: "duplicate" as const, parked: receipt.parked };
      if (resolution) assertGrantResolution(receipt, resolution.operator);
      const resolutionRow = resolution
        ? {
            operator: resolution.operator,
            resolvedAt: receipt.observedAt,
            receipt: grantResolutionReceipt(receipt, originalParked, resolution),
          }
        : undefined;
      this.grants.clear();
      for (const [id, row] of copy) this.grants.set(id, row);
      if (resolutionRow) this.resolutions.set(eventId, resolutionRow);
      else {
        this.receipts.set(eventId, receipt);
        if (receipt.parked)
          this.parkedEvents.set(eventId, {
            parkedAt: receipt.observedAt,
            reason: receipt.parked.reason,
          });
      }
      return { status: "complete" as const, receipt };
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
