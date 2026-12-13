import { NextRequest } from "next/server";

export const LOGIN_ONLY_BODY_TIMEOUT_MS = 5000;
export const LOGIN_ONLY_BODY_LIMIT_BYTES = 1024 * 1024;

export class LoginOnlyRequestInterrupted extends Error {
  constructor(readonly status: 408 | 413 | 499) {
    super("Sign-in unavailable");
  }
}

/** Race with a client abort without leaving a rejection unobserved. The
 * caller invalidates request-scoped deferred work before returning a refusal.
 */
export async function untilLoginOnlyAbort<T>(operation: Promise<T>, signal: AbortSignal) {
  let rejectAbort: ((error: LoginOnlyRequestInterrupted) => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort?.(new LoginOnlyRequestInterrupted(499));
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** Admission lifecycle: reading -> running -> bucket wait -> released.
 * Abort / stalled read / oversize -> cancel reader -> bucket wait -> released.
 * Own the reader so a stalled Auth.js Request.text cannot strand a held slot.
 * Raw route buffering is capped at 1 MiB, matching the action's effective cap.
 */
export async function readLoginOnlyRequest(request: Request) {
  if (request.signal.aborted) throw new LoginOnlyRequestInterrupted(499);
  const headers = new Headers(request.headers);
  // The replacement body is authoritative, never the incoming length claim.
  headers.delete("content-length");
  if (!request.body)
    return new NextRequest(request.url, {
      method: request.method,
      headers,
      signal: request.signal,
    });
  const controller = new AbortController();
  const buffer = new Uint8Array(LOGIN_ONLY_BODY_LIMIT_BYTES);
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new LoginOnlyRequestInterrupted(408)),
      LOGIN_ONLY_BODY_TIMEOUT_MS,
    );
  });
  const sink = new WritableStream<Uint8Array>({
    write(chunk) {
      if (size + chunk.byteLength > LOGIN_ONLY_BODY_LIMIT_BYTES)
        throw new LoginOnlyRequestInterrupted(413);
      buffer.set(chunk, size);
      size += chunk.byteLength;
    },
  });
  try {
    await untilLoginOnlyAbort(
      Promise.race([request.body.pipeTo(sink, { signal: controller.signal }), timeout]),
      request.signal,
    );
    // Next's production route request is a proxy around the native Request.
    // Passing that proxy as Request input invokes Undici private-brand access.
    // Rebuild explicitly; retain headers except the corrected body length.
    headers.set("content-length", String(size));
    return new NextRequest(request.url, {
      method: request.method,
      headers,
      body: buffer.slice(0, size),
      signal: request.signal,
    });
  } finally {
    clearTimeout(timer);
    // pipeTo owns/cancels its reader. Race cancellation independently of a
    // potentially stalled producer cancel hook, and observe its rejection.
    controller.abort();
  }
}
