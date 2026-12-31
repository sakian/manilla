'use server';

/**
 * Invoices from Quire, and how the business's income is split (FR-39).
 */

import { revalidatePath } from 'next/cache';
import { connectionFor, homeDb } from '../../db/client.ts';
import { allLedgers } from '../ledger.ts';
import { requireUser } from '../auth.ts';
import { actAs } from '../../src/audit/actor.ts';
import { readInvoiceExport } from '../../src/invoices/format.ts';
import {
  SplitSettingsError,
  hasInvoices,
  importInvoices,
  lastFundingDay,
  parseSplitSettings,
  readSplitSettings,
  saveSplitSettings,
  settlePayments,
} from '../../src/invoices/store.ts';
import { matchInvoicePayments } from '../../src/invoices/run.ts';
import { formatMoney } from '../../src/money.ts';

export type InvoiceActionResult = { ok: true; message: string; warnings?: string[] } | { ok: false; error: string };

/** An export is a few hundred kilobytes; this is room for years of invoices. */
const MAX_BYTES = 5 * 1024 * 1024;

function log(line: string): void {
  console.log(`[manilla] ${line}`);
}

async function ledgerFor(key: string) {
  const ledger = (await allLedgers()).find((entry) => entry.key === key);
  if (!ledger) throw new SplitSettingsError('That ledger isn’t one of yours.');
  return ledger;
}

export async function saveSplitSettingsAction(input: unknown): Promise<InvoiceActionResult> {
  try {
    actAs(await requireUser());
    const settings = parseSplitSettings(input);
    const ledger = await ledgerFor(settings.ledger);
    await saveSplitSettings(homeDb(), connectionFor(ledger.database), settings);
    await matchInvoicePayments(log);
    revalidatePath('/', 'layout');
    return { ok: true, message: 'Saved.' };
  } catch (error) {
    if (error instanceof SplitSettingsError) return { ok: false, error: error.message };
    throw error;
  }
}

export async function importInvoicesAction(form: FormData): Promise<InvoiceActionResult> {
  actAs(await requireUser());
  const file = form.get('file');
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: 'Choose the export file from Quire first.' };
  if (file.size > MAX_BYTES) return { ok: false, error: 'That file is too big to be an invoice export.' };

  const read = readInvoiceExport(await file.text());
  if (!read.ok) return { ok: false, error: read.reason };

  const home = homeDb();
  const settings = await readSplitSettings(home);
  if (!settings) return { ok: false, error: 'Set up how income is split first, so Manilla knows which ledger the deposits are in.' };

  // The first import's payments up to the last funding were split by hand at
  // the time; only what came in after that is offered.
  const first = !(await hasInvoices(home));
  const settleBefore = first ? await lastFundingDay(connectionFor((await ledgerFor(settings.ledger)).database)) : null;

  const result = await importInvoices(home, read.export, { settleBefore });
  await matchInvoicePayments(log);
  revalidatePath('/', 'layout');

  const warnings = [
    ...read.refused.map((entry) => `Invoice ${entry.number} wasn’t imported: ${entry.reason}.`),
    ...result.removedSplit.map(
      (entry) =>
        `A ${formatMoney(entry.amountCents)} payment on invoice ${entry.number} was removed in Quire after it was split. ` +
        'The money it moved is still in the envelopes; move it back by hand if that was a mistake.',
    ),
  ];
  const parts = [
    `${result.invoices} ${result.invoices === 1 ? 'invoice' : 'invoices'}`,
    `${result.newPayments} new ${result.newPayments === 1 ? 'payment' : 'payments'}`,
    ...(result.removedPayments > 0 ? [`${result.removedPayments} removed`] : []),
  ];
  return {
    ok: true,
    message:
      `Imported ${parts.join(', ')}.` +
      (first && settleBefore ? ` Payments up to ${settleBefore}, your last funding, are counted as already split.` : ''),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Leave a payment out of the split for good, e.g. one already split by hand. */
export async function skipInvoicePaymentAction(paymentId: string): Promise<InvoiceActionResult> {
  actAs(await requireUser());
  const done = await settlePayments(homeDb(), [paymentId], 'skipped');
  revalidatePath('/');
  return done === 1 ? { ok: true, message: 'Skipped.' } : { ok: false, error: 'That payment was already dealt with.' };
}
