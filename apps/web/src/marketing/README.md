# Marketing opt-outs

Both settings default to off. Keep them off when deploying this change.
Sign-in links, receipts and renewal notices use their own mail rules.

## Before enabling

1. The database operator applies the reviewed SQL in
   [the manual migration](migrations/0001-marketing-opt-out.sql). Check site
   reads and membership writer reads and inserts. Verify which errors the
   database returns for a missing table or missing permissions. Signup can
   continue on MySQL 1146, 1142 and 1143. Other database errors roll back
   the transaction so the whole purchase can retry. Address changes and
   erasure also need update permission. Only erasure deletes rows.
2. Configure the same `EGGHEAD_MARKETING_HMAC_KEY` for the site and operator
   commands. Keep it separate from `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`.
   Once the table exists, erasure stops until it can check the list.
3. With approval, the release operator sets `EGGHEAD_MARKETING_OPT_OUT=true`
   for all of them. Leave this on permanently so address changes and
   releases keep recording refusals. Marketing stays blocked.
4. Before verification, the import must provide a marker that the site and
   operators check to prove they use the right key. The mailing list owner
   corrects mismatched member IDs and compares every person and the totals
   against the approved sources. Repeat this check on the day of activation.
   Both lists must be readable and nonempty. Only after a complete comparison
   with zero unexplained differences does the release operator set
   `EGGHEAD_MARKETING_LIST_VERIFIED=true`. The marker, import and comparison
   are separate work. Until then leave verification unset.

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

The pass reports a count under `MARKETING_PROFILE_OWNERSHIP_UNPROVEN`
when a shared contact or profile needs review. Before deletion, check for
standalone IDs too. The site has no independent directory of them.

1. While the address is still available, look up the original and normalized
   spellings at Customer.io. Compare profile history and recorded moves.
   Verify the owner of each exact contact GUID and profile ID privately.
2. Record each proven link through `saveMarketingOptOut` with the member ID,
   that one contact or profile ID, source `operator-link`, a fresh event ID
   and the original refusal time. If the ID belongs to another member on
   the shared event, name that member. Leave the request on hold if there
   is conflicting evidence or only a different member appears on the event.
   The operator command comes with the import. Keep holds in place until it
   is available and require it before enabling the list.
3. Run a new erasure dry run and review its counts before approval. The pass
   follows the direct link, keeps other members' copies and retains address
   hashes without a verified deletion block.
