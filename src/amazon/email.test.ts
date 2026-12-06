import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readShippingEmail, type ShippingEmail } from './email.ts';
import { plainTextOf } from './mime.ts';
import { carriesSecret, emailSecretFromEnv, readEmails } from './hook.ts';
import { pairShipments, type Charge, type ShipmentToMatch } from './shipments.ts';
import { AiCategorizer, describeItems } from '../categorize/ai.ts';
import type Anthropic from '@anthropic-ai/sdk';

/**
 * Made up, in the layout of a real Amazon.ca shipping email's plain-text part:
 * one order, the items in this shipment with prices before tax, and the total
 * charged for it. Quoted-printable, as Amazon sends it, with a soft line break
 * and an en dash to decode.
 */
function shippedText(options: { order?: string; items?: [string, number, string][]; total?: string } = {}): string {
  const items = options.items ?? [
    ['Cedar Bird Feeder Hanging Waterproof Roof Squirrel Proof Seed Feeder for Outdoor Garden', 1, '21.50'],
    ['Kitchen Timer Magnetic Digital 2-Pack', 2, '7.25'],
  ];
  return [
    '    Your package was shipped!',
    'Ordered',
    '',
    'Shipped',
    '',
    'Arriving today between 9 a.m. - 12 p.m.',
    '',
    'Sam – Anytown, Ontario',
    '',
    'Order #',
    options.order ?? '702-1111111-2222222',
    '',
    'Track package',
    'https://www.amazon.ca/progress-tracker/package?orderId=702-1111111-2222222',
    '',
    ...items.flatMap(([name, quantity, price]) => [`* ${name}`, `  Quantity: ${quantity}`, `  ${price} CAD`, '', '']),
    'Total',
    `${options.total ?? '36.14'} CAD`,
    '',
    '©2026 Amazon.com, Inc. or its affiliates.',
  ].join('\n');
}

