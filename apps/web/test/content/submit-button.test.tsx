import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const form = vi.hoisted(() => ({ pending: false }));
vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useFormStatus: () => ({ pending: form.pending }),
}));
import { ContinueToPaymentButton, SubmitButton } from "../../src/app/pricing/submit-button";

beforeEach(() => {
  form.pending = false;
});

it.each([
  ["Subscribe", () => <SubmitButton size="lg">Subscribe</SubmitButton>],
  ["Continue to payment", () => <ContinueToPaymentButton />],
])("%s can be clicked once while its form is running, and keeps its words", (label, button) => {
  const look = () => renderToStaticMarkup(button());
  // What the server sends, so it works without JavaScript.
  expect(look()).toContain('type="submit"');
  expect(look()).not.toContain('disabled=""');
  expect(look()).toContain(`>${label}</button>`);
  form.pending = true;
  expect(look()).toContain('disabled=""');
  expect(look()).toContain(`>${label}</button>`);
});

it("a closed sale's button stays off", () => {
  expect(renderToStaticMarkup(<SubmitButton disabled>Subscribe</SubmitButton>)).toContain(
    'disabled=""',
  );
});
