import { SkeletonBox } from "skullet/react";

export function PendingAction({ label }: { label: string }) {
  return (
    <output className="block">
      <span className="sr-only">{label}</span>
      <SkeletonBox width="100%" height="3rem" radius="0.5rem" />
    </output>
  );
}

export function PendingDetails({ label }: { label: string }) {
  return (
    <output className="grid gap-3">
      <span className="sr-only">{label}</span>
      <SkeletonBox width="92%" height="1rem" />
      <SkeletonBox width="68%" height="1rem" />
    </output>
  );
}
