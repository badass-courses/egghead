import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Contact support | egghead",
  description: "How to reach egghead support.",
  alternates: { canonical: "https://egghead.io/contact" },
};

export default function ContactPage() {
  return (
    <main className="mx-auto max-w-xl px-6 py-20">
      <h1 className="text-3xl font-semibold">Contact support</h1>
      <p className="mt-4">
        Questions about your membership, your account or a lesson? Email us and we’ll help.
      </p>
      <a className="mt-6 inline-block underline" href="mailto:support@egghead.io">
        support@egghead.io
      </a>
    </main>
  );
}
