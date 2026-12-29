import { describe, expect, it } from "vitest";
import rails from "./fixtures/rails-rendered.json";
import { renewalEmail } from "./delivery";

describe("Rails ActionMailer + responsive_email + Premailer as-sent snapshots", () => {
  it("applies the production initializer, preserving styles and removing DOM ids", () => {
    expect(rails.premailer_config).toEqual({ preserve_styles: true, remove_ids: true });
    const html = rails.rendered[0]?.html;
    expect(html).toMatch(/<style\b/);
    expect(html).not.toMatch(/\sid=/);
    expect(rails.sources["config/initializers/premailer.rb"]).toHaveLength(64);
  });
  it("links only to pages that are there", () => {
    const email = renewalEmail({
      userId: "owner",
      legacyUserId: null,
      email: "owner@example.invalid",
      firstName: null,
    });
    const pages = new Set(["https://egghead.io/user/subscription", "https://egghead.io/q"]);
    expect(new Set(email.text.match(/https:\/\/\S+/g))).toEqual(pages);
    expect(new Set([...email.html.matchAll(/href="([^"]+)"/g)].map((link) => link[1]))).toEqual(
      pages,
    );
  });
  it("preserves nonblank names exactly, including surrounding whitespace", () => {
    const email = renewalEmail({
      userId: "owner",
      legacyUserId: null,
      email: "owner@example.invalid",
      firstName: "  Jane Doe  ",
    });
    expect(email.text).toContain("Hi   Jane Doe  ,");
  });
  it.each(rails.rendered)(
    "matches complete Rails bodies with the desk-approved blank fallback for name=$name",
    (fixture) => {
      const email = renewalEmail({
        userId: "owner",
        legacyUserId: null,
        email: "owner@example.invalid",
        firstName: fixture.name,
      });
      const expected = fixture.name?.trim()
        ? fixture
        : rails.rendered.find((row) => row.name === null);
      if (!expected) throw new Error("Missing Rails null-name reference fixture");
      expect(email.html).toBe(expected.html);
      expect(email.text).toBe(expected.text);
      expect(email.subject).toBe(fixture.subject);
      expect(email.from).toBe(fixture.from);
      expect(fixture.tag).toBe("RenewalMailer.reminder");
      expect(fixture.classification).toBe("transactional");
      expect(email.text.endsWith("\r\n\r\n\r\n")).toBe(true);
    },
  );
});
