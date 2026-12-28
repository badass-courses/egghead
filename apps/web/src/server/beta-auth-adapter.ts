import type { Adapter } from "@auth/core/adapters";
import {
  normalizeSuppressionEmail,
  type SuppressionCheck,
} from "@egghead/core/erasure-suppression";
import { sessionReadFailed, type SessionReadFailure } from "../coursebuilder/session-read";

type AuthBoundary = {
  assertConfigured: () => void;
  isSuppressed: SuppressionCheck;
};
const unavailable = "Required auth storage operation is unavailable";

/**
 * The opted-in beta capability always refuses erased identities, independently
 * of the older optional registration flag. It never lifts a tombstone. Storage
 * is lazy so a refused auth configuration does not crash public module imports.
 */
export function createBetaAuthAdapter(storage: () => Adapter, boundary: AuthBoundary): Adapter {
  async function assertIdentity(email: string) {
    boundary.assertConfigured();
    if (await boundary.isSuppressed(email)) {
      throw new Error("erasure_suppression: identity operation refused");
    }
  }
  async function assertToken(identifier: string) {
    boundary.assertConfigured();
    if (await boundary.isSuppressed(identifier)) {
      throw new Error("erasure_suppression: verification refused");
    }
  }
  async function emailUser(adapter: Adapter, email: string) {
    await assertIdentity(email);
    if (!adapter.getUserByEmail) throw new Error(unavailable);
    const user = await adapter.getUserByEmail(email);
    if (user) {
      await assertIdentity(user.email);
      if (normalizeSuppressionEmail(email) !== normalizeSuppressionEmail(user.email)) {
        throw new Error("Auth email lookup resolved a different identity");
      }
    }
    return user;
  }
  async function storedUser(adapter: Adapter, id: string) {
    boundary.assertConfigured();
    if (!adapter.getUser) throw new Error(unavailable);
    const user = await adapter.getUser(id);
    if (!user) throw new Error("Auth user not found");
    await assertIdentity(user.email);
    return user;
  }
  async function readSession(token: string) {
    // The step that is running names a failure, so its error is never looked at.
    let step: SessionReadFailure = "key";
    try {
      boundary.assertConfigured();
      step = "other";
      const adapter = storage();
      if (!adapter.getSessionAndUser) throw new Error(unavailable);
      step = "database";
      const found = await adapter.getSessionAndUser(token);
      // Only a session that isn't there, or a tombstone, is proved to be nobody's.
      if (!found || (await boundary.isSuppressed(found.user.email))) return null;
      return found;
    } catch {
      // A missing key or an unavailable check is not a proved session either.
      // Do not revoke/delete a row, update a profile, or lift suppression here.
      sessionReadFailed(step);
      return null;
    }
  }

  return {
    async createUser() {
      boundary.assertConfigured();
      throw new Error("New beta accounts are closed");
    },
    async getUser(id) {
      boundary.assertConfigured();
      const adapter = storage();
      if (!adapter.getUser) throw new Error(unavailable);
      const user = await adapter.getUser(id);
      if (user) await assertIdentity(user.email);
      return user;
    },
    async getUserByEmail(email) {
      boundary.assertConfigured();
      return emailUser(storage(), email);
    },
    async getUserByAccount(account) {
      boundary.assertConfigured();
      const adapter = storage();
      if (!adapter.getUserByAccount) throw new Error(unavailable);
      const user = await adapter.getUserByAccount(account);
      if (user) await assertIdentity(user.email);
      return user;
    },
    async getAccount(id, provider) {
      boundary.assertConfigured();
      const adapter = storage();
      if (!adapter.getAccount) throw new Error(unavailable);
      const account = await adapter.getAccount(id, provider);
      if (account) await storedUser(adapter, account.userId);
      return account;
    },
    async updateUser(user) {
      boundary.assertConfigured();
      if (Object.keys(user).some((key) => key !== "id" && key !== "emailVerified")) {
        throw new Error("Beta auth cannot update profiles");
      }
      const adapter = storage();
      const existing = await storedUser(adapter, user.id);
      if (user.emailVerified !== undefined) {
        if (!adapter.updateUser) throw new Error(unavailable);
        return adapter.updateUser({ id: user.id, emailVerified: user.emailVerified });
      }
      return existing;
    },
    async linkAccount(account) {
      boundary.assertConfigured();
      const adapter = storage();
      await storedUser(adapter, account.userId);
      if (!adapter.linkAccount) throw new Error(unavailable);
      await adapter.linkAccount(account);
    },
    async createSession(session) {
      boundary.assertConfigured();
      const adapter = storage();
      await storedUser(adapter, session.userId);
      if (!adapter.createSession) throw new Error(unavailable);
      return adapter.createSession(session);
    },
    getSessionAndUser: readSession,
    async updateSession(session) {
      if (!(await readSession(session.sessionToken))) return null;
      boundary.assertConfigured();
      const adapter = storage();
      if (!adapter.updateSession) throw new Error(unavailable);
      return adapter.updateSession(session);
    },
    async deleteSession(token) {
      boundary.assertConfigured();
      const adapter = storage();
      if (!adapter.deleteSession) throw new Error(unavailable);
      await adapter.deleteSession(token);
    },
    async createVerificationToken(token) {
      await assertToken(token.identifier);
      const adapter = storage();
      // Acknowledge unknown addresses like a normal request, but persist no
      // token. The provider independently refuses delivery without a user.
      if (!(await emailUser(adapter, token.identifier))) return token;
      if (!adapter.createVerificationToken) throw new Error(unavailable);
      return adapter.createVerificationToken(token);
    },
    async useVerificationToken(token) {
      await assertToken(token.identifier);
      const adapter = storage();
      if (!(await emailUser(adapter, token.identifier))) return null;
      if (!adapter.useVerificationToken) throw new Error(unavailable);
      return adapter.useVerificationToken(token);
    },
  };
}
