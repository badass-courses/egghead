import { normalizeSuppressionEmail } from "@egghead/core/erasure-suppression";
import { z } from "zod";
import { reportId, reportsEnabled, type Report } from "../marketing/report";
import { marketingEnabled, maySendMarketing, type MarketingPerson } from "../marketing/opt-out";

export const reportSources = {
  refusal: "customerio-webhook",
  conflict: "customerio-conflict",
  link: "customerio-link",
} as const;

/** Source names used in exports and on saved refusals. */
export const customerIoSources = {
  export: ["customerio", "customerio-channel"],
  live: [reportSources.refusal, reportSources.conflict, "customerio-nightly"],
} as const;

/** There is no Customer.io producer today. Future identify adapters must enter
 * here before emitting an event or creating/updating a marketing profile.
 * Account access, self-service sign-in and renewal notices grant no permission.
 */
export async function identifyCustomerIo<T>(
  input: MarketingPerson & { identify: () => Promise<T> },
) {
  if (!(await maySendMarketing(input)))
    return { status: marketingEnabled() ? "suppressed" : "erased" } as const;
  return { status: "identified", result: await input.identify() } as const;
}

const customer = z.object({
  id: z.string().nullish(),
  cio_id: z.string().nullish(),
  email: z.string().nullish(),
  attributes: z.object({
    email: z.string().nullish(),
    cio_subscription_preferences: z.unknown().optional(),
  }),
});
const results = z.object({ results: z.array(z.object({ cio_id: z.string() })) });
const preferences = z.object({
  channels: z
    .object({ email: z.union([z.boolean(), z.enum(["true", "false"])]).optional() })
    .optional(),
});

async function readCustomer(path: string): Promise<unknown> {
  const key = process.env["CUSTOMERIO_APP_API_KEY"];
  if (!reportsEnabled() || !key?.trim()) throw new Error("Reader unavailable");
  const response = await fetch("https://api.customer.io/v1/customers" + path, {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (response.status === 404) return null;
  if (response.status !== 200) throw new Error("Profile read unavailable");
  return response.json();
}

async function profile(id: string, providerId: boolean) {
  if (!id) return null;
  if (!reportId(id)) throw new Error("Invalid profile");
  const result = await readCustomer(
    "/" + encodeURIComponent(id) + "/attributes" + (providerId ? "?id_type=cio_id" : ""),
  );
  return result === null ? null : z.object({ customer }).parse(result).customer;
}

async function byEmail([email, ...others]: string[]): Promise<z.infer<typeof customer> | null> {
  if (!email) return null;
  const list = results.parse(await readCustomer("?email=" + encodeURIComponent(email))).results;
  if (list.length > 1) throw new Error("Ambiguous address");
  const match = list[0];
  return match ? profile(match.cio_id, true) : byEmail(others);
}

/** A preference notice doesn't say which channel or topic changed. Read only. */
export async function emailOff(report: Report) {
  const found =
    (await profile(report.contact, false)) ??
    (await profile(report.profile, true)) ??
    (await byEmail([
      ...new Set(report.addresses.flatMap((value) => [value, normalizeSuppressionEmail(value)])),
    ]));
  if (!found) return null;
  const raw = found.attributes.cio_subscription_preferences;
  if (raw == null || raw === "") return null;
  const flag = preferences.parse(typeof raw === "string" ? JSON.parse(raw) : raw).channels?.email;
  if (flag !== false && flag !== "false") return null;
  const email = found.email ?? found.attributes.email;
  return {
    ...report,
    contact: reportId(found.id, report.contact).toLowerCase(),
    profile: reportId(found.cio_id, report.profile),
    addresses:
      email && email.includes("@") && email.length <= 254
        ? [...report.addresses, email]
        : report.addresses,
  };
}
