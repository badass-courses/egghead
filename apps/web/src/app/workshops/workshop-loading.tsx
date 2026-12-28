import { SkeletonBox } from "skullet/react";
import styles from "../../workshops/landing-page.module.css";

export function WorkshopLoading() {
  return (
    <main className={styles["page"]}>
      <output className="sr-only">Loading workshop…</output>
      <div className={styles["layout"]} aria-hidden>
        <div className={styles["hero"]}>
          <div className="grid gap-4">
            <SkeletonBox width="92%" height="clamp(2.5rem,5vw,4rem)" />
            <SkeletonBox width="65%" height="clamp(2.5rem,5vw,4rem)" />
            <SkeletonBox width="40%" height="1.5rem" />
          </div>
        </div>
        <div className={styles["registrationColumn"]}>
          <SkeletonBox width="100%" height="18rem" radius="1rem" />
        </div>
        <div className={styles["story"]}>
          <div className="grid gap-3">
            <SkeletonBox width="100%" height="1.25rem" />
            <SkeletonBox width="90%" height="1.25rem" />
            <SkeletonBox width="64%" height="1.25rem" />
          </div>
        </div>
      </div>
    </main>
  );
}

export function WorkshopsSkeleton() {
  return (
    <div>
      <output className="sr-only">Loading workshops…</output>
      <div aria-hidden className="grid gap-3.5">
        {[0, 1, 2].map((item) => (
          <div
            key={item}
            className="grid gap-3 rounded-2xl border border-border bg-surface-grad px-5 py-5 sm:px-6"
          >
            <SkeletonBox width="10rem" height="0.75rem" className="max-w-full" />
            <SkeletonBox width="75%" height="1.5rem" className="max-w-lg" />
            <SkeletonBox width="100%" height="1rem" className="max-w-2xl" />
            <SkeletonBox width="66%" height="1rem" className="max-w-xl" />
          </div>
        ))}
      </div>
    </div>
  );
}
