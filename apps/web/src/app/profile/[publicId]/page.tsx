import { notFound } from "next/navigation";

/** Someone's profile opens only at /profile/share, through the link they share. */
export default function ProfileByIdPage(): never {
  notFound();
}
