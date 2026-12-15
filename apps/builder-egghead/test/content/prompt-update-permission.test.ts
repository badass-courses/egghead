import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidateTag: vi.fn() }));
vi.mock("@/env.mjs", () => ({ env: { OPENAI_MODEL_ID: "test-model" } }));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/db", () => ({
  db: { query: { contentResource: { findFirst: mocks.findFirst } } },
  courseBuilderAdapter: { updateContentResourceFields: mocks.update },
}));
import { PromptSchema } from "../../src/lib/prompts";
import { updatePrompt } from "../../src/lib/prompts-query";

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

const row = {
  id: "prompt_1",
  type: "prompt",
  createdById: "owner",
  organizationId: null,
  createdByOrganizationMembershipId: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields: { title: "Original title", slug: "original-title~abc", state: "draft", visibility: "unlisted" },
};
const input = PromptSchema.parse({ ...row, fields: { ...row.fields, body: "rewritten" } });

describe("updatePrompt checks the row, not just the Content type", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockResolvedValue(row);
    mocks.update.mockImplementation(async (x: unknown) => x);
  });

  it("refuses a contributor who didn't create the prompt", async () => {
    signIn("someone-else", "contributor");
    await expect(updatePrompt(input)).rejects.toThrow("Unauthorized");
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("lets the owning contributor update it", async () => {
    signIn("owner", "contributor");
    await updatePrompt(input);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: "prompt_1", fields: expect.objectContaining({ body: "rewritten" }) }),
    );
  });

  it("lets an admin update anyone's prompt", async () => {
    signIn("admin-user", "admin");
    await updatePrompt(input);
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing prompt instead of creating one", async () => {
    signIn("owner", "contributor");
    mocks.findFirst.mockResolvedValue(undefined);
    await expect(updatePrompt(input)).rejects.toThrow("not found");
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("refuses anyone signed out", async () => {
    mocks.session.mockResolvedValue({ session: null, ability: getAbility() });
    await expect(updatePrompt(input)).rejects.toThrow("Unauthorized");
  });
});
