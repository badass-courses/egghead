"use client";

import { useEffect, useState } from "react";
import { Button } from "@egghead/ui/button";

export function PrintInvoice() {
  return (
    <Button onClick={() => window.print()} size="sm">
      Download PDF or Print
    </Button>
  );
}

export function TryAgain() {
  return (
    <Button className="justify-self-start" onClick={() => window.location.reload()}>
      Try again
    </Button>
  );
}

const NOTES = "invoice-metadata";

/** A company's name or tax number, for example. It stays in this browser. */
export function InvoiceNotes() {
  const [notes, setNotes] = useState("");

  useEffect(() => {
    try {
      setNotes(window.localStorage.getItem(NOTES) ?? "");
    } catch {
      // Without storage the notes last until the page is closed.
    }
  }, []);

  function change(value: string) {
    setNotes(value);
    try {
      window.localStorage.setItem(NOTES, value);
    } catch {
      // As above.
    }
  }

  return (
    <>
      <textarea
        aria-label="Invoice notes"
        className="mt-4 field-sizing-content min-h-24 w-full rounded-lg border border-[#8a7a55] bg-white p-3 text-base placeholder:text-[#5f5a4d] print:hidden"
        onChange={(event) => change(event.target.value)}
        placeholder="Enter additional info here (optional)"
        value={notes}
      />
      {/* On paper a box can cut its text off. This is all of it. */}
      <p className="mt-4 hidden break-words whitespace-pre-wrap print:block">{notes}</p>
    </>
  );
}
