import { sitePage, pageMetadata, StructuredData } from "../../content/page-head";
import type { Metadata } from "next";

import { termsMarkdown, termsTitle } from "../../static-pages/terms-content";
import { StaticMarkdownPage } from "../../static-pages/static-markdown-page";

const page = sitePage("Terms & Privacy", "egghead.io terms of service and privacy.", "/privacy");
export const metadata: Metadata = pageMetadata(page);

export default function Page() {
  return (
    <>
      <StructuredData page={page} />
      <StaticMarkdownPage markdown={termsMarkdown} title={termsTitle} />
    </>
  );
}
