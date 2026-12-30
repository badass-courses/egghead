import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { eventDigest } from "./opt-out";

const receipt = z.strictObject({
  v: z.literal(1),
  expires: z.number().int(),
  nonce: z.uuid(),
  contactRow: z.uuid().nullable(),
  snapshot: z.string().length(64),
});
const signature = (body: string) => eventDigest("mail-page-proof", "v1", body);

// The contact is found by a random row id. Only a keyed digest of the
// member, current address, events and exact choices goes to the browser.
export function issueProof(snapshot: string, contactRow: string | null) {
  const body = Buffer.from(
    JSON.stringify({
      v: 1,
      expires: Date.now() + 600_000,
      nonce: randomUUID(),
      contactRow,
      snapshot,
    }),
  ).toString("base64url");
  return body + "." + signature(body);
}

export function readProof(token: string, now: number) {
  const [body, mac, ...extra] = token.split(".");
  if (
    !body ||
    !mac ||
    extra.length ||
    body.length > 700 ||
    !/^[a-f0-9]{64}$/.test(mac) ||
    !timingSafeEqual(Buffer.from(signature(body)), Buffer.from(mac))
  )
    return null;
  const data = receipt.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  return data.expires > now ? data : null;
}
