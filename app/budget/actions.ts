'use server';

/**
 * Budget and allocation actions (FR-27 to FR-31).
 *
 * Amounts arrive as text, because that is what a form field holds, and are turned
 * into cents here rather than in the browser: the server is the only side whose
 * arithmetic the ledger trusts.
 */

import { revalidatePath } from 'next/cache';
import { currentLedger, ledgerDb } from '../ledger.ts';
import { homeDb } from '../../db/client.ts';
import { settlePayments, waitingPayments } from '../../src/invoices/store.ts';
import {
  fundEnvelopes,
  reverseAllocation,
  setPlanned,
} from '../../src/budget/budget.ts';
import { assertMonth } from '../../src/budget/month.ts';
import { requireUser } from '../auth.ts';
import { actAs } from '../../src/audit/actor.ts';
import { centsFromInput } from '../../src/amount.ts';

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

function failed(error: unknown): { ok: false; error: string } {
  return { ok: false, error: error instanceof Error ? error.message : String(error) };
}

/** Plans and allocations are read on the envelopes screen, which is home. */
function refreshed(): void {
  revalidatePath('/');
}

export async function setPlannedAction(
  envelopeId: string,
  amount: string,
  month?: string,
): Promise<ActionResult> {
  try {
    actAs(await requireUser());
    const cents = centsFromInput(amount);
    await setPlanned(await ledgerDb(), envelopeId, cents, month ? { month: assertMonth(month) } : {});
    refreshed();
    return { ok: true };
  } catch (error) {
    return failed(error);
  }
}

/**
 * FR-29. The amounts are whatever the user left in the preview, not whatever the
 * plan says, which is what makes the preview editable rather than decorative.
 */
export async function fundEnvelopesAction(
  month: string,
  lines: { envelopeId: string; amount: string }[],
  /** Client payments this funding splits (FR-39), so they aren't offered again. */
  paymentIds: string[] = [],
): Promise<ActionResult> {
  try {
    actAs(await requireUser());
    const amounts = lines
      .map((line) => ({ envelopeId: line.envelopeId, amountCents: centsFromInput(line.amount) }))
      .filter((line) => line.amountCents > 0);

    if (amounts.length === 0) {
      return { ok: false, error: 'Nothing to fund: every amount in the preview was zero.' };
    }

    // Checked before anything moves: a payment split in another tab since the
    // dialog opened would otherwise be split twice.
    const home = homeDb();
    const payments = paymentIds.length > 0 ? await waitingPayments(home, (await currentLedger()).key, paymentIds) : [];
    if (payments.length !== paymentIds.length) {
      return { ok: false, error: 'Some of those payments have been split already. Close this and open Fund again.' };
    }

    const result = await fundEnvelopes(await ledgerDb(), assertMonth(month), amounts, {
      ...(payments.length > 0
        ? { note: `Split of ${payments.map((payment) => `${payment.clientName} ${payment.invoiceNumber}`).join(', ')}` }
        : {}),
    });
    await settlePayments(home, paymentIds, 'split');
    refreshed();

    const total = (result.totalCents / 100).toFixed(2);
    return {
      ok: true,
      message:
        result.availableCents < 0
          ? `Moved $${total} into ${result.moves} envelopes. That is more than the pool held, so ` +
            `Available is now $${(result.availableCents / 100).toFixed(2)}.`
          : `Moved $${total} into ${result.moves} ${result.moves === 1 ? 'envelope' : 'envelopes'}.`,
    };
  } catch (error) {
    return failed(error);
  }
}

export async function reverseAllocationAction(moveId: string, month: string): Promise<ActionResult> {
  try {
    actAs(await requireUser());
    await reverseAllocation(await ledgerDb(), moveId);
    refreshed();
    return { ok: true, message: 'Sent back to Available.' };
  } catch (error) {
    return failed(error);
  }
}

