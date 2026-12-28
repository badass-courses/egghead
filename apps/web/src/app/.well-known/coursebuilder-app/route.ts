import { getBaseUrl } from "../../../coursebuilder/url";

/** Which site this is, and the address it was built for. Anyone can ask, so nothing else. */
export function GET(request: Request) {
  return Response.json({ id: "egghead", displayName: "egghead", baseUrl: getBaseUrl(request) });
}
