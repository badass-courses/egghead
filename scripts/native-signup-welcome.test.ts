// Pure tests for the native signup welcome (CB signup slice 2, commit 7). No
// database, auth facade or email provider: every dependency is a recorded fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SIGNUP_WELCOME_ERROR,
  SIGNUP_WELCOME_FAILURE,
  SIGNUP_WELCOME_SKIPPED,
  paidReturn,
  sendNativeSignupWelcome,
  welcomeAnnouncedSignup,
  welcomeSignInUrl,
  type NativeSignupWelcomeDeps,
} from "../apps/web/src/signup/native-signup-welcome";
import { signupEmail } from "../apps/web/src/signup/signup-emails";
import type { OutboundEmail } from "../apps/web/src/coursebuilder/email-delivery";
import { mapInOrder } from "../apps/web/src/subscriptions/grants/in-order";

const EMAIL = "member@example.invalid";
const SECRET = "W".repeat(43);

function fakeDeps(overrides: Partial<NativeSignupWelcomeDeps> = {}) {
  const calls: string[] = [];
  const sent: OutboundEmail[] = [];
  const deps: NativeSignupWelcomeDeps = {
    authEnabled: () => true,
    userEmail: async (userId) => {
      calls.push(`email:${userId}`);
      return EMAIL;
    },
    issueSignInLink: async (input) => {
      calls.push(`issue:${input.userId}`);
      return SECRET;
    },
    send: async (email) => {
      calls.push("send");
      sent.push(email);
    },
    signInOrigin: async () => "https://egghead.example",
    from: () => "egghead <x@egghead.example>",
    now: () => new Date(0),
    ...overrides,
  };
  return { deps, calls, sent };
}

async function quietly<T>(method: "info" | "error", work: () => Promise<T>) {
  const lines: unknown[][] = [];
  const original = console[method];
  console[method] = (...args: unknown[]) => void lines.push(args);
  try {
    return { result: await work().catch((error: unknown) => ({ thrown: error })), lines };
  } finally {
    console[method] = original;
  }
}

void test("welcome: one email with a token-only sign-in link, issued after the address is read", async () => {
  const { deps, calls, sent } = fakeDeps();
  assert.equal(await sendNativeSignupWelcome("user-1", deps), "sent");
  assert.deepEqual(calls, ["email:user-1", "issue:user-1", "send"]);
  assert.equal(sent.length, 1);
  const [email] = sent;
  assert.equal(email?.to, EMAIL);
  assert.equal(email?.subject, "Welcome to egghead");
  const url = welcomeSignInUrl("https://egghead.example", SECRET);
  assert.equal(url, `https://egghead.example/signin/link?t=${SECRET}&next=%2F`);
  assert.ok(email?.text.includes(url));
  assert.ok(!url.includes("member") && !url.includes("%40"));
});

void test("welcome: the link leads to the lesson, but a team's to its roster and anything else home", async () => {
  const { deps, sent } = fakeDeps();
  assert.equal(await sendNativeSignupWelcome("user-1", deps, false, "/lessons/first"), "sent");
  assert.ok(
    sent[0]?.text.includes(
      `https://egghead.example/signin/link?t=${SECRET}&next=%2Flessons%2Ffirst`,
    ),
  );
  const next = (team: boolean, returnTo?: string) =>
    new URL(welcomeSignInUrl("https://egghead.example", SECRET, team, returnTo)).searchParams.get(
      "next",
    );
  assert.equal(next(true, "/lessons/first"), "/team");
  assert.equal(next(false), "/");
  assert.equal(next(false, "https://elsewhere.example/lessons/first"), "/");
  assert.equal(next(false, "//elsewhere.example"), "/");
});

