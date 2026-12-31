'use client';

/**
 * Moving money between Available and the envelopes (FR-29, FR-30).
 *
 * Its own component because the action belongs next to the envelopes it fills,
 * not on a separate planning screen: you decide while looking at what the
 * envelopes hold.
 *
 * Four things shape it.
 *
 * **Nothing is written until Apply.** Every figure here is arithmetic in the
 * browser, including what Available would be left with, so a whole month's
 * split can be worked out and changed and worked out again without the books
 * passing through a state nobody chose. One server call writes the lot.
 *
 * **Add, or set a target - per envelope.** "Another fifty into Groceries" and
 * "make Savings two hundred" are both natural, and a month is usually a mix of
 * the two: top up the regulars, decide a figure for the one you are thinking
 * about. A single switch for the whole dialog forced one language on every row.
 * Setting a target needs the current balance to subtract from, which is why a
 * funding line carries it.
 *
 * **Amounts can be negative.** Taking a hundred out of Groceries and putting it
 * into Savings is one decision, and it belongs in one sitting rather than split
 * across two screens with the books half-changed in between.
 *
 * **Every envelope is listed, planned or not, and every row starts at zero.**
 * A plan is what funding can propose, not what it permits, and not something to
 * undo before typing the one figure you came to change. "Fill from plan" puts
 * each planned amount in when the plan is what you want. Rows left alone write
 * nothing.
 *
 * Applying with Available overdrawn is allowed - FR-24 lets a balance go
 * negative, and refusing would strand someone who knows income arrives tomorrow.
 * It says so plainly first, and the home screen keeps saying so afterwards.
 */

