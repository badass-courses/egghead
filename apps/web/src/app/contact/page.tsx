import { sitePage, pageMetadata, StructuredData } from "../../content/page-head";
import type { Metadata } from "next";

const page = sitePage("Contact support", "How to reach egghead support.", "/contact");
export const metadata: Metadata = pageMetadata(page);

export default function ContactPage() {
  return (
    <main className="mx-auto max-w-xl px-6 py-20">
      <StructuredData page={page} />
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