const from = (success_url: unknown) => paidReturn({ id: "cs_live_fixture", success_url });
void test("the lesson is read only from our own thanks address, and nothing throws", () => {
  const thanks = "https://egghead.io/signup/thanks?session_id={CHECKOUT_SESSION_ID}";
  assert.equal(from(thanks + "&returnTo=%2Flessons%2Ffirst"), "/lessons/first");
  assert.equal(
    from("https://egghead-web.vercel.app/signup/thanks?returnTo=%2Fcourses%2Ffirst%2Fsecond"),
    "/courses/first/second",
  );
  for (const address of [
    thanks,
    thanks + "&returnTo=",
    thanks + "&returnTo=%2Fprofile",
    thanks + "&returnTo=https%3A%2F%2Felsewhere.example%2Flessons%2Ffirst",
    // Two lessons: nobody can say which one is theirs.
    thanks + "&returnTo=%2Flessons%2Ffirst&returnTo=%2Flessons%2Fsecond",
    "https://egghead.io/thanks/subscription?returnTo=%2Flessons%2Ffirst",
    "https://elsewhere.example/signup/thanks?returnTo=%2Flessons%2Ffirst",
    "http://egghead.io/signup/thanks?returnTo=%2Flessons%2Ffirst",
    "/signup/thanks?returnTo=%2Flessons%2Ffirst",
    "",
    null,
    undefined,
    7,
  ])
    assert.equal(from(address), undefined, String(address));
  for (const session of [undefined, null, "cs_live_fixture", {}, []])
    assert.equal(paidReturn(session), undefined);
});

void test("welcome copy is plain transactional mail with no tracking", () => {
  const email = signupEmail({
    kind: "welcome",
    to: EMAIL,
    from: "egghead <x@egghead.example>",
    url: "https://egghead.example/signin/link?t=a&next=%2F",
  });
  assert.equal(email.subject, "Welcome to egghead");
  assert.ok(!/unsubscribe|utm_|customer\.io/i.test(email.text + email.html));
  assert.ok(email.html.includes('href="https://egghead.example/signin/link?t=a&amp;next=%2F"'));
});

void test("welcome outside constrained auth, or with no single user, logs a fixed line and sends nothing", async () => {
  const off = fakeDeps({ authEnabled: () => false });
  const skipped = await quietly("info", () => sendNativeSignupWelcome("user-1", off.deps));
  assert.equal(skipped.result, "skipped");
  assert.deepEqual(skipped.lines, [[SIGNUP_WELCOME_SKIPPED]]);
  assert.deepEqual(off.calls, []);

  const missing = fakeDeps({ userEmail: async () => null });
  const gone = await quietly("info", () => sendNativeSignupWelcome("user-1", missing.deps));
  assert.equal(gone.result, "skipped");
  assert.deepEqual(gone.lines, [[SIGNUP_WELCOME_SKIPPED]]);
  assert.deepEqual(missing.sent, []);
});

void test("a failure is value-free and thrown, so the durable step retries", async () => {
  const leaky = new Error(`duplicate ${EMAIL} token ${SECRET}`);
  const cases: Partial<NativeSignupWelcomeDeps>[] = [
    {
      issueSignInLink: async () => {
        throw leaky;
      },
    },
    {
      send: async () => {
        throw leaky;
      },
    },
  ];
  await mapInOrder(cases, async (overrides) => {
    const { deps } = fakeDeps(overrides);
    const failed = await quietly("error", () => sendNativeSignupWelcome("user-1", deps));
    assert.deepEqual(failed.lines, [[SIGNUP_WELCOME_FAILURE]]);
    assert.ok(typeof failed.result === "object" && "thrown" in failed.result);
    const thrown = failed.result.thrown;
    assert.ok(thrown instanceof Error);
    assert.equal(thrown.message, SIGNUP_WELCOME_ERROR);
    assert.equal(thrown.message.includes("alert="), false);
    assert.equal(thrown.cause, undefined);
  });
});

void test("the worker welcomes only a native signup, in one named durable step", async () => {
  const steps: string[] = [];
  const run = async (name: string, work: () => Promise<"sent" | "skipped">) => {
    steps.push(name);
    return work();
  };
  const welcomed: string[] = [];
  const send = async (userId: string) => {
    welcomed.push(userId);
    return "sent" as const;
  };
  const signedIn = { userId: "signed-in", subscriptionId: "s" };
  assert.equal(await welcomeAnnouncedSignup(signedIn, run, send), "not-native");
  assert.equal(
    await welcomeAnnouncedSignup({ userId: "new", signup: "native" }, run, send),
    "sent",
  );
  assert.deepEqual(steps, ["send native signup welcome"]);
  assert.deepEqual(welcomed, ["new"]);
});
