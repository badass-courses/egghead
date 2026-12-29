# Marketing opt-outs

Both settings default to off. Keep them off when deploying this change.
Sign-in links, receipts and renewal notices use their own mail rules.

## Before enabling

Use separate marketing and erasure keys. A space or newline on either end
of a key is an error. Never trim it. Keep verification off throughout the load.

1. Pause erasure. The database operator applies [the manual SQL](migrations/0001-marketing-opt-out.sql)
   after approval. A table without an active list stops every erasure.
2. Check site reads and membership writer reads and inserts. Address changes
   and erasure also need update permission. Only erasure deletes rows.
   Verify how the provider reports a missing column, table or permission.
   On MySQL 1054, 1146, 1142 and 1143 signup can continue only after reading
   back the new account in the same transaction. Other errors roll back
   the purchase for retry.
3. Run the first approved import with the switch on only for the tool. It
   writes a key marker with the first refusal. Read it back with a dry run.
   The site must wait for this step because it cannot record a refusal without
   the right marker.
4. Set the erasure command's `EGGHEAD_MARKETING_HMAC_KEY` and
   `EGGHEAD_MARKETING_OPT_OUT=true`. Use a dedicated key, separate from
   `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. Run one erasure dry run. Check
   its counts and the marker before resuming erasure.
5. The release operator sets the same key and `EGGHEAD_MARKETING_OPT_OUT=true`
   for the site and address changes. Leave this on permanently to record
   refusals during moves and releases. Marketing stays blocked.
6. Import again to include changes since the first export. The mailing list
   owner corrects mismatched member IDs and compares each person and the
   totals against the approved sources. Repeat on activation
   day. Both lists must be readable and nonempty. Only after a complete
   comparison with zero unexplained differences does the release operator
   set `EGGHEAD_MARKETING_LIST_VERIFIED=true`.

A missing or different marker stops marketing, address changes, releases
and erasure, including resumed checks. A signup alarms and keeps the paid
seat after checking the new account. A refusal alarms and throws for retry.
Confirmation cannot end a refusal under another key. The marker never
counts toward a nonempty list.

## Private files and commands

Use a private operator session. Use `pnpm --silent` to prevent the package
manager from echoing arguments. Keep paths absolute, outside the checkout,
in an owned directory with mode 700. Input and output files are mode 600.
Use the operator's `MARKETING_WRITER_DATABASE_URL` for planning and applying
and the read login in `MARKETING_READER_DATABASE_URL` for comparison. Set
both keys and `EGGHEAD_MARKETING_OPT_OUT=true` in that process. The erasure
key must match the identity index. None of the commands changes a switch.

Supply one JSON object per line with a stable `eventId`, `source`, UTC
`refusedAt` ending in Z, and at least one of `railsUserId` (positive decimal),
`email`, `contactId` or `cioId`. Use strings for contact and profile IDs.
Sources are `rails-opt-out`, `rails-setting`, `customerio`, `customerio-channel`
and `kit`. A topic choice carries `topicOnly: true`. A later subscription
needs both `laterYesId` and a strictly later UTC `laterYesAt`. Neither choice
ends any existing refusal. Only the legacy member ID identifies an account.
Check mismatched profiles before export. Use separate event IDs for separate
choices. Contact GUIDs are lowercased and profile IDs keep their case.

Use `timeUnknown: true` with a fallback time. Without a member, a refusal
before or at a move, or with unknown time, needs review. See `review` in
the private plan. A reserved mailbox keeps its refusal. A released mailbox
holds that line without writing it. Neither can clear the comparison until
the list owner supplies the verified legacy ID or profile evidence.

1. Run `pnpm --silent marketing:import --file "$file"`. Review the counts
   and approve the printed plan hash. Keep the private plan beside the input.
   It records an action digest per line. A bad line stops planning at its number.
2. Run `pnpm --silent marketing:import --file "$file" --apply --plan "$hash"`
   within 24 hours with the same login, file, rules and keys. Run close to the
   database. Each line locks only for its own transaction. A changed line is
   skipped and counted. Exit 3 means review those changes. After interruption
   or skipped lines, plan again, review existing and pending counts and get
   new approval. Replaying a refusal cannot reopen an ended event.
3. Compare the **full** export, including overlaps between sources, with
   `pnpm --silent marketing:compare --file "$full" --differences "$newFile"`.
   Use a fresh output path. The reader checks one snapshot. Exit 0 means clean,
   1 means unexplained differences, and 2 means the check could not finish.
   Inspect the private line numbers and row references before repeating.

## What the comparison must explain

Every person in each source must fall into exactly one group. A held line
keeps that person in `people.unexplained` even when another line matches.
`heldLines` counts the individual lines that need an address history review.

- An open refusal matches the member, contact, profile or address.
- The address is on the deletion block list. Even a lifted block prevents marketing.
- A later request to subscribe has a recorded click and time.
- The source records a topic choice only.

Also check that every open refusal has a source. One unexplained difference
keeps verification off. If the nightly comparison finds one later, the
release operator turns verification off again.

To pause marketing while still recording refusals, unset only the verification
setting. Investigate counted marketing alarms. After a failed signup copy,
check the address refusal and its member copy. A change of address must
copy open refusals before it can finish.

## Before identifying a person or sending marketing

Supply the member ID, current address and all known contact GUIDs and profile
IDs to the check. Pass an empty list for a known absence. A clear result
grants no consent. Check the person's topic preferences separately.
A mailbox release never records a request to subscribe.

## Before completing erasure

The receipt counts held people under `MARKETING_PROFILE_OWNERSHIP_UNPROVEN`.
For each row counted in `unprovenMarketingProfileRows`, verify ownership
before retrying. A signup copy alone proves no ownership. Check standalone
IDs too. The site has no independent directory of them.
A widely shared ID can stop erasure with `MARKETING_PROFILE_READ_LIMIT`.
Check the linked events and profile history with the list owner before retrying.

1. While the address is still available, look up the original and normalized
   spellings at Customer.io. Compare profile history and recorded moves.
   Verify the owner of each exact contact GUID and profile ID privately.
2. Run `pnpm --silent marketing:link --user "$member" --profile "$profile" --refused-at "$utc"`
   with the original refusal time. For a contact use `--contact "$guid"`
   instead of `--profile`. Review the dry run, then repeat with `--apply`.
   Name the proven owner even when that is another member. An operator link takes priority over ordinary events.
   Conflicting operator links keep the request on hold.
3. Run a new erasure dry run and review its counts before approval. The pass
   follows the direct link, keeps other members' copies and retains address
   hashes without a verified deletion block.
