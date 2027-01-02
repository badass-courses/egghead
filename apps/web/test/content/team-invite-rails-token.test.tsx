// S1 of the team-seats scoping: a Rails-issued invite link (/team-invite/<uuid>,
// 308ed to /team/invite/<uuid>) must not dead-end on a 404 after the domain
// flip. CourseBuilder can't accept it (the seat lives in a Rails-owned team),
// so the page explains how to join, before any session or database read.
import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const getCurrentUser = vi.fn(async () => null);
const getTeamInviteDetails = vi.fn(async () => null);
const getTeamMembershipForUser = vi.fn(async () => null);

vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser }));
vi.mock("../../src/subscriptions/team", () => ({
  getTeamInviteDetails,
  getTeamMembershipForUser,
}));
vi.mock("../../src/app/team/actions", () => ({ acceptTeamInvite: async () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

const { default: TeamInvitePage } = await import("../../src/app/team/invite/[token]/page");
const { createTeamInviteToken, isRailsTeamInviteToken } =
  await import("../../src/subscriptions/team-invite-token");

async function render(token: string) {
  const errors: unknown[] = [];
  const stream = await renderToReadableStream(
    TeamInvitePage({ params: Promise.resolve({ token }), searchParams: Promise.resolve({}) }),
    { onError: (error) => void errors.push(error) },
  );
  await stream.allReady;
  return { errors, html: await new Response(stream).text() };
}

const RAILS_TOKEN = "3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

it("recognises only the Rails team_invite_id shape", () => {
  expect(isRailsTeamInviteToken(RAILS_TOKEN)).toBe(true);
  expect(isRailsTeamInviteToken(RAILS_TOKEN.toUpperCase())).toBe(true);
  for (const token of [
    "",
    "abc123",
    `${RAILS_TOKEN}x`,
    ` ${RAILS_TOKEN}`,
    RAILS_TOKEN.replaceAll("-", ""),
    `${RAILS_TOKEN}.sig`,
    createTeamInviteToken("sub_local_1", null),
    createTeamInviteToken("3f2b8c1e-9a4d-4e7b-8c2a-1d5e6f7a8b9c", null, "a@example.com"),
  ])
    expect(isRailsTeamInviteToken(token), token).toBe(false);
});

it("a Rails invite link gets a how-to-join page with Support, not a 404", async () => {
  const { errors, html } = await render(RAILS_TOKEN);
  expect(errors).toEqual([]);
  expect(html).toContain("old team system and no longer works");
  expect(html).toContain("Email us from the address you want to use");
  // An old team's admin can't add anybody on this site.
  expect(html).not.toContain("Ask your team admin");
  expect(html).toContain('href="mailto:support@egghead.io?subject=Team%20invite"');
  expect(html).not.toContain("Accept team invitation");
  expect(html).not.toContain("no longer available");
});

it("answers a Rails link without reading the session or any team row", async () => {
  await render(RAILS_TOKEN);
  expect(getCurrentUser).not.toHaveBeenCalled();
  expect(getTeamInviteDetails).not.toHaveBeenCalled();
  expect(getTeamMembershipForUser).not.toHaveBeenCalled();
});

it("an unrecognised non-UUID token still 404s", async () => {
  const { errors, html } = await render("not-a-real-token");
  expect(String(errors[0])).toContain("NOT_FOUND");
  expect(html).not.toContain("old team system");
});

it("a CourseBuilder token still reaches the CourseBuilder invite flow", async () => {
  await render(createTeamInviteToken("sub_local_1", null));
  expect(getTeamInviteDetails).toHaveBeenCalledWith("sub_local_1");
});
