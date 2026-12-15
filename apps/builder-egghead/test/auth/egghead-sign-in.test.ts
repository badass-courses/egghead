import { Auth } from "@auth/core";
import type { AdapterAccount, AdapterUser } from "@auth/core/adapters";
import type { NextAuthConfig } from "next-auth";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryAuthStore } from "../../../web/test/auth/auth-store";
import { createEggheadSignIn } from "@/server/egghead-sign-in";
import egghead from "@/server/egghead-auth-provider";

const BASE = "https://builder-auth.example.test";
const EMAIL = "member@example.test";
const RAILS_ID = "42000001";
type LegacyRow = Pick<AdapterUser, "id" | "email"> & { legacyRailsUserId: string | null };
let store = createMemoryAuthStore();
let railsEmail = EMAIL;
let railsProfileId: string | number = Number(RAILS_ID);
// Rails rolify role names on /api/v1/users/current; undefined omits the field.
let railsRoles: unknown = ["instructor"];
let legacy: LegacyRow | null = null;
const createUserEvent = vi.fn();
const findLegacyUser = vi.fn<(railsId: string) => Promise<LegacyRow | null>>(async () => legacy);
const transport = vi.fn<typeof fetch>(async (input) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === "https://app.egghead.io/oauth/token")
    return Response.json({ access_token: "synthetic-rails-access", token_type: "bearer" });
  if (url === "https://app.egghead.io/api/v1/users/current")
    return Response.json({
      id: railsProfileId,
      email: railsEmail,
      name: "Synthetic Instructor",
      ...(railsRoles === undefined ? {} : { roles: railsRoles }),
    });
  throw new Error("Unexpected synthetic OAuth transport");
});

