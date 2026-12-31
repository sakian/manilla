/**
 * How a client's payment is divided between the business's envelopes (FR-39).
 *
 * The order is the one the household's spreadsheet used for years: the sales
 * tax in the payment comes off first, since it was never income; income tax is
 * a share of what is left; expenses are a share of what is left after that,
 * with a fixed amount each month going to large expenses out of it; and the
 * rest is pay. A proposal only: the Fund dialog shows it, and nothing moves
 * until someone presses Apply.
 */

export type SplitSettings = {
  /** The ledger the business's deposits and envelopes are in. */
  ledger: string;
  salesTaxEnvelopeId: string;
  incomeTaxEnvelopeId: string;
  /** Of what is left once sales tax is off, e.g. 350000 for 35%. */
  incomeTaxPpm: number;
  expensesEnvelopeId: string;
  /** Of what is left once both taxes are off. */
  expensesPpm: number;
  /** Takes this much a month out of expenses, when there is one. */
  largeExpensesEnvelopeId: string | null;
  largeExpensesMonthlyCents: number;
  /** Everything left over: the pay that goes to the household. */
  remainderEnvelopeId: string;
};

export type PaymentToSplit = { id: string; amountCents: number; salesTaxCents: number };

export type PaymentSplit = {
  id: string;
  salesTaxCents: number;
  incomeTaxCents: number;
  expensesCents: number;
  remainderCents: number;
};

export type Split = {
  payments: PaymentSplit[];
  /** What each envelope gets, all the payments together. Zero amounts left out. */
  byEnvelope: Map<string, number>;
  /** Taken out of expenses for large expenses this time. */
  largeExpensesCents: number;
};

function share(cents: number, ppm: number): number {
  // Whole numbers throughout: a payment of a billion cents at a million ppm is
  // still inside what a double holds exactly.
  return Math.round((cents * ppm) / 1_000_000);
}

/**
 * Split these payments. `largeAlreadyCents` is what large expenses has had
 * this month already, so funding twice in a month doesn't take its amount
 * twice.
 */
export function splitPayments(payments: PaymentToSplit[], settings: SplitSettings, largeAlreadyCents = 0): Split {
  const split = payments.map((payment): PaymentSplit => {
    const net = payment.amountCents - payment.salesTaxCents;
    const incomeTax = share(net, settings.incomeTaxPpm);
    const expenses = share(net - incomeTax, settings.expensesPpm);
    return {
      id: payment.id,
      salesTaxCents: payment.salesTaxCents,
      incomeTaxCents: incomeTax,
      expensesCents: expenses,
      remainderCents: net - incomeTax - expenses,
    };
  });

  const expenses = split.reduce((sum, payment) => sum + payment.expensesCents, 0);
  const owed = settings.largeExpensesEnvelopeId
    ? Math.max(0, settings.largeExpensesMonthlyCents - Math.max(0, largeAlreadyCents))
    : 0;
  const large = Math.min(owed, expenses);

  const byEnvelope = new Map<string, number>();
  const add = (envelopeId: string, cents: number) => {
    if (cents !== 0) byEnvelope.set(envelopeId, (byEnvelope.get(envelopeId) ?? 0) + cents);
  };
  add(settings.salesTaxEnvelopeId, split.reduce((sum, payment) => sum + payment.salesTaxCents, 0));
  add(settings.incomeTaxEnvelopeId, split.reduce((sum, payment) => sum + payment.incomeTaxCents, 0));
  add(settings.expensesEnvelopeId, expenses - large);
  if (settings.largeExpensesEnvelopeId) add(settings.largeExpensesEnvelopeId, large);
  add(settings.remainderEnvelopeId, split.reduce((sum, payment) => sum + payment.remainderCents, 0));

  return { payments: split, byEnvelope, largeExpensesCents: large };
}
