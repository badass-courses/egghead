import { InngestTestEngine } from "@inngest/test";
import { marketingPreferenceCheck } from "../../src/inngest/marketing-preferences";
import type { Report } from "../../src/marketing/report";
import { sealPreference } from "../../src/marketing/report-preferences";

// Exercise both real steps and let the test change the profile during the wait.
export function runPreferenceJob(report: Report, duringWait: () => Promise<void>) {
  return new InngestTestEngine({
    function: marketingPreferenceCheck,
    events: [
      {
        name: "egghead/marketing.preferences",
        id: report.key,
        data: { payload: sealPreference(report), reference: report.reference },
      },
    ],
    steps: [
      { id: "Wait for the profile", handler: duringWait },
      { id: "Wait for the restart", handler: duringWait },
    ],
  }).execute();
}
