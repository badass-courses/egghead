// What the invite page and /team hand to the seat writer, whose own tests are in
// scripts/subscription-mysql.test.ts.
import { expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ assignSeat: vi.fn(), renewInvites: vi.fn() }));
vi.mock("../../src/subscriptions/store", () => ({ getSubscriptionStore: () => store }));
const { grantTeamSubscriptionSeat, renewTeamInvites } =
  await import("../../src/subscriptions/team");

it.each([[{ key: "the-key" }], [{ key: null }], [null]])(
  "a seat is asked for with the invitation it's taken with: %j",
  async (invite) => {
    store.assignSeat.mockReset().mockResolvedValue({ status: "assigned" });
    const input = { invite, ownerId: "owner", seatUserId: "member", subscriptionId: "team" };
    expect(await grantTeamSubscriptionSeat(input)).toEqual({ status: "assigned" });
    expect(store.assignSeat.mock.calls).toEqual([
      [{ ownerId: "owner", subscriptionId: "team", userId: "member" }, invite],
    ]);
  },
);

it("a new link is asked for as the owner, for that team", async () => {
  store.renewInvites.mockResolvedValue({ status: "renewed" });
  const input = { ownerId: "owner", subscriptionId: "team" };
  expect(await renewTeamInvites(input)).toEqual({ status: "renewed" });
  expect(store.renewInvites.mock.calls).toEqual([[input]]);
});
