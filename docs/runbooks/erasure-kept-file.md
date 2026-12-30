# Deletions once Rails is off: the kept file

A deletion has to know what the old site knew about the person: whether they pay, whether they came back, and which account is theirs. Until Rails goes off, [the export in Rails](erasure-cb-pass.md#rails-read-and-erasure-date-authority) answers that. After that, the kept file does.

**It is made once, right after Rails stops writing, and never again.** Without it, nobody who came from the old site can be deleted any more.

- `pnpm erasure:kept-file` makes the file, answers from it, and takes deleted people out of it.
- `pnpm erasure:old-site-only` deletes somebody who only has an account on the old site.

Both print counts, codes and fingerprints. They never print an address.

## What is in it

One line for each account that still had an address on the old site: its Rails id, hashes of its addresses, when it was made and last used, its Stripe customers, its plans and its purchases. Then the last evidence for everybody Rails had deleted and our own pass hadn't finished.

No address is in it. It is encrypted, and only the suppression key opens it. It is still personal data. Keep it in Lockjaw's private storage with mode 0600, and never copy it into a ticket, a log or the Brain.

It says itself until when it may be used, with `--keep-until`. After that every command refuses `KEPT_FILE_EXPIRED`. **Then destroy it, with every copy.**

## Make it

Each step waits on the one before. Lockjaw runs them.

1. **Rails writes nothing any more:** no sign-in, no sale, no deletion. Write down the time. That is `--closed-at`. **Then load the block list once more, and after it the sign-up index,** with the daily jobs' own commands. Only go on once both are read back. Somebody Rails deleted since the last daily load would otherwise stay off the block list and in the index. If they have no account here, nothing below notices.
2. **The last evidence of the open deletions.** Run the [first handoff](erasure-cb-pass.md#first-handoff-schema-and-hashed-candidates), and the export in Rails for its candidates, once more. This needs a Rails that still runs but no longer writes. **Settle every deletion whose Rails account the evidence can't name,** while Rails can still be asked. Such a deletion can never be taken out of the file again. `--build` counts them as `openDeletionsWithoutId`.
3. **The export from Rails' database,** through a login that can only read:

   ```sh
   umask 077
   psql -X "$RAILS_READONLY_DATABASE_URL" \
     -f scripts/sql/rails-kept-file.sql -o "$PRIVATE/rails-kept.jsonl"
   ```

   **This file has every old member's address.** Destroy it as soon as step 5 is done. Take it from the primary: on a copy that follows it, the export stops, because a copy can lag behind and says nothing about it.

4. **Build it:**

   ```sh
   pnpm erasure:kept-file --build \
     --export "$PRIVATE/rails-kept.jsonl" --export-sha "$EXPORT_SHA" \
     --deletions "$PRIVATE/rails.sealed" --deletions-sha "$DELETIONS_SHA" \
     --closed-at "$CLOSED_AT" --keep-until "$KEEP_UNTIL" --approval "<approval>" \
     --out "$PRIVATE/rails-kept.sealed"
   ```

   It needs `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`, `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY` and a read-only `ERASURE_CB_DATABASE_URL`. It writes nothing to the database.

5. **Check it before Rails goes off:**
   - `users` has to be Rails' own count of accounts, and `people` its count of those with an address.
   - **`newestAccountAt` and `newestPurchaseAt` have to be what live Rails says:** its newest account that still has an address, and the newest purchase of such an account. Ask the server Rails itself uses. An older time means that the export came from a restored copy, which looks like a primary and has whole counts of its own.
   - `openDeletionsWithoutId` has to be 0. If it isn't, settle those first and take the evidence again.
   - `deletedInRailsAndBack` are people Rails deleted who proved their address here since. They stay. `<out>.came-back.json` names them: look at each while Rails can still be asked, because somebody may have asked again after they came back.
   - `unknownToRails` are accounts here whose Rails id the export doesn't have. `<out>.unknown-to-rails.json` names them. Expect only our own stand-ins, and accounts without an address in Rails. Page Piston about any other: Rails lost them, or the export isn't whole.
   - **`scrambledHere` has to be 0. Page Piston if it isn't.** These are accounts that came here with the scrambled address Rails leaves behind when it deletes somebody. `<out>.scrambled-here.json` names them. They don't stop the file, because their address here says itself that they were deleted, so they can still be found once Rails is off. But whatever else we have about them, such as a name, is still here and has to go. **Don't keep this file.** Once they are cleared, destroy it and build again. Only a build that prints 0 counts.
   - **Destroy these private lists, and those of every earlier try, once the file is good** and somebody has been through them. That includes `<out>.missing-deletions.json`. A try with the same `--out` replaces its own lists, and one with another `--out` leaves the old ones.
   - `droppedAsDeleted` are people we had deleted here and Rails still had. Compare it with [the list of old members deleted by a direct request](erasure-cb-pass.md#an-old-member).
   - Run `--evidence` for the candidates of step 2, and a dry run of the pass with it. It has to put everybody where the dry run with Rails' own evidence puts them. Explain every difference first.
   - **One difference is expected: old plans that only copy another.** Rails' own evidence calls an old plan running for as long as nobody cancelled it. In the file, one without a Stripe id doesn't run if the account has a plan at Stripe that is paid until the same day: Stripe answers for both. Any other plan without a Stripe id runs only until its own date.

6. Keep `keptSha256`, and keep the file twice, on two hosts. Rails can go off now.

| Code                                                          | What it means                                                                                                                                                                         |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KEPT_EXPORT_BEFORE_CLOSING`, `KEPT_DELETIONS_BEFORE_CLOSING` | The export, or the evidence, was taken before `--closed-at`. Something could still change after it. Take it again                                                                     |
| `KEPT_DELETIONS_OUTDATED`                                     | Somebody has an account at the address of a deleted person, and the evidence doesn't know them. Take the evidence again                                                               |
| `KEPT_FILE_CUT_SHORT`, `KEPT_EXPORT_COUNTS_DIFFER`            | The export isn't whole. Take it again                                                                                                                                                 |
| `KEPT_EXPORT_INVALID`                                         | A line isn't what the export writes, or the file isn't UTF-8. Page Piston                                                                                                             |
| `KEPT_WRITES_AFTER_CLOSING:<number>`                          | So many accounts have a sign-in, plan or purchase from after `--closed-at`, or were made after it. The time is wrong, or Rails still wrote. Find out which, and take the export again |
| `KEPT_DELETIONS_INCOMPLETE`                                   | The evidence doesn't say that Rails was read in full for an open deletion. Take it again with the exporter from the newest `main`                                                     |
| `RAILS_EVIDENCE_OUTDATED`                                     | The evidence comes from an older exporter that didn't ask everything yet. Take it again with the exporter from the newest `main`                                                      |
| `KEPT_DELETIONS_MISSING:<number>`                             | Rails deleted so many people who still have an account here, and the evidence doesn't have them. See below                                                                            |
| `FILE_SHA_MISMATCH`, `PRIVATE_FILE_REQUIRED`                  | Another file than the fingerprint says, or one that others can read                                                                                                                   |
| `KEPT_FILE_INVALID`                                           | The wrong suppression key, or a damaged file. Take the other copy                                                                                                                     |

**`KEPT_DELETIONS_MISSING` stops the file, because nobody could find these people once Rails is off.** `<out>.missing-deletions.json` names them, by their account here and their Rails id. It is private. Page Piston with the number. Usually one of these is why:

- Their address isn't on the block list. Do the [suppression load](erasure-suppression.md) once more, then take the evidence again.
- They have another address here than Rails had. The block is on the old one. This needs [the way for a member who moved](erasure-cb-pass.md#an-old-member), before Rails goes off.

Then build again.

## Delete somebody who has an account here

[The pass](erasure-cb-pass.md) works as before, with its requests, checks and approvals. Only one thing changes: wherever it asks for Rails evidence, make it from the kept file.

```sh
pnpm erasure:kept-file --evidence \
  --kept "$PRIVATE/rails-kept.sealed" --kept-sha "$KEPT_SHA" \
  --candidates "$PRIVATE_RUN/prepare.json.candidates.json" \
  --out "$PRIVATE_RUN/rails.sealed"
```

`railsSha256` is the pin for `--rails-sha`. Every run needs a new name for `--out`. Make the evidence again for the apply, from the same file: the pass takes none that is older than 15 minutes, and refuses `ERASURE_AUTHORITY_CHANGED` if the kept file is another one than at the dry run.

**Look at `contactOnly` before anybody approves the plan.** It counts the candidates whose address is no login of the old site, and yet another address of some old account there. The evidence says that nobody had the address, and that's right: a contact proves nothing. But it can be the person's own old account, and that one would stay behind. `<out>.contact-only.json` has the hashes of those addresses. It is private, and is deleted with the evidence.

- **Support asks each of them openly:** "Did you ever use another email address with us?" Never say that we found one, and never hint at it. It can be a stranger's account.
- If they name one, they prove that address too, and its account goes by its own request.
- If they don't, go on. It holds nobody.

**Whether a plan still runs:** the file only knows what was so when Rails closed.

- **A plan at Stripe:** Stripe says it, every time. A plan Stripe can't find holds the person with `STRIPE_ID_UNRESOLVED`, and so does an answer that never came.
- **An old plan that only copies one at Stripe** doesn't count: Stripe answers for both.
- **Any other plan** runs until the day it was paid for. If the old site had no such day, the person holds as `paid`. Page Piston with the case: a person has to find out.

### After every run

```sh
pnpm erasure:kept-file --drop-deleted \
  --kept "$PRIVATE/rails-kept.sealed" --kept-sha "$KEPT_SHA" \
  --out "$PRIVATE/rails-kept.next.sealed"
```

It writes the file again without everybody who has a deletion mark. Compare `dropped` with the number of old members the run deleted. Then keep the new file twice, write down its `keptSha256`, and **destroy the old file and every copy of it.** The command says so too (`destroy`). Until that is done the person isn't gone. `--evidence` refuses `KEPT_FILE_HAS_DELETED_PEOPLE` until you have done it.

## Somebody who only has the old account

They write to us and want to be deleted, and they have no account here. What we have about them is their rows in the sign-up index, maybe an old feed address, maybe a refusal of marketing mail, and their line in the kept file. The pass can't find them, because it works by accounts here.

**Look them up at Customer.io first, and write down their contact and profile ids.** A refusal from a mail link names only the contact, so this command can't find it from the address. If [the list](../../apps/web/src/marketing/README.md) has a row for one of those ids, page Piston before you delete anything. Their profile at Customer.io goes last: without it nobody can find those rows any more.

**Support proves the request as for anybody else:** the person has to say from the account's own address that they want it deleted. [`provenBy`](erasure-cb-pass.md#reviewed-direct-requests) has the rules. The request file is the same, with one request in it and `"onlyOnOldSite":true` right after `provenBy`. The pass refuses such a file with `NATIVE_REQUEST_ONLY_ON_OLD_SITE`.

The command also needs the address itself, because Stripe is searched by it. It goes into a private file, `{"email":"…"}`, and that file is destroyed afterwards.

```sh
pnpm erasure:old-site-only \
  --request "$PRIVATE_RUN/request.json" --request-sha "$REQUEST_SHA" \
  --address "$PRIVATE_RUN/address.json" \
  --kept "$PRIVATE/rails-kept.sealed" --kept-sha "$KEPT_SHA" \
  --database <name> --branch <branch> --plan "$PRIVATE_RUN/plan.json"
```

It needs the environment of the pass: `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`, `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`, `ERASURE_CB_DATABASE_URL` and `ERASURE_STRIPE_READ_KEY`. Once the database has [the list of marketing refusals](../../apps/web/src/marketing/README.md), it also needs that list's key and switch. It refuses `MARKETING_LIST_UNAVAILABLE` if one of them is missing, or if the list was made with another key: the person's refusals would look like none. It never goes on without them. Without `--apply` it only reads. It looks for the person in every table, so it reads as much as the [first handoff](erasure-cb-pass.md#first-handoff-schema-and-hashed-candidates) of the pass, on the dry run and again on the apply. It exits 0 when the person can go and prints `planSha256`. It exits 2 when they hold and names every reason. It exits 1 when it refuses.

**To delete,** run the same line with `--apply --expect-plan <planSha256>`, a login that can write, `EGGHEAD_ERASURE_OPERATOR=Lockjaw` and `EGGHEAD_ERASURE_OLD_SITE_ONLY_APPROVED=true`, within an hour of the dry run. **That hour counts from the start of the dry run, and each run can take more than half of it,** so start the apply right away. It opens one connection at the start and writes only at the end, so the login that can write has to last at least two hours. It checks everything again. Then, in one transaction, it deletes their rows, their feed address, their refusals of marketing mail, the choices saved before that mail was stopped, and what is left of a sign-up that ran out unpaid. It blocks the address and leaves the deletion mark. If a run was cut off, run it again: it says `alreadyDone` if the person was gone already.

What it prints, besides the counts of what goes:

- `spentSignups`, `spentLinks`: so many sign-ups at the address had run out unpaid, with so many links and mail markers. They go too. One at another address of theirs stays, as that address isn't proved. The daily clean-up deletes it a week after it ran out.
- `savedChoices`: so many mail profiles had choices saved before their mail was stopped. If it's more than one, look the profiles up at Customer.io before you approve. All of them have to be this person's.
- `indexRowsElsewhere`: so many of their rows in the index were at other addresses. They go too. **Those addresses aren't blocked,** because we only have hashes of them, and only the address they wrote from is proved.
- `alsoContactOf`: their address is also a contact of so many other old accounts. It holds nobody. Support asks openly which other addresses they used, as [above](#delete-somebody-who-has-an-account-here), and never says why.
- `newAccountHere: true`: the deletion is done, and somebody made an account at the address while it ran. That one is new, and stays. Page Piston, and Support asks the person whether it is theirs. **The pass then lists it as `erasure-time-unknown`: somebody came back, and the deletion is finished.** Never finish it by hand.
- `accountBoundToDeleted: true`: the deletion is done, and an account here names the Rails account that is gone. It isn't simply a new one. Page Piston before anybody tells the person that it's finished.
- `refusalsLeft`, `savedChoicesLeft`: so many refusals of marketing mail, or choices saved with them, came in after the deletion. It is still done, and the address is blocked. Page Piston.
- `otherAddressesOfOthers`: so many other addresses of theirs are somebody else's login and account here. They hold nobody, and nothing at them is touched. It is also said when the person holds.
- `otherAddressesUnowned`: another address of theirs is somebody else's here, and also stands in these tables, in rows that don't say whose they are. It holds nobody. Page Piston, who looks at the rows.

An account that somebody makes at another address of theirs while the command runs isn't seen, and isn't touched either.

| Reason to hold                 | What it means, and what to do                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OLD_SITE_ACCOUNT_HERE`        | They have an account here after all, maybe under another address. File them for the pass, with `oldMember`                                                                                                                                                                                                                                                                                                                   |
| `OLD_SITE_SIGNUP_STARTED`      | Somebody began to sign up with the address, and that can still lead somewhere. See [below](#a-sign-up-that-holds)                                                                                                                                                                                                                                                                                                            |
| `OLD_SITE_DELETION_OPEN`       | Rails had deleted whoever had the address, and that isn't finished here. Take the pass's ordinary path                                                                                                                                                                                                                                                                                                                       |
| `OLD_SITE_NOBODY_AT_ADDRESS`   | The old site had no account at the address. Ask which other address they might have used                                                                                                                                                                                                                                                                                                                                     |
| `OLD_SITE_CONTACT_ONLY`        | The address is only another address of some account. The request has to come from that account's own one. Don't tell them which one it is                                                                                                                                                                                                                                                                                    |
| `OLD_SITE_SEVERAL_AT_ADDRESS`  | Two old accounts whose addresses differ only in how they are written. Page Piston                                                                                                                                                                                                                                                                                                                                            |
| `OLD_SITE_ADDRESS_MOVED`       | We moved a member off or onto the address here. Page Piston                                                                                                                                                                                                                                                                                                                                                                  |
| `OLD_SITE_SHARED_ADDRESS`      | The sign-up index has another old account at the address. Page Piston                                                                                                                                                                                                                                                                                                                                                        |
| `OLD_SITE_NOT_IN_INDEX`        | The kept file has them at the address, and the sign-up index doesn't. One of the two is wrong. Page Piston                                                                                                                                                                                                                                                                                                                   |
| `OLD_SITE_OTHER_ADDRESS_HERE`  | Another address the old site had for them is in use here: by an account, a sign-up or an address change. `otherAddresses` says in which tables. It can be their own account, or somebody else's. Page Piston. An account of whoever had that address as their login on the old site doesn't hold: it is that person's. Anybody else's row with the address still does, and so does anybody else who was moved off or onto it |
| `OLD_SITE_REFUSAL_SHARED`      | A refusal of marketing mail at the address, or a choice saved with one, hangs together with a member's, another address's or a second profile's, or with more than 100 others. Ask the owner of that list whose it is. If all of it is this person's, page Piston: nothing here can settle that                                                                                                                              |
| `OLD_SITE_ALREADY_BLOCKED`     | The address is blocked already. Find out by whom and why before anything else                                                                                                                                                                                                                                                                                                                                                |
| `OLD_SITE_FOUND_ELSEWHERE`     | Another table names the person. `elsewhere` says which table and column. Page Piston: this command doesn't touch those                                                                                                                                                                                                                                                                                                       |
| `OLD_SITE_STILL_PAYS`          | A plan runs. Support cancels it first, as for anybody else                                                                                                                                                                                                                                                                                                                                                                   |
| `OLD_SITE_EVIDENCE_INCOMPLETE` | Stripe didn't answer in full, or doesn't have a plan or customer the old site had. Run it again once. If it holds again, page Piston                                                                                                                                                                                                                                                                                         |
| `OLD_SITE_USED_SINCE`          | They signed in, bought or paid after they asked. Support asks whether they still want it. If so, file a new request with the time of that answer                                                                                                                                                                                                                                                                             |

### A sign-up that holds

`OLD_SITE_SIGNUP_STARTED` says that a sign-up at the address isn't over, or that we wrote to the address about one in the last hours. Ask the person if it was them. Then:

- **Do the dry run again after two days.** The link works for a day, and the daily clean-up runs at 1:23 AM PT. With an ordinary link that nobody clicked, the sign-up holds nobody from then on, and goes with the person.
- **If it still holds, wait until ten days after the first dry run that held, and do it again.** A link with a discount or a regional price holds even if nobody clicked it, and so does a visit to the checkout without a payment. Or they asked for another link, or the daily clean-up didn't run. The daily clean-up deletes such a row a week after it ran out. If somebody signs up with the address again in the meantime, the ten days start over.
- **If it still holds then, page Piston:** there can be a payment. Page Piston earlier if the person can't wait that long. Never delete the row by hand.

`OLD_SITE_OTHER_ADDRESS_HERE` follows the same rule for a sign-up at another address of theirs.

| Refusal                                          | What it means                                                                                     |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `OLD_SITE_REQUEST_INVALID`                       | Not exactly one request, or one without `onlyOnOldSite`                                           |
| `OLD_SITE_ADDRESS_MISMATCH`                      | The address isn't the one in the request                                                          |
| `PLAN_MISMATCH`, `PLAN_EXPIRED`                  | Another plan, file, request or database than at the dry run, or older than an hour. Dry run again |
| `OLD_SITE_ROWS_CHANGED`                          | Something about the person changed while it ran. Nothing was deleted. Dry run again               |
| `OLD_SITE_READBACK_FAILED`                       | It was deleted, but something of theirs is there again. Page Piston                               |
| `LOCKJAW_OPERATOR_REQUIRED`, `APPROVAL_REQUIRED` | Not run by Lockjaw, not approved, or `EGGHEAD_DB_READ_ONLY` is set                                |
| `WRONG_DATABASE`                                 | `--database` isn't the database of the login                                                      |

**Afterwards:** [take them out of the kept file](#after-every-run), then run [`--check-seal`](erasure-cb-pass.md#sealing-the-index) with the `daily` arguments. If the person had more than one row in the index (`indexRows`), it says `rows_missing`: it expects one row for each deletion mark. Take new counts, as described there.

## What nobody has deleted yet

`erasure:old-site-only` prints this as `outside`, on every run. **A deletion is only finished when each line is.** Say in the case which ones are.

| Where                           | Who does it                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| Our database                    | The command                                                                                    |
| The kept file                   | Lockjaw, with `--drop-deleted`, and by destroying the old file                                 |
| Stripe                          | Nobody. Customers and invoices stay, as bookkeeping. The command only checks that no plan runs |
| Customer.io                     | A person deletes them there                                                                    |
| Kit                             | A person deletes the subscriber                                                                |
| Front                           | A person, after the last answer to them                                                        |
| The old database, its snapshots | **Still has them,** until it is destroyed. The next section says what that means               |

## The old database and its snapshots

**Everybody deleted after Rails closed is still in the old database, and in every snapshot of it, with their address.** Nothing here can change that. It ends when they are destroyed. Until then:

- Write down each deletion as [the runbook of the pass](erasure-cb-pass.md#an-old-member) says, with the case and the day and never the address. If the person asks, tell them that an old backup still has them and until when.
- **If a snapshot is ever restored, delete these people in it first,** before anybody or anything reads it. The deletion marks in `egghead_LegacyIdentityErasure` say who they are: each is a hash of a Rails id under the index key. An export of the restored database gives the ids. Don't start Rails on it, send mail from it or load anything from it before that.
- **Never build a second kept file from a snapshot without that.** `--build` leaves out everybody with a mark, but only if the marks are those of today. If our own database was restored too, first follow ["After a restore"](erasure-cb-pass.md#sealing-the-index).
