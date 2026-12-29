# Change a member's email

`pnpm member:email-change` moves one member to a new email address, or undoes a
move it made. It can also [open a former address again](#when-someone-else-needs-the-old-address)
for somebody else. It is an operator script. There is no page for it, and it takes
one member at a time.

Support decides who may ask and checks that the person controls the new address.
This page starts after that.

## What it changes

1. The account's email. It counts as unverified until the member signs in
   through the new address.
2. Every Stripe customer that is mapped to the account and that CourseBuilder
   owns.
3. Every session, and every unused sign-in or sign-up link. The member signs in
   again with the new address.
4. A row in `egghead_MemberEmailChange`, with hashes instead of addresses. From
   then on the new site starts no account at the old address, and the Rails
   import can't put it back on this member. While Rails still sells, someone can
   still buy there with it, and gets their own account.

**Never edit or delete a row in that table.** The erasure pass, sign-up and the
Rails import all rely on it.

It leaves alone linked GitHub accounts, feed URLs, team seats and Stripe
customers that Rails owns.

It prints counts, codes, hashes and the change's own id. It never prints an
address, a name or a Stripe id.

## Before you start

- **For a real member, stop unless everything in
  ["Before the first real member"](#before-the-first-real-member) is done and the
  production proof has passed.**
- `egghead_MemberEmailChange` exists in the target database
  (`apps/web/src/signup/migrations/0004-member-email-change.sql`).
- A short-lived database login that can read and write, never the app's own.
- A Stripe key for the same mode as the database. It needs to read and write
  customers, and read subscriptions.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL`, `STRIPE_SECRET_TOKEN`,
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` and `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`.
  Add `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN` with web's value once web has it. See
  ["Once the index is sealed"](#once-the-index-is-sealed).
  `EGGHEAD_DB_READ_ONLY` must be unset or empty for an apply, or it refuses with
  `APPROVAL_REQUIRED`.
- A new private folder for each attempt, on durable storage outside the
  repository, never a temporary directory. The folder needs mode 0700 and every
  file in it 0600. Fill in the first three values, and keep the quotes:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/member-email-change-XXXXXX")"
  ```

- A line in Lockjaw's private list for every folder, refused attempts and undos
  included: the case, the account id and the folder. Folder names say nothing, so
  [deleting them](#what-to-keep-and-when-to-delete-it) depends on it.

The script checks that the suppression key is the one the erasure pass last
used, and that a live Stripe key only ever meets the production database.

## Change an address

1. Write `request.json` in the private folder:

   ```json
   {
     "version": 1,
     "userId": "the account id",
     "oldEmail": "old@example.com",
     "newEmail": "new@example.com",
     "supportReference": "case-123",
     "reviewer": "Who approved it"
   }
   ```

2. Dry run. The script writes only `plan.json`. The rest saves what you need to
   run this again if you lose the terminal.

   ```sh
   printf 'database: %s\nbranch: %s\n' "$DATABASE" "$BRANCH" > "$PRIVATE/target.txt"
   pnpm member:email-change --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. Read the result.
   - `refusals` must be empty. If it isn't, there is no plan. See the table
     below.
   - **Open `request.json` again** and compare the account id and both addresses,
     character by character, with what Support verified. The output never shows an
     address, so nothing else catches a typo. A wrong new address could give the
     account to a stranger.
   - **`linkedAccounts` lists each GitHub account that can sign in to this
     member.** The script keeps them, so check whose each one is, as below.
   - `customersToChange` and `customersLeft` should match what Support knows
     about their billing.
   - `sealed` must be `true` once web has the seal, and `false` before. If it isn't,
     stop: the setting is missing or wrong here.
   - `feedTokens` counts feed URLs that keep working. If someone else has the old
     mailbox and this isn't zero, tell Support before you apply.

4. **Check each linked GitHub account.** The hash in the output can't say whose
   it is, and the count alone isn't a check.
   - Lockjaw reads the member's linked accounts with a read-only login, and keeps
     the output private:

     ```sql
     SELECT provider, providerAccountId FROM egghead_Account
     WHERE userId = 'the account id' ORDER BY provider, providerAccountId;
     ```

   - Each GitHub `providerAccountId` has a public username at
     `https://api.github.com/user/<providerAccountId>`.
   - Support asks the member for their GitHub username, without saying what we
     found.
   - The two must match, for every account. If one doesn't, or nobody can confirm
     it, stop.

5. Apply that exact plan. A first apply has to start within 24 hours of the dry
   run; one that picks up a change it already started can come later.
   `--expect-plan` is `planSha256` from the dry run, and
   `--confirm-linked-accounts` is the number of accounts that matched. The plan
   covers the whole request, so changing the case reference or the reviewer needs
   a new dry run.

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   LINKED="how many linked accounts matched"
   EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply \
     --expect-plan "$PLAN_SHA" --confirm-linked-accounts "$LINKED" \
     --receipt "$PRIVATE/receipt.json"
   ```

   `"state":"done"` means everything agrees.

6. Keep the whole folder. `receipt.json` is the only way to undo.

## When the new address belongs to a spare account

A member sometimes has a second account, and Support deletes it so the member can use its
address. **Deleting it blocks the address.** The member then can't sign in on the new site
with it, or gets no access there, even though the account they pay with is fine.

**Park the spare instead of deleting it.** Parking means changing its address in Rails to
one nobody uses, which blocks nothing. Once Rails no longer takes changes,
[park it here](#a-spare-account-once-sealed) instead.

**Before you touch the spare, both of these must be true. If either isn't, stop and page
Piston.**

- **The member has opened a link sent to the spare's address.** Their word isn't enough. The
  spare could be someone else's account, and parking it would lock that person out.
- **The spare has nothing of its own:** no plan, no purchase and no team seat. Look in all
  three places: its account in Rails, its customer in Stripe, and its account on the new site.

Then:

1. **Use `parked-<spare's Rails id>@example.com`.** Nobody can receive mail there. Don't use
   another domain, because Rails has new addresses checked and may refuse it. Never use
   `user_<id>_<8 hex characters>@example.com`. Rails writes that when it deletes someone, so
   the account would count as erased.
2. **Change the spare's address first.** Rails passes the new address on to Stripe and to
   the contact record.
3. **Check every contact of the spare.** Rails can't give two contacts the same address, so
   a second one can keep the freed address without an error. If one still has it, change that
   contact to `parked-<spare's Rails id>-contact-<contact id>@example.com` and check them all
   again. Don't go on until none has it.
4. **Only then unsubscribe the spare.** Rails stores an unsubscribe by address, for the
   account and for each of its contacts. Any other order can unsubscribe the account the
   member keeps.
5. **Never tell the member that a parked account was deleted.** Say that it still exists,
   that it isn't used, and that we'll delete it if they ask.

If the spare is already deleted, unblocking the address is part of the same job. Don't
close the case before it's done:

1. **Check the address.** Lockjaw puts its hash in a private file and runs this, which
   only reads:

   ```sh
   pnpm --silent erasure:lift-check --hashes "$PRIVATE/subject-hashes.txt"
   ```

   - `present` is 0: it isn't blocked now. The next suppression load adds it, so check
     again after that load.
   - `present` is 1 and `activeLifts` is 0: it's blocked. Go on.
   - `activeLifts` is 1: it's already lifted. The command also exits with code 2 and names
     `pnpm erasure:rearm`. That's expected here. Don't run it: it would block the address again.

2. **Lift it only if the member proved the address by opening a link sent to it.** If
   Support or anyone else typed it in, get that proof first.
3. Follow [the lift runbook](returned-payer-lift.md) for a kept account, with this case as
   the reference.
4. Check that the member can sign in with the address and has their access.

**If `pnpm member:email-change` refuses with `ADDRESS_SUPPRESSED`, stop and page Piston.** It refuses a
suppressed address even after a lift, and the lift needs the account to have the address
already. Don't edit the suppression table to get past it.

## What to keep, and when to delete it

**Every file here is personal data, the plan file included.** `request.json` and
`receipt.json` hold both addresses. `plan.json` holds the account id, Stripe
customer ids and hashes of the addresses and the request. Always delete the
**whole folder**, never one file, and cross it off the list.

- **A finished change or undo:** Lockjaw keeps its folder for 30 days after `done`
  or `undone`, then deletes it. Until an undo says `undone`, keep its folder and
  the original one.
- **A refused attempt:** delete it once it's certain that nothing was recorded. A
  dry run never records anything. For an apply, first make sure no run of it is
  still going, on any machine. Then look for the `id` in its `plan.json`:

  ```sql
  SELECT id FROM egghead_User WHERE id = 'the account id';
  SELECT id, state, createdAt FROM egghead_MemberEmailChange
  WHERE userId = 'the account id';
  ```

  - **The first query must find the account,** on the database and branch in
    `target.txt`. If it doesn't, an empty second result proves nothing.
  - **A refused change:** delete its folder only if no row has that `id`.
  - **A refused undo** has the original change's `id`, so there is always a row.
    Delete the undo's folder only if that row says `done`. If it says
    `undo_pending`, keep both folders and finish the undo. If it says `undone`,
    run the undo's own apply once more first, as in
    ["If it stops partway"](#if-it-stops-partway).

- **The member is erased:** delete every folder for that member as soon as the
  pass reports a clean readback, refused attempts and undos included. If its
  receipt counted `unfinishedEmailChanges` for them, do
  [that step](erasure-cb-pass.md) first. Find the folders in the list by account
  id, because one member can have several cases. Look through it by case too: a
  request refused for a wrong account id has the member's addresses under another
  id. **Run this before you delete them, and again after.** Before, it must list
  files in the folders you found. If it doesn't, `CUSTODY` or `USER_ID` is wrong. It
  can't list a request for another account id, or an undo refused at its dry run, so
  find those in the list. After, it must print nothing:

  ```sh
  USER_ID="the account id"
  find "${CUSTODY:?}" -path '*/member-email-change-*' -type f \
    -exec grep -lF -- "${USER_ID:?}" {} +
  ```

## If it stops partway

Run the same command again, with the same files, one run at a time. It picks up
where it stopped, and running it after it finished changes nothing. A run that
picks up ends the member's sessions and unused links again, including any opened
with the new address since.

`STRIPE_FAILED` means our database has the new address and Stripe may not. The
old address is already out. Run it again soon: until the two agree, checkout stays
shut for the member and the change can't be undone.

`TRY_AGAIN` and `UNEXPECTED_FAILURE` mean run the same command again, too. If it
keeps happening, a person has to look.

`MARKETING_LIST_UNAVAILABLE` means check `EGGHEAD_MARKETING_OPT_OUT` first.
This refusal is expected between steps 1 and 5 of the
[marketing setup](../../apps/web/src/marketing/README.md#before-enabling).
After setup, check the marketing key, marker and database permissions.
A move or undo already waiting on Stripe can finish without the marketing list.

**`CHANGED_SINCE`: run the same command once more, and only once.** Two runs at the
same time can stop one of them with nothing wrong.

- `alreadyDone` means the other run finished it, and the member still has this
  change's address. There is nothing to repair.
- `CHANGE_ALREADY_UNDONE` means it was undone since. Stop. The slow run may have
  put the new address back in Stripe, so a person checks each of the member's
  customers there by hand.
- Anything else, `CHANGED_SINCE` again included: stop. A person has to look. A
  later change may have moved the member on, and Stripe may have the wrong address.

**`CHANGE_ALREADY_UNDONE`: stop.** Somebody undid this change, probably on purpose.
Never make it again, in this folder or a new one, unless Support asks for it as a
new request.

`ADDRESS_SUPPRESSED`: stop. See the end of the next section. With
`CHANGE_PENDING`, the account has already moved.

**If the code says the command, its files or its credentials are wrong, fix that and
run the same command again.** That's `INPUT_INVALID`, `LINKED_ACCOUNTS_UNCONFIRMED`,
`APPROVAL_REQUIRED`, `WRONG_DATABASE` and `KEY_MISMATCH`. For `PLAN_MISMATCH`, check
the files and `--expect-plan` against `dry-run.txt` first.

**For any other refusal from an undo's apply, the steps below don't fit.** Keep both
folders, make sure no run of it is still going, and look at the original change's
row, as in ["What to keep, and when to delete it"](#what-to-keep-and-when-to-delete-it):

- `undo_pending`: run the undo's own apply again, with its own plan.
- `done`: do a new undo dry run, in a new folder.
- `undone`: run the undo's own apply once more. If it says `alreadyDone`, it
  finished. If it refuses, a person checks the account and Stripe.

For any other refusal from a change's apply:

1. **Keep the old folder and its receipt.** If the change was recorded, that
   receipt is the only way to finish or undo it. Save these before you make a new
   one, or "the old apply" will use the wrong files:

   ```sh
   OLD_PRIVATE="$PRIVATE"
   OLD_PLAN_SHA="$PLAN_SHA"
   OLD_LINKED="$LINKED"
   ```

   This is the old apply, for the steps below:

   ```sh
   EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
     --request "$OLD_PRIVATE/request.json" --plan "$OLD_PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply \
     --expect-plan "$OLD_PLAN_SHA" --confirm-linked-accounts "$OLD_LINKED" \
     --receipt "$OLD_PRIVATE/receipt.json"
   ```

2. Do a new dry run in a new folder.
3. If that says `ANOTHER_CHANGE_UNFINISHED` or `ACCOUNT_EMAIL_MISMATCH`, the first
   change was probably recorded. Run the old apply again. It finishes the change,
   or says it's already done. If it refuses, a person has to look. Don't start
   another change on top of it.
4. If the new dry run passes, run the old apply once more before you trust it. A
   change can have finished without printing so.
   - `done`: you are finished.
   - `CHANGED_SINCE`, `CHANGE_ALREADY_UNDONE` or `ADDRESS_SUPPRESSED`: stop, as
     above. The new dry run can pass because the change was undone, and applying it
     would repeat a mistake somebody has already put right.
   - `STRIPE_FAILED`, `TRY_AGAIN` or `UNEXPECTED_FAILURE`: keep to the old folder.
   - Any other refusal: run the queries in
     ["What to keep, and when to delete it"](#what-to-keep-and-when-to-delete-it).
     Go on in the new folder only if the account is found and no row has the `id` in
     `$OLD_PRIVATE/plan.json`. If there is a row, in any state, stop. A person has
     to look.

### A pending change that keeps refusing

It can't go forward or be undone until Stripe and our database agree about whose
each customer is. Never edit its row, and never start another change on top of it.

1. Find the customer that stops it. It was mapped to another account, its owner
   changed, or it has an address that is neither of the two.
2. A person works out whose it is.
   - **It really belongs to someone else now: leave it with them.** Never map it
     back to get past this. Page Piston. The change stays pending until there is a
     reviewed fix.
   - **It's this member's and one fact is wrong:** put that right. It's the
     mapping, the owner, or the address in Stripe, which must become one of the
     change's two addresses. Piston reviews the fix before anyone makes it.
3. Run the same apply again. It finishes the change.
4. If the new address was the mistake, undo it now.

`ADDRESS_SUPPRESSED` is different: an erasure has begun for one of the addresses.
Stop, and leave it to [the erasure runbook](erasure-cb-pass.md). The pass doesn't
need the change to finish. It erases the account from either pending state and
deletes the change's row with it. It finds the member's Stripe customers by their
saved ids, so one that still has the other address is checked too. It never writes
to Stripe, so that customer keeps the address it has. The erasure runbook says who
deals with that.

## Undo

Use it for a mistyped address, or when Support finds the request was wrong. If
Rails owns the member's email, change it back in Rails first and wait for the
next identity index load. Until the undo runs, the Rails import holds that
member and its gate fails, so undo soon after the load. Once the index is sealed,
there is nothing to change in Rails: undo at once.

**Finish the change first.** An undo refuses with `ANOTHER_CHANGE_UNFINISHED`
until the change reports `done`. If it stopped partway, run its apply again.

**Then make sure no other run of it is still going,** on any machine. One that was
already writing to Stripe could put the new address back after the undo. It would
say `CHANGED_SINCE`, but it can't take that write back.

Make a new private folder, as in ["Before you start"](#before-you-start). **Keep both
folders until it says `undone`.** Finishing an undo that stopped partway needs the
original receipt and the undo's own plan.

Dry run:

```sh
RECEIPT="/full/path/to/the/original/folder/receipt.json"
printf 'database: %s\nbranch: %s\nreceipt: %s\n' \
  "$DATABASE" "$BRANCH" "$RECEIPT" > "$PRIVATE/target.txt"
pnpm member:email-change --undo "$RECEIPT" \
  --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
  | tee "$PRIVATE/dry-run.txt"
```

`refusals` must be empty.

**Before you apply, open the receipt at `$RECEIPT` and the `request.json` beside
it.** Compare the case, the account id and both addresses, character by character,
with what Support asked you to undo. The output never shows an address, so nothing
else catches the wrong receipt. Support must also confirm that the member still
controls the address they're going back to. If anything doesn't match, stop.

Then apply that plan, starting within 24 hours. Both values come from the undo's
own dry run, not the original one:

```sh
PLAN_SHA="planSha256 from the undo's dry run"
LINKED="how many linked accounts the undo's dry run lists"
EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
  --undo "$RECEIPT" --plan "$PRIVATE/plan.json" \
  --database "$DATABASE" --branch "$BRANCH" --apply \
  --expect-plan "$PLAN_SHA" --confirm-linked-accounts "$LINKED"
```

`"state":"undone"` means everything agrees. It ends every session again.

It runs only while nothing else about the member changed: the same address,
linked accounts and Stripe customers, and nobody else on the old address. If its
dry run says `CHANGED_SINCE`, another one won't help. Go back to Support.

**Someone who moved more than once:** each change has its own receipt. Undo the
newest first, then the one before it.

## When someone else needs the old address

A company can give the old address to a new person. The new site won't sign them
up or seat them on a team with it.

**First ask them to use a different address,** or have the team invite a different
one. Say only that this address can't be used. Don't say that it was a member's,
or that anyone moved.

**If it has to be this address, release it.** A release opens the address for a new
sign-up, a team seat or another member's change. The member who left keeps their
account, their new address and everything in it. The new person gets nothing of
theirs. **A release has no undo,** and after it the original change can't be undone
either.

**First, Support confirms both of these:**

- **The new person has the mailbox.** They opened a link or answered a mail that
  **we sent** to the address in this case. A mail that only appears to come from it
  isn't enough, and neither is someone else asking for them.
- **The member who left said that they no longer use the address.** If they still use
  it, or don't answer, there is no release.

Support asks the member once, in one short mail to the address they have now: "Do you
still use the old address you had with us?" It has that one question, and there is no
reminder. Name the old address only if they changed it with us themselves. Never say
that somebody else wants it.

Until it's done, tell the new person that we can't open an account under this address
right now, and that another address works at once. Give no time and no reason.

**Then Support looks for these, and any of them stops the release.** Look even where
the dry run checks the same thing:

- an open request to erase someone that names this address, from either person. Finish
  it first: after a release, nobody can tell from the address alone who asked;
- somebody we must never contact, on either side;
- a plan or a seat still running under the old address, in Stripe or in Rails.

**Team invitations sent to the address stay good** for whoever has it. If the member
who left was ever invited to a team with it, ask the team's owner whether the new
person should have a seat.

**Run this, and every Rails access import and erasure pass after it, from the newest
`main`.** An older copy doesn't know a released address, and an older erasure pass could
take one person's request for the other's.

1. Make a new private folder, as in ["Before you start"](#before-you-start), and write
   `release.json` in it:

   ```json
   {
     "version": 1,
     "releaseEmail": "old@example.com",
     "supportReference": "case-456",
     "reviewer": "Who approved it"
   }
   ```

2. Dry run. It writes only `plan.json`.

   ```sh
   printf 'database: %s\nbranch: %s\n' "$DATABASE" "$BRANCH" > "$PRIVATE/target.txt"
   pnpm member:email-change --release "$PRIVATE/release.json" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. Read the result.
   - `refusals` must be empty. See the table below.
   - **Open `release.json` again** and compare the address with the case, character by
     character.
   - `changes` is how many members were moved off this address and still count as its
     former owners. It is nearly always 1. If it's more, each of them must have said
     that they no longer use the address.
   - `customersAtAddress` counts Stripe customers with this address that belong to no
     account here and have nothing running. They stay as they are, and the new person
     gets a customer of their own. If it isn't 0, look at them first. **If one could be
     the member's who left, stop:** a person has to sort that out. An old plan there can
     also stop the new person from buying. If the number changes before the apply, the
     apply refuses with `PLAN_MISMATCH`.

4. Apply that plan, starting within 24 hours:

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
     --release "$PRIVATE/release.json" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" --apply --expect-plan "$PLAN_SHA"
   ```

   `"state":"released"` means the address is open. If the run stops or fails, run the
   same command again. It does the whole release or none of it, and `alreadyDone` means
   an earlier run did it.

5. Ask the new person to try again. If they were invited to a team, they use the same
   invitation.

6. Keep the folder for 30 days, like [a finished change's](#what-to-keep-and-when-to-delete-it).
   A release writes no receipt. The folder holds the address and no account id, so write
   `release` in Lockjaw's list where the id would go. If the member who left or the new
   person is erased before then, delete the folder with theirs.

These still know that the member left the address:

- The Rails import never puts it back on them.
- **A request to erase someone at it always stops,** until Support knows which of the two
  is asking. ["A released address"](erasure-cb-pass.md#a-released-address) says how to
  file it then.

## On import day

The Rails access import never puts a recorded old address back. If the Rails
export still has it, the import holds that member and **its gate fails for the
whole run**, with `emailUpdateHeld` above zero in the receipt. The member keeps
their access. That is intended, and a person has to look:

- **They changed it back in Rails.** Ask Support which address they want. Undo
  the change here, or change Rails to the new address.
- **An undo is half done.** Rails has the first address again and the undo here
  hasn't run. Run it.

Then take a fresh export and run the import again. Don't edit or delete the
`egghead_MemberEmailChange` row to get past it.

`emailUpdateHeld` counts other held addresses too, so it isn't always this.

## Once the index is sealed

The identity index says which Rails account an address belongs to. Sealed, it stays as it
was on the day of its last load, for good. ["Sealing the
index"](erasure-cb-pass.md#sealing-the-index) says how and when.

**From then on the account says who a member is,** by its own link to Rails, whatever
address the index has. No Rails step comes first any more, and no index row is changed or
deleted. The script goes by the same setting as web, `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN`:

- **Without it,** a change refuses with `RAILS_INDEX_UNAVAILABLE` once the last load is 72
  hours old. Before that it can refuse with `CHANGE_RAILS_FIRST`. Set it, and don't change
  anything in Rails.
- **A plan from before the seal starts nothing after it,** and the other way round. It
  refuses with `PLAN_MISMATCH`. Do a new dry run. A change or an undo that had already
  started finishes with its own plan, and a receipt from before the seal still undoes.

**Before the seal, finish every open change:** run every apply until it says `done` or
`undone`. If Rails already has a member's new address, finish that change here too. Sealed,
the script no longer takes Rails' word that a member has moved, and refuses with
`ACCOUNT_EMAIL_MISMATCH`.

**`RAILS_IDENTITY_CONFLICT` means another old account has one of the two addresses.** The
dry run counts them: `otherRailsAccounts` is how many, and `otherRailsAccountsHere` how
many of those have an account on the new site.

- **Both are the same number:** it can be a spare account. Go on below.
- **`otherRailsAccountsHere` is smaller:** at least one exists only in the index, and
  nothing here can move it. Stop and page Piston. Offer the member a different address.
- **The member's own account isn't linked to Rails** (`onRails` is `false`): the old account
  can be theirs or somebody else's. Stop and page Piston.

On a release it means that the address belongs to an old account that nobody moved off it.
Whoever signed up there would be tied to that account. Stop, too.

**Never tell the member that somebody else has the address,** and never name it.

### A spare account, once sealed

The two conditions in ["When the new address belongs to a spare
account"](#when-the-new-address-belongs-to-a-spare-account) stay: the member has opened a
link sent to the spare's address, and the spare has nothing of its own. Then:

1. Change the spare's address with this script, to `parked-<spare's Rails id>@example.com`.
2. [Release](#when-someone-else-needs-the-old-address) the address it had. Both confirmations
   there come from the same person here. `changes` must be 1.
3. Do a new dry run for the member, onto the released address.

That is three folders, three dry runs and three applies. Until the third is done, the
member keeps the address they have.

### Erasing someone who changed their address

- **The member who left:** the erasure pass finds their rows by Rails id, so the row at the
  old address goes with them. The daily `--check-seal` stays green.
  **Don't delete them in Rails once the address is released:** Rails still has them there, and
  would block it for its new owner. ["An old member"](erasure-cb-pass.md#an-old-member) says
  how to file them.
- **The new owner of a released address:** the pass deletes only their account. The old
  member's row at that address stays, and so does everything else of theirs. ["A released
  address"](erasure-cb-pass.md#a-released-address) says how to file them.

## Refusals

**An apply that refuses may already have saved an earlier step.** Follow "If it
stops partway" before you treat the change as not made.

| Code                                                                                                       | What to do                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHANGE_RAILS_FIRST`                                                                                       | Rails still owns this member's email. Change it in Rails, wait for the next identity index load, then dry run again. On a release: Rails still has the address, on the member who left or on somebody else. Whoever has it there changes it first. Once web has the seal, this means that the setting is missing here. |
| `RAILS_BILLING_NOT_MOVED`                                                                                  | Rails bills them and its Stripe customer still has the old address. Rails updates it soon after its own change. If it stays, Rails has to be fixed. Once Rails is off, stop and page Piston.                                                                                                                           |
| `RAILS_INDEX_UNAVAILABLE`                                                                                  | The identity index is stale or has the wrong key. Load it first. Once web has the seal: the setting is missing or wrong here.                                                                                                                                                                                          |
| `RAILS_IDENTITY_CONFLICT`                                                                                  | Rails has one of the addresses on another person, or on nobody. A person has to look. Once sealed, see ["Once the index is sealed"](#once-the-index-is-sealed).                                                                                                                                                        |
| `NEW_ADDRESS_TAKEN`, `NEW_ADDRESS_WAS_ANOTHER_MEMBERS`                                                     | Another account has it, had it, or has one that only differs by case or accents. Support decides. On a release: there is an account at the address already, so a release wouldn't change anything.                                                                                                                     |
| `NEW_ADDRESS_RESERVED`, `CHECKOUT_IN_PROGRESS`                                                             | A sign-up or checkout is open. Wait for it to finish or expire. On a release, a finished sign-up counts too, until its row is deleted about a week after it expires.                                                                                                                                                   |
| `ADDRESS_SUPPRESSED`, `ACCOUNT_ERASED`                                                                     | An erasure applies. Stop. The erasure pass can finish even if this change stopped partway.                                                                                                                                                                                                                             |
| `ACCOUNT_BANNED`, `ACCOUNT_IS_STAFF`                                                                       | Not handled here.                                                                                                                                                                                                                                                                                                      |
| `ACCOUNT_NOT_FOUND`, `ACCOUNT_EMAIL_MISMATCH`, `NEW_ADDRESS_UNUSABLE`, `SAME_ADDRESS`                      | The request is wrong. Check it with Support. Once sealed, it also comes when only Rails had moved the member.                                                                                                                                                                                                          |
| `STRIPE_CUSTOMER_UNCLEAR`, `STRIPE_CUSTOMER_UNMAPPED`, `STRIPE_EMAIL_UNEXPECTED`, `STRIPE_READ_INCOMPLETE` | A Stripe customer doesn't clearly belong to this member, or its owner is changing. A person has to look. On a release: a customer that still has the address belongs to an account, or still bills.                                                                                                                    |
| `BILLING_NOT_THIS_MEMBERS`                                                                                 | Someone else's membership is billed to one of the addresses. A person has to look.                                                                                                                                                                                                                                     |
| `ANOTHER_CHANGE_UNFINISHED`                                                                                | An earlier change, or the one you want to undo, is waiting on Stripe. Finish it from its own folder first.                                                                                                                                                                                                             |
| `CHANGE_NOT_RECORDED`, `CHANGE_ALREADY_UNDONE`                                                             | On an undo: there is nothing to undo, or it is undone already. Check that this is the right receipt. On an apply, somebody undid this change. Stop, and don't make it again. On a release: no member was moved off this address, or they were moved back, so something else is in the way.                             |
| `CHANGE_RELEASED`                                                                                          | The old address was opened to somebody else. On a release: nothing is left to do. On an undo: stop. If the member wants to go back, that's a new change, and only while nobody else has the address.                                                                                                                   |
| `OLD_ADDRESS_HELD_BY_ANOTHER_ACCOUNT`                                                                      | Rails already moved the member, and someone else has the old address now. Ending its access could hurt them. A person has to look.                                                                                                                                                                                     |
| `STRIPE_FAILED`                                                                                            | Our database has changed and Stripe may not have. Run the same command again soon.                                                                                                                                                                                                                                     |
| `TRY_AGAIN`                                                                                                | Another run, a checkout or a sign-up had the same rows. Another run may have recorded the change. Wait a minute, then run the same command again. If it keeps happening, look for another run before you retry.                                                                                                        |
| `UNEXPECTED_FAILURE`                                                                                       | The outcome is unknown. Keep the folder and run the same command again. If it repeats, a person has to look.                                                                                                                                                                                                           |
| `PLAN_EXPIRED`                                                                                             | The dry run is over 24 hours old. Do a new one in a new folder.                                                                                                                                                                                                                                                        |
| `PLAN_MISMATCH`                                                                                            | The plan file or `--expect-plan` is wrong, or something changed since the dry run. Follow "If it stops partway". The seal counts as a change.                                                                                                                                                                          |
| `CHANGED_SINCE`                                                                                            | On an undo's dry run, something else about the member changed. On an apply, the account or its record moved during the run, or since it finished. Run the same command once more, and follow "If it stops partway".                                                                                                    |
| `CHANGE_PENDING`                                                                                           | It comes with another code, which says what to do. The account has moved, and the change wasn't finished when this run last checked. A refusal without it proves nothing. Either way, the change's row decides.                                                                                                        |
| `LINKED_ACCOUNTS_UNCONFIRMED`, `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID`      | The command, its files or its credentials are wrong. This run wrote nothing.                                                                                                                                                                                                                                           |

## Before the first real member

Wait for both of these. The proof below doesn't have to.

1. **The erasure pass checks who had an address** (`askedHmac`, in
   `docs/runbooks/erasure-cb-pass.md`). It ships with this script.
2. **A former address gets an email that helps.** Until then, someone who signs up
   with one is sent to buy on the existing site, though their membership is here.

## Prove it once in production

Before the first real member, run the whole thing on a throwaway member.

**Never use the permanent test member.** Its mailbox is tied to its exact
address, and our sign-in tests depend on it.

Use a separate member that exists only on the new site and has no Rails account.
It needs two test addresses whose mail you can read, and **one Stripe customer of
ours**: mapped to the account, and owned by CourseBuilder. Without one, the proof
never touches Stripe.

1. Sign in as the member with the first address. Keep that browser open. Ask for
   a second sign-in link and don't click it.
2. Dry run. `customersToChange` must be 1. Then apply, from the first address to
   the second.
3. Check that:
   - the customer has the second address in Stripe;
   - the open browser is signed out;
   - the unused link doesn't sign in;
   - asking for a link with the first address sends no sign-in link;
   - asking with the second address does, and it opens the same account.
4. Run the apply again. It reports `alreadyDone` and changes nothing.
5. Undo it from the receipt. Check that the first address signs in, the second
   doesn't, and the customer has the first address again.
6. Leave the member on its first address, or remove it with the erasure runbook.
7. Delete both private folders, and cross them off the list.
