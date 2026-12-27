// Courses that egghead once listed and that live on their own sites. Their old
// egghead addresses go to the course's home page.
//
// Match whole slugs only. "welcome-to-epic-react-1044" and
// "testing-javascript-workshop-overview-fd24" are courses with their own pages
// here, so they must stay off this list.
const EPIC_REACT = [
  "build-an-epic-react-app-ceee",
  "epic-react-01-react-fundamentals-e43e",
  "epic-react-02-react-hooks-2ab1",
  "epic-react-03-advanced-react-hooks-5c14",
  "epic-react-04-advanced-react-patterns-36ac",
  "epic-react-05-react-performance-8eec",
  "epic-react-06-testing-react-apps-90e6",
  "epic-react-07-react-suspense-c0da",
  "epic-react-basic-5c01",
  "epic-react-expert-interviews-c3b3",
  "epic-react-pro-e28f",
  "epic-react-standard-1a45",
];

const TESTING_JAVASCRIPT = [
  "basic-testing",
  "configure-jest-for-testing-javascript-applications-5fc9",
  "full-testing",
  "fundamentals-of-testing-in-javascript-2c8a",
  "install-configure-and-script-cypress-for-javascript-web-applications-fca9",
  "javascript-mocking-fundamentals-8442",
  "pro-testing",
  "standard-testing",
  "static-analysis-testing-javascript-applications-6c9c",
  "test-node-js-backends-1f90",
  "test-react-components-with-jest-and-react-testing-library-72cf",
  "testing-javascript-interviews-bonus-de29",
  "use-dom-testing-library-to-test-any-js-framework-ae28",
  "v1-configure-jest-for-testing-javascript-applications",
  "v1-install-configure-and-script-cypress-for-javascript-web-applications",
  "v1-static-analysis-testing-javascript-applications",
  "v1-test-react-components-with-jest-and-react-testing-library",
  // Slugs the courses above used before they were renamed.
  "configure-jest-for-real-world-applications",
  "configure-jest-for-testing-javascript-applications",
  "configure-jest-for-testing-javascript-applications-b3674a",
  "configure-jest-for-testing-javascript-applications-b76e2d",
  "fundamentals-of-testing-in-javascript",
  "install-configure-and-script-cypress-for-javascript-web-applications",
  "install-configure-and-script-cypress-for-javascript-web-applications-8184",
  "install-configure-and-script-cypress-for-javascript-web-applications-8e3c7b",
  "install-configure-and-script-cypress-for-javascript-web-applications-b5ee43",
  "javascript-mocking-fundamentals",
  "standard-testing-3e1907d4",
  "static-analysis-testing-javascript-applications",
  "static-analysis-testing-javascript-applications-71c1",
  "static-analysis-testing-javascript-applications-cb1920",
  "static-analysis-testing-javascript-applications-e4fe7e",
  "test-node-js-backends",
  "test-react-components-with-jest-and-react-testing-library",
  "test-react-components-with-jest-and-react-testing-library-0bbe87",
  "test-react-components-with-jest-and-react-testing-library-25e979",
  "test-react-components-with-jest-and-react-testing-library-30af",
  "test-react-components-with-jest-and-react-testing-library-82bd",
  "testing-javascript-interviews-bonus",
  "use-dom-testing-library-to-test-any-js-framework",
  "use-jest-dom-testing-library-jest-dom-and-react-testing-library-to-test-react",
  "v1-configure-jest-for-testing-javascript-applications-9c8addb8",
  "v1-fundamentals-of-testing-in-javascript",
  "v1-install-configure-and-script-cypress-for-javascript-web-applications-6c6df47b",
  "v1-static-analysis-testing-javascript-applications-e8e003c0",
  "v1-test-react-components-with-jest-and-react-testing-library-c4190642",
  "v2-configure-jest-for-testing-javascript-applications",
  "v2-install-configure-and-script-cypress-for-javascript-web-applications",
  "v2-static-analysis-testing-javascript-applications",
  "v2-test-react-components-with-jest-and-react-testing-library",
];

// Two Epic React lessons. The others that were public have pages here.
const EPIC_REACT_LESSONS = ["egghead-er-02-00-01-react-hooks-welcome", "egghead-er-03-04-01-intro"];

// The www addresses answer directly. The bare domains redirect to them.
const EPIC_REACT_HOME = "https://www.epicreact.dev/";
const TESTING_JAVASCRIPT_HOME = "https://www.testingjavascript.com/";

export const COURSE_HOME_LINKS: ReadonlyMap<string, string> = new Map([
  ...EPIC_REACT.map((slug) => [`/courses/${slug}`, EPIC_REACT_HOME] as const),
  ...EPIC_REACT_LESSONS.map((slug) => [`/lessons/${slug}`, EPIC_REACT_HOME] as const),
  ...TESTING_JAVASCRIPT.map((slug) => [`/courses/${slug}`, TESTING_JAVASCRIPT_HOME] as const),
]);
