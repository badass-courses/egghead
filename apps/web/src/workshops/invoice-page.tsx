import { Container } from "@egghead/ui/container";
import { EggoMark } from "@egghead/ui/eggo-mark";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { PendingDetails } from "../app/loading-states";
import { RecoveryPage, SupportEmail } from "../app/recovery";
import { getEnv } from "../env";
import { EGGHEAD_ORIGIN } from "../routing/rails-host";
import { loadWorkshopInvoice, type WorkshopInvoice } from "./invoice";
import { InvoiceNotes, PrintInvoice, TryAgain } from "./invoice-controls";

// The same for every answer, so it doesn't need the invoice. strict-origin like a shared
// profile (next.config.ts sends both as headers too).
export const metadata: Metadata = {
  title: "Your invoice | egghead",
  robots: { index: false, follow: false },
  referrer: "strict-origin",
};

type Params = Promise<{ chargeId: string }>;

/** One page for the three addresses in our workshop mails. */
export default function WorkshopInvoicePage({ params }: { params: Params }) {
  return (
    <Suspense
      fallback={
        <Container as="main">
          <PendingDetails label="Loading your invoice…" />
        </Container>
      }
    >
      <WorkshopInvoiceContent params={params} />
    </Suspense>
  );
}

async function WorkshopInvoiceContent({ params }: { params: Params }) {
  const invoice = await loadWorkshopInvoice((await params).chargeId);
  if (!invoice) notFound();
  return invoice === "unread" ? <InvoiceUnread /> : <Invoice invoice={invoice} />;
}

function InvoiceUnread() {
  return (
    <RecoveryPage title="We couldn't load your invoice.">
      <p>
        That's a problem on our side, not with your link. Please try again in a minute. If it keeps
        happening, email <SupportEmail /> and we'll help.
      </p>
      <TryAgain />
    </RecoveryPage>
  );
}

// How Stripe counts (docs.stripe.com/currencies). Intl can't say: for ISK, UGX and HUF it
// shows no decimals, but Stripe sends hundredths.
const WHOLE_UNITS = "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF".split(" ");
const THOUSANDTHS = "BHD JOD KWD OMR TND".split(" ");

function stripeDigits(code: string) {
  if (WHOLE_UNITS.includes(code)) return 0;
  return THOUSANDTHS.includes(code) ? 3 : 2;
}

function money(amount: number, currency: string) {
  const code = currency.toUpperCase();
  const digits = stripeDigits(code);
  const text = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: code,
    maximumFractionDigits: digits,
  }).format(amount / 10 ** digits);
  // A currency without a sign of its own has its code there already.
  return text.startsWith(code) ? text : `${code} ${text}`;
}

const actionClass =
  "press inline-flex items-center justify-center rounded-lg border border-border-strong bg-surface-grad px-4 py-2 text-sm font-extrabold shadow-btn-ghost";

function Invoice({ invoice }: { invoice: WorkshopInvoice }) {
  const { id, productName } = invoice;
  const total = money(invoice.amount, invoice.currency);
  const created = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" }).format(
    invoice.created * 1000,
  );
  const site = getEnv("NEXT_PUBLIC_APP_URL") || EGGHEAD_ORIGIN;
  const address = new URL(`/workshop/invoice/${id}`, site).href;
  const subject = encodeURIComponent(`Invoice for ${productName}`);
  const body = encodeURIComponent(`Invoice for ${productName} purchase: ${address}`);

  return (
    <Container as="main">
      <div className="grid gap-4 print:hidden">
        <h1 className="text-2xl font-black tracking-tight text-balance">
          Your Invoice for {productName}
        </h1>
        <div className="flex flex-wrap gap-3">
          <PrintInvoice />
          <a className={actionClass} href={`mailto:?subject=${subject}&body=${body}`}>
            Send via email
          </a>
          {invoice.receiptUrl ? (
            <a
              className={actionClass}
              href={invoice.receiptUrl}
              rel="noopener noreferrer"
              target="_blank"
            >
              View Stripe Receipt
            </a>
          ) : null}
        </div>
      </div>
      {/* Paper: white with dark ink in both themes, on screen and in print. */}
      <article
        className="grid grid-cols-[minmax(0,1fr)] gap-10 rounded-xl border bg-white p-5 text-[#1e2a38] sm:p-10 print:rounded-none print:border-0 print:p-0"
        data-print-sheet
      >
        <div className="flex flex-wrap items-start justify-between gap-8">
          <EggoMark size={72} />
          <section className="max-w-xs min-w-0">
            <h2 className="text-sm font-bold">From</h2>
            <p className="font-extrabold break-words">{productName}</p>
            <address className="not-italic">
              egghead.io
              <br />
              12333 Sowden Rd
              <br />
              Ste. B, PMB #97429
              <br />
              Houston, TX 77080-2059
              <br />
              972-992-5951
            </address>
          </section>
        </div>
        <div className="grid gap-8 sm:grid-cols-2 print:grid-cols-2">
          <section className="min-w-0">
            <h2 className="mb-2 text-2xl font-black">Invoice</h2>
            <p className="break-words">
              Invoice ID: <strong>{id}</strong>
              <br />
              Created: <strong>{created}</strong>
              <br />
              Status: <strong>{invoice.status}</strong>
            </p>
          </section>
          <section className="min-w-0">
            <h2 className="text-sm font-bold">Invoice For</h2>
            <p className="break-words">
              {invoice.customerName}
              <br />
              {invoice.customerEmail}
            </p>
            <InvoiceNotes />
          </section>
        </div>
        <section>
          <h2 className="sr-only">Purchase details</h2>
          <table className="w-full text-left text-sm sm:text-base print:text-base">
            <thead>
              <tr className="border-b border-[#1e2a38] align-bottom">
                <th className="py-2 pr-3" scope="col">
                  Description
                </th>
                <th className="hidden py-2 pr-4 sm:table-cell print:table-cell" scope="col">
                  Unit Price
                </th>
                <th className="py-2 pr-3" scope="col">
                  Quantity
                </th>
                <th className="py-2 text-right" scope="col">
                  Amount
                </th>
              </tr>
            </thead>
            <tbody>
              <tr className="align-top">
                <td className="py-3 pr-3 wrap-anywhere">{productName}</td>
                <td className="hidden py-3 pr-4 whitespace-nowrap sm:table-cell print:table-cell">
                  {total}
                </td>
                <td className="py-3 pr-3">1</td>
                <td className="py-3 text-right whitespace-nowrap">{total}</td>
              </tr>
            </tbody>
          </table>
          <p className="mt-6 text-right">
            Total <strong className="ml-3 text-lg">{total}</strong>
          </p>
        </section>
      </article>
    </Container>
  );
}
