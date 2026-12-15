import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { authenticateDevice, type DeviceIdentityRow } from "../../src/server/device-identity";
import { getAbility } from "../../src/ability";
import { contentActor } from "../../src/lib/content/actor";

const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("@/db", () => ({ db: { query: { deviceAccessToken: { findFirst: lookup } } } }));
import { getUserAbilityForRequest } from "../../src/server/ability-for-request";

const now = Date.now();
const role = {
  id: "role",
  name: "contributor",
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
};
const valid: DeviceIdentityRow = {
  revokedAt: null,
  expiresAt: new Date(now + 60000),
  verifiedBy: {
    id: "author",
    name: "Synthetic Author",
    roles: [{ active: true, deletedAt: null, role }],
  },
};
afterEach(() => vi.clearAllMocks());
describe("shared device identity", () => {
  it.each([null, "", "Basic secret", "Bearer", "Bearer secret extra"])(
    "refuses malformed bearer %s without a lookup",
    async (bearer) => {
      const find = vi.fn(async () => valid);
      expect(await authenticateDevice(bearer, find, now)).toBeNull();
      expect(find).not.toHaveBeenCalled();
    },
  );
  it.each([
    ["unknown", undefined],
    ["revoked", { ...valid, revokedAt: new Date(now) }],
    ["expires now", { ...valid, expiresAt: new Date(now) }],
    ["expired", { ...valid, expiresAt: new Date(now - 1) }],
    ["unverified", { ...valid, verifiedBy: null }],
  ] as const)("refuses %s tokens", async (_label, row) => {
    expect(await authenticateDevice("Bearer synthetic-token", async () => row, now)).toBeNull();
  });
  it.each([
    { roles: [] },
    { roles: [{ active: false, deletedAt: null, role }] },
    { roles: [{ active: true, deletedAt: new Date(), role }] },
    { roles: [{ active: true, deletedAt: null, role: { ...role, active: false } }] },
    { roles: [{ active: true, deletedAt: null, role: { ...role, deletedAt: new Date() } }] },
  ])("requires live role assignments from the database: %j", async ({ roles }) => {
    expect(
      await authenticateDevice(
        "Bearer synthetic-token",
        async () => ({
          ...valid,
          verifiedBy: { id: "author", role: "admin", roles },
        }),
        now,
      ),
    ).toBeNull();
  });
  it("derives permissions and a non-secret token identity, validates agent label", async () => {
    const identity = await authenticateDevice("Bearer synthetic-token", async () => valid, now);
    expect(identity?.tokenId).toMatch(/^[a-f0-9]{64}$/);
    expect(identity?.tokenId).not.toContain("synthetic-token");
    expect(contentActor(identity, null)).toBeNull();
    expect(contentActor(identity, "bad\nlabel")).toBeNull();
    const actor = contentActor(identity, "test-agent");
    expect(actor).toMatchObject({
      userId: "author",
      actorLabel: "test-agent",
      canCreate: true,
      canManageAll: false,
    });
    const post = {
      id: "post",
      type: "post" as const,
      createdById: "author",
      fields: { title: "Draft", slug: "draft", state: "draft", postType: "lesson" },
    };
    expect(actor?.canManage(post)).toBe(true);
    expect(actor?.canManage({ ...post, createdById: "other" })).toBe(false);
    expect(actor?.canRead(post)).toBe(true);
  });
  // Device tokens are for builder editors only, the proxy's rule
  // (`isEditorRole`: admin or contributor). A live token whose user has any
  // other active role is refused at authentication, before any route's ability.
  it.each(["user", "learner", "owner", "reviewer"])(
    "refuses a live, unexpired token whose user is only %s",
    async (name) => {
      const identity = await authenticateDevice(
        "Bearer synthetic-token",
        async () => ({
          ...valid,
          verifiedBy: {
            id: "learner",
            roles: [{ active: true, deletedAt: null, role: { ...role, name } }],
          },
        }),
        now,
      );
      expect(identity).toBeNull();
    },
  );

  it.each(["contributor", "admin"])("accepts a live token whose user is %s", async (name) => {
    const identity = await authenticateDevice(
      "Bearer synthetic-token",
      async () => ({
        ...valid,
        verifiedBy: { id: "author", roles: [{ active: true, deletedAt: null, role: { ...role, name } }] },
      }),
      now,
    );
    expect(identity?.user.id).toBe("author");
  });

  it("refuses a token with no expiry (minted before expiries existed)", async () => {
    expect(
      await authenticateDevice("Bearer synthetic-token", async () => ({ ...valid, expiresAt: null }), now),
    ).toBeNull();
  });

  // The everyone-read rule (status in review/published) is gone. It matched no
  // row: ContentResource has no `status`, state lives in `fields.state`. Even
  // with an ability minted directly for a non-editor, nothing is readable.
  it("gives a non-editor no read of any post, in review or published, and no list", () => {
    const user = { id: "learner", roles: [{ ...role, name: "user" }] };
    const learner = getAbility({ user });
    const actor = contentActor({ user, ability: learner, tokenId: "t" }, "test-agent");
    // Carries a top-level `status` too, so the deleted rule would have matched.
    const postIn = (state: string) => {
      const post = {
        id: `post-${state}`,
        type: "post" as const,
        createdById: "someone-else",
        createdAt: new Date(now - 60000),
        status: state,
        fields: { title: state, slug: state, state, postType: "lesson" },
      };
      return post;
    };
    expect(actor?.canList).toBe(false);
    expect(actor?.canRead(postIn("review"))).toBe(false);
    expect(actor?.canRead(postIn("published"))).toBe(false);
    expect(learner.can("read", "Content")).toBe(false);
  });

  it("leaves editors reading through manage", () => {
    const author = { id: "author", roles: [role] };
    const boss = { id: "boss", roles: [{ ...role, name: "admin" }] };
    const contributor = contentActor({ user: author, ability: getAbility({ user: author }), tokenId: "t" }, "a");
    const admin = contentActor({ user: boss, ability: getAbility({ user: boss }), tokenId: "t" }, "a");
    const own = {
      id: "p",
      type: "post" as const,
      createdById: "author",
      fields: { title: "Draft", slug: "draft", state: "draft", postType: "lesson" },
    };
    const other = { ...own, createdById: "someone-else" };
    expect(contributor?.canList).toBe(true);
    expect(contributor?.canRead(own)).toBe(true);
    expect(contributor?.canRead(other)).toBe(false);
    expect(admin?.canList).toBe(true);
    expect(admin?.canRead(other)).toBe(true);
  });
  it.each([
    ["revoked", { ...valid, revokedAt: new Date() }],
    ["expired", { ...valid, expiresAt: new Date(now - 1) }],
  ] as const)(
    "getUserAbilityForRequest refuses %s tokens (sec-20261121-010)",
    async (_label, row) => {
      lookup.mockResolvedValue(row);
      const result = await getUserAbilityForRequest(
        new NextRequest("http://localhost/api/posts", {
          headers: { Authorization: "Bearer synthetic-token" },
        }),
      );
      expect(result.user).toBeNull();
      expect(result.ability.can("create", "Content")).toBe(false);
    },
  );
  it("getUserAbilityForRequest accepts a valid editor device token", async () => {
    lookup.mockResolvedValue(valid);
    expect(
      (
        await getUserAbilityForRequest(
          new NextRequest("http://localhost/api/posts", {
            headers: { Authorization: "Bearer synthetic-token" },
          }),
        )
      ).user?.id,
    ).toBe("author");
  });
});
