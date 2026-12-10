// Scheduler machine: idle -> running (<=2); saturation -> FIFO waiting (<=50).
// Completion/failure releases one permit. Overflow or an expired start deadline
// alarms and drops; a live waiter remains under its caller's after/waitUntil.
// Admission and response timing/headers never consult this member-only state.
export const LOGIN_ONLY_DEFERRED_CONCURRENCY = 2;
export const LOGIN_ONLY_DEFERRED_QUEUE_LIMIT = 50;
export const LOGIN_ONLY_MAX_DURATION_SECONDS = 300;
export const LOGIN_ONLY_DEFERRED_MAX_WAIT_MS = 180_000;
export const LOGIN_ONLY_PIPELINE_RESERVE_MS = 30_000;
export const LOGIN_ONLY_LIFETIME_MARGIN_MS = 30_000;
export const LOGIN_ONLY_DEFERRED_OVERFLOW = "[auth] Login-only deferred work overflow";

type Waiting = {
  run: () => Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
let active = 0;
let dropped = 0;
const waiting: Waiting[] = [];

export function getLoginOnlyDeferredWorkStats() {
  return Object.freeze({ active, queued: waiting.length, dropped });
}

function drop(job: Waiting) {
  clearTimeout(job.timer);
  dropped++;
  console.error(LOGIN_ONLY_DEFERRED_OVERFLOW);
  job.resolve();
}

function next() {
  const job = waiting.shift();
  if (job) start(job);
}

function start(job: Waiting) {
  clearTimeout(job.timer);
  if (performance.now() >= job.expiresAt) {
    drop(job);
    next();
    return;
  }
  active++;
  const finish = () => {
    active--;
    next();
  };
  void Promise.resolve()
    .then(job.run)
    .then(
      () => {
        finish();
        return job.resolve();
      },
      (error: unknown) => {
        finish();
        return job.reject(error);
      },
    );
}

/** latestStartAt is derived from this request's application-entry time minus
 * pipeline reserve and lifetime margin. Timers also expire blocked waiters
 * while both workers stall. No foreground response reads either deadline.
 */
export function runBoundedLoginOnlyDeferredWork(
  run: () => Promise<void>,
  latestStartAt = Number.POSITIVE_INFINITY,
) {
  return new Promise<void>((resolve, reject) => {
    const now = performance.now();
    const job: Waiting = {
      run,
      resolve,
      reject,
      expiresAt: Math.min(latestStartAt, now + LOGIN_ONLY_DEFERRED_MAX_WAIT_MS),
    };
    if (now >= job.expiresAt) drop(job);
    else if (active < LOGIN_ONLY_DEFERRED_CONCURRENCY) start(job);
    else if (waiting.length < LOGIN_ONLY_DEFERRED_QUEUE_LIMIT) {
      waiting.push(job);
      job.timer = setTimeout(() => {
        const index = waiting.indexOf(job);
        if (index < 0) return;
        waiting.splice(index, 1);
        drop(job);
      }, job.expiresAt - now);
    } else drop(job);
  });
}
