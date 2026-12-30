import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { eventDigest } from "./opt-out";
const jobKey = (purpose: string) => Buffer.from(eventDigest(purpose), "hex");

export function sealLookup(purpose: string, value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", jobKey(purpose), iv);
  const bytes = cipher.update(value, "utf8");
  return Buffer.concat([iv, bytes, cipher.final(), cipher.getAuthTag()]).toString("base64url");
}

export function openLookup(purpose: string, payload: string) {
  const bytes = Buffer.from(payload, "base64url");
  const reader = createDecipheriv("aes-256-gcm", jobKey(purpose), bytes.subarray(0, 12));
  reader.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([reader.update(bytes.subarray(12, -16)), reader.final()]).toString("utf8");
}
