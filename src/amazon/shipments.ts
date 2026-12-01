/**
 * Putting what Amazon shipped on the charge that paid for it (CA-10).
 *
 * Shipping emails are kept in the home database as they arrive, then matched to
 * charges in whichever ledger has them. Either can come first: the email
 * usually beats the bank feed, but a backfill sends months of emails for
 * charges long since reviewed. So matching runs whenever either side arrives,
 * and keeps trying a shipment until something matches it.
 *
 * Matching is strict, the same way transfer pairing is: the exact amount, a few
 * days either side, and only when the shipment has one possible charge and
 * that charge has one possible shipment. Two $15.99 shipments in one week stay
 * unmatched rather than risk each landing on the other's charge.
 */

import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.ts';
import { amazonShipments, purchaseItems, transactions, type PurchasedItem } from '../../db/schema.ts';
import { addDays } from '../budget/month.ts';
import { readShippingEmail, type ShippingEmail } from './email.ts';

/** A charge's day may be this many days before the email: the card can be charged just before it goes out. */
const DAYS_BEFORE = 2;
/** And this many after, for a charge that posts late and has no purchase date. */
const DAYS_AFTER = 6;

/** What the bank feed calls Amazon, on both the marketplace and Amazon's own sales. */
const AMAZON_PAYEE = '(amzn|amazon)';

export type Recorded = {
  added: number;
  /** Already here: the script sends what it can't be sure was received. */
  repeated: number;
  refused: { id: string; reason: string }[];
};

/** Keep the shipping emails that read cleanly. */
export async function recordShipments(home: Database, emails: ShippingEmail[]): Promise<Recorded> {
  const result: Recorded = { added: 0, repeated: 0, refused: [] };
  for (const email of emails) {
    const read = readShippingEmail(email);
    if (!read.ok) {
      result.refused.push({ id: email.id, reason: read.reason });
      continue;
    }
    const inserted = await home
      .insert(amazonShipments)
      .values(read.shipment)
      .onConflictDoNothing({ target: amazonShipments.messageId })
      .returning({ id: amazonShipments.id });
    if (inserted.length > 0) result.added += 1;
    else result.repeated += 1;
  }
  return result;
}

export type ShipmentToMatch = { id: string; shippedOn: string; totalCents: number };
export type Charge = {
  ledger: string;
  id: string;
  date: string;
  purchasedOn: string | null;
  amountCents: number;
};
export type Pair = { shipmentId: string; ledger: string; transactionId: string };

function fits(shipment: ShipmentToMatch, charge: Charge): boolean {
  const day = charge.purchasedOn ?? charge.date;
  return (
    charge.amountCents === -shipment.totalCents &&
    day >= addDays(shipment.shippedOn, -DAYS_BEFORE) &&
    day <= addDays(shipment.shippedOn, DAYS_AFTER)
  );
}

/** Each shipment with its charge, where each has exactly one candidate in the other. */
export function pairShipments(shipments: ShipmentToMatch[], charges: Charge[]): Pair[] {
  const pairs: Pair[] = [];
  for (const shipment of shipments) {
    const candidates = charges.filter((charge) => fits(shipment, charge));
    if (candidates.length !== 1) continue;
    const charge = candidates[0]!;
    const rivals = shipments.filter((other) => fits(other, charge));
    if (rivals.length !== 1) continue;
    pairs.push({ shipmentId: shipment.id, ledger: charge.ledger, transactionId: charge.id });
  }
  return pairs;
}

export type LedgerDb = { key: string; db: Database };

/**
 * Match every shipment not yet matched against the Amazon charges in every
 * ledger that have nothing attached, and attach the pairs. Returns them, so
 * the caller can ask the categorizer again about the ones still waiting.
 */
export async function attachShipments(home: Database, ledgers: LedgerDb[]): Promise<Pair[]> {
  const waiting = await home
    .select({
      id: amazonShipments.id,
      orderId: amazonShipments.orderId,
      shippedOn: amazonShipments.shippedOn,
      totalCents: amazonShipments.totalCents,
      items: amazonShipments.items,
    })
    .from(amazonShipments)
    .where(isNull(amazonShipments.attachedAt))
    .orderBy(desc(amazonShipments.shippedOn))
    .limit(2000);
  if (waiting.length === 0) return [];

  const days = waiting.map((shipment) => shipment.shippedOn).sort();
  const from = addDays(days[0]!, -DAYS_BEFORE);
  const to = addDays(days[days.length - 1]!, DAYS_AFTER);

  const charges: Charge[] = [];
  for (const ledger of ledgers) {
    const rows = await ledger.db
      .select({
        id: transactions.id,
        date: transactions.date,
        purchasedOn: transactions.purchasedOn,
        amountCents: transactions.amountCents,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.kind, 'spending'),
          lt(transactions.amountCents, 0),
          sql`${transactions.payeeRaw} ~* ${AMAZON_PAYEE}`,
          // Either day may be the one in the window; `fits` decides which counts.
          sql`coalesce(${transactions.purchasedOn}, ${transactions.date}) between ${from} and ${to}`,
          sql`not exists (select 1 from purchase_items where purchase_items.transaction_id = "transactions"."id")`,
        ),
      );
    for (const row of rows) charges.push({ ledger: ledger.key, ...row, amountCents: Number(row.amountCents) });
  }

  const pairs = pairShipments(
    waiting.map((shipment) => ({ ...shipment, totalCents: Number(shipment.totalCents) })),
    charges,
  );

  const attached: Pair[] = [];
  for (const pair of pairs) {
    const shipment = waiting.find((row) => row.id === pair.shipmentId)!;
    const ledger = ledgers.find((row) => row.key === pair.ledger)!;
    const written = await ledger.db.transaction((tx) =>
      tx
        .insert(purchaseItems)
        .values({
          transactionId: pair.transactionId,
          source: 'amazon',
          reference: shipment.orderId,
          items: shipment.items,
        })
        // Something else got there first; that one stands.
        .onConflictDoNothing({ target: purchaseItems.transactionId })
        .returning({ id: purchaseItems.id }),
    );
    if (written.length === 0) continue;
    await home
      .update(amazonShipments)
      .set({ attachedLedger: pair.ledger, attachedTransactionId: pair.transactionId, attachedAt: new Date() })
      .where(eq(amazonShipments.id, pair.shipmentId));
    attached.push(pair);
  }
  return attached;
}

/** What was bought, for each of these transactions that has it. */
export async function itemsFor(db: Database, transactionIds: string[]): Promise<Map<string, PurchasedItem[]>> {
  if (transactionIds.length === 0) return new Map();
  const rows = await db
    .select({ transactionId: purchaseItems.transactionId, items: purchaseItems.items })
    .from(purchaseItems)
    .where(inArray(purchaseItems.transactionId, transactionIds));
  return new Map(rows.map((row) => [row.transactionId, row.items]));
}
