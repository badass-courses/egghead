import { sitePage, pageMetadata, StructuredData } from "../../content/page-head";
import type { Metadata } from "next";
import Link from "next/link";
import { connection } from "next/server";
import { WorkshopsSkeleton } from "./workshop-loading";
import { Suspense } from "react";
import { Container } from "@egghead/ui/container";
import { SectionHeader } from "@egghead/ui/structure";
import { listUpcomingWorkshops } from "../../workshops/catalog";

const description = "Upcoming workshops with the people building the tools you use.";

const workshopIndex = sitePage("Workshops", description, "/workshops");
export const metadata: Metadata = pageMetadata(workshopIndex);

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
      <StructuredData page={workshopIndex} />
      <SectionHeader title="Workshops" description={description} />
      <Suspense fallback={<WorkshopsSkeleton />}>
        <Workshops {...props} />
      </Suspense>
    </Container>
  );
}
