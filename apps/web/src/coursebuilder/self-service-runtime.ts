import { randomBytes } from "node:crypto";
import { getEggheadDatabase } from "../db/adapter";
import { createMysqlSelfServiceStore } from "../db/erasure-self-service";
import { isReadOnlyBeta } from "../runtime";
import { createErasureSelfService } from "./erasure-self-service";

export function getErasureSelfService() {
  if (isReadOnlyBeta()) throw new Error("Beta sign-in is disabled");
  return createErasureSelfService({
    store: createMysqlSelfServiceStore(getEggheadDatabase()),
    key: () => process.env["EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY"],
    nonce: () => randomBytes(32).toString("hex"),
  });
}
