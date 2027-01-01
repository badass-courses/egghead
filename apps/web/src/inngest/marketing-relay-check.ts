import { z } from "zod";
import { checkProfile } from "../coursebuilder/customer-io";
import { inngest } from "./client";

/** A test profile of ours: its address, its contact and its profile number, with
 * commas between them. */
const SETTING = "EGGHEAD_MARKETING_RELAY_CHECK";
export const relayCheckEnabled = () => !!process.env[SETTING];

const settingSchema = z.tuple([z.email(), z.string().min(1), z.string().min(1)]);

const alert = (reason: string) =>
  console.error("marketing_relay count=1 alert=marketing-relay-check reason=" + reason);

async function check() {
  const values = (process.env[SETTING] ?? "").split(",").map((value) => value.trim());
  const setting = settingSchema.safeParse(values);
  if (!setting.success) return "setting-malformed";
  const [email, contact, cio] = setting.data;
  return checkProfile({ email, contact, cio }).catch(() => {
    throw new Error("No answer");
  });
}

/**
 * Every morning: does the relay still find a profile that we know is there? It reads
 * only, and runs before the receiver and delivery go on too. A key for another
 * workspace would answer every search with an empty list, which looks like a
 * reader without a profile.
 */
export const marketingRelayCheck = inngest.createFunction(
  {
    id: "marketing-relay-check",
    retries: 3,
    concurrency: { limit: 1 },
    onFailure: () => alert("no-answer"),
  },
  { cron: "TZ=America/Los_Angeles 20 8 * * *" },
  async ({ step }) => {
    const result = await step.run("check", check);
    if (result === "works") console.info("marketing_relay check=works");
    else alert(result);
    return result;
  },
);
