import Link from "next/link";
import { RecoveryPage, recoveryMetadata, SupportEmail } from "../recovery";

const title = "Transfer team ownership";
export const metadata = recoveryMetadata(title);

export default function OwnershipTransferPage() {
  return (
    <RecoveryPage title={title}>
      <p>
        Opening this link doesn’t change who owns the team. If you’re the current owner,{" "}
        <Link href="/login?callbackUrl=%2Fteam">sign in</Link> to review{" "}
        <Link href="/team">your team</Link>.
      </p>
      <p>
        To transfer ownership, ask the current owner to email <SupportEmail /> from their egghead
        account address. We’ll verify ownership before making any changes.
      </p>
    </RecoveryPage>
  );
}
