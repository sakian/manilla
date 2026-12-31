/**
 * Invoices from Quire kept in the home database, their payments matched to the
 * deposits that brought them in, and what the Fund dialog offers to split
 * (FR-39).
 *
 * Matching is as strict as Amazon's (CA-10): a deposit of exactly the
 * payment's amount, a few days either side of the day Quire recorded it, and
 * only when neither has another candidate. A wrong match would hold back the
 * wrong client's tax, and an unmatched payment costs only a figure typed by
 * hand, as before.
 */

import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { appSettings, envelopeMoves, envelopes, invoicePayments, invoices, transactions } from '../../db/schema.ts';
import { addDays } from '../budget/month.ts';
import type { InvoiceExport } from './format.ts';
import type { SplitSettings } from './split.ts';

const SPLIT_KEY = 'invoice_split';

/** A deposit's day may be this many days before the payment Quire recorded... */
const DAYS_BEFORE = 3;
/** ...and this many after: an e-transfer recorded the day it was sent can post later. */
const DAYS_AFTER = 5;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * How payments are split, or null until someone has said. One for the whole
 * household, in the home database, like every other setting: which ledger it
 * applies to is part of it, not decided by whichever ledger is open.
 */
export async function readSplitSettings(home: Database): Promise<SplitSettings | null> {
  const [row] = await home.select({ value: appSettings.value }).from(appSettings).where(eq(appSettings.key, SPLIT_KEY));
  if (!row) return null;
  try {
    return parseSplitSettings(JSON.parse(row.value));
  } catch {
    return null;
  }
}

export class SplitSettingsError extends Error {}

/** Settings as sent from the form, checked. Throws a message fit to show. */
export function parseSplitSettings(value: unknown): SplitSettings {
  const input = (value ?? {}) as Record<string, unknown>;
  const id = (key: string, what: string): string => {
    const read = input[key];
    if (typeof read !== 'string' || read === '') throw new SplitSettingsError(`Choose an envelope for ${what}.`);
    return read;
  };
  const ppm = (key: string, what: string): number => {
    const read = input[key];
    if (typeof read !== 'number' || !Number.isSafeInteger(read) || read < 0 || read > 1_000_000) {
      throw new SplitSettingsError(`${what} has to be between 0% and 100%.`);
    }
    return read;
  };
  const ledger = input.ledger;
  if (typeof ledger !== 'string' || ledger === '') throw new SplitSettingsError('Choose the ledger the business is in.');
  const large = typeof input.largeExpensesEnvelopeId === 'string' && input.largeExpensesEnvelopeId !== '' ? input.largeExpensesEnvelopeId : null;
  const monthly = input.largeExpensesMonthlyCents ?? 0;
  if (typeof monthly !== 'number' || !Number.isSafeInteger(monthly) || monthly < 0) {
    throw new SplitSettingsError('The monthly amount for large expenses has to be zero or more.');
  }
  const settings: SplitSettings = {
    ledger,
    salesTaxEnvelopeId: id('salesTaxEnvelopeId', 'sales tax'),
    incomeTaxEnvelopeId: id('incomeTaxEnvelopeId', 'income tax'),
    incomeTaxPpm: ppm('incomeTaxPpm', 'Income tax'),
    expensesEnvelopeId: id('expensesEnvelopeId', 'expenses'),
    expensesPpm: ppm('expensesPpm', 'Expenses'),
    largeExpensesEnvelopeId: large,
    largeExpensesMonthlyCents: large ? monthly : 0,
    remainderEnvelopeId: id('remainderEnvelopeId', 'what is left'),
  };
  const chosen = [
    settings.salesTaxEnvelopeId,
    settings.incomeTaxEnvelopeId,
    settings.expensesEnvelopeId,
    settings.remainderEnvelopeId,
    ...(large ? [large] : []),
  ];
  if (new Set(chosen).size !== chosen.length) throw new SplitSettingsError('Each part needs an envelope of its own.');
  return settings;
}

/**
 * Save them, once every envelope named is a live one in that ledger: settings
 * pointing at an archived or foreign envelope would suggest moves that fail.
 */
