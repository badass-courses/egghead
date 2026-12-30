import { z } from "zod";
import { FixedMessageError, safeFixedErrorMessage } from "../alerts";
import type { RenewalJournal, TerminalState } from "./journal";
import { renewalCandidate, renewalRunAt, type RenewalCandidate } from "./policy";
import type { RenewalRecipient } from "./recipient";
import type { TenantCatalogue } from "@egghead/core/egghead-tenant";
import { ownerAt, readOwnerMarker } from "@egghead/core/owner-timeline";

const customer = z.object({
  id: z.string(),
  deleted: z.boolean().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});
export interface RenewalReadDeps {
  subscriptions(day: string): Promise<unknown[]>;
  retrieveSubscription(id: string): Promise<unknown>;
  retrieveCustomer(id: string): Promise<unknown>;
  recipient(id: string, customerId: string): Promise<RenewalRecipient | null>;
  catalogue?: TenantCatalogue;
}
export interface RenewalDeps extends RenewalReadDeps {
  enabled(): boolean;
  journal: RenewalJournal;
  /** Throws when the block list gives no answer about this person and plan. */
  confirmBlockListReadable(recipient: RenewalRecipient, candidate: RenewalCandidate): Promise<void>;
  send(
    recipient: RenewalRecipient,
    candidate: RenewalCandidate,
  ): Promise<{ status: Exclude<TerminalState, "ambiguous"> }>;
  log(record: { name: string; suffix: string; status: string }): void;
}
export async function renewalCandidates(
  deps: Pick<RenewalDeps, "subscriptions" | "catalogue">,
  day: string,
  pick = renewalCandidate,
) {
  const rows = await deps.subscriptions(day);
  const candidates = rows.map((raw) => pick(raw, day, deps.catalogue));
  return [
    ...new Map(
      candidates.filter((value) => value !== null).map((value) => [value.subscriptionId, value]),
    ).values(),
  ];
}
export function reportRenewalOutcome(
  deps: Pick<RenewalDeps, "log">,
  planned: RenewalCandidate,
  status: string,
) {
  const suffix = planned.subscriptionId.slice(-8);
  deps.log({ name: "subscription.renewal", suffix, status });
  return status;
}
function existingOutcome(state: string | null) {
  if (state === "claimed") return "stuck-claimed";
  if (state === "provider-error" || state === "rejected") return state;
  return state === "ambiguous" || state === null ? "ambiguous" : "duplicate";
}
/** `ownPlansOnly`: Rails sends for all the others on that day. */
export async function attemptRenewal(
  deps: RenewalDeps,
  planned: RenewalCandidate,
  day: string,
  ownPlansOnly: boolean,
) {
  try {
    return await attemptRenewalChecked(deps, planned, day, ownPlansOnly);
  } catch {
    // Permit step retries before a known outcome; the batch catches the final
    // failure and records failed without preventing subsequent subscriptions.
    throw new FixedMessageError("Renewal attempt unavailable");
  }
}
async function attemptRenewalChecked(
  deps: RenewalDeps,
  planned: RenewalCandidate,
  day: string,
  ownPlansOnly: boolean,
) {
  if (!deps.enabled()) return "disabled";
  const report = (status: string) => reportRenewalOutcome(deps, planned, status);
  // Catch-up only retries absent rows; every existing claim is permanent.
  const existing = await deps.journal.state(planned);
  if (existing !== null) return report(existingOutcome(existing));
  const nearby = await deps.journal.nearby(planned);
  if (nearby !== null)
    return report(nearby === "sent" ? "period-duplicate" : existingOutcome(nearby));
  // Fresh reads within the send step, never a memoized customer/email snapshot.
  const actual = renewalCandidate(
    await deps.retrieveSubscription(planned.subscriptionId),
    day,
    deps.catalogue,
  );
  if (
    !actual ||
    actual.subscriptionId !== planned.subscriptionId ||
    actual.periodEnd !== planned.periodEnd ||
    actual.customerId !== planned.customerId
  )
    return report("changed");
  const rawCustomer = customer.safeParse(await deps.retrieveCustomer(actual.customerId));
  if (!rawCustomer.success || rawCustomer.data.id !== actual.customerId || rawCustomer.data.deleted)
    return report("owner-mismatch");
  const { metadata } = rawCustomer.data;
  if (ownPlansOnly) {
    const marker = readOwnerMarker(metadata);
    // Rails counts it as its own and most likely wrote. It can be ours, so a person looks.
    if (marker.source === "unrecognized") return report("owner-unreadable");
    // Whoever has moved since that day's runs has had Rails' notice, or still gets ours.
    if (ownerAt(marker.timeline, renewalRunAt(day)) !== "cb") return report("left-to-rails");
  }
  if (metadata?.["site"] && !["egghead", "egghead.io"].includes(metadata["site"]))
    return report("owner-mismatch");
  const recipient = await deps.recipient(actual.subscriptionId, actual.customerId);
  if (!recipient) return report("owner-mismatch");
  // Before the claim: without an answer there is no row yet, so the step can try again.
  try {
    await deps.confirmBlockListReadable(recipient, actual);
  } catch (error) {
    report("blocklist-unreadable");
    throw error;
  }
  if (!(await deps.journal.claim(actual))) {
    const state = await deps.journal.state(actual);
    const neighbor = state === null ? await deps.journal.nearby(actual) : null;
    const status =
      state !== null
        ? existingOutcome(state)
        : neighbor === "sent"
          ? "period-duplicate"
          : existingOutcome(neighbor);
    report(status);
    return status;
  }
  let outcome: TerminalState;
  try {
    outcome = (await deps.send(recipient, actual)).status;
  } catch (error) {
    // The reason, next to the outcome: here no mail left.
    if (safeFixedErrorMessage(error) === "Renewal suppression lookup unavailable")
      report("blocklist-unreadable");
    // Any network failure may have accepted mail. Never retry this subscription/period.
    outcome = "ambiguous";
  }
  try {
    await deps.journal.complete(actual, outcome);
  } catch {
    // A persisted claimed row is also an operator-visible ambiguous outcome.
    outcome = "ambiguous";
  }
  report(outcome);
  return outcome;
}
