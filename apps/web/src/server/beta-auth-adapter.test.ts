import type { Adapter, AdapterUser } from "@auth/core/adapters";
import { expect, it, vi } from "vitest";
import { watchSessionRead } from "../coursebuilder/session-read";
import { createBetaAuthAdapter } from "./beta-auth-adapter";
import { betaAuthAccountRow } from "./beta-auth-account-row";

function fixture(input: { erased?: boolean; missingKey?: boolean; lookupError?: boolean } = {}) {
  const user: AdapterUser = {
    id: "synthetic-user",
    email: "member@example.test",
    name: "Member",
    image: null,
    emailVerified: null,
  };
  const session = {
    sessionToken: "synthetic-session",
    userId: user.id,
    expires: new Date("2030-01-01"),
  };
  const token = { identifier: user.email, token: "synthetic-token", expires: session.expires };
  const storage = {
    createUser: vi.fn<NonNullable<Adapter["createUser"]>>(async (data) => ({
      ...data,
      id: user.id,
    })),
    getUser: vi.fn<NonNullable<Adapter["getUser"]>>(async () => user),
    getUserByEmail: vi.fn<NonNullable<Adapter["getUserByEmail"]>>(async () => user),
    getUserByAccount: vi.fn<NonNullable<Adapter["getUserByAccount"]>>(async () => user),
    updateUser: vi.fn<NonNullable<Adapter["updateUser"]>>(async (data) => ({ ...user, ...data })),
    createSession: vi.fn<NonNullable<Adapter["createSession"]>>(async () => session),
    getSessionAndUser: vi.fn<NonNullable<Adapter["getSessionAndUser"]>>(async () => ({
      user,
      session,
    })),
    updateSession: vi.fn<NonNullable<Adapter["updateSession"]>>(async () => session),
    deleteSession: vi.fn<NonNullable<Adapter["deleteSession"]>>(async () => undefined),
    createVerificationToken: vi.fn<NonNullable<Adapter["createVerificationToken"]>>(
      async () => token,
    ),
    useVerificationToken: vi.fn<NonNullable<Adapter["useVerificationToken"]>>(async () => token),
    linkAccount: vi.fn<NonNullable<Adapter["linkAccount"]>>(async () => undefined),
    deleteUser: vi.fn(),
    unlinkAccount: vi.fn(),
    updatePrivateProfile: vi.fn(),
  };
  const configured = vi.fn(() => {
    if (input.missingKey) throw new Error("Missing suppression key");
  });
  const adapter = createBetaAuthAdapter(() => storage, {
    assertConfigured: configured,
    isSuppressed: async () => {
      if (input.lookupError) throw new Error("Synthetic suppression lookup failure");
      return input.erased === true;
    },
  });
  return { adapter, storage, user, session, token };
}

it("supports existing-user sessions and tokens, never new-user creation", async () => {
  const f = fixture();
  await expect(f.adapter.createUser?.(f.user)).rejects.toThrow("New beta accounts are closed");
  expect(f.storage.createUser).not.toHaveBeenCalled();
  await expect(f.adapter.createSession?.(f.session)).resolves.toEqual(f.session);
  await expect(f.adapter.createVerificationToken?.(f.token)).resolves.toEqual(f.token);
  await expect(
    f.adapter.useVerificationToken?.({ identifier: f.token.identifier, token: f.token.token }),
  ).resolves.toEqual(f.token);
  expect("deleteUser" in f.adapter).toBe(false);
  expect("unlinkAccount" in f.adapter).toBe(false);
  expect(Object.keys(f.adapter)).not.toContain("updatePrivateProfile");
});

it.each([false, true])(
  "pins account INSERT shape independently of optional provider tokens: %s",
  async (withTokens) => {
    const f = fixture();
    const saved = betaAuthAccountRow({
      userId: f.user.id,
      provider: "github",
      providerAccountId: "synthetic",
      type: "oauth",
      ...(withTokens ? { access_token: "synthetic-access", expires_at: 123 } : {}),
    });
    expect(saved).toEqual({
      userId: f.user.id,
      provider: "github",
      providerAccountId: "synthetic",
      type: "oauth",
      refresh_token: null,
      access_token: withTokens ? "synthetic-access" : null,
      oauth_token: null,
      oauth_token_secret: null,
      expires_at: withTokens ? 123 : null,
      token_type: null,
      scope: null,
      id_token: null,
      session_state: null,
      refresh_token_expires_in: null,
    });
  },
);