export async function saveSplitSettings(home: Database, ledger: Database, settings: SplitSettings): Promise<void> {
  const ids = [
    settings.salesTaxEnvelopeId,
    settings.incomeTaxEnvelopeId,
    settings.expensesEnvelopeId,
    settings.remainderEnvelopeId,
    ...(settings.largeExpensesEnvelopeId ? [settings.largeExpensesEnvelopeId] : []),
  ];
  const found = await ledger
    .select({ id: envelopes.id })
    .from(envelopes)
    .where(and(inArray(envelopes.id, ids), isNull(envelopes.archivedAt), eq(envelopes.isUnallocated, false)));
  if (found.length !== ids.length) throw new SplitSettingsError('One of those envelopes isn’t a live envelope in that ledger.');
  const value = JSON.stringify(settings);
  await home
    .insert(appSettings)
    .values({ key: SPLIT_KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
}

// ---------------------------------------------------------------------------
// Importing
// ---------------------------------------------------------------------------

export type Imported = {
  invoices: number;
  payments: number;
  /** New payments this import brought in. */
  newPayments: number;
  /** Gone from Quire since the last import, and so gone from here. */
  removedPayments: number;
  /** Of those, ones already split: their moves stay, and someone should look. */
  removedSplit: { number: string; amountCents: number }[];
};

/**
 * Bring an export in. The export is everything Quire has that isn't a draft,
 * so an invoice or payment missing from it has been deleted there (or put
 * back to draft) and is removed here too.
 *
 * `settleBefore` is for the first import only: payments on or before that day
 * were received before Manilla knew about invoices, and were split by hand at
 * the time. Without it, the first import would offer a year of income again.
 */
export async function importInvoices(
  home: Database,
  data: InvoiceExport,
  options: { settleBefore?: string | null } = {},
): Promise<Imported> {
  return home.transaction(async (tx) => {
    const before = await tx
      .select({ id: invoicePayments.id, settledHow: invoicePayments.settledHow, amountCents: invoicePayments.amountCents, number: invoices.number })
      .from(invoicePayments)
      .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId));
    const known = new Set(before.map((row) => row.id));

    const invoiceIds = data.invoices.map((invoice) => invoice.id);
    const paymentIds = data.invoices.flatMap((invoice) => invoice.payments.map((payment) => payment.id));
    const kept = new Set(paymentIds);
    const removed = before.filter((row) => !kept.has(row.id));

    if (removed.length > 0) await tx.delete(invoicePayments).where(inArray(invoicePayments.id, removed.map((row) => row.id)));
    // Invoices gone from Quire; their payments go with them by the foreign key.
    if (invoiceIds.length === 0) await tx.delete(invoices);
    else await tx.delete(invoices).where(sql`${invoices.id} not in (${sql.join(invoiceIds.map((id) => sql`${id}::uuid`), sql`, `)})`);

    let newPayments = 0;
    for (const invoice of data.invoices) {
      const row = {
        number: invoice.number,
        clientId: invoice.clientId,
        clientName: invoice.clientName,
        issuedOn: invoice.issuedOn,
        dueOn: invoice.dueOn,
        status: invoice.status,
        currency: invoice.currency,
        subtotalCents: invoice.subtotalCents,
        totalCents: invoice.totalCents,
        taxes: invoice.taxes,
        importedAt: new Date(),
      };
      await tx.insert(invoices).values({ id: invoice.id, ...row }).onConflictDoUpdate({ target: invoices.id, set: row });

      for (const payment of invoice.payments) {
        const salesTaxCents = payment.taxes.reduce((sum, tax) => sum + tax.amountCents, 0);
        const fields = {
          invoiceId: invoice.id,
          day: payment.day,
          amountCents: payment.amountCents,
          method: payment.method,
          note: payment.note,
          salesTaxCents,
          taxes: payment.taxes,
        };
        const early = options.settleBefore && payment.day <= options.settleBefore;
        if (!known.has(payment.id)) newPayments += 1;
        await tx
          .insert(invoicePayments)
          .values({
            id: payment.id,
            ...fields,
            ...(early ? { settledAt: new Date(), settledHow: 'before-import' as const } : {}),
          })
          // A payment changed in Quire after it was matched is matched again,
          // unless it has been split: then the split stands and the change is
          // only recorded.
          .onConflictDoUpdate({
            target: invoicePayments.id,
            set: {
              ...fields,
              attachedLedger: sql`case when ${invoicePayments.amountCents} = ${payment.amountCents} or ${invoicePayments.settledAt} is not null then ${invoicePayments.attachedLedger} end`,
              attachedTransactionId: sql`case when ${invoicePayments.amountCents} = ${payment.amountCents} or ${invoicePayments.settledAt} is not null then ${invoicePayments.attachedTransactionId} end`,
              attachedAt: sql`case when ${invoicePayments.amountCents} = ${payment.amountCents} or ${invoicePayments.settledAt} is not null then ${invoicePayments.attachedAt} end`,
            },
          });
      }
    }

    return {
      invoices: data.invoices.length,
      payments: paymentIds.length,
      newPayments,
      removedPayments: removed.length,
      removedSplit: removed
        .filter((row) => row.settledHow === 'split')
        .map((row) => ({ number: row.number, amountCents: Number(row.amountCents) })),
    };
  });
}

