'use server';

/**
 * Which envelopes are work expenses, for the feed Quire reads (FR-40).
 */

import { revalidatePath } from 'next/cache';
import { connectionFor, homeDb } from '../../db/client.ts';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { envelopes } from '../../db/schema.ts';
import { allLedgers } from '../ledger.ts';
import { requireUser } from '../auth.ts';
import { actAs } from '../../src/audit/actor.ts';
import { ExpenseSettingsError, parseExpenseSettings, saveExpenseSettings } from '../../src/expenses/feed.ts';

export type ExpenseActionResult = { ok: true; message: string } | { ok: false; error: string };

export async function saveExpenseSettingsAction(input: unknown): Promise<ExpenseActionResult> {
  try {
    actAs(await requireUser());
    const settings = parseExpenseSettings(input);
    // Only live, ordinary envelopes in ledgers that exist: a stale id would
    // quietly share nothing.
    const ledgers = await allLedgers();
    for (const key of new Set(settings.envelopes.map((entry) => entry.ledger))) {
      const ledger = ledgers.find((entry) => entry.key === key);
      if (!ledger) throw new ExpenseSettingsError('One of those ledgers isn’t one of yours.');
      const ids = settings.envelopes.filter((entry) => entry.ledger === key).map((entry) => entry.envelopeId);
      const found = await connectionFor(ledger.database)
        .select({ id: envelopes.id })
        .from(envelopes)
        .where(and(inArray(envelopes.id, ids), isNull(envelopes.archivedAt), eq(envelopes.isUnallocated, false)));
      if (found.length !== ids.length) throw new ExpenseSettingsError('One of those envelopes isn’t a live envelope.');
    }
    await saveExpenseSettings(homeDb(), settings);
    revalidatePath('/settings/ledgers');
    return { ok: true, message: 'Saved.' };
  } catch (error) {
    if (error instanceof ExpenseSettingsError) return { ok: false, error: error.message };
    throw error;
  }
}
