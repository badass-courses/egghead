import { runContent } from "./content-client";

process.exitCode = await runContent(process.argv.slice(2), console.log, console.error);
