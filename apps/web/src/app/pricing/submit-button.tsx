"use client";

import { useFormStatus } from "react-dom";
import { Button, type ButtonProps } from "@egghead/ui/button";

/** Submits its form once: no second click while the first is running. Without
 * JavaScript it is an ordinary submit button. */
export function SubmitButton({ disabled, ...props }: Omit<ButtonProps, "type">) {
  const { pending } = useFormStatus();
  return <Button {...props} disabled={disabled || pending} type="submit" />;
}

export function ContinueToPaymentButton() {
  const { pending } = useFormStatus();
  return (
    <button
      className="w-full rounded-md bg-foreground px-4 py-3 font-bold text-background disabled:cursor-not-allowed disabled:opacity-50"
      disabled={pending}
      type="submit"
    >
      Continue to payment
    </button>
  );
}
