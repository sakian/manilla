/**
 * Reading Quire's invoice export (FR-39).
 *
 * Quire is the bookkeeping app the business invoices from. Its export was
 * agreed between the two apps rather than taken from a report: integer cents,
 * rates in parts per million, `YYYY-MM-DD` days, stable ids for invoices and
 * payments, and each payment's share of the invoice's tax worked out by Quire.
 * Quire computes the shares so the two apps can't disagree about them; this
 * only checks they add up.
 *
 * A file in a format or version this doesn't know is refused whole. An invoice
 * whose figures don't add up is refused on its own, by number, so one bad
 * invoice doesn't hold back the rest.
 */

export const FORMAT = 'quire-invoices';
export const VERSION = 1;

export type InvoiceStatus = 'outstanding' | 'overdue' | 'paid' | 'void';

export type InvoiceTax = { name: string; ratePpm: number; taxableCents: number; amountCents: number };
export type PaymentTax = { name: string; amountCents: number };

export type InvoicePayment = {
  id: string;
  day: string;
  amountCents: number;
  method: string;
  note: string;
  taxes: PaymentTax[];
};

export type Invoice = {
  id: string;
  number: string;
  clientId: string;
  clientName: string;
  issuedOn: string;
  dueOn: string | null;
  status: InvoiceStatus;
  currency: string;
  subtotalCents: number;
  totalCents: number;
  taxes: InvoiceTax[];
  payments: InvoicePayment[];
};

export type InvoiceExport = {
  exportedAt: string;
  businessName: string;
  invoices: Invoice[];
};

export type ReadResult =
  | { ok: true; export: InvoiceExport; refused: { number: string; reason: string }[] }
  | { ok: false; reason: string };

const STATES: readonly InvoiceStatus[] = ['outstanding', 'overdue', 'paid', 'void'];
const DAY = /^\d{4}-\d{2}-\d{2}$/;

