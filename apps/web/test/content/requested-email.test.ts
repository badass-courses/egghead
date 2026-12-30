import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  sendAccountEmail,
  sendEmail,
  sendThroughPostmark,
} from "../../src/coursebuilder/email-delivery";
import { emailFailureCause, EmailUnansweredError } from "../../src/coursebuilder/email-failure";
import type { HoldLift } from "../../src/coursebuilder/send-window";
import {
  getLoginOnlyDeferredWorkStats,
  runBoundedLoginOnlyDeferredWork,
} from "../../src/coursebuilder/login-only-deferred-queue";
import { deliverSignupStartEmail } from "../../src/signup/native-signup-defer";
import type { SignupStartPlan } from "../../src/signup/native-signup-start";
import {
  sendTeamInviteSignInEmail,
  type TeamInviteSignInPlan,
} from "../../src/subscriptions/team-invite-signin";

/** The two block lists are different ones: an account's emails also reach a lifted address. */
const blocked = vi.hoisted(() => ({
  answers: new Array<boolean | "unreadable" | { readonly free: true; readonly ms: number }>(),
  asked: new Array<string>(),
}));
vi.mock("../../src/access/erasure-suppression", () => {
  const list = (name: string) => () => async () => {
    blocked.asked.push(name);
    const answer = blocked.answers.shift() ?? false;
    if (answer === "unreadable") throw new Error("synthetic");
    if (typeof answer === "boolean") return answer;
    await new Promise((resolve) => globalThis.setTimeout(resolve, answer.ms));
    return false;
  };
  return {
    runtimeSuppressionCheck: list("everybody"),
    accountMailSuppressionCheck: list("accounts"),
  };
});

const SEND = "https://api.postmarkapp.com/email";
const LIFT = "https://api.postmarkapp.com/message-streams/outbound/suppressions/delete";
const to = "member@example.test";
const mail = { from: "f@example.test", to, subject: "Log in", text: "link", html: "<p>link</p>" };

const sent = () => Response.json({ ErrorCode: 0, Message: "OK", MessageID: "synthetic" });
/** Postmark's own answers, from its documentation. */
const held = () =>
  Response.json(
    {
      ErrorCode: 406,
      Message: `You tried to send to a recipient that has been marked as inactive. Found inactive addresses: ${to}. Inactive recipients are ones that have generated a hard bounce, a spam complaint, or a manual suppression.`,
    },
    { status: 422 },
  );
const lift = (Status: string, Message: string | null = null) =>
  Response.json({ Suppressions: [{ EmailAddress: to, Status, Message }] });
const lifted = () => lift("Deleted");
const complaint = () =>
  lift("Failed", "You do not have the required authority to change this suppression.");
const lost = () => {
  throw new Error(`socket hang up ${to}`);
};

