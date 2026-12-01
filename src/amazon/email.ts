/**
 * Reading Amazon.ca's shipping emails (CA-10).
 *
 * Amazon charges the card when a shipment leaves, for that shipment alone, and
 * the "Shipped:" email is the one place that says what was in it and what it
 * cost: an order number, each item with its price before tax, and a total that
 * is the charge itself. The "Ordered:" email looks much the same, but its total
 * is the whole order's, which is a charge only when everything ships at once,
 * so it is refused here rather than half-trusted.
 *
 * Read from the plain-text part Amazon wrote (mime.ts). Anything that
 * doesn't read cleanly is refused with a reason, never guessed at: a wrong item
 * list on a charge is harder to notice than a missing one.
 */

import type { PurchasedItem } from '../../db/schema.ts';
import { localToday } from '../budget/month.ts';
import { parseAmount } from '../money.ts';
import { plainTextOf } from './mime.ts';

/** An email as the Gmail script sends it (deploy/amazon-emails.gs). */
export type ShippingEmail = {
  /** Gmail's message id. */
  id: string;
  from: string;
  subject: string;
  /** When it was sent, as an ISO instant. */
  sentAt: string;
  /** The whole email as Gmail stores it (`getRawContent()`). */
  raw: string;
};

export type Shipment = {
  messageId: string;
  orderId: string;
  /** The local day the email was sent, `YYYY-MM-DD`. */
  shippedOn: string;
  totalCents: number;
  items: PurchasedItem[];
};

export type ReadShipment = { ok: true; shipment: Shipment } | { ok: false; reason: string };

const SENDER = /shipment-tracking@amazon\.ca\b/i;
const ORDER = /^Order #[ \t]*\n[ \t]*(\d{3}-\d{7}-\d{7})[ \t]*$/gm;
const ITEM = /^\* (.+)\n[ \t]*Quantity: (\d+)[ \t]*\n[ \t]*([\d,]+(?:\.\d+)?) CAD[ \t]*$/gm;
const TOTAL = /^Total[ \t]*\n[ \t]*([\d,]+(?:\.\d+)?) CAD[ \t]*$/gm;

/**
 * Amazon sometimes prints an amount straight from a floating-point number:
 * "21.459999999999997" for 21.46, "10.1" for 10.10. Digits past the cent are
 * only taken as that noise when they're a long run of 0s or 9s, worked on the
 * digit string so no float gets near it. Anything else (like "21.455") is
 * refused rather than rounded.
 */
function cents(text: string): number | null {
  const [whole, fraction = ''] = text.split('.');
  const kept = fraction.slice(0, 2).padEnd(2, '0');
  const rest = fraction.slice(2);
  const carry = rest === '' || /^0{6,}\d{0,3}$/.test(rest) ? 0 : /^9{6,}\d{0,3}$/.test(rest) ? 1 : null;
  if (carry === null) return null;
  const parsed = parseAmount(`${whole}.${kept}`);
  return parsed.warning ? null : parsed.cents + carry;
}

export function readShippingEmail(email: ShippingEmail): ReadShipment {
  if (!SENDER.test(email.from)) return { ok: false, reason: `not from Amazon's shipping address (${email.from})` };
  // Delivery and "out for delivery" emails come from the same address with the
  // same layout, and would be the same shipment a second time.
  if (!/^Shipped:/i.test(email.subject.trim())) return { ok: false, reason: `not a shipping email ("${email.subject}")` };

  const sent = new Date(email.sentAt);
  if (Number.isNaN(sent.getTime())) return { ok: false, reason: `no readable send time (${email.sentAt})` };

  const text = plainTextOf(email.raw);
  if (text === null) return { ok: false, reason: 'no plain-text part' };
  const body = text.replace(/\r\n?/g, '\n');

  const orders = new Set([...body.matchAll(ORDER)].map((match) => match[1]!));
  if (orders.size !== 1) {
    return { ok: false, reason: orders.size === 0 ? 'no order number' : `${orders.size} order numbers in one shipment` };
  }

  const totals = [...body.matchAll(TOTAL)];
  if (totals.length !== 1) return { ok: false, reason: totals.length === 0 ? 'no total' : 'more than one total' };
  const totalCents = cents(totals[0]![1]!);
  if (totalCents === null || totalCents <= 0) return { ok: false, reason: `a total that isn't an amount (${totals[0]![1]})` };

  const items: PurchasedItem[] = [];
  for (const match of body.matchAll(ITEM)) {
    const priceCents = cents(match[3]!);
    if (priceCents === null) return { ok: false, reason: `an item price that isn't an amount (${match[3]})` };
    items.push({ name: match[1]!.trim(), quantity: Number(match[2]), priceCents });
  }
  if (items.length === 0) return { ok: false, reason: 'no items' };

  return {
    ok: true,
    shipment: {
      messageId: email.id,
      orderId: [...orders][0]!,
      // The server's zone (MANILLA_TIMEZONE), which is the household's: an
      // email sent at 04:16 UTC on the 29th went out on the evening of the 28th.
      shippedOn: localToday(sent),
      totalCents,
      items,
    },
  };
}