/** How many invoices are imported, for the settings panel. */
export async function invoiceCount(home: Database): Promise<number> {
  const [row] = await home.select({ count: sql<string>`count(*)` }).from(invoices);
  return Number(row?.count ?? 0);
}

/** Whether any invoice has been imported yet, which decides the first import's cut-off. */
export async function hasInvoices(home: Database): Promise<boolean> {
  const [row] = await home.select({ id: invoices.id }).from(invoices).limit(1);
  return row !== undefined;
}

/**
 * The day of the latest funding in the business's ledger: the default cut-off
 * for a first import, since anything received before it has been split.
 */
export async function lastFundingDay(ledger: Database): Promise<string | null> {
  const [row] = await ledger
    .select({ date: envelopeMoves.date })
    .from(envelopeMoves)
    .where(eq(envelopeMoves.kind, 'allocation'))
    .orderBy(desc(envelopeMoves.date))
    .limit(1);
  return row?.date ?? null;
}

// ---------------------------------------------------------------------------
// Matching payments to deposits
// ---------------------------------------------------------------------------

export type PaymentToMatch = { id: string; day: string; amountCents: number };
export type Deposit = { id: string; date: string; amountCents: number };

function fits(payment: PaymentToMatch, deposit: Deposit): boolean {
  return (
    deposit.amountCents === payment.amountCents &&
    deposit.date >= addDays(payment.day, -DAYS_BEFORE) &&
    deposit.date <= addDays(payment.day, DAYS_AFTER)
  );
}

/** Each payment with its deposit, where each is the other's only candidate. */
export function pairPayments(payments: PaymentToMatch[], deposits: Deposit[]): { paymentId: string; transactionId: string }[] {
  const pairs: { paymentId: string; transactionId: string }[] = [];
  for (const payment of payments) {
    const candidates = deposits.filter((deposit) => fits(payment, deposit));
    if (candidates.length !== 1) continue;
    if (payments.filter((other) => fits(other, candidates[0]!)).length !== 1) continue;
    pairs.push({ paymentId: payment.id, transactionId: candidates[0]!.id });
  }
  return pairs;
}

/**
 * Match every unmatched payment against the deposits in the business's
 * ledger, and let go of matches whose deposit has gone (deleted, or merged
 * into its bank copy) so they can match again. Returns how many were matched.
 */
export async function attachPayments(home: Database, ledgerKey: string, ledger: Database): Promise<number> {
  const attached = await home
    .select({ id: invoicePayments.id, transactionId: invoicePayments.attachedTransactionId })
    .from(invoicePayments)
    .where(and(eq(invoicePayments.attachedLedger, ledgerKey), isNull(invoicePayments.settledAt)));
  if (attached.length > 0) {
    const still = await ledger
      .select({ id: transactions.id })
      .from(transactions)
      .where(inArray(transactions.id, attached.map((row) => row.transactionId!)));
    const present = new Set(still.map((row) => row.id));
    const gone = attached.filter((row) => !present.has(row.transactionId!)).map((row) => row.id);
    if (gone.length > 0) {
      await home
        .update(invoicePayments)
        .set({ attachedLedger: null, attachedTransactionId: null, attachedAt: null })
        .where(inArray(invoicePayments.id, gone));
    }
  }

  const waiting = await home
    .select({ id: invoicePayments.id, day: invoicePayments.day, amountCents: invoicePayments.amountCents })
    .from(invoicePayments)
    .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
    .where(and(isNull(invoicePayments.attachedAt), isNull(invoicePayments.settledAt), sql`${invoices.status} <> 'void'`));
  if (waiting.length === 0) return 0;

  const days = waiting.map((row) => row.day).sort();
  const taken = await home
    .select({ id: invoicePayments.attachedTransactionId })
    .from(invoicePayments)
    .where(and(eq(invoicePayments.attachedLedger, ledgerKey), isNotNull(invoicePayments.attachedTransactionId)));
  const takenIds = new Set(taken.map((row) => row.id));

  const rows = await ledger
    .select({ id: transactions.id, date: transactions.date, amountCents: transactions.amountCents })
    .from(transactions)
    .where(
      and(
        gt(transactions.amountCents, 0),
        eq(transactions.kind, 'spending'),
        sql`${transactions.date} between ${addDays(days[0]!, -DAYS_BEFORE)} and ${addDays(days[days.length - 1]!, DAYS_AFTER)}`,
      ),
    );
  const deposits = rows
    .filter((row) => !takenIds.has(row.id))
    .map((row) => ({ id: row.id, date: row.date, amountCents: Number(row.amountCents) }));

  const pairs = pairPayments(
    waiting.map((row) => ({ ...row, amountCents: Number(row.amountCents) })),
    deposits,
  );
  for (const pair of pairs) {
    await home
      .update(invoicePayments)
      .set({ attachedLedger: ledgerKey, attachedTransactionId: pair.transactionId, attachedAt: new Date() })
      .where(and(eq(invoicePayments.id, pair.paymentId), isNull(invoicePayments.attachedAt)));
  }
  return pairs.length;
}