it("permits email verification without a name, image, role or profile update", async () => {
  const f = fixture();
  const verified = new Date("2026-01-01");
  await f.adapter.updateUser?.({ id: f.user.id, emailVerified: verified });
  expect(f.storage.updateUser).toHaveBeenCalledWith({ id: f.user.id, emailVerified: verified });
  await expect(f.adapter.updateUser?.({ id: f.user.id, name: "Changed" })).rejects.toThrow(
    "Beta auth cannot update profiles",
  );
  await expect(
    f.adapter.updateUser?.({ id: f.user.id, image: "https://example.test/changed.png" }),
  ).rejects.toThrow("Beta auth cannot update profiles");
  expect(f.storage.updateUser).toHaveBeenCalledOnce();
});

it("never issues or redeems a token for an erased email, irrespective of the registration flag", async () => {
  const f = fixture({ erased: true });
  await expect(f.adapter.createVerificationToken?.(f.token)).rejects.toThrow(
    "erasure_suppression: verification refused",
  );
  await expect(
    f.adapter.useVerificationToken?.({ identifier: f.token.identifier, token: f.token.token }),
  ).rejects.toThrow("erasure_suppression: verification refused");
  expect(f.storage.createVerificationToken).not.toHaveBeenCalled();
  expect(f.storage.useVerificationToken).not.toHaveBeenCalled();
});

it("refuses erased identities before user creation, account linking and session creation", async () => {
  const f = fixture({ erased: true });
  await expect(f.adapter.createUser?.(f.user)).rejects.toThrow("New beta accounts are closed");
  await expect(f.adapter.getUserByEmail?.(f.user.email)).rejects.toThrow(
    "erasure_suppression: identity operation refused",
  );
  await expect(
    f.adapter.linkAccount?.({
      userId: f.user.id,
      provider: "github",
      providerAccountId: "synthetic",
      type: "oauth",
    }),
  ).rejects.toThrow("erasure_suppression: identity operation refused");
  await expect(f.adapter.createSession?.(f.session)).rejects.toThrow(
    "erasure_suppression: identity operation refused",
  );
  await expect(
    f.adapter.updateUser?.({ id: f.user.id, emailVerified: new Date() }),
  ).rejects.toThrow("erasure_suppression: identity operation refused");
  expect(f.storage.createUser).not.toHaveBeenCalled();
  expect(f.storage.linkAccount).not.toHaveBeenCalled();
  expect(f.storage.createSession).not.toHaveBeenCalled();
  expect(f.storage.updateUser).not.toHaveBeenCalled();
});

it("checks the actual resolved email even when the lookup input was not erased", async () => {
  const f = fixture();
  const checked: string[] = [];
  const adapter = createBetaAuthAdapter(() => f.storage, {
    assertConfigured: () => undefined,
    isSuppressed: async (email) => {
      checked.push(email);
      return email === f.user.email;
    },
  });
  const source = "alias@example.test";
  await expect(adapter.getUserByEmail?.(source)).rejects.toThrow(
    "erasure_suppression: identity operation refused",
  );
  expect(checked).toEqual([source, f.user.email]);
});

it.each([{ erased: true }, { lookupError: true }, { missingKey: true }])(
  "retained erased or unproved sessions resolve null without revocation: %j",
  async (input) => {
    const f = fixture(input);
    await expect(f.adapter.getSessionAndUser?.(f.session.sessionToken)).resolves.toBeNull();
    expect(f.storage.deleteSession).not.toHaveBeenCalled();
    expect(f.storage.updateSession).not.toHaveBeenCalled();
    expect(f.storage.updateUser).not.toHaveBeenCalled();
  },
);

/** The lines a session read leaves, and what the caller that watches it is told. */
async function watched<T>(work: () => Promise<T>) {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { value, failed } = await watchSessionRead(work);
    return { value, failed, lines: error.mock.calls };
  } finally {
    error.mockRestore();
  }
}
const line = (kind: string) => [`[auth] A session could not be read kind=${kind}`];
type Fixture = ReturnType<typeof fixture>;

