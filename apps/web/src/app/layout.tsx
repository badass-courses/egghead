import type { Metadata } from "next";
import { isEggheadFreeMode } from "../free-mode";
import { Caveat, Nunito } from "next/font/google";
import { Suspense } from "react";

import "@egghead/ui/globals.css";
import "./components.css";

import { SiteFooter } from "./site-footer";
import { SiteNavView } from "./site-nav";
import { SiteNavWithAccount } from "./site-nav-with-account";

const nunito = Nunito({
  subsets: ["latin"],
  variable: "--font-nunito",
});

const caveat = Caveat({
  subsets: ["latin"],
  weight: ["600", "700"],
  variable: "--font-caveat",
});

export const metadata: Metadata = {
  metadataBase: new URL("https://egghead.io"),
  title: "egghead",
  description: "Courses, lessons, articles, talks, podcasts, and field notes for developers.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const freeMode = isEggheadFreeMode();
  return (
    <html className={`${nunito.variable} ${caveat.variable}`} id="top" lang="en">
      <head>
        <link href="https://image.mux.com" rel="preconnect" />
        <link href="https://stream.mux.com" rel="preconnect" />
      </head>
      <body>
        <Suspense
          fallback={<SiteNavView accountState="unknown" freeMode={freeMode} pathname={null} />}
        >
          <SiteNavWithAccount freeMode={freeMode} />
        </Suspense>
        {children}
        <SiteFooter />
      </body>
    </html>
  );
}
