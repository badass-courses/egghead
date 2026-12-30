# Put one person on an old team, or take one off

`pnpm old-team:member` adds one person to a team the old site bills, or takes one off
it. It also undoes a change it made. It is an operator script: there is no page for it,
and it takes one person at a time.

For a team that is billed here, the administrator does this on the team page. The script
refuses those teams.

Support decides who may ask, and checks it. This page starts after that.

## What it changes

**Adding somebody:**

1. They get a seat on the team, and with it everything the team's plan opens, for as long
   as the plan runs. Its renewals reach them like everybody else.
2. If they have no account here yet, they get one, the way they would by accepting a team
   invitation. They sign in with a link sent to their address.

**Taking somebody off:**

1. They lose the seat, and the access that came with it.
2. Everything else they have stays: a plan of their own, a course they bought, a seat on
   another team. The dry run lists what else gives them access under `alsoHas`.

Their row on the team also gets a mark, so that a later access import leaves this person
alone ("People an operator put on an old team or took off one" in
[access-delta.md](../../scripts/access-delta.md)). The old site doesn't know of the change,
and the import would take it back.

It only reads Stripe. **It never changes the number of seats or what the team pays.** If
the team needs another seat, that comes first, in Stripe.

It sends no email. Support tells the person and whoever runs the team.

It prints codes, hashes and numbers. It never prints an address, a name or a Stripe id.

## Do it here only

**The old site doesn't know about this change.** It goes on showing the team as it was:
without somebody you added, and with somebody you took off. So Support looks here, not
there. The receipt and the output say so, too.

**Don't make the same change there.** Once this script has changed somebody, the import
leaves them alone in everything, also in what the old site changes later. If the change was
made there already and hasn't arrived, wait for the next import instead.

As long as the old site runs, somebody can still change the same team there. That reaches
everybody on it but those this script has changed. The old site counts its own seats, so it
can also give away one that somebody added here is using. The team then has more people than
it pays for, and this script refuses to add anybody else.

**Don't run it while an import is running.** An import whose dry run came before the change
refuses its plan and needs a new dry run.

**What the old site has for this person has to be here first.** The import leaves them alone
from now on, also with a plan, a gift or a course of their own that it hasn't brought yet. If
they have an account on the old site, finish a full import from a fresh export before you
change them. The dry run says whether that site knows them (`knownToOldSite`); ask Support
too, since they may be there with another address.

If the old site has something new for them later, the next import stops and names it. Then
undo this change, run the import, and make the change again. Or accept that it stays out. See
[access-delta.md](../../scripts/access-delta.md).

## Before you start

- A short-lived database login that can read and write, never the app's own.
- A Stripe key for the same mode as the database. It needs to read customers and
  subscriptions, nothing else.
- These environment variables, from approved credential injection and never from shell
  history: `EGGHEAD_RUNTIME`, `DATABASE_URL`, `STRIPE_SECRET_TOKEN`,
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` and `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`.
  `EGGHEAD_DB_READ_ONLY` must be unset or empty for an apply.
- `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN`, with the live site's value, once the live site has
  it. That's after the old site has stopped, when its list of people is loaded no more.
- For somebody without an account here also the two for the marketing list, if the site has
  them: `EGGHEAD_MARKETING_OPT_OUT` and `EGGHEAD_MARKETING_HMAC_KEY`.
- A new private folder for each attempt, on durable storage outside the repository. Its
  mode is 0700, and every file in it is 0600:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/old-team-member-XXXXXX")"
  ```

- A line in the private list of folders: the case and the folder.

## Make the change

1. Write `request.json` in the private folder. `action` is `add` or `remove`.
   `ownerEmail` is the address of whoever runs the team, and `email` that of the person.
   Both have to be the addresses of their accounts today:

   ```json
   {
     "version": 1,
     "action": "add",
     "stripeSubscriptionId": "the team's plan in Stripe",
     "ownerEmail": "whoever runs the team",
     "email": "whoever is added or taken off",
     "supportReference": "case-123",
     "reviewer": "Who approved it"
   }
   ```

