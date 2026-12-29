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
| `money-returned` | The dispute was won, or all its money came back. The plan runs on. |
| 503 | A check failed, or Stripe did. Nothing says the plan ended. The log line `[dispute] No plan ended` has the reason. |

Builder refuses, and a person decides, when

- Stripe doesn't have the plan. A wrong id must not pass for a plan that ended.
- The plan was bought after the bank last took the money, or in the same second
  (`newer-plan`). A late retry must not end what the member bought later.

If the bank gives back only part of the money, the plan ends all the same.

**Settling a dispute with a member by hand:** if the member keeps the plan, first
look whether web's request is still open, and make sure nobody starts it again.
Builder can't see what was agreed, so a late retry would end the plan.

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

Before a key is swapped, try the new live key itself. A key for test mode says
nothing about its rights. Send Stripe these requests with made-up ids, so they
can't read or end anything real:

- `DELETE /v1/subscriptions/sub_madeUpKeyCheck`
- `GET /v1/disputes/dp_madeUpKeyCheck`
- `GET /v1/charges/ch_madeUpKeyCheck`
- `GET /v1/invoices/in_madeUpKeyCheck`
- `GET /v1/customers/cus_madeUpKeyCheck`
- `GET /v1/products/prod_madeUpKeyCheck`

Each one has to answer 404 with `resource_missing`: the key has the right, and
Stripe found nothing. A 403 with `more_permissions_required` means the right is
missing, also for the `DELETE`. On live, that's also the `code` in the log line
above.

Then read one real product of ours, `GET /v1/products/<id>` with an id from
`packages/core/src/egghead-catalogue.ts`. It has to answer 200. A key from another
Stripe account would answer 404 here, and pass everything above.
