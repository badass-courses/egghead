# Give one person access, end it, or change its last day

`pnpm member:access` does this by hand for one person, or for one company team. It can also
end the access from one plan that is over at Stripe. And it undoes a change it made. It is an operator script: there is no page for it.

Support decides who may ask, and checks it. This page starts after that.

## When to use it

- **A course or a lifetime membership was refunded.** Nothing here ends that access by itself.
- **A company team paid again.** These are the old teams with a list of people of their own
  (`rails_managed_subscription`). Their access has a last day, and nothing moves it.
- **A company team has left** and its people still have access.
- **A plan from the old site is over at Stripe**, and its people still have access here.
- **Support owes somebody access.**

Not for these:

- **A running plan.** Stripe's messages keep its dates. The script names the plan and stops
  (`KEPT_BY_A_PLAN`). Change the plan in Stripe. That goes for one person's part of a plan,
  too, even if the plan is over.
- **Somebody on or off a team with a plan.** That's
  [`pnpm old-team:member`](old-team-member.md), or the team page.

## What it changes

It changes one person, one company team or one plan per run. There is no list and no "all".

- **`end`** closes the access at once. It closes everything that stands for the same thing: a
  purchase with the rows it got when courses were merged, and a lifetime membership with the
  role that came with it. If it can't tell what belongs together, it stops. For a plan, it
  closes the access of everybody on it, and only if Stripe says that the plan is over and
  that nothing was paid for longer.
- **`move`** changes the last day.
- **`give`** opens everything, one course, or a place on a company team.

The reason and the case go into the row, so that anybody who looks at it later knows why.
It changes nothing in Stripe and sends no email. A refund is made in Stripe, before this.

It prints codes, hashes and numbers. It never prints an address, a name or a Stripe id.

**Don't apply an access import after a change.** The import doesn't know about it. It would
open again what was closed here, and take away a day that was set here. Its dry run is fine.

## Before you start

- A short-lived database login that can read and write, never the app's own.
- These environment variables, from approved credential injection and never from shell
  history: `EGGHEAD_RUNTIME`, `DATABASE_URL` and `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`.
  `EGGHEAD_DB_READ_ONLY` must be unset or empty for an apply.
- To end a plan, and only then, `STRIPE_SECRET_TOKEN` in the same way. A key that can only
  read subscriptions and invoices is enough. The dry run needs it, and so does the apply.
- A new private folder for each attempt, on durable storage outside the repository. Its
  mode is 0700, and every file in it is 0600:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/member-access-XXXXXX")"
  ```

- A line in the private list of folders: the case and the folder.

## Look first

`look` lists what somebody has, open and closed. It writes only the file, and that one is
private. Write `look.json`, with `email`, with `companyTeam` or with `oldPlan`:

```json
{ "version": 1, "action": "look", "email": "the address of their account" }
```

```sh
pnpm member:access --request "$PRIVATE/look.json" --plan "$PRIVATE/list.json" \
  --database "$DATABASE" --branch "$BRANCH"
