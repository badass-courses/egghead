import "server-only";

/** Server-side switch only. Unset (or any value other than "1") preserves access law. */
export function isEggheadFreeMode(): boolean {
  return process.env["EGGHEAD_FREE_MODE"] === "1";
}

/** Legacy imports omit state; the public SQL readers also treat that as published.
 * Never use the free-mode switch to admit a draft, private row or editor action.
 */
export function freeModeLessonAccess(state: string | null): boolean {
  return isEggheadFreeMode() && (state === null || state.toLowerCase() === "published");
}
