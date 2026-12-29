import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  sendAccountEmail,
  sendEmail,
  sendRequestedEmail,
} from "../../src/coursebuilder/email-delivery";
import { emailFailureCause, EmailUnansweredError } from "../../src/coursebuilder/email-failure";

const blocked = vi.hoisted(() => ({ answers: new Array<boolean | "unreadable">() }));
vi.mock("../../src/access/erasure-suppression", () => {
  const check = () => async () => {
    const answer = blocked.answers.shift() ?? false;
    if (answer === "unreadable") throw new Error("synthetic");
    return answer;
  };
  return { runtimeSuppressionCheck: check, accountMailSuppressionCheck: check };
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
async function outcomeOf(sending: ReturnType<typeof sendEmail>) {
  try {
    return (await sending).status;
  } catch (error) {
    throw new Error(emailFailureCause(error), { cause: error });
  }
}
const LIFTED_LINE = [
  "[email] A requested email went after Postmark lifted its hold cause=held-lifted",
];

const spies = () =>
  (["info", "warn", "error", "log"] as const).map((name) => vi.mocked(console[name]));
beforeEach(() => {
  blocked.answers.length = 0;
  for (const name of ["info", "warn", "error", "log"] as const)
    vi.spyOn(console, name).mockImplementation(() => {});
});
afterEach(() => {
  expect(JSON.stringify(spies().map((spy) => spy.mock.calls))).not.toContain(to);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const requested = (fetchEmail: typeof fetch) =>
  outcomeOf(
    sendEmail(mail, { apiKey: "synthetic", deliveryEnabled: true, fetchEmail, requested: true }),
  );

it("a held address gets its link after Postmark lifted the hold, within one time limit", async () => {
  const { asked, signals, fetchEmail } = postmark(held, lifted, sent);
  expect(await requested(fetchEmail)).toBe("sent");
  expect(asked).toEqual(["send", "lift", "send"]);
  expect(signals.size).toBe(1);
  expect([...signals][0]).toBeInstanceOf(AbortSignal);
  expect(spies().map((spy) => spy.mock.calls)).toEqual([[LIFTED_LINE], [], [], []]);
});

it("an address that isn't held is asked for once", async () => {
  const { asked, fetchEmail } = postmark(sent);
  expect(await requested(fetchEmail)).toBe("sent");
  expect(asked).toEqual(["send"]);
  expect(console.info).not.toHaveBeenCalled();
});

it.each([
  { what: "a spam complaint", answers: [held, complaint], asked: 2, cause: "held" },
  { what: "no answer to the lift", answers: [held, lost], asked: 2, cause: "held" },
  {
    what: "a lift that failed",
    answers: [held, () => new Response(null, { status: 500 })],
    asked: 2,
    cause: "held",
  },
  {
    what: "a lift in a form we don't know",
    answers: [held, () => Response.json({ Suppressions: [] })],
    asked: 2,
    cause: "held",
  },
  {
    what: "held again after the lift",
    answers: [held, lifted, held],
    asked: 3,
    cause: "held-lifted",
  },
  {
    what: "no answer the second time",
    answers: [held, lifted, lost],
    asked: 3,
    cause: "unanswered",
  },
  {
    what: "another refusal",
    answers: [() => Response.json({ ErrorCode: 300 }, { status: 422 })],
    asked: 1,
    cause: "refused",
  },
  {
    what: "a refusal nobody can read",
    answers: [() => new Response("<html>", { status: 422 })],
    asked: 1,
    cause: "refused",
  },
  {
    what: "that code with another status",
    answers: [() => Response.json({ ErrorCode: 406 }, { status: 500 })],
    asked: 1,
    cause: "unanswered",
  },
  { what: "no answer", answers: [lost], asked: 1, cause: "unanswered" },
])("$what ends there: $cause", async ({ answers, asked, cause }) => {
  const mailService = postmark(...answers);
  await expect(requested(mailService.fetchEmail)).rejects.toThrow(new Error(cause));
  expect(mailService.asked).toEqual(["send", "lift", "send"].slice(0, asked));
  expect(console.info).not.toHaveBeenCalled();
});

it("only an email that may have gone counts as unanswered", async () => {
  const outcome = (...answers: (() => Response)[]) =>
    sendRequestedEmail(mail, {
      apiKey: "synthetic",
      fetchEmail: postmark(...answers).fetchEmail,
      isSuppressed: async () => false,
    }).catch((error: unknown) => error instanceof EmailUnansweredError);
  expect(await outcome(held, lost)).toBe(false);
  expect(await outcome(held, lifted, held)).toBe(false);
  expect(await outcome(held, lifted, lost)).toBe(true);
});

it.each([
  { what: "after the first refusal", answers: [false, true], asked: ["send"] },
  { what: "after the lift", answers: [false, false, true], asked: ["send", "lift"] },
])("somebody put on our block list $what gets nothing", async ({ answers, asked }) => {
  blocked.answers.push(...answers);
  const mailService = postmark(held, lifted, sent);
  expect(await requested(mailService.fetchEmail)).toBe("erased");
  expect(mailService.asked).toEqual(asked);
});

it("somebody on our block list never reaches Postmark, and an unreadable list lifts nothing", async () => {
  blocked.answers.push(true);
  const none = postmark();
  expect(await requested(none.fetchEmail)).toBe("erased");
  expect(none.asked).toEqual([]);
  blocked.answers.push(false, "unreadable");
  const unread = postmark(held, lifted, sent);
  await expect(requested(unread.fetchEmail)).rejects.toThrow(new Error("other"));
  expect(unread.asked).toEqual(["send"]);
});

it("two presses at the same moment lift and send at most once each", async () => {
  const state = { held: true };
  const asked: string[] = [];
  const fetchEmail = vi.fn<typeof fetch>(async (url) => {
    asked.push(url === LIFT ? "lift" : "send");
    const answer = state.held ? held() : sent();
    if (url !== LIFT) return answer;
    // The second one finds nothing left to lift.
    const mine = state.held;
    state.held = false;
    return mine ? lifted() : complaint();
  });
  const outcomes = await Promise.allSettled([requested(fetchEmail), requested(fetchEmail)]);
  expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
  expect(asked).toEqual(["send", "send", "lift", "lift", "send"]);
});

it("everything together has twenty seconds, and a late lift isn't followed by an email", async () => {
  vi.useFakeTimers();
  // `AbortSignal.timeout` runs on real time.
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    expect(ms).toBe(20_000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const { asked, fetchEmail } = postmark(held, () => {
    vi.advanceTimersByTime(20_000);
    return lifted();
  });
  await expect(requested(fetchEmail)).rejects.toThrow(new Error("held-lifted"));
  expect(asked).toEqual(["send", "lift"]);
});

it("no other email lifts a hold: not a receipt, a note, an owner's invitation or a welcome", async () => {
  const senders = [
    (options: Parameters<typeof sendEmail>[1]) => sendEmail(mail, options),
    (options: Parameters<typeof sendEmail>[1]) => sendAccountEmail(mail, options),
  ];
  await Promise.all(
    senders.map(async (send) => {
      const { asked, signals, fetchEmail } = postmark(held);
      await expect(
        outcomeOf(send({ apiKey: "synthetic", deliveryEnabled: true, fetchEmail })),
      ).rejects.toThrow(new Error("held"));
      expect(asked).toEqual(["send"]);
      expect([...signals]).toEqual([undefined]);
    }),
  );
});
