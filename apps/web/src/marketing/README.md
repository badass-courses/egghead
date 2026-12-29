# Marketing opt-outs

Both settings default to off. Keep them off when deploying this change.
Sign-in links, receipts and renewal notices use their own mail rules.

## Before enabling

1. The database operator applies the reviewed SQL in
   [the manual migration](migrations/0001-marketing-opt-out.sql). Check read access
   for the site, and read and insert access for the membership writer. The
   address change and erasure commands also need to update rows. Only erasure
   deletes rows.
2. Configure the same `EGGHEAD_MARKETING_HMAC_KEY` for the site and operator
   commands. Keep it separate from `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY`.
3. With approval, the release operator sets `EGGHEAD_MARKETING_OPT_OUT=true`
   for all of them. At this point refusals can be saved. Marketing stays blocked.
4. After the import, the mailing list owner checks every person and the totals
   against the approved sources. Both lists must be readable and nonempty.
   Only after a complete comparison with zero unexplained differences does
   the release operator set `EGGHEAD_MARKETING_LIST_VERIFIED=true`. The import
   and comparison are separate work. Until then leave this unset.

To pause marketing while still recording refusals, unset the verification
setting. Investigate any `marketing_refused` or `marketing_copy_failed` alarm.
After a failed signup copy, check the address refusal and its member copy.
A change of address must copy open refusals before it can finish.

## Before identifying a person or sending marketing

Supply the member ID, current address and all known contact GUIDs and profile
IDs to the check. A clear result grants no consent. Check the person's topic
preferences separately. A mailbox release ends an old address match only.
It never records a request to subscribe.
