import type { Metadata } from "next";
import { EMPTY_STATIC_PARAM, withStaticParamFallback } from "../../../content/static-params";
import { slugParamOrNotFound } from "../../../routing/slug-param";

import { getPublicContentStaticParams } from "../../../content/public-resource";
import { getPublicContentMetadata, renderPublicContentRoute } from "../../../content/public-route";

type CaseStudyPageProps = {
  params: Promise<{
    slug: string;
  }>;
};

async function slugFromParams(params: CaseStudyPageProps["params"]) {
  const resolved = await params;
  return slugParamOrNotFound(resolved.slug);
}

export async function generateStaticParams() {
  return withStaticParamFallback(await getPublicContentStaticParams(["case-study"]), {
    slug: EMPTY_STATIC_PARAM,
  });
}

export async function generateMetadata({ params }: CaseStudyPageProps): Promise<Metadata> {
  const slug = await slugFromParams(params);
  return getPublicContentMetadata({
    canonicalPrefix: "/case-studies",
    families: ["case-study"],
    label: "Case study",
    slug,
  });
}

export default async function CaseStudyPage({ params }: CaseStudyPageProps) {
  const slug = await slugFromParams(params);
  return renderPublicContentRoute({ eyebrow: "Case study", families: ["case-study"], slug });
}
