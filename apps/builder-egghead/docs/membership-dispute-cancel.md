# Ending a plan after a dispute

When a bank takes a payment back, web asks builder to end the customer's egghead
plans, one signed `dispute-cancel` request for each plan. Builder doesn't take
web's word for it. It reads the dispute, its charge and invoice, the customer and
the plan from Stripe, and decides whose plan it is by the same rule as web:
`belongsToEgghead` in `@egghead/core/egghead-tenant`.

The code is `src/server/membership/dispute-cancel.ts`. It answers:

| Answer | Meaning |
| --- | --- |
| `cancelled` | The plan ended now, with no credit and no final invoice. |
| `already-canceled` | It was over before. Asking again is safe. |
| `missing` | Stripe has no such plan. |
| `money-returned` | The dispute was won, or all its money came back. The plan runs on. |
| 503 | A check failed, or Stripe did. Nothing says the plan ended. The log line `[dispute] No plan ended` has the reason. |

Pausing sales (`EGGHEAD_MEMBERSHIP_SALES`) doesn't stop it. It needs
`EGGHEAD_MEMBERSHIP_ADAPTER`, like every membership request.

## What the Stripe key needs

A limited key must allow all of these, or no plan ends after a dispute:

| Stripe resource | Access | For |
| --- | --- | --- |
| Disputes | read | the dispute, and the money it moved |
| Charges | read | the disputed charge, read with the dispute |
| Invoices | read | which plan the charge paid for, read with the charge |
| Subscriptions | write | reading the plans, and ending one |
| Customers | read | a tag that names another site |
| Products | read | the same |

This is the list for this request only. Checkout and the billing pages need more.
Before a key is swapped, run this request with the new one in Stripe's test mode,
for a real test dispute (card `4000000000000259`). If a right is missing, Stripe
answers 403 and the log line says `more_permissions_required`.
