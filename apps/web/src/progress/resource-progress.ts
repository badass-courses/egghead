import type { ResultSetHeader, RowDataPacket } from "mysql2";

import { createLocalMysqlConnection, getEggheadMysqlPool } from "../db/local-docker";
import type { LessonProgressSource } from "./lesson-progress-sources";
import { progressTransaction } from "./progress-writer";

type ResourceProgressRow = RowDataPacket & {
  userId: string;
  resourceId: string;
  completedAt: Date | null;
  fields: unknown;
};

type CompletedResourceProgressRow = RowDataPacket & {
  resourceId: string;
};

export type ResourceProgressState = {
  exists: boolean;
  completed: boolean;
  completedAt: string | null;
  source: string | null;
};

export type AnonymousProgressState = {
  userProgressCreated: false;
  anonymousStateSeparated: true;
  completionFaked: false;
  signInRequired: true;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fieldsFromJson(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (isRecord(value)) return value;

  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  return {};
}

function progressState(row: Partial<ResourceProgressRow> | undefined): ResourceProgressState {
  if (!row) {
    return {
      exists: false,
      completed: false,
      completedAt: null,
      source: null,
    };
  }

  const fields = fieldsFromJson(row.fields);
  const sourceValue = fields["source"];
  const source = typeof sourceValue === "string" ? sourceValue : null;

  return {
    exists: true,
    completed: Boolean(row.completedAt),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    source,
  };
}

export async function ensureLocalResourceProgressTable() {
  const connection = await createLocalMysqlConnection();

  try {
    await connection.execute(`
      CREATE TABLE IF NOT EXISTS egghead_ResourceProgress (
        userId varchar(255) NOT NULL,
        resourceId varchar(255) NOT NULL,
        completedAt timestamp(3) NULL DEFAULT NULL,
        fields json DEFAULT NULL,
        createdAt timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updatedAt timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (userId, resourceId),
        KEY userId_idx (userId),
        KEY resourceId_idx (resourceId),
        KEY completedAt_idx (completedAt)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    return {
      ok: true,
      table: "egghead_ResourceProgress",
      localDockerOnly: true,
    };
  } finally {
    await connection.end();
  }
}

export async function readResourceProgress(input: {
  userId: string;
  resourceId: string;
}): Promise<ResourceProgressState> {
  const connection = await createLocalMysqlConnection();

  try {
    const [rows] = await connection.execute<ResourceProgressRow[]>(
      `
        SELECT userId, resourceId, completedAt, fields
        FROM egghead_ResourceProgress
        WHERE userId = ?
          AND resourceId = ?
        LIMIT 1
      `,
      [input.userId, input.resourceId],
    );

    return progressState(rows[0]);
  } finally {
    await connection.end();
  }
}

export async function readCompletedResourceIdsForUser(input: {
  userId: string;
  resourceIds: readonly string[];
}): Promise<string[]> {
  const resourceIds = [...new Set(input.resourceIds.filter(Boolean))];
  if (resourceIds.length === 0) return [];

  const placeholders = resourceIds.map(() => "?").join(", ");
  const [rows] = await getEggheadMysqlPool().execute<CompletedResourceProgressRow[]>(
    `
      SELECT resourceId
      FROM egghead_ResourceProgress
      WHERE userId = ?
        AND completedAt IS NOT NULL
        AND resourceId IN (${placeholders})
      ORDER BY resourceId ASC
    `,
    [input.userId, ...resourceIds],
  );

  return rows.map((row) => row.resourceId);
}

export async function seedResourceProgress(input: {
  userId: string;
  resourceId: string;
  completedAt: Date | null;
  source: string;
}) {
  const connection = await createLocalMysqlConnection();

  try {
    const [result] = await connection.execute<ResultSetHeader>(
      `
        INSERT INTO egghead_ResourceProgress
          (userId, resourceId, completedAt, fields, createdAt, updatedAt)
        VALUES (?, ?, ?, CAST(? AS JSON), CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE
          completedAt = VALUES(completedAt),
          fields = VALUES(fields),
          updatedAt = CURRENT_TIMESTAMP(3)
      `,
      [
        input.userId,
        input.resourceId,
        input.completedAt,
        JSON.stringify({
          source: input.source,
          localOnly: true,
        }),
      ],
    );

    return {
      affectedRows: result.affectedRows,
      state: await readResourceProgress(input),
    };
  } finally {
    await connection.end();
  }
}

export async function completeResourceForUser(input: {
  userId: string;
  resourceId: string;
  source: string;
}) {
  const { userId, resourceId } = input;
  const fields = JSON.stringify({ source: input.source, localOnly: true });
  return progressTransaction(async ({ read, write }) => {
    const affectedRows = await write("complete", [userId, resourceId, fields]);
    const [row] = await read("row", [userId, resourceId]);
    return { affectedRows, state: progressState(row) };
  });
}

/** Complete only the resources this member has no row for. Finished or taken
 * back, what they already have is newer or their own choice, so it stays.
 * `finishedAt` is when each was finished. `updatedAt` stays the time of saving.
 */
export async function completeNewResourcesForUser(input: {
  userId: string;
  resources: ReadonlyArray<{ resourceId: string; finishedAt: Date }>;
  source: string;
}) {
  // In one order, so two saves of the same lessons rarely wait on each other.
  const resources = input.resources.toSorted((a, b) => (a.resourceId < b.resourceId ? -1 : 1));
  const fields = JSON.stringify({ source: input.source, localOnly: true });
  return progressTransaction(async ({ write }) => {
    await Promise.all(
      resources.map(({ resourceId, finishedAt }) =>
        write("completeIfNew", [input.userId, resourceId, String(finishedAt.getTime()), fields]),
      ),
    );
  });
}

/**
 * A learner's own un-complete. `source` is limited to `LESSON_PROGRESS_SOURCES`,
 * the sources the Rails progress import treats as explicit learner decisions,
 * so a new un-complete path must be added there and the import sees it.
 */
export async function uncompleteResourceForUser(input: {
  userId: string;
  resourceId: string;
  source: LessonProgressSource;
}) {
  const { userId, resourceId } = input;
  const fields = JSON.stringify({ source: input.source, localOnly: true });
  return progressTransaction(async ({ read, write }) => {
    const affectedRows = await write("uncomplete", [fields, userId, resourceId]);
    const [row] = await read("row", [userId, resourceId]);
    return { affectedRows, state: progressState(row) };
  });
}

export function anonymousProgressState(): AnonymousProgressState {
  return {
    userProgressCreated: false,
    anonymousStateSeparated: true,
    completionFaked: false,
    signInRequired: true,
  };
}
