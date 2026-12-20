import { Container } from "@egghead/ui/container";
import type { Metadata } from "next";
import type { ReactNode } from "react";

export function recoveryMetadata(title: string): Metadata {
  return {
    title: `${title} | egghead`,
    robots: { index: false, follow: false },
    referrer: "no-referrer",
  };
}

export function RecoveryPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Container as="main">
      <section className="mx-auto grid w-full max-w-xl gap-5 rounded-2xl border border-border-strong bg-surface-grad p-6 font-semibold leading-relaxed shadow-card sm:p-9 [&_a]:font-extrabold [&_a]:underline [&_a]:underline-offset-4">
        <h1 className="text-balance text-3xl font-black tracking-tight">{title}</h1>
        {children}
      </section>
    </Container>
  );
}

export function SupportEmail() {
  return <a href="mailto:support@egghead.io">support@egghead.io</a>;
}
