// Invitee sign-in (team seats slice 4): the invite page's request form and
// action. Every accepted request answers the same way, whoever the address is;
// what gets mailed (or not) is decided off the request path, tested in the
// login-only canary suite.
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  user: vi.fn<() => Promise<{ id: string; email: string } | null>>(async () => null),
  details: vi.fn(),
  membership: vi.fn(async () => null),
  defer: vi.fn<(input: unknown) => Promise<"accepted" | "busy">>(async () => "accepted"),
  available: true,
  writes: true,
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
const { requestTeamInviteSignIn } = await import("../../src/app/team/actions");
const { default: TeamInvitePage } = await import("../../src/app/team/invite/[token]/page");
const { createTeamInviteToken } = await import("../../src/subscriptions/team-invite-token");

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
