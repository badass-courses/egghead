import type { RowDataPacket } from "mysql2";
import { cacheLife, cacheTag } from "next/cache";

import { createLocalMysqlConnection } from "../db/local-docker";
import {
  comparableInstructorName,
  instructorMatchKey,
  normalizeInstructorDisplayName,
} from "@egghead/core/instructor-encoding";
import { sharedPicture } from "../profile/contracts";
import { listedResourceSql } from "./publication";
import type { LegacySearchIndexDocument } from "./search-document";
import {
  createEggheadTypesenseSearchClient,
  getEggheadTypesenseConfig,
  isEggheadTypesenseSearchConfigured,
  legacyTypesenseContentFilter,
} from "./typesense";

type ContributorRow = RowDataPacket & {
  name: string;
  resourceCount: number;
  userId: string;
};

type ContentContributorRow = RowDataPacket & {
  contentId: string;
  image: string | null;
  name: string;
  userId: string;
};

/** Who taught something, with the picture of the same account if everybody may see it. */
export type RecordedInstructor = {
  name: string;
  image: string | null;
};

export type SearchInstructor = {
  name: string;
  resourceCount: number;
};

type ResolvedInstructor = SearchInstructor & { userIds: string[] };

function comparableName(value: string) {
  return comparableInstructorName(value);
}

async function contributorRows(): Promise<ContributorRow[]> {
  const connection = await createLocalMysqlConnection();

  try {
    const [rows] = await connection.execute<ContributorRow[]>(
      `
        SELECT user.id AS userId,
               user.name AS name,
               COUNT(DISTINCT resource.id) AS resourceCount
        FROM egghead_ContentContribution contribution
        JOIN egghead_User user ON user.id = contribution.userId
        JOIN egghead_ContentResource resource ON resource.id = contribution.contentId
        WHERE resource.deletedAt IS NULL
          ${listedResourceSql("resource")}
          AND user.name IS NOT NULL
          AND user.name != ''
        GROUP BY user.id, user.name
        ORDER BY resourceCount DESC, user.name ASC
      `,
    );

    return rows;
  } finally {
    await connection.end();
  }
}

// Stored names can be double-encoded and accented, so matching happens in JS
// over the repaired names instead of SQL LIKE. Share one public aggregate
// across terms. Bound stale names and counts even without a tag invalidation.
async function allInstructors(): Promise<ResolvedInstructor[]> {
  "use cache";
  cacheLife({ stale: 60, revalidate: 60, expire: 300 });
  cacheTag("egghead-content");
  cacheTag("egghead-search");
  cacheTag("egghead-instructors");

  const contributors = await contributorRows();

  const byKey = new Map<string, ResolvedInstructor>();
  for (const contributor of contributors) {
    const name = normalizeInstructorDisplayName(contributor.name);
    const key = instructorMatchKey(name);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      existing.resourceCount += contributor.resourceCount;
      existing.userIds.push(contributor.userId);
    } else {
      byKey.set(key, {
        name,
        resourceCount: contributor.resourceCount,
        userIds: [contributor.userId],
      });
    }
  }

  return [...byKey.values()].toSorted(
    (a, b) => b.resourceCount - a.resourceCount || a.name.localeCompare(b.name),
  );
}

function withoutUserIds({ name, resourceCount }: ResolvedInstructor): SearchInstructor {
  return { name, resourceCount };
}

type LegacySearchInstructor = SearchInstructor & { indexedNames: string[] };

async function legacySearchInstructors(): Promise<LegacySearchInstructor[]> {
  const config = getEggheadTypesenseConfig();
  const client = createEggheadTypesenseSearchClient();
  // Read the small instructor vocabulary before folding names in JS. A
  // facet_query would miss accent/mojibake variants that the SQL path repairs.
  const maxFacetValues = 1_000;
  const response = await client
    .collections<LegacySearchIndexDocument>(config.collectionName)
    .documents()
    .search({
      q: "*",
      query_by: "title,description,summary",
      filter_by: legacyTypesenseContentFilter(),
      facet_by: "instructor_name",
      max_facet_values: maxFacetValues,
      per_page: 0,
    });
  const facet = response.facet_counts?.find((entry) => entry.field_name === "instructor_name");
  if (!facet) throw new Error("Legacy Typesense search did not return instructor_name facets.");
  if (facet.counts.length >= maxFacetValues) {
    throw new Error("Legacy Typesense instructor vocabulary exceeds the facet read limit.");
  }

  const byKey = new Map<string, LegacySearchInstructor>();
  for (const { value, count } of facet.counts) {
    const name = normalizeInstructorDisplayName(value);
    const key = instructorMatchKey(name);
    if (!key) continue;
    const existing = byKey.get(key);
    if (existing) {
      existing.resourceCount += count;
      existing.indexedNames.push(value);
    } else {
      byKey.set(key, { name, resourceCount: count, indexedNames: [value] });
    }
  }
  return [...byKey.values()].toSorted(
    (a, b) => b.resourceCount - a.resourceCount || a.name.localeCompare(b.name),
  );
}

