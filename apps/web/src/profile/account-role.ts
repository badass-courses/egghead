export const EGGHEAD_BUILDER_URL = "https://builder.egghead.io";

type EggheadAccountRole = "admin" | "contributor" | "user";

export type StaffAccountPresentation = {
  actionLabel: string;
  description: string;
  heading: string;
  status: string;
};

export function staffAccountPresentation(
  role: EggheadAccountRole,
): StaffAccountPresentation | null {
  if (role === "user") return null;

  return {
    actionLabel: "Open publishing guide and support",
    description: "Contact support to publish on egghead or use the command line guide.",
    heading: "Publishing on egghead",
    status: role === "admin" ? "Administrator account" : "Instructor account",
  };
}
