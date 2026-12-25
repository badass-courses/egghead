import { fieldsFromJson } from "../content/fields";

/**
 * The key a member's Disconnect leaves in their own `egghead_User.fields`, with
 * the time as its value. While it is there, no GitHub account signs in as them,
 * by link or by address. Only the key counts: turning GitHub back on means
 * removing it. It stays on the server.
 */
export const GITHUB_DISCONNECTED_FIELD = "githubDisconnectedAt";

export function hasDisconnectedGithub(member: object) {
  const fields: unknown = "fields" in member ? member.fields : undefined;
  return Object.hasOwn(fieldsFromJson(fields), GITHUB_DISCONNECTED_FIELD);
}
