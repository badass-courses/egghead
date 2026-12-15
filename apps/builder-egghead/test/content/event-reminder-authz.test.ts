import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

/**
 * sec-20261214-041: event reminder emails go to paying purchasers, so writes
 * to an event's reminders, its emails, the event itself, and uploads into a
 * resource must check the stored row, not just the Content type. A contributor
 * passes the type-level check for anything; their rights are per createdById.
 */

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  requestIdentity: vi.fn(),
  rows: new Map<string, Record<string, unknown>>(),
  insert: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(),
  updateFields: vi.fn(),
  getEvent: vi.fn(),
  send: vi.fn(),
}));

/** Finds the row a drizzle `where` names by walking it for a known id. */
const rowFor = (where: unknown): Record<string, unknown> | undefined => {
  const seen = new Set<unknown>();
  const stack: unknown[] = [where];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string" && mocks.rows.has(node)) return mocks.rows.get(node);
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    stack.push(...Object.values(node));
  }
  return undefined;
};

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}));
vi.mock("@/server/auth", () => ({ getServerAuthSession: mocks.session }));
vi.mock("@/server/ability-for-request", () => ({ getUserAbilityForRequest: mocks.requestIdentity }));
vi.mock("@/inngest/inngest.server", () => ({ inngest: { send: mocks.send } }));
vi.mock("@/lib/posts-query", () => ({ getMinimalProductInfoWithoutUser: vi.fn() }));
vi.mock("@/lib/typesense-query", () => ({ upsertPostToTypeSense: vi.fn() }));
vi.mock("@/db", () => {
  const db = {
    query: {
      contentResource: {
        findFirst: vi.fn(async ({ where }: { where: unknown }) => rowFor(where)),
      },
      contentResourceResource: { findFirst: vi.fn(async () => undefined) },
    },
    insert: () => ({ values: mocks.insert }),
    delete: () => ({ where: mocks.delete }),
    update: () => ({ set: () => ({ where: mocks.update }) }),
    transaction: async (fn: (tx: unknown) => unknown) => fn(db),
  };
  return {
    db,
    courseBuilderAdapter: {
      updateContentResourceFields: mocks.updateFields,
      getEvent: mocks.getEvent,
    },
  };
});

import { POST as uploadNew } from "../../src/app/api/uploads/new/route";
import { updateEmail } from "../../src/lib/emails-query";
import {
  attachReminderEmailToEvent,
  createAndAttachReminderEmailToEvent,
  detachReminderEmailFromEvent,
  updateReminderEmailHours,
} from "../../src/lib/event-reminders";
import { updateEvent } from "../../src/lib/events-query";
import { EmailSchema } from "../../src/lib/emails";
import { EventSchema } from "../../src/lib/events";
import { attachVideoResourceToPost, detachVideoResourceFromPost } from "../../src/lib/video-resource-attachments";
import { eventsRouter } from "../../src/trpc/api/routers/events";
import { createCallerFactory } from "../../src/trpc/api/trpc";
import { db as mockedDb } from "@/db";

const role = (name: string) => ({
  id: name,
  name,
  description: null,
  active: true,
  createdAt: null,
  updatedAt: null,
  deletedAt: null,
});
const actor = (id: string, roleName: "admin" | "contributor") => {
  const user = {
    id,
    role: roleName,
    email: `${id}@example.invalid`,
    memberships: null,
    organizationRoles: [],
    roles: [role(roleName)],
  };
  return { user, session: { user, expires: "2099-01-01" }, ability: getAbility({ user }) };
};
const owner = actor("owner", "contributor");
const stranger = actor("someone-else", "contributor");
const admin = actor("admin-user", "admin");
type Actor = typeof owner;

const signIn = (who: Actor) => mocks.session.mockResolvedValue({ session: who.session, ability: who.ability });

const base = (id: string, type: string, createdById: string, fields: Record<string, unknown>) => ({
  id,
  type,
  createdById,
  organizationId: null,
  createdByOrganizationMembershipId: null,
  currentVersionId: null,
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
  deletedAt: null,
  fields,
});
const event = base("event_1", "event", "owner", {
  title: "Owner's live workshop",
  slug: "owners-live-workshop~abc",
  state: "published",
  visibility: "public",
});
const email = base("email_1", "email", "owner", {
  title: "Starts tomorrow",
  subject: "See you tomorrow",
  body: "Join link inside",
  slug: "starts-tomorrow~abc",
  state: "draft",
  visibility: "unlisted",
});
const strangersEmail = base("email_2", "email", "someone-else", {
  title: "Their reminder",
  subject: "Their subject",
  body: "Their body",
  slug: "their-reminder~def",
  state: "draft",
  visibility: "unlisted",
});
const post = base("post_1", "post", "owner", { title: "A lesson", slug: "a-lesson~abc" });

