/**
 * Match client payments from Quire to the deposits in the business's ledger
 * (FR-39). Called whenever either side arrives: an invoice import, or a bank
 * sync or statement import that may have brought deposits in.
 */

import { connectionFor, homeDb } from '../../db/client.ts';
import { databaseOf } from '../ledgers/config.ts';
import { listLedgers } from '../ledgers/registry.ts';
import { oneAtATime } from '../sync/serial.ts';
import { attachPayments, readSplitSettings } from './store.ts';

/**
 * One run at a time, so a sync and an import together can't match the same
 * payment twice. Never throws: this rides along on work that has already
 * succeeded, and the next arrival tries again.
 */
export function matchInvoicePayments(log: (line: string) => void): Promise<void> {
  return oneAtATime('invoice-payments', async () => {
    try {
      const home = homeDb();
      const settings = await readSplitSettings(home);
      if (!settings) return;
      const ledgers = await listLedgers(home, databaseOf(process.env.DATABASE_URL ?? ''));
      const ledger = ledgers.find((entry) => entry.key === settings.ledger);
      if (!ledger) return;
      const matched = await attachPayments(home, ledger.key, connectionFor(ledger.database));
      if (matched > 0) log(`Invoices: matched ${matched} client ${matched === 1 ? 'payment' : 'payments'} to deposits`);
    } catch (error) {
      log(`Invoices: could not match payments: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
