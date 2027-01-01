import { z } from "zod";
import { getMarketingListDatabase } from "../marketing/list-database";
import { deliverRefusal } from "../marketing/delivery";
import { deliveryAlert, deliveryEnabled } from "../marketing/delivery-request";
import { recoveryPage } from "../marketing/delivery-recovery";
import { inngest } from "./client";

// A mark racing a restart already raised an alert. Only Support can
// resolve it. A retry would see an ordinary end and lose the outcome.
const stopRetrying = (status: string) =>
  ["inactive", "ended", "delivered", "ended-after-mark"].includes(status);

// All writes use this one function. Serialize its active steps even when a
// member event and a contact event turn out to name the same profile.
export const marketingDeliver = inngest.createFunction(
  {
    id: "marketing-deliver",
    retries: 3,
    concurrency: { limit: 1 },
    singleton: { key: "event.data.refusalId", mode: "skip" },
    onFailure: async ({ event }) => {
      const id = z.uuid().safeParse(event.data.event.data.refusalId);
      if (id.success) deliveryAlert("worker", id.data);
    },
  },
  { event: "egghead/marketing.deliver" },
  async ({ event, step }) => {
    const request = event.data;
    const row = z.uuid().parse(request.refusalId);
    const attempt = async (last = false) => {
      if (!deliveryEnabled()) return "inactive";
      try {
        const db = getMarketingListDatabase();
        const status = await deliverRefusal(db, request, last);
        return status === "changed" ? await deliverRefusal(db, { refusalId: row }, last) : status;
      } catch {
        throw new Error("Delivery unavailable");
      }
    };

    let result = await step.run("Stop mail", () => attempt());
    if (stopRetrying(result)) return result;
    await step.sleep("Wait one minute", "1m");
    result = await step.run("Verify after one minute", () => attempt());
    if (stopRetrying(result)) return result;
    await step.sleep("Wait until five minutes", "4m");
    result = await step.run("Verify after five minutes", () => attempt());
    if (stopRetrying(result)) return result;
    await step.sleep("Wait until thirty minutes", "25m");
    return step.run("Verify after thirty minutes", async () => {
      const last = await attempt(true);
      if (!stopRetrying(last)) deliveryAlert(last, row);
      return last;
    });
  },
);

export const marketingRecover = inngest.createFunction(
  {
    id: "marketing-recover",
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: async () => {
      console.error("marketing_recovery count=1 alert=marketing-recovery");
    },
  },
  { cron: "*/5 * * * *" },
  async ({ event, step }) => {
    const now = event.ts ?? Date.now();
    const full = new Date(now).getUTCMinutes() < 5;
    let count = 0;
    const scan = async (page: number, cursor?: { time: number; id: string }): Promise<void> => {
      if (!deliveryEnabled()) return;
      const result = await step.run("Read refusals " + page, () =>
        recoveryPage(getMarketingListDatabase(), now, full, cursor),
      );
      if (result.ids.length) {
        await step.sendEvent(
          "Check refusals " + page,
          result.ids.map((refusalId) => ({
            name: "egghead/marketing.deliver" as const,
            data: { refusalId },
          })),
        );
        count += result.ids.length;
      }
      if (result.next) await scan(page + 1, result.next);
    };
    await scan(0);
    if (full && deliveryEnabled()) console.info("marketing_recovery completed=1 count=" + count);
    return count;
  },
);
