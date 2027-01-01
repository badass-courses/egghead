import { z } from "zod";

const SETTING = "EGGHEAD_MARKETING_RELAY_CHECK";
export const testProfileNamed = () => !!process.env[SETTING];

/** The morning check unsubscribes this profile. Nobody else's address looks like
 * this, so a real person's can't get in by mistake. */
const isTestAddress = (email: string) => email.includes("+relay-check@");
const setting = z.tuple([z.email().refine(isTestAddress), z.string().min(1), z.string().min(1)]);

export type TestProfile = { email: string; contact: string; cio: string };

/** A test profile of ours: its address, its contact and its profile number, with
 * commas between them. Null if the setting is missing or isn't that. */
export function testProfile(): TestProfile | null {
  const values = (process.env[SETTING] ?? "").split(",").map((value) => value.trim());
  const parsed = setting.safeParse(values);
  if (!parsed.success) return null;
  const [email, contact, cio] = parsed.data;
  return { email, contact, cio };
}
