import type { RowDataPacket } from "mysql2";

import { createLocalMysqlConnection } from "../db/local-docker";
import { ACCESS_COLUMNS_SQL, ACCESS_HOLDER_SQL, ACCESS_ROWS_FROM_SQL } from "./entitlement-rows";
import { readJustEndedPlans, rowsOfRunningPlans, type JustEndedPlan } from "./renewal-bridge";

const BROAD_GRANTING_ENTITLEMENT_TYPES = new Set([
  "egghead_all_access_subscription",
  "egghead_lifetime_access",
  "egghead_staff_special_access",
  "egghead_membership_access",
  "egghead_basic_legacy_access",
]);

const PLAYLIST_ENTITLEMENT_TYPE = "egghead_playlist_access";
const QUARANTINE_ENTITLEMENT_TYPE = "egghead_legacy_pro_quarantine";

export const ACCESS_ENTITLEMENT_ROWS_SQL = `
  SELECT ${ACCESS_COLUMNS_SQL}
  ${ACCESS_ROWS_FROM_SQL}
  WHERE entitlement.deletedAt IS NULL
    AND (
      entitlement.expiresAt IS NULL
      OR entitlement.expiresAt > CURRENT_TIMESTAMP(3)
    )
    AND ${ACCESS_HOLDER_SQL}
  ORDER BY entitlement.entitlementType ASC, entitlement.sourceType ASC
`;

export type AccessEntitlementRow = RowDataPacket & {
  entitlementType: string;
  sourceType: string;
  memberOnly?: number;
  status: string | null;
  sellableId: string | null;
  sellableType: string | null;
  restrictedToCountry: string | null;
};

export type AccessEvaluation = {
  granted: boolean;
  importedTeamSeat?: true;
  reason: string;
  entitlementTypes: string[];
  sourceTypes: string[];
  ignored: {
    quarantineEntitlements: number;
  };
};

export async function readAccessEntitlementsForUser(
  userId: string,
): Promise<AccessEntitlementRow[]> {
  const connection = await createLocalMysqlConnection();
  let open: AccessEntitlementRow[];
  let justEnded: JustEndedPlan[] = [];

  try {
    const [rows] = await connection.execute<AccessEntitlementRow[]>(ACCESS_ENTITLEMENT_ROWS_SQL, [
      userId,
      userId,
      userId,
    ]);

    open = rows;
    if (!rows.some((row) => BROAD_GRANTING_ENTITLEMENT_TYPES.has(row.entitlementType)))
      justEnded = await readJustEndedPlans(connection, userId);
  } finally {
    await connection.end();
  }
  return justEnded.length ? [...open, ...(await rowsOfRunningPlans(justEnded))] : open;
}

function sortedStrings(values: Iterable<string>): string[] {
  const result: string[] = [];

  for (const value of values) {
    const insertionIndex = result.findIndex((existing) => existing.localeCompare(value) > 0);
    if (insertionIndex === -1) {
      result.push(value);
    } else {
      result.splice(insertionIndex, 0, value);
    }
  }

  return result;
}

function trimTextOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return null;

  return trimmed;
}

export function normalizeRequestCountry(value: string | null | undefined): string | null {
  return trimTextOrNull(value);
}

export function entitlementGrantsAccess(
  row: {
    entitlementType: string;
    restrictedToCountry?: string | null;
    sellableId: string | null;
    sellableType: string | null;
  },
  input: {
    legacyRailsPlaylistId?: number | string | null;
    /** The other courses the same lesson is in. Any one of them opens it. */
    otherPlaylistIds?: readonly number[];
    requestCountry?: string | null;
  },
) {
  if (BROAD_GRANTING_ENTITLEMENT_TYPES.has(row.entitlementType)) return true;

  // Rails counts from 1, so 0 stands for no course.
  const playlistIds = [input.legacyRailsPlaylistId, ...(input.otherPlaylistIds ?? [])].filter(
    (id) => Number(id ?? 0) > 0,
  );
  if (
    row.entitlementType !== PLAYLIST_ENTITLEMENT_TYPE ||
    row.sellableType !== "Playlist" ||
    !playlistIds.some((id) => row.sellableId === String(id))
  ) {
    return false;
  }

  const restrictedToCountry = trimTextOrNull(row.restrictedToCountry);
  if (restrictedToCountry === null) return true;

  return normalizeRequestCountry(input.requestCountry) === restrictedToCountry;
}

export function evaluateAccessEntitlementRows(
  rows: readonly AccessEntitlementRow[],
  input: {
    legacyRailsPlaylistId?: number | null;
    otherPlaylistIds?: readonly number[];
    requestCountry?: string | null;
  },
): AccessEvaluation {
  const quarantineEntitlements = rows.filter(
    (row) => row.entitlementType === QUARANTINE_ENTITLEMENT_TYPE,
  ).length;
  const grantRows = rows.filter((row) => entitlementGrantsAccess(row, input));
  const entitlementTypes = sortedStrings(new Set(grantRows.map((row) => row.entitlementType)));
  const sourceTypes = sortedStrings(new Set(grantRows.map((row) => row.sourceType)));
  const granted = entitlementTypes.length > 0;

  return {
    granted,
    ...(grantRows.some(
      (row) =>
        row.sourceType === "rails_account_subscription" &&
        row.entitlementType === "egghead_all_access_subscription" &&
        row.memberOnly === 1,
    )
      ? { importedTeamSeat: true as const }
      : {}),
    reason: granted ? `granted:${entitlementTypes[0]}` : "denied:no_granting_entitlement",
    entitlementTypes,
    sourceTypes,
    ignored: {
      quarantineEntitlements,
    },
  };
}

export async function evaluateContentAccessForUser(input: {
  userId: string;
  legacyRailsPlaylistId?: number | null;
  otherPlaylistIds?: readonly number[];
  requestCountry?: string | null;
}): Promise<AccessEvaluation> {
  const rows = await readAccessEntitlementsForUser(input.userId);

  return evaluateAccessEntitlementRows(rows, input);
}
