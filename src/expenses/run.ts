/**
 * Building the work expenses feed (FR-40) from every ledger the settings name.
 */

import { connectionFor, homeDb } from '../../db/client.ts';
import { databaseOf } from '../ledgers/config.ts';
import { listLedgers } from '../ledgers/registry.ts';
import { oneAtATime } from '../sync/serial.ts';
import { currentExpenses, readExpenseSettings, refreshFeed, retireLedgers } from './feed.ts';

/** Long enough that guessing it over HTTP is out of the question. */
const MIN_TOKEN = 32;

/** The token Quire proves itself with, or null when it is unset or too short to be one. */
export function expenseTokenFromEnv(env: Record<string, string | undefined> = process.env): string | null {
  const value = env.MANILLA_EXPENSE_TOKEN?.trim();
  return value && value.length >= MIN_TOKEN ? value : null;
}

/**
 * Bring the feed up to date. One run at a time, so two readers at once can't
 * both mark the same expense changed.
 */
export function refreshExpenseFeed(): Promise<void> {
  return oneAtATime('expense-feed', async () => {
    const home = homeDb();
    const settings = await readExpenseSettings(home);
    const ledgers = await listLedgers(home, databaseOf(process.env.DATABASE_URL ?? ''));
    const wanted = new Map<string, string[]>();
    for (const entry of settings?.envelopes ?? []) {
      if (!ledgers.some((ledger) => ledger.key === entry.ledger)) continue;
      wanted.set(entry.ledger, [...(wanted.get(entry.ledger) ?? []), entry.envelopeId]);
    }
    for (const [key, envelopeIds] of wanted) {
      const ledger = ledgers.find((entry) => entry.key === key)!;
      const current = await currentExpenses(connectionFor(ledger.database), envelopeIds, settings!.fromDay);
      await refreshFeed(home, key, current);
    }
    await retireLedgers(home, [...wanted.keys()]);
  });
}