export async function legacyInstructorNamesForFilter(name: string): Promise<string[]> {
  const key = instructorMatchKey(name);
  if (!key) return [];
  const instructors = await legacySearchInstructors();
  return (
    instructors.find((instructor) => instructorMatchKey(instructor.name) === key)?.indexedNames ??
    []
  );
}

async function searchInstructors(): Promise<SearchInstructor[]> {
  if (
    isEggheadTypesenseSearchConfigured() &&
    getEggheadTypesenseConfig().searchSchema === "legacy"
  ) {
    const instructors = await legacySearchInstructors();
    return instructors.map(({ name, resourceCount }) => ({ name, resourceCount }));
  }
  return (await allInstructors()).map(withoutUserIds);
}

export async function topSearchInstructors(limit = 6): Promise<SearchInstructor[]> {
  const instructors = await searchInstructors();
  return instructors.slice(0, limit);
}

export async function searchInstructorsByName(
  term: string,
  limit = 8,
): Promise<SearchInstructor[]> {
  const normalized = comparableName(term.trim());
  if (!normalized) return topSearchInstructors(limit);

  const instructors = await searchInstructors();
  return instructors
    .filter((instructor) => comparableName(instructor.name).includes(normalized))
    .slice(0, limit);
}

export async function instructorUserIdsForName(name: string): Promise<string[]> {
  const key = instructorMatchKey(name);
  if (!key) return [];
  const instructors = await allInstructors();
  return (
    instructors.find((instructor) => instructorMatchKey(instructor.name) === key)?.userIds ?? []
  );
}

/**
 * The instructors recorded for each piece of content, by name, each person once.
 * Never who created the row: an import or a colleague can have done that.
 */
export async function recordedInstructors(
  connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>,
  contentIds: readonly string[],
): Promise<Map<string, RecordedInstructor[]>> {
  const uniqueContentIds = [...new Set(contentIds)];
  const contentIdBatches = Array.from(
    { length: Math.ceil(uniqueContentIds.length / 1_000) },
    (_, batchIndex) => uniqueContentIds.slice(batchIndex * 1_000, (batchIndex + 1) * 1_000),
  );
  const rowBatches = await Promise.all(
    contentIdBatches.map(async (contentIdBatch) => {
      const [rows] = await connection.execute<ContentContributorRow[]>(
        `
          SELECT DISTINCT contribution.contentId, user.name, user.image, user.id AS userId
          FROM egghead_ContentContribution contribution
          JOIN egghead_User user ON user.id = contribution.userId
          WHERE contribution.contentId IN (${contentIdBatch.map(() => "?").join(", ")})
            AND contribution.active = 1
            AND contribution.deletedAt IS NULL
            AND user.name IS NOT NULL
            AND user.name != ''
          ORDER BY contribution.contentId, user.name, user.id
        `,
        contentIdBatch,
      );
      return rows;
    }),
  );

  const byContentId = new Map<string, Map<string, RecordedInstructor>>();
  for (const rows of rowBatches) {
    for (const row of rows) {
      const name = normalizeInstructorDisplayName(row.name);
      const key = instructorMatchKey(name);
      if (!key) continue;

      const people = byContentId.get(row.contentId) ?? new Map<string, RecordedInstructor>();
      if (!people.has(key)) people.set(key, { name, image: sharedPicture(row.image) });
      byContentId.set(row.contentId, people);
    }
  }

  return new Map([...byContentId].map(([contentId, people]) => [contentId, [...people.values()]]));
}

/**
 * The same for the page of one piece of content, inside its "use cache". When the names can't
 * be read, the page comes without them, and is read again after a minute instead of hours: of
 * two times for the cache, Next takes the shorter one.
 */
export async function instructorsForPage(
  connection: Awaited<ReturnType<typeof createLocalMysqlConnection>>,
  contentId: string,
): Promise<RecordedInstructor[]> {
  try {
    return (await recordedInstructors(connection, [contentId])).get(contentId) ?? [];
  } catch (error) {
    // Never the error's text, which names the database's inside.
    const code = error instanceof Error && "code" in error ? error.code : null;
    console.warn(`[egghead-content] warning=names-unread ${JSON.stringify({ code })}`);
    cacheLife({ stale: 60, revalidate: 60, expire: 300 });
    return [];
  }
}

export async function instructorNamesByContentId(contentIds: readonly string[]) {
  if (contentIds.length === 0) return new Map<string, string[]>();

  const connection = await createLocalMysqlConnection();
  try {
    const recorded = await recordedInstructors(connection, contentIds);
    return new Map(
      [...recorded].map(([contentId, people]) => [contentId, people.map(({ name }) => name)]),
    );
  } finally {
    await connection.end();
  }
}
