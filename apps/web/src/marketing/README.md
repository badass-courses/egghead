# Marketing opt-outs

Both settings default to off. Keep them off when deploying this change.
Sign-in links, receipts and renewal notices use their own mail rules.

## Before enabling

Keep both switches off everywhere until the import supplies the key marker,
the comparison and the command to record verified profile ownership.
The site and the erasure command must check the marker before activation.
The key check must reject leading or trailing whitespace, including a final
newline. Never trim a key. The import must use lowercase contact GUIDs and
preserve the exact case of Customer.io profile IDs.

1. Pause erasure. The database operator applies [the manual SQL](migrations/0001-marketing-opt-out.sql)
   after approval. A table without an active list stops every erasure.
2. Check site reads and membership writer reads and inserts. Address changes
   and erasure also need update permission. Only erasure deletes rows.
   Verify how the provider reports a missing column, table or permission.
   On MySQL 1054, 1146, 1142 and 1143 signup can continue only after reading
   back the new account in the same transaction. Other errors roll back
   the purchase for retry.
3. Set the erasure command's `EGGHEAD_MARKETING_HMAC_KEY` and
   `EGGHEAD_MARKETING_OPT_OUT=true`. Use a dedicated key, separate from
   `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`. Run one erasure dry run. Check
   its counts and the marker before resuming erasure.
4. The release operator sets the same key and `EGGHEAD_MARKETING_OPT_OUT=true`
   for the site and address changes. Leave this on permanently to record
   refusals during moves and releases. Marketing stays blocked.
5. The mailing list owner corrects mismatched member IDs and compares every
   person and the totals against the approved sources. Repeat on activation
   day. Both lists must be readable and nonempty. Only after a complete
   comparison with zero unexplained differences does the release operator
   set `EGGHEAD_MARKETING_LIST_VERIFIED=true`.

## What the comparison must explain

Every person in each source must fall into exactly one group.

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
2. Record each proven link through `saveMarketingOptOut` with the member ID,
   that one contact or profile ID, source `operator-link`, a fresh event ID
   and the original refusal time. Name the proven owner even when that is
   another member. An operator link takes priority over ordinary events.
   Conflicting operator links keep the request on hold.
3. Run a new erasure dry run and review its counts before approval. The pass
   follows the direct link, keeps other members' copies and retains address
   hashes without a verified deletion block.
