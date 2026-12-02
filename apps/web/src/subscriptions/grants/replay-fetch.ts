import { setTimeout } from "node:timers/promises";

/** Read-only proof transport. Retry only transient GET failures, respecting the
 * provider's Retry-After; never retry mutations or broaden any URL allowlist.
 */
export function replayGetFetch(request: typeof fetch = fetch): typeof fetch {
  async function send(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    attempt: number,
  ): Promise<Response> {
    if (init?.method !== "GET") throw new Error("Replay transport is GET only");
    const response = await request(input, init);
    if (attempt >= 6 || ![429, 500, 502, 503, 504].includes(response.status)) return response;
    const specified = Number(response.headers.get("retry-after"));
    const seconds = specified > 0 ? Math.min(specified, 60) : Math.min(2 ** attempt, 30);
    await response.body?.cancel();
    await setTimeout(seconds * 1000);
    return send(input, { ...init, signal: AbortSignal.timeout(10_000) }, attempt + 1);
  }
  return (input, init) => send(input, init, 0);
}
