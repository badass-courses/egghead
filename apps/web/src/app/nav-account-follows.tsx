"use client";

import { useEffect } from "react";
import { useFormStatus } from "react-dom";

import { NAV_ACCOUNT_CHANGED, NAV_SIGNED_OUT } from "../coursebuilder/nav-account";

/**
 * Goes inside a form whose server action signs somebody out, or changes their name or
 * access. With JavaScript, such an action ends in the same document, and the nav
 * wouldn't look at the account again for up to a minute. So this tells it to, as soon
 * as the action is over: the form is idle again, or its page is gone. It draws nothing,
 * and without JavaScript the form loads a new page anyway.
 */
export function NavAccountFollows({ signsOut = false }: { signsOut?: boolean }) {
  const { pending } = useFormStatus();

  useEffect(() => {
    if (!pending) return undefined;
    return () => {
      window.dispatchEvent(new Event(signsOut ? NAV_SIGNED_OUT : NAV_ACCOUNT_CHANGED));
    };
  }, [pending, signsOut]);

  return null;
}