import { useCallback, useMemo, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import type { FundingPlan } from '../../src/budget/budget.ts';
import { splitPayments, type SplitSettings } from '../../src/invoices/split.ts';
import type { OfferedPayment } from '../../src/invoices/store.ts';
import { skipInvoicePaymentAction } from '../settings/invoiceActions.ts';
import { AmountError, centsFromInput, inputFromCents } from '../../src/amount.ts';
import { Hint } from '../Hint.tsx';
import { fundEnvelopesAction } from './actions.ts';
import { formatMoney } from '../../src/money.ts';
import { displayDate } from '../../src/budget/month.ts';

type Mode = 'add' | 'target';

/**
 * What a row's typed value means, in cents moved out of Available.
 *
 * An empty field is "leave this alone", in both modes. It matters most in target
 * mode: read literally, a cleared box says "set this envelope to zero", which
 * would empty it - and clearing a field is what anyone does before typing. So a
 * blank moves nothing, and emptying an envelope deliberately means typing a 0.
 */
function moveFor(mode: Mode, typed: string, balanceCents: number): number {
  if (typed.trim() === '') return 0;
  const value = centsFromInput(typed);
  return mode === 'add' ? value : value - balanceCents;
}

export type InvoiceFunding = { payments: OfferedPayment[]; settings: SplitSettings };

export default function FundEnvelopes({
  month,
  label,
  funding,
  invoices,
  onClose,
}: {
  month: string;
  label: string;
  funding: FundingPlan;
  /** Client payments waiting to be split, when this is the business's ledger (FR-39). */
  invoices?: InvoiceFunding | null;
  onClose: () => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  /**
   * Every row starts on "add", and empty. Empty rather than a typed 0.00: a row
   * switched to "set" would read a 0 as "empty this envelope", and a blank is
   * already "leave it alone" in both modes (see `moveFor`).
   */
  const [modes, setModes] = useState<Record<string, Mode>>({});
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  /** Which payments the split includes; all of them to start with. */
  const [left, setLeft] = useState<Set<string>>(new Set());
  /** The payments the last "Fill from invoices" used, marked split on Apply. */
  const [filledFrom, setFilledFrom] = useState<string[]>([]);

  const offered = useMemo(() => invoices?.payments ?? [], [invoices]);
  const chosen = useMemo(() => offered.filter((payment) => !left.has(payment.id)), [offered, left]);
  /**
   * What large expenses has had this month already, so a second funding in a
   * month doesn't take its monthly amount again.
   */
  const largeAlready = useMemo(() => {
    const id = invoices?.settings.largeExpensesEnvelopeId;
    return funding.lines.find((line) => line.envelopeId === id)?.alreadyAllocatedCents ?? 0;
  }, [funding.lines, invoices]);
  const split = useMemo(
    () =>
      invoices && chosen.length > 0
        ? splitPayments(
            chosen.map((payment) => ({ id: payment.id, amountCents: payment.amountCents, salesTaxCents: payment.salesTaxCents })),
            invoices.settings,
            largeAlready,
          )
        : null,
    [chosen, invoices, largeAlready],
  );

  const planned = useMemo(
    () => funding.lines.filter((line) => line.proposedCents !== 0),
    [funding.lines],
  );
  const plannedTotal = planned.reduce((sum, line) => sum + line.proposedCents, 0);

  /**
   * Each planned envelope gets its plan, as an amount to add. Envelopes with no
   * plan keep whatever was typed for them - the button is about the plan, and
   * there is nothing in it to say about those.
   */
  const fillFromPlan = useCallback(() => {
    setAmounts((current) => ({
      ...current,
      ...Object.fromEntries(planned.map((line) => [line.envelopeId, inputFromCents(line.proposedCents)])),
    }));
    setModes((current) => {
      const next = { ...current };
      for (const line of planned) delete next[line.envelopeId];
      return next;
    });
  }, [planned]);

  /**
   * The split goes in as amounts to add, replacing whatever those rows had.
   * Other rows are left alone, so a plan filled first and a split filled after
   * can sit side by side.
   */
  const fillFromInvoices = useCallback(() => {
    if (!split) return;
    setAmounts((current) => ({
      ...current,
      ...Object.fromEntries([...split.byEnvelope].map(([envelopeId, cents]) => [envelopeId, inputFromCents(cents)])),
    }));
    setModes((current) => {
      const next = { ...current };
      for (const envelopeId of split.byEnvelope.keys()) delete next[envelopeId];
      return next;
    });
    setFilledFrom(split.payments.map((payment) => payment.id));
  }, [split]);

  const skip = useCallback(
    (paymentId: string) => {
      setError(null);
      startTransition(async () => {
        const result = await skipInvoicePaymentAction(paymentId);
        if (!result.ok) setError(result.error);
        setFilledFrom((current) => current.filter((id) => id !== paymentId));
        router.refresh();
      });
    },
    [router],
  );

  const modeOf = useCallback((envelopeId: string) => modes[envelopeId] ?? 'add', [modes]);

  /**
   * Toggling a row changes what its figure means and leaves the figure alone.
   *
   * Re-seeding it seemed tidier - "50" as an addition is not "50" as a target -
   * but it threw away something typed on purpose, and the "moves" column already
   * says what the row will do under the new reading. Changing the meaning is the
   * point of the toggle; changing the number too is the toggle deciding for you.
   */
  const toggleMode = useCallback((envelopeId: string) => {
    setModes((current) => ({
      ...current,
      [envelopeId]: (current[envelopeId] ?? 'add') === 'add' ? 'target' : 'add',
    }));
  }, []);

  /** What each row would move, and what is unreadable, in one pass. */
  const moves = useMemo(() => {
    const byEnvelope = new Map<string, number>();
    const bad: string[] = [];
    let total = 0;

    for (const line of funding.lines) {
      const typed = amounts[line.envelopeId] ?? '';
      try {
        const cents = moveFor(modeOf(line.envelopeId), typed, line.balanceCents);
        byEnvelope.set(line.envelopeId, cents);
        total += cents;
      } catch {
        // Half-typed is not an error yet, but it must not be counted either.
        bad.push(line.name);
      }
    }

    return { byEnvelope, total, bad };
  }, [amounts, funding.lines, modeOf]);

  const availableAfter = funding.availableCents - moves.total;
  const touched = [...moves.byEnvelope.values()].filter((cents) => cents !== 0).length;

  const apply = useCallback(() => {
    setError(null);

    let lines: { envelopeId: string; amount: string }[];
    try {
      lines = funding.lines.map((line) => ({
        envelopeId: line.envelopeId,
        // Sent as an amount to move whichever way it was typed, so the server
        // never has to know which language the dialog was in.
        amount: inputFromCents(
          moveFor(modeOf(line.envelopeId), amounts[line.envelopeId] ?? '0', line.balanceCents),
        ),
      }));
    } catch (problem) {
      setError(
        problem instanceof AmountError
          ? problem.message
          : 'One of those amounts could not be read.',
      );
      return;
    }

    startTransition(async () => {
      const result = await fundEnvelopesAction(month, lines, filledFrom);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      onClose();
      router.refresh();
    });
  }, [amounts, filledFrom, funding.lines, modeOf, month, onClose, router]);

  return (
    <div className="picker-backdrop" onClick={onClose}>
      <div className="picker dialog fund-dialog" onClick={(event) => event.stopPropagation()}>
        <div className="picker-head">
          <strong>Fund envelopes · {label}</strong>
          <Hint label="How funding works">
            Funding moves money from Available into your envelopes. Nothing moves until you press
            Apply. Every row starts at zero. Press <em>Fill from plan</em> to fill in each
            envelope&rsquo;s planned monthly amount. The plan is shown beside each row either way.
            Each row has a button that switches between <em>add</em> and <em>set</em>. With add, the
            amount you type is added to the envelope. With set, you type the balance you want the
            envelope to have, and Manilla works out how much to move. To take money out of an
            envelope and put it back in Available, type a negative amount with add, or a lower
            balance with set.
          </Hint>
        </div>

        <div className="fund-summary">
          <span className="figure">
            <span className="figure-label">Available now</span>
            <span className="money">{formatMoney(funding.availableCents)}</span>
          </span>
          <span className="figure">
            <span className="figure-label">Moving</span>
            <span className="money">{formatMoney(moves.total)}</span>
          </span>
          <span className="figure strong">
            <span className="figure-label">Available after</span>
            <span className={`money${availableAfter < 0 ? ' neg' : ''}`}>
              {formatMoney(availableAfter)}
            </span>
          </span>
          {planned.length > 0 && (
            <button
              type="button"
              className="fund-fill"
              onClick={fillFromPlan}
              disabled={pending}
              title={`Put each planned amount in: ${formatMoney(plannedTotal)} across ${planned.length} envelope${planned.length === 1 ? '' : 's'}`}
            >
              Fill from plan
            </button>
          )}
        </div>

        <div className="dialog-body">
          {availableAfter < 0 && (
            <p className="budget-warning">
              That leaves Available {formatMoney(-availableAfter)} overdrawn — more allocated to envelopes
              than has actually arrived. You can apply it, and the home screen will keep saying so
              until income covers it.
            </p>
          )}

          {moves.bad.length > 0 && (
            <p className="budget-warning">
              {moves.bad.length === 1
                ? `The amount for ${moves.bad[0]} cannot be read, so it is not counted above.`
                : `${moves.bad.length} amounts cannot be read, so they are not counted above.`}
            </p>
          )}

          {invoices && offered.length > 0 && (
            <section className="fund-invoices" aria-label="Client payments to split">
              <div className="fund-invoices-head">
                <strong>Client payments to split</strong>
                <button
                  type="button"
                  onClick={fillFromInvoices}
                  disabled={pending || !split}
                  title="Put the split of the ticked payments into their envelopes"
                >
                  Fill from invoices
                </button>
              </div>
              {offered.map((payment) => {
                const parts = split?.payments.find((entry) => entry.id === payment.id);
                const included = !left.has(payment.id);
                return (
                  <div key={payment.id} className="fund-invoice">
                    <label className="fund-invoice-name">
                      <input
                        type="checkbox"
                        checked={included}
                        disabled={pending}
                        onChange={() =>
                          setLeft((current) => {
                            const next = new Set(current);
                            if (next.has(payment.id)) next.delete(payment.id);
                            else next.add(payment.id);
                            return next;
                          })
                        }
                      />
                      <span>
                        {payment.clientName}
                        <span className="muted fund-invoice-meta">
                          {payment.invoiceNumber} · {displayDate(payment.day)}
                        </span>
                      </span>
                    </label>
                    <span className="money">{formatMoney(payment.amountCents)}</span>
                    <button type="button" className="fund-invoice-skip" onClick={() => skip(payment.id)} disabled={pending}>
                      Skip
                    </button>
                    {parts && (
                      <span className="fund-invoice-parts muted">
                        {payment.taxNames.join(' + ') || 'sales tax'} {formatMoney(parts.salesTaxCents)} · income tax{' '}
                        {formatMoney(parts.incomeTaxCents)} · expenses {formatMoney(parts.expensesCents)} · pay{' '}
                        {formatMoney(parts.remainderCents)}
                      </span>
                    )}
                  </div>
                );
              })}
              {split && split.largeExpensesCents > 0 && (
                <p className="muted fund-invoices-note">
                  {formatMoney(split.largeExpensesCents)} of the expenses goes to large expenses for this month.
                </p>
              )}
            </section>
          )}

          <div className="budget-table">
            <div className="budget-row fund head">
              <span>Envelope</span>
              <span>Planned</span>
              <span>Balance</span>
              <span>Add or set</span>
              <span>Moves</span>
            </div>

            {funding.lines.map((line) => {
              const moved = moves.byEnvelope.get(line.envelopeId) ?? 0;
              const mode = modeOf(line.envelopeId);
              return (
                <div key={line.envelopeId} className="budget-row fund">
                  <span className="plan-name">
                    <span className="muted">{line.groupName}</span> {line.name}
                  </span>

                  <span className="figure">
                    <span className="figure-label">planned</span>
                    <span className="money">{formatMoney(line.plannedCents)}</span>
                  </span>

                  <span className="figure">
                    <span className="figure-label">balance</span>
                    <span className={`money${line.balanceCents < 0 ? ' neg' : ''}`}>
                      {formatMoney(line.balanceCents)}
                    </span>
                  </span>

                  <span className="figure amount-entry">
                    {/* One narrow control that says which of two things the box
                        beside it means. A select sized itself to its widest
                        option and pushed the row off a phone. */}
                    <button
                      type="button"
                      className="mode-toggle"
                      aria-pressed={mode === 'target'}
                      aria-label={
                        mode === 'add'
                          ? `${line.name}: adding to the balance. Press to set the balance instead.`
                          : `${line.name}: setting the balance. Press to add to it instead.`
                      }
                      title={mode === 'add' ? 'Adding to the balance' : 'Setting the balance'}
                      disabled={pending}
                      onClick={() => toggleMode(line.envelopeId)}
                    >
                      {mode === 'add' ? 'add' : 'set'}
                    </button>
                    <input
                      className="amount"
                      inputMode="decimal"
                      aria-label={
                        mode === 'add'
                          ? `Amount to add to ${line.name}`
                          : `Balance to set ${line.name} to`
                      }
                      value={amounts[line.envelopeId] ?? ''}
                      // What a blank box means: nothing added, or the balance
                      // left as it is.
                      placeholder={inputFromCents(mode === 'add' ? 0 : line.balanceCents)}
                      disabled={pending}
                      onChange={(event) =>
                        setAmounts((current) => ({
                          ...current,
                          [line.envelopeId]: event.target.value,
                        }))
                      }
                    />
                  </span>

                  {/* What this row will actually do, which in target mode is not
                      the number typed into it. */}
                  <span className="figure">
                    <span className="figure-label">moves</span>
                    <span className={`money${moved < 0 ? ' neg' : moved > 0 ? ' pos' : ' muted'}`}>
                      {moved === 0 ? '–' : formatMoney(moved)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>

          {error && <p className="signin-error">{error}</p>}
        </div>

        <div className="picker-foot dialog-foot">
          <button className="primary" onClick={apply} disabled={pending || touched === 0}>
            {pending
              ? 'Moving…'
              : touched === 0
                ? 'Nothing to move'
                : `Apply to ${touched} envelope${touched === 1 ? '' : 's'}`}
          </button>
          <button onClick={onClose} disabled={pending}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
