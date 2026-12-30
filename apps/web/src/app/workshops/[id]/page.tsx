import { headExcerpt } from "../../../content/head-excerpt";
import { sitePage, pageMetadata, StructuredData } from "../../../content/page-head";
import { WorkshopLoading } from "../workshop-loading";
import type { Metadata } from "next";
import { cache, Suspense } from "react";
import { isEggheadFreeMode } from "../../../free-mode";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { getPublishedWorkshop, getWorkshopOffer } from "../../../workshops/catalog";
import { WorkshopLandingPage } from "../../../workshops/landing-page";
import { getWorkshopPayments } from "../../../workshops/payments";
import { canPurchaseWorkshop } from "../../../workshops/checkout-contract";

type WorkshopProps = { params: Promise<{ id: string }> };

/** One read for the title and the page. */
const readWorkshop = cache(async (id: string) => {
  await connection();
  return getPublishedWorkshop(id);
});

export async function generateMetadata({ params }: WorkshopProps): Promise<Metadata> {
  const workshop = await readWorkshop((await params).id);
  if (!workshop) return { title: "Workshop not found | egghead" };
  return pageMetadata(workshopHead(workshop));
}

function workshopHead(workshop: NonNullable<Awaited<ReturnType<typeof readWorkshop>>>) {
  return sitePage(
    workshop.fields.title,
    headExcerpt({ description: workshop.fields.description }) || "A workshop on egghead.",
    `/workshops/${encodeURIComponent(workshop.id)}`,
  );
}

async function PublishedWorkshopPage({ params }: WorkshopProps) {
  const { id } = await params;
  const workshop = await readWorkshop(id);
  if (!workshop) notFound();
  const offer = isEggheadFreeMode() ? null : await getWorkshopOffer(workshop);
  const checkoutAvailable =
    !isEggheadFreeMode() &&
    Boolean(getWorkshopPayments()) &&
    canPurchaseWorkshop({
      state: workshop.fields.state,
      hasOffer: Boolean(offer),
      startsAt: workshop.fields.startsAt,
    });
  return (
    <>
      <StructuredData page={workshopHead(workshop)} />
      <WorkshopLandingPage
        workshop={workshop}
        offer={offer}
        checkoutAvailable={checkoutAvailable}
        preview={false}
      />
    </>
  );
}
export default function WorkshopPage(props: WorkshopProps) {
  return (
    <Suspense fallback={<WorkshopLoading />}>
      <PublishedWorkshopPage {...props} />
    </Suspense>
  );
}