/** Answers in turn, and what was asked for: "send" or "lift". */
function postmark(...answers: (() => Response)[]) {
  const asked: string[] = [];
  const signals = new Set<AbortSignal | null | undefined>();
  const fetchEmail = vi.fn<typeof fetch>(async (url, init) => {
    asked.push(url === SEND ? "send" : url === LIFT ? "lift" : "elsewhere");
    signals.add(init?.signal);
    if (url === LIFT)
      expect(JSON.parse(z.string().parse(init?.body))).toEqual({
        Suppressions: [{ EmailAddress: to }],
      });
    expect(init).toMatchObject({
      method: "POST",
      headers: { "X-Postmark-Server-Token": "synthetic", "Content-Type": "application/json" },
    });
    const answer = answers.shift();
    if (!answer) throw new Error("One request too many");
    return answer();
  });
  return { asked, signals, fetchEmail };
}
/** Postmark as it is: after it says "Deleted" it goes on refusing for `lag`. */
function slowPostmark(lag: number) {
  const start = performance.now();
  const seconds = () => Math.round((performance.now() - start) / 1000);
  const tries: number[] = [];
  const went: number[] = [];
  let free = Number.POSITIVE_INFINITY;
  const fetchEmail: typeof fetch = async (url) => {
    if (url === LIFT) {
      free = performance.now() + lag;
      return lifted();
    }
    tries.push(seconds());
    if (performance.now() < free) return held();
    went.push(seconds());
    return sent();
  };
  return { tries, went, fetchEmail };
}
/** What came of an email, or a failure with nothing but its word. */
async function wordOf<T>(sending: Promise<T>) {
  try {
    return await sending;
  } catch (error) {
    throw new Error(emailFailureCause(error), { cause: error });
  }
}
/** The same, with every wait on the way over at once. */
async function outcomeOf<T>(sending: Promise<T>) {
  const settled = Promise.allSettled([wordOf(sending)]);
  await vi.runAllTimersAsync();
  const [outcome] = await settled;
  if (outcome.status === "rejected") throw outcome.reason;
  return outcome.value;
}
/** Today's one lift: still there, taken a moment ago, or taken before that. */
function today(state: "free" | "just-asked" | "used" = "free") {
  const marks: string[] = [];
  const liftHold: HoldLift = async (address) => {
    expect(address).toBe(to);
    if (state === "used") return null;
    if (state === "just-asked") return state;
    marks.push("taken");
    return async () => void marks.push("given back");
  };
  return { marks, liftHold };
}
const liftedLine = (waited: number) => [
  `[email] A requested email went after Postmark lifted its hold cause=held-lifted waited=${waited}`,
];

