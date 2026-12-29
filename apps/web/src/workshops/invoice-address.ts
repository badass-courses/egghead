// Mail about a workshop links to its invoice at one of these three addresses.
const invoicePattern = /^\/(workshop\/(?:(?:claude-code|cursor)\/)?invoice)\/([^/]+)\/?$/i;

/** Could this be a payment at Stripe? Nothing else is ever looked up. */
export const isChargeId = (id: string) => /^(?:ch|py)_[A-Za-z0-9]+$/.test(id);

/** A workshop invoice's address the way its page has it, or null for every other path. */
export function workshopInvoicePath(pathname: string) {
  const [, invoice, id] = invoicePattern.exec(pathname) ?? [];
  if (!invoice || !id || !isChargeId(id)) return null;
  return `/${invoice.toLowerCase()}/${id}`;
}