class Bad extends Error {}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Bad(`${what} is not an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Bad(`${what} is missing`);
  return value;
}
function optionalText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}
function cents(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Bad(`${what} is not a whole number of cents`);
  return value;
}
function day(value: unknown, what: string): string {
  const read = text(value, what);
  if (!DAY.test(read)) throw new Bad(`${what} is not a YYYY-MM-DD day`);
  return read;
}
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Bad(`${what} is not a list`);
  return value;
}

function readTax(value: unknown): InvoiceTax {
  const tax = record(value, 'a tax');
  return {
    name: text(tax.name, 'a tax name'),
    ratePpm: cents(tax.ratePpm, 'a tax rate'),
    taxableCents: cents(tax.taxableCents, 'a taxable amount'),
    amountCents: cents(tax.amountCents, 'a tax amount'),
  };
}

function readPayment(value: unknown): InvoicePayment {
  const payment = record(value, 'a payment');
  return {
    id: text(payment.id, 'a payment id'),
    day: day(payment.day, 'a payment day'),
    amountCents: cents(payment.amountCents, 'a payment amount'),
    method: optionalText(payment.method),
    note: optionalText(payment.note),
    taxes: list(payment.taxes ?? [], 'a payment’s taxes').map((entry) => {
      const tax = record(entry, 'a payment tax');
      return { name: text(tax.name, 'a payment tax name'), amountCents: cents(tax.amountCents, 'a payment tax amount') };
    }),
  };
}

/**
 * The checks that make a split safe to suggest: the invoice adds up, payments
 * don't exceed it, and each tax's payment shares stay within that tax, adding
 * up to it exactly once the invoice is paid off.
 */
function checkInvoice(invoice: Invoice): void {
  const taxTotal = invoice.taxes.reduce((sum, tax) => sum + tax.amountCents, 0);
  if (invoice.subtotalCents + taxTotal !== invoice.totalCents) {
    throw new Bad('its subtotal and taxes don’t add up to its total');
  }
  const paid = invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
  if (invoice.payments.some((payment) => payment.amountCents <= 0)) throw new Bad('it has a payment that isn’t positive');
  if (paid > invoice.totalCents) throw new Bad('its payments come to more than its total');

  for (const tax of invoice.taxes) {
    const shared = invoice.payments.reduce(
      (sum, payment) => sum + payment.taxes.filter((share) => share.name === tax.name).reduce((s, share) => s + share.amountCents, 0),
      0,
    );
    if (shared > tax.amountCents) throw new Bad(`its payments’ ${tax.name} comes to more than the invoice’s`);
    if (paid === invoice.totalCents && shared !== tax.amountCents) {
      throw new Bad(`it is paid off but its payments’ ${tax.name} doesn’t add up to the invoice’s`);
    }
  }
  for (const payment of invoice.payments) {
    if (payment.taxes.some((share) => !invoice.taxes.some((tax) => tax.name === share.name))) {
      throw new Bad('a payment has a tax the invoice doesn’t');
    }
    if (payment.taxes.reduce((sum, share) => sum + share.amountCents, 0) > payment.amountCents) {
      throw new Bad('a payment’s tax is more than the payment');
    }
  }
}

/**
 * Quire keeps whether an invoice was sent or voided (`status`) apart from where
 * its money stands (`state`). Manilla needs only one of them: void, or the
 * state.
 */
function readStatus(invoice: Record<string, unknown>): InvoiceStatus {
  const status = text(invoice.status, 'an invoice status');
  if (status === 'void') return 'void';
  if (status !== 'issued') throw new Bad(`its status “${status}” isn’t one Manilla knows`);
  const state = text(invoice.state, 'an invoice state') as InvoiceStatus;
  if (!STATES.includes(state)) throw new Bad(`its state “${state}” isn’t one Manilla knows`);
  return state;
}

function readInvoice(value: unknown): Invoice {
  const invoice = record(value, 'an invoice');
  const client = record(invoice.client, 'an invoice’s client');
  const read: Invoice = {
    id: text(invoice.id, 'an invoice id'),
    number: text(invoice.number, 'an invoice number'),
    clientId: text(client.id, 'a client id'),
    clientName: text(client.name, 'a client name'),
    issuedOn: day(invoice.issueDate, 'an issue date'),
    dueOn: invoice.dueDate == null ? null : day(invoice.dueDate, 'a due date'),
    status: readStatus(invoice),
    currency: text(invoice.currency, 'a currency'),
    subtotalCents: cents(invoice.subtotalCents, 'a subtotal'),
    totalCents: cents(invoice.totalCents, 'a total'),
    taxes: list(invoice.taxes ?? [], 'an invoice’s taxes').map(readTax),
    payments: list(invoice.payments ?? [], 'an invoice’s payments').map(readPayment),
  };
  checkInvoice(read);
  return read;
}

/** Read an export file's text. */
export function readInvoiceExport(body: string): ReadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'That file isn’t JSON. It should be the invoice export from Quire.' };
  }
  try {
    const top = record(parsed, 'The file');
    if (top.format !== FORMAT) return { ok: false, reason: 'That file isn’t an invoice export from Quire.' };
    if (top.version !== VERSION) {
      return { ok: false, reason: `That export is version ${String(top.version)}, and Manilla reads version ${VERSION}.` };
    }
    const business = record(top.business ?? {}, 'The business');
    const invoices: Invoice[] = [];
    const refused: { number: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const entry of list(top.invoices, 'The invoices')) {
      const number = typeof (entry as { number?: unknown })?.number === 'string' ? (entry as { number: string }).number : '?';
      try {
        const invoice = readInvoice(entry);
        if (seen.has(invoice.id)) throw new Bad('it appears twice');
        seen.add(invoice.id);
        invoices.push(invoice);
      } catch (error) {
        if (!(error instanceof Bad)) throw error;
        refused.push({ number, reason: error.message });
      }
    }
    return {
      ok: true,
      export: { exportedAt: text(top.exportedAt, 'The export time'), businessName: optionalText(business.name), invoices },
      refused,
    };
  } catch (error) {
    if (!(error instanceof Bad)) throw error;
    return { ok: false, reason: `That export can’t be read: ${error.message}.` };
  }
}
