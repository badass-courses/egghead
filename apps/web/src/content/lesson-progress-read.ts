import { io } from "next/cache";
import { logger } from "@coursebuilder/utils/logger";
import { isEggheadFreeMode } from "../free-mode";

import { getCurrentUser } from "../coursebuilder/current-user";
import {
  hasLessonsToSaveFor,
  readAnonymousCompletedLessonIds,
} from "../progress/anonymous-lesson-progress";
import { readCompletedResourceIdsForUser } from "../progress/resource-progress";
import { isReadOnlyBeta } from "../runtime";

export type LessonProgressSnapshot = {
  initialCompletedLessonIds: string[];
  isAuthenticated: boolean;
  freeMode: boolean;
  /** This browser still holds lessons its member watched signed out. */
  hasLessonsToSave: boolean;
};

export async function getLessonProgressSnapshot(
  resourceIds: readonly string[],
): Promise<LessonProgressSnapshot> {
  const freeMode = isEggheadFreeMode();
  // Session lookup uses request-specific randomness. Full prefetches are requests too.
  await io();
  const user = await getCurrentUser();

  if (!user?.id) {
    const requestedResourceIds = new Set(resourceIds);
    const anonymousCompletedLessonIds = await readAnonymousCompletedLessonIds();

    return {
      initialCompletedLessonIds: anonymousCompletedLessonIds.filter((resourceId) =>
        requestedResourceIds.has(resourceId),
      ),
      isAuthenticated: false,
      freeMode,
      hasLessonsToSave: false,
    };
  }

  const hasLessonsToSave = !isReadOnlyBeta() && (await hasLessonsToSaveFor(user.id));

  try {
    return {
      initialCompletedLessonIds: await readCompletedResourceIdsForUser({
        userId: user.id,
        resourceIds,
      }),
      isAuthenticated: true,
      freeMode,
      hasLessonsToSave,
    };
  } catch (error) {
    logger.error(
      error instanceof Error ? error : new Error("Unknown lesson progress read failure"),
      { operation: "readLessonProgressSnapshot" },
    );

    return {
      initialCompletedLessonIds: [],
      isAuthenticated: true,
      freeMode,
      hasLessonsToSave,
    };
  }
}
