import { createHmac } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { verifyMuxSignature } from "../../src/lib/mux-webhook-signature";
import { decideAccess } from "../../src/server/access-policy";
import { selfFetchHeaders } from "../../src/server/self-fetch";

const anon = { signedIn: false, roles: [], hasBearer: false };
const learner = { signedIn: true, roles: ["user"], hasBearer: false };
const contributor = {
  signedIn: true,
  roles: ["contributor"],
  hasBearer: false,
};
const admin = { signedIn: true, roles: ["admin"], hasBearer: false };
const bearer = { signedIn: false, roles: [], hasBearer: true };

describe("builder access gate (sec-20261121-008)", () => {
  it("closes pages and APIs to anyone without a contributor or admin role", () => {
    for (const who of [anon, learner]) {
      expect(decideAccess("/", who)).toBe("login");
      expect(decideAccess("/api/trpc/deviceVerification.verify", who)).toBe("deny");
      expect(decideAccess("/api/uploads/signed-url", who)).toBe("deny");
      expect(decideAccess("/api/mux", who)).toBe("deny");
    }
  });

  it("lets editors through", () => {
    for (const who of [contributor, admin]) {
      expect(decideAccess("/", who)).toBe("allow");
      expect(decideAccess("/api/trpc/deviceVerification.verify", who)).toBe("allow");
      expect(decideAccess("/api/uploads/signed-url", who)).toBe("allow");
    }
  });

  it("keeps sign-in and self-authenticating machine callers open", () => {
    for (const path of [
      "/login",
      "/check-your-email",
      "/api/auth/callback/egghead",
      "/oauth/token",
      "/api/inngest",
      "/api/mux/webhook",
      "/api/coursebuilder/webhook/deepgram",
      "/api/uploadthing",
      "/api/cron",
      "/_next/static/chunk.js",
      "/favicon.ico",
    ]) {
      expect(decideAccess(path, anon), path).toBe("allow");
    }
  });

  it("does not open a route because its path ends in a file extension", () => {
    expect(decideAccess("/api/tags/some-post.js", anon)).toBe("deny");
    expect(decideAccess("/api/videos/abc.css", anon)).toBe("deny");
    expect(decideAccess("/api/posts.txt", anon)).toBe("deny");
    expect(decideAccess("/some-lesson.png", anon)).toBe("login");
    expect(decideAccess("/admin/x.map", anon)).toBe("login");
  });

  it("serves every public/ file without a session", () => {
    const dir = fileURLToPath(new URL("../../public/", import.meta.url));
    for (const name of readdirSync(dir)) {
      expect(decideAccess(`/${name}`, anon), name).toBe("allow");
    }
  });

  it("opens only the coursebuilder webhook, not the rest of its router", () => {
    for (const route of [
      "refund",
      "redeem",
      "checkout",
      "create-magic-link",
      "lookup",
      "transfer",
      "session",
      "purchases",
      "srt",
    ]) {
      expect(decideAccess(`/api/coursebuilder/${route}`, anon), route).toBe(
        "deny",
      );
    }
    expect(decideAccess("/api/coursebuilder/webhook/deepgram", anon)).toBe(
      "allow",
    );
  });

  it("reserves all server actions for editors", () => {
    for (const path of [
      "/login",
      "/privacy",
      "/api/inngest",
      "/posts/x/edit",
      "/invites/abc",
      "/invites/respond",
      "/activate",
    ]) {
      expect(decideAccess(path, { ...anon, serverAction: true }), path).toBe(
        "deny",
      );
      expect(decideAccess(path, { ...learner, serverAction: true }), path).toBe(
        "deny",
      );
      expect(
        decideAccess(path, { ...contributor, serverAction: true }),
        path,
      ).toBe("allow");
    }
  });

  it("rejects all non-editor posts to former invitation paths", () => {
    for (const requester of [anon, learner]) {
      const who = { ...requester, post: true };
      for (const path of ["/invites/abc", "/invites/respond", "/invites/abc/onboarding", "/login", "/privacy", "/unsubscribed"]) {
        expect(decideAccess(path, who)).toBe("deny");
      }
      for (const path of ["/api/auth/signin", "/api/auth/signin/staff", "/api/auth/callback/staff", "/api/inngest", "/oauth/token", "/api/egghead/membership", "/api/egghead/membership-setup"]) {
        expect(decideAccess(path, who)).toBe("allow");
      }
    }
  });

  it("does not let a lookalike path ride an exemption", () => {
    expect(decideAccess("/api/inngest-evil", anon)).toBe("deny");
    expect(decideAccess("/api/muxer", anon)).toBe("deny");
    expect(decideAccess("/loginx", anon)).toBe("login");
  });

  it("passes device-token API calls to routes that check the token", () => {
    expect(decideAccess("/api/posts", bearer)).toBe("allow");
    expect(decideAccess("/api/uploads/new", bearer)).toBe("allow");
    expect(decideAccess("/api/trpc/deviceVerification.verify", bearer)).toBe("deny");
    expect(decideAccess("/posts/x/edit", bearer)).toBe("login");
    expect(decideAccess("/api/posts", { ...anon, preflight: true })).toBe(
      "allow",
    );
    expect(decideAccess("/api/trpc/x", { ...anon, preflight: true })).toBe(
      "deny",
    );
  });

  it("needs a session for device activation", () => {
    expect(decideAccess("/activate", anon)).toBe("login");
    expect(decideAccess("/activate", learner)).toBe("allow");
  });
});

