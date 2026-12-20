import Link from "next/link";
import { RecoveryPage, recoveryMetadata, SupportEmail } from "../../recovery";

const title = "Lifetime membership";
export const metadata = recoveryMetadata(title);

export default function LifetimeMembershipPage() {
  return (
    <RecoveryPage title={title}>
      <p>Lifetime memberships are no longer for sale.</p>
      <p>
        Already bought a lifetime membership? <Link href="/login">Sign in</Link> with the email you
        used at checkout and check your access in <Link href="/profile">your profile</Link>.
      </p>
      <p>
        If you can’t get in or your access is missing, email <SupportEmail /> for help.
      </p>
    </RecoveryPage>
  );
}
