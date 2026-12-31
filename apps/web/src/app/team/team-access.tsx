"use client";
import { useState } from "react";
import { Button } from "@egghead/ui/button";
import type { OwnedTeamSubscription } from "../../subscriptions/team";
import { prepareTeamSeatReduction } from "./actions";

export function TeamAccess({
  id,
  version,
  members,
  totalSeats,
  disabled,
}: Pick<OwnedTeamSubscription, "id" | "version" | "members" | "totalSeats"> & {
  disabled: boolean;
}) {
  const [selected, setSelected] = useState(() =>
    members.filter((m) => m.isOwner).map((m) => m.userId),
  );
  return (
    <form
      id="seat-reduction"
      className="scroll-mt-28 grid gap-4 rounded-2xl border-2 border-yolk-shadow bg-surface-grad p-6"
      action={prepareTeamSeatReduction}
    >
      <input type="hidden" name="subscriptionId" value={id} />
      <input type="hidden" name="version" value={version} />
      <h2 className="text-xl font-black">Choose who keeps team access</h2>
      <p>
        {members.length} members assigned to {totalSeats} paid seats. Invitations are paused.
        Unselected members lose team access when you confirm.
      </p>
      <fieldset className="grid gap-2 sm:grid-cols-2" disabled={disabled}>
        <legend className="sr-only">Members to keep</legend>
        {members.map((member) => (
          <label key={member.userId} className="flex items-center gap-3 rounded-xl bg-well p-3">
            <input
              aria-label={`Keep access for ${member.email}`}
              type="checkbox"
              className="size-5 shrink-0"
              checked={selected.includes(member.userId)}
              disabled={member.isOwner}
              onChange={(e) =>
                setSelected(
                  e.target.checked
                    ? [...selected, member.userId]
                    : selected.filter((userId) => userId !== member.userId),
                )
              }
            />
            <span className="break-all">
              {member.name ? member.name + " · " : ""}
              {member.email}
              {member.isOwner ? " (you, required)" : ""}
            </span>
          </label>
        ))}
      </fieldset>
      {selected.map((userId) => (
        <input key={userId} type="hidden" name="retainedUserIds" value={userId} />
      ))}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <output className="font-bold">
          {selected.length} of {totalSeats} seats selected
          {selected.length > totalSeats ? " · Deselect " + (selected.length - totalSeats) : ""}
        </output>
        <Button
          type="submit"
          disabled={disabled || !version || !selected.length || selected.length > totalSeats}
        >
          Confirm team access
        </Button>
      </div>
    </form>
  );
}
