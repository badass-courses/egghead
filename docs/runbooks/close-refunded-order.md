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
| `parked`, `opening`, `session_open`      | Deletes the record and its unused link                                                                |
| `paid_pending`, `pay_parked`, `pay_open` | Marks it `pay_expired`, adds an audit row, and clears a signed-in buyer's reservation, all or nothing |

A delivery that arrives afterwards gives no access. It is held again and raises
`paid-checkout-without-access`. Check that the line names this order's session,
then ignore it.

## Before you start

- Every subscription is canceled and every payment refunded in full, as in the
  steps above.
- No delivery of `checkout.session.completed` for any of the order's sessions is
  still retrying in Stripe. The script can't see this, so you have to look.
- **Two people.** One prepares it and does the refund. Someone else, Piston or
  Yolk, approves the exact plan.
- A short-lived database login that can read and write, never the app's own.
- A Stripe key for the same mode as the database. It only needs to read:
  customers, Checkout Sessions, subscriptions, invoices, charges, refunds and
  disputes.
- These environment variables, from approved credential injection and never from
  shell history: `EGGHEAD_RUNTIME`, `DATABASE_URL`, `STRIPE_SECRET_TOKEN`,
  `EGGHEAD_ERASURE_SUPPRESSION_HMAC_KEY` and `EGGHEAD_LEGACY_IDENTITY_HMAC_KEY`.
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
   - `refunds` lists each refund's id and amount. They must be the ones you made.
   - `paidInvoicesElsewhere` counts paid invoices it took to be for something
     else, such as an older membership. If it isn't zero, look at each one in
     `plan.json` under `elsewhere`. **If one was for this order, stop.**

4. **The second person approves** the `planSha256`, with the refunds in front of
   them. They must not be the person in `preparedBy`.

5. Apply that exact plan within 24 hours:

   ```sh
   EGGHEAD_CLOSE_REFUNDED_ORDER_APPROVED=true pnpm signup:close-refunded \
     --request "$PRIVATE/request.json" --plan "$PRIVATE/plan.json" \
     --database <name> --branch <branch> --apply --expect-plan <sha256> \
     --approved-by <their staff code> --deliveries-settled
   ```

   It reads our record and all of Stripe again first, and refuses if anything is
   different from the approved plan. `--deliveries-settled` says you checked the
   deliveries yourself.

6. **Copy the output into the support case.** `"state":"closed"` with the refund
   ids, `stripeReadAt` and `closedAt` is the proof. It names nobody.

7. Read `buyAgain` before you write to the buyer, as below. Then delete the
   private folder: it holds their address.

If it stops without an answer, run the same command again. It either closes the
order or says `"alreadyClosed":true`.

## Can they buy again?

**A closed order doesn't always mean yes.** `buyAgain` runs the same checks
checkout does. The dry run leaves out one, whether they have paid for an order,
because this one is still held:

- **`individual` and `team`** say which kind they can buy. Send them the link to
  buy only for a kind that says `true`.
- **`team` is `false` for anyone with an ended egghead plan,** and this order's own
  canceled plan counts. They need Support to set up a team.
- **`address` is `ours`** when this site can sign them up. Anything else means it
  can't, whatever we closed here:

| `address`                                            | What it means                                                                       |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `live_rails_subscription`, `rails_id_already_linked` | The old site still owns this buyer. Support has to sort out the old account first   |
| `payment_held`                                       | They've paid for another order since this one closed. Don't send them a link to buy |
| `former_address`                                     | A member was moved off this address. They need to use another one                   |
| `suppressed`                                         | An erasure applies. Stop                                                            |
| `ambiguous_index`, `index_unavailable`, `flag_off`   | We can't tell, or sign-up is off. Ask Piston                                        |
| `unread`                                             | The read failed. The order is still closed. Run the same command again to ask again |

Don't tell the buyer that an address belongs, or belonged, to anyone.

## Refusals

The order stays held after every one of these.

| Code                                                                   | What to do                                                                                                                                                                                                     |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUBSCRIPTION_NOT_ENDED`                                               | A subscription of this buyer isn't canceled. If it's one they keep, don't close this: tell Piston. An `incomplete` one ends by itself about 23 hours after it was created                                      |
| `INVOICE_NOT_SETTLED`                                                  | An invoice is `open`, `draft` or `uncollectible`, so it could still be paid. Void it. For a `draft` one, page Piston and Yolk                                                                                  |
| `REFUND_INCOMPLETE`                                                    | A payment isn't fully refunded. Refund what is missing                                                                                                                                                         |
| `REFUND_PENDING`                                                       | A refund hasn't arrived yet and can still fail. Try again later                                                                                                                                                |
| `NOTHING_REFUNDED`                                                     | It found no payment for this order. Check the address, and look for the payment under another customer                                                                                                         |
| `PAYMENT_DISPUTED`                                                     | The buyer's bank is involved. Page Yolk                                                                                                                                                                        |
| `PAYMENT_UNCLEAR`, `SESSION_UNCLEAR`                                   | A payment wasn't one card charge, or a session isn't clearly paid. A person has to look. If nobody ever paid, there's no refund to close on: tell Piston                                                       |
| `SESSION_OPEN`, `SESSION_TOO_RECENT`                                   | A session can still be paid, or could still appear. Wait until five minutes after it expires. If our record has no expiry, a person has to look                                                                |
| `SESSION_NOT_THIS_ORDERS`                                              | Our record names a session that isn't stamped for this order. A person has to look                                                                                                                             |
| `STRIPE_READ_INCOMPLETE`                                               | One of Stripe's lists didn't finish. Try again. If it repeats, tell Piston                                                                                                                                     |
| `RECORD_NOT_FOUND`                                                     | There's no order for this address. Check the address. If it's right, the order was closed already or retention removed it, and nothing is locked                                                               |
| `NOT_A_HELD_ORDER`                                                     | `state` says why. `started` or `pay_expired`: nothing is locked, so there is nothing to close. `fulfilled` or `pay_fulfilled`: the order gave access, and this isn't the way to end it. Any other: tell Piston |
| `RESERVATION_CHANGED`                                                  | The buyer's organization holds a different checkout. A person has to look                                                                                                                                      |
| `PLAN_MISMATCH`, `PLAN_EXPIRED`                                        | Something changed, or the dry run is over 24 hours old. Do a new dry run in a new folder, with a new approval                                                                                                  |
| `SECOND_PERSON_REQUIRED`                                               | The same person prepared and approved it                                                                                                                                                                       |
| `DELIVERIES_UNCONFIRMED`                                               | Check the deliveries in Stripe, then add `--deliveries-settled`                                                                                                                                                |
| `TRY_AGAIN`                                                            | Another run or a checkout had the same rows. Run the same command again                                                                                                                                        |
| `APPROVAL_REQUIRED`, `WRONG_DATABASE`, `KEY_MISMATCH`, `INPUT_INVALID` | The command, its files or its credentials are wrong                                                                                                                                                            |
| `UNEXPECTED_FAILURE`                                                   | The outcome is unknown. Run the same command again. If it repeats, a person has to look                                                                                                                        |

Never edit or delete a record by hand to get past one of these, and never set it
back to `started`: the next click can find the old payment again.