const spies = () =>
  (["info", "warn", "error", "log"] as const).map((name) => vi.mocked(console[name]));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  blocked.answers.length = 0;
  blocked.asked.length = 0;
  for (const name of ["info", "warn", "error", "log"] as const)
    vi.spyOn(console, name).mockImplementation(() => {});
});
afterEach(() => {
  expect(JSON.stringify(spies().map((spy) => spy.mock.calls))).not.toContain(to);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sending = (fetchEmail: typeof fetch, liftHold = today().liftHold) =>
  sendEmail(mail, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, liftHold });
const requested = (...from: Parameters<typeof sending>) => outcomeOf(sending(...from));
/** The same after the answer, in one of the two places of the deferred work. */
const deferred = async (
  fetchEmail: typeof fetch,
  { latestStartAt, liftHold }: { latestStartAt?: number; liftHold?: HoldLift } = {},
) => {
  const outcome: { status?: string } = {};
  await runBoundedLoginOnlyDeferredWork(async () => {
    Object.assign(outcome, await sending(fetchEmail, liftHold));
  }, latestStartAt);
  return outcome;
};

it("a held address gets its link after Postmark lifted the hold", async () => {
  const { asked, signals, fetchEmail } = postmark(held, lifted, sent);
  expect(await requested(fetchEmail)).toEqual({ status: "sent" });
  expect(asked).toEqual(["send", "lift", "send"]);
  // One time limit up to the lift, and one for the email after it.
  expect(signals.size).toBe(2);
  for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  expect(spies().map((spy) => spy.mock.calls)).toEqual([[liftedLine(0)], [], [], []]);
});

it("an address that isn't held is asked for once", async () => {
  const { asked, fetchEmail } = postmark(sent);
  expect(await requested(fetchEmail)).toEqual({ status: "sent" });
  expect(asked).toEqual(["send"]);
  expect(console.info).not.toHaveBeenCalled();
});

it.each([
  { what: "a spam complaint", answers: [held, complaint], cause: "held", marks: ["taken"] },
  {
    what: "a lift Postmark doesn't accept",
    answers: [held, () => new Response(null, { status: 422 })],
    cause: "held",
    marks: ["taken"],
  },
  {
    what: "no answer to the lift",
    answers: [held, lost],
    cause: "held",
    marks: ["taken", "given back"],
  },
  {
    what: "a lift that broke",
    answers: [held, () => new Response(null, { status: 500 })],
    cause: "held",
    marks: ["taken", "given back"],
  },
  {
    what: "too many requests for the lift",
    answers: [held, () => new Response(null, { status: 429 })],
    cause: "held",
    marks: ["taken", "given back"],
  },
  {
    what: "a lift in a form we don't know",
    answers: [held, () => Response.json({ Suppressions: [] })],
    cause: "held",
    marks: ["taken", "given back"],
  },
  {
    what: "no answer the second time",
    answers: [held, lifted, lost],
    cause: "unanswered",
    marks: ["taken"],
  },
  {
    what: "another refusal the second time",
    answers: [held, lifted, () => new Response(null, { status: 401 })],
    cause: "refused",
    marks: ["taken"],
  },
  {
    what: "another refusal",
    answers: [() => Response.json({ ErrorCode: 300 }, { status: 422 })],
    cause: "refused",
    marks: [],
  },
  {
    what: "a refusal nobody can read",
    answers: [() => new Response("<html>", { status: 422 })],
    cause: "refused",
    marks: [],
  },
  {
    what: "that code with another status",
    answers: [() => Response.json({ ErrorCode: 406 }, { status: 500 })],
    cause: "unanswered",
    marks: [],
  },
  { what: "no answer", answers: [lost], cause: "unanswered", marks: [] },
])("$what ends there: $cause", async ({ answers, cause, marks }) => {
  const mailService = postmark(...answers);
  const day = today();
  await expect(requested(mailService.fetchEmail, day.liftHold)).rejects.toThrow(new Error(cause));
  expect(mailService.asked).toEqual(["send", "lift", "send"].slice(0, answers.length));
  expect(day.marks).toEqual(marks);
  expect(console.info).not.toHaveBeenCalled();
});

it.each([
  // The first send is the one that found the hold.
  { lag: 0, tries: [0, 0] },
  { lag: 300, tries: [0, 0, 1] },
  { lag: 2_700, tries: [0, 0, 1, 3] },
  { lag: 14_100, tries: [0, 0, 1, 3, 7, 15] },
  { lag: 44_000, tries: [0, 0, 1, 3, 7, 15, 30, 45] },
])("Postmark still refuses for $lag ms after its lift: one email goes then", async (slow) => {
  const { tries, went, fetchEmail } = slowPostmark(slow.lag);
  expect(await outcomeOf(deferred(fetchEmail))).toEqual({ status: "sent" });
  expect(tries).toEqual(slow.tries);
  expect(went).toEqual(slow.tries.slice(-1));
  expect(console.info).toHaveBeenCalledExactlyOnceWith(...liftedLine(slow.tries.at(-1) ?? -1));
});

it("a second press while the first one waits gets its own email, and asks for no lift", async () => {
  // Its link may be the only one that still works.
  const { asked, fetchEmail } = postmark(held, held, held, sent);
  const { liftHold } = today("just-asked");
  expect(await outcomeOf(deferred(fetchEmail, { liftHold }))).toEqual({ status: "sent" });
  expect(asked).toEqual(["send", "send", "send", "send"]);
  expect(console.info).toHaveBeenCalledExactlyOnceWith(...liftedLine(7));
});

it("a second press gives up after the same time, and says that the address is held", async () => {
  const { tries, went, fetchEmail } = slowPostmark(600_000);
  const { liftHold } = today("just-asked");
  await expect(outcomeOf(deferred(fetchEmail, { liftHold }))).rejects.toThrow(new Error("held"));
  // Not again at once: it was refused a moment ago.
  expect(tries).toEqual([0, 1, 3, 7, 15, 30, 45]);
  expect(went).toEqual([]);
});

it("Postmark goes on refusing: it ends after 45 seconds, and the lift is used up", async () => {
  const { tries, went, fetchEmail } = slowPostmark(600_000);
  const day = today();
  const work = runBoundedLoginOnlyDeferredWork(
    async () => void (await sending(fetchEmail, day.liftHold)),
  );
  await expect(outcomeOf(work)).rejects.toThrow(new Error("held-lifted"));
  expect(tries).toEqual([0, 0, 1, 3, 7, 15, 30, 45]);
  expect(went).toEqual([]);
  expect(day.marks).toEqual(["taken"]);
  expect(console.info).not.toHaveBeenCalled();
});

it("work that started late stops trying while there is still time to say so", async () => {
  const { tries, fetchEmail } = slowPostmark(600_000);
  const latestStartAt = performance.now() + 1;
  await expect(outcomeOf(deferred(fetchEmail, { latestStartAt }))).rejects.toThrow(
    new Error("held-lifted"),
  );
  // The function has 60 seconds left when the last work may start. 30 of them are to spare.
  expect(tries).toEqual([0, 0, 1, 3, 7, 15, 30]);
});

it("no try starts later than four seconds after the lift when somebody waits for the answer", async () => {
  const quick = slowPostmark(2_700);
  expect(await requested(quick.fetchEmail)).toEqual({ status: "sent" });
  expect(quick.tries).toEqual([0, 0, 1, 3]);
  const slow = slowPostmark(5_000);
  const start = performance.now();
  await expect(requested(slow.fetchEmail)).rejects.toThrow(new Error("held-lifted"));
  expect(slow.tries).toEqual([0, 0, 1, 3]);
  // They hear of it then, and don't wait for a try that can't come.
  expect(performance.now() - start).toBe(3_000);
});

it("everybody else's email goes out while two wait for Postmark", async () => {
  const waits = [slowPostmark(30_000), slowPostmark(30_000)];
  const works = waits.map(({ fetchEmail }) => deferred(fetchEmail));
  const other = postmark(sent);
  const third = deferred(other.fetchEmail);
  expect(getLoginOnlyDeferredWorkStats()).toEqual({ active: 2, queued: 1, dropped: 0 });
  expect(other.asked).toEqual([]);
  await vi.advanceTimersByTimeAsync(0);
  expect(await third).toEqual({ status: "sent" });
  // Both still wait, and hold no place.
  expect(waits.map(({ went }) => went)).toEqual([[], []]);
  expect(getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 0 });
  expect(await outcomeOf(Promise.all(works))).toEqual([{ status: "sent" }, { status: "sent" }]);
  // Each gave back one place, not two.
  expect(getLoginOnlyDeferredWorkStats()).toEqual({ active: 0, queued: 0, dropped: 0 });
});