// ---------------------------------------------------------------------------
// What the Fund dialog offers
// ---------------------------------------------------------------------------

export type OfferedPayment = {
  id: string;
  invoiceNumber: string;
  clientName: string;
  day: string;
  amountCents: number;
  salesTaxCents: number;
  taxNames: string[];
};

/** Payments matched to a deposit in this ledger that nobody has split or skipped. */
export async function offeredPayments(home: Database, ledgerKey: string): Promise<OfferedPayment[]> {
  const rows = await home
    .select({
      id: invoicePayments.id,
      invoiceNumber: invoices.number,
      clientName: invoices.clientName,
      day: invoicePayments.day,
      amountCents: invoicePayments.amountCents,
      salesTaxCents: invoicePayments.salesTaxCents,
      taxes: invoicePayments.taxes,
    })
    .from(invoicePayments)
    .innerJoin(invoices, eq(invoices.id, invoicePayments.invoiceId))
    .where(
      and(
        eq(invoicePayments.attachedLedger, ledgerKey),
        isNull(invoicePayments.settledAt),
        sql`${invoices.status} <> 'void'`,
      ),
    )
    .orderBy(invoicePayments.day, invoices.number);
  return rows.map((row) => ({
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    clientName: row.clientName,
    day: row.day,
    amountCents: Number(row.amountCents),
    salesTaxCents: Number(row.salesTaxCents),
    taxNames: row.taxes.map((tax) => tax.name),
  }));
}

/**
 * Mark payments as dealt with. Only ones still waiting are touched, so a
 * second press of Apply can't settle a payment twice or change how.
 */
export async function settlePayments(home: Database, ids: string[], how: 'split' | 'skipped'): Promise<number> {
  if (ids.length === 0) return 0;
  const done = await home
    .update(invoicePayments)
    .set({ settledAt: new Date(), settledHow: how })
    .where(and(inArray(invoicePayments.id, ids), isNull(invoicePayments.settledAt)))
    .returning({ id: invoicePayments.id });
  return done.length;
}

/** Payments that are waiting to be offered, for checking an Apply against. */
export async function waitingPayments(home: Database, ledgerKey: string, ids: string[]): Promise<OfferedPayment[]> {
  const wanted = new Set(ids);
  return (await offeredPayments(home, ledgerKey)).filter((payment) => wanted.has(payment.id));
}

export type OutstandingInvoice = {
  number: string;
  clientName: string;
  issuedOn: string;
  dueOn: string | null;
  totalCents: number;
  balanceCents: number;
  overdue: boolean;
};

/** Invoices not yet paid off, oldest first. */
export async function outstandingInvoices(home: Database, today: string): Promise<OutstandingInvoice[]> {
  const rows = await home
    .select({
      number: invoices.number,
      clientName: invoices.clientName,
      issuedOn: invoices.issuedOn,
      dueOn: invoices.dueOn,
      totalCents: invoices.totalCents,
      // Spelled out: inside a subquery drizzle leaves column names unqualified.
      paidCents: sql<string>`coalesce((select sum(p.amount_cents) from invoice_payments p where p.invoice_id = invoices.id), 0)`,
    })
    .from(invoices)
    .where(sql`${invoices.status} <> 'void'`)
    .orderBy(invoices.issuedOn, invoices.number);
  return rows
    .map((row) => ({
      number: row.number,
      clientName: row.clientName,
      issuedOn: row.issuedOn,
      dueOn: row.dueOn,
      totalCents: Number(row.totalCents),
      balanceCents: Number(row.totalCents) - Number(row.paidCents),
      overdue: row.dueOn !== null && row.dueOn < today,
    }))
    .filter((row) => row.balanceCents > 0);
}
