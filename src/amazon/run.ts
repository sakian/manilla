/**
 * Match what has arrived from Amazon against every ledger (CA-10). Called
 * whenever either side arrives: shipping emails from the Gmail script, and
 * charges from a bank sync or a statement import.
 */

import { connectionFor, homeDb } from '../../db/client.ts';
import { databaseOf } from '../ledgers/config.ts';
import { listLedgers } from '../ledgers/registry.ts';
import { oneAtATime } from '../sync/serial.ts';
import { attachShipments } from './shipments.ts';
import { suggestFromItems } from './resuggest.ts';

/**
 * One run at a time, so a sync and an email arriving together can't both match
 * the same shipment. Never throws: this rides along on work that has already
 * succeeded, and the next arrival tries again.
 */
export function matchAmazonShipments(log: (line: string) => void): Promise<void> {
  return oneAtATime('amazon-shipments', async () => {
    try {
      const home = homeDb();
      const ledgers = (await listLedgers(home, databaseOf(process.env.DATABASE_URL ?? ''))).map((ledger) => ({
        key: ledger.key,
        name: ledger.name,
        db: connectionFor(ledger.database),
      }));
      const pairs = await attachShipments(home, ledgers);
      if (pairs.length === 0) return;

      let changed = 0;
      for (const ledger of ledgers) {
        const ids = pairs.filter((pair) => pair.ledger === ledger.key).map((pair) => pair.transactionId);
        changed += await suggestFromItems(ledger.db, home, ids);
      }
      log(
        `Amazon: put what was bought on ${pairs.length} ${pairs.length === 1 ? 'charge' : 'charges'}` +
          (changed > 0 ? `, and suggested a better envelope for ${changed}` : ''),
      );
    } catch (error) {
      log(`Amazon: could not match shipments: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
