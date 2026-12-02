import { runCli } from "../../erasure-cb-pass";
import { fixtureConnect } from "./connection";
import { errorCode } from "../../erasure-cb-evidence";
runCli(process.argv.slice(2), process.env, {
  connect: fixtureConnect,
  ...(process.env["ERASURE_TEST_GUARD_REPO"]
    ? { repoDir: process.env["ERASURE_TEST_GUARD_REPO"] }
    : {}),
})
  .then((code) => {
    process.exitCode = code;
    return code;
  })
  .catch((error: unknown) => {
    console.error(JSON.stringify({ event: "erasure_cb_pass_failed", code: errorCode(error) }));
    process.exitCode = 1;
  });
