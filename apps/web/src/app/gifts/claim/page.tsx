import Link from "next/link";
import { RecoveryPage, recoveryMetadata, SupportEmail } from "../../recovery";

const title = "Redeem a gift membership";
export const metadata = recoveryMetadata(title);

export default function GiftClaimPage() {
  return (
    <RecoveryPage title={title}>
      <p>
        <Link href="/login">Sign in</Link> to the account you want to use for your gift. You can
        check your current access in <Link href="/profile">your profile</Link>.
      </p>
      <p>
        To redeem your gift, forward the original gift email or send the gift link to{" "}
        <SupportEmail />. We’ll verify the gift and help you apply it to your account.
      </p>
    </RecoveryPage>
  );
}