function quotedPrintable(text: string): string {
  const encoded = [...Buffer.from(text, 'utf8')]
    .map((byte) => (byte === 0x0a ? '\n' : byte < 0x80 && byte !== 0x3d ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`))
    .join('');
  // A soft break in the middle of the first item, as long lines get.
  return encoded.replace('Waterproof Roof', 'Waterproof=\n Roof');
}

function rawEmail(text: string): string {
  return [
    'From: "Amazon.ca" <shipment-tracking@amazon.ca>',
    'Subject: Shipped: "Cedar Bird Feeder..."',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; ',
    '\tboundary="----=_Part_1_2.3"',
    '',
    '------=_Part_1_2.3',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    quotedPrintable(text),
    '------=_Part_1_2.3',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Order # 702-9999999-9999999 Total 1.00 CAD</p>',
    '------=_Part_1_2.3--',
    '',
  ].join('\r\n');
}

const email = (overrides: Partial<ShippingEmail> = {}): ShippingEmail => ({
  id: 'msg-1',
  from: '"Amazon.ca" <shipment-tracking@amazon.ca>',
  subject: 'Shipped: "Cedar Bird Feeder..."',
  // Midday, so the local day is the 29th in any Canadian zone.
  sentAt: '2026-11-29T17:00:00.000Z',
  raw: rawEmail(shippedText()),
  ...overrides,
});

describe("reading Amazon's shipping emails (CA-10)", () => {
  test('a shipment is its order, its items and the total charged for it', () => {
    const read = readShippingEmail(email());
    assert.ok(read.ok, read.ok ? '' : read.reason);
    assert.deepEqual(read.shipment, {
      messageId: 'msg-1',
      orderId: '702-1111111-2222222',
      shippedOn: '2026-11-29',
      totalCents: 3614,
      items: [
        { name: 'Cedar Bird Feeder Hanging Waterproof Roof Squirrel Proof Seed Feeder for Outdoor Garden', quantity: 1, priceCents: 2150 },
        { name: 'Kitchen Timer Magnetic Digital 2-Pack', quantity: 2, priceCents: 725 },
      ],
    });
  });

  test('the plain-text part is the one read, decoded, never the HTML', () => {
    const text = plainTextOf(rawEmail(shippedText()));
    assert.match(text!, /Waterproof Roof/, 'the soft line break is joined back up');
    assert.match(text!, /Sam – Anytown/, 'and UTF-8 comes through whole');
    assert.equal(text!.includes('702-9999999'), false);
  });

  test('a base64 text part inside a nested multipart is found too', () => {
    const raw = [
      'Content-Type: multipart/mixed; boundary="outer"',
      '',
      '--outer',
      'Content-Type: multipart/alternative; boundary="inner"',
      '',
      '--inner',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('Total\n9.99 CAD').toString('base64'),
      '--inner--',
      '--outer--',
    ].join('\n');
    assert.equal(plainTextOf(raw), 'Total\n9.99 CAD');
  });

  test("an order confirmation is refused: its total is the order's, not a charge", () => {
    const read = readShippingEmail(email({ from: '"Amazon.ca" <auto-confirm@amazon.ca>', subject: 'Ordered: "Cedar Bird Feeder..."' }));
    assert.equal(read.ok, false);
  });

  test('a delivery email is the same shipment again, so it is refused', () => {
    assert.equal(readShippingEmail(email({ subject: 'Delivered: "Cedar Bird Feeder..."' })).ok, false);
  });

  test('anything that does not read cleanly is refused, not guessed at', () => {
    const twoOrders = shippedText().replace('Track package', 'Order #\n702-3333333-4444444\n\nTrack package');
    assert.equal(readShippingEmail(email({ raw: rawEmail(twoOrders) })).ok, false, 'two orders');
    assert.equal(readShippingEmail(email({ raw: rawEmail(shippedText().replace('Total\n', 'Subtotal\n')) })).ok, false, 'no total');
    assert.equal(readShippingEmail(email({ raw: rawEmail(shippedText({ items: [] })) })).ok, false, 'no items');
    assert.equal(readShippingEmail(email({ raw: 'Subject: nothing\n\n' })).ok, false, 'no text');
    assert.equal(readShippingEmail(email({ sentAt: 'yesterday' })).ok, false, 'no date');
  });

  test("an amount printed from a float is read to the cent, and nothing past it is guessed", () => {
    const totalOf = (total: string) => {
      const read = readShippingEmail(email({ raw: rawEmail(shippedText({ total })) }));
      return read.ok ? read.shipment.totalCents : null;
    };
    assert.equal(totalOf('36.139999999999997'), 3614);
    assert.equal(totalOf('36.140000000000002'), 3614);
    assert.equal(totalOf('36.1'), 3610);
    assert.equal(totalOf('36'), 3600);
    assert.equal(totalOf('36.145'), null);

    const items = shippedText({ items: [['Kitchen Timer Magnetic Digital 2-Pack', 1, '7.249999999999999']] });
    const read = readShippingEmail(email({ raw: rawEmail(items) }));
    assert.ok(read.ok);
    assert.equal(read.shipment.items[0]!.priceCents, 725);
  });

  test('a total over a thousand dollars keeps its thousands', () => {
    const read = readShippingEmail(email({ raw: rawEmail(shippedText({ total: '1,234.56' })) }));
    assert.ok(read.ok);
    assert.equal(read.shipment.totalCents, 123456);
  });
});

describe('pairing a shipment with its charge', () => {
  const shipment = (id: string, totalCents = 1234, shippedOn = '2026-11-29'): ShipmentToMatch => ({ id, shippedOn, totalCents });
  const charge = (id: string, date = '2026-11-30', amountCents = -1234, purchasedOn: string | null = null): Charge => ({
    ledger: 'home',
    id,
    date,
    purchasedOn,
    amountCents,
  });

  test('the same amount a day later is the charge for it', () => {
    assert.deepEqual(pairShipments([shipment('s1')], [charge('c1')]), [
      { shipmentId: 's1', ledger: 'home', transactionId: 'c1' },
    ]);
  });

  test('two shipments of the same amount that week go on the charges closest to them', () => {
    assert.deepEqual(pairShipments([shipment('s1'), shipment('s2', 1234, '2026-12-01')], [charge('c2', '2026-12-02'), charge('c1')]), [
      { shipmentId: 's1', ledger: 'home', transactionId: 'c1' },
      { shipmentId: 's2', ledger: 'home', transactionId: 'c2' },
    ]);
  });

  test('two different things shipped and charged the same day match neither charge', () => {
    const one = { ...shipment('s1'), items: [{ name: 'Wall bumpers', quantity: 1, priceCents: 1234 }] };
    const other = { ...shipment('s2'), items: [{ name: 'Bed stoppers', quantity: 1, priceCents: 1234 }] };
    assert.deepEqual(pairShipments([one, other], [charge('c1'), charge('c2')]), []);
  });

  test('a shipment with one charge left for it lets the other take the rest', () => {
    // s2 can only be c2, so s1 is c1 even though it could have been either.
    assert.deepEqual(pairShipments([shipment('s1'), shipment('s2', 1234, '2026-12-03')], [charge('c1'), charge('c2', '2026-12-05')]), [
      { shipmentId: 's1', ledger: 'home', transactionId: 'c1' },
      { shipmentId: 's2', ledger: 'home', transactionId: 'c2' },
    ]);
  });

  test('a chain of the same amount pairs each with the charge the next day', () => {
    const boxes = [{ name: 'Boxes', quantity: 1, priceCents: 5310 }];
    const shipments = [
      { ...shipment('a1', 5310, '2026-10-14'), items: boxes },
      { ...shipment('a2', 5310, '2026-10-14'), items: boxes },
      { ...shipment('b1', 5310, '2026-10-18'), items: boxes },
      { ...shipment('b2', 5310, '2026-10-18'), items: boxes },
      { ...shipment('s', 5310, '2026-10-22'), items: [{ name: 'Sticker paper', quantity: 1, priceCents: 5310 }] },
    ];
    const charges = ['15a', '15b', '19a', '19b', '23'].map((id) => charge(id, `2026-10-${id.slice(0, 2)}`, -5310));
    const got = new Map(pairShipments(shipments, charges).map((pair) => [pair.shipmentId, pair.transactionId]));
    assert.equal(got.size, 5);
    assert.deepEqual([got.get('a1'), got.get('a2')].sort(), ['15a', '15b']);
    assert.deepEqual([got.get('b1'), got.get('b2')].sort(), ['19a', '19b']);
    assert.equal(got.get('s'), '23');
  });

  test('one shipment with two charges it could be is left alone', () => {
    assert.deepEqual(pairShipments([shipment('s1')], [charge('c1'), charge('c2')]), []);
  });

  test('an amount a cent out, or a week away, is not it', () => {
    assert.deepEqual(pairShipments([shipment('s1')], [charge('c1', '2026-11-30', -1235)]), []);
    assert.deepEqual(pairShipments([shipment('s1')], [charge('c1', '2026-12-07')]), []);
  });

  test('the same items bought twice that week go on the charges in date order', () => {
    const soap = [{ name: 'Dish soap', quantity: 1, priceCents: 1234 }];
    const twice = [
      { ...shipment('s2', 1234, '2026-12-01'), items: soap },
      { ...shipment('s1'), items: soap },
    ];
    assert.deepEqual(pairShipments(twice, [charge('c2', '2026-12-02'), charge('c1')]), [
      { shipmentId: 's1', ledger: 'home', transactionId: 'c1' },
      { shipmentId: 's2', ledger: 'home', transactionId: 'c2' },
    ]);

    const hose = [{ name: 'Garden hose', quantity: 1, priceCents: 1234 }];
    // Shipped the same day and charged the same day: either way round is as close.
    const sameDay = [{ ...shipment('s1'), items: soap }, { ...shipment('s2'), items: soap }];
    assert.equal(pairShipments(sameDay, [charge('c1'), charge('c2')]).length, 2, 'same items');
    assert.deepEqual(pairShipments([sameDay[0]!, { ...sameDay[1]!, items: hose }], [charge('c1'), charge('c2')]), [], 'different items');
    assert.deepEqual(pairShipments(sameDay.map(({ items, ...rest }) => rest), [charge('c1'), charge('c2')]), [], 'items unknown');
    assert.deepEqual(pairShipments(twice, [charge('c1'), charge('c2', '2026-12-02'), charge('c3', '2026-12-01')]), [], 'a third charge');
  });

  test("the day it was bought counts over the day it posted", () => {
    assert.equal(pairShipments([shipment('s1')], [charge('c1', '2026-12-09', -1234, '2026-11-29')]).length, 1);
  });
});

describe('the Gmail script endpoint', () => {
  const secret = 'a'.repeat(64);

  test('the secret has to be set, and long enough to be one', () => {
    assert.equal(emailSecretFromEnv({}), null);
    assert.equal(emailSecretFromEnv({ AMAZON_EMAIL_SECRET: 'short' }), null);
    assert.equal(emailSecretFromEnv({ AMAZON_EMAIL_SECRET: ` ${secret} ` }), secret);
  });

  test('only the bearer token that is the secret gets in', () => {
    assert.equal(carriesSecret(`Bearer ${secret}`, secret), true);
    assert.equal(carriesSecret(`Bearer ${secret}b`, secret), false);
    assert.equal(carriesSecret(secret, secret), false);
    assert.equal(carriesSecret(null, secret), false);
  });

  test('a post is a short list of whole emails', () => {
    const one = { id: '1', from: 'f', subject: 's', sentAt: 't', raw: 'r' };
    assert.equal(readEmails(JSON.stringify({ emails: [one] }))?.length, 1);
    assert.equal(readEmails(JSON.stringify({ emails: [{ ...one, raw: 3 }] })), null);
    assert.equal(readEmails(JSON.stringify({ emails: Array(26).fill(one) })), null);
    assert.equal(readEmails('not json'), null);
  });
});

describe('what the model is told about a purchase', () => {
  function stub() {
    const calls: string[] = [];
    const client = {
      messages: {
        parse: async (request: { messages: { content: string }[] }) => {
          calls.push(request.messages[0]!.content);
          return {
            parsed_output: { results: [{ index: 0, envelope: 'Gas', confidence: 0.97, reason: 'a fuel can' }] },
            usage: { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 1 },
          };
        },
      },
    } as unknown as Anthropic;
    return { client, calls };
  }

  test('what was bought is in the prompt, cut short when long', () => {
    assert.equal(describeItems(['a'.repeat(100)]), `${'a'.repeat(80)}…`);
    assert.equal(describeItems(Array(10).fill('x')), `${Array(8).fill('x').join('; ')}; and 2 more`);
  });

  test("an answer about one order is never remembered as the store's answer", async () => {
    const { client, calls } = stub();
    const ai = new AiCategorizer([{ id: 'env-gas', name: 'Gas' }], {}, { client });
    const purchase = { date: '2026-11-29', payeeRaw: 'AMZN Mktp CA*5O3F50IB2', amountCents: -1234, items: ['Jerry can, 20L'] };

    await ai.suggestBatch([purchase]);
    assert.match(calls[0]!, /bought: Jerry can, 20L/);
    assert.equal(ai.fresh.size, 0);

    // And so the next Amazon charge is asked about again, with its own items.
    await ai.suggestBatch([{ ...purchase, items: ['Dish soap'] }]);
    assert.equal(calls.length, 2);
    assert.match(calls[1]!, /bought: Dish soap/);
  });
});
