import { InngestTestEngine } from "@inngest/test";
import { marketingDeliver } from "../../src/inngest/marketing-delivery";
import type { Delivery } from "../../src/marketing/delivery-request";

export function runDeliveryJob(data: Delivery, afterFirst: () => Promise<void>) {
  return new InngestTestEngine({
    function: marketingDeliver,
    events: [{ name: "egghead/marketing.deliver", data }],
    steps: [
      { id: "Wait one minute", handler: afterFirst },
      { id: "Wait until five minutes", handler: async () => {} },
      { id: "Wait until thirty minutes", handler: async () => {} },
    ],
  }).execute();
}
