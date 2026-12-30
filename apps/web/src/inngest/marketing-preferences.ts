import { checkPreference } from "../marketing/report-preferences";
import { inngest } from "./client";

export const marketingPreferenceCheck = inngest.createFunction(
  {
    id: "marketing-preference-check",
    retries: 5,
    concurrency: { limit: 1 },
    onFailure: async () => {
      console.error("marketing_report count=1 alert=marketing-report-preference");
    },
  },
  { event: "egghead/marketing.preferences" },
  async ({ event, step }) => {
    const read = () => checkPreference(event.data.payload);
    const result = await step.run("Read email preference", read);
    if (result !== "recent") return result;
    // A restart may still be in flight. Only a fresh read can settle it.
    await step.sleep("Wait for the restart", "10m");
    return step.run("Read email preference again", async () => {
      const latest = await read();
      if (latest === "recent") throw new Error("New restart pending");
      return latest;
    });
  },
);
