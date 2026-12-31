// Only the public export. Refuse a changed input until it has been reviewed.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { targetKey, destination } from "../apps/web/src/old-mail/links";

const input = readFileSync(process.argv[2] ?? "");
if (
  createHash("sha256").update(input).digest("hex") !==
  "57cabbdae7c32471717188925c6842a112cf27b06672f6ca503f0da0ff61b0fe"
)
  throw new Error("Unreviewed file");
const links = z.array(z.string()).length(1354).parse(JSON.parse(input.toString()));
const keys = new Set<string>();
for (const href of links) {
  const url = new URL(href);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.port ||
    url.username ||
    url.password ||
    !url.hostname.includes(".") ||
    !/[a-z]$/i.test(url.hostname) ||
    url.hostname === "email.egghead.io"
  )
    throw new Error("Invalid destination");
  keys.add(targetKey(url.href));
  const token = Buffer.from(
    JSON.stringify({ email_id: "sample", href, internal: "", link_id: 1 }),
  ).toString("base64url");
  if (destination(token, keys) !== url.href && url.hostname !== "app.egghead.io")
    throw new Error("Public link did not round trip");
}
console.log(JSON.stringify([...keys].toSorted(), null, 2));