const anyWrite = () =>
  mocks.insert.mock.calls.length +
  mocks.delete.mock.calls.length +
  mocks.update.mock.calls.length +
  mocks.updateFields.mock.calls.length +
  mocks.send.mock.calls.length;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.clear();
  for (const row of [event, email, strangersEmail, post]) mocks.rows.set(row.id, row);
  mocks.insert.mockResolvedValue({});
  mocks.delete.mockResolvedValue({});
  mocks.update.mockResolvedValue({});
  mocks.updateFields.mockImplementation(async (x: { id: string }) => ({ ...mocks.rows.get(x.id), ...x }));
  mocks.getEvent.mockImplementation(async (id: string) => mocks.rows.get(id) ?? null);
  mocks.send.mockResolvedValue({ ids: [] });
});

const caller = (who: Actor) => {
  signIn(who);
  return createCallerFactory(eventsRouter)({
    db: mockedDb,
    session: who.session,
    ability: who.ability,
    headers: new Headers(),
  });
};

describe("reminder emails on someone else's event", () => {
  it("a contributor can't attach, detach, retime or create one", async () => {
    signIn(stranger);
    // Their own email, someone else's event: the event check refuses it.
    await expect(attachReminderEmailToEvent(event.id, strangersEmail.id, 24)).rejects.toThrow("Unauthorized");
    await expect(detachReminderEmailFromEvent(event.id, email.id)).rejects.toThrow("Unauthorized");
    await expect(updateReminderEmailHours(event.id, email.id, 2)).rejects.toThrow("Unauthorized");
    await expect(
      createAndAttachReminderEmailToEvent(event.id, {
        fields: { title: "Phish", subject: "Click here", body: "x" },
      }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("the tRPC procedures refuse it too, including the email rewrite", async () => {
    const api = caller(stranger);
    await expect(api.attachReminderEmailToEvent({ eventId: event.id, emailId: strangersEmail.id })).rejects.toThrow("Unauthorized");
    await expect(api.detachReminderEmailFromEvent({ eventId: event.id, emailId: email.id })).rejects.toThrow("Unauthorized");
    await expect(api.updateReminderEmailHours({ eventId: event.id, emailId: email.id, hoursInAdvance: 2 })).rejects.toThrow("Unauthorized");
    await expect(
      api.createAndAttachReminderEmailToEvent({
        eventId: event.id,
        input: { fields: { title: "Phish", subject: "Click here", body: "x" } },
      }),
    ).rejects.toThrow("Unauthorized");
    await expect(
      api.updateReminderEmail({
        eventId: event.id,
        emailId: email.id,
        hoursInAdvance: 2,
        fields: { title: "Starts tomorrow", subject: "New link", body: "Use this link instead" },
      }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("the event owner can't attach or rewrite an email they don't own", async () => {
    signIn(owner);
    await expect(attachReminderEmailToEvent(event.id, strangersEmail.id, 24)).rejects.toThrow("Unauthorized");
    await expect(
      caller(owner).updateReminderEmail({
        eventId: event.id,
        emailId: strangersEmail.id,
        hoursInAdvance: 2,
        fields: { title: "Their reminder", subject: "Changed", body: "Changed" },
      }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("the owner and an admin still can", async () => {
    for (const who of [owner, admin]) {
      vi.clearAllMocks();
      const api = caller(who);
      await api.attachReminderEmailToEvent({ eventId: event.id, emailId: email.id });
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ resourceOfId: event.id, resourceId: email.id }));
      await api.updateReminderEmailHours({ eventId: event.id, emailId: email.id, hoursInAdvance: 2 });
      expect(mocks.update).toHaveBeenCalledTimes(1);
      await api.updateReminderEmail({
        eventId: event.id,
        emailId: email.id,
        hoursInAdvance: 3,
        fields: { title: "Starts tomorrow", subject: "Updated", body: "Updated body" },
      });
      expect(mocks.updateFields).toHaveBeenCalledWith(
        expect.objectContaining({ id: email.id, fields: expect.objectContaining({ subject: "Updated" }) }),
      );
      await api.detachReminderEmailFromEvent({ eventId: event.id, emailId: email.id });
      expect(mocks.delete).toHaveBeenCalledTimes(1);
    }
  });
});

describe("updateEmail checks the stored email", () => {
  const rewrite = (row: typeof email) =>
    EmailSchema.parse({ ...row, resources: [], fields: { ...row.fields, body: "rewritten" } });

  it("refuses a contributor who didn't create it", async () => {
    signIn(stranger);
    await expect(updateEmail(rewrite(email))).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("refuses an existing email row that doesn't parse, and leaves it alone", async () => {
    // createdAt fails ContentResourceSchema, so the row can't be checked.
    mocks.rows.set(email.id, { ...email, createdAt: "not a date" });
    for (const who of [owner, admin, stranger]) {
      signIn(who);
      await expect(updateEmail(rewrite(email))).rejects.toThrow("Unauthorized");
    }
    expect(anyWrite()).toBe(0);
  });

  it("still updates the same row once it parses (negative control)", async () => {
    signIn(owner);
    await updateEmail(rewrite(email));
    expect(mocks.updateFields).toHaveBeenCalledWith(
      expect.objectContaining({ id: email.id, fields: expect.objectContaining({ body: "rewritten" }) }),
    );
    expect(mocks.insert).not.toHaveBeenCalled();
  });

  it("lets the owner and an admin update it", async () => {
    for (const who of [owner, admin]) {
      signIn(who);
      await updateEmail(rewrite(email));
    }
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);
  });
});

describe("updateEvent takes its verb from the caller", () => {
  const input = EventSchema.parse({ ...event, fields: { ...event.fields, title: "Renamed workshop" } });

  it("refuses a verb outside the lifecycle allowlist", async () => {
    // A server action receives whatever the client sends, whatever its type says.
    const fromTheWire: (input: unknown, action: string) => Promise<unknown> = (i, a) =>
      Reflect.apply(updateEvent, undefined, [i, a]);
    signIn(stranger);
    await expect(fromTheWire(input, "create")).rejects.toThrow("Unauthorized");
    signIn(admin);
    await expect(fromTheWire(input, "manage")).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("refuses a contributor updating someone else's event", async () => {
    signIn(stranger);
    for (const verb of ["save", "publish", "archive", "unpublish"] as const) {
      await expect(updateEvent(input, verb)).rejects.toThrow("Unauthorized");
    }
    expect(anyWrite()).toBe(0);
  });

  it("lets the owner and an admin save it", async () => {
    for (const who of [owner, admin]) {
      signIn(who);
      await updateEvent(input, "save");
    }
    expect(mocks.updateFields).toHaveBeenCalledTimes(2);
  });
});

describe("uploads/new attaches into a resource the caller can update", () => {
  const upload = (parentResourceId: string) =>
    new NextRequest("https://example.invalid/api/uploads/new", {
      method: "POST",
      headers: { Authorization: "Bearer synthetic-token", "Content-Type": "application/json" },
      body: JSON.stringify({ file: { url: "https://files.example.invalid/v.mp4", name: "v.mp4" }, metadata: { parentResourceId } }),
    });
  const as = (who: Actor) => mocks.requestIdentity.mockResolvedValue({ user: who.user, ability: who.ability, tokenId: "t" });

  it("refuses someone else's resource, or one that doesn't exist, before the upload event", async () => {
    as(stranger);
    expect((await uploadNew(upload(post.id))).status).toBe(403);
    expect((await uploadNew(upload("missing"))).status).toBe(403);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("lets the owner and an admin upload into it", async () => {
    for (const who of [owner, admin]) {
      as(who);
      expect((await uploadNew(upload(post.id))).status).toBe(200);
    }
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ parentResourceId: post.id }) }));
  });
});

describe("video attach and detach check the post", () => {
  it("refuses a contributor who didn't create the post", async () => {
    signIn(stranger);
    await expect(attachVideoResourceToPost(post.id, "video_1")).rejects.toThrow("Unauthorized");
    await expect(detachVideoResourceFromPost(post.id, "video_1")).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("lets the owner do it", async () => {
    signIn(owner);
    // attach first lists existing videos on the post; none here.
    Object.assign(mockedDb.query.contentResourceResource, { findMany: vi.fn(async () => []) });
    expect(await attachVideoResourceToPost(post.id, "video_1")).toBe(true);
    expect(await detachVideoResourceFromPost(post.id, "video_1")).toBe(true);
  });
});
