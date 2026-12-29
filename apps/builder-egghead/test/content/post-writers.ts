/**
 * Every function that changes what egghead.io shows. Each has to call `refreshWeb`
 * whether or not BUILDER_CB_POSTS is on; builder-publication.test.ts saves with
 * each of them in both modes.
 */
export const TELLS_EGGHEAD = [
  "writePostUpdateToDatabase",
  "updatePostTags",
  "addTagToPost",
  "setPrimaryTagToPost",
  "removeTagFromPost",
  "updatePostInstructor",
  "addResourceToResource",
  "updateResourcePosition",
  "updateResourcePositions",
  "removePostFromCoursePost",
  "removeSection",
  "deletePostFromDatabase",
] as const;

/** Functions that write to the same tables, and why they aren't in the list above. */
export const OTHER_WRITERS: Record<string, string> = {
  // They tell egghead.io as well, in every mode, and are tested elsewhere.
  writeCourseOrder: "switchb/whole-way.test.ts checks a refresh after the order commits",
  replacePostVideo: "video-attach-authz.test.ts",
  detachVideoResourceFromPost: "video-attach-authz.test.ts",
  updateTranscriptForCaller: "sends the event that starts the job in video-web-refresh.ts",
  // Parts of a function above.
  replaceCourseBuilderTags: "updatePostTags",
  changeCourseBuilderTag: "the three tag functions",
  deleteCourseBuilderResource: "deletePostFromDatabase and removeSection",
  appendResource: "addResourceToResource",
  addLink: "appendResource and saveCourseOrder",
  moveLink: "updateResourcePosition, updateResourcePositions and saveCourseOrder",
  removeLink: "removePostFromCoursePost and saveCourseOrder",
  saveCourseOrder: "writeCourseOrder",
  savePostFields: "writePostUpdateToDatabase",
  moveTeacherCredit: "updatePostInstructor",
  // A new post is a draft.
  createCourseBuilderDraft: "a draft",
  createCorePost: "a draft",
  handleContributions: "the author of a new draft",
  updateExternalSystems: "the video of a new draft",
  createResource: "a draft",
  persistence: "changes drafts only",
  // Nothing of it is on egghead.io.
  createNewPostVersion: "only the pointer to a version",
  createEmail: "an email",
  updateEmail: "an email",
  createPrompt: "a prompt",
  updatePrompt: "a prompt",
  createImageResource: "an image",
  calendarSync: "an event",
  updateEvent: "an event",
  attachReminderEmailToEvent: "an event",
  detachReminderEmailFromEvent: "an event",
  updateReminderEmailHours: "an event",
};
