import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Approving a device code mints a bearer token for the approving account, so
 * only builder editors (admin or contributor, the proxy's rule) may approve.
 * The proxy already denies /api/trpc to non-editors; this is the mutation's own
 * check, behind it. Runs the real tRPC router and the real /activate page.
 */

const m = vi.hoisted(() => ({
  session: null as unknown,
  findFirst: vi.fn(),
  update: vi.fn(),
  redirect: vi.fn((to: string) => {
    throw new Error(`redirect:${to}`);
  }),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: m.redirect }));
vi.mock("@/server/auth", () => ({
  getServerAuthSession: async () => ({ session: m.session, ability: { can: () => false } }),
}));
vi.mock("@/db", () => ({
  db: {
    query: { deviceVerifications: { findFirst: m.findFirst } },
    update: () => ({ set: (values: unknown) => ({ where: async () => m.update(values) }) }),
  },
}));
vi.mock("@/components/app/layout", () => ({ Layout: () => null }));
vi.mock("../../src/app/(user)/activate/_components/verifiy", () => ({ default: () => null }));

import { deviceVerificationRouter } from "../../src/trpc/api/routers/device-verification";
import { createCallerFactory, createTRPCContext } from "../../src/trpc/api/trpc";
import Activate from "../../src/app/(user)/activate/page";

const roleNamed = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const signedIn = (...roles: string[]) => ({ user: { id: "u1", roles: roles.map(roleNamed) }, expires: "" });

const verify = async () => {
  const caller = createCallerFactory(deviceVerificationRouter)(
    await createTRPCContext({ headers: new Headers() }),
  );
  return caller.verify({ userCode: "happy-cat-42" });
};

beforeEach(() => {
  vi.clearAllMocks();
  m.findFirst.mockResolvedValue({
    userCode: "happy-cat-42",
    deviceCode: "device-1",
    verifiedAt: null,
    expires: new Date(Date.now() + 60_000),
  });
  m.update.mockResolvedValue({ rowsAffected: 1 });
});

describe("device approval is editor-only", () => {
  it.each([
    ["user", ["user"]],
    ["owner", ["owner"]],
    ["reviewer", ["reviewer"]],
    ["no role", []],
  ])(
    "refuses a signed-in non-editor with %s: no lookup, no approval",
    async (_label, roles: string[]) => {
      m.session = signedIn(...roles);
      expect(await verify()).toEqual({ status: "editors-only" });
      expect(m.findFirst).not.toHaveBeenCalled();
      expect(m.update).not.toHaveBeenCalled();
    },
  );

  it.each(["contributor", "admin"])("lets a %s approve the code", async (role) => {
    m.session = signedIn(role);
    expect(await verify()).toEqual({ status: "device-verified" });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ verifiedByUserId: "u1" }));
  });

  // The real session helper answers an object without a user, never null.
  it.each([null, { user: null }, { user: undefined }])(
    "asks a signed-out caller to log in, and reads nothing: %o",
    async (session) => {
      m.session = session;
      expect(await verify()).toEqual({ status: "login-required" });
      expect(m.findFirst).not.toHaveBeenCalled();
      expect(m.update).not.toHaveBeenCalled();
    },
  );
});

describe("/activate page", () => {
  const open = () => Activate({ searchParams: Promise.resolve({ user_code: "happy-cat-42" }) });

  it("sends a signed-in non-editor to the failure page instead of the approve button", async () => {
    m.session = signedIn("user");
    await expect(open()).rejects.toThrow("redirect:/activate/failure?message=Only builder editors can activate a device.");
  });

  it("renders the approve step for an editor", async () => {
    m.session = signedIn("contributor");
    await expect(open()).resolves.toBeTruthy();
    expect(m.redirect).not.toHaveBeenCalled();
  });

  it("sends a signed-out visitor to login", async () => {
    m.session = null;
    await expect(open()).rejects.toThrow("redirect:/login");
  });
});
