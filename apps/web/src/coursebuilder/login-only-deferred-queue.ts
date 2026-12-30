import { AsyncLocalStorage } from "node:async_hooks";

// Scheduler machine: idle -> running (<=2); saturation -> FIFO waiting (<=50).
// Completion/failure releases one permit, or the job itself does when it has only a
// wait left (leaveLoginOnlyPlace). Overflow or an expired start deadline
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
  endsAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
let active = 0;
let dropped = 0;
let spare: "free" | "taken" = "free";
const waiting: Waiting[] = [];
const places = new AsyncLocalStorage<{
  readonly leave: () => void;
  readonly endsAt: number;
}>();

/** For a job that has a wait ahead of it: give its place to the next one and go on beside
 * them. The caller keeps what's left small, because nothing limits how many do this. The
 * request's task still waits for the job. Returns when it has to be done, on
 * `performance.now()`'s clock, or null when this isn't deferred work: then somebody is
 * waiting for the answer. */
export function leaveLoginOnlyPlace(): number | null {
  const place = places.getStore();
  if (!place) return null;
  place.leave();
  return place.endsAt;
}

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
  let placed = true;
  const finish = () => {
    if (!placed) return;
    placed = false;
    active--;
    next();
  };
  void places
    .run({ leave: finish, endsAt: job.endsAt }, () => Promise.resolve().then(job.run))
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

/** Work that nobody was told about, in one place of its own beside the members' two, so
 * however long it takes, no member's email waits for it. It starts only while none of those
 * runs or waits, and never waits itself: otherwise it doesn't run, and the answer is false.
 */
export async function runSpareLoginOnlyDeferredWork(
  run: () => Promise<void>,
  latestStartAt: number,
): Promise<boolean> {
  // Nothing waits while no place is taken.
  if (spare === "taken" || active > 0 || performance.now() >= latestStartAt) return false;
  spare = "taken";
  try {
    await run();
    return true;
  } finally {
    spare = "free";
  }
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
      endsAt: latestStartAt + LOGIN_ONLY_PIPELINE_RESERVE_MS,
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
