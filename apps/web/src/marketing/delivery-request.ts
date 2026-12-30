import { isReadOnlyBeta } from "../runtime";
import { marketingEnabled } from "./opt-out";
import { sealLookup } from "./job-lookup";

export const deliveryEnabled = () =>
  process.env["EGGHEAD_MARKETING_DELIVERY"] === "true" && marketingEnabled() && !isReadOnlyBeta();

export type Delivery = { refusalId: string; lookup?: string | undefined };
export type DeliveryEvents = {
  "egghead/marketing.deliver": { data: Delivery };
};

export function deliveryAlert(reason: string, refusalId: string) {
  console.error(
    "marketing_delivery count=1 alert=marketing-delivery-" + reason + " row=" + refusalId,
  );
}

// The database row is the work record. A failed wake-up cannot undo a commit.
export async function requestDelivery(
  refusalId: string,
  report?: { key: string; address: string | undefined; required: boolean },
) {
  if (!deliveryEnabled()) return;
  try {
    const { inngest } = await import("../inngest/client");
    const data: Delivery = { refusalId };
    if (report?.address)
      data.lookup = sealLookup("marketing-address-" + refusalId + report.key, report.address);
    const result = await inngest.send({ name: "egghead/marketing.deliver", data });
    if (!result.ids.length) throw new Error();
  } catch {
    deliveryAlert("dispatch", refusalId);
    if (report?.required) throw new Error("Delivery unavailable");
  }
}
