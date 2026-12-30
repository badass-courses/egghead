import { reportAlert } from "../marketing/report";
import { checkPreference } from "../marketing/report-preferences";
import { inngest } from "./client";

const restartPending = "Restart not confirmed";

export const marketingPreferenceCheck = inngest.createFunction(
  {
    id: "marketing-preference-check",
    retries: 5,
    concurrency: { limit: 1 },
    onFailure: async ({ event, error }) => {
      const { reference } = event.data.event.data;
      if (error.message === restartPending)
        console.error(
          "marketing_report count=1 alert=marketing-restart-unconfirmed event=" + reference,
        );
      else reportAlert("preference", { reference });
    },
  },
  { event: "egghead/marketing.preferences" },
  async ({ event, step }) => {
    const { payload } = event.data;
    const result = await step.run("Read email preference", () => checkPreference(payload));
    if (result !== "recheck" && result !== "awaiting-refusal") return result;
    const wait = result === "recheck" ? "Wait for the restart" : "Wait for the profile";
    await step.sleep(wait, "10m");
    return step.run("Read email preference again", async () => {
      const latest = await checkPreference(payload, result);
      if (latest === "recheck") throw new Error(restartPending);
      return latest;
    });
  },
);
