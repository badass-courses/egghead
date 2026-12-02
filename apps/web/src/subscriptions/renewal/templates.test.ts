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
  it.each(rails.rendered)(
    "matches both complete bodies and headers for raw name=$name",
    (fixture) => {
      const email = renewalEmail({
        userId: "owner",
        legacyUserId: null,
        email: "owner@example.invalid",
        firstName: fixture.name,
      });
      expect(email.html).toBe(fixture.html);
      expect(email.text).toBe(fixture.text);
      expect(email.subject).toBe(fixture.subject);
      expect(email.from).toBe(fixture.from);
      expect(fixture.tag).toBe("RenewalMailer.reminder");
      expect(fixture.classification).toBe("transactional");
      expect(email.text.endsWith("\r\n\r\n\r\n")).toBe(true);
    },
  );
});
