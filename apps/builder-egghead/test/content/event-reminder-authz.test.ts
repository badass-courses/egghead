import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getAbility } from "../../src/ability";

/**
 * sec-20261214-041: event reminder emails go to paying purchasers, so writes
 * to an event's reminders, its emails, the event itself, and uploads into a
 * resource must check the stored row, not just the Content type. A contributor
 * passes the type-level check for anything; their rights are per createdById.
 */

type Link = { resourceOfId: string; resourceId: string; metadata: Record<string, unknown> };

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  requestIdentity: vi.fn(),
  rows: new Map<string, Record<string, unknown>>(),
  links: [] as Array<{ resourceOfId: string; resourceId: string; metadata: Record<string, unknown> }>,
  insert: vi.fn(),
  delete: vi.fn(),
  update: vi.fn(),
  updateFields: vi.fn(),
  getEvent: vi.fn(),
  send: vi.fn(),
}));

/** Every string inside a drizzle `where`, found by walking it. */
const stringsIn = (where: unknown): Set<string> => {
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const stack: unknown[] = [where];
  while (stack.length) {
    const node = stack.pop();
    if (typeof node === "string") found.add(node);
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    stack.push(...Object.values(node));
  }
  return found;
};
const rowFor = (where: unknown) => {
  for (const s of stringsIn(where)) if (mocks.rows.has(s)) return mocks.rows.get(s);
  return undefined;
};
/** Links whose attached resource (the email) the `where` names. */
const linksFor = (where: unknown) => {
  const named = stringsIn(where);
  return mocks.links.filter((link) => named.has(link.resourceId));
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
vi.mock("@/lib/posts/read", () => ({ getMinimalProductInfoWithoutUser: vi.fn() }));
vi.mock("@/lib/typesense-query", () => ({ upsertPostToTypeSense: vi.fn() }));
vi.mock("@/db", () => {
  const db = {
    query: {
      contentResource: {
        findFirst: vi.fn(async ({ where }: { where: unknown }) => rowFor(where)),
      },
      contentResourceResource: {
        findFirst: vi.fn(async () => undefined),
        findMany: vi.fn(async ({ where }: { where: unknown }) => linksFor(where)),
      },
    },
    insert: () => ({
      values: async (values: Record<string, unknown>) => {
        mocks.insert(values);
        // createEmail inserts the row and then reads it back.
        if (values.type === "email" && typeof values.id === "string") {
          mocks.rows.set(values.id, {
            organizationId: null,
            createdByOrganizationMembershipId: null,
            currentVersionId: null,
            createdAt: new Date("2026-01-02"),
            updatedAt: new Date("2026-01-02"),
            deletedAt: null,
            ...values,
          });
        }
        return {};
      },
    }),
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
const eventFields = (title: string, slug: string) => ({ title, slug, state: "published", visibility: "public" });
const emailFields = (title: string, slug: string) => ({
  title,
  subject: `${title} subject`,
  body: `${title} body`,
  slug,
  state: "draft",
  visibility: "unlisted",
});
// The owner's event and email.
const event = base("event_1", "event", "owner", eventFields("Owner's live workshop", "owners-live-workshop~abc"));
const email = base("email_1", "email", "owner", emailFields("Starts tomorrow", "starts-tomorrow~abc"));
// Another contributor's own event and email.
const strangersEvent = base("event_3", "event", "someone-else", eventFields("Their workshop", "their-workshop~ghi"));
const strangersEmail = base("email_2", "email", "someone-else", emailFields("Their reminder", "their-reminder~def"));
const post = base("post_1", "post", "owner", { title: "A lesson", slug: "a-lesson~abc" });
// The owner's uploaded video (the upload pipeline stamps the uploader).
const video = base("video_1", "videoResource", "owner", {});

const reminder = (eventId: string, emailId: string): Link => ({
  resourceOfId: eventId,
  resourceId: emailId,
  metadata: { type: "event-reminder", hoursInAdvance: 24 },
});

const anyWrite = () =>
  mocks.insert.mock.calls.length +
  mocks.delete.mock.calls.length +
  mocks.update.mock.calls.length +
  mocks.updateFields.mock.calls.length +
  mocks.send.mock.calls.length;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rows.clear();
  for (const row of [event, email, strangersEvent, strangersEmail, post, video]) mocks.rows.set(row.id, row);
  mocks.links.length = 0;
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

describe("reading reminder emails", () => {
  const read = (session: Actor["session"] | null, ability: Actor["ability"]) => {
    const api = createCallerFactory(eventsRouter)({
      db: mockedDb,
      session: session ?? { user: null, expires: "" },
      ability,
      headers: new Headers(),
    });
    return [
      api.getEventReminderEmail({ eventId: "event_1" }),
      api.getEventReminderEmails({ eventId: "event_1" }),
      api.getAllReminderEmails(),
    ];
  };
  it("needs an editor", async () => {
    const reader = { ...owner.user, role: "user" as const, roles: [] };
    const signedOut = read(null, getAbility({}));
    const noRole = read({ ...owner.session, user: reader }, getAbility({ user: reader }));
    await Promise.all([
      ...signedOut.map((call) => expect(call).rejects.toMatchObject({ code: "UNAUTHORIZED" })),
      ...noRole.map((call) => expect(call).rejects.toMatchObject({ code: "FORBIDDEN" })),
    ]);
  });
  it("answers an editor", async () => {
    const answers = await Promise.all(read(owner.session, owner.ability));
    expect(answers).toEqual([null, [], { emails: [], refs: [] }]);
  });
});

const newReminder = { fields: { title: "Phish", subject: "Click here", body: "x" } };
const rewriteFields = { title: "Starts tomorrow", subject: "New link", body: "Use this link instead" };

describe("each reminder writer refuses a contributor on someone else's event", () => {
  it("attach", async () => {
    signIn(stranger);
    // Their own email, someone else's event: the event check refuses it.
    await expect(attachReminderEmailToEvent(event.id, strangersEmail.id, 24)).rejects.toThrow("Unauthorized");
    await expect(
      caller(stranger).attachReminderEmailToEvent({ eventId: event.id, emailId: strangersEmail.id }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("detach", async () => {
    signIn(stranger);
    await expect(detachReminderEmailFromEvent(event.id, email.id)).rejects.toThrow("Unauthorized");
    await expect(
      caller(stranger).detachReminderEmailFromEvent({ eventId: event.id, emailId: email.id }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("retime", async () => {
    signIn(stranger);
    await expect(updateReminderEmailHours(event.id, email.id, 2)).rejects.toThrow("Unauthorized");
    await expect(
      caller(stranger).updateReminderEmailHours({ eventId: event.id, emailId: email.id, hoursInAdvance: 2 }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("create-and-attach, refused before the email is created", async () => {
    signIn(stranger);
    await expect(createAndAttachReminderEmailToEvent(event.id, newReminder)).rejects.toThrow("Unauthorized");
    await expect(
      caller(stranger).createAndAttachReminderEmailToEvent({ eventId: event.id, input: newReminder }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("rewrite", async () => {
    mocks.links.push(reminder(event.id, email.id));
    await expect(
      caller(stranger).updateReminderEmail({
        eventId: event.id,
        emailId: email.id,
        hoursInAdvance: 2,
        fields: rewriteFields,
      }),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });
});

describe("the event owner can't attach or rewrite an email they don't own", () => {
  it("attach", async () => {
    signIn(owner);
    await expect(attachReminderEmailToEvent(event.id, strangersEmail.id, 24)).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("rewrite", async () => {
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
});

describe("rewriting an email checks every event it's attached to", () => {
  // An admin attached the contributor's own email to the owner's event, as
  // well as to the contributor's own event.
  beforeEach(() => {
    mocks.links.push(reminder(event.id, strangersEmail.id), reminder(strangersEvent.id, strangersEmail.id));
  });
  const rewrite = { emailId: strangersEmail.id, hoursInAdvance: 2, fields: rewriteFields };

  it("refuses the email's own author through the tRPC rewrite, even via their own event", async () => {
    await expect(caller(stranger).updateReminderEmail({ ...rewrite, eventId: strangersEvent.id })).rejects.toThrow(
      "Unauthorized",
    );
    expect(anyWrite()).toBe(0);
  });

  it("refuses the email's own author through updateEmail", async () => {
    signIn(stranger);
    await expect(
      updateEmail(EmailSchema.parse({ ...strangersEmail, resources: [], fields: { ...strangersEmail.fields, body: "x" } })),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("lets an admin rewrite it", async () => {
    await caller(admin).updateReminderEmail({ ...rewrite, eventId: event.id });
    expect(mocks.updateFields).toHaveBeenCalledWith(
      expect.objectContaining({ id: strangersEmail.id, fields: expect.objectContaining({ subject: "New link" }) }),
    );
  });

  it("lets the author rewrite it once every attached event is theirs", async () => {
    mocks.links.splice(0, mocks.links.length, reminder(strangersEvent.id, strangersEmail.id));
    await caller(stranger).updateReminderEmail({ ...rewrite, eventId: strangersEvent.id });
    expect(mocks.updateFields).toHaveBeenCalledWith(
      expect.objectContaining({ id: strangersEmail.id, fields: expect.objectContaining({ subject: "New link" }) }),
    );
  });

  it("refuses when an attached event row doesn't parse", async () => {
    mocks.links.splice(0, mocks.links.length, reminder(strangersEvent.id, strangersEmail.id));
    mocks.rows.set(strangersEvent.id, { ...strangersEvent, createdAt: "not a date" });
    signIn(stranger);
    await expect(
      updateEmail(EmailSchema.parse({ ...strangersEmail, resources: [], fields: { ...strangersEmail.fields, body: "x" } })),
    ).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });
});

describe("the owner and an admin can still use every writer", () => {
  for (const [label, who] of [
    ["owner", owner],
    ["admin", admin],
  ] as const) {
    it(`${label}: attach, retime, rewrite, detach`, async () => {
      mocks.links.push(reminder(event.id, email.id));
      const api = caller(who);
      await api.attachReminderEmailToEvent({ eventId: event.id, emailId: email.id });
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ resourceOfId: event.id, resourceId: email.id }));
      await api.updateReminderEmailHours({ eventId: event.id, emailId: email.id, hoursInAdvance: 2 });
      expect(mocks.update).toHaveBeenCalledTimes(1);
      await api.updateReminderEmail({ eventId: event.id, emailId: email.id, hoursInAdvance: 3, fields: rewriteFields });
      expect(mocks.updateFields).toHaveBeenCalledWith(
        expect.objectContaining({ id: email.id, fields: expect.objectContaining({ subject: "New link" }) }),
      );
      await api.detachReminderEmailFromEvent({ eventId: event.id, emailId: email.id });
      expect(mocks.delete).toHaveBeenCalledTimes(1);
    });

    it(`${label}: create-and-attach`, async () => {
      const created = await caller(who).createAndAttachReminderEmailToEvent({ eventId: event.id, input: newReminder });
      expect(created).toEqual(expect.objectContaining({ type: "email", createdById: who.user.id }));
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ type: "email", createdById: who.user.id }));
      expect(mocks.insert).toHaveBeenCalledWith(expect.objectContaining({ resourceOfId: event.id, resourceId: created?.id }));
    });
  }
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
  // A server action receives whatever the client sends, whatever its type says.
  const fromTheWire: (input: unknown, action: string) => Promise<unknown> = (i, a) =>
    Reflect.apply(updateEvent, undefined, [i, a]);

  it("refuses 'create', even for the event's owner", async () => {
    for (const who of [stranger, owner]) {
      signIn(who);
      await expect(fromTheWire(input, "create")).rejects.toThrow("Unauthorized");
    }
    expect(anyWrite()).toBe(0);
  });

  it("refuses other verbs outside the lifecycle allowlist", async () => {
    signIn(admin);
    await expect(fromTheWire(input, "manage")).rejects.toThrow("Unauthorized");
    await expect(fromTheWire(input, "delete")).rejects.toThrow("Unauthorized");
    expect(anyWrite()).toBe(0);
  });

  it("refuses a contributor updating someone else's event", async () => {
    signIn(stranger);
    for (const verb of ["save", "publish", "archive", "unpublish"] as const) {
      await expect(updateEvent(input, verb)).rejects.toThrow("Unauthorized");
    }
    expect(anyWrite()).toBe(0);
  });

  for (const verb of ["save", "publish", "archive", "unpublish"] as const) {
    it(`lets the owner and an admin ${verb} it`, async () => {
      for (const who of [owner, admin]) {
        signIn(who);
        await updateEvent(input, verb);
      }
      expect(mocks.updateFields).toHaveBeenCalledTimes(2);
    });
  }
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
    expect(await attachVideoResourceToPost(post.id, "video_1")).toBe(true);
    expect(await detachVideoResourceFromPost(post.id, "video_1")).toBe(true);
  });
});