2. Dry run. It writes only `plan.json`:

   ```sh
   printf 'database: %s\nbranch: %s\n' "$DATABASE" "$BRANCH" > "$PRIVATE/target.txt"
   pnpm old-team:member --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. `refusals` must be empty. If it isn't, there is no plan. See [the table](#refusals).

4. **Open `plan.json` and compare it with what Support verified,** character by character.
   Nothing else catches the wrong team or person.
   - `action` is what they asked for.
   - `team.ownerEmail` runs the team now, and `team.stripeSubscriptionId` is its plan.
   - `person.email` is the person. `createsAccount` says whether they get a new account. If
     Support says they have one already, stop: it has another address. `railsUserId` is the
     old site's account this person has, and a new account is linked to it. `null` means that
     site has nobody with this address.
   - `seats` says how many the team pays for in Stripe and how many are taken before this
     change. If they don't fit the team Support described, stop.
   - `alsoHas` says what else gives them access. When you take somebody off and it isn't
     empty, they may still have access afterwards. Tell Support.

5. Apply that exact plan, within 24 hours of the dry run:

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   EGGHEAD_OLD_TEAM_MEMBER_APPROVED=true pnpm old-team:member \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply \
     --expect-plan "$PLAN_SHA" --receipt "$PRIVATE/receipt.json"
   ```

   `"state":"done"` means it's saved. Everything happens at once or not at all.

   If anybody on the team or the number of seats changed since the dry run, it refuses with
   `PLAN_MISMATCH`. Do a new dry run in a new folder, and read it again.

6. Keep the whole folder. `receipt.json` is the only way to undo.

## If it stops

**Run the same command again, with the same files.** It says `"already":true` if the change
was saved, and otherwise makes it now. That is also the way to find out after
`COMMIT_UNKNOWN`, when the database didn't say whether it saved.

## Undo

**Correct a mistake with an undo, not with the opposite change.** Taking somebody off whom you
added by mistake leaves a mark of its own, and the import goes on leaving them alone. An undo
only works while the folder with the receipt is there.

It puts back the seat and the mark as they were, and opens exactly the access the change
closed. If the team has renewed since, that access gets the team's new date. An account it
made stays, without a seat.

It refuses with `CHANGED_SINCE` when this person was changed by this script again, or when
the change was undone already. Undo the newest change first. Putting somebody back needs a
free seat, a running plan and an address that isn't blocked, like adding.

Starting an undo leaves a file beside the receipt, named after the plan it undoes
(`<planSha256>.undone`). From then on the change itself refuses with `ALREADY_UNDONE`, also
with another receipt. That's why the plan and its receipt have to be in the same folder.
**Never copy these folders or the files in them:** in a copy that file is missing, and the
change could be made a second time.

Make a new private folder, keep the old one, and do a dry run:

```sh
RECEIPT="/full/path/to/the/original/folder/receipt.json"
pnpm old-team:member --undo "$RECEIPT" \
  --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
  | tee "$PRIVATE/dry-run.txt"
```

Read `plan.json` as above; `undo` is `true`, and `action` still names the change that is
undone. Then apply it, with `planSha256` from the undo's own dry run:

```sh
PLAN_SHA="planSha256 from the undo's dry run"
EGGHEAD_OLD_TEAM_MEMBER_APPROVED=true pnpm old-team:member \
  --undo "$RECEIPT" --plan "$PRIVATE/plan.json" \
  --database "$DATABASE" --branch "$BRANCH" --apply --expect-plan "$PLAN_SHA"
```

`"state":"undone"` means it's saved. `"stillLeftAlone":false` means that the next import treats
this person like anybody else again. `true` means that another change of this script still
stands for them, on this team or another one, and the import goes on leaving them alone.
`null` means that the database didn't say: run the same command again.

## What to keep, and when to delete it

**`plan.json`, `request.json` and `receipt.json` have both people's addresses in clear.**
They stay in the private folder. Delete whole folders, never single files, and cross them
off the list.

- **A finished change or undo:** keep the folder for 30 days, then delete it. After that it
  can't be undone any more. Until an undo says `undone`, keep its folder and the original one.
  If an import later has something for this person, nobody can let it in by an undo then.
  What they should have has to be done by hand.
