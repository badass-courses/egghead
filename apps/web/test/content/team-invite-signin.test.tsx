// Invitee sign-in (team seats slice 4): the invite page's request form and
// action. Every accepted request answers the same way, whoever the address is;
// what gets mailed (or not) is decided off the request path, tested in the
// login-only canary suite.
import * as React from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { OutboundEmail } from "../../src/coursebuilder/email-delivery";
import { TEAM_OWNER_SEES } from "../../src/subscriptions/team-owner-sees";

const deps = vi.hoisted(() => ({
  user: vi.fn<() => Promise<{ id: string; email: string } | null>>(async () => null),
  details: vi.fn(),
  membership: vi.fn(async () => null),
  defer: vi.fn<(input: unknown) => Promise<"accepted" | "busy">>(async () => "accepted"),
  available: true,
  writes: true,
  send: vi.fn<(email: OutboundEmail) => Promise<{ status: string }>>(),
}));
vi.mock("../../src/coursebuilder/email-delivery", async (original) => ({
  ...(await original<object>()),
  sendEmail: deps.send,
}));
vi.mock("../../src/subscriptions/store", () => ({
  getSubscriptionStore: () => ({ owns: async () => true }),
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: deps.user }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamInviteDetails: deps.details,
  getTeamMembershipForUser: deps.membership,
}));
vi.mock("../../src/subscriptions/team-invite-signin", () => ({
  deferTeamInviteSignIn: deps.defer,
  runtimeTeamInviteSignInDeps: () => {
    throw new Error("runtime deps are read only inside deferred work");
  },
}));
vi.mock("../../src/subscriptions/team-invite-link", async (original) => ({
  ...(await original<object>()),
  teamInviteSignInAvailable: () => deps.available,
}));
vi.mock("../../src/subscriptions/write-policy", async (original) => ({
  ...(await original<object>()),
  teamWritesAllowed: () => deps.writes,
  assertTeamWritesAllowed: () => {
    if (!deps.writes) throw new Error("Team changes are closed");
  },
}));
vi.mock("../../src/coursebuilder/stripe-provider", () => ({
  getSiteUrl: () => "https://egghead.example.test",
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

vi.stubEnv("AUTH_SECRET", "synthetic-team-invite-secret");
const { inviteTeamMember, requestTeamInviteSignIn } = await import("../../src/app/team/actions");
const { default: TeamInvitePage } = await import("../../src/app/team/invite/[token]/page");
const { createTeamInviteToken } = await import("../../src/subscriptions/team-invite-token");
const { emailScopedInvite } = await import("../../src/subscriptions/team-invite-link");
const joinPage = await import("../../src/app/team/invite/[token]/join/page");
const { JoinFrom } = await import("../../src/app/team/invite/[token]/join/join-behind-hash");

const EMAIL = "invitee@example.test";
const scoped = createTeamInviteToken("subscription-team", EMAIL);
const copyLink = createTeamInviteToken("subscription-team");
const path = (token: string) => `/team/invite/${encodeURIComponent(token)}`;
const form = (token: string) => {
  const data = new FormData();
  data.set("token", token);
  return data;
};
const ask = (token: string) =>
  requestTeamInviteSignIn(form(token)).then(
    () => "no redirect",
    (error: Error) => error.message,
  );
const openTeam = {
  inviteState: "open",
  productName: "egghead Pro",
  ownerId: "owner",
  ownerEmail: "owner@example.test",
  ownerName: "Owner",
};

async function render(token: string, searchParams: Record<string, string> = {}) {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    TeamInvitePage({
      params: Promise.resolve({ token }),
      searchParams: Promise.resolve(searchParams),
    }),
    { onError: (error) => void errors.push(error) },
  );
  await stream.allReady;
  return { errors, html: await new Response(stream).text() };
}

beforeEach(() => {
  vi.stubGlobal("React", React);

  vi.clearAllMocks();
  deps.available = true;
  deps.writes = true;
  deps.user.mockResolvedValue(null);
  deps.details.mockResolvedValue(openTeam);
  deps.defer.mockResolvedValue("accepted");
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("accepts a signed-out request for the invite's own address and answers check-email", async () => {
  expect(await ask(scoped)).toBe(`redirect:${path(scoped)}?status=check-email`);
  expect(deps.defer.mock.calls[0]?.[0]).toEqual({
    inviteToken: scoped,
    invite: { subscriptionId: "subscription-team", email: EMAIL },
    origin: "https://egghead.example.test",
  });
});

it("builds the emailed link on Auth.js's configured origin when it differs from the site URL", async () => {
  // The join POST checks Origin against this same origin (signInLinkOrigin):
  // a link on the site URL would 403 on every click (Opus r3 nit 1).
  const before = [process.env["AUTH_URL"], process.env["NEXTAUTH_URL"]] as const;
  onTestFinished(() => {
    vi.stubEnv("AUTH_URL", before[0]);
    vi.stubEnv("NEXTAUTH_URL", before[1]);
  });
  vi.stubEnv("AUTH_URL", "https://auth.example.test/api/auth");
  expect(await ask(scoped)).toBe(`redirect:${path(scoped)}?status=check-email`);
  expect(deps.defer.mock.calls[0]?.[0]).toMatchObject({ origin: "https://auth.example.test" });
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "https://legacy.example.test");
  await ask(scoped);
  // An empty AUTH_URL is selected (??) and falls through to the site URL, as in Auth.js.
  expect(deps.defer.mock.calls[1]?.[0]).toMatchObject({ origin: "https://egghead.example.test" });
});

it("never asks the request for an address: the invite names it", async () => {
  const data = form(scoped);
  data.set("email", "someone-else@example.test");
  await requestTeamInviteSignIn(data).catch(() => {});
  expect(deps.defer.mock.calls[0]?.[0]).toMatchObject({ invite: { email: EMAIL } });
});

it.each([
  ["a copy-link invite", copyLink, `redirect:${path(copyLink)}?error=email-invite-only`],
  ["a Rails invite id", "3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c", "redirect:/team"],
  ["a forged invite", `${scoped}x`, "redirect:/team"],
])("sends nothing for %s", async (_, token, answer) => {
  expect(await ask(token)).toBe(answer);
  expect(deps.defer).not.toHaveBeenCalled();
});

it("sends nothing when invitee links are off or the visitor is signed in", async () => {
  deps.available = false;
  expect(await ask(scoped)).toBe(`redirect:${path(scoped)}`);
  deps.available = true;
  deps.user.mockResolvedValue({ id: "member", email: EMAIL });
  expect(await ask(scoped)).toBe(`redirect:${path(scoped)}`);
  expect(deps.defer).not.toHaveBeenCalled();
});

// Like every /team action, it opens with the team write gate.
it("refuses outright while team writes are closed", async () => {
  deps.writes = false;
  expect(await ask(scoped)).toBe("Team changes are closed");
  expect(deps.defer).not.toHaveBeenCalled();
});

it("says busy only when no admission slot was free", async () => {
  deps.defer.mockResolvedValue("busy");
  expect(await ask(scoped)).toBe(`redirect:${path(scoped)}?error=busy`);
});

it("offers the link form only to a signed-out visitor on an email-scoped invite", async () => {
  const { html, errors } = await render(scoped);
  expect(errors).toEqual([]);
  expect(html).toContain("Email me a link to join");
  expect(html).not.toContain(EMAIL);
});

it.each([
  [
    "invitee links are off",
    () => {
      deps.available = false;
    },
    scoped,
  ],
  [
    "the visitor is signed in",
    () => {
      deps.user.mockResolvedValue({ id: "member", email: EMAIL });
    },
    scoped,
  ],
  ["the invite is a copy link", () => {}, copyLink],
] as const)("offers no link form when %s", async (_, setup, token) => {
  setup();
  expect((await render(token)).html).not.toContain("Email me a link to join");
});

/** The sentence as HTML has it. */
const ownerSees = renderToStaticMarkup(<>{TEAM_OWNER_SEES}</>);
const before = (html: string, button: string) => {
  const [said, pressed] = [html.indexOf(ownerSees), html.indexOf(button)];
  return said !== -1 && said < pressed && html.split(ownerSees).length === 2;
};

it.each([
  ["a visitor who can get a link", null, scoped, "Email me a link to join"],
  ["a visitor with a copied link", null, copyLink, "Sign in to accept"],
  [
    "a member who can accept",
    { id: "member", email: EMAIL },
    scoped,
    "Accept team invitation</button>",
  ],
])("tells %s what the owner can see, before the button", async (_, user, token, button) => {
  deps.user.mockResolvedValue(user);
  const { html, errors } = await render(token);
  expect(errors).toEqual([]);
  expect(before(html, button)).toBe(true);
});

it.each([
  ["Robin Vale", ">Robin Vale</p>"],
  [null, ">owner@example.test</a>"],
])("names the team's owner (%s) as the owner, once", async (ownerName, shown) => {
  deps.details.mockResolvedValue({ ...openTeam, ownerName });
  const { html } = await render(scoped);
  expect(html.split("Team owner")).toHaveLength(2);
  expect(html).toContain(shown);
});

it("doesn't tell the owner about themselves", async () => {
  deps.user.mockResolvedValue({ id: "owner", email: "owner@example.test" });
  const { html, errors } = await render(copyLink);
  expect(errors).toEqual([]);
  expect(html).toContain("Accept team invitation");
  expect(html).not.toContain(ownerSees);
});

it("tells somebody who joins from their email, before the button", () => {
  const html = renderToStaticMarkup(
    <JoinFrom hash={`#t=${"A".repeat(43)}`} invite={scoped} over="over" />,
  );
  expect(before(html, "Join your team</button>")).toBe(true);
});

it("the invitation email says it before the link, as text and as HTML", async () => {
  deps.user.mockResolvedValue({ id: "owner", email: "owner@example.test" });
  deps.send.mockResolvedValue({ status: "sent" });
  const data = new FormData();
  data.set("subscriptionId", "subscription-team");
  data.set("email", EMAIL);
  await expect(inviteTeamMember(data)).rejects.toThrow("redirect:/team?notice=invite-sent");
  expect(deps.send).toHaveBeenCalledOnce();
  const mail = deps.send.mock.calls[0]?.[0];
  expect(mail?.to).toBe(EMAIL);
  for (const body of [mail?.text ?? "", mail?.html ?? ""]) {
    expect(body).toContain(TEAM_OWNER_SEES);
    expect(body.indexOf(TEAM_OWNER_SEES)).toBeLessThan(body.indexOf("https://"));
  }
});

// The answer must not say whether a link went out, so it can't reveal a
// tombstone, a full team or an accepted invite.
it.each(["open", "full", "paused", "closed"])(
  "answers check-email the same way for a %s team",
  async (inviteState) => {
    deps.details.mockResolvedValue({ ...openTeam, inviteState });
    const { html } = await render(scoped, { status: "check-email" });
    expect(html).toContain("Check your email");
    expect(html).not.toContain("claimed");
    expect(html).not.toContain("paused");
    expect(html).not.toContain("no longer available");
  },
);

it("binds only an invite whose address login-only sign-in accepts as stored", () => {
  expect(emailScopedInvite({ subscriptionId: "s", email: EMAIL })).toEqual({
    subscriptionId: "s",
    email: EMAIL,
  });
  for (const email of [
    undefined,
    "Invitee@example.test",
    " invitee@example.test",
    "a@b.test,c@d.test",
  ])
    expect(emailScopedInvite({ subscriptionId: "s", email }), String(email)).toBeNull();
});

// Opus B2: the gone-team branch sits after check-email, so it can't leak.
it("answers check-email the same way when the team is gone", async () => {
  deps.details.mockResolvedValue(null);
  const { html } = await render(scoped, { status: "check-email" });
  expect(html).toContain("Check your email");
  expect(html).not.toContain("no longer available");
});

it("shows no check-email answer once invitee links are off", async () => {
  deps.available = false;
  const { html } = await render(scoped, { status: "check-email" });
  expect(html).not.toContain("Check your email");
});

async function renderJoin(query: Record<string, string>) {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    joinPage.default({
      params: Promise.resolve({ token: scoped }),
      searchParams: Promise.resolve(query),
    }),
    { onError: (error) => void errors.push(error) },
  );
  await stream.allReady;
  return { errors, html: await new Response(stream).text() };
}

it("the join page keeps ?t= out of the Referer and offers no button once invitee links are off", async () => {
  // strict-origin: Referer is the bare origin, and the join POST still sends a
  // real Origin. no-referrer would send Origin: null and fail the route's
  // origin check in every browser (PR 225 r2 F1).
  expect(joinPage.metadata.referrer).toBe("strict-origin");
  expect(joinPage.metadata.referrer).not.toBe("no-referrer");
  const { default: config } = await import("../../next.config");
  const rules = (await config.headers?.()) ?? [];
  const join = rules.find((rule) => rule.source === "/team/invite/:token/join");
  expect(join?.headers.find((header) => header.key === "Referrer-Policy")?.value).toBe(
    joinPage.metadata.referrer,
  );
  const secret = "A".repeat(43);
  const on = await renderJoin({ t: secret });
  expect(on.errors).toEqual([]);
  expect(on.html).toContain("Join your team");
  expect(on.html).toContain(secret);
  // Links sent now have it behind the `#`, which the server never sees.
  const waiting = await renderJoin({});
  expect(waiting.errors).toEqual([]);
  expect(waiting.html).toContain("turn on JavaScript in your browser");
  expect(waiting.html).not.toContain("<form");
  const from = (hash: string) =>
    renderToStaticMarkup(<JoinFrom hash={hash} invite={scoped} over="over" />);
  expect(on.html).toContain(from(`#t=${secret}`));
  for (const hash of ["", "#", "#t=", `#t=${secret}A`, `#a=${secret}`])
    expect(from(hash)).toBe("over");
  deps.available = false;
  const gone = await renderJoin({});
  expect(gone.html).toContain("expired or was already used");
  expect(gone.html).not.toContain("turn on JavaScript");
  const off = await renderJoin({ t: secret });
  expect(off.errors).toEqual([]);
  expect(off.html).toContain("expired or was already used");
  expect(off.html).not.toContain(secret);
  expect(off.html).not.toContain('action="/team/invite/join"');
});
