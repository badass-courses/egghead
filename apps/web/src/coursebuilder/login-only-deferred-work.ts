import { AsyncLocalStorage } from "node:async_hooks";
import { scheduleLoginOnlyEmail } from "./login-only-email";
import { reportSignInEmailNotSent, type SignInEmailNotSent } from "./sign-in-email-not-sent";
import {
  createDeferredLoginOnlyStorage,
  type DeferredLoginOnlyStorage,
} from "../server/beta-auth-storage";
import {
  runBoundedLoginOnlyDeferredWork,
  LOGIN_ONLY_MAX_DURATION_SECONDS,
  LOGIN_ONLY_PIPELINE_RESERVE_MS,
  LOGIN_ONLY_LIFETIME_MARGIN_MS,
} from "./login-only-deferred-queue";

export const LOGIN_ONLY_TOKEN_FAILURE = "[auth] Login-only token persistence failed";

type DeferredWork = {
  enteredAt: number;
  phase: "active" | "acknowledged" | "cancelled";
  notSent?: { readonly reason: SignInEmailNotSent; readonly email: string };
  persist?: (storage: DeferredLoginOnlyStorage) => Promise<boolean>;
  send?: (storage: DeferredLoginOnlyStorage) => void | PromiseLike<void>;
};
const requests = new AsyncLocalStorage<DeferredWork>();

function current() {
  const state = requests.getStore();
  if (!state) throw new Error("Login-only request context unavailable");
  return state;
}

export function deferLoginOnlyToken(persist: NonNullable<DeferredWork["persist"]>) {
  const state = current();
  if (state.phase === "active") state.persist = persist;
}

/** Nobody to email: only remember why. The line is written after the response,
 * in the task every request schedules, so the answer and its timing don't change.
 */
export function deferLoginOnlyNotSent(reason: SignInEmailNotSent, email: string) {
  const state = current();
  if (state.phase === "active") state.notSent = { reason, email };
}

export function deferLoginOnlyDelivery(send: NonNullable<DeferredWork["send"]>) {
  const state = current();
  if (state.phase === "active") state.send = send;
}

/** Only a pre-ack abort may discard issuance. A tab closing after the handler
 * returns must not cancel the accepted request's token or delivery.
 */
export function captureLoginOnlyCancellation() {
  const state = current();
  return () => {
    if (state.phase === "active") state.phase = "cancelled";
  };
}

/** Return a lease assertion tied to this live request, not a copied phase bit.
 * Promises/timers retaining this store see the same state change at ack.
 */
export function assertLoginOnlyRequestPhase() {
  const owner = requests.getStore();
  if (!owner) throw new Error("Auth pool cannot cross the acknowledgment boundary");
  const assert = () => {
    if (requests.getStore() !== owner || owner.phase !== "active")
      throw new Error("Auth pool cannot cross the acknowledgment boundary");
  };
  assert();
  return assert;
}

/** Explicit trusted entry for session reads/actions outside the raw route.
 * Never invoked by the deferred pipeline or used as a driver fallback.
 */
export function withLoginOnlyRequestPhase<T>(operation: () => Promise<T>) {
  if (requests.getStore()) {
    assertLoginOnlyRequestPhase();
    return operation();
  }
  const state: DeferredWork = { phase: "active", enteredAt: performance.now() };
  return requests.run(state, async () => {
    try {
      return await operation();
    } finally {
      state.phase = "acknowledged";
    }
  });
}

export function isLoginOnlyDeferredExecution() {
  return requests.getStore()?.phase === "acknowledged";
}

export function cancelLoginOnlyRequest() {
  captureLoginOnlyCancellation()();
}

/** Auth.js invokes provider and adapter concurrently. Join their plans inside
 * this request, never by email or process-global maps. The response path has
 * only eligibility reads. Deferred lifecycle: persist -> render/send -> done;
 * persistence failure -> fixed signal, no mail. Admission finishes before this
 * scope acknowledges and Next starts the task after the response closes.
 *
 * `noAccount` gets the address when the request found no account for it, and the latest
 * time its work may start. It runs in that task too, so the response stays the same.
 */
export function withLoginOnlyDeferredWork<T>(
  operation: () => Promise<T>,
  noAccount?: (email: string, latestStartAt: number) => Promise<void>,
) {
  const state: DeferredWork = { phase: "active", enteredAt: performance.now() };
  return requests.run(state, async () => {
    try {
      return await operation();
    } finally {
      if (state.phase !== "cancelled") {
        state.phase = "acknowledged";
        scheduleLoginOnlyEmail(async () => {
          const latestStartAt =
            state.enteredAt +
            LOGIN_ONLY_MAX_DURATION_SECONDS * 1000 -
            LOGIN_ONLY_PIPELINE_RESERVE_MS -
            LOGIN_ONLY_LIFETIME_MARGIN_MS;
          const { notSent } = state;
          if (notSent) reportSignInEmailNotSent(notSent.reason);
          if (notSent?.reason === "no_account" && noAccount)
            await requests.run(state, () => noAccount(notSent.email, latestStartAt));
          if (!state.persist || !state.send) return;
          await runBoundedLoginOnlyDeferredWork(
            () =>
              requests.run(state, async () => {
                let storage: DeferredLoginOnlyStorage;
                try {
                  storage = createDeferredLoginOnlyStorage();
                  if (!(await state.persist?.(storage))) return;
                } catch {
                  console.error(LOGIN_ONLY_TOKEN_FAILURE);
                  return;
                }
                await state.send?.(storage);
              }),
            latestStartAt,
          );
        });
      }
    }
  });
}