- **A refused dry run:** delete it. It changed nothing.
- **Either person is erased:** delete every folder with their address as soon as the erasure
  pass reports a clean readback.

## Refusals

| Code                                                                   | What to do                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEAM_FULL`                                                            | Every seat the team pays for is taken. `seats` has both numbers. If it had room before, the old site may have given away a seat in the meantime. Somebody has to leave first, or whoever runs the team pays for more.                                 |
| `NOT_THE_OWNER`                                                        | `ownerEmail` isn't the address of whoever runs the team by our records. Check it with Support. Whoever asked may not be allowed to.                                                                                                                   |
| `TEAM_MOVED_OVER`                                                      | The team is billed here, or its move is planned. Its administrator does this on the team page, once the move is over.                                                                                                                                 |
| `TEAM_NOT_FOUND`                                                       | Stripe or our records have no such team plan. Check the id.                                                                                                                                                                                           |
| `NOT_A_RUNNING_TEAM`                                                   | The plan has ended or its date is over. There is nothing to add somebody to.                                                                                                                                                                          |
| `TEAM_RECORDS_DISAGREE`                                                | Our records don't agree on this team, or something else than the import gave this person access through it, or they have access through it without a seat. A person has to look. One person's own plan also ends up here.                             |
| `ALREADY_ON_TEAM`, `NOT_ON_TEAM`                                       | There is nothing to change, or the address is another person's. Check it with Support.                                                                                                                                                                |
| `IS_THE_OWNER`                                                         | Whoever runs the team can't be taken off it. Somebody else has to run it first.                                                                                                                                                                       |
| `PERSON_BLOCKED`                                                       | Their account was deleted at their request, or they asked us never to write. Don't work around it. Support asks a person who may lift that.                                                                                                           |
| `PERSON_UNAVAILABLE`                                                   | Their account is banned, erased or gone, or nobody can sign in with this address. Support asks for another one.                                                                                                                                       |
| `PERSON_UNCLEAR`                                                       | The old site has this address for somebody else than our account, or for more than one person, or they have a running plan of their own there without an account here, or somebody here moved off this address. A person has to find out whose it is. |
| `INDEX_UNAVAILABLE`                                                    | The list of the old site's people is missing or too old, so nobody can say whose address this is. Load it, or name the sealed one, then run again. Taking somebody off works without it.                                                              |
| `MARKETING_LIST_UNAVAILABLE`                                           | The marketing settings are missing here. The new account has to know whether this address said no to marketing. Set them and run again.                                                                                                               |
| `STRIPE_UNCLEAR`                                                       | The plan isn't one of ours, has more than one price or no number of seats, or its customer is gone or marked in a way we don't know. A person has to look.                                                                                            |
| `STRIPE_FAILED`, `TRY_AGAIN`, `COMMIT_UNKNOWN`, `UNEXPECTED_FAILURE`   | Run the same command again. If it repeats, a person has to look.                                                                                                                                                                                      |
| `PLAN_EXPIRED`                                                         | The dry run is over 24 hours old. Do a new one in a new folder.                                                                                                                                                                                       |
| `PLAN_MISMATCH`                                                        | The files or `--expect-plan` are wrong, or the team or the person changed since the dry run. Check the files against `dry-run.txt`, then do a new dry run in a new folder.                                                                            |
| `CHANGED_SINCE`, `ALREADY_UNDONE`                                      | See [Undo](#undo).                                                                                                                                                                                                                                    |
| `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID` | The command, its files or its credentials are wrong. This run wrote nothing.                                                                                                                                                                          |

## Prove it once in production

Before the first real team, run it on a test team with accounts of our own.

1. Take the second person off. They can no longer watch a lesson for members, and whoever
   runs the team still can if they have a seat.
2. Undo it. They can watch again.
3. Add a third address that has no account. They sign in and can watch.
4. Add a fourth one when the team is full. It refuses with `TEAM_FULL`.
5. Undo the third one, and run each apply a second time. Nothing changes.
6. Do a dry run of an import. `changed_by_hand` is there only while a change stands, for
   people the old site knows, and nobody else is planned differently.
