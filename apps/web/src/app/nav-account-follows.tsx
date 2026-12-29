"use client";

import { useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";

import { navAccountChanged } from "../coursebuilder/nav-account";

/**
 * Goes inside a form whose server action signs somebody out, or changes their name or
 * access. With JavaScript, such an action ends in the same document, and the nav
 * wouldn't look at the account again for up to a minute. So this tells it to, once the
 * form is idle again or gone. It draws nothing, and without JavaScript the form loads a
 * new page anyway.
 */
export function NavAccountFollows({ signsOut = false }: { signsOut?: boolean }) {
  const { pending } = useFormStatus();
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current && !pending) navAccountChanged({ signsOut, over: true });
    sent.current = pending;
  }, [pending, signsOut]);

  useEffect(
    () => () => {
      if (sent.current) navAccountChanged({ signsOut, over: false });
      sent.current = false;
    },
    [signsOut],
  );

  return null;
}
