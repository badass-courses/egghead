import * as React from "react";
import { renderToReadableStream } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  workshop: vi.fn(),
  offer: vi.fn(),
  payments: vi.fn(),
  local: vi.fn(),
  user: vi.fn(),
}));
vi.mock("next/server", () => ({ connection: vi.fn() }));
vi.mock("../../src/workshops/catalog", () => ({
  getPublishedWorkshop: deps.workshop,
  getWorkshopOffer: deps.offer,
}));
vi.mock("../../src/workshops/payments", () => ({ getWorkshopPayments: deps.payments }));
vi.mock("../../src/workshops/landing-page", () => ({ WorkshopLandingPage: () => "workshop" }));
vi.mock("../../src/workshops/local-preview", () => ({
  getLocalWorkshop: deps.local,
  localWorkshopConnection: () => ({}),
  canPreviewLocalWorkshops: () => true,
}));
vi.mock("../../src/coursebuilder/current-user", () => ({ getCurrentUser: deps.user }));

import WorkshopPage from "../../src/app/workshops/[id]/page";
import WorkshopDraftPage from "../../src/app/local/workshops/[id]/page";

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubGlobal("React", React);
  const workshop = {
    id: "synthetic",
    fields: { state: "published", startsAt: new Date().toISOString() },
  };
  deps.workshop.mockResolvedValue(workshop);
  deps.local.mockResolvedValue(workshop);
});

for (const Page of [WorkshopPage, WorkshopDraftPage]) {
  it(`${Page.name} renders free mode without reading an offer or payments service`, async () => {
    vi.stubEnv("EGGHEAD_FREE_MODE", "1");
    const stream = await renderToReadableStream(
      Page({ params: Promise.resolve({ id: "synthetic" }) }),
    );
    const html = await new Response(stream).text();
    expect(html).toContain("workshop");
    expect(deps.offer).not.toHaveBeenCalled();
    expect(deps.payments).not.toHaveBeenCalled();
  });
  it(`${Page.name} still reads its offer with the flag off`, async () => {
    const stream = await renderToReadableStream(
      Page({ params: Promise.resolve({ id: "synthetic" }) }),
    );
    await new Response(stream).text();
    expect(deps.offer).toHaveBeenCalledOnce();
  });
}
