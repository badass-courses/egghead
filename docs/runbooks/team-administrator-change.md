# Change a team's administrator

`pnpm team:administrator-change` hands one team, and its billing, to another person
on that team. It also undoes a change it made. It is an operator script: there is
no page for it, and it takes one team at a time.

Support decides who may ask, and checks it. This page starts after that.

## What it changes

1. Who runs the team, in our database. The new administrator gets the team page,
   the billing page, and the renewal and receipt emails.
2. The address on the team's Stripe customer, if it is the old administrator's. An
   address of the team's own, such as an accounts inbox, stays.
3. The account id on the Stripe customer and plan, if the old administrator's is
   there.
4. The team's invite link. Earlier invitations stop working: see
   [Invite again](#invite-again-every-time).

Seats, the price, the renewal date, the card and past invoices stay as they are.
**The old administrator keeps their seat.** The new one can remove it on the team
page.

It prints codes, hashes and yes or no. It never prints an address, a name or a
Stripe id.

## What Support tells people

- **The new administrator will see the last four digits of the card on file and the
  team's past invoices.** Ask them to put their own card in.
- **They must be on the team already.** If they aren't, the current administrator
  invites them first.
- **Earlier invitations stop working.** See [Invite again](#invite-again-every-time).
- **If they pay for a plan of their own, that one has to end first.** They can stop it
  and get a refund, or let it run out. We make the change after that.
- **The old administrator can buy a plan of their own once their seat is removed.** If
  the team was bought in the last 24 hours, their first try can fail. No money is
  taken, and it works a day after the team was bought.

**A Stripe billing page that is already open can't be closed.** The old administrator
can use one for up to an hour after their last click there, and an unused link for
five minutes. If this follows a dispute or a dismissal, say so before the change,
and check the plan and the card in Stripe two hours after it.

## Before you start

- A short-lived database login that can read and write, never the app's own.
- A Stripe key for the same mode as the database. It needs to read and write
  customers and subscriptions, and to read payment methods and invoices.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL`, `STRIPE_SECRET_TOKEN`,
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` and `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`.
  `EGGHEAD_DB_READ_ONLY` must be unset or empty for an apply.
- A new private folder for each attempt, on durable storage outside the repository.
  Its mode is 0700, and every file in it is 0600:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/team-administrator-change-XXXXXX")"
  ```

- `EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED` is on for the site: see
  [Invite again](#invite-again-every-time).
- A line in the private list of folders: the case, both account ids and the folder.

## Make the change

1. Write `request.json` in the private folder. `subscriptionId` is our own id of the
   team's plan, not Stripe's:

   ```json
   {
     "version": 1,
     "subscriptionId": "our id of the team's plan",
     "fromUserId": "the old administrator's account id",
     "toUserId": "the new administrator's account id",
     "supportReference": "case-123",
     "reviewer": "Who approved it"
   }
   ```

2. Dry run. It writes only `plan.json`:

   ```sh
   printf 'database: %s\nbranch: %s\n' "$DATABASE" "$BRANCH" > "$PRIVATE/target.txt"
   pnpm team:administrator-change --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. `refusals` must be empty. If it isn't, there is no plan. See
   [the table](#refusals). `"alreadyMoved":true` means the new person runs the team
   already. If an earlier change stopped, finish that one instead of starting another.

4. **Open `plan.json` and compare it with what Support verified,** character by
   character. Nothing else catches the wrong team or person.
   - `from` runs the team now and `to` will run it. In an undo, `to` is the old
     administrator. Both `email` lines are the addresses their accounts have today.
   - `subscriptionId` is our id of the plan, and `organizationId` is the team's.
   - `seats` says how many the team pays for, by our own records and not Stripe's, and
     how many are taken. If they don't fit the team Support described, stop.
   - `customer.email` is the address in Stripe, before and after. If both are the
     same, the team has a billing address of its own, or the old administrator's
     address in Stripe is out of date. Ask Support which, before you go on.
   - `customer.emailIsTheirs` says whether that address is the old administrator's own.
   - `customer.id` must be the team's customer in Stripe.
   - `oldKeepsSeat` says whether the old administrator has a seat now.

5. Apply that exact plan, starting within 24 hours of the dry run:

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   EGGHEAD_TEAM_ADMINISTRATOR_CHANGE_APPROVED=true pnpm team:administrator-change \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply \
     --expect-plan "$PLAN_SHA" --receipt "$PRIVATE/receipt.json"
   ```

   If the number of seats paid for or taken changed since the dry run, or one of the two
   has a new address, it refuses with `PLAN_MISMATCH`. Do a new dry run in a new
   folder, and read it again.

   `"state":"done"` means our database and Stripe agree. `foundSince` must be empty.
   If it isn't, see [below](#if-foundsince-isnt-empty).

6. Keep the whole folder. `receipt.json` is the only way to undo.

7. See [Invite again](#invite-again-every-time).

## Invite again, every time

After every change and every undo, also one that stopped partway, **the person who can
open the team page now invites again everybody who hasn't joined yet.** Support tells
them to. Treat every earlier invitation as dead. A second one does no harm.

- People who already have an egghead account can use the link on the team page.
- Everybody else needs an invitation by email, from the same page.
  `EGGHEAD_TEAM_INVITE_SIGNIN_ENABLED` has to be on for that. Check it before every
  change and every undo, and keep it on until they have joined.

## If it stops partway

**Run the same command again, with the same files, one run at a time.** It picks up
where it stopped, also after 24 hours. Running it after it finished changes nothing.

`CHANGE_PENDING` means the team already has its new administrator, or after an undo the
old one, and Stripe isn't finished. Run it again soon. Until it says `done` or `undone`,
maybe neither of the two can open the billing page. A renewal, a failed payment or a
cancellation in between is safe.

Then see [Invite again](#invite-again-every-time).

`COMMIT_UNKNOWN` means the database didn't say whether it saved the change. Run the
same command again to find out. [Invite again](#invite-again-every-time) after that run,
even if you already did.

If `CHANGE_PENDING` comes with one of these codes, running it again won't help yet:

- `CHANGED_SINCE`: somebody changed the address or the id in Stripe, or the new
  administrator has a new address on their account. Don't overwrite it. If only their
  account's address changed, undo the change and make a new one. Otherwise a person
  has to look.
- `OTHER_PLAN_ON_CUSTOMER` or `OTHER_PURCHASE_ON_CUSTOMER`: something else was bought
  on the team's customer since. A person has to separate the two in Stripe first.
- `NEW_ADMINISTRATOR_HAS_A_PLAN`: they bought a plan of their own since. End that one
  first, or undo the change.
- `CARD_ADDED_SINCE`, on an undo: see [Undo](#undo).
- `NEW_ADMINISTRATOR_UNAVAILABLE`: the new administrator was banned, or their erasure
  has begun. Undo the change.

### If `foundSince` isn't empty

The team has moved and nothing is left to write, but something new is on the team's
Stripe customer. Act on each code now, although it says `done` or `undone`:

- `CARD_ADDED_SINCE`: somebody added a card after the change, and the undo is through.
  The old administrator can see it. Find out whose card it is, as under [Undo](#undo).
- `OTHER_PLAN_ON_CUSTOMER` or `OTHER_PURCHASE_ON_CUSTOMER`: whoever runs the team now
  can see its invoices. A person has to separate the two in Stripe.
- `NEW_ADMINISTRATOR_HAS_A_PLAN`: whoever runs the team now also pays for a plan of
  their own. Support asks which one they want to keep.
- `STRIPE_READ_INCOMPLETE`: run the same command again.

Then run the same command again. It writes nothing, and `foundSince` should be empty.

## Undo

It gives the team back to the old administrator, with the id Stripe had before. If the
address was their own, Stripe gets the one their account has today. An address of the
team's own comes back as it was. It also works on a change that stopped partway. First
make sure no run of the change is still going, on any machine.

It refuses once somebody has changed the administrator, the address or the id since,
if the old administrator has lost the seat they had, or if they now pay for a plan of
their own.

**It also refuses if a card was added since the change (`CARD_ADDED_SINCE`).** The old
administrator would get somebody else's card. **First find out whose card it is.**

- **The new administrator's:** ask them, then remove it in Stripe.
- **The old administrator's own,** added after an undo that stopped partway: ask them,
  remove it, finish the undo, and have them add it again before the next renewal.

Until the old administrator adds a card, a renewal can fail. Tell
the new administrator that invoices from their time stay on the team's customer, where
the old one can open them.

Starting an undo leaves `receipt.json.undone` beside the receipt. From then on the
change itself refuses with `ALREADY_UNDONE`, and only the undo can be finished.

Make a new private folder, keep the old one, and do a dry run:

```sh
RECEIPT="/full/path/to/the/original/folder/receipt.json"
pnpm team:administrator-change --undo "$RECEIPT" \
  --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
  | tee "$PRIVATE/dry-run.txt"
```

Read `plan.json` as above. Then apply it, with `planSha256` from the undo's own dry
run:

```sh
PLAN_SHA="planSha256 from the undo's dry run"
EGGHEAD_TEAM_ADMINISTRATOR_CHANGE_APPROVED=true pnpm team:administrator-change \
  --undo "$RECEIPT" --plan "$PRIVATE/plan.json" \
  --database "$DATABASE" --branch "$BRANCH" --apply --expect-plan "$PLAN_SHA"
```

`"state":"undone"` means everything agrees. Check `foundSince` here too.

Then see [Invite again](#invite-again-every-time).

**Two hours after every undo, check the plan and the cards in Stripe.** The new
administrator may have had a billing page open, and a card they add there after the
last check is one the old administrator can see.

## An alert you can expect

If Stripe's event for the team's original checkout is sent again after the change, it
is refused and raises `paid-checkout-without-access`. If that alert names a team in the
list of folders, and the team page works for the new administrator, nothing is wrong.
Don't refund it.

## What to keep, and when to delete it

**`plan.json` and `receipt.json` always have both people's addresses in clear,** also
for a team with a billing address of its own. They stay in the private folder. Delete
whole folders, never single files, and cross them off the list.

- **A finished change or undo:** keep the folder for 30 days after `done` or `undone`,
  then delete it. Until an undo says `undone`, keep its folder and the original one.
- **A refused dry run:** delete it. It changed nothing.
- **A refused apply:** keep it until a new dry run shows who runs the team now.
- **Either person is erased:** delete every folder that names their account id as soon
  as the erasure pass reports a clean readback.

## Refusals

| Code                                                                   | What to do                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEW_ADMINISTRATOR_NOT_ON_TEAM`                                        | They have no seat. The current administrator invites them, and they accept. On an undo, the old administrator has lost their seat: make a new change instead, once they are back on the team. |
| `NEW_ADMINISTRATOR_LEAVING`                                            | The team is getting smaller at its next renewal, and their seat goes. The current administrator changes that first.                                                                           |
| `NEW_ADMINISTRATOR_HAS_A_PLAN`                                         | They pay for a plan of their own, here or on the old site, or run another team. That one ends first.                                                                                          |
| `NEW_ADMINISTRATOR_UNAVAILABLE`                                        | Their account is gone, banned or erased, or has no usable address. Stop.                                                                                                                      |
| `NOT_THE_ADMINISTRATOR`, `TEAM_NOT_FOUND`                              | The request is wrong, or the change was made already. Check it with Support.                                                                                                                  |
| `NOT_A_RUNNING_TEAM`                                                   | The plan has ended, is paused or isn't a team. There is nothing to hand over. They can buy a new one.                                                                                         |
| `RAILS_OWNS_BILLING`                                                   | The old site still bills this team. This script can't change it.                                                                                                                              |
| `OTHER_PLAN_ON_CUSTOMER`                                               | The team's Stripe customer has another plan, maybe an ended one. The new administrator would see its invoices. A person has to look.                                                          |
| `OTHER_PURCHASE_ON_CUSTOMER`                                           | The team's Stripe customer has an invoice that isn't for a plan. The new administrator would see it. A person has to look.                                                                    |
| `CARD_ADDED_SINCE`                                                     | A card was added since the change. See [Undo](#undo).                                                                                                                                         |
| `ALREADY_UNDONE`                                                       | An undo of this change was started. Finish that one, or make a new change in a new folder.                                                                                                    |
| `COMMIT_UNKNOWN`                                                       | The database didn't confirm. Run the same command again.                                                                                                                                      |
| `TEAM_RECORDS_DISAGREE`, `STRIPE_CUSTOMER_UNCLEAR`                     | Our records or Stripe don't agree on whose team this is. A person has to look.                                                                                                                |
| `STRIPE_READ_INCOMPLETE`                                               | Stripe didn't return everything. Try again. If it repeats, a person has to look.                                                                                                              |
| `STRIPE_FAILED`, `CHANGE_PENDING`                                      | Follow ["If it stops partway"](#if-it-stops-partway).                                                                                                                                         |
| `TRY_AGAIN`, `UNEXPECTED_FAILURE`                                      | Run the same command again. If it repeats, a person has to look.                                                                                                                              |
| `PLAN_EXPIRED`                                                         | The dry run is over 24 hours old. Do a new one in a new folder.                                                                                                                               |
| `PLAN_MISMATCH`                                                        | The files or `--expect-plan` are wrong, or the team changed since the dry run. Check the files against `dry-run.txt`, then do a new dry run in a new folder.                                  |
| `CHANGED_SINCE`                                                        | Somebody changed the team or its Stripe customer since. Don't overwrite it. A person has to look.                                                                                             |
| `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID` | The command, its files or its credentials are wrong. This run wrote nothing.                                                                                                                  |

## Prove it once in production

Before the first real team, run it on a test team with two accounts of our own.

1. Dry run and apply.
2. Check that the new administrator opens the team page and the billing page, that the
   old one sees neither, and that the customer has the new address in Stripe.
3. Run the apply again. It changes nothing.
4. Undo it, and check the same things the other way round.
5. End the test plan, and delete both folders.
