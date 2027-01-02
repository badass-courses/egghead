import { NotKept } from "../not-kept";
import { PendingDetails } from "../loading-states";
import Link from "next/link";
import { Suspense } from "react";

import { getCurrentUser } from "../../coursebuilder/current-user";
import { safeCallbackPath } from "../../server/auth-callback-path";
import { RecoveryPage, recoveryMetadata, SupportEmail } from "../recovery";

const title = "Billing & receipts";
export const metadata = recoveryMetadata(title);

async function MembershipReceipts() {
  const user = await getCurrentUser();
  if (!user?.id) {
    const callback = encodeURIComponent(safeCallbackPath("/invoices"));
    return (
      <p>
        <Link href={`/login?callbackUrl=${callback}`}>Sign in</Link> with the email you used to pay
        for your membership to find your invoices and receipts.
      </p>
    );
  }

  return (
    <p>
      Open <Link href="/profile">your profile</Link> and choose <strong>Manage Membership</strong>.
      If you manage billing for the membership, you can download invoices and receipts from Stripe.
    </p>
  );
}

export default function InvoicesPage() {
  return (
    <RecoveryPage title={title}>
      <NotKept />
      <Suspense fallback={<PendingDetails label="Checking your sign-in…" />}>
        <MembershipReceipts />
      </Suspense>
      <p>
        Has your membership ended, or do you need a receipt for a workshop or another one-time
        purchase? Email <SupportEmail /> with the purchase date if you know it. Please leave out
        card details.
      </p>
    </RecoveryPage>
  );
}
