# Change a member's email

`pnpm member:email-change` moves one member to a new email address, or undoes a
move it made. It is an operator script. There is no page for it, and it takes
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

It prints counts, codes and short hashes. It never prints an address, a name or
a Stripe id.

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
- A new private folder for each attempt, on durable storage outside the
  repository, never a temporary directory. The folder needs mode 0700 and every
  file in it 0600:

  ```sh
  umask 077
  PRIVATE="$(mktemp -d "$CUSTODY/member-email-change-XXXXXX")"
  ```

  `$CUSTODY` is Lockjaw's own private folder.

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

2. Dry run. It writes only `plan.json`.

   ```sh
   pnpm member:email-change --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database <name> --branch <branch>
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
   - `feedTokens` counts feed URLs that keep working. If someone else has the old
     mailbox and this isn't zero, tell Support before you apply.

4. **Check each linked GitHub account.** The hash in the output can't say whose
   it is, and the count alone isn't a check.
   - Lockjaw reads the member's `providerAccountId` from `egghead_Account`,
     privately, and looks up its public username
     (`https://api.github.com/user/<id>`).
   - Support asks the member for their GitHub username, without saying what we
     found.
   - The two must match, for every account. If one doesn't, or nobody can confirm
     it, stop.

5. Apply that exact plan within 24 hours. `--expect-plan` is `planSha256` from
   the dry run, and `--confirm-linked-accounts` is the number of accounts that
   matched. The plan covers the whole request, so changing the case reference or
   the reviewer needs a new dry run.

   ```sh
   EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database <name> --branch <branch> --apply \
     --expect-plan <sha256> --confirm-linked-accounts <n> \
     --receipt "$PRIVATE/receipt.json"
   ```

   `"state":"done"` means everything agrees.

6. Keep `receipt.json`. It is the only way to undo, and it holds both addresses.
   Lockjaw keeps it privately for 30 days after `done`, then deletes it. If the
   member is erased, Lockjaw deletes it at once.

## If it stops partway

Run the same command again, with the same files, one run at a time. It picks up
where it stopped, and running it after it finished changes nothing. A run that
picks up ends the member's sessions and unused links again, including any opened
with the new address since.

`STRIPE_FAILED` means our database has the new address and Stripe may not. The
old address is already out. Run it again soon: until the two agree, checkout stays
shut for the member and the change can't be undone.

`TRY_AGAIN` means run the same command again, too.

For any other refusal from an apply:

1. **Keep the old folder and its receipt.** If the change was recorded, that
   receipt is the only way to finish or undo it.
2. Do a new dry run in a new folder.
3. If that says `ANOTHER_CHANGE_UNFINISHED` or `ACCOUNT_EMAIL_MISMATCH`, the first
   change was probably recorded. Go back to the old folder and run its apply
   again. It finishes the change, or says it's already done. If it refuses, a
   person has to look. Don't start another change on top of it.
4. If the new dry run passes, run the old folder's apply once more before you
   trust it. A change can have finished without printing so. If the old apply says
   `done`, you are finished. Go on in the new folder only if it refuses again.

### A pending change that keeps refusing

It can't go forward or be undone until Stripe and our database agree about whose
each customer is. Never edit its row, and never start another change on top of it.

1. Find the customer that stops it. It was mapped to another account, its owner
   changed, or it has an address that is neither of the two.
2. A person works out whose it is and puts that one fact right: the mapping, the
   owner, or the address in Stripe. Piston reviews the fix before anyone makes it.
3. Run the same apply again. It finishes the change.
4. If the new address was the mistake, undo it now.

`ADDRESS_SUPPRESSED` is different: an erasure has begun for one of the addresses.
Stop, and leave it to the erasure runbook.

## Undo

Use it for a mistyped address, or when Support finds the request was wrong. If
Rails owns the member's email, change it back in Rails first and wait for the
next identity index load. Until the undo runs, the Rails import holds that
member and its gate fails, so undo soon after the load.

**Finish the change first.** An undo refuses with `ANOTHER_CHANGE_UNFINISHED`
until the change reports `done`. If it stopped partway, run its apply again.

**Then make sure no other run of it is still going,** on any machine. One that was
already writing to Stripe could put the new address back after the undo. It would
say `CHANGED_SINCE`, but it can't take that write back.

Use a new private folder. `$RECEIPT` is the original change's `receipt.json`, in
its own folder.

Dry run:

```sh
pnpm member:email-change --undo "$RECEIPT" \
  --plan "$PRIVATE/plan.json" --database <name> --branch <branch>
```

Then apply that plan within 24 hours. `--expect-plan` is `planSha256` from the
undo's own dry run, not the original one:

```sh
EGGHEAD_MEMBER_EMAIL_CHANGE_APPROVED=true pnpm member:email-change \
  --undo "$RECEIPT" --plan "$PRIVATE/plan.json" \
  --database <name> --branch <branch> --apply \
  --expect-plan <sha256> --confirm-linked-accounts <n>
```

