import { WorkshopLoading } from "../../../workshops/workshop-loading";
import type { Metadata } from "next";
import { isEggheadFreeMode } from "../../../../free-mode";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";

import { WorkshopLandingPage } from "../../../../workshops/landing-page";
import { getWorkshopOffer } from "../../../../workshops/catalog";
import { getWorkshopPayments } from "../../../../workshops/payments";
import { canPurchaseWorkshop } from "../../../../workshops/checkout-contract";

import {
  getLocalWorkshop,
  localWorkshopConnection,
  canPreviewLocalWorkshops,
} from "../../../../workshops/local-preview";

import { getCurrentUser } from "../../../../coursebuilder/current-user";

export const metadata: Metadata = {
  title: "Workshop draft | egghead",
  robots: { index: false, follow: false },
};

async function WorkshopDraft({ params }: { params: Promise<{ id: string }> }) {
  await connection();
  if (!localWorkshopConnection()) notFound();
  const viewer = await getCurrentUser();
  if (!canPreviewLocalWorkshops(viewer)) notFound();
  const { id } = await params;
  const workshop = await getLocalWorkshop(id, viewer);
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
    <WorkshopLandingPage workshop={workshop} offer={offer} checkoutAvailable={checkoutAvailable} />
  );
}

export default function WorkshopDraftPage(props: { params: Promise<{ id: string }> }) {
  return (
    <Suspense fallback={<WorkshopLoading />}>
      <WorkshopDraft {...props} />
    </Suspense>
  );
}
