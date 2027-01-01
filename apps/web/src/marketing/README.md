# Marketing opt-outs

The marketing settings default to off. Keep them off when deploying this change.
Sign-in links, receipts and renewal notices use their own mail rules.

## Before enabling

Use separate marketing and erasure keys. A space or newline on either end
of a key is an error. Never trim it. Keep verification off throughout the load.

1. Pause erasure, new address changes and releases. Finish any pending
   changes or undos before the first load. The database operator applies
   [the manual SQL](migrations/0001-marketing-opt-out.sql) after approval.
   Once the table exists, these tools require the switch and matching key.
2. Immediately run an address change dry run with the operator's usual
   database login and the switch off. It must refuse with
   `MARKETING_LIST_UNAVAILABLE`. If it proceeds, stop and check that the login
   can see the table. Check site reads and membership writer reads and
   inserts. Address changes and erasure also need update permission.
   Only erasure deletes rows.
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
   refusals during moves and releases. Resume address changes and releases.
   Marketing stays blocked.
6. Import again to include changes since the first export. The mailing list
   owner corrects mismatched member IDs and compares each person and the
   totals against the approved sources. Repeat on activation
   day. Both lists must be readable and nonempty. Keep
   `EGGHEAD_MARKETING_LIST_VERIFIED` off until the comparison has zero
   unexplained differences and every marketing send checks permission
   for its own topic. A person can decline just one kind of mail.

