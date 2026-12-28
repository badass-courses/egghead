import Link from "next/link";

const segment = "flex min-h-11 items-center justify-center rounded-xl px-3 font-extrabold";

export function MembershipPicker({ team, otherPlan }: { team: boolean; otherPlan: string }) {
  const current = (
    <span aria-current="page" className={segment + " bg-foreground text-background"}>
      {team ? "My team" : "Just me"}
    </span>
  );
  const other = (
    <Link
      href={otherPlan}
      prefetch={false}
      className={
        segment +
        " text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      }
    >
      {team ? "Just me" : "My team"}
    </Link>
  );
  return (
    <nav
      aria-label="Membership type"
      className="mx-auto grid w-full max-w-sm grid-cols-2 rounded-2xl bg-well p-1 shadow-well"
    >
      {team ? other : current}
      {team ? current : other}
    </nav>
  );
}
