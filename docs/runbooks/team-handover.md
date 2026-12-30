# Move an old team's billing over to us

`pnpm team:handover` moves one team that the old site bills to our own billing, one
team per run. Its owner then has the team page, and adds and takes off people there.
Nobody pays more or less for it, and nobody gains or loses access.

It's an operator script. There is no page for it. Whoever runs it needs a go for that
run. The first two teams are proven end to end before the rest can go.

## What it does

1. It reads the team fresh from Stripe, the old site's database and ours, and checks
   that all three agree.
2. It writes the new owner on the Stripe customer, 15 minutes before that takes effect.
3. When it takes effect, it writes the team, its people and their access here, and
   closes the imported access in the same transaction.
4. It reads everything back and writes a receipt.

If step 3 can't be done, nothing here has changed, and it gives the team back at once.
The Stripe customer's marker is its only write at Stripe.

It prints Stripe ids, codes, counts and times. It never prints an address, a name or an
amount.

## The teams it may take

It never picks from every old plan. **It only takes teams from a list that a person has
reviewed:**

```json
{ "version": 1, "teams": ["sub_example1", "sub_example2"] }
```

`--teams <path>` is needed for `--canary` and `--next`, with `--list` too. The list has 1
to 200 Stripe subscriptions, each once, and nothing else. Any other content refuses with
`teams-unreadable`.

- `--list` prints how many teams the list has and the file's sha256. The review is of that
  file, so it notes that sha256.
- **A real run needs it: `--teams-sha256 <the one from the review>`.** If the file isn't the
  reviewed one any more, the run refuses with `teams-not-reviewed`. The receipt keeps it.
- A team that isn't in the map of old plans is named: `not in the map subscription=…`.
- A plan with fewer than two paid seats is never taken (`fewer-than-two-seats`). That's
  one person's plan, and it stays where it is.
- Changing the list later doesn't strand a run. A run that goes on, and a handback, read
  their own team.

## Who is on the team

Everybody on it here has to be who the old site has on it, person by person. If that
differs, the team is held: `roster_drift`, and `roster_unmapped` if the number differs
too.

**People changed with `pnpm old-team:member` are the exception,** because the old site
never hears of those changes:

- Somebody added here goes over with their seat, whether the old site knows them or not.
- Somebody taken off here stays off, though the old site still lists them.
- Everybody else still has to match.

The list shows it: `people=changed-here added=1 taken-off=1`. Read those teams again
before a go.

The mark of such a change stays on the person's row. An access import has to know it if
the team ever comes back.

| Refusal                   | What it means                                                          | What to do                                                                           |
| ------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `roster_drift`            | Somebody is on one side only, and nobody changed that with the command | Find out who. If our side is right, make the same change with `pnpm old-team:member` |
| `changed_by_hand_unclear` | Somebody was taken off, and still has a seat or a grant from the team  | Look at their rows. Something wrote them again                                       |
| `membership_malformed`    | A row on the team can't be read, or a mark on it                       | Look at the row before anything else                                                 |
| `seats_over_capacity`     | More people than paid seats                                            | The owner buys seats, or somebody is taken off                                       |

**Somebody deleted here is still on the old site's list** if that happened after it stopped,
because nothing there takes them off any more. The team is then held with `roster_drift`,
and `--list` says why: `listed-without-account-here`. To go on:

1. Ask whoever does the deletions whether this team lost somebody that way. They have the
   list of people deleted here.
2. If so, have that person's deletion done in the old site's database, too. Their place on
   the team goes with it.
3. Run `--list` again. The reason is gone, and so is `roster_drift`.
4. If nobody was deleted, stop. Then the account is missing for another reason, and
   somebody may have lost their access.

## When it can run

**Not while the renewal notices go out.** They go out at 00:10 Chicago time, and each side
asks once who has the plan. So nothing may change from 00:00 to 00:30.

- **A new move refuses with `renewal-notices-now` from 23:00 to 00:30 Chicago time.** It takes
  effect 15 minutes after it asks. If it can't be finished then, the tool waits for Stripe to
  settle and gives the team back, and that has to be done before the notices, too.
- A move that's held up on its way stops from 23:15 on, before it writes the marker. Nothing
  has moved. It leaves a desk case. **That team first needs `--desk-clear`,** or the next run
  skips it: `--next` takes another team, and `--canary 0` finds none. A new run can start
  after 00:30.
- A handback that you start waits from 23:15 to 00:30. So does one that was cut off before it
  asked Stripe for anything: run the same command again after 00:30. One that's held up on its
  way stops from 23:30 on, and leaves a desk case. After 00:30, run it with a new `--batch`.
- **Once the marker is out, every run goes on, at any time.** So does a return that the tool
  starts itself after a failed step. A team between two owners is worse. If a run was cut off
  while it was writing the marker, it first looks at Stripe whether it's there.
- `--list` and `--confirm-renewal` work at any time.

**On a day the old site sends notices, first see that its run has finished.** It asks who has
a plan at the moment it gets to it. If its job is late and a team moves before that, both
sites could write to the owner, or neither. The tool can't see this, so look before every
run and every handback that starts after midnight Chicago time.

