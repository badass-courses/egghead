import NextCourseBuilder, { type NextCourseBuilderConfig } from "@coursebuilder/next";
import { getCourseBuilderAdapter } from "../db/adapter";
import { getEnv } from "../env";
import { getAuthSecret } from "./auth-secret";
import { getCurrentUser } from "./current-user";
import { inngest } from "../inngest/client";
import { getStripeProvider } from "./stripe-provider";

const stripeProvider = getStripeProvider();
const sdkAuthSecret = getAuthSecret();

export const courseBuilderConfig = {
  baseUrl: getEnv("COURSEBUILDER_URL") ?? getEnv("NEXT_PUBLIC_APP_URL") ?? "http://localhost:3008",
  basePath: "/api/coursebuilder",
  adapter: getCourseBuilderAdapter(),
  providers: stripeProvider ? [stripeProvider] : [],
  inngest,
  getCurrentUser: async () => {
    const user = await getCurrentUser();
    if (!user) return null;
    return {
      ...user,
      email: user.email ?? "",
      memberships: null,
      roles: [],
      organizationRoles: [],
    };
  },
  // The SDK contract needs only the shared secret. Never hand its generic
  // producers the Auth.js access adapter or private requested-link callbacks.
  authConfig: sdkAuthSecret ? { secret: sdkAuthSecret } : {},
  callbacks: {
    session: async (request) => ({
      ...request,
      user: await getCurrentUser(),
    }),
  },
} satisfies NextCourseBuilderConfig;

export const { handlers, coursebuilder } = NextCourseBuilder(courseBuilderConfig);