it("somebody put on our block list during the wait gets nothing", async () => {
  const { tries, went, fetchEmail } = slowPostmark(5_000);
  // Before the first send, before the lift, and before each try after it.
  blocked.answers.push(false, false, false, false, false, true);
  expect(await outcomeOf(deferred(fetchEmail))).toEqual({ status: "erased" });
  expect(tries).toEqual([0, 0, 1, 3]);
  expect(went).toEqual([]);
});

// Before the first send, before the lift, and before the try right after it.
const READ_BEFORE = [false, false, false];
it.each([
  {
    what: "deferred",
    ms: 30_000,
    send: (fetchEmail: typeof fetch) =>
      outcomeOf(deferred(fetchEmail, { latestStartAt: performance.now() + 1 })),
  },
  { what: "on the page", ms: 3_500, send: (fetchEmail: typeof fetch) => requested(fetchEmail) },
])("$what: when reading our block list takes past the end, nothing goes", async ({ ms, send }) => {
  const { tries, fetchEmail } = slowPostmark(500);
  blocked.answers.push(...READ_BEFORE, { free: true, ms });
  await expect(send(fetchEmail)).rejects.toThrow(new Error("held-lifted"));
  expect(tries).toEqual([0, 0]);
});

it("reading our block list slowly, but in time, costs nothing but that time", async () => {
  const { went, fetchEmail } = slowPostmark(500);
  blocked.answers.push(...READ_BEFORE, { free: true, ms: 18_000 });
  expect(await outcomeOf(deferred(fetchEmail))).toEqual({ status: "sent" });
  expect(went).toEqual([19]);
});

it("when our block list can't be read once, that try is left out and a later one goes", async () => {
  const { tries, went, fetchEmail } = slowPostmark(500);
  blocked.answers.push(...READ_BEFORE, "unreadable");
  expect(await outcomeOf(deferred(fetchEmail))).toEqual({ status: "sent" });
  expect(tries).toEqual([0, 0, 3]);
  expect(went).toEqual([3]);
});

