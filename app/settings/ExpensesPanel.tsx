'use client';

/**
 * Work expenses shared with Quire (FR-40): which envelopes they are in, from
 * when, and the feed as a download. Quire can also pull it with a token.
 */

import { useCallback, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { ExpenseSettings } from '../../src/expenses/feed.ts';
import type { LedgerEnvelopes } from './InvoicesPanel.tsx';
import { Hint } from '../Hint.tsx';
import { saveExpenseSettingsAction } from './expenseActions.ts';

const keyOf = (ledger: string, envelopeId: string) => `${ledger}|${envelopeId}`;

export default function ExpensesPanel({
  ledgers,
  settings,
  defaultFromDay,
  tokenSet,
}: {
  ledgers: LedgerEnvelopes[];
  settings: ExpenseSettings | null;
  defaultFromDay: string;
  tokenSet: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [chosen, setChosen] = useState<Set<string>>(
    () => new Set((settings?.envelopes ?? []).map((entry) => keyOf(entry.ledger, entry.envelopeId))),
  );
  const [fromDay, setFromDay] = useState(settings?.fromDay ?? defaultFromDay);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  /** What is chosen, named the way a person would tell two Insurance envelopes apart. */
  const chosenList = [...chosen].flatMap((key) => {
    const [ledgerKey, envelopeId] = key.split('|');
    const ledger = ledgers.find((entry) => entry.key === ledgerKey);
    const envelope = ledger?.envelopes.find((entry) => entry.id === envelopeId);
    if (!ledger || !envelope) return [];
    return [{ key, name: envelope.name, where: ledgers.length > 1 ? `${envelope.groupName}, ${ledger.name}` : envelope.groupName }];
  });

  const toggle = (key: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const save = useCallback(() => {
    setError(null);
    setNote(null);
    startTransition(async () => {
      const result = await saveExpenseSettingsAction({
        fromDay,
        envelopes: [...chosen].map((key) => {
          const [ledger, envelopeId] = key.split('|');
          return { ledger, envelopeId };
        }),
      });
      if (!result.ok) setError(result.error);
      else {
        setNote(result.message);
        router.refresh();
      }
    });
  }, [chosen, fromDay, router]);

  return (
    <section className="panel">
      <h3>
        Work expenses for Quire{' '}
        <Hint label="How work expenses are shared">
          Choose the envelopes your work expenses go in. Quire reads what is in them from the day you
          choose: the date, the payee, the amount, the card, your memo, what Amazon shipped, and whether
          you have reviewed it. It matches them to its receipts and keeps its own categories and sales
          tax. Download the file to bring them into Quire by hand. Quire can also fetch them itself over
          your tailnet once MANILLA_EXPENSE_TOKEN is set on the server; that never works over Funnel.
        </Hint>
      </h3>

      {chosenList.length === 0 ? (
        <p className="muted">No envelopes chosen yet.</p>
      ) : (
        <ul className="expense-chosen">
          {chosenList.map((entry) => (
            <li key={entry.key}>
              <span>
                {entry.name} <span className="muted">· {entry.where}</span>
              </span>
              <button type="button" onClick={() => toggle(entry.key)} disabled={pending}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

      <label className="field expense-add">
        <span>Add an envelope</span>
        <select
          value=""
          disabled={pending}
          onChange={(event) => {
            if (event.target.value) toggle(event.target.value);
          }}
        >
          <option value="">Choose one</option>
          {ledgers.map((ledger) => (
            <optgroup key={ledger.key} label={ledger.name}>
              {ledger.envelopes
                .filter((envelope) => !chosen.has(keyOf(ledger.key, envelope.id)))
                .map((envelope) => (
                  <option key={envelope.id} value={keyOf(ledger.key, envelope.id)}>
                    {envelope.name} ({envelope.groupName})
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </label>

      <label className="field expense-from">
        <span>Share expenses from</span>
        <input type="date" value={fromDay} onChange={(event) => setFromDay(event.target.value)} disabled={pending} />
      </label>

      <div className="invoice-import">
        <button className="primary" onClick={save} disabled={pending}>
          Save
        </button>
        {settings && settings.envelopes.length > 0 && (
          <a className="button-link" href="/api/export/expenses" download>
            Download for Quire
          </a>
        )}
        <p className="muted">
          {tokenSet
            ? 'Quire can also fetch these itself over your tailnet.'
            : 'Set MANILLA_EXPENSE_TOKEN on the server to let Quire fetch these itself.'}
        </p>
      </div>

      {error && <p className="signin-error">{error}</p>}
      {note && <p className="muted">{note}</p>}
    </section>
  );
}
