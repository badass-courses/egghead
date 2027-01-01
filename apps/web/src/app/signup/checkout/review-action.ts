"use server";

import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { z } from "zod";
import { isEggheadFreeMode } from "../../../free-mode";
import { signupCheckoutReview } from "./review";

const querySchema = z
  .record(z.string(), z.union([z.string(), z.array(z.string())]).optional())
  .catch({});

/** The checkout page's review for a link whose code is behind the `#`. Like opening the page,
 * it reads and never uses the link up. */
export async function reviewSignupLink(code: unknown, query: unknown): Promise<ReactNode> {
  if (isEggheadFreeMode()) redirect("/courses", "replace");
  return signupCheckoutReview(querySchema.parse(query), typeof code === "string" ? code : null);
}