A missing or different marker stops marketing, new address changes, releases
and erasure, including resumed erasure checks. A change or undo waiting on
Stripe has already copied refusals and can finish. A signup alarms and keeps the paid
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
Take out every line of a person who was deleted here, before loading and before
comparing. The import leaves out a blocked address but still writes the contact
and profile IDs, so an old export would bring them back.
Once the erasure's sealed plan and its private number file are destroyed, nobody
can find those lines any more. From then on, never load or compare an export
that was made before the latest deletion. Make a new one.
Sources are `rails-opt-out`, `rails-setting`, `customerio`, `customerio-channel`,
`kit` and [`support`](#recording-a-stop-through-support). A topic choice carries
`topicOnly: true`. A later subscription
needs both `laterYesId` and a strictly later UTC `laterYesAt`. Neither choice
ends any existing refusal. Only the legacy member ID identifies an account.
Check mismatched profiles before export. Use separate event IDs for separate
choices. Contact GUIDs are lowercased and profile IDs keep their case.

When the time is unknown, use `timeUnknown: true` and set `refusedAt` to
the moment of export. Omit `laterYesAt` on these lines. Without a member, a refusal
before or at a move, or with unknown time, needs review. See `review` in
the private plan. A reserved mailbox keeps its refusal. A released mailbox
holds that line without writing it. A member and address that disagree
without a recorded move appear as `mismatch`. The address alone cannot
prove the member is covered. Each case keeps verification off until the
list owner checks the history and corrects the file.

Give a corrected line a **new event ID**. The plan marks it `incomplete`
if the event lacks the member now named, or the address when no member
is known. A move by the same member needs no correction.
`noIdentity` means no usable member, mailbox, contact or profile remains.
Check these lines privately. The remaining lines can still load. The loader
counts invalid mailboxes in `omittedAddresses` and keeps other usable fields.
A field with two addresses stops the plan.

1. Run `pnpm --silent marketing:import --file "$file"`. Review the counts
   and approve the printed plan hash. Keep the private plan beside the input.
   It records an action digest per line. A bad line stops planning at its number.
2. Run `pnpm --silent marketing:import --file "$file" --apply --plan "$hash"`
   within 24 hours with the same login, file, rules and keys. Run close to the
   database. Each line locks only for its own transaction. A changed line is
   skipped and counted. Exit 3 means review changed or incomplete lines. After interruption
   or skipped lines, plan again, review existing and pending counts and get
   new approval. Replaying a refusal cannot reopen an ended event.
3. Pause address changes, releases and erasures for the comparison. Use
   the same **full** export, including overlaps between sources, for both tools.
   Run `pnpm --silent marketing:compare --file "$file" --differences "$newFile"`.
   Use a fresh output path. The reader checks pages independently. If
   address history or the block count changes, `CHANGED_WHILE_READING`
   means start over with the pause in place. Exit 0 means clean,
   1 means unexplained differences, and 2 means the check could not finish.
   Inspect the private line numbers and row references before repeating.
   Resume the paused operations after the check.

## What the comparison must explain

Every person in each source must fall into exactly one group. A held line
keeps that person in `people.unexplained` even when another line matches.
`heldLines` counts the individual lines that need an address history review.

- For an existing member, check the member's own ID. It needs an open
  refusal or a later subscription by click or through Support. A
  mailbox alone cannot protect the member after a move.
- Without a member, check every address, contact and profile on the line.
  Each needs its own open refusal or later subscription. The deletion block list
  also covers the address, even if the block has been lifted.
- Count a later request through Support in `people.support`. A tie still
  counts as a refusal. An end without a request key proves nothing. Expect
  zero in a fresh export after both lists agree. Review each remaining
  case as unfinished.
- The source records a topic choice only or a verified later subscription.
- `gone` means the line names only a legacy member ID with no matching
  account. Each comparison looks up the ID again. An unusable address or
  profile alongside that ID still needs review.

`partial` means only some identifiers matched, or only a member's other
identifiers matched. Check that every open refusal has a source. One unexplained difference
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
`MARKETING_SAVED_CHOICE_UNPROVEN` holds a person whose saved choices may be
somebody else's. The refusal they were saved for and the profile point to
different people, or nobody has claimed the profile. `unprovenSavedChoices`
counts the profiles. Link each to its proven owner as below. That settles it,
also when the owner is another member. An owner without an account here can't
be linked, and a wrong link can't be taken back: page Piston before you link.
A widely shared ID can stop erasure with `MARKETING_PROFILE_READ_LIMIT`.
Check the linked events and profile history with the list owner before retrying.

1. While the address is still available, look up the original and normalized
   spellings at Customer.io. Compare profile history and recorded moves.
   Verify the owner of each exact contact GUID and profile ID privately.
2. Run `pnpm --silent marketing:link --user "$member" --profile "$profile" --refused-at "$utc"`
   with the original refusal time. For a contact use `--contact "$guid"`
   instead of `--profile`. Review the dry run, then repeat with `--apply`.
   Name the proven owner even when that is another member. An operator link takes priority over ordinary events.
   Conflicting operator links keep the request on hold. An ended link
   remains in the history. A later refusal needs its own original time.
3. Run a new erasure dry run and review its counts before approval. The pass
   follows the direct link, keeps other members' copies and retains address
   hashes without a verified deletion block.

## The site's login for the list

The unsubscribe pages, the Customer.io receiver, its preference checks and
delivery save through `MARKETING_LIST_DATABASE_URL`. The site's own
`DATABASE_URL` can only read. The new login needs read and write rights on
the main branch, on the same host and database name, and no other setting may use
the same one. It opens in production only, never on beta or a preview. Local
runs use the shared database unless the setting names a local one.
[list-database.ts](list-database.ts) lets it write the refusals and the saved
choices and nothing else, and read or lock only the tables these paths need.
A signup still copies refusals with the membership login.

The database operator checks it before any of these switches goes on:
`EGGHEAD_MARKETING_PAGES`, `EGGHEAD_MARKETING_CONFIRM`,
`EGGHEAD_MARKETING_CIO_REPORTS` and `EGGHEAD_MARKETING_DELIVERY`.

1. Look the password up in PlanetScale and confirm that it belongs to the
   **main** branch. The address doesn't show it, and a restored branch has the
   marker too.
2. Set `MARKETING_LIST_DATABASE_URL` for production and deploy. While the
   switches are off nothing opens it.
3. Run [list-login-check.sql](list-login-check.sql) with that login. It must
   end without an error and show the marker row. It changes nothing. If it
   stops at an error, close the connection.
4. Read the newest member's ID with that login and with the site's own, right
   after each other. Both must give the same one. If they differ, read both
   again: somebody may have just joined.

   ```sql
   SELECT id FROM egghead_User ORDER BY createdAt DESC LIMIT 1;
   ```

5. The SQL can't show that the site accepts the setting. It refuses another
   host or a login that another setting already uses, and that shows only
   after the first switch, as `marketing-list-login`.
6. After the first switch, watch for `marketing-list-login`. It means that the
   setting is missing or was refused. The site never falls back to the reader:
   the pages and the receiver answer 500 and jobs retry. A login that opens but
   can't write shows up as `marketing-save`, `marketing-report-retry` or
   `marketing-delivery-worker`.

## The relay to Customer.io

This site holds no key for Customer.io. A relay of ours holds it. Its address
stands in [customer-io.ts](../coursebuilder/customer-io.ts), so no setting can
send the site's identity anywhere else. The site signs in with its deployment
identity, so there is no password to set. The relay finds a person by address,
reads one person and marks one person as unsubscribed. It can do nothing else.
Only [old one-click links](../old-mail/README.md) go to Customer.io without it,
and those need no key.

An answer counts only if the relay marks it as Customer.io's own. Everything
else is a failure, a 404 too: a relay that's gone must never read as "nobody has
this profile". After a failure the refusal stays open and the jobs try again. An
unanswered stop ends in `marketing-delivery-unconfirmed`, and the hourly
recovery keeps trying for seven days.

The log says why there was no answer, as `marketing_relay failed=` and one word:

- **`token`:** the site couldn't read its deployment identity. Check that it's
  switched on for this project.
- **`unreachable`:** the relay didn't answer in eight seconds, or its name, its
  certificate or a redirect got in the way.
- **`refused`:** the relay didn't accept the site's identity or the call.
- **`limit`:** the relay has answered as many calls as it allows.
- **`unavailable`:** the relay has no key, or Customer.io refused, didn't answer
  or said something the relay doesn't know.
- **`unmarked`:** something else answered at the relay's address.
- **`unexpected`, `unreadable`:** the answer has Customer.io's mark, but not its
  form, or it broke off.

Cloudflare has pages of its own with the same status as `refused`, `limit` and
`unavailable`. If the relay's log and limits look fine, check Cloudflare.

`marketing-relay-day-mostly-used` means that the relay has answered most of the
calls it allows in a day. It comes again while the calls go on. Find out what
uses them up. After
`marketing-relay-day-limit`, the hourly recovery passes open refusals on the next
day. It can't help a report that names only an address, or a preference check that
gave up with `marketing-report-preference`: find those with the full comparison.

`EGGHEAD_MARKETING_RELAY_CHECK` names a test profile of ours: its address, its
contact and its profile number, with commas between them. Delivery needs it, too:
before an empty search settles a signed-in reader's stop, a search has to find
this profile. Otherwise the stop stays open as `marketing-delivery-unconfirmed`.

The check unsubscribes the profile, so it must never be a real person's. The
site accepts only an address with `+relay-check@` in it.

While the setting is there, `marketing-relay-check` runs at 8:20 every morning,
Los Angeles time. It finds the profile by its address and both numbers, asks for
a made-up number that nobody has, then stops the profile and reads it back. It
stops nobody unless all three identities agree.

- **`marketing_relay reads=works stop=accepted`:** the usual line. The profile was
  unsubscribed right before the stop, so this proves the reads and that a stop is
  accepted, but not that it takes effect.
- **`marketing_relay reads=works stop=seen topics=seen`:** the profile was
  subscribed with a topic off, and the stop took effect. Everything we read and
  write came through. With `topics=none`, no topic that's off came through.
- **`marketing-relay-check`:** `at` names the part that failed. `reason` is a word
  from the list above or one of these:
  - `not-found`, `found`, `unclear`: switch the receiver and delivery off until
    the check works, and check the key. `unclear` can also mean that the profile
    came back without its unsubscribe flag.
  - `not-stopped`: Customer.io accepted the stop, but five seconds later the
    profile was still subscribed. Switch the receiver and delivery off.
  - `malformed`: the setting isn't a test address and two numbers.

Before the receiver or delivery first goes on, and around every change of the key,
both stay off until a real stop is proven: `stop=seen topics=seen`. The relay's own
README has the steps, under "Prove a real stop" and "Change the key". Follow only
those, so that there's one order.

### Send stops again

After every failed check, repair what was settled or missed in the meantime:

1. As soon as the check fails, switch off what the list above says. Then write down
   the time of the last `reads=works` before the first failure, and every row logged
   since then as `marketing_delivery missing_member_profile=1`.
2. Get the check to work. If the receiver and delivery are off, prove a real stop,
   then switch both on. While delivery is off, nobody takes the events of the next
   step, and they don't come back.
3. In Inngest, send `egghead/marketing.deliver` with `{ "refusalId": "<row>" }` for
   every row you wrote down, and for every row that [open-stops.sql](open-stops.sql)
   lists. Recovery gives up on those after seven days. Use no other search: every
   imported refusal looks open, too. Send at most three a minute and about 250 a
   day, repeats included, so that normal unsubscribes still get through. Once
   `marketing-relay-day-mostly-used` comes, send nothing more that day.
4. Each run has to end in `delivered` or `ended`. `ended` means that the refusal no
   longer applies, but its row stays on the list, so go on after it. If runs end in
   anything else, pause and find out why. Then send those rows again.

   In every case, then run the full comparison. It finds what no row can: preference
   reports that found nobody or gave up, and reports with only an address
   (`missing-address`).

5. Run the list again from the start every day, until eight days after delivery
   works again: open rows can still turn seven days old. In the end only rows that
   ended in `ended` may be on it. Then run the full comparison
   again.

### Take the relay away

Follow "Take it away" in the relay's README. It starts with
the replacement, switches the receiver and delivery off as described below, and
deletes the key at Customer.io as well as the relay. Remove the check's setting
last, or it raises its alarm every morning.

## Mail links

Leave `EGGHEAD_MARKETING_PAGES` unset. By default `/unsubscribed` and
`/confirmed` still redirect to the old site with the original query.
The two new POST routes are closed.
Never use either form in a `List-Unsubscribe` header. Both refuse posts
that do not come from our own page.
Old unsubscribe links on `app.egghead.io` lead to the contact page until
this setting is on, then to `/unsubscribed`.

**The pages alone cannot stop delivery at Customer.io.** Prove the stop,
recovery and comparison with test recipients before the release operator sets
`EGGHEAD_MARKETING_PAGES=true`. The site needs permission to read and update
the list as well as insert rows. This setting requires the existing list
switch and keys. It never enables marketing sends.

The pages setting only opens the way out. `EGGHEAD_MARKETING_CONFIRM=true`
also opens the way back: the undo button on the receipt, the offer on
`/confirmed` and `POST /api/marketing/confirm`. It does nothing while the
pages are off. Without it the receipt and `/confirmed` name Support, and the
POST refuses every receipt, including one issued before the setting changed.
Unset it on its own to close the way back and keep unsubscribing open.

An ordinary link shows a form. The script submits it as soon as the page
is active, even if the logo is still loading. Without the script or for a
topic that needs confirmation, the visitor clicks the button. A link for
`onboarding`, `course_completions`, `5day_cursor_workshop`, `online_presence`
or `portfolio_foundations` always asks first. The link names a
contact. A signed-in account has its own event even if the link was
forwarded. A ten-minute receipt in the form lets that visit take back just
the choices it saved. A second visit invalidates the first receipt.
Further reloads keep the same two open page refusals. When the browser
reports a history visit, Back asks before saving again. A page restored
from memory shows its initial form. Undo shows its answer in place, so
Back leaves the page and Forward returns to the question without saving.
A signed-in member can also confirm their own choices on `/confirmed`.
Other owners, unresolved profiles and deletion blocks need Support.
With scripts, a 429 on either form offers Support and a button to retry
the same choice. Without scripts the browser displays the server response.
If saving fails, check the count-only alarm and retry. To return to the
old pages, unset only the pages setting and keep processing saved choices.

For the browser test, run the following command at the repository root and
open the local URL it prints. The checks use simulated POST responses.
They cover a blocked script, a slow logo, a refused form, repeated 429s,
keyboard focus after retry, Back, Forward, reload and restoring a page
from memory after a choice.

```sh
TSX_TSCONFIG_PATH=apps/web/tsconfig.json node --import tsx scripts/marketing-pages.browser.ts
```

## Recording a stop through Support

Use this for a direct request to stop mail and whenever a wrong change
cannot be undone. Verify the sender in Front for a direct request.
Before every manual stop, including an undo, save the profile's current
topic choices in a separate private operator file.

1. Stop each verified profile at Customer.io by hand and read it back.
   If there is no profile, go straight to the import. The delivery job
   skips Support imports. If the provider refuses the stop, alert the list
   owner to hold the next mailing and still record the local stop.
2. In every case, use the [private import steps](#private-files-and-commands)
   with `marketing:import` and `source` set to `support`. Review the dry run
   and approve its exact plan before applying.
   - For a direct request, use the time the person wrote in UTC for
     `refusedAt` and the conversation ID plus that time for `eventId`.
     Include any verified IDs. An address alone is enough.
   - For an operator mistake, use the UTC correction time for `refusedAt`.
     Give each affected person a separate correction reference and include
     every contact and profile whose refusal was ended by mistake.
     Each line takes one `contactId` and one `cioId` at most. Give each
     line its own stable `eventId` under that reference.
   - Put the affected person's verified `email` on every line when known.
     Otherwise use the affected ID alone. Never substitute another sender's address.
3. Repeat the dry run. Check that every event is present and open
   (`reasons.existing`, never `reasons.ended`). Check `people.open` in the
   comparison. Resolve any missing or held entry with the list owner.

## Resuming mail through Support

### Before you start

Use the [private operator setup](#private-files-and-commands) and the delivery
schema through migration 0003. Leave confirmation off. Arrange for the provider
operator to be present. This command only changes our list.

Check the original request in Front. The person must have written from the
mailbox they want to use. Check its current owner and look up all contacts and
profiles with the list owner. Stop on any doubt. Save a single private JSON
object with these fields.

- If the mailbox has a site account, supply its `userId`. Otherwise use
  `contactId` for an original contact refusal, or omit both IDs when the
  list has an original refusal for this exact mailbox. Never supply both.
- Set `email` to the sender, `front` to the conversation ID beginning with
  `cnv_` and `requestedAt` to the time they asked in UTC ending in `Z`.
  Use the last 30 days. Never substitute the time of processing.
- Supply `contacts` and `profiles` as arrays of the verified IDs. Include
  the named contact. An empty array means a verified empty search.
  Set `verified` to true only after these checks.

Run each step separately. Keep the same file and operator login throughout.
Before approval, check the person's refusal row IDs for any past
`alert=marketing-delivery-choices` and review both counts.

- `byHand` counts each listed contact or profile without a recorded link to
  this mailbox or account, even if it has no row here. For any positive
  count, have a second person compare all the IDs and the mailbox at Customer.io.
- `ask` counts every listed profile when ending a Support stop. Otherwise it
  counts profiles with choices from an earlier stop. If the count is positive
  or an alert matched, get the person's choices **before applying**.

Obtain approval for that exact plan before applying. A single open refusal
at or after the request stops the entire operation. The 30-day limit applies
only to preview and apply. Readback and undo can still use the original file.

```sh
pnpm --silent marketing:resume --file "$request"
# After approval
pnpm --silent marketing:resume --file "$request" --apply --plan "$plan"
# Read back immediately into a new private file
pnpm --silent marketing:resume --file "$request" --read-back --plan "$plan" --output "$instructions"
```

Require the approved count to match `changed`. Readback checks the original
plan against the saved result. Inspect each profile privately at the provider.
Verify the same owner and no newer choice before any provider edit.

- For `leave as they are`, preserve current choices. Recheck any `refusalIds`
  for the alert above. If choices were lost, ask the person before proceeding.
- For `ask the person`, clear the listed `unsubscribed` flag and use only
  the choices confirmed before applying.
- For an imported refusal, check the email channel and individual topics.
  The global flag alone may leave the request unfinished. Enable only
  what the person explicitly requested. Ask if anything is unclear.

With approval, immediately clear the listed `unsubscribed` flags and
restore only verified choices. Leave unlisted fields alone.
Never create, unblock or rename a profile. Read back the provider values and
repeat the local readback with a fresh output path. Support can confirm success
only after both agree. Remove provider instructions after both checks, within
seven days at the latest. Keep the original private request file unchanged
for 30 days for undo, then remove it.

### If it stops

- If either readback fails after a Customer.io change, immediately set
  `unsubscribed: true` there again and verify it before investigating.
  Save the current topic choices first. If you can't, stop the profile
  anyway. After this stop, ask the person for their choices, even where
  the file says `leave as they are`. After a successful undo, or if you
  give up after a failed readback, also
  [record a Support stop](#recording-a-stop-through-support). Then the
  next request asks for the choices by itself.
  The delivery job marks a profile only once.
- If an account appeared between apply and readback (`MEMBER_REQUIRED` or
  `IDENTITY_CONFLICT`), [record a Support stop](#recording-a-stop-through-support)
  and ask for a fresh request.
- A block, including a lifted one or a do-not-contact request, an address
  change, a missing account or uncertain ownership requires human review.
  For `DELIVERY_PENDING` check outstanding stops before planning again.
- For `PLAN_CHANGED` or an incomplete readback, stop and check both lists.
  `NEWER_REFUSAL` blocks even the preview. A report of the old provider
  mark can close the list again between the two steps. Honor the new stop.
  The person must confirm once more. Never reuse the earlier request.
- For `CHOICES_UNKNOWN`, check both lists. If the choices were read after
  the request, ask for fresh confirmation. Damaged or mismatched choices
  need manual review. Never infer a topic choice. On an interrupted apply,
  read back with the approved plan before considering another write.
- For a wrong change, restore and verify the provider stop by hand before
  undo if there is a profile.
  Save the current topic choices first. If you can't, stop the profile
  anyway. Don't contact them about this. Only if they ask for mail again
  later, get their choices before applying.
  Review the local undo plan and get separate approval.
  After a successful undo, or if you give up after a failed readback, also
  [record a Support stop](#recording-a-stop-through-support). Then the
  next request asks for the choices by itself.
  A new account, an address change or a stop in progress can prevent undo.
  If undo refuses or the original file is gone, immediately
  [record a fresh stop through Support](#recording-a-stop-through-support).

```sh
pnpm --silent marketing:resume --file "$request" --undo
# After separate approval
pnpm --silent marketing:resume --file "$request" --undo --apply --plan "$undo_plan"
pnpm --silent marketing:resume --file "$request" --undo
```

Undo reopens only entries ended by this exact request, keeping the original
refusal times and saved preferences. Check the count and require
`NOTHING_TO_CHANGE` on the last preview. Verify the provider stop too.

## Delivering stops

Leave `EGGHEAD_MARKETING_DELIVERY` unset. It controls only the stop.
Read-only hosts and sites without the list switch cannot run the writer.
Keep `EGGHEAD_MARKETING_CONFIRM` and `EGGHEAD_MARKETING_LIST_VERIFIED` off.
Use Support for a return to mail until restoration and readback are available.
This writer adds profile rows that an earlier receipt cannot cover. It issues
no undo offer if both delivery and confirmation are enabled.

Before activation, verify the [delivery schema](migrations/0002-marketing-delivery.sql)
and [completion timestamp](migrations/0003-marketing-delivered.sql). Run fresh
erasure dry runs with tools that cover saved choices for both site and
old-site-only accounts. Check the marker, both list keys,
[the site's login for the list](#the-sites-login-for-the-list), and [the relay to Customer.io](#the-relay-to-customerio). Verify monitoring
and the nightly comparison. Test with approved profiles only.

Have the firewall rate limit in place when delivery starts. Cover only
`POST /api/marketing/unsubscribe` and `POST /api/marketing/confirm`. Keep
`/api/marketing/cio` outside this rule. Verify the response offers Support
even without JavaScript and test visits from a shared network.

With `EGGHEAD_MARKETING_DELIVERY=true`, verify that Inngest registered
`marketing-deliver` and `marketing-recover`. Each page or report transaction
records the work in the refusal itself. After commit the job gets a local
row ID. For a report it may also get an encrypted lookup bound to that row
and event, only for an address saved in that event. The writer verifies
the address hash and records matching profile numbers. It never delivers
an import, a copy or an unresolved conflict.
The contact and signed-in reader stay separate. A link click alone adds
only a verified profile number. A provider report can also link a verified
account and address. A later signup cannot claim an earlier contact or
profile refusal. A signed-in page refusal can follow the same account
through recorded address changes. Check the current address and owner
under lock. Keep the original address row unchanged.

The writer checks the current choice and ownership under lock on each side
of the update. It preserves the first explicit topic and channel choices
before a mark and never repoints them. A page press requires a global
stop. A provider report can also confirm an existing channel or topic
stop without an update. Only the provider number goes to the relay, which sets
`unsubscribed` and `_update` to true and nothing else. Read back the
same profile, contact, address and stop. Retry unresolved stops at one, five
and thirty minutes. Never create, unblock or rename a profile.

Set `deliveredAt` on the work row under lock once every profile confirms.
A new refusal starts with an empty timestamp. A repeat press checks all
open page events again, even after delivery. Save a fresh event if none
of the member’s open page events covers the current address. A release
ends only the old address row. Never search by that address after release.
When the signed-in member's unchanged address still has no profile at
thirty minutes and a search still finds our test profile, record completion and
log the outcome. Review a missing
link contact, a vanished profile or an empty search after a move.

Every five minutes check pending starts from the last six hours. Also
check open refusals affected by a recent end, even if already delivered.
Hourly, retry pending page and report events from the last seven days.
Older refusals stay in the list. `marketing:compare` checks the provider
export against our list. Separately check our open refusals against the
provider for missing stops, including refusals over seven days old.
Watch for `marketing-recovery` or three hours without an hourly completion.
Review `marketing-delivery-` alerts by local row ID. For a
`marketing-delivery-identity` alert, first check for a recent address
change or release. For an unconfirmed
stop, verify the provider record and the current refusal before repair.
Retry a failed save of preferences before marking. On the last attempt a
`choices` alert means the stop took priority. Review preferences manually
before restoring mail. An `ended-after-mark` alert needs immediate review
of the latest choice and provider state. Never restore mail automatically.
The scans skip events with only a hashed address. If the job exhausts its
attempts before recording a profile, use the full comparison to resolve it.

When a member returns after a deletion and unsubscribes on our page,
the lift still prevents automatic updates at Customer.io. A signed-in
request can raise `marketing-delivery-blocked` for the contact and
`marketing-delivery-identity` for the account. Customer.io remains
unmarked. Verify the member, profile and latest choice, then mark the
stop manually and check it there. Both alerts can recur about hourly
for seven days after the request, even after a manual mark.

For a missing page contact use the reader and a fresh file in a private
directory outside the checkout. The command writes only the contact number
with mode 0600. It prints nothing. Check its exit status before using the file.

```sh
pnpm --silent marketing:contact --row "$row" --output "$private_file"
```

Before pausing delivery, stop the reporting webhook, drain preference
checks and disable the receiver. Let delivery jobs finish first so
address-only reports keep their lookup. Then unset delivery and verify
the jobs are disabled. Keep the local refusals and reconcile all open
choices before resuming.

## Customer.io reports

Leave `EGGHEAD_MARKETING_CIO_REPORTS` unset. This keeps
`POST /api/marketing/cio` closed and the preference job unregistered.
Read-only hosts always refuse it. This setting never opens the mail pages,
changes a provider profile or enables sends.

Before enabling, check the list switch, marker, erasure key and
[the site's login for the list](#the-sites-login-for-the-list). Stop the old service's writes to Customer.io and drain pending
writes first. Otherwise automated marks from past deletions can look like
new choices. An earlier start requires a separate review path for those
recipientless reports. This receiver has no such path yet.

Use a separate reporting webhook with its own
`CUSTOMERIO_WEBHOOK_SIGNING_KEY`. Preference checks also need
[the relay to Customer.io](#the-relay-to-customerio).
Set `EGGHEAD_MARKETING_CIO_REPORTS=true`, verify that Inngest registered
`marketing-preference-check`, then direct the second webhook here. Keep the
old webhook running. Use a plain URL without query parameters. Verify the
alerts below and compare both receivers by person before retiring either.
To roll back, keep the old receiver, disable the new webhook at the sender,
drain pending checks and unset the switch. A disabled webhook misses events.

- A signature covers the timestamp header and the exact body. The sender
  can retry for seven days. On `marketing-report-signature` (401), alert the
  operator and list owner within an hour. Check the key and URL. Use the
  first failure's deadline, even if later attempts give a later date.
- A missing or blank metric counts as an unsubscribe. Save a contact ID,
  a profile ID or a keyed address hash even if there is no member.
  A recipient and a reliable time make it a direct unsubscribe, even
  for an unknown address. Any future timestamp is unreliable.
  A later click to resume mail supersedes a consistent report. A later
  mailbox release supersedes only that address.
  When identities conflict, leave out only those with a later end, save
  the other refusals separately and raise the conflict alert.
  Without a reliable time, check the current profile first. A retry of
  the same saved event never reopens it.
- A report without a recipient may repeat our own mark. Queue a fresh
  profile read for every such unsubscribe and every preference change,
  regardless of timestamp. Acknowledge only after the job is accepted.
- If the profile still allows mail, wait ten minutes and read again.
  Save a refusal under the original event key. If both reads allow mail,
  a preference change needs no action. For a reported unsubscribe with
  no saved refusal, review `marketing-report-unsubscribe-unconfirmed`
  by event reference. Leave the local choices alone.
- The receiver never assigns an account. When addresses, proven links or
  profile IDs disagree, keep each identity in a separate event. A conflict
  repeats the `marketing-report-conflict` alert on retry. If a restart
  is pending, save only the refusals confirmed by other profiles' own
  settings. Keep checking the pending choice. Review by event reference.
  Never link those rows automatically or log the report body.
- A report with no usable identity or an unhandled metric gets 200 and a
  `marketing-report-identity` or `marketing-report-unknown` alert. A missing
  profile also raises the identity alert.
- An active deletion block or a request for no contact on any address
  excludes the whole report, including retries. A lift counts only for
  a current member at that address who hasn't been erased again. Keep
  the contact and profile IDs for that member and omit the lifted address.
  On `marketing-report-blocked`, check the deletion record and look for
  a second person on the report. Record that person's verified refusal
  separately. If the report gives only a lifted address, verify the
  returning member and record the refusal under their member ID.
  Keep erased people's identifiers out of the list.
- An unsaved refusal gets 500 for retry. With delivery enabled, an
  address-only refusal needs job acceptance before acknowledgement.
  A failed handoff gets 500. A matching replay can resend the encrypted
  lookup while that refusal is pending. Other direct reports can hand
  off after acknowledgement. The request budget is 3.5 seconds.
  Bodies over 256 KiB get 413 without an alert.
- The job receives an encrypted lookup and a safe event reference. It
  reads the current profile by contact ID, profile ID or address. A global
  unsubscribe or a disabled email channel always counts as a refusal.
  Turning off both Announcements (5) and Newsletter (6) also counts unless
  the person explicitly enabled topic 7, 8 or 9. Only use stored choices.
  Ignore computed defaults. A partial choice adds a count to the log.
  Missing and empty choices alone change nothing. These checks never
  restart mail. A refusal is covered only when every identifier already
  has an open row.
- After a click to resume, a provider flag may still reflect our last
  write. The job waits ten minutes and checks again. Only confirmation
  of that specific restart can settle it. This draft supplies no such
  confirmation. If retries run out, review `marketing-restart-unconfirmed`
  by event reference. A direct unsubscribe with a reliable time still
  counts immediately.
  For other job failures, check the reader and retry the event named by
  `marketing-report-preference`.
