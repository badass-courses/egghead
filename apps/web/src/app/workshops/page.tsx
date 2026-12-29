import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { WorkshopsSkeleton } from "./workshop-loading";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { SectionHeader } from "@egghead/ui/structure";
import { SHARE_PICTURE } from "../../content/share-picture";
import { listUpcomingWorkshops } from "../../workshops/catalog";

const description = "Upcoming workshops with the people building the tools you use.";

export const metadata: Metadata = {
  title: "Workshops | egghead",
  description,
  alternates: { canonical: "https://egghead.io/workshops" },
  openGraph: {
    title: "Workshops",
    description,
    url: "https://egghead.io/workshops",
    type: "website",
    images: [SHARE_PICTURE],
  },
};

async function Workshops({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  await connection();
  const { cursor } = await searchParams;
  const page = await listUpcomingWorkshops(cursor);
  return (
    <>
      {page.workshops.length ? (
        <ol className="egghead-search-results">
          {page.workshops.map((workshop) => (
            <li key={workshop.id}>
              <Link href={`/workshops/${encodeURIComponent(workshop.id)}`}>
                <time className="egghead-search-type" dateTime={workshop.startsAt}>
                  {new Intl.DateTimeFormat("en-US", {
                    dateStyle: "long",
                    timeStyle: "short",
                    timeZone: workshop.timezone,
                  }).format(new Date(workshop.startsAt))}{" "}
                  · {workshop.timezone}
                </time>
                <span className="egghead-search-title">{workshop.title}</span>
                <span className="egghead-search-description">{workshop.description}</span>
              </Link>
            </li>
          ))}
        </ol>
      ) : (
        <p className="egghead-empty-state">No upcoming workshops. Check back for new workshops.</p>
      )}
      {page.nextCursor ? (
        <Link href={`/workshops?cursor=${encodeURIComponent(page.nextCursor)}`}>
          More workshops
        </Link>
      ) : null}
    </>
  );
}

export default function WorkshopsPage(props: { searchParams: Promise<{ cursor?: string }> }) {
  return (
    <Container as="main" size="wide">
      <SectionHeader title="Workshops" description={description} />
      <Suspense fallback={<WorkshopsSkeleton />}>
        <Workshops {...props} />
      </Suspense>
    </Container>
  );
}
