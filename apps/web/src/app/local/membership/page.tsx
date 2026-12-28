import { MembershipPage } from "../../../local-membership/membership-page";

export const metadata = {
  title: "Membership setup | egghead",
  robots: { index: false, follow: false },
};

export default function LocalMembershipPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <MembershipPage {...props} configuration />;
}
