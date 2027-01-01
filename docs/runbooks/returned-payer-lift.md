# Returned account access and confirmed re-erasure

Implementation and synthetic tests do not authorize a live query, lift, erasure, DDL change or credential lease. An approved operator owns those actions. Switchboard reviews the private lift set before apply. Keep source proof, HMAC lists, plans and receipts outside the repository and Brain, in private directories. Files are created exclusively with mode 0600. Reports contain counts and bounded reasons, never addresses, HMACs, tokens or source rows.

## Permission boundaries

An account lift restores requested sign-in and eligible bridge access. For somebody who has an account here, checkout, the pricing page's form and team invitations work again too: see [the block list's own rules](./erasure-suppression.md#sign-in-and-re-registration). It does not remove the tombstone or permit marketing, any other ordinary mail or Customer.io identify. Somebody who came back and asks for marketing mail needs [their own request](./marketing-mail-again.md). A lift that names a Rails account also lets [the progress and feed-token imports](./erasure-suppression.md#sign-in-and-re-registration) take that account's rows; every other import still refuses. Generic adapters remain send-strict. The named Auth.js sender retains the provider's validated nonce-bound self-service permission; ordinary requested links use account-access suppression. Generic delivery, SDK and producer/import guards remain separate from account access.

The named renewal notice is separate. Its fixed renewal template can deliver only when the subscription was created strictly after an effective lift, or when the lift names the Rails account that owns the subscription. Receipts follow the same rule. A re-erasure, missing key, unreadable state, invalid clock, or an older/equal subscription of any other account suppresses it. This exception never reaches generic mail or a caller-supplied template. Its capability manifest is `scripts/contracts/renewal-capabilities.json`: only the named renewal runtime job may directly call `sendRenewalNotice` and its contained transport. The send-capable factory `renewalDependencies` is restricted to the Inngest renewal job. The dry-run command can acquire only `renewalReadDependencies`, which exposes read ports, a suppression predicate and close, never a sender, journal or raw database. Each caller needs a review reason. `pnpm renewal:fence` uses PR 123's shared AST fence to reject acquisition by other production modules, aliasing, forwarding, re-exports, returned capabilities, dynamic/namespace access and `.call`/`.apply`/`.bind`. Returning an ordinary delivery receipt is not returning the capability.

## Reviewed manual schema

Apply `scripts/sql/returned-payer-lift.sql` only after checking the target's existing columns and obtaining DDL approval. It adds nullable `railsReturnedAt`, `railsReturnedUserId`, `reErasedAt` and the audit table. Do not rerun an ALTER already applied. Builds and CLIs never apply DDL. For a new suppression table, the existing base/self-service schema must exist first.

## Once a lift is active: every later deletion

A lift gives an address its access back. If that person is deleted later, the lift must end first, or their access stays. These rules hold **from the first lift on**. The tool can't enforce them.

**Don't apply any lift until one named person owns the check before each deletion, and one named person owns the comparison below.** Both names must be in the lift's approval.

**Before any deletion by hand, in Rails or here:**

1. Run the [lift check](#before-any-new-erasure-read-only-lift-check) on exactly those people's hashes, at most 30 minutes before the deletion.
2. Keep its result with the deletion's dry run. If it is missing, failed or shows an active lift, nobody approves the deletion and nobody runs it. In Rails, start from the operator's erase template: it refuses to run without that result.
3. **If a lift is active, stop.** **If the person has any account here, don't re-arm and don't delete them in Rails. Page Piston first:** a direct request can't follow a re-arm yet, and a session that is still open here holds the other way. Otherwise run [`erasure:rearm`](#explicit-approved-re-arm) with the approval it needs, check again, then delete. **Not if the person has [a first account here](#a-first-account-here):** a re-arm would lock them out of it. Delete nothing, and ask whoever owns the lifts. If they want [only the old account gone](#only-the-old-account), that has its own approval.

**Deletions people do themselves don't go through that check.** The daily top-up doesn't notice them either: it only adds missing hashes, and this one is already on the list.

So **compare every lifted row with Rails: once right after every apply, before an import or anything else uses the lift, and then once a day.** The daily access bridge is the only import on a schedule. Don't apply a lift shortly before it runs.

For each row, look up these Rails accounts:

- the account the lift names (`railsReturnedUserId`). A lift from a sign-in names one only if it was the only old account at the address and its owner pressed the button in our email.
- the account of the member here who has the address now (`legacyRailsUserId`). It can be the same one.

The row holds only a keyed hash. This read-only command finds the accounts behind every lifted row. First export the candidates and collect a new Rails proof, as in [steps 1 and 2 below](#reader-snapshot-proof-and-frozen-lift-plan). Then:

```sh
pnpm returned:lift --command members --proof "$PRIVATE/proof.json" \
  --members "$PRIVATE/lift-members.json"
```

It needs the reader login and the erasure key, and a proof at most five minutes old (`--max-age-seconds` allows more). The terminal shows only counts. The private file has one entry per lifted row. Rows that are still blocked aren't listed.

- `row`: the row's place among the proof's `subjects`, counted from 1. **It is only good with that exact proof file.** In a newer one, the same number can be somebody else.
- `liftedAt`: when the block was lifted. The exceptions below need it.
- `fromSignIn`: `true` for a lift from a sign-in, also when it names an account.
- `liftRailsUserId`: the account the lift names, or `null`.
- `members`: everyone here who has the address now, each with the Rails id on their row.
- `railsUserIds`: every live Rails account that has the address now.

**With a wrong key nothing matches, and every row would look as if it had no member.** So the command refuses unless at least one listed address leads to the same person here and in Rails. If it says `The key check failed`, stop and ask whoever owns the lifts. Never print or report an address, a hash or the key.

**An empty result doesn't prove that the person is unknown.** Check these before you report one:

- `membersRead` in the terminal is about the number of members the site has. If it's lower, the read was incomplete.
- `withoutMemberAtAddress` means that nobody here has the address **now**. The person may have changed it since, so also look for a member with a Rails id from `liftRailsUserId` or `railsUserIds`.
- A row hashed with an earlier key never matches, although the key check passes. The key must never change ([runtime policy](./erasure-suppression.md#runtime-policy)).

**To re-arm a row, get its hash with this command.** Put the number of the row after `ROW=`. Without one it stops. It first checks that the proof is the one the list was made from, and writes the hash to a file without showing it:

```sh
umask 077
ROW=
: > "$PRIVATE/subject-hashes.txt"
[ "$(sha256sum < "$PRIVATE/proof.json" | cut -d ' ' -f 1)" = "$(jq -r .proofSha256 "$PRIVATE/lift-members.json")" ] &&
  jq -er --argjson row "$ROW" 'select($row > 0) | .subjects[$row - 1].hmac' "$PRIVATE/proof.json" > "$PRIVATE/subject-hashes.txt" ||
  echo "STOP: this isn't the proof the list was made from, or it has no such row."
```

For a lift from a sign-in, also find the Rails account that has the address now, and keep its id with the comparison. Compare cleaned-up addresses in Rails too. If more than one account matches, keep every id. Check every id you've kept from then on: once that account is deleted, the address no longer leads to it.

**It's a match if either account, or any id you've kept, is deleted, or its deletion has ever started:**

- Rails has replaced its address with `user_<its own id>_…`, or
- there is a `user.deletion_started` for its id. It counts whether or not a `user.deletion_completed` follows: a deletion that got stuck has only the start. It doesn't count if `user.deletion_refused` follows.

Two exceptions, both only for a lift from a sign-in. For [a first account here](#a-first-account-here), its own table decides instead:

- **A deletion that finished before `liftedAt`** is the one the person came back from. It isn't a match.
- **A deletion that started before `liftedAt` and hadn't finished by then,** when the lift names no account, comes from the time before they came back. That is so whether it finished later or is still stuck. Report it the same day, once and not every day, and don't re-arm. Support asks the person whether they still want it.

**A lift from a sign-in can be unresolved, which isn't clean.** That is so whenever there is no match and no Rails account has the address now. It includes a row with no member here, and a member whose Rails account now has a different address. Report it the same day to whoever owns the lifts. They find out whether a newer Rails account existed. Don't re-arm on this alone. [A first account here](#a-first-account-here) isn't unresolved: usually its owner has no old account any more, and that is why they have a first one.

- **If one did,** keep its id and check it like the others. Record the answer with the date. Report the row again only if something changes.
- **If none did,** record that with the date and who decided. Keep comparing the row every day, and report it again only if something changes.
- **If they can't tell,** it stays unresolved.

Search by account id, with no start date. Rails no longer writes the address on these events, and a deletion just before the lift is older than `liftedAt`.

A new opt-out alone isn't a match: an ordinary unsubscribe writes one too. A deletion may not write one at all, because the earlier one is still active. The comparison can list a new one for somebody to look at. Leave out only the one the deleted account itself wrote (`user_type = 'User'` and its own id).

Report a match the same day to whoever handles support and to whoever owns the lifts. Then re-arm the address with a [custodian's receipt](#explicit-approved-re-arm), unless it is [a first account here](#a-first-account-here).

**Before you re-arm, look whether the member here has a running plan,** also as a seat in a team or as a gift. If so, don't re-arm yet. Support asks the person first, because a re-arm would lock out somebody who is paying.

### A first account here

Somebody whose address is blocked can also come back with a first account here. The button says nothing about an old account, and they may be paying on the new one. It is one when all of these are so:

- `fromSignIn` is `true`,
- `liftRailsUserId` is `null`, and
- a member here has the address, and at least one of them has no Rails id.

**It can still be one if every member has a Rails id.** Somebody can link the old account to the new one after the lift, and the row doesn't show that. So if a lift from a sign-in names no account, find out whether the member was linked after the lift. Ask Support for the date. **Until you know, treat the row as a first account here.** If they were linked after the lift, or nobody can tell, it stays one.

**Never re-arm such a row on a match alone.** That would lock them out of what they pay for, and the button doesn't let an account without a Rails id back in.

| The old account's deletion                       | What to do                                                                                                                                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| finished before `liftedAt`                       | Nothing. It isn't a match                                                                                                                                                                    |
| started before `liftedAt`, and still stuck       | Report it once, because the person asked for it and never got it. Say that there is a newer account here. Support asks. Nobody finishes it by hand before the person has said what they want |
| started before `liftedAt`, and finished after it | Report it once, and say the same. It did what the person asked for, so nobody has to ask them                                                                                                |
| started after `liftedAt`, finished or not        | Report it the same day like a match, and say the same. Support asks which account they meant                                                                                                 |
| no old account found                             | Nothing. Keep a note                                                                                                                                                                         |

**"Report" means to whoever handles support and to whoever owns the lifts.** With two old accounts, do what each one's line says.

**Support asks the person, and the case stays open until there is an answer.** Re-arm only when they mean the account here too.

**Keep a note of every such row,** with the member id, every Rails id and `liftedAt`. Never go by the row number: it changes with every proof. If somebody links the old account to the new one later, the row no longer looks like this. The note says that it is one, so go on treating it this way.

#### Only the old account

If they want only the old account gone, it is deleted on the old site alone, and the lift stays. **Support tells whoever owns the lifts the same day.** The erase template refuses while a lift is active, and gets its exception for that one person then. Whoever owns the lifts approves that in writing, for one person at a time. The approval names the old account's Rails id, the checksum of the hashes in the lift check, how many of them are lifted, and that the person said they mean only the old account. For that one person it stands in for the re-arm. The lift check still has to be at most 30 minutes old, and everybody else still stops at an active lift.

Both accounts have the same address, so look before the deletion:

- **Stripe:** compare the customer number. The deletion must never end a plan of the new account.
- **Mail and support tools:** a profile there can belong to both accounts. Then it stays.
- **Marketing mail:** the deletion records a no for the address, which then counts for the new account too. Tell the person.

The next comparison finds this deletion, because it started after the lift. Write the approval into the note, so that nobody asks the person again.

**If the old account is already deleted,** there is nothing left to approve, and the lift stays. Write the person's answer into the note, and check that their plan here still runs. Then the case is done.

## Two kinds of lift

The address is on the suppression list because an account that used it was deleted in Rails. A live account has it now. The lift says only that **the address now belongs to this account**. It never says that both accounts were one person: a company can give an address to someone new.

- **`proven_return`:** the live account was created after the deletion.
- **`kept_account`:** the live account is older than the deletion, and moved to the address afterwards. Someone deletes a spare account, then puts its address on the one they pay with.

A kept account needs all of these:

1. Every opt-out for the address leads to one deleted account.
2. Exactly one live account has the address. It isn't banned.
3. The address moved to it after the deletion.
4. It has been used since the deletion.
5. Nobody has asked for that account or address to be deleted.
6. No second erasure of the address is recorded. If one is, the account is held as `kept_re_erased`, whatever the times say.
7. A person has read the case and approved it. They also check for a second erasure that isn't recorded, because the plan can't see one.

Rails doesn't record when an address moves. A finished change request is deleted. An open one is deleted too when that member's password changes or their account is deleted, so a proof without a request never shows that nobody asked for the address earlier. And `users.email` being unique shows only that the deleted account let go of the address at some point, perhaps long before. So the plan names what dates the move, as `moveProof`:

| `moveProof`               | What it means                                                                                                                                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deletion_opt_out`        | The deletion wrote its own opt-out, at most five minutes before its last write. Rails opts the user out first and replaces the address second, so the deleted account still had the address. This is strong evidence, not proof: an ordinary unsubscribe minutes before the deletion looks the same. |
| `leftover_change_request` | The live account asked for this address after the deletion and never finished that request. Rails takes a request only while no account has the address.                                                                                                                                             |
| `read_by_person`          | The records can't date the move. A person read the case, and the approved list gives its reference.                                                                                                                                                                                                  |

These always need `read_by_person`. The held list shows the reason until someone approves them:

| Reason                        | What happened                                                                                                                                                    |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kept_move_undated`           | No record dates the move. The deleted account may have unsubscribed long before, or something wrote to its row after the deletion. Never widen the five minutes. |
| `kept_move_not_after_erasure` | The live account asked for the address before the deletion, so the address was free by then.                                                                     |
| `kept_contact_only`           | The deleted account is linked only through a contact, so nothing shows the account had the address.                                                              |
| `kept_address_spelling`       | The live address has capitals or outer spaces, so the two may match by spelling alone. An alias such as `+news` is a different address and never matches.        |

The plan keeps that reason as `readFor`, next to the case reference. Apply refuses if the reason is a different one by then.

**Someone who asked never to be contacted is always held,** as `asked_never_to_be_contacted`, before any other check and even when they are on the approved list. Their row's `source` is `support_do_not_contact`. Check Support's own notes as well before anyone goes on an approved list; either one is enough to refuse.

A person can't approve past anything else: a ban, a second live account, a second deleted account, `kept_re_erased`, `kept_not_active_since` or `open_deletion_request`. Page Piston about those.

Two more hold either kind of lift, for that person only:

- **`missing_owner_link`:** an opt-out for the address has no owner. Rails leaves one like that when someone unsubscribed by address alone.
- **`replaced_address_not_owners`:** an opt-out has the replacement address of a different account, so its records contradict each other.

**`lastActiveAt` isn't proof that the member signed in.** It moves on any signed-in request, including one from an old session, and when staff view the site as that person. Don't treat it as proof when you read a case.

**`addressUnconfirmed`** means the account may have taken the address without opening a link sent to it. Check that the address does belong to this account's holder now. Without the flag, staff could still have typed the address in, so check anyway if anything looks odd.

`railsReturnedAt` for a kept account is the last write to the deleted account, never its own last activity. That isn't when the address moved. It can be later than a second erasure, which is why `kept_re_erased` holds every such account. After a lift, `pnpm erasure:rearm` ends it when the address is erased again.

Private plans retain opaque CB account IDs and old/new Rails account IDs. They are customer-linked identifiers, not anonymous telemetry, and stay in mode-0600 custody outside the repo and Brain. Plans contain a row-state fingerprint for exact drift detection, never raw free-text suppression or lift provenance. Regenerate pre-review plans with the new shape. Never copy plan contents into outputs: Rails IDs and pre-HMAC normalised addresses are forbidden in receipts, journals, other output artifacts, stdout/stderr and rejection messages/stacks.

Deploy the schema before enabling code that reads the new columns. A missing column fails closed, including renewal notices. That is not a successful migration or evidence that mail works. Beta commerce and the builder production write block are unchanged.

## Reader snapshot, proof and frozen lift plan

The operator configures separate reader/writer username pins and an approved `RETURNED_LIFT_DATABASE_URL`. Read commands must use the reader identity; apply must use the writer identity. The target fingerprint binds host, database and both username pins. So the writer login has to exist before the plan is made; its password isn't used before the approval. Keep values in approved credential injection, not shell history. The existing erasure HMAC key must retain its original bytes.

1. With a reader lease, export the listed scope:

   ```sh
   pnpm returned:lift --command candidates --candidates "$PRIVATE/candidates.json"
   ```

2. The approved Rails reader wrapper runs `scripts/rails-returned-payer-proof.rb` in Rails, with `RETURNED_LIFT_CANDIDATES_FILE` pointing at that file and an initial `RETURNED_LIFT_PROOF_CHALLENGE`. It must capture stdout directly to a mode-0600 private proof file, never a log. The collector uses a repeatable-read, read-only transaction and SELECTs only. It scans Users, Mailkick bindings, Contact owner links, unfinished email change requests and OAuth provider observations, so the reader needs SELECT on all of them. `scripts/rails-erasure-cb-support.rb` must sit beside it. It prioritizes Rails active, unexpired account-subscription links through scoped owner/member roles; that flag is not an independent Stripe billing attestation.

   A refusal is one line on stderr, such as `RETURNED_PAYER_PROOF_REFUSED step=load_opt_outs rows=12 code=source_hash_conflict`: the step it stopped in, how many of that step's rows it had done, and a code from a fixed list. It never has a value, an id or an address. **The wrapper must pass that line on.** `source_hash_conflict` means a row's address and its hash disagree, and the address isn't one Rails writes when it deletes someone.

   If the reader itself takes over 60 seconds, the command says `The proof reader ran for 60 seconds and was stopped`. That is a slow read, not a refusal.

   **`optOutsWithoutHash`** in the plan's report counts opt-outs whose address was replaced and that have no hash. Nobody can say whose address those were. One could hide a second deleted account for an address in the plan, so compare the number with the one in the last run's report. Tell Piston if it has grown. The number is part of the plan, and apply refuses if the fresh proof has a higher one.

   Proof files from before account activity was read (`v1`) are refused. Collect a new one.

   Return proof requires one linked scrubbed owner and a different live Rails account created strictly after the old owner's conservative deletion upper bound. Missing/conflicting links, IDs, clocks, identity or bans hold. Contact collisions and OAuth alone never lift. Canonical proof JSON is compact, recursively sorted and LF-terminated; it is deliberately different from the pretty-printed completed-authority v2 wire format.

3. Produce a plan with a reader lease:

   ```sh
   pnpm returned:lift --proof "$PRIVATE/proof.json" \
     --plan "$PRIVATE/lift-plan.json" --held "$PRIVATE/held.json"
   ```

   `--payers-only` holds everyone without a running plan, as `not_a_payer`. That includes someone who bought lifetime access and has no plan, so leave it out when you give a list.

   Kept accounts need four more files. The two deletion files are the ones [the access bridge reads](../../scripts/access-bridge.md), at most five minutes old. Without them a kept account is held as `deletion_requests_not_read`.

   ```sh
   pnpm returned:lift --proof "$PRIVATE/proof.json" \
     --pending "$PRIVATE/pending.json" --open "$PRIVATE/open-erasure.json" \
     --approved "$PRIVATE/approved.json" --approvals "$PRIVATE/approvals.json" \
     --plan "$PRIVATE/lift-plan.json" --held "$PRIVATE/held.json"
   ```

   `approved.json` lists the accounts a person has read. `caseRef` is an opaque case reference, never a name or an address. Use `null` only when the rule dates the move by itself:

   ```json
   {
     "format": "egghead-returned-payer-approved/v1",
     "accounts": [
       { "userId": "account id on the new site", "caseRef": "case-123" },
       { "userId": "another account id", "caseRef": null }
     ]
   }
   ```

   **When you give a list, only the accounts on it can be lifted.** Everyone else is held, whether they pay or not. The reason is `not_approved`, unless an earlier check already holds them with its own.

   **Use the account's id on the new site, not its Rails id.** The tool refuses a Rails id. The person who reads the cases gives Rails ids to Lockjaw, who looks each one up with a read-only login and writes the list:

   ```sql
   SELECT id, legacyRailsUserId FROM egghead_User WHERE legacyRailsUserId IN ('the Rails ids');
   ```

   `approvals.json` says what became of every id on the list: `planned`, `already_lifted`, or `unused` with a reason. Read it before you approve the plan.

   The lift works only when the account on the new site already has the address. Otherwise it is held as `current_cb_source_binding_unproven`.

   The report separates current Rails payer counts, and counts each kind and `moveProof`. The private held list contains source IDs and bounded reasons, not addresses. No users, grants or consent are created. Plans include at most 100 reviewed operations, paying subjects first; overflow is held with a reason and can be reviewed in a later plan. Historical counts are never hard-coded acceptance criteria.

4. Switchboard reads the private plan and held set. Approval names its exact hash and target, and the two people who own [the check and the comparison](#once-a-lift-is-active-every-later-deletion). `--command apply` without `--apply` is a reader-only report of the frozen plan, not fresh source validation.

5. With the separately approved writer capability, apply that exact plan:

   ```sh
   pnpm returned:lift --command apply --apply \
     --plan "$PRIVATE/lift-plan.json" --hash "$APPROVED_PLAN_SHA" \
     --proof-reader "$APPROVED_READER_WRAPPER" --receipt "$PRIVATE/lift-receipt.json"
   ```

   If the plan read the deletion files, add `--pending-reader "$CUSTODY_PENDING_READER" --open "$PRIVATE/open-erasure.json"`, both captured after the plan. Apply refuses older ones, and refuses the whole plan if anyone in it has asked to be deleted since. If the plan didn't read the deletion files, apply refuses these flags. Make a new plan with `--pending` and `--open` instead.

   An empty flag value is refused too. It usually means that a shell variable isn't set.

   The reader wrapper receives a fresh random challenge. It must collect new source proof, not replay the plan's file. The target writer URL is removed from its environment. Capture precedes target locks; proof freshness is checked again after locking. Source facts, target identity and row state must still match. The transaction writes only lift/provenance metadata plus audit, reads back exactly and preserves earlier verified self-sign-in time/source. `railsReturnedAt` records the proved Rails account creation time, or the deletion's upper bound for a kept account, never proof capture time. The audit row names the kind, and for a kept account its `moveProof`. A repeated committed plan is an audited no-op; changed/re-armed rows refuse replay.

   Then run [the comparison](#once-a-lift-is-active-every-later-deletion) before an import or anything else uses the lift.

   Receipt output is reserved before writes. A commit acknowledgment or receipt I/O failure can leave an uncertain outcome. Do not assume rollback: independently read the approved subject state and audit before retrying. Refused runs can leave an empty reserved receipt file; use a new receipt path rather than overwriting it.

## Historical replay is not a new erasure

Bootstrap and top-up add missing HMACs only. They never clear a lift, replace provenance or reset a sign-in allowance. The load receipt reports `liftedInReplay` as a count. A nonzero count is expected for returners and is not permission to re-arm them.

**A top-up and a lift plan:**

- **Between plan and apply,** the plan is still good if it is still fresh. Everyone in it is on the list already, apply reads only their rows, and a top-up never changes a row that is there.
- **Between the candidates file and the plan,** new rows make the plan refuse, because the proof doesn't cover them. Export the candidates and collect the proof again.

A new erasure produces the **same HMAC**. A full ledger capture and its capture time cannot distinguish it from an old request. There is no runtime Rails open-ask feed, so an ask nobody has confirmed stays invisible here. That is why the [check before a deletion and the daily comparison](#once-a-lift-is-active-every-later-deletion) are required.

## Before any new erasure: read-only lift check

Use the HMACs of the newly confirmed subject, not the full historical ledger:

```sh
pnpm --silent erasure:lift-check --hashes "$PRIVATE/subject-hashes.txt"
```

The command opens a read-only connection, reads suppression state only and reports counts. Exit 2 means at least one active lift; it names `pnpm erasure:rearm` as the next command, and what to read before it. Other errors also refuse. Do not erase until the active lift has been explicitly re-armed with this erasure's authority receipt, or there is a written approval to delete [only the old account](#only-the-old-account). **Not for [a first account here](#a-first-account-here):** never re-arm it on this result. Delete nothing, and ask whoever owns the lifts. Run it before every deletion by hand, and before the CB pass applies an erasure.

## Explicit approved re-arm

**Never for [a first account here](#a-first-account-here), unless the person means that account too.**

Only two authority adapters are accepted:

- Canonical completed Axiom authority v2, validated by the existing completed-episode parser. Each selected HMAC must have one matching completed episode. Re-arm uses its `completedAt`, never query capture time or the earlier deletion start. It finds the subject by the address on the start event. Rails no longer writes one there, so newer deletions need the custodian's receipt.
- A custodian-issued canonical `egghead-custody-erasure-receipt/v1`: `approvalRef`, `confirmed: true`, the authority's `confirmedAt` and exact `hmacs` array. An optional target fingerprint must match if supplied; the reviewed re-arm plan always binds the target. This is a receipt of a confirmed erasure, not a claim that data deletion already finished. The custodian must issue it from the real authority event. Do not mint one from a ledger capture or the current clock. For a match in the comparison, the authority event is the custodian's own recorded confirmation that this erasure was requested and still stands. `confirmedAt` is the time of that confirmation, which must be after `liftedAt`. Issue it only for the account that matched, never for the earlier deletion the person came back from. The parser is not a cryptographic signature verifier or a live approval lookup; original artifact hash, scope and issuer approval are part of operator custody.

**No receipt yet for a match?** Whoever owns the lifts holds the case, and asks the custodian for it every day until it's there. Until then the address stays lifted, and the daily comparison goes on showing the match.

With the reader capability, pin the authority bytes and generate the private scope plan:

```sh
pnpm erasure:rearm --hashes "$PRIVATE/subject-hashes.txt" \
  --authority "$PRIVATE/erase-authority.json" --authority-hash "$AUTHORITY_SHA" \
  --plan "$PRIVATE/rearm-plan.json"
```

The event must be strictly after every active lift in that scope. Equality, older events, ambiguous/missing subjects, future events, wrong targets and source-byte drift refuse. After reviewing the scope and exact plan hash, an approved writer can run:

```sh
pnpm erasure:rearm --apply --plan "$PRIVATE/rearm-plan.json" --hash "$APPROVED_REARM_SHA" \
  --authority "$PRIVATE/erase-authority.json" --authority-hash "$AUTHORITY_SHA" \
  --receipt "$PRIVATE/rearm-receipt.json"
```

Re-arm locks the scope, validates the current lift, clears lift/returned/self-sign-in state, preserves original source/load metadata, and records the authority kind, source/plan hashes and before/after states atomically. A repeated or older already-applied event is a no-op when no newer lift exists. An old event cannot end a newer lift. Run the read-only lift check again before continuing the actual erase.

`reErasedAt` prevents a later new lift plan from reusing return proof older than that confirmed erasure. Merely clearing `liftedAt` would not provide this protection. Future CB-native erasure must use the same reviewed re-arm transaction, not a no-op suppression upsert.

This repo supplies the read-only check and the explicit re-arm. It doesn't run either before a deletion made elsewhere, and it doesn't run the daily comparison. If one is missed, the lift stays active. Neither a top-up nor a successful old lift certifies that no later ask exists.
