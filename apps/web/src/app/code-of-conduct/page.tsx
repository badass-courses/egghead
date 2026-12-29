import { sitePage, pageMetadata, StructuredData } from "../../content/page-head";
import type { Metadata } from "next";

import {
  codeOfConductMarkdown,
  codeOfConductTitle,
} from "../../static-pages/code-of-conduct-content";
import { StaticMarkdownPage } from "../../static-pages/static-markdown-page";

const page = sitePage(
  codeOfConductTitle,
  "The egghead community code of conduct.",
  "/code-of-conduct",
);
export const metadata: Metadata = pageMetadata(page);

export default function Page() {
  return (
    <>
      <StructuredData page={page} />
      <StaticMarkdownPage markdown={codeOfConductMarkdown} title={codeOfConductTitle} />
    </>
  );
}
