// How Stripe counts (docs.stripe.com/currencies). Intl can't say: for ISK, UGX and HUF it
// shows no decimals, but Stripe sends hundredths.
const WHOLE_UNITS = "BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF".split(" ");
const THOUSANDTHS = "BHD JOD KWD OMR TND".split(" ");

function stripeDigits(code: string) {
  if (WHOLE_UNITS.includes(code)) return 0;
  return THOUSANDTHS.includes(code) ? 3 : 2;
}

/** An amount as Stripe sends it, for people. Throws when the currency isn't a code. */
export function formatStripeAmount(amount: number, currency: string) {
  const code = currency.toUpperCase();
  const digits = stripeDigits(code);
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: code,
    maximumFractionDigits: digits,
  }).format(amount / 10 ** digits);
}
