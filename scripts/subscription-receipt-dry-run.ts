import { dryRunReceipts } from "../apps/web/src/subscriptions/receipt/dry-run";
import { renewalReadDependencies } from "../apps/web/src/subscriptions/renewal/runtime";

async function main() {
  if (process.argv.length > 2) throw new Error("Expected no arguments");
  const runtime = await renewalReadDependencies(process.env);
  try {
    const { problems, ...result } = await dryRunReceipts(
      {
        running: runtime.running,
        recipient: (id, customerId) => runtime.deps.recipient(id, customerId),
        suppressed: runtime.suppressed,
      },
      Math.floor(Date.now() / 1000),
    );
    console.info(JSON.stringify({ mode: "dry-run", journal: "not-checked", ...result, problems }));
    if (problems.length > 0) process.exitCode = 2;
  } finally {
    await runtime.close();
  }
}
main().catch(() => {
  console.error(JSON.stringify({ name: "subscription.receipt.dry-run.failed" }));
  process.exitCode = 1;
});