describe("server self-fetch under Vercel protection", () => {
  const keys = [
    "VERCEL_AUTOMATION_BYPASS_SECRET",
    "VERCEL_URL",
    "VERCEL_BRANCH_URL",
    "VERCEL_PROJECT_PRODUCTION_URL",
  ] as const;
  const withEnv = (
    env: Partial<Record<(typeof keys)[number], string>>,
    fn: () => void,
  ) => {
    const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
      fn();
    } finally {
      for (const k of keys) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  };
  const vercel = {
    VERCEL_AUTOMATION_BYPASS_SECRET: "bypass-test",
    VERCEL_URL: "course-builder-egghead-abc123.vercel.app",
    VERCEL_PROJECT_PRODUCTION_URL: "builder.egghead.io",
  };

  it("sends the bypass secret to the deployment own hosts", () => {
    withEnv(vercel, () => {
      expect(
        selfFetchHeaders("https://builder.egghead.io/api/auth/csrf"),
      ).toEqual({
        "x-vercel-protection-bypass": "bypass-test",
      });
      expect(
        selfFetchHeaders(
          "https://course-builder-egghead-abc123.vercel.app/api/inngest",
        ),
      ).toEqual({
        "x-vercel-protection-bypass": "bypass-test",
      });
    });
  });

  it("never sends it to any other host, a bad URL, or without the secret", () => {
    withEnv(vercel, () => {
      expect(selfFetchHeaders("https://egghead.io/api/auth/csrf")).toEqual({});
      expect(
        selfFetchHeaders("https://builder.egghead.io.evil.example/x"),
      ).toEqual({});
      expect(
        selfFetchHeaders("https://evil.example/?u=builder.egghead.io"),
      ).toEqual({});
      expect(selfFetchHeaders("not a url")).toEqual({});
    });
    withEnv({ ...vercel, VERCEL_AUTOMATION_BYPASS_SECRET: undefined }, () => {
      expect(
        selfFetchHeaders("https://builder.egghead.io/api/auth/csrf"),
      ).toEqual({});
    });
  });

  it("the cron Inngest refresh uses it", () => {
    expect(read("src/app/api/cron/route.ts")).toMatch(
      /register\(url, key, selfFetchHeaders\(url\)\)/,
    );
  });
});

describe("Mux webhook signature", () => {
  const secret = "whsec_test";
  const body = '{"type":"video.asset.ready","object":{"id":"a"}}';
  const t = 1795200000;
  const sign = (b: string, ts = t) =>
    createHmac("sha256", secret).update(`${ts}.${b}`).digest("hex");

  it("accepts a valid signature and refuses forged, replayed or unsigned events", () => {
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: `t=${t},v1=${sign(body)}`,
        secret,
        nowSeconds: t + 10,
      }),
    ).toBe(true);
    expect(
      verifyMuxSignature({
        rawBody: body.replace("ready", "errored"),
        header: `t=${t},v1=${sign(body)}`,
        secret,
        nowSeconds: t,
      }),
    ).toBe(false);
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: `t=${t},v1=${sign(body)}`,
        secret,
        nowSeconds: t + 3600,
      }),
    ).toBe(false);
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: null,
        secret,
        nowSeconds: t,
      }),
    ).toBe(false);
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: `t=${t},v1=${sign(body)}`,
        secret: undefined,
        nowSeconds: t,
      }),
    ).toBe(false);
  });

  it("accepts any of several v1 values during a secret rotation", () => {
    const stale = "ab".repeat(32);
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: `t=${t},v1=${stale},v1=${sign(body)}`,
        secret,
        nowSeconds: t,
      }),
    ).toBe(true);
    expect(
      verifyMuxSignature({
        rawBody: body,
        header: `t=${t},v1=${stale}`,
        secret,
        nowSeconds: t,
      }),
    ).toBe(false);
  });
});

const src = fileURLToPath(new URL("../../src/", import.meta.url));
const read = (path: string) =>
  readFileSync(`${src}${path.replace(/^src\//, "")}`, "utf8");

/** The body of an exported function, from its declaration to the next export. */
describe("machine route guards", () => {
  it("cron refuses without a configured secret", () => {
    expect(read("src/app/api/cron/route.ts")).toMatch(/if \(!secret \|\| /);
  });

  it("upload URL minting and the Mux direct upload require an editor", () => {
    expect(read("src/app/api/uploads/signed-url/route.ts")).toMatch(
      /isContentEditorRequest\(request\)/,
    );
    expect(read("src/app/api/mux/route.ts")).toMatch(
      /isContentEditorRequest\(req\)/,
    );
    expect(read("src/app/api/mux/webhook/route.ts")).toMatch(
      /verifyMuxSignature\(/,
    );
  });
});
