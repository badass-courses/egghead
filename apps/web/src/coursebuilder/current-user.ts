import { createHash } from "node:crypto";
import { unstable_rethrow } from "next/navigation";
import type { Session } from "next-auth";

import { evaluateContentAccessForUser, normalizeRequestCountry } from "../access/evaluate";
import { auth } from "../server/auth";
import { isLoginOnlyCanary } from "./login-only-canary";
import { withLoginOnlyRequestPhase } from "./login-only-deferred-work";
import { sessionReadFailed } from "./session-read";

type CurrentUserContext = {
  legacyRailsPlaylistId?: number | null;
  otherPlaylistIds?: readonly number[];
};

type UserRole = "admin" | "contributor" | "user";

type CurrentUserPayload = {
  id: string;
  role: UserRole;
  identitySource: "coursebuilder-authjs";
  access: Awaited<ReturnType<typeof evaluateContentAccessForUser>>;
  support: {
    accessSummary: string;
  };
};

export type CurrentUserReadModel = {
  localUserId: string | null;
  contentAccess: Awaited<ReturnType<typeof evaluateContentAccessForUser>> | null;
  user: CurrentUserPayload | null;
  compatibility: {
    anonymousReturnsNullUser: true;
    authjsSession?: true;
    invalidCredentialRejected?: true;
  };
};

/** What a browser may know its own account by: always the same for one account, and not its id. */
function hashUserId(userId: string) {
  return createHash("sha1").update(`coursebuilder-user:${userId}`).digest("hex").slice(0, 16);
}

function normalizeRole(role: unknown): UserRole {
  if (role === "admin" || role === "contributor") return role;

  return "user";
}

function requestCountryFromHeaders(headers: Headers): string | null {
  return normalizeRequestCountry(
    headers.get("x-vercel-ip-country") ?? headers.get("cf-ipcountry") ?? headers.get("x-country"),
  );
}

/** Next stops a page that it only tries out, in a build say, with an error of its own. */
function isNextsOwn(error: unknown) {
  try {
    unstable_rethrow(error);
    return false;
  } catch {
    return true;
  }
}

export async function getCurrentUser() {
  let session: Session | null = null;

  try {
    session = await (isLoginOnlyCanary() ? withLoginOnlyRequestPhase(() => auth()) : auth());
  } catch (error) {
    if (!isNextsOwn(error)) sessionReadFailed("other");
    session = null;
  }

  return session?.user ?? null;
}

export async function getCurrentUserWithAccess() {
  const sessionUser = await getCurrentUser();
  if (!sessionUser?.id) return null;

  const access = await evaluateContentAccessForUser({ userId: sessionUser.id });

  return {
    userId: sessionUser.id,
    accountKey: hashUserId(sessionUser.id),
    displayName: sessionUser.name?.trim() || "Account",
    hasProSubscription: access.granted,
  };
}

export async function getCurrentUserFromRequest(
  request: Request,
  context: CurrentUserContext = {},
): Promise<CurrentUserReadModel> {
  const sessionUser = await getCurrentUser();
  const requestCountry = requestCountryFromHeaders(request.headers);

  if (sessionUser?.id) {
    const access = await evaluateContentAccessForUser(
      context.legacyRailsPlaylistId === undefined
        ? { userId: sessionUser.id, requestCountry }
        : {
            userId: sessionUser.id,
            legacyRailsPlaylistId: context.legacyRailsPlaylistId,
            otherPlaylistIds: context.otherPlaylistIds ?? [],
            requestCountry,
          },
    );

    return {
      localUserId: sessionUser.id,
      contentAccess: access,
      user: {
        id: hashUserId(sessionUser.id),
        role: normalizeRole(sessionUser.role),
        identitySource: "coursebuilder-authjs",
        access,
        support: {
          accessSummary: access.granted ? access.reason : "denied:no_granting_entitlement",
        },
      },
      compatibility: {
        anonymousReturnsNullUser: true,
        authjsSession: true,
      },
    };
  }

  if (request.headers.get("authorization")) {
    return {
      localUserId: null,
      contentAccess: null,
      user: null,
      compatibility: {
        anonymousReturnsNullUser: true,
        invalidCredentialRejected: true,
      },
    };
  }

  return {
    localUserId: null,
    contentAccess: null,
    user: null,
    compatibility: {
      anonymousReturnsNullUser: true,
    },
  };
}