beforeEach(() => {
  vi.clearAllMocks();
  store = createMemoryAuthStore();
  railsEmail = EMAIL;
  railsProfileId = Number(RAILS_ID);
  railsRoles = ["instructor"];
  legacy = null;
  findLegacyUser.mockImplementation(async () => legacy);
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function uninitializedBarrier(): never {
  throw new Error("Uninitialized synthetic barrier");
}

function callback() {
  return createEggheadSignIn({ adapter: store.adapter, findLegacyUser });
}
function account(): AdapterAccount {
  return {
    userId: "provider-user",
    provider: "egghead",
    providerAccountId: RAILS_ID,
    type: "oauth",
  };
}
async function seedLegacy(id: string | null = RAILS_ID, email = EMAIL) {
  const userId = await store.seedUser(email);
  legacy = { id: userId, email, legacyRailsUserId: id };
  return userId;
}
function attempt(
  input: {
    profileEmail?: string | null;
    userEmail?: string | null;
    profileId?: string;
    providerId?: string;
    provider?: string;
    roles?: unknown;
  } = {},
) {
  return callback()({
    user: { id: "provider-user", email: input.userEmail === undefined ? EMAIL : input.userEmail },
    account: {
      ...account(),
      providerAccountId: input.providerId ?? RAILS_ID,
      provider: input.provider ?? "egghead",
    },
    profile: {
      id: input.profileId ?? RAILS_ID,
      email: input.profileEmail === undefined ? EMAIL : input.profileEmail,
      ...("roles" in input ? { roles: input.roles } : { roles: ["instructor"] }),
    },
  });
}

it("production auth wiring uses the Rails-id callback and disables dangerous email linking", async () => {
  const source = await readFile(new URL("../../src/server/auth.ts", import.meta.url), "utf8");
  expect(source).toContain("signIn: authorizeEgghead");
  expect(source).toContain("allowDangerousEmailAccountLinking: false");
  expect(source).toContain("eq(users.legacyRailsUserId, railsId)");
  const providers = source.split("providers: [")[1]?.split("],")[0] ?? "";
  expect(providers.match(/egghead\(/g)).toHaveLength(1);
  expect(providers).not.toMatch(/\b(?:emailProvider|email|postmark|resend|nodemailer)\s*\(/i);
  expect(source).not.toContain("import { emailProvider }");
});

describe("production builder signIn callback", () => {
  it("links an existing row only when Rails id and exact Ruby-normalized email both prove it", async () => {
    const id = await seedLegacy();
    expect(await attempt()).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
    expect(findLegacyUser).toHaveBeenCalledWith(RAILS_ID);
  });
  it("retains existing provider-id authority when Rails changes to a different safe ASCII email", async () => {
    const id = await seedLegacy();
    await store.seedAccount(id, "egghead", RAILS_ID);
    expect(await attempt({ profileEmail: "changed@example.test", userEmail: EMAIL })).toBe(true);
    expect(await store.userEmail(id)).toBe(EMAIL);
    expect(findLegacyUser).not.toHaveBeenCalled();
    expect(await store.accountCount()).toBe(1);
  });
  it.each([null, "99"])(
    "refuses an email match without a matching stored Rails id: %s",
    async (storedId) => {
      await seedLegacy(storedId);
      // The real id lookup returns null for a different or missing id.
      findLegacyUser.mockResolvedValue(null);
      expect(await attempt()).toBe(false);
      expect(await store.accountCount()).toBe(0);
    },
  );
  it("refuses a Rails-id match whose email changed, rather than authorizing a duplicate user", async () => {
    await seedLegacy();
    expect(
      await attempt({ profileEmail: "changed@example.test", userEmail: "changed@example.test" }),
    ).toBe(false);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
  });
  it("refuses a Rails id and email which resolve to different CB users", async () => {
    await seedLegacy(RAILS_ID, "other@example.test");
    await store.seedUser(EMAIL);
    expect(await attempt()).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });
  it("checks the stored legacy id and both returned row emails, not just the lookup request", async () => {
    const id = await seedLegacy();
    legacy = { id, email: "other@example.test", legacyRailsUserId: RAILS_ID };
    expect(await attempt()).toBe(false);
    legacy = { id, email: EMAIL, legacyRailsUserId: "99" };
    expect(await attempt()).toBe(false);
    legacy = { id, email: EMAIL, legacyRailsUserId: RAILS_ID };
    store.adapter.getUserByEmail = async () => ({
      id,
      email: "wrong@example.test",
      emailVerified: null,
    });
    expect(await attempt()).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });
  it("allows genuinely new instructors only when neither lookup matches", async () => {
    expect(await attempt()).toBe(true);
    expect(await store.accountCount()).toBe(0);
    expect(await store.userCount()).toBe(0);
  });
  it("uses Ruby-compatible case and ASCII-space normalization for a first link", async () => {
    const id = await seedLegacy();
    expect(
      await attempt({ profileEmail: " Member@Example.Test ", userEmail: "MEMBER@example.test" }),
    ).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
  });
  it.each([
    ["mémbér@example.test", EMAIL],
    [EMAIL, "mémbér@example.test"],
    ["member@éxample.test", EMAIL],
    [EMAIL, "member@xn--xample-9ua.test"],
    [null, null],
    [null, EMAIL],
    [EMAIL, null],
    ["other@example.test", EMAIL],
    ["member@example.test\n", EMAIL],
  ])(
    "retains PR97 checks on BOTH emails and refuses incomplete/unproved identities: %s / %s",
    async (profileEmail, userEmail) => {
      await seedLegacy();
      expect(await attempt({ profileEmail, userEmail })).toBe(false);
      expect(await store.accountCount()).toBe(0);
    },
  );
  it.each([
    { profileId: "99" },
    { providerId: "042000001" },
    { providerId: "not-an-id" },
    { provider: "github" },
  ])("refuses mismatched, noncanonical or unproved provider ids: %j", async (input) => {
    expect(await attempt(input)).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });
  it("a collation-only returned email twin never supplies first-link authority", async () => {
    const id = await seedLegacy();
    store.adapter.getUserByEmail = async () => ({
      id,
      email: "mémbér@example.test",
      emailVerified: null,
    });
    expect(await attempt()).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });
  it("concurrent first links cannot create a second Account", async () => {
    const id = await seedLegacy();
    let arrive: () => void = uninitializedBarrier;
    const ready = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    let calls = 0;
    store.adapter.getUserByAccount = async () => {
      calls++;
      if (calls === 2) arrive();
      await ready;
      return null;
    };
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await store.accountCount()).toBe(1);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
  });
  it("fails closed on a failed legacy lookup, without linking", async () => {
    await seedLegacy();
    findLegacyUser.mockRejectedValue(new Error("Synthetic unavailable identity lookup"));
    await expect(attempt()).rejects.toThrow("Synthetic unavailable identity lookup");
    expect(await store.accountCount()).toBe(0);
  });
});

// The real OAuth protocol invokes the shipped signIn callback and provider.
// Only database state and the Rails HTTP transport are synthetic; no live DB,
// provider, role mutation or Inngest event is touched by this harness.
async function prepareOauth() {
  const config: NextAuthConfig = {
    adapter: store.adapter,
    callbacks: { signIn: callback() },
    // Production's createUser event sends Inngest `user/created` (role, Newsletter
    // preference, signup email); this spy stands in for it.
    events: { createUser: createUserEvent },
    providers: [
      {
        ...egghead({
          clientId: "synthetic-client",
          clientSecret: "synthetic-secret",
          allowDangerousEmailAccountLinking: false,
        }),
        // Explicit state protection in this isolated harness, in addition to
        // the shipped provider's default PKCE. Each browser owns both cookies.
        checks: ["pkce", "state"],
      },
    ],
    secret: "synthetic-builder-secret",
    trustHost: true,
    basePath: "/api/auth",
    pages: { error: "/login", signIn: "/login", verifyRequest: "/check-your-email" },
    logger: { error: () => undefined },
  };
  const cookies = new Map<string, string>();
  async function request(path: string, body?: URLSearchParams) {
    const headers = new Headers({
      cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; "),
    });
    if (body) headers.set("content-type", "application/x-www-form-urlencoded");
    const response = await Auth(
      new Request(`${BASE}/api/auth${path}`, {
        method: body ? "POST" : "GET",
        headers,
        ...(body ? { body } : {}),
      }),
      config,
    );
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  const csrfResponse: unknown = await (await request("/csrf")).json();
  if (
    !csrfResponse ||
    typeof csrfResponse !== "object" ||
    !("csrfToken" in csrfResponse) ||
    typeof csrfResponse.csrfToken !== "string"
  )
    throw new Error("Missing synthetic CSRF token");
  const begin = await request(
    "/signin/egghead",
    new URLSearchParams({ csrfToken: csrfResponse.csrfToken, callbackUrl: BASE }),
  );
  const authorization = new URL(begin.headers.get("location") ?? "");
  expect(authorization.origin).toBe("https://app.egghead.io");
  const state = authorization.searchParams.get("state");
  const codeChallenge = authorization.searchParams.get("code_challenge");
  if (!state || !codeChallenge) throw new Error("Missing synthetic OAuth state or PKCE challenge");
  const parameters = new URLSearchParams({ code: `synthetic-rails-code-${state}`, state });
  expect([...cookies.keys()].some((key) => key.endsWith("pkce.code_verifier"))).toBe(true);
  return {
    state,
    codeChallenge,
    csrfToken: csrfResponse.csrfToken,
    finish: async () => {
      const response = await request(`/callback/egghead?${parameters}`);
      const signedIn = response.headers
        .getSetCookie()
        .some((cookie) => cookie.includes("session-token=") && !cookie.includes("session-token=;"));
      const session: unknown = await (await request("/session")).json();
      return { response, signedIn, session };
    },
  };
}

async function oauth() {
  return (await (await prepareOauth()).finish()).signedIn;
}

describe("real Auth.js OAuth callback and account registration", () => {
  it("concurrent complete OAuth callbacks yield one session and one AccessDenied without duplicate identities", async () => {
    const id = await seedLegacy();
    const first = await prepareOauth();
    const second = await prepareOauth();
    expect(first.state).not.toBe(second.state);
    expect(first.csrfToken).not.toBe(second.csrfToken);
    expect(first.codeChallenge).not.toBe(second.codeChallenge);
    let arrive: () => void = uninitializedBarrier;
    const ready = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    let arrivals = 0;
    // Both callbacks have already observed no provider-id Account before this
    // lookup; neither may insert until the other has reached this point.
    findLegacyUser.mockImplementation(async () => {
      arrivals++;
      if (arrivals === 2) arrive();
      await ready;
      return legacy;
    });
    const results = await Promise.all([first.finish(), second.finish()]);
    expect(arrivals).toBe(2);
    const winners = results.filter((result) => result.signedIn);
    const losers = results.filter((result) => !result.signedIn);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    const winner = winners[0];
    const loser = losers[0];
    if (!winner || !loser) throw new Error("Expected one winner and one loser");
    expect(winner.response.status).toBe(302);
    expect(winner.session).toMatchObject({ user: { email: EMAIL } });
    expect(loser.response.status).toBe(302);
    const error = new URL(loser.response.headers.get("location") ?? "");
    expect(error.pathname).toBe("/login");
    expect(error.searchParams.get("error")).toBe("AccessDenied");
    expect(loser.session).toBe(null);
    expect(loser.response.headers.getSetCookie().join("; ")).not.toContain("session-token=");
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.accountCount()).toBe(1);
    expect(await store.userCount()).toBe(1);
  });
  it("first-links the proved migrated user with dangerous email linking OFF", async () => {
    const id = await seedLegacy();
    expect(await oauth()).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
  });
  it("keeps an existing provider-id account signing in after a safe Rails email change", async () => {
    const id = await seedLegacy();
    await store.seedAccount(id, "egghead", RAILS_ID);
    railsEmail = "changed@example.test";
    expect(await oauth()).toBe(true);
    expect(await store.userCount()).toBe(1);
    expect(await store.userEmail(id)).toBe(EMAIL);
    expect(findLegacyUser).not.toHaveBeenCalled();
  });
  it("does not create a duplicate when a stored Rails-id user has a different email", async () => {
    await seedLegacy();
    railsEmail = "changed@example.test";
    expect(await oauth()).toBe(false);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
  });
  it("does not email-link an existing user with a null Rails id", async () => {
    await seedLegacy(null);
    findLegacyUser.mockResolvedValue(null);
    expect(await oauth()).toBe(false);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
  });
  it("refuses an unsafe numeric Rails id from real provider JSON before new-user registration", async () => {
    railsProfileId = Number.MAX_SAFE_INTEGER + 1;
    expect(await oauth()).toBe(false);
    expect(await store.userCount()).toBe(0);
    expect(await store.accountCount()).toBe(0);
  });
  it("creates a genuinely new instructor and normal provider Account when neither lookup matches", async () => {
    expect(await oauth()).toBe(true);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(1);
  });
  it.each(["mémbér@example.test", "member@xn--xample-9ua.test"])(
    "blocks unsafe Rails email before either registration or linking: %s",
    async (email) => {
      await seedLegacy();
      railsEmail = email;
      expect(await oauth()).toBe(false);
      expect(await store.userCount()).toBe(1);
      expect(await store.accountCount()).toBe(0);
    },
  );
});

/**
 * Builder protection inventory F2: once Vercel SSO is off, any egghead.io
 * account can reach sign-in. Only Rails instructors and admins may register a
 * builder user; everyone else gets AccessDenied before any write or event.
 */
describe("only Rails instructors and admins may register a builder user", () => {
  it.each([
    ["a learner", ["user"]],
    ["a pro member", ["pro", "account_owner"]],
    ["no roles", []],
    ["roles missing", undefined],
    ["roles null", null],
    ["roles as a string", "instructor"],
    ["non-string roles", [8, { name: "instructor" }]],
    ["a near-miss name", ["Instructor", "admins", " instructor"]],
  ])("refuses a first sign-in from %s, with no adapter writes", async (_label, roles) => {
    const createUser = vi.spyOn(store.adapter, "createUser");
    const linkAccount = vi.spyOn(store.adapter, "linkAccount");
    expect(await attempt({ roles })).toBe(false);
    expect(createUser).not.toHaveBeenCalled();
    expect(linkAccount).not.toHaveBeenCalled();
    expect(await store.userCount()).toBe(0);
    expect(await store.accountCount()).toBe(0);
  });

  it.each([[["instructor"]], [["admin"]], [["pro", "instructor"]], [["admin", "user"]]])(
    "lets a new %j register",
    async (roles) => {
      expect(await attempt({ roles })).toBe(true);
    },
  );

  it("leaves an existing provider-id account signing in whatever its roles", async () => {
    const id = await seedLegacy();
    await store.seedAccount(id, "egghead", RAILS_ID);
    expect(await attempt({ roles: [] })).toBe(true);
    expect(await attempt({ roles: undefined })).toBe(true);
  });

  it("leaves the proved Rails-id first link for a migrated user unchanged whatever its roles", async () => {
    const id = await seedLegacy();
    expect(await attempt({ roles: ["user"] })).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
  });

  // F2 doesn't touch this branch: a builder row with no legacyRailsUserId
  // (invite rows created before the invite flow stamped the Rails id) is
  // refused by the Rails-id bridge, before and after F2. Stamped rows sign in;
  // see "invited instructors once the invite flow stamps their Rails id".
  it("still refuses an invite-created row with no Rails id, exactly as before F2", async () => {
    await store.seedUser(EMAIL);
    findLegacyUser.mockResolvedValue(null);
    expect(await attempt({ roles: ["instructor"] })).toBe(false);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
  });
});

describe("real Auth.js OAuth: who may register", () => {
  it.each([
    ["a learner", ["user"]],
    ["no roles field", undefined],
    ["a malformed roles field", "instructor"],
  ])("gives %s AccessDenied, with no user, account or user-created event", async (_label, roles) => {
    railsRoles = roles;
    const flow = await prepareOauth();
    const { response, signedIn, session } = await flow.finish();
    expect(signedIn).toBe(false);
    expect(session).toBe(null);
    expect(new URL(response.headers.get("location") ?? "").searchParams.get("error")).toBe("AccessDenied");
    expect(await store.userCount()).toBe(0);
    expect(await store.accountCount()).toBe(0);
    expect(createUserEvent).not.toHaveBeenCalled();
  });

  it.each([[["instructor"]], [["admin"]]])("registers a new %j and fires user-created once", async (roles) => {
    railsRoles = roles;
    expect(await oauth()).toBe(true);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(1);
    expect(createUserEvent).toHaveBeenCalledTimes(1);
  });

  it("still signs in an existing builder user who is only a learner on Rails", async () => {
    const id = await seedLegacy();
    await store.seedAccount(id, "egghead", RAILS_ID);
    railsRoles = ["user"];
    expect(await oauth()).toBe(true);
    expect(createUserEvent).not.toHaveBeenCalled();
  });
});


/**
 * instructor-invite-completed creates the builder row, then stamps
 * fields.legacyRailsUserId with the Rails id of the egghead user it resolved
 * for the accepted email (test/content/invite-rails-identity.test.ts). The
 * callback then proves that row exactly as it proves a migrated user.
 */
describe("invited instructors once the invite flow stamps their Rails id", () => {
  const invitee = async (railsId: string | null) => {
    const id = await store.seedUser(EMAIL);
    legacy = railsId === null ? null : { id, email: EMAIL, legacyRailsUserId: railsId };
    findLegacyUser.mockImplementation(async (requested) =>
      legacy && legacy.legacyRailsUserId === requested ? legacy : null,
    );
    return id;
  };

  it("refuses an invitee row the flow never stamped (the bug this fixes)", async () => {
    await invitee(null);
    expect(await attempt()).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });

  it("signs in a stamped invitee and links the egghead account to that same row", async () => {
    const id = await invitee(RAILS_ID);
    expect(await attempt()).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
  });

  it("refuses a stamped Rails id presented with a different email", async () => {
    await invitee(RAILS_ID);
    expect(
      await attempt({ profileEmail: "someone.else@example.test", userEmail: "someone.else@example.test" }),
    ).toBe(false);
    expect(await store.accountCount()).toBe(0);
    expect(await store.userCount()).toBe(1);
  });

  it("refuses the invitee's email presented with a different Rails id", async () => {
    await invitee(RAILS_ID);
    expect(await attempt({ profileId: "42000002", providerId: "42000002" })).toBe(false);
    expect(await store.accountCount()).toBe(0);
  });

  it("signs a stamped invitee in through the real Auth.js OAuth callback", async () => {
    const id = await invitee(RAILS_ID);
    expect(await oauth()).toBe(true);
    expect(await store.accountOwner("egghead", RAILS_ID)).toBe(id);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(1);
  });

  it("refuses a stamped invitee through real OAuth when Rails now reports another email", async () => {
    await invitee(RAILS_ID);
    railsEmail = "someone.else@example.test";
    expect(await oauth()).toBe(false);
    expect(await store.userCount()).toBe(1);
    expect(await store.accountCount()).toBe(0);
  });
});
