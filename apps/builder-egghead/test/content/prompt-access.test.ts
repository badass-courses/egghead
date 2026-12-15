import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  values: vi.fn(),
  update: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@/env.mjs", () => ({ env: { OPENAI_MODEL_ID: "test-model" } }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/db", () => ({
  db: {
    query: { contentResource: { findFirst: mocks.findFirst, findMany: mocks.findMany } },
    insert: () => ({ values: mocks.values }),
  },
  courseBuilderAdapter: { updateContentResourceFields: mocks.update },
}));
import { updatePrompt as updatePromptAction } from "../../src/lib/prompt-actions";
import { PromptSchema } from "../../src/lib/prompts";
import { createPrompt, getPrompt, getPrompts } from "../../src/lib/prompts-query";

const role = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const signIn = (id: string, roleName: string) => {
  const user = { id, roles: [role(roleName)] };
  mocks.session.mockResolvedValue({ session: { user }, ability: getAbility({ user }) });
};
const signOut = () => mocks.session.mockResolvedValue({ session: null, ability: getAbility() });

const promptRow = (id: string, createdById: string) => ({
  id,
  type: "prompt",
  createdById,
  organizationId: null,
  createdByOrganizationMembershipId: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: { title: `Prompt ${id}`, slug: `prompt-${id}~abc`, state: "draft", visibility: "unlisted" },
});
const mine = promptRow("p_mine", "contributor-a");
const theirs = promptRow("p_theirs", "contributor-b");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findMany.mockResolvedValue([mine, theirs]);
  mocks.update.mockImplementation(async (x: unknown) => x);
});

describe("getPrompt", () => {
  it("returns nothing to a signed-out caller or a learner without reading the row", async () => {
    mocks.findFirst.mockResolvedValue(mine);
    signOut();
    expect(await getPrompt("p_mine")).toBeNull();
    signIn("learner", "user");
    expect(await getPrompt("p_mine")).toBeNull();
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("gives a contributor any prompt, including another contributor's", async () => {
    signIn("contributor-a", "contributor");
    mocks.findFirst.mockResolvedValue(theirs);
    expect((await getPrompt("p_theirs"))?.id).toBe("p_theirs");
  });

  it("gives an admin anyone's prompt", async () => {
    signIn("admin-user", "admin");
    mocks.findFirst.mockResolvedValue(theirs);
    expect((await getPrompt("p_theirs"))?.id).toBe("p_theirs");
  });
});

describe("getPrompts", () => {
  it("returns an empty list to a signed-out caller or a learner without querying", async () => {
    signOut();
    expect(await getPrompts()).toEqual([]);
    signIn("learner", "user");
    expect(await getPrompts()).toEqual([]);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("lists every prompt for a contributor, including another contributor's", async () => {
    signIn("contributor-a", "contributor");
    expect((await getPrompts()).map((p) => p.id)).toEqual(["p_mine", "p_theirs"]);
  });

  it("lists every prompt for an admin", async () => {
    signIn("admin-user", "admin");
    expect((await getPrompts()).map((p) => p.id)).toEqual(["p_mine", "p_theirs"]);
  });
});

describe("createPrompt", () => {
  it("refuses a signed-out caller and a signed-in learner", async () => {
    signOut();
    await expect(createPrompt({ fields: { title: "New prompt" } })).rejects.toThrow("Unauthorized");
    signIn("learner", "user");
    await expect(createPrompt({ fields: { title: "New prompt" } })).rejects.toThrow("Unauthorized");
    expect(mocks.values).not.toHaveBeenCalled();
  });

  it("creates the prompt as the signed-in contributor", async () => {
    signIn("contributor-a", "contributor");
    mocks.findFirst.mockResolvedValue(mine);
    await createPrompt({ fields: { title: "New prompt" } });
    expect(mocks.values).toHaveBeenCalledWith(
      expect.objectContaining({ type: "prompt", createdById: "contributor-a" }),
    );
  });
});

describe("prompt-actions updatePrompt (the only prompt server action)", () => {
  const input = PromptSchema.parse({ ...mine, fields: { ...mine.fields, body: "rewritten" } });

  it("refuses a signed-out caller and a learner before reading the row", async () => {
    signOut();
    await expect(updatePromptAction(input)).rejects.toThrow("Unauthorized");
    signIn("learner", "user");
    await expect(updatePromptAction(input)).rejects.toThrow("Unauthorized");
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a contributor editing someone else's prompt", async () => {
    signIn("contributor-b", "contributor");
    mocks.findFirst.mockResolvedValue(mine);
    await expect(updatePromptAction(input)).rejects.toThrow("Unauthorized");
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("lets the owner update it", async () => {
    signIn("contributor-a", "contributor");
    mocks.findFirst.mockResolvedValue(mine);
    await updatePromptAction(input);
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });
});
