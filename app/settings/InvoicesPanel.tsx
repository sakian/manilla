'use client';

/**
 * Invoices from Quire, and how the business's income is split (FR-39).
 *
 * Settings first, then the import: the first import needs to know which
 * ledger the deposits are in, to count everything up to its last funding as
 * already split.
 */

import { useCallback, useMemo, useRef, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { SplitSettings } from '../../src/invoices/split.ts';
import type { OutstandingInvoice } from '../../src/invoices/store.ts';
import { centsFromInput, inputFromCents } from '../../src/amount.ts';
import { formatMoney } from '../../src/money.ts';
import { displayDate } from '../../src/budget/month.ts';
import { Hint } from '../Hint.tsx';
import { importInvoicesAction, pullInvoicesNowAction, saveSplitSettingsAction } from './invoiceActions.ts';
import type { PullStatus } from '../../src/invoices/pull.ts';

export type LedgerEnvelopes = { key: string; name: string; envelopes: { id: string; name: string; groupName: string }[] };

type Form = {
  ledger: string;
  salesTaxEnvelopeId: string;
  incomeTaxEnvelopeId: string;
  incomeTax: string;
  expensesEnvelopeId: string;
  expenses: string;
  largeExpensesEnvelopeId: string;
  largeMonthly: string;
  remainderEnvelopeId: string;
};

const percent = (ppm: number) => String(ppm / 10_000);
const ppmOf = (typed: string) => Math.round(Number(typed.trim()) * 10_000);

function formFrom(settings: SplitSettings | null, ledgers: LedgerEnvelopes[]): Form {
  return {
    ledger: settings?.ledger ?? ledgers[ledgers.length - 1]?.key ?? '',
    salesTaxEnvelopeId: settings?.salesTaxEnvelopeId ?? '',
    incomeTaxEnvelopeId: settings?.incomeTaxEnvelopeId ?? '',
    incomeTax: percent(settings?.incomeTaxPpm ?? 350_000),
    expensesEnvelopeId: settings?.expensesEnvelopeId ?? '',
    expenses: percent(settings?.expensesPpm ?? 100_000),
    largeExpensesEnvelopeId: settings?.largeExpensesEnvelopeId ?? '',
    largeMonthly: inputFromCents(settings?.largeExpensesMonthlyCents ?? 0),
    remainderEnvelopeId: settings?.remainderEnvelopeId ?? '',
  };
}

function fetchedAgo(iso: string): string {
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 2) return 'just now';
  if (minutes < 90) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export default function InvoicesPanel({
  ledgers,
  settings,
  invoiceCount,
  outstanding,
  pull,
}: {
  ledgers: LedgerEnvelopes[];
  settings: SplitSettings | null;
  invoiceCount: number;
  outstanding: OutstandingInvoice[];
  /** Whether Quire's export is fetched every hour, and how the last fetch went. */
  pull: { configured: boolean; status: PullStatus | null };
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [form, setForm] = useState<Form>(() => formFrom(settings, ledgers));
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const file = useRef<HTMLInputElement>(null);

  const envelopes = useMemo(() => ledgers.find((ledger) => ledger.key === form.ledger)?.envelopes ?? [], [form.ledger, ledgers]);
  const set = (field: keyof Form) => (event: { target: { value: string } }) =>
    setForm((current) => ({ ...current, [field]: event.target.value }));

  const save = useCallback(() => {
    setError(null);
    setNote(null);
    let largeExpensesMonthlyCents: number;
    try {
      largeExpensesMonthlyCents = form.largeExpensesEnvelopeId ? centsFromInput(form.largeMonthly || '0') : 0;
    } catch {
      setError('The monthly amount for large expenses can’t be read.');
      return;
    }
    startTransition(async () => {
      const result = await saveSplitSettingsAction({
        ledger: form.ledger,
        salesTaxEnvelopeId: form.salesTaxEnvelopeId,
        incomeTaxEnvelopeId: form.incomeTaxEnvelopeId,
        incomeTaxPpm: ppmOf(form.incomeTax),
        expensesEnvelopeId: form.expensesEnvelopeId,
        expensesPpm: ppmOf(form.expenses),
        largeExpensesEnvelopeId: form.largeExpensesEnvelopeId,
        largeExpensesMonthlyCents,
        remainderEnvelopeId: form.remainderEnvelopeId,
      });
      if (!result.ok) setError(result.error);
      else {
        setNote(result.message);
        router.refresh();
      }
    });
  }, [form, router]);

  const upload = useCallback(() => {
    const chosen = file.current?.files?.[0];
    setError(null);
    setNote(null);
    setWarnings([]);
    if (!chosen) {
      setError('Choose the export file from Quire first.');
      return;
    }
    const data = new FormData();
    data.set('file', chosen);
    startTransition(async () => {
      const result = await importInvoicesAction(data);
      if (!result.ok) setError(result.error);
      else {
        setNote(result.message);
        setWarnings(result.warnings ?? []);
        if (file.current) file.current.value = '';
        router.refresh();
      }
    });
  }, [router]);

  const fetchNow = useCallback(() => {
    setError(null);
    setNote(null);
    setWarnings([]);
    startTransition(async () => {
      const result = await pullInvoicesNowAction();
      if (!result.ok) setError(result.error);
      else {
        setNote(result.message);
        router.refresh();
      }
    });
  }, [router]);

  const select = (field: keyof Form, label: string, optional = false) => (
    <label className="field">
      <span>{label}</span>
      <select value={form[field]} onChange={set(field)} disabled={pending}>
        <option value="">{optional ? 'None' : 'Choose an envelope'}</option>
        {envelopes.map((envelope) => (
          <option key={envelope.id} value={envelope.id}>
            {envelope.name}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className="panel">
      <h3>
        Invoices from Quire{' '}
        <Hint label="How invoices are used">
          Manilla fetches invoices from Quire every hour once QUIRE_INVOICES_URL and QUIRE_EXPORT_TOKEN
          are set on the server; otherwise, upload the invoice export from Quire (Reports, Invoice
          export, Download JSON). Each client
          payment is matched to the deposit that brought it in, and the Fund dialog in the business&rsquo;s
          ledger then offers to split it: the sales tax in the payment, as the invoice charged it, then
          income tax as a share of the rest, then expenses as a share of what is left after that, with a
          fixed amount each month going to large expenses out of it. Whatever is left goes to the last
          envelope. Nothing moves until you press Apply. The first import counts every payment up to your
          last funding as already split.
        </Hint>
      </h3>

      <div className="invoice-settings">
        <label className="field">
          <span>Ledger</span>
          <select value={form.ledger} onChange={set('ledger')} disabled={pending}>
            {ledgers.map((ledger) => (
              <option key={ledger.key} value={ledger.key}>
                {ledger.name}
              </option>
            ))}
          </select>
        </label>
        {select('salesTaxEnvelopeId', 'Sales tax (HST or GST)')}
        {select('incomeTaxEnvelopeId', 'Income tax')}
        <label className="field">
          <span>Income tax, % of what is left</span>
          <input className="amount" inputMode="decimal" value={form.incomeTax} onChange={set('incomeTax')} disabled={pending} />
        </label>
        {select('expensesEnvelopeId', 'Expenses')}
        <label className="field">
          <span>Expenses, % of what is left</span>
          <input className="amount" inputMode="decimal" value={form.expenses} onChange={set('expenses')} disabled={pending} />
        </label>
        {select('largeExpensesEnvelopeId', 'Large expenses', true)}
        {form.largeExpensesEnvelopeId && (
          <label className="field">
            <span>Large expenses each month</span>
            <input className="amount" inputMode="decimal" value={form.largeMonthly} onChange={set('largeMonthly')} disabled={pending} />
          </label>
        )}
        {select('remainderEnvelopeId', 'What is left (pay)')}
      </div>
      <div className="invoice-actions">
        <button className="primary" onClick={save} disabled={pending}>
          Save split
        </button>
      </div>

      <div className="invoice-import">
        <p className="muted">
          {invoiceCount === 0
            ? 'No invoices imported yet.'
            : `${invoiceCount} ${invoiceCount === 1 ? 'invoice' : 'invoices'} imported.`}{' '}
          {pull.configured
            ? pull.status
              ? `Fetched from Quire every hour, last ${fetchedAgo(pull.status.at)}${pull.status.ok ? '.' : ', and that failed.'}`
              : 'Fetched from Quire every hour.'
            : 'Import a newer export to bring in new payments.'}
        </p>
        {pull.configured && pull.status && !pull.status.ok && <p className="budget-warning">{pull.status.message}</p>}
        {pull.configured && (
          <button onClick={fetchNow} disabled={pending || !settings}>
            Fetch now
          </button>
        )}
        <input ref={file} type="file" accept="application/json,.json" disabled={pending || !settings} aria-label="Invoice export from Quire" />
        <button onClick={upload} disabled={pending || !settings}>
          Import
        </button>
        {!settings && <p className="muted">Save the split first, so Manilla knows which ledger the deposits are in.</p>}
      </div>

      {error && <p className="signin-error">{error}</p>}
      {note && <p className="muted">{note}</p>}
      {warnings.map((warning) => (
        <p key={warning} className="budget-warning">
          {warning}
        </p>
      ))}

      {outstanding.length > 0 && (
        <div className="invoice-outstanding">
          <h4>Still owed</h4>
          {outstanding.map((invoice) => (
            <div key={invoice.number} className="invoice-owed">
              <span>
                {invoice.clientName} <span className="muted">· {invoice.number}</span>
                {invoice.overdue && <span className="tag warn">overdue</span>}
              </span>
              <span className="money">{formatMoney(invoice.balanceCents)}</span>
              <span className="muted invoice-owed-of">
                of {formatMoney(invoice.totalCents)}
                {invoice.dueOn ? `, due ${displayDate(invoice.dueOn)}` : ''}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