it("when it can't be read any more, nothing goes and that is what ends it", async () => {
  const { tries, fetchEmail } = slowPostmark(500);
  blocked.answers.push(...READ_BEFORE, ...Array.from({ length: 6 }, () => "unreadable" as const));
  await expect(outcomeOf(deferred(fetchEmail))).rejects.toThrow(new Error("other"));
  expect(tries).toEqual([0, 0]);
  expect(blocked.answers).toEqual([]);
  // Read again before the last tries, and still held: then that is why.
  const later = slowPostmark(600_000);
  blocked.answers.push(...READ_BEFORE, "unreadable", "unreadable");
  await expect(outcomeOf(deferred(later.fetchEmail))).rejects.toThrow(new Error("held-lifted"));
  expect(later.tries).toEqual([0, 0, 7, 15, 30, 45]);
});

it("no answer to a later try ends it: nobody gets the email twice", async () => {
  const { asked, fetchEmail } = postmark(held, lifted, held, held, lost);
  await expect(outcomeOf(deferred(fetchEmail))).rejects.toThrow(new Error("unanswered"));
  expect(asked).toEqual(["send", "lift", "send", "send", "send"]);
});

it("an address that had its lift today stays held, and Postmark isn't asked for another", async () => {
  const { asked, fetchEmail } = postmark(held);
  await expect(requested(fetchEmail, today("used").liftHold)).rejects.toThrow(new Error("held"));
  expect(asked).toEqual(["send"]);
});

it("only an email that may have gone counts as unanswered", async () => {
  const outcome = (...answers: (() => Response)[]) =>
    outcomeOf(
      sendThroughPostmark(mail, {
        apiKey: "synthetic",
        fetchEmail: postmark(...answers).fetchEmail,
        isSuppressed: async () => false,
        liftHold: today().liftHold,
      }).catch((error: unknown) => error instanceof EmailUnansweredError),
    );
  expect(await outcome(held, lost)).toBe(false);
  expect(await outcome(held, lifted, held, held, held)).toBe(false);
  expect(await outcome(held, lifted, lost)).toBe(true);
});

it.each([
  { what: "after the first refusal", answers: [false, true], asked: ["send"], marks: [] },
  {
    what: "after the lift",
    answers: [false, false, true],
    asked: ["send", "lift"],
    marks: ["taken"],
  },
])("somebody put on our block list $what gets nothing", async ({ answers, asked, marks }) => {
  blocked.answers.push(...answers);
  const mailService = postmark(held, lifted, sent);
  const day = today();
  expect(await requested(mailService.fetchEmail, day.liftHold)).toEqual({ status: "erased" });
  expect(mailService.asked).toEqual(asked);
  expect(day.marks).toEqual(marks);
});

it("somebody on our block list never reaches Postmark, and an unreadable list lifts nothing", async () => {
  blocked.answers.push(true);
  const none = postmark();
  expect(await requested(none.fetchEmail)).toEqual({ status: "erased" });
  expect(none.asked).toEqual([]);
  blocked.answers.push(false, "unreadable");
  const unread = postmark(held, lifted, sent);
  await expect(requested(unread.fetchEmail)).rejects.toThrow(new Error("other"));
  expect(unread.asked).toEqual(["send"]);
});

/** `AbortSignal.timeout` runs on real time. */
function madeUpClock() {
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
}

it("a slow answer to the lift doesn't cost the email after it its time", async () => {
  madeUpClock();
  const { asked, fetchEmail } = postmark(
    held,
    () => {
      vi.advanceTimersByTime(20_000);
      return lifted();
    },
    sent,
  );
  expect(await requested(fetchEmail)).toEqual({ status: "sent" });
  expect(asked).toEqual(["send", "lift", "send"]);
});