it.each<[string, () => Fixture]>([
  ["an erased person", () => fixture({ erased: true })],
  [
    "a session that isn't there",
    () => {
      const f = fixture();
      f.storage.getSessionAndUser.mockResolvedValue(null);
      return f;
    },
  ],
])("%s is nobody, and no failure", async (_who, arrange) => {
  const f = arrange();
  const read = () => Promise.resolve(f.adapter.getSessionAndUser?.(f.session.sessionToken));
  expect(await watched(read)).toEqual({ value: null, failed: false, lines: [] });
});

const unreadable: [string, string, () => Fixture][] = [
  // An erased person's session too: without its key the check would call everybody erased.
  ["the key is missing", "key", () => fixture({ missingKey: true, erased: true })],
  ["the check can't run", "database", () => fixture({ lookupError: true })],
  [
    "the database doesn't answer",
    "database",
    () => {
      const f = fixture();
      f.storage.getSessionAndUser.mockRejectedValue(new Error(`lost ${f.user.email}`));
      return f;
    },
  ],
  [
    "the storage can't read sessions",
    "other",
    () => {
      const f = fixture();
      Reflect.deleteProperty(f.storage, "getSessionAndUser");
      return f;
    },
  ],
];
it.each(unreadable)(
  "a read that failed is nobody too, says so once, and is noted: %s",
  async (_why, kind, arrange) => {
    const f = arrange();
    const read = () => Promise.resolve(f.adapter.getSessionAndUser?.(f.session.sessionToken));
    expect(await watched(read)).toEqual({ value: null, failed: true, lines: [line(kind)] });
  },
);
it.each(unreadable)("the same when extending a session: %s", async (_why, kind, arrange) => {
  const f = arrange();
  const extend = () => Promise.resolve(f.adapter.updateSession?.(f.session));
  expect(await watched(extend)).toEqual({ value: null, failed: true, lines: [line(kind)] });
  expect(f.storage.updateSession).not.toHaveBeenCalled();
});

it("keeps proved non-erased sessions readable without profile or revoke writes", async () => {
  const f = fixture();
  await expect(f.adapter.getSessionAndUser?.(f.session.sessionToken)).resolves.toEqual({
    user: f.user,
    session: f.session,
  });
  expect(f.storage.deleteSession).not.toHaveBeenCalled();
  expect(f.storage.updateUser).not.toHaveBeenCalled();
});

it("keeps an absent user lookup null so a stale identity is not treated as a session", async () => {
  const f = fixture();
  f.storage.getUser.mockResolvedValueOnce(null);
  await expect(f.adapter.getUser?.("missing-synthetic-user")).resolves.toBeNull();
  expect(f.storage.createUser).not.toHaveBeenCalled();
});

it("does not persist a verification token for an unknown identity", async () => {
  const f = fixture();
  f.storage.getUserByEmail.mockResolvedValue(null);
  await expect(f.adapter.createVerificationToken?.(f.token)).resolves.toEqual(f.token);
  expect(f.storage.createVerificationToken).not.toHaveBeenCalled();
  await expect(
    f.adapter.useVerificationToken?.({ identifier: f.token.identifier, token: f.token.token }),
  ).resolves.toBeNull();
  expect(f.storage.useVerificationToken).not.toHaveBeenCalled();
});

it("fails closed before all auth mutations if the suppression key is absent", async () => {
  const f = fixture({ missingKey: true });
  await expect(f.adapter.createUser?.(f.user)).rejects.toThrow("Missing suppression key");
  await expect(f.adapter.createSession?.(f.session)).rejects.toThrow("Missing suppression key");
  await expect(f.adapter.createVerificationToken?.(f.token)).rejects.toThrow(
    "Missing suppression key",
  );
  await expect(
    f.adapter.updateUser?.({ id: f.user.id, emailVerified: new Date() }),
  ).rejects.toThrow("Missing suppression key");
  expect(f.storage.createUser).not.toHaveBeenCalled();
  expect(f.storage.createSession).not.toHaveBeenCalled();
  expect(f.storage.createVerificationToken).not.toHaveBeenCalled();
  expect(f.storage.updateUser).not.toHaveBeenCalled();
});