```

Each row in `list.json` has a `sourceType` and a `sourceId`. The request names them as
`source` and `sourceId`. For a course, `sellableId` is its number on the old site. For a
plan from the old site, `sourceType` is `rails_account_subscription`, and `sourceId` is the
number for `oldPlan`.

With `oldPlan`, `owners` has the address of whoever owns the team. They often have no seat, and
then `plan.json` doesn't name them. You need it in step 4. If `owners` is empty, or an owner
has no address there, stop: a person has to find out who owns the team.

## Make the change

1. Write `request.json` in the private folder. Every request has these:

   ```json
   {
     "version": 1,
     "reason": "Refunded in full",
     "supportReference": "case-123",
     "reviewer": "Who approved it"
   }
   ```

   `reason` stays in our records. Write no address, name or Stripe id into it.

   Then add what should happen:

   | What                                | Add this                                                                                                |
   | ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
   | End a purchase                      | `"action": "end", "email": "…", "source": "rails_sellable_purchase", "sourceId": "123"`                 |
   | End a whole company team            | `"action": "end", "companyTeam": "7"`                                                                   |
   | End a plan that is over at Stripe   | `"action": "end", "oldPlan": "123"`                                                                     |
   | Take one person off a company team  | `"action": "end", "email": "…", "source": "rails_managed_subscription", "sourceId": "7:123"`            |
   | A company team paid again           | `"action": "move", "companyTeam": "7", "paidTo": "2028-01-16"`                                          |
   | Another last day for a company team | `"action": "move", "companyTeam": "7", "lastDay": "2028-01-16"`                                         |
   | Another last day for one person     | `"action": "move", "email": "…", "source": "rails_gift", "sourceId": "12:123", "lastDay": "2027-05-31"` |
   | Give everything                     | `"action": "give", "email": "…", "opens": "everything", "lastDay": "2027-05-31"`                        |
   | Give one course                     | `"action": "give", "email": "…", "opens": "course", "course": "123", "lastDay": "none"`                 |
   | Put somebody on a company team      | `"action": "give", "email": "…", "opens": "company_team", "companyTeam": "7"`                           |
   - **To end a whole team, name the team, not its people one by one.** Once the last one is
     off, the script takes the team for ended, and no single person can be put back.
   - **`oldPlan` ends the plan for everybody on it.** The script asks Stripe, in the dry run
     and again before it changes anything. It goes on only if all of this is true:
     - Stripe has the plan as `canceled` or `incomplete_expired`.
     - The last period that was paid for is over. Credit counts as paid.
     - The same goes for every other plan, of any kind, of the plan's customer and of any other
       customer that we know belongs to the owner or to somebody on the plan: none runs, and
       none was paid for longer.

     It can't see a customer that we don't know of, or an invoice that isn't for a plan. That's
     step 4.

   - **`paidTo` is the day the team has paid to, by Stripe.** The script adds the usual 30
     days of grace. `lastDay` gets nothing on top.
   - They have access until the end of `lastDay`, in UTC. `"none"` means it never ends.
   - Somebody who gets access needs an account here. If they have none, they sign in once.

2. Dry run. It writes only `plan.json`:

   ```sh
   printf 'database: %s\nbranch: %s\n' "$DATABASE" "$BRANCH" > "$PRIVATE/target.txt"
   pnpm member:access --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. **Open `plan.json` and compare it with what Support verified.** Nothing else catches the
   wrong person or team.
   - `people` has the address of everybody whose access changes.
   - `changes` has each row before and after. For a purchase, check the course numbers.
   - For a plan, `stripe` has what Stripe said: the status, when the plan ended, and the end
     of the last period that was paid for. `people` has whoever loses access, so not an owner
     without a seat. `keeps` says, by person, what else gives them access: the kind, and until
     when. One course (`egghead_playlist_access`) is much less than they had, and with `country` it
     opens only there.
   - `takesAway` says whether somebody has less afterwards.
   - `leftOut` and `noAccess` are about an undo. See [Undo](#undo).
   - `alsoHas` says what else gives this person access, or anybody on this plan. When you end
     something and it isn't empty, they may still have access afterwards. Tell Support. For a
     company team it isn't looked at, and is always empty.
   - In the output, `"ranOut": true` marks a row whose last day was over already. It closes
     too, but nobody loses anything by it. `"nobodyListed": true` means that nobody's access
     changes. There may still be people with seats.

4. **Only for `oldPlan`: have Support look in Stripe** for the address of the owner (`owners` in
   the list from [`look`](#look-first)) and of everybody in `people`. They may have bought again
   under a customer that we don't know of. **Stop if a plan runs there, or if any payment covers
   a day after today**, also a single invoice without a plan.

5. Apply that exact plan, within 24 hours of the dry run. If `takesAway` is `true`, name the
   person, team or plan again: `confirm` from the dry run, which is the person's hash, or the
   team's or plan's number. Otherwise `--confirm` isn't needed, and does no harm.

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   EGGHEAD_MEMBER_ACCESS_APPROVED=true pnpm member:access \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply \
     --expect-plan "$PLAN_SHA" --confirm "confirm from the dry run" \
     --receipt "$PRIVATE/receipt.json"
   ```

   `"state":"done"` means it's saved. Everything happens at once or not at all.

6. Keep the whole folder. `receipt.json` is the only way to undo.

## If it stops

**Run the same command again, with the same files.** It says `"already":true` if the change
was saved, and otherwise makes it now. That is also the way to find out after
`COMMIT_UNKNOWN`, when the database didn't say whether it saved.

## Undo

It puts every row back as it was. Access it gave is closed. Somebody who comes back to a
company team gets the day the team has by now. It doesn't ask Stripe, so it opens a plan's
access again although the plan is over.

When a whole team comes back, somebody who was blocked, banned or erased since stays without
access. Their own row stays closed: the dry run prints how many as `leftOut`, and `plan.json`
lists them.

**On a plan, somebody's row can also have opened for the others with a seat.** If it stays
closed and nothing else of the plan opens for them, they get nothing back, although nobody
blocked them. `noAccess` lists them, too. Compare it with `leftOut`, and ask Support what the
others should have. [`give`](#make-the-change) gives them access of their own.

If nothing would come back at all, the undo stops with `NOBODY_TO_RESTORE`. Then `people` in
the `plan.json` of the change itself has everybody who lost access.

**A plan also has one shared row, for whoever has a seat on it. That one always comes back, if
the change closed it.**

- Somebody who was blocked or erased, or has an address nobody can sign in with, gets nothing
  from it. `noAccess` lists them.
- A ban from the old site doesn't count on this one. So somebody banned who still has a seat
  gets access back, and is in `people`. If that's wrong, take them off the team with
  [`pnpm old-team:member`](old-team-member.md).

Make a new private folder, keep the old one, and do a dry run:

```sh
RECEIPT="/full/path/to/the/original/folder/receipt.json"
pnpm member:access --undo "$RECEIPT" \
  --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
  | tee "$PRIVATE/dry-run.txt"
```

Read `plan.json` as above. `action` still names the change that is undone. Then apply it, with
`planSha256` and `confirm` from the undo's own dry run:

```sh
PLAN_SHA="planSha256 from the undo's dry run"
EGGHEAD_MEMBER_ACCESS_APPROVED=true pnpm member:access \
  --undo "$RECEIPT" --plan "$PRIVATE/plan.json" \
  --database "$DATABASE" --branch "$BRANCH" --apply --expect-plan "$PLAN_SHA" \
  --confirm "confirm from the undo's dry run"
```

It refuses with `CHANGED_SINCE` when something changed the same rows since, when somebody
joined the company team or the plan since, when the person's company team has ended since, or when the
change was undone already. Undo the newest change
first. An undone change can't be applied again: make a new request.

## What to keep, and when to delete it

**`plan.json`, `request.json`, `receipt.json` and `list.json` have addresses in clear.** They
stay in the private folder. Delete whole folders, never single files, and cross them off the
list.

- **A finished change or undo:** keep the folder for 30 days, then delete it. After that it
  can't be undone any more, but the opposite change still can be made.
- **A refused dry run, or a list:** delete it. It changed nothing.
- **A person in it is erased:** delete every folder with their address as soon as the erasure
  pass reports a clean readback.

## Refusals

| Code                                                                   | What to do                                                                                                                                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KEPT_BY_A_PLAN`                                                       | A plan gives this access, and `keptBy` names it. Change or cancel it in Stripe.                                                                                                              |
| `OPENS_FOR_OTHERS`                                                     | This row also opens for others with a seat on the same team, and the list wouldn't name them. Nothing was changed. A person has to look at the rows.                                         |
| `NOTHING_OPEN`                                                         | Nothing open with this `source` and `sourceId`. Use `look`, and check the address.                                                                                                           |
| `PLAN_STILL_RUNS`                                                      | Stripe doesn't have this plan as over. Cancel it there, or wait until it has ended.                                                                                                          |
| `ANOTHER_PLAN_RUNS`                                                    | A plan still runs for the same customer, or for another customer of the owner or of somebody on the plan. It doesn't have to be ours or for this team. A person has to look at it in Stripe. |
| `PAID_FOR_LONGER`                                                      | This plan is over, or another one of the same people, but it was paid for longer: `paidTo` says until when. Wait until then. A refund doesn't change this answer.                            |
| `STRIPE_UNCLEAR`                                                       | We have no Stripe plan for this number, as with gifts and invoices by hand, or Stripe's answer doesn't fit. A person has to look at the plan in Stripe.                                      |
| `STRIPE_FAILED`                                                        | Stripe didn't answer, or the key may not read subscriptions. Run the same command again.                                                                                                     |
| `SEVERAL_PURCHASES`                                                    | They have more than one lifetime purchase, open or named here, and one role for all of them. A person has to decide.                                                                         |
| `RECORDS_DISAGREE`                                                     | The rows don't fit together: one half is closed already, a row names another purchase, or people on one team have different last days. A person has to look, with `look`.                    |
| `MOVE_THE_WHOLE_TEAM`                                                  | Everybody on a company team has the same last day. Name the team, not the person.                                                                                                            |
| `TEAM_NOT_FOUND`                                                       | No open access from a company team with this number.                                                                                                                                         |
| `COURSE_NOT_FOUND`                                                     | No published course has this number.                                                                                                                                                         |
| `ALREADY_HAS_ACCESS`                                                   | They have this already, for at least as long.                                                                                                                                                |
| `NOTHING_TO_CHANGE`                                                    | It has this last day already.                                                                                                                                                                |
| `DATE_UNUSABLE`                                                        | The day is over, or later than January 16, 2038, which the database can't store. To take access away, use `end`.                                                                             |
| `PERSON_NOT_FOUND`                                                     | No account here has this address. Ask Support for the address they sign in with.                                                                                                             |
| `PERSON_BLOCKED`                                                       | Their account was deleted at their request, or they asked us never to write. A later last day counts as giving, too. Don't work around it. Support asks a person who may lift that.          |
| `PERSON_UNAVAILABLE`                                                   | Their account is banned or erased, or nobody can sign in with this address.                                                                                                                  |
| `CONFIRMATION_MISSING`                                                 | Somebody would lose access. Read `plan.json` again, then name the person, team or plan with `--confirm`.                                                                                     |
| `TRY_AGAIN`, `COMMIT_UNKNOWN`, `UNEXPECTED_FAILURE`                    | Run the same command again. If it repeats, a person has to look.                                                                                                                             |
| `PLAN_EXPIRED`                                                         | The dry run is over 24 hours old. Do a new one in a new folder.                                                                                                                              |
| `PLAN_MISMATCH`                                                        | The files or `--expect-plan` are wrong, or something changed since the dry run. Check the files against `dry-run.txt`, then do a new dry run in a new folder.                                |
| `CHANGED_SINCE`                                                        | See [Undo](#undo).                                                                                                                                                                           |
| `NOBODY_TO_RESTORE`                                                    | Every row that would come back belongs to somebody who is blocked, banned or gone. See [Undo](#undo) for the others on the plan.                                                             |
| `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID` | The command, its files or its credentials are wrong. This run wrote nothing.                                                                                                                 |

## Prove it once in production

Before the first real person, use an account of our own without a plan.

1. Give it everything until tomorrow. It can watch a lesson for members.
2. Move the last day by a week, and run the same command a second time: `"already":true`.
3. End it, first without `--confirm`. That refuses. Then with it: the lesson is closed.
4. Undo that. The lesson opens again. End it once more.
