import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  sendAccountEmail,
  sendEmail,
  sendThroughPostmark,
} from "../../src/coursebuilder/email-delivery";
import { emailFailureCause, EmailUnansweredError } from "../../src/coursebuilder/email-failure";
import { deliverSignupStartEmail } from "../../src/signup/native-signup-defer";
import type { SignupStartPlan } from "../../src/signup/native-signup-start";
import {
  sendTeamInviteSignInEmail,
  type TeamInviteSignInPlan,
} from "../../src/subscriptions/team-invite-signin";

/** The two block lists are different ones: an account's emails also reach a lifted address. */
const blocked = vi.hoisted(() => ({
  answers: new Array<boolean | "unreadable">(),
  asked: new Array<string>(),
}));
vi.mock("../../src/access/erasure-suppression", () => {
  const list = (name: string) => () => async () => {
    blocked.asked.push(name);
    const answer = blocked.answers.shift() ?? false;
    if (answer === "unreadable") throw new Error("synthetic");
    return answer;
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
/** What came of an email, or a failure with nothing but its word. */
async function outcomeOf<T>(sending: Promise<T>) {
  try {
    return await sending;
  } catch (error) {
    throw new Error(emailFailureCause(error), { cause: error });
  }
}
/** Today's one lift: still there, or taken before. */
function today({ taken = false } = {}) {
  const marks: string[] = [];
  const liftHold = async (address: string) => {
    expect(address).toBe(to);
    if (taken) return null;
    marks.push("taken");
    return async () => void marks.push("given back");
  };
  return { marks, liftHold };
}
const LIFTED_LINE = [
  "[email] A requested email went after Postmark lifted its hold cause=held-lifted",
];

const spies = () =>
  (["info", "warn", "error", "log"] as const).map((name) => vi.mocked(console[name]));
beforeEach(() => {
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

const requested = (fetchEmail: typeof fetch, liftHold = today().liftHold) =>
  outcomeOf(sendEmail(mail, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, liftHold }));

it("a held address gets its link after Postmark lifted the hold, within one time limit", async () => {
  const { asked, signals, fetchEmail } = postmark(held, lifted, sent);
  expect(await requested(fetchEmail)).toEqual({ status: "sent" });
  expect(asked).toEqual(["send", "lift", "send"]);
  expect(signals.size).toBe(1);
  expect([...signals][0]).toBeInstanceOf(AbortSignal);
  expect(spies().map((spy) => spy.mock.calls)).toEqual([[LIFTED_LINE], [], [], []]);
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
    what: "held again after the lift",
    answers: [held, lifted, held],
    cause: "held-lifted",
    marks: ["taken"],
  },
  {
    what: "no answer the second time",
    answers: [held, lifted, lost],
    cause: "unanswered",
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

it("an address that had its lift today stays held, and Postmark isn't asked for another", async () => {
  const { asked, fetchEmail } = postmark(held);
  await expect(requested(fetchEmail, today({ taken: true }).liftHold)).rejects.toThrow(
    new Error("held"),
  );
  expect(asked).toEqual(["send"]);
});

it("only an email that may have gone counts as unanswered", async () => {
  const outcome = (...answers: (() => Response)[]) =>
    sendThroughPostmark(mail, {
      apiKey: "synthetic",
      fetchEmail: postmark(...answers).fetchEmail,
      isSuppressed: async () => false,
      liftHold: today().liftHold,
    }).catch((error: unknown) => error instanceof EmailUnansweredError);
  expect(await outcome(held, lost)).toBe(false);
  expect(await outcome(held, lifted, held)).toBe(false);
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
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(20_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
}

it("everything together has twenty seconds, and a late lift isn't followed by an email", async () => {
  madeUpClock();
  const { asked, fetchEmail } = postmark(held, () => {
    vi.advanceTimersByTime(20_000);
    return lifted();
  });
  await expect(requested(fetchEmail)).rejects.toThrow(new Error("held-lifted"));
  expect(asked).toEqual(["send", "lift"]);
});

it.each([
  { what: "the first send", before: [], cause: "unanswered", marks: [] },
  { what: "the lift", before: [held], cause: "held", marks: ["taken", "given back"] },
  { what: "the second send", before: [held, lifted], cause: "unanswered", marks: ["taken"] },
])("$what hangs, and is cut off after twenty seconds", async ({ before, cause, marks }) => {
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
  const ended = expect(requested(hanging, day.liftHold)).rejects.toThrow(new Error(cause));
  await vi.advanceTimersByTimeAsync(19_999);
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
  const sending = send(mail, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail });
  await expect(outcomeOf(sending)).rejects.toThrow(new Error("refused"));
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
