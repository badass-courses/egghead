# GitHub links

`pnpm github:links` does two jobs. Both show a plan first, and both need a second
person to approve it before anything changes.

- **[Match the links to Rails](#match-the-links-to-rails)**, before GitHub sign-in
  goes on. A link says which member a GitHub account signs in to.
- **[Let one member use GitHub again](#let-one-member-use-github-again)**, after
  they turned it off on their profile.

It prints counts, codes and a hash. It never prints a member, an address or a
GitHub account. Those are in the private files.

## The rules

- A member is matched by their Rails account number, never by address.
- Rails was right about every link until egghead.io moved to the new site. Since then
  it is right only about a link that changed on Rails after the last run. **One thing
  beats it:** a member who turned GitHub off on the new site stays off.
- One GitHub account can be linked to one member. If several Rails accounts have
  it, the link stays where it is, or a person decides. **A linked account that has
  Pro always keeps it,** even if nobody has used that account lately.
- A copied link has no token, like the ones the import made. A link that has a
  token came from somewhere else. It is listed, and never changed.
- Removing a link doesn't stop GitHub finding a member by an address they have
  verified there. The existing site works the same way. Only the member's own
  Disconnect stops both.

## Before you start

- **GitHub sign-in must still be off, for the first job.** The dry run and the apply
  both ask the new site and stop if it is on. Rails is no longer right about links
  after that. Clearing a note works either way. **Don't turn it on during an apply.**
- A database login that isn't the app's own. For a dry run it only reads. For an
  apply, **make one that can write for that run alone, and delete it straight after.**
- A read-only login for Rails, for the first job.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL` and
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. For an apply, `EGGHEAD_DB_READ_ONLY` must
  be unset or empty.
- A new private folder for each attempt, on durable storage outside the repository.
  Fill in the first four values:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  SITE="https://egghead.io"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/github-links-XXXXXX")"
  ```

- A line in Lockjaw's private list for every folder: which job, and for one member,
  the case and the account id.

## Match the links to Rails

**Do one more dry run within the 24 hours before GitHub sign-in goes on: steps 1 to 3,
with a new export.** Nothing on the new site leads to Rails any more, but Rails still
answers, and a member can still change their GitHub link there. **Apply only what step 3
allows.** If that is nothing, don't apply, and GitHub sign-in can go on. An apply needs
its own export, plan and approval, all within 24 hours of step 1.

The first real run was on December 25, 2026. It did exactly what its plan said and
skipped nobody. A new export and dry run then found nothing left to do, and three
links picked at random matched Rails. The counts are in its private folder.

1. Read Rails. The file holds account numbers, GitHub ids and hashes of addresses.

   ```sh
   psql -X "$RAILS_READONLY_DATABASE_URL" \
     -f scripts/sql/rails-github-links-export.sql -o "$PRIVATE/rails.jsonl"
   ```

2. Dry run. It writes only `plan.json`.

   ```sh
   pnpm github:links --rails "$PRIVATE/rails.jsonl" --site "$SITE" \
     --made-by "Your name" --plan "$PRIVATE/plan.json" \
     --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

   **A new plan retires every earlier one.** Never apply an older plan after a newer
   one: it could undo what the newer one put right.

3. Read the counts. `remove`, `move` and `add` are what an apply would do.
   `forAPerson` is what waits for an answer.

   | Count                         | What it means                                                                                                                             |
   | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
   | `keep.matches`                | The same on both sites.                                                                                                                   |
   | `keep.matchesShared`          | Several Rails accounts have this GitHub account. The link stays where it is.                                                              |
   | `keep.decided`                | A person said it stays.                                                                                                                   |
   | `add.missing`                 | Rails has the link and the new site doesn't.                                                                                              |
   | `add.decided`                 | A person said who gets it, and nobody has it.                                                                                             |
   | `move.decided`                | A person gave it to another member. It moves, or it stays where it is.                                                                    |
   | `remove.goneFromRails`        | Their Rails account has no GitHub any more.                                                                                               |
   | `remove.changedOnRails`       | Their Rails account has a different GitHub. That one is added.                                                                            |
   | `remove.disconnected`         | They turned GitHub off here.                                                                                                              |
   | `skip.linkedToAnother`        | A member can't have it, because it stays linked to someone else.                                                                          |
   | `skip.disconnected`           | Rails has a link, but they turned GitHub off here.                                                                                        |
   | `skip.erased`, `skip.banned`  | An erased, suppressed or banned member gets none.                                                                                         |
   | `skip.notHere`, `skip.shared` | Nobody on the new site could have it.                                                                                                     |
   | `person.sharedProElsewhere`   | Shared. The linked account has no Pro, and another one does.                                                                              |
   | `person.sharedLinkedUnused`   | Shared. The linked account has no Pro and looks unused on both sites, and another has been used on one of them.                           |
   | `person.sharedUnlinked`       | Shared, and linked to nobody here.                                                                                                        |
   | `person.emailDiffers`         | The address isn't the same on both sites, or Rails has none.                                                                              |
   | `person.hasToken`             | The link has a token.                                                                                                                     |
   | `person.suppressed`           | It is linked to a member whose address was erased once, and who may have come back. It stays, unless a decision gives it to someone else. |
   | `person.unexplained`          | It is linked to nobody, or to an erased or new-site-only member.                                                                          |
   | `person.anotherGithub`        | They would end up with two GitHub accounts.                                                                                               |
   | `person.decisionRefused`      | The decisions file asks for something that isn't allowed.                                                                                 |

   **Stop if `remove` is more than a handful.** It should only be members who
   changed something on the existing site lately. A large number means the export or
   the database is the wrong one.

   **Then a person reads every line under `removals`, `moves` and `additions`.** A line
   may be applied only if one of these is true:
   - Its `why` is `disconnected`. The member turned GitHub off here.
   - It is under `moves`, or its `why` is `decided`. A person settled it in step 4.
   - **The link changed on Rails after the last run.** Compare `updated_at` on that Rails
     account with `railsTakenAt` in the `plan.json` of the last run that was applied. If
     `updated_at` is older, the link hasn't changed. If it is newer, the link may have,
     but other changes move it too. For a `missing` one, also check that the member could
     have had the link at the last run: they were on the new site, not erased,
     suppressed or banned, and hadn't turned GitHub off. If they couldn't, that is why it
     shows up now. **If you can't tell, it doesn't count as changed.**

   **The tool applies the whole plan or none of it.** If one line may not be applied,
   don't apply the plan. Ask Piston and Lockjaw. Don't edit `plan.json`.

4. **Decide the shared ones and the different addresses.** `people` in `plan.json`
   lists each case, with the Rails account number and new-site id of every account
   that has it, which has Pro and which was used lately. `sameEmail` says whether both
   sites have the same address for them. Don't choose one where it is `false` without
   a good reason. **`null` means it isn't known, not "no".** Look it up before you
   decide. To settle one, write `decisions.json` in the private folder, then do step 2
   again with
   `--decisions "$PRIVATE/decisions.json"` and a new `--plan` file:

   ```json
   {
     "version": 1,
     "decisions": [
       {
         "github": "the GitHub id",
         "userId": "the member who gets it",
         "supportReference": "case-123"
       }
     ]
   }
   ```

   - Name the member who has it now to say it stays.
   - It is refused unless that member's own Rails account has that GitHub account,
     and for anyone erased, suppressed, banned or who turned GitHub off.
   - A member who turned GitHub off loses the link whatever the file says.
   - If the member who gets it has another link that Rails no longer shows, that one
     goes first. If the move is then left undone, they have no link until the next
     run. GitHub can still find them by their address.
   - A case nobody settles stays as it is. It doesn't hold up the others.

5. **A second person reads the plan and approves it.** They check the hash of the
   file they read (`sha256sum plan.json`), then post it from their own account. The
   id of that message goes in the receipt. The tool can't check who sent it, so the
   operator does. Then apply that exact plan.

   ```sh
   PLAN_SHA="planSha256, the hash they posted"
   MESSAGE="the id of their message"
   EGGHEAD_GITHUB_LINKS_APPROVED=true pnpm github:links --apply \
     --plan "$PRIVATE/plan.json" --expect-plan "$PLAN_SHA" \
     --approved-by "The second person" --approval-message "$MESSAGE" \
     --receipt "$PRIVATE/receipt-1.jsonl" \
     --database "$DATABASE" --branch "$BRANCH"
   ```

   Each member is locked and checked again just before their change. Anyone who
   isn't as they were in the plan is left alone and counted in `skipped`. `busy`
   means someone else had the same row: run the same apply again.

6. **Do steps 1 and 2 once more.** `remove`, `move` and `add` should be 0, apart from
   anyone who changed something meanwhile.

If it stops partway, run the same apply again with a new `--receipt` name. What is
already done counts as `already`.

**After a crash, the database is right and the receipt may be one line short.** Each
change is recorded just after it is made. The next run records that one as `already`.

**Don't apply a plan just because it has something in it.** Rails is no longer where
members manage their account, so an old link there could come back. Once GitHub sign-in
is on, the tool refuses.

## Undo one change

`plan.json` and the receipts hold what you need. The receipt has `userId` and
`github`, and the plan also has `railsId` and `emailSha256`. Undo only a change whose
line says `done`. After a crash, one of ours can be missing from its receipt and say
`already` in the next one. If it does, stop and ask Piston and Lockjaw.

**A wrong move is only half covered.** Its entry has the values of the member who got
the link, not of the one who had it. While GitHub sign-in is off, stop and ask Piston
and Lockjaw. Once it is on,
[take the link out](#take-out-a-link-that-shouldnt-have-been-added) for the member who
got it, then ask about the one who had it.

### While GitHub sign-in is off

**Put Rails right, then do steps 1 to 5 again.** Don't change the link by hand: the
next run copies Rails and would change it back.

- **A wrong link was added.** Remove GitHub from that Rails account. The member can,
  in their settings there, or an admin can. **If a line in the decisions file gave them
  this link, take that line out too.** With it, the link stays and is listed as
  `person.decisionRefused`. Before the apply, check that `plan.json` has the link under
  `removals`.
- **A link was wrongly removed.** If Rails doesn't have it, the member connects GitHub
  again on the existing site. If its `why` in the plan is `disconnected`, they turned
  GitHub off here, so first
  [let them use it again](#let-one-member-use-github-again). If several Rails accounts
  have this GitHub account, it may need a line in the decisions file. Before the apply,
  check that `plan.json` has the link under `additions`.

### Once GitHub sign-in is on

The tool can't match links any more, so this is SQL. **It is tested on MySQL 8, and
not yet on PlanetScale.** Try it on a PlanetScale branch before it is needed.

1. Put the real values in place of the words in capitals, in every statement. **Do this
   before you start: PlanetScale ends a transaction after 20 seconds.**
2. **A second person checks them.** They must all come from one entry in `plan.json`,
   under `additions` or `moves` to take a link out, or `removals` to put one back. That
   link's line in the receipt must say `done`.
3. Connect to the primary with `mysql --skip-reconnect` and a login that can write.
   Without that flag, the client connects again by itself and carries on as if nothing
   happened.
4. Run one statement at a time. Where it says `must change 1 row` and it doesn't, run
   `ROLLBACK` instead of the rest.
5. **After any error, stop, open a new session and run the check first.** If it doesn't
   show the change, start again from the first statement, except after a duplicate key
   error. For a put-back, do its step 1 again before that. After an error, `COMMIT` can
   say OK and change nothing.
6. After `COMMIT`, run the check under it. **Only the check shows that it worked.**

#### Take out a link that shouldn't have been added

This also signs the member out everywhere, because deleting a link ends no session.

```sql
START TRANSACTION;
SELECT id FROM egghead_User WHERE id = 'USER_ID' FOR UPDATE;
-- must change 1 row
DELETE FROM egghead_Account
WHERE provider = 'github' AND providerAccountId = 'GITHUB_ID' AND userId = 'USER_ID'
  AND refresh_token IS NULL AND access_token IS NULL AND oauth_token IS NULL
  AND oauth_token_secret IS NULL AND id_token IS NULL;
DELETE FROM egghead_Session WHERE userId = 'USER_ID';
COMMIT;
```

The check must return no rows. Then **wait 30 seconds and end their sessions once
more.** A GitHub sign-in that had already begun can still finish after the `COMMIT`,
within 10 seconds.

```sql
SELECT userId FROM egghead_Account
WHERE provider = 'github' AND providerAccountId = 'GITHUB_ID';
-- 30 seconds later, if that returned no rows
DELETE FROM egghead_Session WHERE userId = 'USER_ID';
```

**If the first `DELETE` changed 0 rows, run `ROLLBACK`, then only the `SELECT` of the
check, and tell Piston and Lockjaw.** The member's sessions are still live. If the
check returns a row, so is the link, and we don't know what changed it: signing in
never writes a link or a token.

#### Put back a link that shouldn't have been removed

1. **Check that the member can have it.** Write `request.json` for them and do the dry
   run, as in steps 1 and 2 of
   [Let one member use GitHub again](#let-one-member-use-github-again). It only reads.
   **`NO_NOTE` is the answer that means go ahead,** though it is printed as a refusal.

   | Answer                                 | What to do                                                                                       |
   | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
   | `NO_NOTE`                              | **Go ahead with step 2.** They aren't erased, suppressed or banned, and GitHub isn't turned off. |
   | `ADDRESS_SUPPRESSED`, `ACCOUNT_ERASED` | An erasure applies. Stop.                                                                        |
   | `ACCOUNT_BANNED`                       | Stop.                                                                                            |
   | It writes a plan                       | They turned GitHub off. Stop, and don't apply it.                                                |
   | Anything else                          | It proves nothing. Stop.                                                                         |

   **Do this again right before step 2, for the same `USER_ID`.** The SQL doesn't check
   for a ban or an erased address. Neither step reads bans on the existing site, so look
   there too.

2. **Put it back.** This adds nothing if their address or Rails account has changed,
   they turned GitHub off, or they have another GitHub account. A duplicate key error
   means someone else has this GitHub account: `ROLLBACK`, and don't try again.

   ```sql
   START TRANSACTION;
   SELECT id FROM egghead_User WHERE id = 'USER_ID' FOR UPDATE;
   -- must change 1 row
   INSERT INTO egghead_Account (userId, type, provider, providerAccountId)
   SELECT u.id, 'oauth', 'github', 'GITHUB_ID' FROM egghead_User u
   WHERE u.id = 'USER_ID' AND u.legacyRailsUserId = 'RAILS_ID'
     AND SHA2(LOWER(TRIM(u.email)), 256) = 'EMAIL_SHA256'
     AND NOT JSON_CONTAINS_PATH(COALESCE(u.fields, JSON_OBJECT()), 'one', '$.githubDisconnectedAt')
     AND NOT EXISTS (
       SELECT 1 FROM egghead_Account a WHERE a.userId = u.id AND a.provider = 'github'
     );
   COMMIT;
   ```

   This must return one row, with `USER_ID`:

   ```sql
   SELECT userId FROM egghead_Account
   WHERE provider = 'github' AND providerAccountId = 'GITHUB_ID';
   ```

Either way, add a line to the private folder: what was undone, why, who checked it and
when.

## Let one member use GitHub again

First do [step 1 of the sign-in runbook](../../apps/web/LOGIN-ONLY-CANARY.md): write
to the address on file and wait for the member's reply from it.

1. Write `request.json` in the private folder:

   ```json
   { "version": 1, "userId": "the account id", "supportReference": "case-123" }
   ```

2. Dry run:

   ```sh
   pnpm github:links --clear-note "$PRIVATE/request.json" --made-by "Your name" \
     --plan "$PRIVATE/clear-note-plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/clear-note-dry-run.txt"
   ```

   The tool never writes over a plan or a receipt. It refuses with `INPUT_INVALID`.

3. **A second person** compares `userId` in `clear-note-plan.json` with what Support
   asked for, and approves it. Apply it with the command in step 5 above, using this
   plan and `--receipt "$PRIVATE/clear-note-receipt.jsonl"`. It says
   `"clearNote":"done"`.

4. Tell the member that their egghead address must be verified on GitHub. This gives
   back no link, so the address is how GitHub finds them.

## What to keep, and when to delete it

Every file here is private. The receipt says who made and approved the plan, the id
of the approval message, and for each member what changed, when, and Support's case.
Delete every `rails.jsonl` as soon as step 6 is done, including the one step 6 made.
Lockjaw keeps the rest, with `plan.json` and every receipt, for 30 days after the
switch, or after the note was cleared. Then Lockjaw deletes the whole folder and
crosses it off the list. Undoing a change needs both files.

## Refusals

| Code                                                  | What to do                                                                                                                              |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `RAILS_EXPORT_INCOMPLETE`                             | The export was cut short, or Rails returned nobody. Do step 1 again.                                                                    |
| `RAILS_EXPORT_EXPIRED`, `PLAN_EXPIRED`                | It is over 24 hours old. Start again in a new folder.                                                                                   |
| `PLAN_MISMATCH`                                       | The plan file or `--expect-plan` isn't the one that was approved.                                                                       |
| `SECOND_PERSON_REQUIRED`                              | The person who made the plan can't approve it.                                                                                          |
| `NO_NOTE`                                             | They haven't turned GitHub off. Nothing to clear.                                                                                       |
| `CHANGED_SINCE`                                       | They turned GitHub off again after the plan was made. Ask Support.                                                                      |
| `ACCOUNT_NOT_FOUND`                                   | The account id is wrong. Check it with Support.                                                                                         |
| `ACCOUNT_ERASED`, `ADDRESS_SUPPRESSED`                | An erasure applies. Stop.                                                                                                               |
| `ACCOUNT_BANNED`                                      | Not handled here.                                                                                                                       |
| `TRY_AGAIN`                                           | Someone else had the same row. Run the same command again with a new `--receipt` name.                                                  |
| `INPUT_INVALID`                                       | A flag or file is missing or malformed, isn't private (folder 0700, file 0600), or the receipt exists.                                  |
| `GITHUB_SIGN_IN_ON`                                   | The new site offers GitHub sign-in, so links can't be matched to Rails any more. If an apply had begun, its receipt says what was done. |
| `SITE_UNREADABLE`                                     | `--site` didn't list its ways to sign in. Check the address. If an apply had begun, its receipt says what was done.                     |
| `WRONG_SITE`                                          | The production database needs the production site in `--site`. Nothing was written.                                                     |
| `WRONG_DATABASE`, `KEY_MISMATCH`, `APPROVAL_REQUIRED` | The credentials or environment are wrong. Nothing was written.                                                                          |
| `UNEXPECTED_FAILURE`                                  | The outcome is unknown. Run the same command again with a new `--receipt` name. If it repeats, a person looks.                          |
