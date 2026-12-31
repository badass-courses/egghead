import { z } from "zod";

export type OneClick = { kind: "one-click"; body: Uint8Array; type: string };
type Submission = OneClick | { kind: "button" } | { kind: "address"; email: string };

// Both RFC 8058 encodings have one small field. Bound bytes before the
// multipart parser can allocate files, even when Content-Length is absent.
export async function submission(request: Request): Promise<Submission | null> {
  const type = request.headers.get("content-type") ?? "";
  const mime = type.split(";")[0]?.trim().toLowerCase();
  if (
    !request.body ||
    (mime !== "application/x-www-form-urlencoded" && mime !== "multipart/form-data")
  )
    return null;
  const bytes = new Uint8Array(2048);
  let size = 0;
  let tooLarge = false;
  try {
    await request.body.pipeTo(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (chunk.byteLength > bytes.length - size) {
            tooLarge = true;
            throw new RangeError("Oversized form");
          }
          bytes.set(chunk, size);
          size += chunk.byteLength;
        },
      }),
      { signal: AbortSignal.timeout(5000) },
    );
  } catch {
    if (tooLarge) return null;
    throw new Error("Body unavailable");
  }
  const fields = await new Response(bytes.slice(0, size), {
    headers: { "content-type": type },
  })
    .formData()
    .catch(() => null);
  if (!fields) return null;
  const entries = [...fields.entries()];
  const entry = entries[0];
  if (entries.length !== 1 || !entry) return null;
  const [name, value] = entry;
  if (name === "List-Unsubscribe" && value === "One-Click")
    return { kind: "one-click", body: bytes.slice(0, size), type };
  if (mime !== "application/x-www-form-urlencoded") return null;
  if (name === "stop" && value === "1") return { kind: "button" };
  if (name !== "email") return null;
  const address = z.string().trim().max(254).pipe(z.email()).safeParse(value);
  return address.success ? { kind: "address", email: address.data } : null;
}
