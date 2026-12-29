# Close a refunded order

A paid order that we held keeps its buyer's address locked, so nobody pays
twice. After a full refund, this closes that one order. Lockjaw runs it.

It is the last step of
[Cancel and refund an extra subscription](../../apps/web/src/subscriptions/CHECKOUT.md#cancel-and-refund-an-extra-subscription).
Until it reports `closed`, the refund isn't finished and the buyer is still told
we have their payment.

It never cancels or refunds anything, and never writes to Stripe. It works on one
order at a time.

| Our record                               | What closing does                                                                                     |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `parked`, `opening`, `session_open`      | Deletes the record and its unused link, and adds an audit row, all or nothing                         |
| `paid_pending`, `pay_parked`, `pay_open` | Marks it `pay_expired`, adds an audit row, and clears a signed-in buyer's reservation, all or nothing |

**A delivery that arrives afterwards** gives no access, and doesn't lock the address
again, even if the buyer has started a new order. It can raise
`paid-checkout-without-access`, and for a team also `team-hold-unrecorded` with
`"reason":"unmatched"`. The `reference` or `sessionSuffix` on the line is the first
12 characters of the SHA-256 of the session id. If it matches one of this order's
sessions, ignore the line. If it doesn't, it is about another payment: follow it up.

## Before the first real use

Nobody applies this to a real order until both of these are ticked. Lockjaw checks
them in Stripe's test mode, with made-up customers. If either answer is no, tell
Piston: the tool could miss a payment.

- [ ] `subscriptions.search` by a metadata value returns `canceled` and
      `incomplete_expired` subscriptions too.
- [ ] Listing Checkout Sessions by `customer_details.email`, in lower case, finds one
      paid by someone who typed capitals in their address.

## Before you start

- Every subscription is canceled and every payment refunded in full, as in the
  steps above.
- No delivery of `checkout.session.completed` for any of the order's sessions is
  still retrying in Stripe. The script can't see this, so you have to look.
- **Two people.** One prepares it and does the refund. Someone else, Piston or
  Yolk, approves the exact plan, in writing, in the support case.
- A short-lived database login that can read and write, never the app's own.
- A Stripe key for the same mode as the database. It only needs to read:
  customers, Checkout Sessions, subscriptions, invoices, charges, refunds and
  disputes.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL`, `STRIPE_SECRET_TOKEN`,
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` and `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`.
  `EGGHEAD_DB_READ_ONLY` must not be set when you apply. Add
  `EGGHEAD_LEGACY_IDENTITY_SEALED_RUN` with web's value once web has it. Without it,
  `address` is `index_unavailable` for everyone.
- A new private folder for each attempt, outside the repository, with mode 0700.
  Every file in it has mode 0600. `$CUSTODY` is Lockjaw's own private folder:

  ```sh
  umask 077
  PRIVATE="$(mktemp -d "$CUSTODY/close-refunded-order-XXXXXX")"
  ```

## Close it

1. Write `request.json` in the private folder. `preparedBy` is a short staff
   code, not a name:

   ```json
   {
     "version": 1,
     "email": "buyer@example.com",
     "supportReference": "case-123",
     "preparedBy": "staff-code"
   }
   ```

2. Dry run. It reads our record and everything Stripe has for this buyer, and
   writes only `plan.json`.

   ```sh
   pnpm signup:close-refunded --request "$PRIVATE/request.json" \
     --plan "$PRIVATE/plan.json" --database <name> --branch <branch>
   ```

3. Read the result.
   - `refusals` must be empty. If it isn't, there is no plan, and the order stays
     held. See the table below.
   - `owed` lists every payment that has to be refunded: `amount` is what was paid,
     and `returned` is what has gone back. It holds every invoice paid since our
     record was made, whatever it was for, including a renewal of an older plan.
   - `refunds` lists each refund's id and amount. They must be the ones you made.
   - `setAside` lists the invoices paid before our record was made, with their
     amount, date and reason. It takes these to be something else, such as a past
     membership, and **doesn't check whether they were refunded or disputed.** Look
     at each one in Stripe. If one was for this order or an earlier attempt at it,
     or you can't tell, stop and tell Piston.

4. **The second person approves.** They read `refunds` and `setAside` too, not only
   the hash. Then they post the `planSha256` and their own staff code in the support
   case themselves. They must not be the person in `preparedBy`. Don't apply before
   that post is there: the command can't tell who typed `--approved-by`.

5. Apply that exact plan within 24 hours:

   ```sh
   EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED=true pnpm signup:close-refunded \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database <name> --branch <branch> --apply --expect-plan <sha256> \
     --approved-by <their staff code> --deliveries-settled
   ```

   It reads our record and all of Stripe again first, and refuses if anything is
   different from the approved plan, or if those reads are over a minute old when it
   saves. `--deliveries-settled` says you checked the deliveries yourself.

6. **Copy the dry run's output and the apply's output into the support case.**
   `"state":"closed"` with the refund ids, `stripeReadAt` and `closedAt` is the
   proof. Neither names the buyer. The audit row also keeps the approver, the case
   and the time.

7. Read this output's `buyAgain` before you write to the buyer, as below. Then
   delete the private folder: it holds their address.

8. **Yolk reads the printed refund ids again after 10 days.** A refund that Stripe
   calls `succeeded` can still fail later, and the buyer can still dispute the
   payment. Nothing here watches for either. If a refund failed, the buyer is still
   owed that money: tell Piston.

If it stops without an answer, or with `UNEXPECTED_FAILURE`, run the same command
again. It closes the order, says `"alreadyClosed":true`, or refuses: then see the table
below. `alreadyClosed` lists the refunds as `refundsAsApproved`: they are the ones in
the approved plan, and it didn't ask Stripe about them again. It has no
`stripeReadAt`, so the proof is `alreadyClosed`, `closedAt` and `refundsAsApproved`,
together with the dry run's output.

## Can they buy again?

**Never send a link from a dry run.** The order is still held then, so its `buyAgain`
leaves out one check: whether they have already paid. Use only the `buyAgain` printed
with `"state":"closed"`.

**A closed order doesn't always mean yes either.** `buyAgain` runs the same checks
checkout does:

- **`individual` and `team`** say which kind they can buy. Once it's closed, send them
  the link to buy only for a kind that says `true`.
- **`individual` is `true` for a member whose own plan here is over,** this order's
  included, unless they owe something or ever disputed a payment. Their Stripe customer
  must also be one checkout takes: their own, in live mode, with their account's address.
- **`team` is `false` for anyone with an ended egghead plan,** and this order's own
  canceled plan counts. They need Support to set up a team. It is also `false` when
  checkout wouldn't take their Stripe customer, as above.
- **`address` is `ours`** when this site can sign them up. Anything else means it
  can't, whatever we closed here:

| `address`                                            | What it means                                                                                                                                                                                                                 |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `live_rails_subscription`, `rails_id_already_linked` | The old site still owns this buyer. Support has to sort out the old account first                                                                                                                                             |
| `payment_held`                                       | They've paid for another order since this one closed. Don't send them a link to buy                                                                                                                                           |
| `former_address`                                     | A member was moved off this address. They need to use another one, or Support [releases it](./member-email-change.md#when-someone-else-needs-the-old-address)                                                                 |
| `suppressed`                                         | An erasure applies. Stop                                                                                                                                                                                                      |
| `ambiguous_index`, `index_unavailable`, `flag_off`   | We can't tell, or sign-up is off. Ask Piston                                                                                                                                                                                  |
| `unread`                                             | The read failed. The order is still closed. Run the same command again to ask again. Once the index is sealed, it stays `unread` for someone who paid on the old site when it was loaded: this tool can't ask about old plans |

Don't tell the buyer that an address belongs, or belonged, to anyone.

## Refusals

A refusal closes nothing. After `UNEXPECTED_FAILURE`, the outcome is unknown.

| Code                                              | What to do                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUBSCRIPTION_NOT_ENDED`                          | A subscription of this buyer isn't canceled. If it's one they keep, don't close this: tell Piston. An `incomplete` one ends by itself about 23 hours after it was created                                                                                                                                |
| `INVOICE_NOT_SETTLED`                             | An invoice is `open`, `draft` or `uncollectible`, so it could still be paid. Void it. For a `draft` one, page Piston and Yolk                                                                                                                                                                            |
| `REFUND_INCOMPLETE`                               | A payment under `owed` isn't fully refunded. Find that invoice in Stripe, and check that it's this order's before you refund what is missing. If it isn't, or you can't tell, tell Piston and refund nothing                                                                                             |
| `REFUND_PENDING`                                  | A refund hasn't arrived yet and can still fail. Try again later                                                                                                                                                                                                                                          |
| `NOTHING_REFUNDED`                                | None of this order's sessions leads to a payment, so there's no refund to close on. Another purchase's refund doesn't count. Check the address, and look for the payment under another customer. If you find it there, or can't find it, tell Piston                                                     |
| `PAYMENT_DISPUTED`                                | The buyer's bank is involved in a payment under `owed`. Page Yolk                                                                                                                                                                                                                                        |
| `PAYMENT_UNCLEAR`, `SESSION_UNCLEAR`              | A payment wasn't one card charge, one of this buyer's paid sessions has no invoice, or a session isn't clearly paid. Tell Piston. If nobody ever paid, or the order was free, this can't close it                                                                                                        |
| `SESSION_OPEN`                                    | One of this buyer's sessions can still be paid, for this order or another checkout. Wait until it expires, then do a new dry run                                                                                                                                                                         |
| `SESSION_TOO_RECENT`                              | Another session could still appear. Wait until five minutes after the time this order's session was due to expire (`expires_at` in Stripe), even if it's `complete`. It won't change to `expired`. If our record has no such time, tell Piston                                                           |
| `SESSION_NOT_THIS_ORDERS`                         | Our record names a session that isn't stamped for this order. Tell Piston                                                                                                                                                                                                                                |
| `STRIPE_READ_INCOMPLETE`                          | One of Stripe's lists didn't finish. Try again. If it repeats, tell Piston                                                                                                                                                                                                                               |
| `RECORD_NOT_FOUND`                                | There's no order for this address, so nothing is locked. Check the address. If you were applying a plan, run the same command once more. If it says `alreadyClosed`, it's done. If not, the daily job, an erasure or someone else removed the record, and nothing shows that this closed it: tell Piston |
| `NOT_A_HELD_ORDER`                                | `state` says why. `started` or `pay_expired`: nothing is locked, so there is nothing to close. `fulfilled` or `pay_fulfilled`: the order gave access, and this isn't the way to end it. Any other: tell Piston                                                                                           |
| `STILL_HELD`                                      | The audit table says this order was closed, but our record still holds it. This run closed nothing. Tell Piston                                                                                                                                                                                          |
| `RESERVATION_CHANGED`                             | The buyer's organization has no reservation for this order, or holds a different one. Tell Piston                                                                                                                                                                                                        |
| `PLAN_MISMATCH`                                   | Something changed, or another run got there first. If you were applying a plan, run the same command once more. If it says `alreadyClosed`, it's done. If not, do a new dry run in a new folder, with a new approval                                                                                     |
| `PLAN_EXPIRED`                                    | The dry run is over 24 hours old. Do a new one in a new folder, with a new approval                                                                                                                                                                                                                      |
| `SECOND_PERSON_REQUIRED`                          | The same person prepared and approved it. Get approval from someone else                                                                                                                                                                                                                                 |
| `DELIVERIES_UNCONFIRMED`                          | Check the deliveries in Stripe, then add `--deliveries-settled`                                                                                                                                                                                                                                          |
| `TRY_AGAIN`                                       | Another run or a checkout had the same rows, or Stripe's answers were over a minute old. Run the same command again                                                                                                                                                                                      |
| `APPROVAL_REQUIRED`                               | `EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED` isn't `true`, or `EGGHEAD_DB_READ_ONLY` is set. Nothing was started                                                                                                                                                                                              |
| `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID` | The command, its files or its credentials are wrong. Nothing was started                                                                                                                                                                                                                                 |
| `NOT_CONNECTED`                                   | It couldn't log in to the database, or the settings for it are wrong. Nothing was started. Check them and run it again                                                                                                                                                                                   |
| `UNEXPECTED_FAILURE`                              | The outcome is unknown. Run the same command again. If it repeats, tell Piston                                                                                                                                                                                                                           |

Never edit or delete a record by hand to get past one of these, and never set it
back to `started`: the next click can find the old payment again.
