# Someone wants our marketing mail again

Somebody asks for our newsletters and offers again. What we can do depends on why they stopped:

- **They unsubscribed.** Support can start the steps to turn the mail back on, one person at a time. Promise nothing until all readbacks agree.
- **Their address went on the block list when their account was deleted.** **No tool can turn that mail back on today.** Support takes the request and keeps it. Until there is a tool, the person gets no marketing mail.

This is only about marketing mail. Sign-in links, receipts and renewal notices have their own rules: see [who may get what after a lift](./returned-payer-lift.md#permission-boundaries).

## Which case is it?

**First, the operator checks the block list for `support_do_not_contact` and Support checks its own notes.** If either says so, stop and follow [Someone who asked never to be contacted](#someone-who-asked-never-to-be-contacted). That goes for every row of the table.

Then Support asks the operator, who looks up the address and every account, contact and profile linked to it, and changes nothing.

| The operator finds                                   | What it means                                 | What to do                                                                                                                                                                           |
| ---------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The address on the block list, even if it was lifted | The address is blocked for marketing mail.    | Follow the rest of this page.                                                                                                                                                        |
| No block, but an open refusal of our mail            | An ordinary unsubscribe.                      | Follow "Resuming mail through Support" in [the site's marketing README](../../apps/web/src/marketing/README.md#resuming-mail-through-support). The rest of this page isn't for them. |
| Neither                                              | Nothing on our own lists holds the mail back. | Support looks for the reason, also at the mail provider. Change nothing there. If it shows a stop, ask the owner of this list. The rest of this page isn't for them.                 |

**Never ask the person to open an "Unsubscribe" link to find out.** Opening one can unsubscribe them by itself, and the page doesn't say which case it is.

## What counts as a yes

This is for a blocked address. All of these have to be true:

- **They wrote it themselves.** Somebody else asking for them, such as a colleague or a team owner, doesn't count.
- **It came from the blocked address.** If they wrote from another one, ask them to send the request from the address that should get the mail. Don't say whether we know that address.
- **It asks for marketing mail:** newsletters, offers, news about courses. "I can't log in" or "I want to buy again" isn't that. If it's unclear, ask.
- **It's newer than their last deletion.** A yes from before it ended with the deletion.

These are never a yes:

- a lift, whether from an approved list or from signing in again. It gives the account back and nothing else
- a new account, a purchase, a running plan or a seat on a team
- a setting at the mail provider that says "subscribed". Other changes there can set it, too

## Someone who asked never to be contacted

**Refuse, whoever asks and whatever the request says.** Check the block list, where the `source` is `support_do_not_contact`, and Support's own notes. Either one is enough to refuse.

Do this before Support answers. If either says so, don't record a yes and don't promise anything. Send the case to the owner of this list, who decides what the person hears.

## What is done by hand, and by whom

1. **Support** checks the request against [what counts as a yes](#what-counts-as-a-yes).
2. **The operator** checks for `support_do_not_contact`, reading only, if that hasn't been done yet. Support then checks its own notes.
3. **Support** records the yes in its private notes: where the message is, the day it came, and the exact words that ask for the mail. Never put the address or its hash in this repository, an issue or a pull request.
4. **Support** answers that we've noted it, that we can't turn this mail on yet, and that it can take a while. Name no day, and never say it's done.
5. **Support** tells the owner of this list about the first request, and then about each new one. The number of requests decides when the tool gets built.

**If the person says no later, or deletes their account again, the yes is over.** Support marks it as ended on the same day and keeps the note.

## What nobody does by hand

For a blocked address, each of these looks like a shortcut and does harm:

- **Delete the row from the block list, or change it.** Every import and every other mail trusts it. The row stays for good, even when the person comes back.
- **Lift the address for this.** A lift doesn't turn on marketing mail, and it opens the account.
- **End the opt-outs in Rails that hold only a hash.** They're the record of the deletion.
- **Mark the person as subscribed at the mail provider, or lift a block there.** The block list still says no, and the next sync can take it back or carry a wrong yes further.
- **Make a new contact or a second account** so that the mail gets through.
- **Add the address to a list for a single send.**

## What the tool has to do

`pnpm marketing:resume` isn't this tool. It's for an ordinary unsubscribe. It never accepts a blocked address, even a lifted one; it normally stops with `BLOCKED`. Don't work around that.

Write the tool when the owner asks for it, and have it reviewed like the lift. A new column needs its own approval.

- Keep the yes apart from the lift: its own time and source on the row. `liftedAt` must never stand for it.
- Refuse `support_do_not_contact`, and a yes that is older than the last deletion.
- Take one named request at a time, show a plan first, and write to the audit table.
- End the yes when the person says no or deletes their account again.
- Read the yes only where marketing mail is sent. Sign-in, checkout, invitations and imports must not see it.
- Turn the mail on everywhere it's blocked, in one order: this site first, then Rails for as long as it runs, then the mail provider. Then read all of them back. Only after that does Support say it's done.
