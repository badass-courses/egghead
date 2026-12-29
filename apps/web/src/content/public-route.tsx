import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { PublicContentPage } from "./public-resource-page";
import { getPublicContentBySlug, type PublicContentFamily } from "./public-resource";
import { publicHead, pageMetadata } from "./page-head";

export async function getPublicContentMetadata({
  canonicalPrefix,
  families,
  label,
  slug,
}: {
  canonicalPrefix: string;
  families: PublicContentFamily[];
  label: string;
  slug: string;
}): Promise<Metadata> {
  const resource = await getPublicContentBySlug(slug, families);
  if (resource) return pageMetadata(publicHead(resource));
  return {
    title: "Public resource not found | egghead",
    description: `Browse egghead ${label.toLowerCase()} content.`,
    alternates: { canonical: `https://egghead.io${canonicalPrefix}/${slug}` },
  };
}

export async function renderPublicContentRoute({
  eyebrow,
  families,
  slug,
}: {
  eyebrow: string;
  families: PublicContentFamily[];
  slug: string;
}) {
  const resource = await getPublicContentBySlug(slug, families);

  if (!resource) notFound();

  return <PublicContentPage eyebrow={eyebrow} resource={resource} />;
}
