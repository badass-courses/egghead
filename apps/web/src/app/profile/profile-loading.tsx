import { Container } from "@egghead/ui/container";
import { SkeletonBox } from "skullet/react";

export function ProfileLoading({ label }: { label: string }) {
  return (
    <main>
      <Container as="div" className="gap-y-6 sm:gap-y-8" size="wide">
        <output className="flex items-center gap-4 rounded-2xl border border-border-strong bg-surface-grad p-5 shadow-card sm:gap-5 sm:p-8">
          <span className="sr-only">{label}</span>
          <span className="size-16 shrink-0 sm:size-20">
            <SkeletonBox width="100%" height="100%" radius="1rem" />
          </span>
          <span className="grid flex-1 gap-3">
            <SkeletonBox width="80%" height="2.25rem" className="max-w-sm" />
            <SkeletonBox width="45%" height="0.875rem" className="max-w-36" />
          </span>
        </output>
        <ProfileRows />
      </Container>
    </main>
  );
}

export function ProfileRows() {
  return (
    <div
      aria-hidden
      className="grid content-start gap-6 rounded-2xl border border-border bg-surface-grad p-5 shadow-card sm:p-8"
    >
      <SkeletonBox width="55%" height="1.5rem" />
      {["76%", "62%", "83%"].map((width) => (
        <div className="flex items-center gap-3" key={width}>
          <SkeletonBox width={28} height={28} radius="50%" />
          <SkeletonBox width={width} height="1rem" />
        </div>
      ))}
    </div>
  );
}
