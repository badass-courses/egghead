/**
 * Every function that changes what egghead.io shows. Each has to call `refreshWeb`
 * whether or not BUILDER_CB_POSTS is on; builder-publication.test.ts saves with
 * each of them in both modes.
 */
export const TELLS_EGGHEAD = [
  "writePostUpdateToDatabase",
  "updatePostTags",
  "writePostInstructor",
  "deletePostFromDatabase",
] as const;

/** Functions that write to the same tables, and why they aren't in the list above. */
export const OTHER_WRITERS: Record<string, string> = {
  // They tell egghead.io as well, in every mode, and are tested elsewhere.
  writeCourseOrder: "switchb/whole-way.test.ts checks a refresh after the order commits",
  replacePostVideo: "switchb/whole-way.test.ts checks attach_video",
  storeFields: "saves a transcript and its audit in the same transaction",
  callbackAdapter: "stages the callback until saveTranscription can commit everything together",
  saveTranscription: "the handler sends the ready event for video-web-refresh.ts after commit",
  // Parts of a function above.
  replaceCourseBuilderTags: "updatePostTags",
  deleteCourseBuilderResource: "deletePostFromDatabase",
  addLink: "saveCourseOrder",
  moveLink: "saveCourseOrder",
  removeLink: "saveCourseOrder",
  saveCourseOrder: "writeCourseOrder",
  retireSection: "writeCourseOrder",
  savePostFields: "writePostUpdateToDatabase",
  moveTeacherCredit: "writePostInstructor",
  // A new post is a draft.
  createCourseBuilderDraft: "a draft",
  createCorePost: "a draft",
  handleContributions: "the author of a new draft",
  updateExternalSystems: "the video of a new draft",
  persistence: "changes drafts only",
  // Nothing of it is on egghead.io.
  createNewPostVersion: "only the pointer to a version",
  calendarSync: "an event",
};
