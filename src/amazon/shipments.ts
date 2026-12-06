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
 * unmatched rather than risk each landing on the other's charge, unless one way
 * round is clearly closer in dates, or they were the very same items, when
 * either way round puts the right items on both.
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
/**
 * Amazon charges that never ship: Prime, Channels, and digital purchases. Left
 * in, a $11.29 Prime renewal is a rival for any $11.29 shipment that week.
 */
const NEVER_SHIPPED = '(prime member|channels|downloads|digit)';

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

export type ShipmentToMatch = { id: string; shippedOn: string; totalCents: number; items?: PurchasedItem[] };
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

/** Days from the shipping email to the charge, which `fits` keeps within the window. */
function lagOf(shipment: ShipmentToMatch, charge: Charge): number {
  const day = charge.purchasedOn ?? charge.date;
  for (let lag = -DAYS_BEFORE; lag <= DAYS_AFTER; lag++) if (addDays(shipment.shippedOn, lag) === day) return lag;
  return Infinity;
}

/**
 * Each shipment with its charge, where each has exactly one candidate in the
 * other. Then the shipments and charges that could only be each other's but
 * not one to one go through `pairClosest`.
 */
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
  return [...pairs, ...pairClosest(shipments.filter((shipment) => !pairs.some((pair) => pair.shipmentId === shipment.id)), charges)];
}

/** Bigger groups than this are left alone rather than tried every way round. */
const MAX_GROUP = 8;

/**
 * Groups of shipments and charges that could only be each other's (everything
 * reachable from one shipment through charges it fits, and back), as many
 * charges as shipments. Every way of giving each shipment its own charge is
 * tried, and the one with the charges closest to their emails wins, as long
 * as nothing else is as close and puts different items on any charge.
 *
 * Closest is a fair tie-breaker because the charge is nearly always the day
 * of the email or the next: 134 of the first 143 matched shipments. So a
 * shipment forced onto the one charge left for it, or boxes on the
 * 14th and the 18th with charges on the 15th and the 19th, pair up, while two
 * different things shipped and charged the same day still don't. The same
 * items bought twice tie with themselves, and either way round is right.
 */
function pairClosest(shipments: ShipmentToMatch[], charges: Charge[]): Pair[] {
  const chargeKey = (charge: Charge) => `${charge.ledger}:${charge.id}`;
  const seen = new Set<string>();
  const pairs: Pair[] = [];
  for (const start of shipments) {
    if (seen.has(start.id)) continue;
    const group: ShipmentToMatch[] = [];
    const groupCharges = new Map<string, Charge>();
    const queue = [start];
    seen.add(start.id);
    while (queue.length > 0) {
      const shipment = queue.pop()!;
      group.push(shipment);
      for (const charge of charges.filter((charge) => fits(shipment, charge))) {
        if (groupCharges.has(chargeKey(charge))) continue;
        groupCharges.set(chargeKey(charge), charge);
        for (const other of shipments.filter((other) => !seen.has(other.id) && fits(other, charge))) {
          seen.add(other.id);
          queue.push(other);
        }
      }
    }
    if (group.length < 2 || groupCharges.size !== group.length || group.length > MAX_GROUP) continue;

    // In date order, so of equally close answers the date-order one is found first.
    const byShipped = [...group].sort((a, b) => a.shippedOn.localeCompare(b.shippedOn) || a.id.localeCompare(b.id));
    const dayOf = (charge: Charge) => charge.purchasedOn ?? charge.date;
    const byCharged = [...groupCharges.values()].sort((a, b) => dayOf(a).localeCompare(dayOf(b)) || a.id.localeCompare(b.id));
    // What a shipment puts on a charge. Unknown items are only ever the same as themselves.
    const itemsOf = (shipment: ShipmentToMatch) => (shipment.items ? JSON.stringify(shipment.items) : `?${shipment.id}`);

    let best: { cost: number; assignment: number[] } | undefined;
    let tied = false;
    const taken = new Array<boolean>(byCharged.length).fill(false);
    const assignment: number[] = [];
    const walk = (at: number, cost: number) => {
      if (best && cost > best.cost) return;
      if (at === byShipped.length) {
        if (!best || cost < best.cost) {
          best = { cost, assignment: [...assignment] };
          tied = false;
        } else if (assignment.some((charge, shipment) => itemsOf(byShipped[best!.assignment.indexOf(charge)]!) !== itemsOf(byShipped[shipment]!))) {
          tied = true;
        }
        return;
      }
      byCharged.forEach((charge, index) => {
        if (taken[index] || !fits(byShipped[at]!, charge)) return;
        taken[index] = true;
        assignment.push(index);
        walk(at + 1, cost + Math.abs(lagOf(byShipped[at]!, charge)));
        assignment.pop();
        taken[index] = false;
      });
    };
    walk(0, 0);
    if (!best || tied) continue;
    best.assignment.forEach((index, at) =>
      pairs.push({ shipmentId: byShipped[at]!.id, ledger: byCharged[index]!.ledger, transactionId: byCharged[index]!.id }),
    );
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
          sql`${transactions.payeeRaw} !~* ${NEVER_SHIPPED}`,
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
