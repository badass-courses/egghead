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
    const read = () => checkPreference(event.data.payload);
    const result = event.data.delayed ? "recheck" : await step.run("Read email preference", read);
    if (result !== "recheck") return result;
    // A restart may still be in flight. Only a fresh read can settle it.
    await step.sleep("Wait for the restart", "10m");
    return step.run("Read email preference again", async () => {
      const latest = await read();
      if (latest === "recheck") throw new Error(restartPending);
      return latest;
    });
  },
);