**The proof is one line** in the log of the old site's worker for the `default` queue, from
after 00:10 Chicago time that day:

- `"event":"job.completed"` with `"worker":"AccountSubscriptionRenewalWorker"`

Search for the name in the field `worker`. Other lines, like `worker.execute`, have it in
`worker_class`. Whoever searches that one finds no `job.completed` and thinks the run is
still going. The line normally comes a few seconds after 00:10.

**Without that line, don't start.** Not for `subscription.renewal_batch_started` alone either:
that one only says that it began. If there is `job.failed` for the same worker, it will be
tried again, so wait for its `job.completed`. On days when only we send, the line comes too,
right after `subscription.renewal_batch_skipped`. After the old site has stopped, it sends
nothing any more and there's nothing to look for.

It also stays away from a team's own renewal: not within 24 hours of it.

## Before a run

- **The old site leaves out the plans we own only with `EGGHEAD_OWNERSHIP_ROUTING=1`,** on
  every one of its services. Read that back before the first team moves. Without it, the old
  site goes on treating a moved team as its own.
- `HANDOVER_RUNNER_ROOT` is one private folder on durable storage. It holds every receipt
  and the state of each run. **Always use the same one.** Another folder means another
  history, and the order of the first teams can't be checked.
- The settings come from approved credential injection: `EGGHEAD_RUNTIME`,
  `DATABASE_URL`, `HANDOVER_STRIPE_KEY`, `HANDOVER_RAILS_READER_URL`, `HANDOVER_RAILS_CA`
  and `HANDOVER_READER_USER_SHA256`, and the settings that allow membership and team
  writes.
- `--access-delta-receipt <path>`: the newest receipt of the access import against
  production, at most 7 days old. A dry run is enough. **Once the old site has stopped,
  only ever do a dry run.** Its data stands still then and is older than ours, so a real
  import would take changes back.
- `--alert-drain-proven <path>`: a file saying that a test alert reached the desk.

## The order

The tool checks this order in its receipts and refuses anything else.

1. `--list`: read who would be next and why others aren't. It writes nothing.
2. `--canary 0`: a team with nobody on it but its owner. **If the list has none, a team of
   two:** the owner and one more. The list then says so in its first line. A team with only
   its owner that can't go right now still counts. Wait for it, or take it off the list.
   If a team on the list isn't in the map, or can't be read, or Stripe doesn't say how many
   seats it has, nobody knows whether it is one. Then a team of two can't go first either:
   `not every team on the list was read`.
3. `--handback <customer>` for that team, then `--canary 0` again.
4. `--canary 1`: a team of two or three. Wait for its renewal, then
   `--confirm-renewal <customer>`.
5. `--next`: the others, one per run.

```sh
pnpm team:handover -- --canary 0 --teams "$PRIVATE/teams.json" --list \
  --batch look-1 --access-read-side cb \
  --access-delta-receipt "$PRIVATE/import.json" --alert-drain-proven "$PRIVATE/alerts.json"
```

A real run is the same command with `--teams-sha256` in place of `--list`.

`--batch` is a new name for each run. The same name goes on with a run that was cut off.

**Leave a running command alone.** It takes half an hour, most of it waiting. If it was cut
off, run the same command with the same batch name. The receipt and the state say where it
was.

| Exit | Meaning                                          |
| ---- | ------------------------------------------------ |
| 0    | Moved, or the list was read                      |
| 1    | Not moved. The receipt and the desk case say why |
| 2    | Refused before anything started                  |
| 64   | The command was wrong                            |

## To give a team back

`--handback <customer>`, without `--teams`. It puts back exactly the access and the seats
the move closed, also for people who were added or taken off before it. It refuses if one
of those rows has changed since.

**It undoes every change the team has made here since the move.** The old site knows of none
of them. Somebody who came since loses their access, and somebody who was taken off gets it
back. So if there is one, the handback refuses with `people-changed-since-move` before it
asks Stripe for anything. It prints how many there are, and a sha256 of who they are:
`added=1 taken-off=0 people-sha256=…`. To go on:

1. Tell the desk who they are. The team page has the people on it now.
2. Run it again with that sha256: `--people-sha256 <printed>`. It's your yes to exactly these
   people. If somebody came or went by then, also one in another's place, it refuses again and
   prints the new one. Then start again at step 1.
3. Once the team is back, make the same changes with `pnpm old-team:member`.

`people-since-move-unreadable` means that the team can't be read here. Look at its row first.

**If somebody comes or goes in the 15 minutes after the marker went out,** the handback goes on
all the same. It then opens a desk case with `people-changed-meanwhile`, though the exit is 0:
the team is back. Look at who that was, and do step 3 for them, too.

After the old site has stopped, a team that is given back is where it is today: its
renewals and payments go on, and it has no team page.

After a desk case, somebody at the desk looks first. Then
`--desk-clear <customer> --cleared-by <desk>` lets that team go again. A case with
`people-changed-meanwhile` alone needs none: nothing is waiting on it.
