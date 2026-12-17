import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  insert: vi.fn(),
  remove: vi.fn(),
  findLink: vi.fn(),
  getProduct: vi.fn(),
  archiveProduct: vi.fn(),
  updateProduct: vi.fn(),
  createProduct: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/coursebuilder/stripe-provider", () => ({ stripeProvider: {} }));
vi.mock("@/db", () => ({
  db: {
    insert: () => ({ values: mocks.insert }),
    delete: () => ({ where: mocks.remove }),
    query: { contentResourceProduct: { findFirst: mocks.findLink } },
  },
  courseBuilderAdapter: {
    getProduct: mocks.getProduct,
    archiveProduct: mocks.archiveProduct,
    updateProduct: mocks.updateProduct,
    createProduct: mocks.createProduct,
  },
}));
import {
  addResourceToProduct,
  archiveProduct,
  createProduct,
  removeResourceFromProduct,
  updateProduct,
} from "../../src/lib/products-query";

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

// The writers' inputs are only passed through to the mocked adapter.
const resource = { id: "post_1" } as Parameters<typeof addResourceToProduct>[0]["resource"];
const product = { id: "product_1" } as Parameters<typeof updateProduct>[0];
const newProduct = { name: "Team" } as Parameters<typeof createProduct>[0];

const writers: Record<string, () => Promise<unknown>> = {
  addResourceToProduct: () => addResourceToProduct({ resource, productId: "product_1" }),
  archiveProduct: () => archiveProduct("product_1"),
  updateProduct: () => updateProduct(product),
  createProduct: () => createProduct(newProduct),
  removeResourceFromProduct: () => removeResourceFromProduct("post_1", "product_1"),
};

const writes = () => [
  mocks.insert,
  mocks.remove,
  mocks.archiveProduct,
  mocks.updateProduct,
  mocks.createProduct,
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProduct.mockResolvedValue({ id: "product_1", resources: [] });
  mocks.insert.mockResolvedValue(undefined);
  mocks.remove.mockResolvedValue({ rowsAffected: 1 });
  mocks.findLink.mockResolvedValue({ resourceId: "post_1", productId: "product_1" });
  mocks.archiveProduct.mockResolvedValue({ id: "product_1" });
  mocks.updateProduct.mockResolvedValue({ id: "product_1" });
  mocks.createProduct.mockResolvedValue({ id: "product_1" });
});

describe("product writers are admin only: manage Product (sec-20261214-010)", () => {
  it("a contributor holds create Content but not manage Product", () => {
    const ability = getAbility({ user: { id: "alice", roles: [role("contributor")] } });
    expect(ability.can("create", "Content")).toBe(true);
    expect(ability.can("manage", "Product")).toBe(false);
    const admin = getAbility({ user: { id: "root", roles: [role("admin")] } });
    expect(admin.can("manage", "Product")).toBe(true);
  });

  for (const [name, write] of Object.entries(writers)) {
    it(`${name} refuses a contributor and writes nothing`, async () => {
      signIn("alice", "contributor");
      await expect(write()).rejects.toThrow("Unauthorized");
      for (const fn of writes()) expect(fn).not.toHaveBeenCalled();
      expect(mocks.getProduct).not.toHaveBeenCalled();
    });

    it(`${name} refuses a signed-out caller`, async () => {
      mocks.session.mockResolvedValue({ session: null, ability: getAbility() });
      await expect(write()).rejects.toThrow("Unauthorized");
      for (const fn of writes()) expect(fn).not.toHaveBeenCalled();
    });

    it(`${name} lets an admin through the gate`, async () => {
      signIn("root", "admin");
      await expect(write()).resolves.not.toThrow();
      expect(writes().some((fn) => fn.mock.calls.length > 0)).toBe(true);
    });
  }
});
