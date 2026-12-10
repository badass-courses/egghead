import { AsyncLocalStorage } from "node:async_hooks";
import { scheduleLoginOnlyEmail } from "./login-only-email";

export const LOGIN_ONLY_TOKEN_FAILURE = "[auth] Login-only token persistence failed";

type DeferredWork = {
  phase: "active" | "acknowledged" | "cancelled";
  persist?: () => Promise<boolean>;
  send?: () => void | PromiseLike<void>;
};
const requests = new AsyncLocalStorage<DeferredWork>();

function current() {
  const state = requests.getStore();
  if (!state) throw new Error("Login-only request context unavailable");
  return state;
}

export function deferLoginOnlyToken(persist: () => Promise<boolean>) {
  const state = current();
  if (state.phase === "active") state.persist = persist;
}

export function deferLoginOnlyDelivery(send: () => void | PromiseLike<void>) {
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
 */
export function withLoginOnlyDeferredWork<T>(operation: () => Promise<T>) {
  const state: DeferredWork = { phase: "active" };
  return requests.run(state, async () => {
    try {
      return await operation();
    } finally {
      if (state.phase !== "cancelled") {
        state.phase = "acknowledged";
        scheduleLoginOnlyEmail(() =>
          requests.run(state, async () => {
            if (!state.persist || !state.send) return;
            try {
              if (!(await state.persist())) return;
            } catch {
              console.error(LOGIN_ONLY_TOKEN_FAILURE);
              return;
            }
            await state.send();
          }),
        );
      }
    }
  });
}
