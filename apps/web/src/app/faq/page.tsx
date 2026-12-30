import { sitePage, pageMetadata, StructuredData } from "../../content/page-head";
import type { Metadata } from "next";

import { faqMarkdown, faqTitle } from "../../static-pages/faq-content";
import { StaticMarkdownPage } from "../../static-pages/static-markdown-page";

const page = sitePage(
  faqTitle,
  "Answers to common egghead billing, membership, and team questions.",
  "/faq",
);
export const metadata: Metadata = pageMetadata(page);

export default function Page() {
  return (
    <>
      <StructuredData page={page} />
      <StaticMarkdownPage markdown={faqMarkdown} title={faqTitle} />
    </>
  );
}
