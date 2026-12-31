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
  parseSplitSettings,
  readSplitSettings,
  saveSplitSettings,
  settlePayments,
} from '../../src/invoices/store.ts';
import { MAX_BYTES, importExport, pullInvoices } from '../../src/invoices/pull.ts';
import { matchInvoicePayments } from '../../src/invoices/run.ts';

export type InvoiceActionResult = { ok: true; message: string; warnings?: string[] } | { ok: false; error: string };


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

  const outcome = await importExport(homeDb(), read, log);
  revalidatePath('/', 'layout');
  if (!outcome.ok) return outcome;
  return { ok: true, message: outcome.message, ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}) };
}

/** Fetch from Quire now rather than waiting for the hour (Settings, Fetch now). */
export async function pullInvoicesNowAction(): Promise<InvoiceActionResult> {
  actAs(await requireUser());
  const status = await pullInvoices(log);
  revalidatePath('/', 'layout');
  if (!status) return { ok: false, error: 'Set QUIRE_INVOICES_URL and QUIRE_EXPORT_TOKEN on the server first.' };
  return status.ok ? { ok: true, message: status.message } : { ok: false, error: status.message };
}

/** Leave a payment out of the split for good, e.g. one already split by hand. */
export async function skipInvoicePaymentAction(paymentId: string): Promise<InvoiceActionResult> {
  actAs(await requireUser());
  const done = await settlePayments(homeDb(), [paymentId], 'skipped');
  revalidatePath('/');
  return done === 1 ? { ok: true, message: 'Skipped.' } : { ok: false, error: 'That payment was already dealt with.' };
}