it.each([
  { what: "the first send", before: [], cause: "unanswered", marks: [], cut: 20_000 },
  { what: "the lift", before: [held], cause: "held", marks: ["taken", "given back"], cut: 20_000 },
  {
    what: "the second send",
    before: [held, lifted],
    cause: "unanswered",
    marks: ["taken"],
    cut: 10_000,
  },
])("$what hangs, and is cut off after $cut ms", async ({ before, cause, marks, cut }) => {
  madeUpClock();
  const answers = [...before];
  const hanging = vi.fn<typeof fetch>(
    async (_url, init) =>
      answers.shift()?.() ??
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error(`aborted ${to}`)));
      }),
  );
  const day = today();
  const ended = expect(wordOf(sending(hanging, day.liftHold))).rejects.toThrow(new Error(cause));
  await vi.advanceTimersByTimeAsync(cut - 1);
  expect(hanging).toHaveBeenCalledTimes(before.length + 1);
  expect(day.marks).toEqual(marks.slice(0, 1));
  await vi.advanceTimersByTimeAsync(1);
  await ended;
  expect(day.marks).toEqual(marks);
  expect(hanging).toHaveBeenCalledTimes(before.length + 1);
});

/** The refusal's status is there, and its body never comes. */
const stalled = () => new Response(new ReadableStream(), { status: 422 });
it.each([
  { what: "an ordinary email", send: sendEmail },
  { what: "an account's email", send: sendAccountEmail },
])("$what never lifts a hold, and fails as soon as the status is there", async ({ send }) => {
  const { asked, signals, fetchEmail } = postmark(stalled);
  const ordinary = send(mail, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail });
  await expect(outcomeOf(ordinary)).rejects.toThrow(new Error("refused"));
  expect(asked).toEqual(["send"]);
  expect([...signals]).toEqual([undefined]);
});

const url = "https://egghead.example/link";
/** Every kind there is: a new one has to be added here before this compiles. */
const STARTS: Record<SignupStartPlan["kind"], SignupStartPlan> = {
  continue_checkout: { kind: "continue_checkout", url },
  sign_in: { kind: "sign_in", url },
  rails_checkout: { kind: "rails_checkout", url },
  team_support: { kind: "team_support", url },
  checkout_help: { kind: "checkout_help", url },
  checkout_unavailable: { kind: "checkout_unavailable", url },
  payment_received: { kind: "payment_received" },
};
const INVITES: Record<TeamInviteSignInPlan["kind"], TeamInviteSignInPlan> = {
  team_invite_join: { kind: "team_invite_join", url },
  team_invite_sign_in: { kind: "team_invite_sign_in", url },
  team_invite_help: { kind: "team_invite_help" },
  team_invite_unavailable: { kind: "team_invite_unavailable" },
};
const NOTES = new Set(["payment_received", "team_invite_help", "team_invite_unavailable"]);
const FOR_EVERYBODY = new Set([
  "continue_checkout",
  "rails_checkout",
  "team_support",
  "checkout_help",
  "checkout_unavailable",
  "team_invite_join",
]);
const { liftHold: free } = today();
it.each([
  ...Object.values(STARTS).map((plan) => ({
    kind: plan.kind,
    send: async () => void (await deliverSignupStartEmail(plan, to, free)),
  })),
  ...Object.values(INVITES).map((plan) => ({
    kind: plan.kind,
    send: () => sendTeamInviteSignInEmail(plan, to, free),
  })),
])("$kind, through its own sender, while Postmark holds the address", async ({ kind, send }) => {
  vi.stubEnv("SEND_EMAILS", "true");
  vi.stubEnv("POSTMARK_API_KEY", "synthetic");
  const note = NOTES.has(kind);
  const { asked, fetchEmail } = postmark(...(note ? [stalled] : [held, lifted, sent]));
  vi.stubGlobal("fetch", fetchEmail);
  const outcome = await outcomeOf(send()).catch((error: unknown) => error);
  expect(outcome).toEqual(note ? new Error("refused") : undefined);
  expect(asked).toEqual(note ? ["send"] : ["send", "lift", "send"]);
  // Asked of the same list each time, and it's the right one for this kind.
  const list = FOR_EVERYBODY.has(kind) ? "everybody" : "accounts";
  expect(blocked.asked).toEqual(note ? [list] : [list, list, list]);
});
