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
- Rails is right about links until sign-in moves here. **One thing beats it:** a
  member who turned GitHub off on the new site stays off.
- One GitHub account can be linked to one member. If several Rails accounts have
  it, the link stays where it is, or a person decides.
- A copied link has no token, like the ones the import made. A link that has a
  token came from somewhere else. It is listed, and never changed.
- Removing a link doesn't stop GitHub finding a member by an address they have
  verified there. The existing site works the same way. Only the member's own
  Disconnect stops both.

## Before you start

- A database login: read-only for a dry run, one that can write for an apply, and
  never the app's own.
- A read-only login for Rails, for the first job.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL` and
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. For an apply, `EGGHEAD_DB_READ_ONLY` must
  be unset or empty.
- A new private folder for each attempt, on durable storage outside the repository.
  Fill in the first three values:

  ```sh
  CUSTODY="/full/path/to/the/private/custody/folder"
  DATABASE="the database name"
  BRANCH="the branch name"
  umask 077
  PRIVATE="$(mktemp -d "${CUSTODY:?}/github-links-XXXXXX")"
  ```

- A line in Lockjaw's private list for every folder: which job, and for one member,
  the case and the account id.

## Match the links to Rails

Run it close to the switch. Everything has to happen within 24 hours of step 1.

1. Read Rails. The file holds account numbers, GitHub ids and hashes of addresses.

   ```sh
   psql -X "$RAILS_READONLY_DATABASE_URL" \
     -f scripts/sql/rails-github-links-export.sql -o "$PRIVATE/rails.jsonl"
   ```

2. Dry run. It writes only `plan.json`.

   ```sh
   pnpm github:links --rails "$PRIVATE/rails.jsonl" --made-by "Your name" \
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. Read the counts. `remove` and `add` are what an apply would do. `forAPerson` is
   what it won't touch.

   | Count                         | What it means                                                                                                    |
   | ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
   | `keep.matches`                | The same on both sites.                                                                                          |
   | `keep.matchesShared`          | Several Rails accounts have this GitHub account. The link stays where it is.                                     |
   | `keep.decided`                | A person said it stays.                                                                                          |
   | `add.missing`                 | Rails has the link and the new site doesn't.                                                                     |
   | `add.decided`                 | A person said who gets it.                                                                                       |
   | `remove.goneFromRails`        | Their Rails account has no GitHub any more.                                                                      |
   | `remove.changedOnRails`       | Their Rails account has a different GitHub. That one is added.                                                   |
   | `remove.disconnected`         | They turned GitHub off here.                                                                                     |
   | `remove.decided`              | A person gave it to another member.                                                                              |
   | `skip.linkedToAnother`        | A member can't have it, because it stays linked to someone else.                                                 |
   | `skip.disconnected`           | Rails has a link, but they turned GitHub off here.                                                               |
   | `skip.erased`, `skip.banned`  | An erased, suppressed or banned member gets none.                                                                |
   | `skip.notHere`, `skip.shared` | Nobody on the new site could have it.                                                                            |
   | `person.sharedProElsewhere`   | Shared. The linked account has no Pro, and another one does.                                                     |
   | `person.sharedLinkedUnused`   | Shared. The linked account looks unused on either site, and another was active on the old site in the last year. |
   | `person.sharedUnlinked`       | Shared, and linked to nobody here.                                                                               |
   | `person.emailDiffers`         | The address isn't the same on both sites.                                                                        |
   | `person.hasToken`             | The link has a token.                                                                                            |
   | `person.unexplained`          | It is linked to nobody, or to an erased, suppressed or new-site-only member.                                     |
   | `person.anotherGithub`        | They would end up with two GitHub accounts.                                                                      |
   | `person.decisionRefused`      | The decisions file asks for something that isn't allowed.                                                        |

   **Stop if `remove` is more than a handful.** It should only be members who
   changed something on the existing site lately. A large number means the export or
   the database is the wrong one.

4. **Decide the shared ones and the different addresses.** `people` in `plan.json`
   lists each case, with the Rails account number and new-site id of every account
   that has it, and which has Pro. To settle one, write `decisions.json` in the
   private folder, then do step 2 again with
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
   - A case nobody settles stays as it is. It doesn't hold up the others.

5. **A second person reads the plan and approves it.** Then apply that exact plan.
   `--expect-plan` is `planSha256` from the dry run they read.

   ```sh
   PLAN_SHA="planSha256 from the dry run"
   EGGHEAD_GITHUB_LINKS_APPROVED=true pnpm github:links --apply \
     --plan "$PRIVATE/plan.json" --expect-plan "$PLAN_SHA" \
     --approved-by "The second person" --receipt "$PRIVATE/receipt-1.jsonl" \
     --database "$DATABASE" --branch "$BRANCH"
   ```

   Each member is locked and checked again just before their change. Anyone who
   isn't as they were in the plan is left alone and counted in `skipped`.

6. **Do steps 1 and 2 once more.** `remove` and `add` should both be 0, apart from
   anyone who changed something meanwhile.

If it stops partway, run the same apply again with a new `--receipt` name. What is
already done counts as `already`.

**Don't run this job once Rails is no longer where members change their GitHub
link.** It would put old links back.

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
     --plan "$PRIVATE/plan.json" --database "$DATABASE" --branch "$BRANCH" \
     | tee "$PRIVATE/dry-run.txt"
   ```

3. **A second person** compares `userId` in `plan.json` with what Support asked for,
   and approves it. Apply it with the command in step 5 above, using this plan. It
   says `"clearNote":"done"`.

4. Tell the member that their egghead address must be verified on GitHub. This gives
   back no link, so the address is how GitHub finds them.

## What to keep, and when to delete it

Every file here is private. The receipt says who made and approved the plan, and for
each member what changed, when, and Support's case. Delete `rails.jsonl` as soon as
step 6 is done. Lockjaw keeps the rest of the folder for 30 days after the switch, or
after the note was cleared, then deletes the whole folder and crosses it off the list.

## Refusals

| Code                                                  | What to do                                                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `RAILS_EXPORT_INCOMPLETE`                             | The export was cut short, or Rails returned nobody. Do step 1 again.                                           |
| `RAILS_EXPORT_EXPIRED`, `PLAN_EXPIRED`                | It is over 24 hours old. Start again in a new folder.                                                          |
| `PLAN_MISMATCH`                                       | The plan file or `--expect-plan` isn't the one that was approved.                                              |
| `SECOND_PERSON_REQUIRED`                              | The person who made the plan can't approve it.                                                                 |
| `NO_NOTE`                                             | They haven't turned GitHub off. Nothing to clear.                                                              |
| `CHANGED_SINCE`                                       | They turned GitHub off again after the plan was made. Ask Support.                                             |
| `ACCOUNT_NOT_FOUND`                                   | The account id is wrong. Check it with Support.                                                                |
| `ACCOUNT_ERASED`, `ADDRESS_SUPPRESSED`                | An erasure applies. Stop.                                                                                      |
| `ACCOUNT_BANNED`                                      | Not handled here.                                                                                              |
| `TRY_AGAIN`                                           | Someone else had the same row. Run the same command again with a new `--receipt` name.                         |
| `INPUT_INVALID`                                       | A flag or file is missing or malformed, isn't private (folder 0700, file 0600), or the receipt exists.         |
| `WRONG_DATABASE`, `KEY_MISMATCH`, `APPROVAL_REQUIRED` | The credentials or environment are wrong. Nothing was written.                                                 |
| `UNEXPECTED_FAILURE`                                  | The outcome is unknown. Run the same command again with a new `--receipt` name. If it repeats, a person looks. |