`"state":"undone"` means everything agrees. It ends every session again.

It runs only while nothing else about the member changed: the same address,
linked accounts and Stripe customers, and nobody else on the old address. If it
says `CHANGED_SINCE`, another dry run won't help. Go back to Support.

**Someone who moved more than once:** each change has its own receipt. Undo the
newest first, then the one before it.

## When someone else needs the old address

A company can give the old address to a new person. The new site won't sign them
up or seat them on a team with it, and there is no tool to reopen it yet. Ask
them to use a different address, or have the team invite a different one. Don't
edit the table to get past it.

**Say only that this address can't be used.** Don't say that it was a member's, or
that anyone moved.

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

## Refusals

**An apply that refuses may already have saved an earlier step.** Follow "If it
stops partway" before you treat the change as not made.

| Code                                                                                                       | What to do                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHANGE_RAILS_FIRST`                                                                                       | Rails still owns this member's email. Change it in Rails, wait for the next identity index load, then dry run again.                                                                                            |
| `RAILS_BILLING_NOT_MOVED`                                                                                  | Rails bills them and its Stripe customer still has the old address. Rails updates it soon after its own change. If it stays, Rails has to be fixed.                                                             |
| `RAILS_INDEX_UNAVAILABLE`                                                                                  | The identity index is stale or has the wrong key. Load it first.                                                                                                                                                |
| `RAILS_IDENTITY_CONFLICT`                                                                                  | Rails has one of the addresses on another person, or on nobody. A person has to look.                                                                                                                           |
| `NEW_ADDRESS_TAKEN`, `NEW_ADDRESS_WAS_ANOTHER_MEMBERS`                                                     | Another account has it, had it, or has one that only differs by case or accents. Support decides.                                                                                                               |
| `NEW_ADDRESS_RESERVED`, `CHECKOUT_IN_PROGRESS`                                                             | A sign-up or checkout is open. Wait for it to finish or expire.                                                                                                                                                 |
| `ADDRESS_SUPPRESSED`, `ACCOUNT_ERASED`                                                                     | An erasure applies. Stop.                                                                                                                                                                                       |
| `ACCOUNT_BANNED`, `ACCOUNT_IS_STAFF`                                                                       | Not handled here.                                                                                                                                                                                               |
| `ACCOUNT_NOT_FOUND`, `ACCOUNT_EMAIL_MISMATCH`, `NEW_ADDRESS_UNUSABLE`, `SAME_ADDRESS`                      | The request is wrong. Check it with Support.                                                                                                                                                                    |
| `STRIPE_CUSTOMER_UNCLEAR`, `STRIPE_CUSTOMER_UNMAPPED`, `STRIPE_EMAIL_UNEXPECTED`, `STRIPE_READ_INCOMPLETE` | A Stripe customer doesn't clearly belong to this member, or its owner is changing. A person has to look.                                                                                                        |
| `BILLING_NOT_THIS_MEMBERS`                                                                                 | Someone else's membership is billed to one of the addresses. A person has to look.                                                                                                                              |
| `ANOTHER_CHANGE_UNFINISHED`                                                                                | An earlier change, or the one you want to undo, is waiting on Stripe. Finish it from its own folder first.                                                                                                      |
| `CHANGE_NOT_RECORDED`, `CHANGE_ALREADY_UNDONE`                                                             | There is nothing to undo, or it is undone already. Check that this is the right receipt.                                                                                                                        |
| `OLD_ADDRESS_HELD_BY_ANOTHER_ACCOUNT`                                                                      | Rails already moved the member, and someone else has the old address now. Ending its access could hurt them. A person has to look.                                                                              |
| `STRIPE_FAILED`                                                                                            | Our database has changed and Stripe may not have. Run the same command again soon.                                                                                                                              |
| `TRY_AGAIN`                                                                                                | Another run, a checkout or a sign-up had the same rows. Another run may have recorded the change. Wait a minute, then run the same command again. If it keeps happening, look for another run before you retry. |
| `UNEXPECTED_FAILURE`                                                                                       | The outcome is unknown. Keep the folder and run the same command again. If it repeats, a person has to look.                                                                                                    |
| `PLAN_EXPIRED`                                                                                             | The dry run is over 24 hours old. Do a new one in a new folder.                                                                                                                                                 |
| `PLAN_MISMATCH`                                                                                            | Something changed since the dry run. Follow "If it stops partway".                                                                                                                                              |
| `CHANGED_SINCE`                                                                                            | On an undo, something else about the member changed. On an apply, the account or its record moved during the run, and Stripe may have the wrong address. A person has to compare the two.                       |
| `LINKED_ACCOUNTS_UNCONFIRMED`, `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID`      | The command, its files or its credentials are wrong. This run wrote nothing.                                                                                                                                    |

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
7. Delete the private folder.
