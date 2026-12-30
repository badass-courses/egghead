import { runTypesenseIndex, StagingError } from "../apps/web/src/content/typesense-rebuild";

try {
  console.log(JSON.stringify(await runTypesenseIndex(process.argv.slice(2))));
} catch (error) {
  // SDK exceptions can contain request headers and rejected documents.
  console.error(error instanceof StagingError ? error.message : "Typesense staging failed.");
  process.exitCode = 1;
}
