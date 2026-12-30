// builder-publication.test.ts checks that each of these writers refreshes egghead.io.
export const TELLS_EGGHEAD = [
  "writePostUpdateToDatabase",
  "replaceCourseBuilderTags",
  "writePostInstructor",
  "deleteCourseBuilderResource",
] as const;

/** Functions that write to the same tables, and why they aren't in the list above. */
export const OTHER_WRITERS: Record<string, string> = {
  // They tell egghead.io as well and are tested elsewhere.
  writeCourseOrder: "switchb/whole-way.test.ts checks a refresh after the order commits",
  replacePostVideo: "switchb/whole-way.test.ts checks attach_video",
  storeFields: "saves a transcript and its audit in the same transaction",
  callbackAdapter: "stages the callback until saveTranscription can commit everything together",
  saveTranscription: "the handler sends the ready event for video-web-refresh.ts after commit",
  // Parts of a function above.
  addLink: "saveCourseOrder",
  moveLink: "saveCourseOrder",
  removeLink: "saveCourseOrder",
  saveCourseOrder: "writeCourseOrder",
  retireSection: "writeCourseOrder",
  savePostFields: "writePostUpdateToDatabase",
  moveTeacherCredit: "writePostInstructor",
  // A new post is a draft.
  writeNewPostToDatabase: "a draft",
  persistence: "changes drafts only",
  // Nothing of it is on egghead.io.
  createNewPostVersion: "only the pointer to a version",
  calendarSync: "an event",
};
